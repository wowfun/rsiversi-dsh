import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {execFileSync} from 'node:child_process';
import {createRequire} from 'node:module';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {test} from 'node:test';
import {workbenchOwners} from '../../src/workbench/owner.mjs';
import {observeSessionEvents} from '../../src/workbench/event-stream.mjs';
import {workbenchControl} from '../../src/workbench/control.mjs';
import {workbenchHistory} from '../../src/workbench/history.mjs';
import {workspaceController} from '../../src/workbench/workspace-controller.mjs';
import {sessionSummary,sessionController} from '../../src/workbench/session-controller.mjs';
import {waitSessionState} from '../../src/workbench/session-state.mjs';
import {historyCapture,historyPage} from '../fixtures/history-page.mjs';

const root = process.env.RSI_DSH_COHORT ?? process.env.RSI_DSH_MARKET_COHORT;

test('A19: sessionSummary preserves parentSessionId on ordinary forks and marks only subagents as origin: subagent', () => {
  const ctx = {get: () => undefined};
  const ordinaryFork = sessionSummary(ctx, {
    id: 'fork-1', cwd: '/work', updatedAt: 10, blank: false, running: false, parent: 'root-1',
  });
  assert.equal(ordinaryFork.parentSessionId, 'root-1');
  assert.equal(ordinaryFork.origin, undefined);

  const subagentChild = sessionSummary(ctx, {
    id: 'child-1', cwd: '/work', updatedAt: 11, blank: false, running: true, parent: 'root-1', subagent: true,
  });
  assert.equal(subagentChild.parentSessionId, 'root-1');
  assert.equal(subagentChild.origin, 'subagent');
});

test('A13 & A14: projection routing skips unwatched sessions and bounds slow subscriber backlogs while preserving exact per-event frames', async () => {
  const control = workbenchControl(async () => true, {maxBacklog: 8});
  const watchA = new AbortController();
  const streamA = control.observeProjections({sessionId: 'A'}, watchA.signal);
  assert.deepEqual((await streamA.next()).value, {type: 'ready'});

  let intermediatesOnB = 0;
  const ownerB = control.open('B', {asOfSeq: 0, values: {title: 'b0'}});
  ownerB.publish({asOfSeq: 100, values: {title: 'b100'}}, function* () {
    for (let s = 1; s < 100; s++) { intermediatesOnB++; yield {asOfSeq: s, values: {title: 'b' + s}}; }
  });
  assert.equal(intermediatesOnB, 0, 'watching A alone must not reconstruct intermediate frames for B');

  const stop = new AbortController();
  const stream = control.control(stop.signal, id => id === 'allowed');
  const first = await stream.next();
  assert.equal(first.value.type, 'baseline');

  const allowed = control.open('allowed', {asOfSeq: 0, values: {title: 'v0'}});
  const denied = control.open('denied', {asOfSeq: 0, values: {title: 'secret'}});
  for (let i = 1; i <= 50; i++) {
    denied.publish({asOfSeq: i, values: {title: 'secret-' + i}});
  }
  for (let i = 1; i <= 3; i++) {
    allowed.publish({asOfSeq: i, values: {title: 'v' + i}});
  }
  for (let i = 0; i <= 3; i++) {
    const frame = (await stream.next()).value;
    assert.equal(frame.sessionId, 'allowed');
    assert.equal(frame.seq, i);
  }

  for (let i = 4; i <= 20; i++) {
    allowed.publish({asOfSeq: i, values: {title: 'v' + i}});
  }
  await assert.rejects(stream.next(), /backlog exceeded capacity/);

  watchA.abort();
  stop.abort();
  ownerB.close();
  allowed.close();
  denied.close();
  control.close();
});

