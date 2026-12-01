import { createHmac, timingSafeEqual } from 'node:crypto';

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
 * inside `@rsiversi/dsh-host`.
 */
export class DshHttpRouter {
  #routes = new Map();
  #activeWs = new Set();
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

  async handleHttpRequest(payload, signal) {
    if (this.#closed) throw new Error('HTTP router closed');
    const { plugin, method, path, query, headers = [], is_owner: isOwner = false, body_base64: bodyBase64 = '' } = payload;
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
    // Defense-in-depth: PublicWebhook routes must never carry Cookie headers or owner privileges.
    const normalizedHeaders = new Map();
    for (const [k, v] of headers) {
      const lower = String(k).toLowerCase();
      if (entry.access === 'public_webhook' && lower === 'cookie') {
        throw new Error('Security invariant violation: Cookie header reached PublicWebhook handler');
      }
      normalizedHeaders.set(lower, String(v));
    }
    const rawBody = Buffer.from(bodyBase64, 'base64');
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
    while (this.#activeWs.size > 0) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
  }
}
