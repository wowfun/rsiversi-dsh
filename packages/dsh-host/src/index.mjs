import { createHash } from 'node:crypto';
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
  request = async () => null,
  packagesProvider = () => [],
  sessionLogProvider = async () => [],
  sessionLogEnabled = false,
} = {}) {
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
  const promptSections = new Map();
  const stoppingOutcomes = new Map();
  const remoteHandlers = new Map();
  let turnStoppingHook = null;

  const backgroundHandle = new BackgroundOwnerHandle(request, {
    backgroundDeviceId: `bg-${hostId}`,
    browserOwnerId: 'host-owner',
    retiredSignal: retired.signal,
  });
  const backgroundRecords = new DshRecordRouter(backgroundHandle);

  return {
    hostId,
    fields,
    httpRouter,
    buildPolicy,
    backgroundHandle,
    backgroundRecords,
    createRequestHandle(opts) {
      return new RequestScopedHandle(request, opts);
    },
    createReaderHandle(opts) {
      return new ScopedReaderHandle(request, opts);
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
    registerPromptSection(name, { order = 0, render }) {
      if (promptSections.has(name)) throw new Error(`Duplicate prompt section: ${name}`);
      promptSections.set(name, { name, order, render });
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
      fields.close();
      await httpRouter.close();
    },
    async handle(method, args, signal) {
      if (method === 'deepseek.fields.prepare') return fields.prepare(args, signal);
      if (method === 'deepseek.fields.accept') return fields.accept(args);
      if (method === 'deepseek.fields.abandon') return fields.abandon(args);
      if (method === 'plugin_host.http_request') return httpRouter.handleHttpRequest(args, signal);
      if (method === 'plugin_host.ws_frame') return httpRouter.handleWsFrame(args, signal);
      if (method === 'plugin_host.remote_call') {
        const fn = remoteHandlers.get(args?.method);
        if (!fn) throw new Error(`Unknown @Remote method: ${args?.method}`);
        const reqHandle = new RequestScopedHandle(request, {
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
        // Precedence: deny > require_approval > short_circuit > proceed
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
          return request('plugin_host.tool_continue', {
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
        const key = `${args.session_id}:${args.turn_id}`;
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
}
