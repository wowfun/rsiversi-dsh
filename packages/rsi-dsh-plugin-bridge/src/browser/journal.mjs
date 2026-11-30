/** Finite canonical journal reads through one generation-fenced RSI Session. */
export class JournalWindow {
  constructor(read, session) { this.read = read; this.session = session; this.closed = false; this.segments = new Map(); }
  close() { this.closed = true; this.segments.clear(); }
  async resource(id, signal) {
    if (this.closed) throw new Error('Session occurrence retired');
    signal?.throwIfAborted();
    const request = { kind: 'read', source: 'rsi.extension.journal', id };
    const response = await this.read(request);
    signal?.throwIfAborted();
    if (this.closed || response.session_id !== this.session || response.request?.id !== id || response.value?.kind !== 'read')
      throw new Error('Journal response does not belong to this Session');
    return JSON.parse(response.value.text);
  }
  async head(signal) {
    const head = await this.resource('head', signal);
    if (!Array.isArray(head.segments) || head.segments.length > 256) throw new Error('Invalid journal head');
    const retained = new Set(head.segments.slice(-32).map(segment => segment.sha256));
    for (const key of this.segments.keys()) if (!retained.has(key)) this.segments.delete(key);
    return head;
  }
  async page(head, before = Infinity, count = 16, signal) {
    const segments = head.segments.filter(segment => segment.first < before).slice(-count);
    const chunks = [];
    for (const segment of segments) {
      let events = this.segments.get(segment.sha256);
      if (!events || events.length !== segment.count) {
        events = await this.resource(segment.sha256, signal);
        if (!Array.isArray(events) || events.length !== segment.count) throw new Error('Invalid journal segment');
        if (this.segments.size >= 32) this.segments.delete(this.segments.keys().next().value);
        this.segments.set(segment.sha256, events);
      }
      chunks.push(before === Infinity ? events : events.filter(event => event.seq < before));
    }
    const entries = chunks.flat();
    return { entries, hasMore: segments.length > 0 && segments[0] !== head.segments[0] };
  }
}
