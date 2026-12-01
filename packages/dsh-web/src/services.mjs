/**
 * Bridges DSH local UI services (`sessions`, `workspaces`, `locale`, `uiConversation`,
 * `resources`, `sidebarRight`, `sidebarRightTabs`, and `@Remote` calls) onto `apps/web`'s
 * native `/api/v2/mux` client.
 */
export function attachDshWebServices(ctx, { muxClient, storeFactory, initialLocale = 'en' }) {
  const activeSession = storeFactory({ sessionId: null, generation: 0 });
  const workspaces = storeFactory({ items: [] });
  const sidebarRightMounted = storeFactory(null);
  const openTab = storeFactory(null);
  const resourceProviders = new Map();
  const sidebarTabs = new Map();
  const dictionaries = new Map();
  let currentLocale = initialLocale;

  ctx.provide('sessions', {
    active: activeSession,
    setActive(sessionId, generation = 0) {
      activeSession.set({ sessionId, generation });
    },
    observeSurface: (sessionId, signal) =>
      muxClient.subscribe('session/surface-observe', { session_id: sessionId }, { signal }),
    changeFeedback: (sessionId, targetEventSeq, rating, comment = null, signal) =>
      muxClient.call(
        'session/change-message-feedback',
        { session_id: sessionId, target_event_seq: targetEventSeq, rating, comment },
        { signal },
      ),
  });

  ctx.provide('workspaces', {
    store: workspaces,
    refresh: async signal => {
      const items = await muxClient.call('workspace/list', {}, { signal });
      workspaces.set({ items: Array.isArray(items) ? items : items?.workspaces ?? [] });
      return workspaces.getSnapshot();
    },
  });

  ctx.provide('locale', {
    get current() {
      return currentLocale;
    },
    setLocale(next) {
      currentLocale = next;
      ctx.emit('locale/change', next);
    },
    register(namespace, table) {
      dictionaries.set(namespace, table);
      return () => dictionaries.delete(namespace);
    },
    bind: namespace => (key, params = {}) => {
      const dict = dictionaries.get(namespace)?.[currentLocale] ?? dictionaries.get(namespace)?.en ?? {};
      const template = dict[key] ?? key;
      return template.replace(/\{(\w+)\}/g, (_, k) => String(params[k] ?? k));
    },
  });

  ctx.provide('uiConversation', {
    observeModelLive: (sessionId, signal) =>
      muxClient.subscribe('session/model-observe', { session_id: sessionId }, { signal }),
  });

  ctx.provide('resources', {
    register(provider) {
      if (resourceProviders.has(provider.protocol)) {
        throw new Error(`Duplicate resource provider: ${provider.protocol}`);
      }
      resourceProviders.set(provider.protocol, provider);
      return () => resourceProviders.delete(provider.protocol);
    },
    get: protocol => resourceProviders.get(protocol),
  });

  ctx.provide('sidebarRightTabs', {
    register(tab) {
      sidebarTabs.set(tab.id, tab);
      return () => sidebarTabs.delete(tab.id);
    },
    list: () => [...sidebarTabs.values()],
  });

  ctx.provide('sidebarRight', {
    mounted: sidebarRightMounted,
    openTab,
    openResource(address, options = {}) {
      const matching = [...sidebarTabs.values()].find(tab => tab.canOpen?.(address));
      if (!matching) throw new Error(`No sidebar tab registered for ${address}`);
      const next = { id: matching.id, address, params: options.params ?? null };
      openTab.set(next);
      return next;
    },
    close() {
      openTab.set(null);
    },
  });

  const remote = {
    call: (method, payload, signal) =>
      muxClient.call('plugin_host.remote_call', { method, payload }, { signal }),
  };
  ctx.provide('remote', remote);

  return {
    activeSession,
    workspaces,
    openTab,
    remote,
  };
}