test('A13: paused observeSessionEvents coalesces burst events into one segment range and delivers in order', async () => {
  const bus = new EventEmitter();
  const ctx = {
    on(event, fn) { bus.on(event, fn); return () => bus.off(event, fn); },
    effect(setup) { const dispose = setup(); return dispose; },
  };
  class FakeDeque {
    items = [];
    get size() { return this.items.length; }
    pushBack(v) { this.maxSize = Math.max(this.maxSize ?? 0, this.items.push(v)); }
    pushFront(v) { this.items.unshift(v); this.maxSize = Math.max(this.maxSize ?? 0, this.items.length); }
    popFront() { return this.items.shift(); }
    clear() { this.items.length = 0; }
  }
  let createdDeque;
  function DequeWrapper() { createdDeque = new FakeDeque(); return createdDeque; }
  const stop = new AbortController();
  const stream = observeSessionEvents(ctx, 's1', stop.signal, {RemoteError: Error, Deque: DequeWrapper});
  assert.deepEqual((await stream.next()).value, {type: 'ready'});

  const events = [];
  const session = {
    id: 's1', firstLiveSeq: 0,
    get seq() { return events.length; },
    eventAt(seq) { return events[seq]; },
  };
  for (let i = 0; i < 100; i++) {
    const ev = {seq: i, type: 'turn/start', data: {turn: i + 1}};
    events.push(ev);
    bus.emit('session/event', session, ev);
  }
  assert.equal(createdDeque.maxSize, 1, '100 paused events coalesce into one trailing segment');
  for (let i = 0; i < 100; i++) {
    const item = (await stream.next()).value;
    assert.equal(item.event.seq, i);
  }
  stop.abort();
});

test('A17: archiveSession isolates slow plugin callbacks per session while keeping native archive metadata ordered', async () => {
  const archivedSnapshots = [];
  const nativeArchived = new Set();
  const aHookEntered = Promise.withResolvers(), aHookRelease = Promise.withResolvers();
  const nativeCalls = [];
  const scope = {
    workspaceMetadata: {archived: ids => archivedSnapshots.push([...ids])},
    async workspace(op) {
      nativeCalls.push([op.type, op.session]);
      if (op.type === 'archive_activity') return {status: 'ready', activity: []};
      if (op.type === 'archive') {
        nativeArchived.add(op.session);
        return {status: 'applied', changed: true, archivedSessionIds: [...nativeArchived]};
      }
      throw Error('unexpected workspace op ' + op.type);
    },
  };
  class BaseService {
    constructor(ctx) { this.ctx = ctx; }
  }
  const Controller = workspaceController(BaseService, scope, Error);
  const ctx = {
    logger: {warn() {}},
    async waterfall() { return []; },
    async parallel(hook, req) {
      if (hook === 'workspace/session-archived' && req.sessionId === 'session-a') {
        aHookEntered.resolve();
        await aHookRelease.promise;
      }
    },
  };
  const controller = new Controller(ctx);
  const sig = new AbortController().signal;
  const archiveA = controller.archiveSession({sessionId: 'session-a'}, sig);
  await aHookEntered.promise;

  // While Session A is parked in its post-archive plugin hook, Session B must complete immediately!
  const resB = await controller.archiveSession({sessionId: 'session-b'}, sig);
  assert.deepEqual(resB.archivedSessionIds, ['session-a', 'session-b']);
  assert.deepEqual(archivedSnapshots, [['session-a'], ['session-a', 'session-b']]);

  aHookRelease.resolve();
  const resA = await archiveA;
  assert.deepEqual(resA.archivedSessionIds, ['session-a']);
});

