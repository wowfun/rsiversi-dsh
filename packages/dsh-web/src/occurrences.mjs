export class StaleRendererActionError extends Error {
  constructor(message = 'renderer action invalidated by unmount or session switch') {
    super(message);
    this.code = 'STALE_RENDERER_ACTION';
  }
}

/**
 * Manages multi-occurrence Turn/Block DSH plugin renderers within `@rsiversi/dsh-web`.
 * Guarantees:
 * 1. Two instances of the same renderer in one session maintain completely independent local state and `@Remote` calls.
 * 2. Unmounting an instance OR switching `(sessionId, sessionGeneration)` immediately invalidates all action references
 *    issued to prior occurrences before any IPC/mux call can execute.
 */
export class RendererOccurrenceRegistry {
  #activeSessionId = null;
  #activeGeneration = 0;
  #nextInstanceId = 1;
  #occurrences = new Map();
  #muxClient;

  constructor({ muxClient, initialSessionId = null, initialGeneration = 0 }) {
    this.#muxClient = muxClient;
    this.#activeSessionId = initialSessionId;
    this.#activeGeneration = initialGeneration;
  }

  get activeSessionId() {
    return this.#activeSessionId;
  }

  get activeCount() {
    return this.#occurrences.size;
  }

  switchSession(nextSessionId, nextGeneration = this.#activeGeneration + 1) {
    this.#activeSessionId = nextSessionId;
    this.#activeGeneration = nextGeneration;
    for (const occ of this.#occurrences.values()) {
      if (occ.sessionId !== nextSessionId || occ.sessionGeneration !== nextGeneration) {
        occ.invalidate('session switched');
      }
    }
  }

  mount({ pluginId, turnId, blockKey, initialState = {} }) {
    if (!this.#activeSessionId) {
      throw new Error('Cannot mount renderer occurrence without an active session');
    }
    const instanceId = `occ-${this.#nextInstanceId++}`;
    const sessionId = this.#activeSessionId;
    const sessionGeneration = this.#activeGeneration;
    const abortController = new AbortController();
    let localState = structuredClone(initialState);
    let invalidated = false;
    const stateListeners = new Set();

    const assertLive = () => {
      if (
        invalidated ||
        abortController.signal.aborted ||
        this.#activeSessionId !== sessionId ||
        this.#activeGeneration !== sessionGeneration
      ) {
        throw new StaleRendererActionError(
          `Stale action from ${pluginId} (${instanceId}) bound to ${sessionId}@${sessionGeneration}`,
        );
      }
    };

    const occurrence = {
      instanceId,
      pluginId,
      sessionId,
      sessionGeneration,
      turnId,
      blockKey,
      signal: abortController.signal,
      get isLive() {
        return !invalidated && !abortController.signal.aborted;
      },
      getState: () => localState,
      setState(patch) {
        assertLive();
        localState = typeof patch === 'function' ? patch(structuredClone(localState)) : { ...localState, ...patch };
        for (const fn of stateListeners) fn(localState);
        return localState;
      },
      subscribe(fn) {
        stateListeners.add(fn);
        return () => stateListeners.delete(fn);
      },
      dispatchRemote: async (method, payload) => {
        assertLive();
        return this.#callRemote(method, {
          session_id: sessionId,
          turn_id: turnId,
          block_key: blockKey,
          instance_id: instanceId,
          ...payload,
        }, abortController.signal, assertLive);
      },
      invalidate: reason => {
        if (invalidated) return;
        invalidated = true;
        abortController.abort(new StaleRendererActionError(reason));
        this.#occurrences.delete(instanceId);
        stateListeners.clear();
      },
      unmount: () => occurrence.invalidate('occurrence unmounted'),
    };

    this.#occurrences.set(instanceId, occurrence);
    return occurrence;
  }

  async #callRemote(method, payload, signal, assertLive) {
    assertLive();
    const res = await this.#muxClient.call('plugin_host.remote_call', { method, payload }, { signal });
    assertLive();
    return res;
  }
}
