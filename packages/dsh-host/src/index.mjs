import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { FourTupleBuildPolicy, stagePackageWithIgnoreScripts } from './build-policy.mjs';
import { DeepSeekFieldsCoordinator, sendSegmentedDeepSeekRequest } from './deepseek-fields.mjs';
import { DshHttpRouter, verifyWebhookSignature } from './http-ingress.mjs';
import {
  BackgroundOwnerHandle,
  RequestScopedHandle,
  ScopedReaderHandle,
  UnauthorizedPrincipalError,
} from './principals.mjs';
import { DSH_PLUGIN_PRODUCER, DshRecordRouter, isPluginRecordType } from './records.mjs';
import { collectDshWebModules } from './web-modules.mjs';

export {
  BackgroundOwnerHandle,
  DSH_PLUGIN_PRODUCER,
  DeepSeekFieldsCoordinator,
  DshHttpRouter,
  DshRecordRouter,
  FourTupleBuildPolicy,
  RequestScopedHandle,
  ScopedReaderHandle,
  UnauthorizedPrincipalError,
  collectDshWebModules,
  isPluginRecordType,
  sendSegmentedDeepSeekRequest,
  stagePackageWithIgnoreScripts,
  verifyWebhookSignature,
};

function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * Creates a `@rsiversi/dsh-host` instance speaking `rsi.extension.transport` v3
 * and `rsi.plugin.host` v1.
 */