test('A20: waitSessionState handles idle, input-required, timeout with newest-first assistant output, and cancellation', async () => {
  class RemoteError extends Error {
    constructor(code, message, details) { super(message); this.code = code; this.details = details; }
  }
  const bus = new EventEmitter();
  const agents = new Map();
  let pendingEvents = [];
  const services = {
    agents,
    typertGateway: {getPendingRemoteEvents: () => pendingEvents},
  };
  const ctx = {
    get: name => services[name],
    on(event, fn) { bus.on(event, fn); return () => bus.off(event, fn); },
    effect(setup) { return setup(); },
  };
  const assistantEvents = [
    {seq: 1, type: 'assistant/message', data: {text: 'first'}},
    {seq: 3, type: 'assistant/message', data: {text: 'second'}},
    {seq: 5, type: 'assistant/message', data: {text: 'third'}},
  ];
  const history = {
    async assistantOutput(_id, afterSeq, throughSeq, maxMessages) {
      const records = [];
      for (let i = assistantEvents.length - 1; i >= 0; i--) {
        const ev = assistantEvents[i];
        if (ev.seq <= throughSeq && ev.seq > afterSeq) {
          if (records.length === maxMessages) return {records, truncated: true};
          records.push({type: 'event', event: ev});
        }
      }
      return {records, truncated: false};
    },
  };

  // Invalid parameters reject immediately:
  await assert.rejects(waitSessionState(ctx, history, RemoteError, {sessionId: 's1', afterSeq: -2}, new AbortController().signal), {code: 'gateway/bad-request'});
  await assert.rejects(waitSessionState(ctx, history, RemoteError, {sessionId: 's1', maxMessages: 0}, new AbortController().signal), {code: 'gateway/bad-request'});
  await assert.rejects(waitSessionState(ctx, history, RemoteError, {sessionId: 's1', timeoutMs: 0}, new AbortController().signal), {code: 'gateway/bad-request'});

  // 1. Pending question returns `input-required`:
  agents.set('s1', {id: 's1', status: 'running', session: {id: 's1', seq: 6, header: {cwd: '/work'}}, inbox: {nextTurn: [], nextStep: []}});
  pendingEvents = [{agentId: 's1', event: 'user-questions/request'}];
  const inputReq = await waitSessionState(ctx, history, RemoteError, {sessionId: 's1', afterSeq: 0, maxMessages: 2}, new AbortController().signal);
  assert.equal(inputReq.reason, 'input-required');
  assert.deepEqual(inputReq.state.pendingInput, ['question']);
  assert.deepEqual(inputReq.output.records.map(r => r.event.seq), [5, 3]);
  assert.equal(inputReq.output.truncated, true);

  // 2. Running session hitting deadline returns `timeout` with latest observed state:
  pendingEvents = [];
  const timedOut = await waitSessionState(ctx, history, RemoteError, {sessionId: 's1', timeoutMs: 25}, new AbortController().signal);
  assert.equal(timedOut.reason, 'timeout');
  assert.equal(timedOut.state.running, true);

  // 3. Transition from running -> idle wakes and returns `idle`:
  setTimeout(() => {
    agents.get('s1').status = 'idle';
    bus.emit('agent/status', {agent: {id: 's1'}});
  }, 15);
  const becameIdle = await waitSessionState(ctx, history, RemoteError, {sessionId: 's1', timeoutMs: 2000, afterSeq: 2}, new AbortController().signal);
  assert.equal(becameIdle.reason, 'idle');
  assert.deepEqual(becameIdle.output.records.map(r => r.event.seq), [5, 3]);
  assert.equal(becameIdle.output.truncated, false);

  // 4. Caller cancellation rejects with caller's abort reason:
  agents.get('s1').status = 'running';
  const callerAbort = new AbortController();
  const customReason = new Error('caller-cancelled');
  setTimeout(() => callerAbort.abort(customReason), 15);
  await assert.rejects(
    waitSessionState(ctx, history, RemoteError, {sessionId: 's1', timeoutMs: 5000}, callerAbort.signal),
    err => err === customReason,
  );
});

