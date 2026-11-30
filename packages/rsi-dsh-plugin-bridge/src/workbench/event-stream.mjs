const MAX_PENDING_SEGMENTS = 64;

/** The release's passive ready/event contract, driven by the owning Cordis scope. */
export async function* observeSessionEvents(ctx, id, signal, {RemoteError, Deque}) {
  signal.throwIfAborted();
  const pending = new Deque();
  let wake, closed = false, first, next, tail, overflow;
  const releases = [];
  function close() {
    if (closed) return;
    closed = true;
    pending.clear();
    tail = undefined;
    wake?.();
    for (const release of releases.splice(0).reverse()) void release();
  }
  function recordFirst(seq) {
    first = first === undefined ? seq : Math.min(first, seq);
  }
  function pushSegment(segment, front = false) {
    if (pending.size >= MAX_PENDING_SEGMENTS) {
      overflow = new RemoteError('gateway/resource-exhausted', 'session event observer backlog exceeded capacity', {});
      close();
      return;
    }
    if (front) {
      pending.pushFront(segment);
      tail ??= segment;
    } else {
      pending.pushBack(segment);
      tail = segment;
    }
  }
  try {
    signal.addEventListener('abort', close, {once: true});
    releases.push(() => signal.removeEventListener('abort', close));
    releases.push(ctx.effect(() => close, 'passive Session events'));
    releases.push(ctx.on('session/event', (session, event) => {
      if (session.id !== id) return;
      recordFirst(event.seq);
      const stored = typeof session.eventAt === 'function' && event.seq < session.seq && session.eventAt(event.seq) === event;
      if (stored && tail && tail.session === session && pending.size > 0 && event.seq === tail.end) {
        tail.end = event.seq + 1;
      } else if (stored) {
        pushSegment({session, start: event.seq, end: event.seq + 1});
      } else {
        pushSegment({event});
      }
      wake?.();
    }, {global: true}));
    releases.push(ctx.on('session/created', session => {
      if (session.id !== id) return;
      if (session.firstLiveSeq < session.seq) recordFirst(session.firstLiveSeq);
      pushSegment({session, start: session.firstLiveSeq, end: session.seq}, true);
      wake?.();
    }, {global: true}));
    yield {type: 'ready'};
    while (!closed) {
      if (!pending.size) {
        await new Promise(resolve => { wake = resolve; });
        wake = undefined;
        if (overflow) throw overflow;
        continue;
      }
      const item = pending.popFront();
      if (!pending.size) tail = undefined;
      next ??= first;
      const start = item.event?.seq ?? Math.max(next ?? 0, item.start ?? item.session.firstLiveSeq);
      const end = item.event ? start + 1 : item.end;
      for (let seq = start; seq < end; seq++) {
        if (overflow) throw overflow;
        if (closed) return;
        const event = item.event ?? item.session.eventAt(seq);
        if (!event)
          throw new RemoteError('gateway/internal', 'session event stream skipped seq ' + (next ?? seq), {});
        if (next !== undefined && event.seq < next) continue;
        if (next !== undefined && event.seq !== next)
          throw new RemoteError('gateway/internal', 'session event stream skipped seq ' + next, {});
        next = event.seq + 1;
        yield {type: 'event', event};
      }
    }
    if (overflow) throw overflow;
  } finally {
    close();
  }
}
