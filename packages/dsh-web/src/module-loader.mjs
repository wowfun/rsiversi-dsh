export const REQUIRED_SINGLETON_MODULES = Object.freeze([
  '@deepseek-ai/cordis',
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  'zod',
  '@tanstack/react-virtual',
  '@deepseek-ai/dsh-client-store',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-dockkit',
]);

function createSnapshotStore(initial) {
  let state = initial;
  const listeners = new Set();
  return {
    getSnapshot: () => state,
    set(next) {
      if (Object.is(state, next)) return;
      state = next;
      for (const fn of listeners) fn();
    },
    update(mutator) {
      const draft = structuredClone(state);
      mutator(draft);
      state = draft;
      for (const fn of listeners) fn();
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}

class MinimalCordisContext {
  #services = new Map();
  #disposers = [];
  #events = new Map();

  provide(name, value) {
    this.#services.set(name, value);
    this[name] = value;
  }

  get(name) {
    return this.#services.get(name);
  }

  effect(setup) {
    const cleanup = setup();
    if (typeof cleanup === 'function') this.#disposers.push(cleanup);
    return () => {
      if (typeof cleanup === 'function') cleanup();
    };
  }

  on(event, handler) {
    let set = this.#events.get(event);
    if (!set) {
      set = new Set();
      this.#events.set(event, set);
    }
    set.add(handler);
    return () => set.delete(handler);
  }

  emit(event, payload) {
    for (const handler of this.#events.get(event) ?? []) handler(payload);
  }

  async plugin(mod, config) {
    const fn = typeof mod === 'function' ? mod : mod?.apply ?? mod?.default;
    if (typeof fn === 'function') await fn(this, config ?? {});
    return { await: async () => {} };
  }

  get fiber() {
    return {
      dispose: async () => {
        for (const fn of this.#disposers.splice(0).reverse()) await fn();
      },
    };
  }
}

class MinimalSlotCore {
  #entries = new Map();
  #listeners = new Set();

  register(spec, component, options = {}) {
    const slotName = typeof spec === 'string' ? spec : spec?.name;
    if (!slotName) throw new Error('Invalid slot registration');
    let list = this.#entries.get(slotName);
    if (!list) {
      list = [];
      this.#entries.set(slotName, list);
    }
    const entry = { slot: slotName, spec, component, options };
    list.push(entry);
    for (const fn of this.#listeners) fn();
    return () => {
      const idx = list.indexOf(entry);
      if (idx >= 0) list.splice(idx, 1);
      for (const fn of this.#listeners) fn();
    };
  }

  entriesOfSlot(slotName) {
    return [...(this.#entries.get(slotName) ?? [])];
  }

  subscribeDeclaration(_key, fn) {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }
}

export function createDefaultSingletons(overrides = {}) {
  const reactShim = {
    createElement: (type, props, ...children) => ({ type, props: { ...(props ?? {}), children } }),
    Fragment: Symbol.for('react.fragment'),
  };
  const defaults = {
    '@deepseek-ai/cordis': { Context: MinimalCordisContext, symbols: { caller: Symbol('caller') } },
    react: reactShim,
    'react/jsx-runtime': {
      jsx: (type, props, key) => ({ type, props, key }),
      jsxs: (type, props, key) => ({ type, props, key }),
      Fragment: reactShim.Fragment,
    },
    'react-dom': { flushSync: fn => fn() },
    'react-dom/client': {
      createRoot: container => ({
        render(vnode) { container.__rendered = vnode; },
        unmount() { delete container.__rendered; },
      }),
    },
    zod: {
      z: {
        string: () => ({ parse: v => { if (typeof v !== 'string') throw new TypeError('expected string'); return v; } }),
        number: () => ({ parse: v => { if (typeof v !== 'number') throw new TypeError('expected number'); return v; } }),
        boolean: () => ({ parse: v => { if (typeof v !== 'boolean') throw new TypeError('expected boolean'); return v; } }),
        object: shape => ({
          parse: v => {
            if (!v || typeof v !== 'object') throw new TypeError('expected object');
            const out = {};
            for (const [k, schema] of Object.entries(shape)) out[k] = schema.parse(v[k]);
            return out;
          },
        }),
      },
    },
    '@tanstack/react-virtual': {
      useVirtualizer: opts => ({
        getTotalSize: () => opts.count * (opts.estimateSize?.(0) ?? 32),
        getVirtualItems: () => Array.from({ length: opts.count }, (_, index) => ({
          index,
          key: index,
          start: index * (opts.estimateSize?.(index) ?? 32),
          size: opts.estimateSize?.(index) ?? 32,
        })),
      }),
    },
    '@deepseek-ai/dsh-client-store': { createSnapshotStore },
    '@deepseek-ai/dsh-client-ui-slots': { SlotCore: MinimalSlotCore },
    '@deepseek-ai/dsh-client-ui-primitives': { Button: 'button', Card: 'section', Badge: 'span' },
    '@deepseek-ai/dsh-client-ui-dockkit': { DockPane: 'aside', createDockLayout: () => createSnapshotStore({ panes: [] }) },
  };
  return { ...defaults, ...overrides };
}

/**
 * Installs `globalTarget.__ModuleLoader__` strictly governed by `WebModuleGraph` v4
 * (`abi: "rsi-cjs-v1"`). Only modules explicitly listed in `approvedModules` may register.
 */
export function installGovernedModuleLoader({
  globalTarget = globalThis,
  singletons = {},
  approvedModules = [],
  onReloadRequired = () => globalTarget.location?.reload?.(),
} = {}) {
  const merged = createDefaultSingletons(singletons);
  for (const requiredName of REQUIRED_SINGLETON_MODULES) {
    if (!Object.hasOwn(merged, requiredName) || merged[requiredName] == null) {
      throw new Error(`Missing required DSH singleton module: ${requiredName}`);
    }
  }
  const singletonTable = new Map(Object.entries(merged));
  const approved = new Map();
  for (const mod of approvedModules) {
    if (mod.abi && mod.abi !== 'rsi-cjs-v1') continue;
    approved.set(mod.id, mod);
  }
  const loaded = new Map();
  const listeners = new Set();

  function materialize({ id, factory, meta }) {
    if (!approved.has(id)) {
      throw new Error(`Unapproved browser bundle rejected by WebModuleGraph: ${id}`);
    }
    if (loaded.has(id)) {
      throw new Error(`Duplicate browser bundle registration: ${id}`);
    }
    if (typeof factory !== 'function') {
      throw new Error(`Invalid DSH CJS factory for ${id}`);
    }
    const edges = new Set();
    const requireFn = specifier => {
      if (singletonTable.has(specifier)) {
        edges.add(specifier);
        return singletonTable.get(specifier);
      }
      if (loaded.has(specifier)) {
        edges.add(specifier);
        return loaded.get(specifier).exports;
      }
      throw new Error(`Unresolved browser singleton or peer: ${specifier}`);
    };
    requireFn.asset = ref => ref;
    const moduleObj = { exports: {} };
    const returned = factory(requireFn, moduleObj, moduleObj.exports);
    const exportsValue = returned !== undefined ? returned : moduleObj.exports;
    const record = Object.freeze({ id, exports: exportsValue, meta: meta ?? null, edges });
    loaded.set(id, record);
    for (const listener of listeners) listener(record);
    return record;
  }

  const loaderShim = Object.freeze({
    load(registration) {
      if (!registration || typeof registration !== 'object') {
        throw new Error('Invalid __ModuleLoader__.load payload');
      }
      return materialize(registration);
    },
  });

  Object.defineProperty(globalTarget, '__ModuleLoader__', {
    value: loaderShim,
    configurable: true,
    enumerable: false,
    writable: false,
  });

  return Object.freeze({
    singletons: singletonTable,
    hasSingleton: name => singletonTable.has(name),
    isApproved: id => approved.has(id),
    getLoaded: id => loaded.get(id)?.exports,
    reconcileBootManifest(nextBootManifest) {
      if (nextBootManifest?.reload_required) {
        onReloadRequired();
        return { reloaded: true };
      }
      for (const mod of nextBootManifest?.modules ?? []) {
        if (mod.abi === 'rsi-cjs-v1' && !approved.has(mod.id)) {
          approved.set(mod.id, mod);
        }
      }
      return { reloaded: false };
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispose() {
      if (globalTarget.__ModuleLoader__ === loaderShim) {
        delete globalTarget.__ModuleLoader__;
      }
      loaded.clear();
      listeners.clear();
    },
  });
}