test('A11 & A15: concurrent cold-session open isolates caller cancellation and page bounds control-only runs', {skip: !root}, async t => {
  const require = createRequire(join(root, 'package.json'));
  const load = name => import(pathToFileURL(require.resolve('@deepseek-ai/' + name)));
  const ctx = new (await load('cordis')).Context();
  t.after(() => ctx.fiber.dispose());
  await ctx.plugin((await load('dsh-session-projection')).default);
  const api = Object.assign({}, await load('dsh-session'), await load('dsh-session/surface'), await load('dsh-util-values'));
  const {RemoteError} = await load('dsh-typert-protocol');

  const base = {model: {deployment: 'native', model: 'configured'}, reasoning_effort: 'low'};
  const controls = Array.from({length: 128}, (_, i) => ({
    kind: 'model', seq: i + 1, after_fact_seq: 0, time: i + 1,
    selection: {model: {deployment: 'native', model: 'm-' + i}, reasoning_effort: i % 2 ? 'high' : 'low'},
  }));
  const meta = {
    id: 'cold-shared', cwd: '/work', created_at: 1, inherited: true, through: 0,
    model_baseline: base, model_selection: controls.at(-1).selection,
    selection_cursor: {kind: 'durable', fact_seq: 0, control_seq: controls.length},
  };

  let attempts = 0;
  const firstEntered = Promise.withResolvers();
  const owners = workbenchOwners({
    ctx, api, llm: await load('dsh-llm'),
    read: async () => { throw Error('unused'); }, release: async () => {},
  });
  t.after(() => owners.close());

  const makeCall = (callerName, signal) => async op => {
    signal?.throwIfAborted();
    if (op.type === 'seed_open') {
      if (++attempts === 1) {
        assert.equal(callerName, 'A');
        firstEntered.resolve();
        await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), {once: true}));
      }
      assert.equal(callerName, 'B');
      return [{parent: 'parent-0', parent_time: 1, child: 'cold-shared', child_time: 1, after: 0, through: 0}];
    }
    if (op.type === 'controls') {
      const slice = controls.filter(c => c.seq > op.after_seq && c.seq <= op.through_seq).slice(0, 64);
      return historyPage(slice, slice.length === 64 ? slice.at(-1).seq : op.through_seq, op.offset);
    }
    if (op.type === 'page_close') return null;
    throw Error('unexpected ' + op.type);
  };

  const abortA = new AbortController(), abortB = new AbortController();
  const header = {version: 4, id: 'cold-shared', cwd: '/work', createdAt: 1, isSeeded: true};
  const openA = owners.open(header, meta, makeCall('A', abortA.signal), async () => {}, abortA.signal);
  await firstEntered.promise;
  const openB = owners.open(header, meta, makeCall('B', abortB.signal), async () => {}, abortB.signal);
  const cancelReason = new Error('reader-a-cancelled');
  abortA.abort(cancelReason);

  await assert.rejects(openA, err => err === cancelReason);
  const rowB = await openB;
  assert.equal(rowB.journal.session.seq, 129);
  assert.equal(attempts, 2);

  // Now verify A15: `history.page` with `maxMessages: 1` over 128 model controls bounds output!
  const uninheritedMeta = {...meta, inherited: false};
  const history = workbenchHistory({
    ctx, api, llm: await load('dsh-llm'), RemoteError,
    read: async (_id, op) => {
      if (op.type === 'open') return uninheritedMeta;
      if (op.type === 'capture') return historyCapture(uninheritedMeta, op, [], controls);
      if (op.type === 'controls') {
        const slice = controls.filter(c => c.seq > op.after_seq && c.seq <= op.through_seq).slice(0, 64);
        return historyPage(slice, slice.length === 64 ? slice.at(-1).seq : op.through_seq, op.offset);
      }
      return null;
    },
    release: async () => {},
    listChildren: async () => [],
    authorize: async () => {},
  });
  t.after(() => history.close());
  const firstPage = await history.page({address: {kind: 'session', sessionId: 'cold-shared'}, maxMessages: 1}, abortB.signal);
  assert.ok(firstPage.records.length <= 32, `expected bounded control page <= 32, got ${firstPage.records.length}`);
  assert.equal(firstPage.hasMore, true);

  // Walking backwards via beforeSeq collects all 128 records losslessly:
  const collected = [...firstPage.records];
  let cursor = firstPage.cursor, beforeSeq = firstPage.records[0].event.seq, more = firstPage.hasMore;
  while (more) {
    const next = await history.page({
      address: {kind: 'session', sessionId: 'cold-shared'},
      throughSeq: cursor, beforeSeq, maxMessages: 1,
    }, abortB.signal);
    collected.unshift(...next.records);
    more = next.hasMore;
    if (more) beforeSeq = next.records[0].event.seq;
  }
  assert.equal(collected.length, 128);
  assert.deepEqual(collected.map(r => r.event.seq), Array.from({length: 128}, (_, i) => i));
});

test('A21 & A22: build-workbench diagnoses current zero-WASM Host and Host launcher includes recovery UI', async t => {
  const companionRoot = resolve(import.meta.dirname, '../../../..');
  const rsiRoot = resolve(companionRoot, '../rsiversi');
  const tmp = await mkdtemp(join(tmpdir(), 'rsi-build-wb-check-'));
  t.after(() => rm(tmp, {recursive: true, force: true}));
  assert.throws(
    () => execFileSync(process.execPath, [join(companionRoot, 'scripts/build-workbench.mjs'), rsiRoot, tmp, tmp, join(tmp, 'out')], {
      cwd: companionRoot,
      encoding: 'utf8',
      stdio: 'pipe',
    }),
    /Historical React SDK entry.*build-market-document\.mjs/,
  );
  const hostHtml = await readFile(join(rsiRoot, 'apps/web/index.html'), 'utf8');
  const hostJs = await readFile(join(rsiRoot, 'apps/web/app.js'), 'utf8');
  assert.match(hostHtml, /id="login-form"/);
  assert.match(hostHtml, /id="session-recovery"/);
  assert.match(hostJs, /get\("brand"\) === "original"/);
});
