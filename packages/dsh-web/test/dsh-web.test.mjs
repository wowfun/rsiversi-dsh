import assert from 'node:assert/strict';
import vm from 'node:vm';
import { test } from 'node:test';
import {
  REQUIRED_SINGLETON_MODULES,
  RendererOccurrenceRegistry,
  StaleRendererActionError,
  attachDshWebServices,
  installGovernedModuleLoader,
} from '../src/index.mjs';

test('governed __ModuleLoader__ exposes all 11 required DSH singletons, rejects unapproved bundles, and reloads on fence', async () => {
  const fakeWindow = { reloaded: 0, location: { reload() { fakeWindow.reloaded++; } } };
  const loader = installGovernedModuleLoader({
    globalTarget: fakeWindow,
    approvedModules: [{ id: '@third-party/packed-card', abi: 'dsh-cjs-v1' }],
  });

  for (const singleton of REQUIRED_SINGLETON_MODULES) {
    assert.equal(loader.hasSingleton(singleton), true, `missing singleton ${singleton}`);
  }

  // Unapproved third-party bundle must be rejected immediately.
  assert.throws(
    () => fakeWindow.__ModuleLoader__.load({ id: '@evil/unapproved', factory: () => ({}) }),
    /Unapproved browser bundle/,
  );

  // Execute an unmodified CJS-style packed DSH client bundle against `window.__ModuleLoader__`.
  const packedCjsBundle = `
    window.__ModuleLoader__.load({
      id: '@third-party/packed-card',
      factory: function(require, module, exports) {
        const React = require('react');
        const store = require('@deepseek-ai/dsh-client-store');
        const slots = require('@deepseek-ai/dsh-client-ui-slots');
        const zod = require('zod');
        exports.mountInstance = function(initialCount) {
          const state = store.createSnapshotStore({ count: zod.z.number().parse(initialCount) });
          return {
            state,
            increment: () => state.update(d => { d.count += 1; }),
            render: () => React.createElement('div', { 'data-count': state.getSnapshot().count }),
            slotCore: new slots.SlotCore(),
          };
        };
      }
    });
  `;
  vm.runInNewContext(packedCjsBundle, { window: fakeWindow });
  const exported = loader.getLoaded('@third-party/packed-card');
  assert.equal(typeof exported.mountInstance, 'function');

  // Reconciling a reload_required boot manifest triggers full-page reload.
  assert.deepEqual(loader.reconcileBootManifest({ reload_required: true }), { reloaded: true });
  assert.equal(fakeWindow.reloaded, 1);
  loader.dispose();
});

test('multi-occurrence packed DSH renderer isolates two instances in one session and invalidates stale actions on session switch', async () => {
  const muxCalls = [];
  const muxClient = {
    async call(op, payload) {
      muxCalls.push({ op, payload });
      return { echoedInstance: payload.payload.instance_id, action: payload.payload.action };
    },
    subscribe() { return (async function* () {})(); },
  };

  const registry = new RendererOccurrenceRegistry({
    muxClient,
    initialSessionId: 'session-alpha',
    initialGeneration: 1,
  });

  const occ1 = registry.mount({
    pluginId: '@third-party/packed-card',
    turnId: 'turn-1',
    blockKey: 'block-a',
    initialState: { count: 10 },
  });
  const occ2 = registry.mount({
    pluginId: '@third-party/packed-card',
    turnId: 'turn-2',
    blockKey: 'block-b',
    initialState: { count: 20 },
  });

  occ1.setState(s => ({ count: s.count + 1 }));
  assert.equal(occ1.getState().count, 11);
  assert.equal(occ2.getState().count, 20);

  const r1 = await occ1.dispatchRemote('card/click', { action: 'approve-1' });
  const r2 = await occ2.dispatchRemote('card/click', { action: 'approve-2' });
  assert.equal(r1.echoedInstance, occ1.instanceId);
  assert.equal(r2.echoedInstance, occ2.instanceId);
  assert.notEqual(occ1.instanceId, occ2.instanceId);
  assert.equal(muxCalls.length, 2);

  // Unmounting occ1 invalidates only occ1; occ2 stays live in session-alpha!
  const staleAction1 = () => occ1.dispatchRemote('card/click', { action: 'late-click-1' });
  occ1.unmount();
  await assert.rejects(staleAction1(), StaleRendererActionError);
  await occ2.dispatchRemote('card/click', { action: 'still-live-2' });
  assert.equal(muxCalls.length, 3);

  // Switching session immediately invalidates occ2 and blocks any further mux calls!
  const staleAction2 = () => occ2.dispatchRemote('card/click', { action: 'cross-session-leak' });
  registry.switchSession('session-beta', 2);
  await assert.rejects(staleAction2(), StaleRendererActionError);
  assert.equal(muxCalls.length, 3, 'stale action must never reach muxClient');
});

test('attachDshWebServices bridges locale, workspaces, sidebarRight, and @Remote over muxClient', async () => {
  const fakeWindow = {};
  const loader = installGovernedModuleLoader({ globalTarget: fakeWindow });
  const { Context } = loader.singletons.get('@deepseek-ai/cordis');
  const { createSnapshotStore } = loader.singletons.get('@deepseek-ai/dsh-client-store');
  const ctx = new Context();
  const seen = [];
  const muxClient = {
    async call(op, payload) {
      seen.push({ op, payload });
      if (op === 'workspace/list') return [{ id: 'ws-1', path: '/repo' }];
      return { ok: true };
    },
    subscribe() { return (async function* () {})(); },
  };

  attachDshWebServices(ctx, { muxClient, storeFactory: createSnapshotStore });
  ctx.locale.register('demo', { en: { hello: 'Hello {name}' }, 'zh-CN': { hello: '你好 {name}' } });
  assert.equal(ctx.locale.bind('demo')('hello', { name: 'RSI' }), 'Hello RSI');
  ctx.locale.setLocale('zh-CN');
  assert.equal(ctx.locale.bind('demo')('hello', { name: 'RSI' }), '你好 RSI');

  await ctx.workspaces.refresh();
  assert.equal(ctx.workspaces.store.getSnapshot().items.length, 1);

  ctx.sidebarRightTabs.register({ id: 'plan-tab', canOpen: addr => addr.startsWith('plan://') });
  ctx.sidebarRight.openResource('plan://current', { params: { step: 1 } });
  assert.equal(ctx.sidebarRight.openTab.getSnapshot().id, 'plan-tab');

  await ctx.remote.call('demo/ping', { value: 42 });
  assert.equal(seen.at(-1).op, 'plugin_host.remote_call');
  loader.dispose();
});