export function createDshHost({
  hostId = 'dsh',
  profileDir = null,
  request = null,
  peer = null,
  packagesProvider = () => [],
  sessionLogProvider = async () => [],
  sessionLogEnabled = false,
} = {}) {
  const peerRequest =
    typeof request === 'function'
      ? request
      : typeof peer?.request === 'function'
        ? (method, payload, signal) => peer.request(method, payload, signal ? { signal } : undefined)
        : null;
  const fallbackRequest = peerRequest ?? (async () => null);
  const retired = new AbortController();
  const fields = new DeepSeekFieldsCoordinator({
    packagesProvider,
    sessionLogProvider,
    sessionLogEnabled,
  });
  const httpRouter = new DshHttpRouter();
  const buildPolicy = profileDir ? new FourTupleBuildPolicy(profileDir) : null;
  const toolPolicies = [];
  const toolArounds = new Map();
  const capturedTools = new Map();
  const activeViews = new Map();
  const promptSections = new Map();
  const stoppingOutcomes = new Map();
  const remoteHandlers = new Map();
  let instructions = '';
  let mergePromptSections = false;
  let middlewareAppliesToApplicationTools = false;
  let turnStoppingHook = null;
  let regCounter = 1;

  const backgroundHandle = new BackgroundOwnerHandle(fallbackRequest, {
    backgroundDeviceId: `bg-${hostId}`,
    browserOwnerId: 'host-owner',
    retiredSignal: retired.signal,
  });
  const backgroundRecords = new DshRecordRouter(backgroundHandle);

  const hostApi = {
    hostId,
    fields,
    httpRouter,
    buildPolicy,
    backgroundHandle,
    backgroundRecords,
    createRequestHandle(opts) {
      return new RequestScopedHandle(fallbackRequest, opts);
    },
    createReaderHandle(opts) {
      return new ScopedReaderHandle(fallbackRequest, opts);
    },
    setInstructions(text) {
      instructions = String(text ?? '');
    },
    setMergePromptSections(enabled) {
      mergePromptSections = Boolean(enabled);
    },
    setMiddlewareAppliesToApplicationTools(enabled) {
      middlewareAppliesToApplicationTools = Boolean(enabled);
    },
    registerCapturedTool({
      name,
      description = '',
      parameters = { type: 'object', properties: {} },
      parallelSafe = false,
      deadlineMs = 60_000,
      execute,
    }) {
      const registration = `reg-${name}-${regCounter++}`;
      const entry = {
        registration,
        name,
        description,
        parameters,
        parallel_safe: Boolean(parallelSafe),
        deadline_ms: deadlineMs,
        execute,
      };
      capturedTools.set(name, entry);
      return () => capturedTools.delete(name);
    },
    registerToolPolicy(fn) {
      toolPolicies.push(fn);
      return () => {
        const idx = toolPolicies.indexOf(fn);
        if (idx >= 0) toolPolicies.splice(idx, 1);
      };
    },
    registerTool(name, handler) {
      toolArounds.set(name, handler);
      return () => toolArounds.delete(name);
    },
    registerPromptSection(name, { producer = DSH_PLUGIN_PRODUCER, order = 0, render }) {
      if (promptSections.has(name)) throw new Error(`Duplicate prompt section: ${name}`);
      promptSections.set(name, { producer, name, order, render });
      return () => promptSections.delete(name);
    },
    setTurnStoppingHook(fn) {
      turnStoppingHook = fn;
    },
    registerRemoteMethod(method, fn) {
      remoteHandlers.set(method, fn);
      return () => remoteHandlers.delete(method);
    },
    async close() {
      retired.abort(new Error('dsh-host closed'));
      activeViews.clear();
      fields.close();
      await httpRouter.close();
    },
    async handle(method, args, signal) {
      if (method === 'plugin.body.read') {
        return httpRouter.readPagedBodyFragment(args);
      }
      if (method === 'plugin_host.activate') {
        for (const bundle of args?.bundles ?? []) {
          const entryExport = bundle?.exports?.plugin_entry;
          if (typeof entryExport === 'string' && entryExport) {
            const mod = await import(pathToFileURL(entryExport).href);
            if (typeof mod.activate === 'function') {
              await mod.activate(hostApi, bundle);
            }
          }
        }
        return { routes: httpRouter.routeManifest() };
      }
      if (method === 'plugin_host.capture_view') {
        const viewId = args?.view_id;
        if (typeof viewId !== 'string' || !viewId) throw new Error('view_id is required');
        const reserved = new Set(args?.reserved_tools ?? []);
        const viewTools = new Map();
        const wireTools = [];
        for (const tool of capturedTools.values()) {
          if (reserved.has(tool.name)) continue;
          viewTools.set(tool.registration, tool);
          wireTools.push({
            registration: tool.registration,
            name: tool.name,
            description: tool.description,
            parameters: tool.parameters,
            parallel_safe: tool.parallel_safe,
            deadline_ms: tool.deadline_ms,
          });
        }
        const renderedSections = [];
        for (const entry of promptSections.values()) {
          const content = await entry.render(args, signal);
          if (typeof content === 'string' && content.length > 0) {
            if (Buffer.byteLength(content, 'utf8') > 256 * 1024) {
              throw new Error(`Prompt section ${entry.name} exceeds 256 KiB`);
            }
            renderedSections.push({
              producer: entry.producer,
              name: entry.name,
              order: entry.order,
              content,
            });
          }
        }
        renderedSections.sort(
          (a, b) => (a.order - b.order) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
        );
        activeViews.set(viewId, { tools: viewTools, sessionId: args?.session_id ?? null });
        return {
          tools: wireTools,
          instructions,
          prompt_sections: renderedSections,
          merge_prompt_sections: mergePromptSections,
          middleware: toolPolicies.length > 0,
          middleware_applies_to_application_tools: middlewareAppliesToApplicationTools,
          has_turn_stopping: Boolean(turnStoppingHook),
        };
      }
      if (method === 'plugin_host.invoke_tool') {
        const view = activeViews.get(args?.view_id);
        if (!view) throw new Error(`Unknown or released captured view: ${args?.view_id}`);
        const tool = view.tools.get(args?.registration);
        if (!tool) throw new Error(`Unknown tool registration: ${args?.registration}`);
        return tool.execute(args?.arguments ?? {}, { signal, sessionId: view.sessionId });
      }
      if (method === 'plugin_host.release_view') {
        activeViews.delete(args?.view_id);
        return { released: true };
      }
      if (method === 'deepseek.fields.prepare') return fields.prepare(args, signal);
      if (method === 'deepseek.fields.accept') return fields.accept(args);
      if (method === 'deepseek.fields.abandon') return fields.abandon(args);
      if (method === 'plugin_host.http_request') {
        return httpRouter.handleHttpRequest(args, signal, peerRequest);
      }
      if (method === 'plugin_host.ws_frame') return httpRouter.handleWsFrame(args, signal);
      if (method === 'plugin_host.remote_call') {
        const fn = remoteHandlers.get(args?.method);
        if (!fn) throw new Error(`Unknown @Remote method: ${args?.method}`);
        const reqHandle = new RequestScopedHandle(fallbackRequest, {
          origin: args.origin ?? 'device',
          deviceId: args.device_id ?? null,
          isOwner: Boolean(args.is_owner),
          signal,
        });
        return fn(args.payload, { handle: reqHandle, records: new DshRecordRouter(reqHandle), signal });
      }
      if (method === 'plugin_host.tool_policy') {
        const rawArgs = typeof args.raw_arguments === 'string' ? args.raw_arguments : JSON.stringify(args.arguments ?? {});
        const actualSha = sha256Hex(rawArgs);
        if (args.request_sha256 && args.request_sha256 !== actualSha) {
          return { decision: 'deny', reason: 'tool argument SHA-256 mismatch' };
        }
        let chosen = { decision: 'proceed' };
        const rank = { proceed: 0, short_circuit: 1, require_approval: 2, deny: 3 };
        for (const hook of toolPolicies) {
          const out = await hook({ ...args, request_sha256: actualSha }, signal);
          if (out && rank[out.decision] > rank[chosen.decision]) {
            chosen = out;
          }
        }
        return chosen;
      }
      if (method === 'plugin_host.tool_around') {
        const handler = toolArounds.get(args.name);
        if (!handler) throw new Error(`Unhandled plugin tool: ${args.name}`);
        let continuationUsed = false;
        const continuation = async nextArgs => {
          if (continuationUsed) throw new Error('ToolContinuation is single-consumption');
          continuationUsed = true;
          return fallbackRequest('plugin_host.tool_continue', {
            session_id: args.session_id,
            call_id: args.call_id,
            arguments: nextArgs ?? args.arguments,
          }, signal);
        };
        return handler(args, { continuation, signal });
      }
      if (method === 'plugin_host.prompt_sections') {
        const rows = [];
        for (const entry of promptSections.values()) {
          const content = await entry.render(args, signal);
          if (typeof content === 'string' && content.length > 0) {
            if (Buffer.byteLength(content, 'utf8') > 256 * 1024) {
              throw new Error(`Prompt section ${entry.name} exceeds 256 KiB`);
            }
            rows.push({ name: entry.name, order: entry.order, content });
          }
        }
        rows.sort((a, b) => (a.order - b.order) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
        return { sections: rows };
      }
      if (method === 'plugin_host.turn_stopping') {
        const key = `${args.session_id}:${args.turn_id ?? args.view_id ?? 'active'}`;
        if (stoppingOutcomes.has(key)) return stoppingOutcomes.get(key);
        const outcome = turnStoppingHook
          ? await turnStoppingHook(args, signal)
          : { action: 'complete' };
        stoppingOutcomes.set(key, outcome);
        if (stoppingOutcomes.size > 512) {
          const oldest = stoppingOutcomes.keys().next().value;
          stoppingOutcomes.delete(oldest);
        }
        return outcome;
      }
      if (method === 'callback.outcome') {
        const key = `${args.session_id}:${args.turn_id}`;
        return stoppingOutcomes.get(key) ?? null;
      }
      throw new Error(`Unsupported dsh-host method: ${method}`);
    },
  };
  return hostApi;
}
