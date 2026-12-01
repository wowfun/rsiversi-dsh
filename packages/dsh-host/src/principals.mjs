const OWNER_ONLY_DOMAINS = new Set([
  'provider-credentials',
  'providers',
  'profile-leaf',
  'host-profiles',
  'mcp',
  'mcp-ssh',
  'ssh-targets',
  'exa',
  'agent-presets',
  'device',
  'native-addons',
]);

const OWNER_ONLY_PROTOCOLS = new Set([
  'rsi.configuration.api',
  'rsi.device.api',
  'rsi.native.addons',
  'rsi.native-addons.api',
  'rsi.settings.api',
]);

function domainOf(operationId) {
  const idx = operationId.indexOf('/');
  return idx >= 0 ? operationId.slice(0, idx) : operationId;
}

function isOwnerOnlyMutation(call) {
  if (call.access === 'local') return true;
  if (call.shape !== 'mutation') return false;
  if (call.protocol && OWNER_ONLY_PROTOCOLS.has(call.protocol)) return true;
  return OWNER_ONLY_DOMAINS.has(domainOf(call.operation));
}

function extractTargetSessionId(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return undefined;
  const candidate = payload.session_id ?? payload.session ?? payload.id;
  return typeof candidate === 'string' && candidate.length > 0 ? candidate : undefined;
}

export class UnauthorizedPrincipalError extends Error {
  constructor(message = 'unauthorized principal operation') {
    super(message);
    this.code = 'unauthorized';
    this.status = 403;
  }
}

/** Request-scoped reverse-call handle bound to an incoming caller's authentic identity. */
export class RequestScopedHandle {
  #request;
  #origin;
  #deviceId;
  #isOwner;
  #signal;

  constructor(requestFn, { origin = 'device', deviceId = null, isOwner = false, signal } = {}) {
    this.#request = requestFn;
    this.#origin = origin;
    this.#deviceId = deviceId;
    this.#isOwner = origin === 'local' || Boolean(isOwner);
    this.#signal = signal;
  }

  get isOwner() {
    return this.#isOwner;
  }

  async invoke(call, payload) {
    if (this.#signal?.aborted) throw new UnauthorizedPrincipalError('caller cancelled');
    if (!this.#isOwner && isOwnerOnlyMutation(call)) {
      throw new UnauthorizedPrincipalError('owner authority required for configuration mutation');
    }
    return this.#request('plugin_host.reverse_call', {
      principal: { kind: 'request', origin: this.#origin, device_id: this.#deviceId, is_owner: this.#isOwner },
      operation: call.operation,
      protocol: call.protocol ?? null,
      shape: call.shape ?? 'query',
      payload,
    }, this.#signal);
  }
}

/** Background plugin handle sharing browser_owner session access without Local or config-write authority. */
export class BackgroundOwnerHandle {
  #request;
  #backgroundDeviceId;
  #browserOwnerId;
  #retiredSignal;

  constructor(requestFn, { backgroundDeviceId, browserOwnerId, retiredSignal }) {
    this.#request = requestFn;
    this.#backgroundDeviceId = backgroundDeviceId;
    this.#browserOwnerId = browserOwnerId;
    this.#retiredSignal = retiredSignal;
  }

  async invoke(call, payload, signal) {
    if (this.#retiredSignal?.aborted) throw new Error('plugin host shutting down');
    if (isOwnerOnlyMutation(call)) {
      throw new UnauthorizedPrincipalError('background handle cannot mutate configuration or credentials');
    }
    const combined = signal && this.#retiredSignal
      ? AbortSignal.any([signal, this.#retiredSignal])
      : (signal ?? this.#retiredSignal);
    return this.#request('plugin_host.reverse_call', {
      principal: {
        kind: 'background',
        device_id: this.#backgroundDeviceId,
        browser_owner_id: this.#browserOwnerId,
      },
      operation: call.operation,
      protocol: call.protocol ?? null,
      shape: call.shape ?? 'query',
      payload,
    }, combined);
  }
}

/** Read/stream-only Live Share handle restricted to an explicit session set and independent revocation token. */
export class ScopedReaderHandle {
  #request;
  #readerId;
  #allowedSessions;
  #revokedController = new AbortController();

  constructor(requestFn, { readerId, allowedSessions }) {
    this.#request = requestFn;
    this.#readerId = readerId;
    this.#allowedSessions = new Set(allowedSessions);
  }

  get revoked() {
    return this.#revokedController.signal.aborted;
  }

  revoke() {
    this.#revokedController.abort(new UnauthorizedPrincipalError('reader revoked'));
  }

  async invoke(call, payload, signal) {
    if (this.revoked) throw new UnauthorizedPrincipalError('reader revoked');
    if (call.shape === 'mutation' || call.access === 'local') {
      throw new UnauthorizedPrincipalError('scoped reader cannot invoke mutations or local operations');
    }
    const sessionId = extractTargetSessionId(payload);
    if (!sessionId || !this.#allowedSessions.has(sessionId)) {
      throw new UnauthorizedPrincipalError('target session outside scoped reader allowlist');
    }
    const combined = signal
      ? AbortSignal.any([signal, this.#revokedController.signal])
      : this.#revokedController.signal;
    return this.#request('plugin_host.reverse_call', {
      principal: {
        kind: 'scoped_reader',
        reader_id: this.#readerId,
        allowed_sessions: [...this.#allowedSessions],
      },
      operation: call.operation,
      protocol: call.protocol ?? null,
      shape: call.shape ?? 'query',
      payload,
    }, combined);
  }

  async *subscribe(call, sourceIterable) {
    if (this.revoked) throw new UnauthorizedPrincipalError('reader revoked');
    if (call.shape === 'mutation' || call.access === 'local') {
      throw new UnauthorizedPrincipalError('scoped reader cannot subscribe to mutations');
    }
    const iterator = sourceIterable[Symbol.asyncIterator]();
    const onRevoke = new Promise((_, reject) => {
      if (this.revoked) {
        reject(new UnauthorizedPrincipalError('reader revoked'));
        return;
      }
      this.#revokedController.signal.addEventListener(
        'abort',
        () => reject(new UnauthorizedPrincipalError('reader revoked')),
        { once: true },
      );
    });
    onRevoke.catch(() => {});
    try {
      for (;;) {
        const step = await Promise.race([iterator.next(), onRevoke]);
        if (step.done) return;
        yield step.value;
      }
    } finally {
      void iterator.return?.().catch(() => {});
    }
  }
}
