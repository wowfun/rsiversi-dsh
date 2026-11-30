/** The release reads a live Agent's inbox, or the event cursor of a detached Session. */
export async function readSessionState(ctx, history, RemoteError, id, signal) {
  signal.throwIfAborted();
  const agents = ctx.get('agents');
  let agent = agents.get(id), session = agent?.session;
  if (!agent) {
    const meta = await history.metadata(id, signal);
    if (meta?.id === id && meta.cwd) session = await history.capture(id, meta, signal);
    signal.throwIfAborted();
    // Activation may complete while the native history is being read.
    agent = agents.get(id);
    if (agent) session = agent.session;
  }
  if (!session?.header.cwd)
    throw new RemoteError('session/not-found', 'session "' + id + '" not found', {sessionId:id});

  const pending = new Set();
  for (const {event, agentId} of ctx.get('typertGateway').getPendingRemoteEvents()) {
    if (String(agentId) === id)
      pending.add(event === 'approval/request' ? 'approval' : event === 'user-questions/request' ? 'question' : 'other');
  }
  const queue = agent ? [] : null;
  if (agent) {
    const append = (message, placement) => queue.push({
      id:message.id, placement, content:message.content,
      ...(message.source.kind === 'user' && 'rpcId' in message.source ? {rpcId:message.source.rpcId} : {}),
    });
    for (const message of agent.inbox.nextTurn) append(message, 'queued');
    for (const message of agent.inbox.nextStep) append(message, message.source.kind === 'user' ? 'steering' : 'context');
  }
  return {cursor:session.seq - 1, active:!!agent, running:agent?.status === 'running', queue, pendingInput:[...pending]};
}

/** Coalesce invalidations and discard any read overtaken by a newer revision. */
export async function* observeSessionState(ctx, id, signal, read) {
  signal.throwIfAborted();
  const lifetime = new AbortController(), stop = AbortSignal.any([signal, lifetime.signal]);
  let revision = 0, wake;
  const releases = [];
  function close() {
    lifetime.abort();
    wake?.();
    for (const release of releases.splice(0).reverse()) void release();
  }
  function changed(sessionId) {
    if (sessionId === id) { revision++; wake?.(); }
  }
  try {
    signal.addEventListener('abort', close, {once:true});
    releases.push(() => signal.removeEventListener('abort', close));
    releases.push(ctx.effect(() => close, 'passive Session state'));
    for (const event of ['session/event', 'session/created', 'session/disposed'])
      releases.push(ctx.on(event, session => changed(session.id), {global:true}));
    for (const event of ['agent/status', 'agent/created', 'agent/disposed'])
      releases.push(ctx.on(event, ({agent}) => changed(agent.id), {global:true}));
    while (!stop.aborted) {
      const cut = revision, state = await read(stop);
      if (stop.aborted) return;
      if (cut !== revision) continue;
      yield state;
      if (cut === revision && !stop.aborted) await new Promise(resolve => { wake = resolve; });
      wake = undefined;
    }
  } finally { close(); }
}

const DEFAULT_WAIT_TIMEOUT_MS = 30_000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/** Wait for quiescence, pending input, or deadline with bounded newest-first assistant output. */
export async function waitSessionState(ctx, history, RemoteError, request, signal) {
  const timeoutMs = request.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
  const afterSeq = request.afterSeq ?? -1;
  const maxMessages = request.maxMessages ?? 50;
  if (!Number.isSafeInteger(afterSeq) || afterSeq < -1 || Object.is(afterSeq, -0))
    throw new RemoteError('gateway/bad-request', 'afterSeq must be an integer greater than or equal to -1', {});
  if (!Number.isSafeInteger(maxMessages) || maxMessages <= 0)
    throw new RemoteError('gateway/bad-request', 'maxMessages must be a positive safe integer', {});
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMER_DELAY_MS)
    throw new RemoteError('gateway/bad-request', 'timeoutMs must be a positive supported timer delay', {});
  signal.throwIfAborted();

  const sessionId = request.sessionId;
  const deadlineAbort = new AbortController();
  const timeoutReason = new Error('session/wait-timeout');
  const timer = setTimeout(() => deadlineAbort.abort(timeoutReason), timeoutMs);
  timer.unref?.();
  const waitSignal = AbortSignal.any([signal, deadlineAbort.signal]);

  let revision = 0, wake, closed = false;
  const releases = [];
  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    deadlineAbort.abort(timeoutReason);
    wake?.();
    for (const release of releases.splice(0).reverse()) void release();
  }
  function changed(changedId) {
    if (changedId === sessionId) { revision++; wake?.(); }
  }

  let currentState;
  let reason = 'timeout';
  try {
    waitSignal.addEventListener('abort', close, {once:true});
    releases.push(() => waitSignal.removeEventListener('abort', close));
    releases.push(ctx.effect(() => close, 'passive Session wait'));
    for (const event of ['session/event', 'session/created', 'session/disposed'])
      releases.push(ctx.on(event, session => changed(session.id), {global:true}));
    for (const event of ['agent/status', 'agent/created', 'agent/disposed'])
      releases.push(ctx.on(event, ({agent}) => changed(agent.id), {global:true}));

    while (!waitSignal.aborted) {
      const cut = revision;
      const state = await readSessionState(ctx, history, RemoteError, sessionId, waitSignal);
      if (waitSignal.aborted) break;
      if (cut !== revision) continue;
      currentState = state;
      if (state.pendingInput.length > 0) { reason = 'input-required'; break; }
      if (!state.running) {
        if (!state.active) { reason = 'idle'; break; }
        const agent = ctx.get('agents')?.get(sessionId);
        const sessions = ctx.get('sessions');
        if (!agent || (sessions && sessions.get(sessionId) !== agent.session)) continue;
        if (typeof agent.whenIdle === 'function') {
          const stateMoved = new Promise(resolve => { wake = () => resolve('state-changed'); });
          const outcome = await Promise.race([agent.whenIdle().then(() => 'idle'), stateMoved]);
          wake = undefined;
          if (outcome === 'state-changed' || cut !== revision || ctx.get('agents')?.get(sessionId) !== agent) continue;
        }
        reason = 'idle';
        break;
      }
      if (cut === revision && !waitSignal.aborted) {
        await new Promise(resolve => { wake = resolve; });
        wake = undefined;
      }
    }
  } catch (error) {
    if (signal.aborted) throw signal.reason;
    const isTimeout = deadlineAbort.signal.aborted && (
      error === timeoutReason || error?.cause === timeoutReason || error?.cause?.cause === timeoutReason
    );
    if (!isTimeout) throw error;
  } finally {
    close();
  }

  signal.throwIfAborted();
  if (currentState === undefined)
    throw new RemoteError('session/wait-timeout', 'No Session state arrived before the wait deadline', {});
  const output = await history.assistantOutput(sessionId, afterSeq, currentState.cursor, maxMessages, signal);
  return {reason, state:currentState, output};
}
