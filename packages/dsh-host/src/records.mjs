import { randomUUID } from 'node:crypto';

export const DSH_PLUGIN_PRODUCER = 'rsiversi.dsh';

const PLUGIN_RECORD_PREFIXES = [
  'action-cards/decision',
  'feedback/record',
  'hook/',
  'session-log-deepseek/',
];

export function isPluginRecordType(type) {
  return typeof type === 'string' && PLUGIN_RECORD_PREFIXES.some(prefix =>
    prefix.endsWith('/') ? type.startsWith(prefix) : type === prefix,
  );
}

/**
 * Splits DSH feedback and plugin events onto native RSIversi contracts (`rsi-session-api` v43):
 * - `feedback/message-put` & `feedback/message-delete` -> `session/change-message-feedback` (`MessageFeedbackChange`)
 * - `action-cards/decision`, `feedback/record`, `hook/*`, `session-log-deepseek/*` -> `session/append-plugin-records` (`AppendPluginRecordsRequest`, `producer = "rsiversi.dsh"`)
 */
export class DshRecordRouter {
  #invokeHandle;

  constructor(invokeHandle) {
    this.#invokeHandle = invokeHandle;
  }

  async dispatch(target, type, data, signal) {
    const normalizedTarget = typeof target === 'string'
      ? { session_id: target, header_key: data?.headerKey ?? '0'.repeat(64) }
      : target;
    if (!normalizedTarget?.session_id) {
      throw new Error('session_id is required');
    }

    if (type === 'feedback/message-put') {
      const seq = data?.messageSeq ?? data?.targetEventSeq;
      if (!Number.isSafeInteger(seq) || seq < 1) {
        throw new Error('feedback/message-put requires positive messageSeq');
      }
      const rating = data.rating === 'up' || data.rating === 'positive'
        ? 'positive'
        : data.rating === 'down' || data.rating === 'negative'
          ? 'negative'
          : null;
      if (!rating) {
        throw new Error('feedback/message-put rating must be "up"/"positive" or "down"/"negative"');
      }
      const note = typeof data.comment === 'string' && data.comment.trim()
        ? data.comment
        : typeof data.note === 'string' && data.note.trim()
          ? data.note
          : undefined;
      return this.#invokeHandle.invoke(
        { operation: 'session/change-message-feedback', protocol: 'rsi-session-api', shape: 'mutation' },
        {
          session_id: normalizedTarget.session_id,
          target: normalizedTarget,
          input: {
            message_seq: seq,
            if_version: data.ifVersion ?? null,
            value: {
              rating,
              ...(data.category ? { category: data.category } : {}),
              ...(note !== undefined ? { note } : {}),
            },
          },
        },
        signal,
      );
    }

    if (type === 'feedback/message-delete') {
      const seq = data?.messageSeq ?? data?.targetEventSeq;
      if (!Number.isSafeInteger(seq) || seq < 1) {
        throw new Error('feedback/message-delete requires positive messageSeq');
      }
      return this.#invokeHandle.invoke(
        { operation: 'session/change-message-feedback', protocol: 'rsi-session-api', shape: 'mutation' },
        {
          session_id: normalizedTarget.session_id,
          target: normalizedTarget,
          input: {
            message_seq: seq,
            if_version: data.ifVersion ?? null,
            value: null,
          },
        },
        signal,
      );
    }

    if (isPluginRecordType(type)) {
      const factAnchor = Number.isSafeInteger(data?.factAnchor) && data.factAnchor >= 0 ? data.factAnchor : 0;
      const requestId = data?.requestId ?? `dsh-rec-${randomUUID()}`;
      return this.#invokeHandle.invoke(
        { operation: 'session/append-plugin-records', protocol: 'rsi-session-api', shape: 'mutation' },
        {
          session_id: normalizedTarget.session_id,
          target: normalizedTarget,
          input: {
            request_id: requestId,
            producer: DSH_PLUGIN_PRODUCER,
            records: [
              {
                fact_anchor: factAnchor,
                kind: type,
                payload: data ?? null,
              },
            ],
          },
        },
        signal,
      );
    }

    throw new Error(`Unsupported DSH record type: ${type}`);
  }
}
