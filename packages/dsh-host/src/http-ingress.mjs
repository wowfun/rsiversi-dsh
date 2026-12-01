import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const INLINE_HTTP_BODY_BYTES = 128 * 1024;
const FRAGMENT_BYTES = 512 * 1024;

/** Constant-time HMAC-SHA256 webhook signature verifier (`sha256=<hex>`). */
export function verifyWebhookSignature(secret, rawBodyBuffer, headerValue) {
  if (typeof secret !== 'string' || !secret || typeof headerValue !== 'string') return false;
  const match = /^sha256=([a-f0-9]{64})$/i.exec(headerValue.trim());
  if (!match) return false;
  const expected = createHmac('sha256', secret).update(rawBodyBuffer).digest();
  const provided = Buffer.from(match[1], 'hex');
  if (expected.length !== provided.length) return false;
  return timingSafeEqual(expected, provided);
}

/**
 * Routes `/plugins-http/<host_id>/<plugin_slug>` HTTP, PublicWebhook, and WebSocket frames
 * inside `@rsiversi/dsh-host`, supporting paged `plugin.body.read` transfers above 128 KiB.
 */
export class DshHttpRouter {
  #routes = new Map();
  #activeWs = new Set();
  #pagedResponses = new Map();
  #closed = false;

  register(slug, { access = 'authenticated_device', onHttp, onWsFrame }) {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(slug)) throw new Error(`Invalid plugin HTTP slug: ${slug}`);
    if (!['owner_only', 'authenticated_device', 'public_webhook'].includes(access)) {
      throw new Error(`Invalid plugin route access: ${access}`);
    }
    this.#routes.set(slug, { slug, access, onHttp, onWsFrame });
    return () => this.#routes.delete(slug);
  }

  routeManifest() {
    return Object.fromEntries([...this.#routes.entries()].map(([slug, entry]) => [slug, entry.access]));
  }

  get activeWebSocketFrames() {
    return this.#activeWs.size;
  }

  readPagedBodyFragment(payload) {
    const token = payload?.token;
    const offset = payload?.offset;
    if (typeof token !== 'string' || !Number.isSafeInteger(offset) || offset < 0) {
      throw new Error('Invalid plugin.body.read arguments');
    }
    const buf = this.#pagedResponses.get(token);
    if (!buf || offset >= buf.length) {
      throw new Error('Unknown or exhausted plugin body token');
    }
    const end = Math.min(offset + FRAGMENT_BYTES, buf.length);
    const data = buf.subarray(offset, end).toString('base64');
    if (end >= buf.length) {
      this.#pagedResponses.delete(token);
    }
    return { offset, data };
  }

  async #resolveRequestBody(payload, pullFragment, signal) {
    if (payload?.body_paged) {
      const { token, bytes } = payload.body_paged;
      if (typeof token !== 'string' || !Number.isSafeInteger(bytes) || bytes < 0 || bytes > 8 * 1024 * 1024) {
        throw new Error('Invalid body_paged descriptor');
      }
      if (typeof pullFragment !== 'function') {
        throw new Error('body_paged requires peer request callback');
      }
      const chunks = [];
      let received = 0;
      while (received < bytes) {
        const frag = await pullFragment('plugin.body.read', { token, offset: received }, signal);
        if (!frag || frag.offset !== received || typeof frag.data !== 'string') {
          throw new Error('Invalid plugin.body.read fragment');
        }
        const buf = Buffer.from(frag.data, 'base64');
        if (buf.length === 0 || received + buf.length > bytes) {
          throw new Error('Out-of-bounds plugin.body.read chunk');
        }
        chunks.push(buf);
        received += buf.length;
      }
      return Buffer.concat(chunks, bytes);
    }
    return Buffer.from(payload?.body_base64 ?? '', 'base64');
  }

  async handleHttpRequest(payload, signal, pullFragment = null) {
    if (this.#closed) throw new Error('HTTP router closed');
    const { plugin, method, path, query, headers = [], is_owner: isOwner = false } = payload;
    const entry = this.#routes.get(plugin);
    if (!entry || !entry.onHttp) {
      return {
        status: 404,
        headers: [['content-type', 'application/json']],
        body_base64: Buffer.from(JSON.stringify({ error: 'unknown_plugin_route' })).toString('base64'),
      };
    }
    if (entry.access === 'owner_only' && !isOwner) {
      return {
        status: 403,
        headers: [['content-type', 'application/json']],
        body_base64: Buffer.from(JSON.stringify({ error: 'owner_required' })).toString('base64'),
      };
    }
    const normalizedHeaders = new Map();
    for (const [k, v] of headers) {
      const lower = String(k).toLowerCase();
      if (entry.access === 'public_webhook' && lower === 'cookie') {
        throw new Error('Security invariant violation: Cookie header reached PublicWebhook handler');
      }
      normalizedHeaders.set(lower, String(v));
    }
    const rawBody = await this.#resolveRequestBody(payload, pullFragment, signal);
    const response = await entry.onHttp(
      {
        method,
        path,
        query: query ?? null,
        headers: normalizedHeaders,
        isOwner: entry.access === 'public_webhook' ? false : Boolean(isOwner),
        rawBody,
      },
      signal,
    );
    const status = response?.status ?? 200;
    const outHeaders = response?.headers ?? [['content-type', 'application/json']];
    const bodyBytes = Buffer.isBuffer(response?.body)
      ? response.body
      : typeof response?.body === 'string'
        ? Buffer.from(response.body, 'utf8')
        : Buffer.from(JSON.stringify(response?.json ?? { ok: true }), 'utf8');
    if (bodyBytes.length > INLINE_HTTP_BODY_BYTES && typeof pullFragment === 'function') {
      const token = `dsh-rbody-${randomBytes(16).toString('hex')}`;
      this.#pagedResponses.set(token, bodyBytes);
      if (this.#pagedResponses.size > 64) {
        const oldest = this.#pagedResponses.keys().next().value;
        this.#pagedResponses.delete(oldest);
      }
      return {
        status,
        headers: outHeaders,
        body_paged: { token, bytes: bodyBytes.length },
      };
    }
    return {
      status,
      headers: outHeaders,
      body_base64: bodyBytes.toString('base64'),
    };
  }

  async handleWsFrame(payload, signal) {
    if (this.#closed) throw new Error('HTTP router closed');
    const { plugin, path, text } = payload;
    const entry = this.#routes.get(plugin);
    if (!entry || entry.access === 'public_webhook' || !entry.onWsFrame) {
      throw new Error(`WebSocket route unavailable: ${plugin}`);
    }
    const token = {};
    this.#activeWs.add(token);
    try {
      const replyText = await entry.onWsFrame({ path, text }, signal);
      return { reply_text: replyText ?? null };
    } finally {
      this.#activeWs.delete(token);
    }
  }

  async close() {
    this.#closed = true;
    this.#pagedResponses.clear();
    while (this.#activeWs.size > 0) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
  }
}
