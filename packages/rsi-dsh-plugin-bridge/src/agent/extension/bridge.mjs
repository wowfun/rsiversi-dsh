import {AsyncLocalStorage} from 'node:async_hooks';
import {agentOperations} from './operations.mjs';
import {sessionMirrors} from './session-mirrors.mjs';
import {stagedMutations} from './mutations.mjs';
import {nativeWorkingDirectory} from '../../session/working-directory.mjs';
import { PlanIntentAdapter } from '../plan-intent.mjs';
import { inactiveFiber } from '../fiber.mjs';
import { resultMetadata, toolPipeline } from '../../tools/tool-pipeline.mjs';
import { toolContextOutput } from '../../history/step-messages.mjs';
import { prepareRows, runtimeContextProjection } from '../request-input.mjs';
import { claimedRows } from '../../history/input-history.mjs';
import { factObserver } from '../../history/history.mjs';
import {compactionLanguage} from '../../history/compaction-history.mjs';
import { readHistory } from '../../history/pages.mjs';

/** Original Cordis + original Todo/Plan, with RSI-owned receipt and Session seams. */
export async function createBridge({ cohortRoot, cohortLoader, configuration, request, ask = async () => { throw new Error('question channel unavailable'); }, section = 'Plan the work before making changes.' }) {
  const loadCohort = cohortLoader ?? (await import('rsi-dsh-cordis/cohort')).loadCohort;
  const cohort = await loadCohort(cohortRoot);
  const [cordis, projections, tools, prompt, agents, session, surface, values, todo, plan, questions, language, commands] = await Promise.all([
    cohort.import('@deepseek-ai/cordis'), cohort.import('@deepseek-ai/dsh-session-projection'),
    cohort.import('@deepseek-ai/dsh-tools'), cohort.import('@deepseek-ai/dsh-system-prompt'),
    cohort.import('@deepseek-ai/dsh-agent'), cohort.import('@deepseek-ai/dsh-session'),
    cohort.subpath('@deepseek-ai/dsh-session', 'surface'), cohort.import('@deepseek-ai/dsh-util-values'),
    cohort.import('@deepseek-ai/dsh-tool-todo'), cohort.import('@deepseek-ai/dsh-plan-mode'),
    cohort.import('@deepseek-ai/dsh-user-questions'),
    cohort.import('@deepseek-ai/dsh-llm'), cohort.import('@deepseek-ai/dsh-commands'),
  ]);
  const llm = compactionLanguage(language,(name,path)=>cohort.subpath(name,path));
  const ctx = new cordis.Context();
  const records = new Map(); const catalogScope = Object.freeze({}); let closing;
  const lifetime = new AbortController();
  const activeTool = new AsyncLocalStorage();
  await ctx.plugin(projections.default);
  const toolsFiber = await ctx.plugin(tools.default);
  await ctx.plugin(prompt.default);
  await ctx.plugin(agents.AgentRegistry);
  const runtimeContext = runtimeContextProjection({...prompt,...llm});
  const {execute:executeTool,captureStep} = toolPipeline(ctx,await cohort.subpath('@deepseek-ai/dsh-tools','pipeline'));
  await ctx.plugin(commands.default);
  ctx.provide('workingDirectory',nativeWorkingDirectory({ctx,lifetime:lifetime.signal,
    directoryOf:session=>records.get(session.id)?.cwd,
    async updateDirectory(agent,path,signal){
      const record=records.get(agent.id),operation=activeTool.getStore();
      if(!operation||record?.active!==operation||operation.signal.aborted)throw Error('Directory change requires an active Tool operation');
      const selected=await request('agent.tool.directory',{session_id:agent.id,operation_id:operation.id,...(path===null?{}:{path})},signal);
      if(record.active!==operation)throw Error('Tool operation ended during directory selection');
      record.cwd=selected;
      return selected;
    },
    ownsSession:session=>!lifetime.signal.aborted&&records.get(session.id)?.session===session,
    ownsAgent:agent=>!lifetime.signal.aborted&&records.get(agent.id)?.agent===agent}));
  ctx.provide('userQuestions', { async ask(request) {
    const record = records.get(request.agent.id); const operation = record?.active;
    if (!operation || operation.session.seq !== (operation.observedThrough ?? operation.start) || operation.inputs.length) throw new Error('question requires a canonical-prefix barrier');
    const identity = operation.session; const epoch = record.epoch;
    if (identity.seq !== operation.start) record.parked = operation;
    operation.session.end(); record.active = null; operation.release();
    let answer, failure;
    try {
      answer = await new Promise((resolve, reject) => {
        const abort = () => reject(new questions.UserQuestionError('review cancelled', 'ASK_ABORTED'));
        operation.signal.addEventListener('abort', abort, { once: true });
        if (operation.signal.aborted) abort();
        Promise.resolve().then(() => ask(request, operation.signal, { operationId: operation.id, callId:operation.callId, UserQuestionError: questions.UserQuestionError })).then(resolve, reject)
          .finally(() => operation.signal.removeEventListener('abort', abort));
      });
    } catch (error) { failure = error; }
    operation.release = await record.lane.acquire();
    if (record.parked === operation) record.parked = undefined;
    if (lifetime.signal.aborted || operation.signal.aborted || record.epoch !== epoch || record.session !== identity || record.staged) {
      if (!lifetime.signal.aborted && record.epoch === epoch && record.session === identity && !record.staged && identity.seq !== operation.start) restore(record);
      operation.invalidated = new questions.UserQuestionError('review no longer belongs to the current Session state', 'ASK_ABORTED');
      throw operation.invalidated;
    }
    record.active = operation; identity.begin();
    if (failure) throw failure;
    return answer;
  } });
  await ctx.plugin(todo, { allowParallelInProgress: false });
  await ctx.plugin(plan.default, { section });
  if (configuration !== undefined) {
    try {
      await toolsFiber.await();
      if (!ctx.get('tools')) throw new Error('Tool registry failed to activate');
      const activeFiberState = toolsFiber.state;
      if (configuration?.format !== 1 || !Array.isArray(configuration.plugins) || !configuration.plugins.length
        || configuration.plugins.length > 128 || new Set(configuration.plugins).size !== configuration.plugins.length
        || Object.keys(configuration).some(key => !['format','plugins'].includes(key))) throw new Error('Invalid imported plugin selection');
      const fibers = [];
      for (const name of configuration.plugins) {
        const module = await cohort.import(name);
        fibers.push([name, await ctx.plugin(module.default ?? module)]);
      }
      for (const [name, fiber] of fibers) {
        await fiber.await();
        if (fiber.state !== activeFiberState) throw new Error('Imported plugin services unavailable: '+inactiveFiber(name,fiber));
      }
    } catch (error) {
      try { await ctx.fiber.dispose(); }
      catch (cleanup) { throw new AggregateError([error, cleanup], error.message, {cause:error}); }
      throw error;
    }
  }
  const intents = new PlanIntentAdapter(ctx.planMode);
  const api = { ...session, ...surface, ...values };
  const mirrors = sessionMirrors({ctx, api, llm, surface, request, records, intents, signal: lifetime.signal});
  const {get, restore} = mirrors;
  const mutations = stagedMutations({records, get, restore, intents, ctx, lifetime: lifetime.signal,reserveOutput:mirrors.reserveOutput});
  const {stage} = mutations;

  function agent(record) {
    return record.agent ??= { id: record.session.id, ctx, get session() { return record.session; },
      inject(message) { if (!record.active) throw new Error('inject outside transaction'); record.active.inputs.push({ kind: 'inject', message }); },
      steer(message) { if (!record.active) throw new Error('steer outside transaction'); record.active.inputs.push({ kind: 'steer', message }); },
    };
  }
  /** Each Agent object, including the replacement after a mirror restore,
   * enters the upstream lifecycle once before its tools are captured. Plugins
   * such as Plan key eligibility by Agent identity on `agent/created`. */
  async function live(record) {
    const owner = agent(record);
    if (record.announced !== owner) {
      record.announced = owner;
      await ctx.serial('agent/created', { agent: owner, source: record.session.seq ? 'resume' : 'startup' });
    }
    return owner;
  }
  async function syncHistory(record, operation, horizon) {
    if (!Number.isSafeInteger(horizon) || horizon < record.mapping.factCursor) throw new Error('invalid captured history horizon');
    if (horizon === record.mapping.factCursor) return;
    if (typeof request !== 'function') throw new Error('captured history channel unavailable');
    const identity = { session_id: record.session.id, operation_id: operation.id };
    const readFact = async seq => {
      let original;
      await readHistory(request, identity, seq - 1, seq, fact => { original = fact; }, operation.signal);
      if (original?.seq !== seq) throw new Error('referenced Fact is not visible');
      return original;
    };
    record.mapping.factCursor = await readHistory(request, identity,
      record.mapping.factCursor, horizon, factObserver(record.session, record.mapping, readFact, llm), operation.signal);
  }
  return Object.freeze({
    ...mirrors.protocol,
    ...mutations.receipts,
    catalog() {
      return { protocol: 6, commands: ctx.commands.list(catalogScope).map(command => ({
        id: `rsi.extension.command.${command.name}`, name: command.name, description: command.description, draft_safe: true,
        composer_input:command.input?{kind:'text',hint:command.input.hint}:{kind:'none'},
      })), tools: ctx.tools.getAll().map(definition => {
        const schema = tools.projectToolSchema(definition, true);
        return { definition: { name: schema.name, description: schema.description, input_schema: schema.parameters },
          interaction: definition.name === plan.EXIT_PLAN_MODE ? { kind: 'human' } : { kind: 'execution', timeout_ms: definition.timeoutMs ?? 30_000 } };
      }) };
    },
    ...agentOperations({get,registry:ctx.tools,request}),
    async describe(id) {
      const record = get(id), release = await record.lane.acquire();
      try {
        if (record.staged) throw new Error('canonical receipt required before schema selection');
        const owner = await live(record);
        const toolStep = captureStep(owner);
        return toolStep.declarations.map(definition => tools.projectToolSchema(definition, true));
      } finally { release(); }
    },
    async tool(id, operationId, name, args, signal, factHorizon) {
      return stage(id, operationId, async (record, operation) => {
        if (factHorizon !== undefined) await syncHistory(record, operation, factHorizon);
        mutations.reserveToolOutput(record,operation);
        const callId = record.mapping.calls.find(call => call.effect === operationId)?.id ?? operationId;
        operation.observedThrough = record.session.seq; operation.callId = callId;
        const owner = await live(record);
        // Execute against the exact definitions offered to the model for this
        // Step; a replaced or withdrawn entry then fails as UNKNOWN_TOOL.
        const step = record.step;
        const toolStep = step?.agent === owner && step.turn === record.mapping.turnId && step.step === record.mapping.stepId
          ? step.toolStep : captureStep(owner);
        if (!toolStep.declarations.some(def => def.name === name)) throw new Error('tool not admitted for this Step');
        const result=await activeTool.run(operation,()=>executeTool({agent:owner, callId, name, arguments:args, toolStep, signal:operation.signal}));
        if(operation.inputs.some(input=>input.kind!=='inject'))throw Error('Tool steering requires native interrupt admission');
        const deferred=[...operation.inputs.map(input=>input.message),...(result.additionalContexts??[])];
        operation.inputs=[];
        return {value:result.value??null,content:result.content,isError:result.isError===true,metadata:resultMetadata(result),concludeTurn:result.concludesTurn===true,
          contexts:toolContextOutput(deferred)};
      }, signal);
    },
    async command(id, operationId, name, rawInput = '', signal, factHorizon) {
      return stage(id, operationId, async (record, operation) => {
        if (factHorizon !== undefined) await syncHistory(record, operation, factHorizon);
        const line = `/${name}${rawInput && !/^[\t\n\r ]/.test(rawInput) ? ' ' : ''}${rawInput}`;
        const execution = await ctx.commands.execute(await live(record),line,[],operation.signal);
        if (!execution) throw new Error('unknown command');
        return execution.result;
      }, signal);
    },
    async beforeStep(id, operationId, signal, captured, modelSelection, previous) {
      return stage(id, operationId, async (record, operation) => {
        if (captured) {
          await syncHistory(record, operation, captured.fact_horizon);
          if (record.mapping.turnId !== captured.turn_id || record.mapping.stepId !== captured.step_id)
            throw Error('prepared Step is outside captured history');
        }
        const owner = await live(record);
        let toolStep = captureStep(owner);
        let assembly = await ctx.systemPrompt.assemble({ ...agents.assembleContextFor(owner, operation.signal), modelSelection, toolStep });
        const rows = captured ? await claimedRows(record.session, record.mapping, async seq => {
          let fact;
          await readHistory(request, {session_id:id,operation_id:operationId}, seq-1, seq, value=>{fact=value;}, operation.signal);
          return fact;
        }, previous) : [];
        const seqBefore = record.session.seq;
        const decision = await prepareRows({ ctx, agent: owner, rows, previous,
          modelSelection, assembly, signal: operation.signal }, {agentEvents: agents.agentEvents, runtimeContext});
        if (decision.kind !== 'reject' && record.session.seq !== seqBefore) {
          toolStep = captureStep(owner);
          assembly = await ctx.systemPrompt.assemble({ ...agents.assembleContextFor(owner, operation.signal), modelSelection, toolStep });
        }
        record.step = { agent: owner, turn: record.mapping.turnId, step: record.mapping.stepId, toolStep };
        return { prompts: assembly.sections, instructions: prompt.renderPrompt(assembly), decision,
          tools: toolStep.declarations.map(def => def.name) };
      }, signal);
    },
    close() {
      if (closing) return closing;
      lifetime.abort();
      mirrors.retire();
      closing = mutations.drain().then(() => ctx.fiber.dispose()).then(mirrors.clear);
      return closing;
    },
  });
}
