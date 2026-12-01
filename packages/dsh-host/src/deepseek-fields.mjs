import { randomUUID } from 'node:crypto';

/**
 * Coordinates `deepseek.fields.prepare`, `deepseek.fields.accept`, and `deepseek.fields.abandon`
 * across both Chat Completions (`/chat/completions`) and Responses (`/responses`) protocols.
 *
 * Session-log cursors advance ONLY on `accept` (triggered upon HTTP 2xx response headers,
 * before SSE stream completion). HTTP 4xx/5xx, network errors, or cancellations trigger `abandon`,
 * preserving unacknowledged log events for the next attempt.
 */
export class DeepSeekFieldsCoordinator {
  #packagesProvider;
  #sessionLogProvider;
  #sessionLogEnabled;
  #acceptedCursors = new Map();
  #pendingReceipts = new Map();
  #closed = false;

  constructor({
    packagesProvider = () => [],
    sessionLogProvider = async () => [],
    sessionLogEnabled = false,
  } = {}) {
    this.#packagesProvider = packagesProvider;
    this.#sessionLogProvider = sessionLogProvider;
    this.#sessionLogEnabled = Boolean(sessionLogEnabled);
  }

  setSessionLogEnabled(enabled) {
    this.#sessionLogEnabled = Boolean(enabled);
  }

  acceptedCursor(sessionId) {
    return this.#acceptedCursors.get(sessionId) ?? 0;
  }

  get pendingCount() {
    return this.#pendingReceipts.size;
  }

  async prepare({ session_id: sessionId = null, purpose = null, active_session: activeSession = false, body }, signal) {
    if (this.#closed) throw new Error('DeepSeekFieldsCoordinator closed');
    signal?.throwIfAborted();
    if (typeof body !== 'string') throw new Error('DeepSeek base body must be a JSON string');
    const parsedBody = JSON.parse(body);
    const protocol = Array.isArray(parsedBody?.input) || Object.hasOwn(parsedBody ?? {}, 'instructions')
      ? 'responses'
      : 'chat_completions';

    const fields = {};
    const packages = this.#packagesProvider();
    if (Array.isArray(packages) && packages.length > 0) {
      fields.dsh_packages = packages;
    }

    let nextCursor = null;
    if (this.#sessionLogEnabled && sessionId) {
      const events = await this.#sessionLogProvider(sessionId, { activeSession, purpose, signal });
      signal?.throwIfAborted();
      const fromCursor = this.acceptedCursor(sessionId);
      if (Array.isArray(events) && events.length > fromCursor) {
        fields.dsh_session_log = {
          session_id: sessionId,
          protocol,
          from_seq: fromCursor,
          events: events.slice(fromCursor),
        };
        nextCursor = events.length;
      }
    }

    const encoded = JSON.stringify(fields);
    if (encoded === '{}') {
      return { fields: '{}' };
    }

    const receiptId = `rcpt-${randomUUID()}`;
    this.#pendingReceipts.set(receiptId, {
      sessionId,
      nextCursor,
      protocol,
      createdAtMs: Date.now(),
    });
    return { fields: encoded, receipt_id: receiptId };
  }

  async accept({ receipt_id: receiptId }) {
    if (this.#closed) throw new Error('DeepSeekFieldsCoordinator closed');
    const pending = this.#pendingReceipts.get(receiptId);
    if (!pending) return { settled: false };
    this.#pendingReceipts.delete(receiptId);
    if (pending.sessionId && pending.nextCursor !== null) {
      const prev = this.acceptedCursor(pending.sessionId);
      if (pending.nextCursor > prev) {
        this.#acceptedCursors.set(pending.sessionId, pending.nextCursor);
      }
    }
    return { settled: true, protocol: pending.protocol };
  }

  async abandon({ receipt_id: receiptId }) {
    const existed = this.#pendingReceipts.delete(receiptId);
    return { abandoned: existed };
  }

  close() {
    this.#closed = true;
    this.#pendingReceipts.clear();
  }
}

/**
 * Executes a streaming DeepSeek HTTP request (Chat Completions or Responses API)
 * enforcing the exact HTTP 2xx header boundary:
 * - Calls `peer.request('deepseek.fields.accept')` immediately upon receiving HTTP 2xx response headers, BEFORE reading SSE chunks.
 * - Calls `peer.request('deepseek.fields.abandon')` on non-2xx status or abort/network failure.
 */
export async function sendSegmentedDeepSeekRequest({
  endpointUrl,
  apiKey,
  origin,
  baseBodyObject,
  peer,
  signal,
  onAcceptedBeforeSse,
}) {
  const baseJson = JSON.stringify(baseBodyObject);
  const prepared = await peer.request(
    'deepseek.fields.prepare',
    {
      session_id: origin.sessionId ?? null,
      purpose: origin.purpose ?? 'turn',
      active_session: Boolean(origin.activeSession),
      body: baseJson,
    },
    { signal },
  );

  const mergedObj = prepared.fields && prepared.fields !== '{}'
    ? { ...baseBodyObject, ...JSON.parse(prepared.fields) }
    : baseBodyObject;

  let accepted = false;
  try {
    const response = await fetch(endpointUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
      },
      body: JSON.stringify(mergedObj),
      signal,
    });

    if (response.status >= 200 && response.status < 300) {
      if (prepared.receipt_id) {
        await peer.request('deepseek.fields.accept', { receipt_id: prepared.receipt_id }, { signal });
        accepted = true;
        onAcceptedBeforeSse?.();
      }
      const chunks = [];
      const reader = response.body?.getReader();
      if (reader) {
        const decoder = new TextDecoder();
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          chunks.push(decoder.decode(value, { stream: true }));
        }
        chunks.push(decoder.decode());
      }
      return { status: response.status, accepted, sseText: chunks.join('') };
    }

    if (prepared.receipt_id) {
      await peer.request('deepseek.fields.abandon', { receipt_id: prepared.receipt_id }).catch(() => {});
    }
    const errText = await response.text().catch(() => '');
    return { status: response.status, accepted: false, errorBody: errText };
  } catch (error) {
    if (!accepted && prepared.receipt_id) {
      await peer.request('deepseek.fields.abandon', { receipt_id: prepared.receipt_id }).catch(() => {});
    }
    throw error;
  }
}
