import {cohortModules} from '../../../../fixtures/market/cohort-modules.mjs';
import assert from 'node:assert/strict';
import {AsyncLocalStorage} from 'node:async_hooks';
import {randomUUID} from 'node:crypto';
import {Agent,request} from 'node:http';
import {mkdir,mkdtemp,rm,readdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {fixtureTools} from '../fixtures/tool-host.mjs';
import {applicationSessions} from '../../src/application/sessions.mjs';

const root=process.env.RSI_DSH_MARKET_COHORT;
const nativeSelection={provider:'native',model:'selected',reasoningEffort:'low'};

test('overlap follows the captured registration and the actual arguments without executing it',{skip:!root},async t=>{
  const directory=await mkdtemp(join(tmpdir(),'rsi-tool-classify-'));
  const {load}=await cohortModules(root);
  const ctx=new (await load('@deepseek-ai/cordis')).Context(),tools=await load('@deepseek-ai/dsh-tools');
  for(const name of ['dsh-session-projection','dsh-system-prompt'])await ctx.plugin((await load('@deepseek-ai/'+name)).default);
  await ctx.plugin(tools.default);
  const sessions=applicationSessions(()=>{throw Error('unexpected native request');});
  t.after(async()=>{await ctx.fiber.dispose();await sessions.close();await rm(directory,{recursive:true,force:true});});
  let enabled=true;
  ctx.tools.register(tools.defineTool({name:'conditional',description:'conditionally parallel',
    parameters:{action:{type:'string',required:true}},
    isConcurrencySafe({action}){
      if(action==='throw')throw Error('classifier failed');
      if(action==='truthy')return 1;
      return enabled&&action==='read';
    },
    output:{schema:{type:'string'},render:(_,text)=>[{type:'text',text}]},execute(){assert.fail('classification ran a tool');}}));
  const key=randomUUID(),listener=await fixtureTools(ctx,{load,key,generation:randomUUID(),directory,sessions});
  const post=async(path,input)=>{
    const response=await fetch('http://127.0.0.1:'+listener.port+'/v1/'+path,{method:'POST',headers:{authorization:key},body:JSON.stringify(input)});
    assert.equal(response.status,200);return response.json();
  };
  const {view,tools:[{registration}]}=await post('capture',{view:randomUUID(),header:{id:'classification',cwd:directory},reserved:[],modelSelection:nativeSelection});
  const classify=(args,identity=registration)=>post('parallel-safe',{view,registration:identity,
    call:{id:'call',name:'conditional',kind:'function',arguments:args}});
  assert.equal(await classify('{"action":"read"}'),true);
  for(const args of ['{"action":"write"}','{"action":"throw"}','{"action":"truthy"}','{}','{']){
    assert.equal(await classify(args),false);
  }
  assert.equal(await classify('{"action":"read"}','other-registration'),false);
  enabled=false;
  assert.equal(await classify('{"action":"read"}'),false);
  await post('release',{view});enabled=true;
  assert.equal(await classify('{"action":"read"}'),false);
});

test('HTTP cancellation remains admitted when work and slow bodies saturate the work lane',{skip:!root,timeout:15000},async t=>{
  const directory=await mkdtemp(join(tmpdir(),'rsi-tool-cancel-lane-'));
  const {load}=await cohortModules(root);
  const ctx=new (await load('@deepseek-ai/cordis')).Context(),tools=await load('@deepseek-ai/dsh-tools');
  for(const name of ['dsh-session-projection','dsh-system-prompt'])await ctx.plugin((await load('@deepseek-ai/'+name)).default);
  await ctx.plugin(tools.default);
  const sessions=applicationSessions(()=>{throw Error('unexpected native request');});
  const entered=Promise.withResolvers(),release=Promise.withResolvers(),aborted=Promise.withResolvers();
  ctx.tools.register(tools.defineTool({name:'hold',description:'held tool',parameters:{},
    output:{schema:{type:'string'},render:(_,text)=>[{type:'text',text}]},
    async execute(_,exec){entered.resolve();exec.signal.addEventListener('abort',()=>{aborted.resolve();release.resolve();},{once:true});await release.promise;return 'done';}}));
  const key=randomUUID(),listener=await fixtureTools(ctx,{load,key,generation:randomUUID(),directory,sessions});
  t.after(async()=>{release.resolve();await ctx.fiber.dispose();await sessions.close();await rm(directory,{recursive:true,force:true});});
  const post=(path,input)=>fetch('http://127.0.0.1:'+listener.port+'/v1/'+path,
    {method:'POST',headers:{authorization:key},body:JSON.stringify(input)});
  const view=await (await post('capture',{view:randomUUID(),header:{id:'saturated',cwd:directory},reserved:[],modelSelection:nativeSelection})).json();
  const effect=randomUUID(),input={view:view.view,session:'saturated',effect,name:'hold',args:{},registration:view.tools[0].registration,
    identity:{owner_id:'owner',invocation_id:effect,call_id:effect,request_sha256:'a'.repeat(64)}};
  const work=post('start',input);
  await entered.promise;
  const requests=Array.from({length:24},()=>{
    const req=request('http://127.0.0.1:'+listener.port+'/v1/start',{method:'POST',headers:{authorization:key}});
    req.on('error',()=>{});req.write('{');return req;
  });
  try {
    let saturated=false;
    for(let i=0;i<100&&!saturated;i++){
      const probe=await post('outcome',input);saturated=probe.status===503;await probe.text();
      if(!saturated)await new Promise(resolve=>setImmediate(resolve));
    }
    assert.equal(saturated,true);
    const cancel=await post('cancel',input);assert.equal(cancel.status,200);
    assert.deepEqual(await cancel.json(),{accepted:true});await aborted.promise;
  } finally {for(const req of requests)req.destroy();release.resolve();const response=await work;assert.equal(response.status,200);await response.json();}
});

test('three captured Agents can each start a batch of ten before any tool completes',{skip:!root,timeout:30000},async t=>{
  const directory=await mkdtemp(join(tmpdir(),'rsi-tool-batches-'));
  const {load}=await cohortModules(root);
  const ctx=new (await load('@deepseek-ai/cordis')).Context(),tools=await load('@deepseek-ai/dsh-tools');
  for(const name of ['dsh-session-projection','dsh-system-prompt'])await ctx.plugin((await load('@deepseek-ai/'+name)).default);
  await ctx.plugin(tools.default);
  const sessions=applicationSessions(()=>{throw Error('unexpected native request');});
  const release=Promise.withResolvers(),all=Promise.withResolvers(),entered=new Map();
  ctx.tools.register(tools.defineTool({name:'hold',description:'hold until all batches enter',parameters:{},
    isConcurrencySafe:()=>true,output:{schema:{type:'string'},render:(_,value)=>[{type:'text',text:value}]},
    async execute(_,exec){
      const id=exec.agent.id;entered.set(id,(entered.get(id)??0)+1);
      if(entered.size===3&&[...entered.values()].every(count=>count===10))all.resolve();
      await release.promise;return 'done';
    }}));
  const key=randomUUID(),listener=await fixtureTools(ctx,{load,key,generation:randomUUID(),directory,sessions});
  t.after(async()=>{release.resolve();await ctx.fiber.dispose();await sessions.close();await rm(directory,{recursive:true,force:true});});
  async function post(path,input) {
    const response=await fetch('http://127.0.0.1:'+listener.port+'/v1/'+path,
      {method:'POST',headers:{authorization:key},body:JSON.stringify(input)});
    const value=await response.text();assert.equal(response.status,200,value);return JSON.parse(value);
  }
  const views=await Promise.all(['a','b','c'].map(async id=>[id,await post('capture',{
    view:randomUUID(),header:{id,cwd:directory},reserved:[],modelSelection:nativeSelection})]));
  const work=Promise.all(views.flatMap(([session,view])=>Array.from({length:10},()=>{
    const effect=randomUUID();
    return post('start',{view:view.view,session,effect,registration:view.tools[0].registration,name:'hold',args:{},
      identity:{owner_id:'owner',invocation_id:effect,call_id:effect,request_sha256:'a'.repeat(64)}});
  })));
  try{await Promise.race([all.promise,work.then(()=>assert.fail('tools settled before release')),
    new Promise((_,reject)=>{const timer=setTimeout(()=>reject(Error('Batches stalled: '+JSON.stringify([...entered]))),8000);timer.unref();})]);}
  finally{release.resolve();}
  for(const result of await work)assert.equal(result.state,'settled');
});

test('capture preserves actual optional deadlines and the original timeout wrapper owns its expiry result',
  {skip:!root,timeout:30000},async t=>{
    const directory=await mkdtemp(join(tmpdir(),'rsi-tool-deadlines-'));
    const {load}=await cohortModules(root);
    const ctx=new (await load('@deepseek-ai/cordis')).Context(),tools=await load('@deepseek-ai/dsh-tools');
    for(const name of ['dsh-session-projection','dsh-system-prompt'])await ctx.plugin((await load('@deepseek-ai/'+name)).default);
    await ctx.plugin(tools.default);
    const sessions=applicationSessions(()=>{throw Error('deadline fixture does not access native Session state');});
    let calls=0,settled=0;
    for(const [name,timeoutMs] of [['absent',undefined],['fractional',0.25],['short',5],['long',900001.5]]) {
      ctx.tools.register(tools.defineTool({name,description:name,parameters:{},timeoutMs,
        output:{schema:{type:'string'},render:(_,text)=>[{type:'text',text}]},
        async execute(_,exec){calls++;if(name==='short')await new Promise(resolve=>exec.signal.addEventListener('abort',resolve,{once:true}));settled++;return 'settled '+name;}}));
    }
    const key=randomUUID(),listener=await fixtureTools(ctx,{load,key,generation:randomUUID(),directory,sessions});
    t.after(async()=>{await ctx.fiber.dispose();await sessions.close();await rm(directory,{recursive:true,force:true});});
    assert.equal(listener.protocol,18);
    const post=async(path,input,status=200)=>{
      const response=await fetch('http://127.0.0.1:'+listener.port+'/v1/'+path,{method:'POST',headers:{authorization:key,'content-type':'application/json'},body:JSON.stringify(input)});
      const value=await response.json();assert.equal(response.status,status,JSON.stringify(value));return value;
    };
    const captured=await post('capture',{view:randomUUID(),header:{id:'deadline',cwd:directory},reserved:[],modelSelection:nativeSelection});
    assert.deepEqual(captured.tools.map(row=>[row.definition.name,row.timeout_ms]),[['absent',null],['fractional',0.25],['long',900001.5],['short',5]]);
    const mutable=tools.defineTool({name:'mutable',description:'mutable registration',parameters:{},timeoutMs:1,
      output:{schema:{type:'string'},render:(_,text)=>[{type:'text',text}]},execute(){assert.fail('capture must not execute');}});
    const dispose=ctx.tools.register(mutable),view=randomUUID();
    for(const timeoutMs of [Infinity,-Infinity,NaN]) {
      mutable.timeoutMs=timeoutMs;
      const failure=await post('capture',{view,header:{id:'deadline',cwd:directory},reserved:[],modelSelection:nativeSelection},400);
      assert.match(failure.error,/finite/);
    }
    mutable.timeoutMs=0.25;
    const retried=await post('capture',{view,header:{id:'deadline',cwd:directory},reserved:[],modelSelection:nativeSelection});
    assert.equal(retried.tools.find(row=>row.definition.name==='mutable').timeout_ms,0.25,'failed captures release their view');
    dispose();
    await ctx.plugin(await load('@deepseek-ai/dsh-tool-call-timeout-policy'));
    for(const name of ['absent','long','short']) {
      const effect=randomUUID(),input={view:captured.view,session:'deadline',effect,name,args:{},registration:captured.tools.find(row=>row.definition.name===name).registration,
        identity:{owner_id:'deadlines',invocation_id:effect,call_id:effect,request_sha256:'a'.repeat(64)}};
      const result=await post('start',input);
      assert.equal(result.state,'settled');assert.equal(result.result.is_error,name==='short');
      if(name==='short')assert.match(JSON.stringify(result.result.content),/timed out after 5ms/);
      assert.deepEqual(await post('outcome',input),result);assert.deepEqual(await post('start',input),result);
    }
    assert.equal(calls,3);assert.equal(settled,3,'wrapper expiry joins the actual body before publication');
  });

test('replacement processes only query old effects and cannot restart them through a new captured view', {skip:!root},async t=>{
  const directory=await mkdtemp(join(tmpdir(),'rsi-tool-replacement-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const {load}=await cohortModules(root);
  const tools=await load('@deepseek-ai/dsh-tools');let calls=0;
  async function host(){
    const ctx=new (await load('@deepseek-ai/cordis')).Context();
    for(const name of ['dsh-session-projection','dsh-system-prompt'])await ctx.plugin((await load('@deepseek-ai/'+name)).default);
    await ctx.plugin(tools.default);
    ctx.tools.register(tools.defineTool({name:'counter',description:'Count executions',parameters:{},
      output:{schema:{type:'number'},render:(_,value)=>[{type:'text',text:String(value)}]},execute(){return ++calls;}}));
    const sessions=applicationSessions(()=>{throw Error('unexpected native Session access');}),key=randomUUID();
    const listener=await fixtureTools(ctx,{key,generation:randomUUID(),directory,sessions,load});
    const close=async()=>{await ctx.fiber.dispose();await sessions.close();};t.after(close);
    const post=async(path,input,status=200)=>{
      const response=await fetch('http://127.0.0.1:'+listener.port+'/v1/'+path,{method:'POST',
        headers:{authorization:key,'content-type':'application/json'},body:JSON.stringify(input)});
      const value=await response.json();assert.equal(response.status,status,JSON.stringify(value));return value;
    };
    return {close,post,
      capture:()=>post('capture',{view:randomUUID(),header:{id:'session',cwd:directory},reserved:[],modelSelection:nativeSelection})};
  }
  const first=await host(),captured=await first.capture(),effect=randomUUID();
  const input={view:captured.view,session:'session',effect,name:'counter',args:{x:1,y:2},registration:captured.tools[0].registration,
    identity:{owner_id:'owner',invocation_id:effect,call_id:randomUUID(),request_sha256:'a'.repeat(64)}};
  const firstResult=await first.post('start',input);
  assert.equal(firstResult.result.value,1);
  assert.deepEqual(await first.post('start',{...input,args:{y:2,x:1}}),firstResult);assert.equal(calls,1);
  assert.deepEqual(await readdir(directory),[]);await first.close();
  const replacement=await host(),next=await replacement.capture();
  assert.deepEqual(await replacement.post('outcome',input),{state:'unknown'});
  assert.deepEqual(await replacement.post('start',input),{state:'unknown'});
  assert.deepEqual(await replacement.post('start',{...input,view:next.view}),{state:'unknown'});
  assert.equal(calls,1,'an old registration cannot enter the replacement plugin');
  const nextEffect=randomUUID(),fresh={...input,view:next.view,effect:nextEffect,registration:next.tools[0].registration,
    identity:{...input.identity,invocation_id:nextEffect,call_id:randomUUID()}};
  const settled=await replacement.post('start',fresh);assert.equal(settled.state,'settled');assert.equal(settled.result.value,2);
  assert.deepEqual(await replacement.post('outcome',fresh),settled);
  await replacement.post('release',{view:next.view});
  assert.deepEqual(await replacement.post('outcome',fresh),{state:'unknown'});
  assert.deepEqual(await replacement.post('start',fresh),{state:'unknown'});
  await replacement.close();
  const cold=await host();
  assert.deepEqual(await cold.post('outcome',fresh),{state:'unknown'});
  assert.deepEqual(await readdir(directory),[]);
  assert.deepEqual(await cold.post('start',fresh),{state:'unknown'});assert.equal(calls,2);
});

test('original application policy allows by default, asks once when requested and preserves denial and guards',
  {skip:!root,timeout:30000},async t=>{
    const directory=await mkdtemp(join(tmpdir(),'rsi-tool-policy-'));
    const {load}=await cohortModules(root);
    const ctx=new (await load('@deepseek-ai/cordis')).Context(),tools=await load('@deepseek-ai/dsh-tools');
    for(const name of ['dsh-session-projection','dsh-system-prompt'])await ctx.plugin((await load('@deepseek-ai/'+name)).default);
    await ctx.plugin(tools.default);
    const sessions=applicationSessions(()=>{throw Error('policy should not read another native Session');});
    let decision,guardDenied=false,invalidOutput=false,asks=0,calls=0,answer='allowed-once',outputChecks=0;
    ctx.provide('approval',{async request(input){assert.equal(input.toolName,'policy_probe');asks++;return answer;}});
    ctx.on('tools/pre-execute',(_,next)=>decision??next());
    ctx.tools.guard(()=>guardDenied?'local guard denied':undefined);
    ctx.tools.register(tools.defineTool({name:'policy_probe',description:'Count actual body execution',
      parameters:{revision:{type:'number',required:true}},
      output:{schema:{type:'number'},render:(_,value)=>[{type:'text',text:String(value)}]},
      execute(_,exec){calls++;exec.concludeTurn();return invalidOutput?'invalid number':calls;}}));
    const countedLoad=async name=>name==='@deepseek-ai/dsh-tools'?{...tools,validateJsonSchemaValue(schema,...args){
      if(schema.type==='number')outputChecks++;return tools.validateJsonSchemaValue(schema,...args);
    }}:load(name);
    const key=randomUUID(),listener=await fixtureTools(ctx,{load:countedLoad,key,generation:randomUUID(),directory,sessions});
    t.after(async()=>{await ctx.fiber.dispose();await sessions.close();await rm(directory,{recursive:true,force:true});});
    const post=async(path,input)=>{
      const response=await fetch('http://127.0.0.1:'+listener.port+'/v1/'+path,{method:'POST',headers:{authorization:key,'content-type':'application/json'},body:JSON.stringify(input)});
      const value=await response.json();assert.equal(response.status,200,JSON.stringify(value));return value;
    };
    const capture=await post('capture',{view:randomUUID(),header:{id:'policy',cwd:directory},reserved:[],modelSelection:nativeSelection});
    const invoke=async(args={revision:1})=>{
      const effect=randomUUID(),input={view:capture.view,session:'policy',effect,name:'policy_probe',args,registration:capture.tools[0].registration,
        identity:{owner_id:'policy',invocation_id:effect,call_id:randomUUID(),request_sha256:'a'.repeat(64)}};
      const outcome=await post('start',input);
      assert.equal(outcome.state,'settled');return outcome.result;
    };
    const success=await invoke();
    assert.equal(success.is_error,false);assert.equal(success.concludes_turn,true);assert.equal(asks,0);assert.equal(calls,1);
    decision={kind:'ask',reason:'installed policy'};
    assert.equal((await invoke()).is_error,false);assert.equal(asks,1);assert.equal(calls,2);
    answer='rejected';
    assert.equal((await invoke()).is_error,true);assert.equal(asks,2);assert.equal(calls,2);
    decision={kind:'deny',reason:'installed denial'};
    const denied=await invoke({});
    assert.equal(denied.is_error,true);assert.match(denied.content[0].text,/installed denial/);assert.equal(asks,2);assert.equal(calls,2);
    decision=undefined;guardDenied=true;
    assert.equal((await invoke()).is_error,true);assert.equal(asks,2);assert.equal(calls,2);
    guardDenied=false;
    const malformed=await invoke({});
    assert.equal(malformed.is_error,true);assert.match(malformed.content[0].text,/invalid arguments:.*revision/);assert.equal(calls,2);
    invalidOutput=true;
    const invalid=await invoke();assert.equal(invalid.is_error,true);assert.equal(invalid.concludes_turn,undefined);assert.equal(calls,3);
    assert.match(JSON.stringify(invalid.content),/number|output|contract/i);
    assert.equal(outputChecks,0,'The original pipeline owns output validation; the bridge does not repeat it');
  });

test('original model-dependent activation uses the native request choice instead of the live Agent choice',
  {skip:!root},async t=>{
    const directory=await mkdtemp(join(tmpdir(),'rsi-model-tools-'));
    const {load}=await cohortModules(root);
    const ctx=new (await load('@deepseek-ai/cordis')).Context(),tools=await load('@deepseek-ai/dsh-tools');
    for(const name of ['dsh-session-projection','dsh-system-prompt'])await ctx.plugin((await load('@deepseek-ai/'+name)).default);
    await ctx.plugin(tools.default);
    const {Session}=await load('@deepseek-ai/dsh-session');
    const staleSelection={provider:'stale',model:'unrelated',reasoningEffort:'low'};
    const session=Session.create('selected',[],{version:4,id:'selected',cwd:directory,createdAt:0,isSeeded:false});
    session.append('model/selection',staleSelection);
    const agent={id:'selected',ctx,session,options:staleSelection};
    const {assembleContextFor}=await load('@deepseek-ai/dsh-agent');
    assert.deepEqual(assembleContextFor(agent).modelSelection,staleSelection);
    const seen=[];
    ctx.systemPrompt.section({name:'selected-model',order:100,text(context){
      assert.equal(context.agent,agent);seen.push(context.modelSelection);
      return context.modelSelection.provider==='native'&&context.modelSelection.reasoningEffort==='high'
        ?`SELECTED_${context.modelSelection.model}`:'';
    }});
    ctx.tools.register(tools.defineTool({name:'selected_probe',description:'Selected model tool',parameters:{},
      output:{schema:{type:'string'},render:(_,value)=>[{type:'text',text:value}]},execute(){return 'ok';}}));
    const sessions=applicationSessions(()=>{throw Error('capture must not infer selection from another native request');});
    const key=randomUUID(),listener=await fixtureTools(ctx,{load,key,generation:randomUUID(),directory,sessions,resolveAgent:async()=>agent});
    t.after(async()=>{await ctx.fiber.dispose();await sessions.close();await rm(directory,{recursive:true,force:true});});
    const post=async input=>{
      const response=await fetch('http://127.0.0.1:'+listener.port+'/v1/capture',{method:'POST',headers:{authorization:key,'content-type':'application/json'},
        body:JSON.stringify({view:randomUUID(),header:agent.session.header,reserved:[],...input})});
      return {status:response.status,value:await response.json()};
    };
    assert.equal((await post({})).status,400);
    assert.equal((await post({modelSelection:{provider:'native',model:'first',reasoningEffort:null}})).status,400);
    for(const model of ['first','second']){
      const modelSelection={provider:'native',model,reasoningEffort:'high'};
      const reply=await post({modelSelection});assert.equal(reply.status,200,JSON.stringify(reply.value));
      assert.deepEqual(reply.value.tools.map(row=>row.definition.name),['selected_probe']);
      assert.equal(reply.value.instructions,`SELECTED_${model}`);
      assert.deepEqual(seen.at(-1),modelSelection);
    }
  });

test('native tool capture uses the owned Agent scope and waits for its native writes',{skip:!root},async t=>{
  const directory=await mkdtemp(join(tmpdir(),'rsi-owned-tools-'));
  const {load}=await cohortModules(root);
  const ctx=new (await load('@deepseek-ai/cordis')).Context(),tools=await load('@deepseek-ai/dsh-tools');
  for(const name of ['dsh-session-projection','dsh-system-prompt'])await ctx.plugin((await load('@deepseek-ai/'+name)).default);
  await ctx.plugin(tools.default);
  const entered=Promise.withResolvers(),released=Promise.withResolvers();
  const sessions=applicationSessions(async(method,args)=>{
    assert.equal(method,'application.command');assert.equal(args.request,'native-owner');
    entered.resolve();await released.promise;return {committed:true};
  },{owner:'native-owner'});
  const {Session}=await load('@deepseek-ai/dsh-session');
  const agent={id:'owned',session:Session.create('owned',[],{version:4,id:'owned',cwd:directory,createdAt:0,isSeeded:false})};
  const world=(await load('@deepseek-ai/dsh-scope')).createScope(ctx,agent);agent.ctx=world.ctx;
  let assemblies=0;
  ctx.systemPrompt.section({name:'global-proof',order:100,text:'GLOBAL_SYSTEM_PROOF'});
  const other=(await load('@deepseek-ai/dsh-scope')).createScope(ctx,{id:'other'});
  await other.ctx.plugin({inject:['systemPrompt'],apply(ctx){
    ctx.systemPrompt.section({name:'scoped-proof',order:101,text:'OTHER_AGENT_PROOF'});
  }});
  await world.ctx.plugin({inject:['systemPrompt'],apply(ctx){
    ctx.systemPrompt.variable('native_model',context=>{
      assert.equal(context.agent,agent);assert.equal(context.scope,agent);
      assert.deepEqual(context.toolStep.declarations.map(d=>d.name),['scoped_probe']);
      assemblies++;return context.modelSelection.model;
    });
    ctx.systemPrompt.section({name:'scoped-proof',order:101,text:'SCOPED_SYSTEM_{{native_model}}'});
    ctx.on('system-prompt/assemble',async(_,context,next)=>{
      assert.equal(context.agent,agent);
      const result=await next();return {...result,sections:[...result.sections,{name:'waterfall-proof',text:'ORIGINAL_ASSEMBLY_WATERFALL'}]};
    });
  }});
  await world.ctx.plugin({inject:['tools'],apply(ctx){ctx.tools.register(tools.defineTool({name:'scoped_probe',description:'Scoped native probe',parameters:{},
    output:{schema:{type:'string'},render:(_,value)=>[{type:'text',text:value}]},execute(_,exec){
      assert.equal(exec.agent,agent);assert.equal(exec.agent.ctx,world.ctx);
      sessions.stage(signal=>sessions.command(agent.id,{type:'status'},signal));return 'committed';
    }}));}});
  const key=randomUUID(),{port}=await fixtureTools(ctx,{load,key,generation:randomUUID(),directory,sessions,
    resolveAgent:async id=>{assert.equal(id,agent.id);return agent;}});
  t.after(async()=>{released.resolve();await ctx.fiber.dispose();await sessions.close();await rm(directory,{recursive:true,force:true});});
  const post=async(path,input)=>{
    const response=await fetch('http://127.0.0.1:'+port+'/v1/'+path,{method:'POST',headers:{authorization:key,'content-type':'application/json'},body:JSON.stringify(input)});
    const value=await response.json();assert.equal(response.status,200,JSON.stringify(value));return value;
  };
  const capture=await post('capture',{view:randomUUID(),header:agent.session.header,reserved:[],modelSelection:nativeSelection});
  assert.deepEqual(capture.tools.map(row=>row.definition.name),['scoped_probe']);
  assert.equal(assemblies,1);
  assert.ok(capture.instructions.includes('GLOBAL_SYSTEM_PROOF\n\nSCOPED_SYSTEM_selected\n\nORIGINAL_ASSEMBLY_WATERFALL'));
  assert.ok(!capture.instructions.includes('OTHER_AGENT_PROOF'));
  const later=await post('capture',{view:randomUUID(),header:agent.session.header,reserved:[],modelSelection:{...nativeSelection,model:'later'}});
  assert.equal(assemblies,2);assert.ok(later.instructions.includes('SCOPED_SYSTEM_later'));
  assert.ok(!later.instructions.includes('SCOPED_SYSTEM_selected'));
  const effect=randomUUID(),input={view:capture.view,session:agent.id,effect,name:'scoped_probe',args:{},
    registration:capture.tools[0].registration,identity:{owner_id:'owned-probe',invocation_id:effect,
      call_id:randomUUID(),request_sha256:'b'.repeat(64)}};
  const started=post('start',input);await entered.promise;
  assert.equal((await post('outcome',input)).state,'pending');released.resolve();
  const outcome=await started;
  assert.equal(outcome.result?.value,'committed');assert.equal(outcome.result.is_error,false);
});
test('a captured Cordis registration settles once in its own Session and expires with the captured view',
  {skip:!root,timeout:30000},async t=>{
    const directory=await mkdtemp(join(tmpdir(),'rsi-tools-'));
    for(const id of ['one','two'])await mkdir(join(directory,id));
    const {load}=await cohortModules(root);
    const {Context}=await load('@deepseek-ai/cordis');
    const tools=await load('@deepseek-ai/dsh-tools');
    const key=randomUUID();
    let ctx;
    t.after(async()=>{await ctx?.fiber.dispose();await rm(directory,{recursive:true,force:true});});
    async function open() {
      ctx=new Context();
      const sessions=applicationSessions(()=>{throw Error('tool authority cannot become an HTTP request');},{ctx});
      ctx.provide('sessions',sessions.sessions);
      ctx.provide('workingDirectory',sessions.workingDirectory);
      for(const name of ['dsh-session-projection','dsh-system-prompt'])
        await ctx.plugin((await load('@deepseek-ai/'+name)).default);
      await (await ctx.plugin(tools.default)).await();
      const {port}=await fixtureTools(ctx,{load,key,generation:randomUUID(),directory,sessions},id=>join(directory,id));
      return async(operation,payload,headers={})=>{
        const reply=await fetch('http://127.0.0.1:'+port+'/v1/'+operation,{method:'POST',
          headers:{authorization:key,'content-type':'application/json',...headers},body:JSON.stringify(payload)});
        return {status:reply.status,value:await reply.text().then(text=>text?JSON.parse(text):null)};
      };
    }
    let post=await open(),calls=0,escaped;
    const makeDefinition=()=>tools.defineTool({name:'session_probe',description:'Return the calling workspace.',
      parameters:{attempt:{type:'number',required:true}},
      output:{schema:{type:'string'},render:(_,text)=>[{type:'text',text}],presentationMeta:()=>null},
      async execute(_,exec){
        calls++;
        const cwd=await ctx.workingDirectory.ensure(exec.agent,exec.signal);
        assert.equal(ctx.workingDirectory.get(ctx.sessions.get(exec.agent.session.id)),cwd);
        await assert.rejects(ctx.workingDirectory.ensure({...exec.agent},exec.signal),/no longer owns/);
        escaped=AsyncLocalStorage.bind(()=>ctx.workingDirectory.ensure(exec.agent));
        return cwd;
      }});
    let definition=makeDefinition();
    let unregister=ctx.tools.register(definition);
    const capture=async(id,options={})=>{
      const reply=await post('capture',{header:{id,cwd:join(directory,id)},view:randomUUID(),reserved:[],modelSelection:nativeSelection,...options});
      assert.equal(reply.status,200,JSON.stringify(reply.value));
      return reply.value;
    };
    assert.equal((await post('capture',{},{authorization:'wrong'})).status,403);
    assert.equal((await post('capture',{},{origin:'http://browser.local'})).status,403);
    assert.equal((await capture('one',{reserved:['session_probe']})).tools.length,0);
    assert.equal((await capture('one',{allowed:[]})).tools.length,0);
    function request(view,session) {
      const effect=randomUUID();
      return {view:view.view,session,effect,identity:{owner_id:'worker-test',invocation_id:effect,call_id:randomUUID(),
        request_sha256:'a'.repeat(64)},name:'session_probe',
        args:{attempt:1},registration:view.tools[0].registration};
    }
    async function outcome(operation,input) {
      const reply=await post(operation,input);
      assert.equal(reply.status,200);
      return reply.value;
    }
    const old=await capture('one');
    const entered=Promise.withResolvers(),resume=Promise.withResolvers();
    const stale=request(old,'one');
    ctx.on('tools/execute',async(exec,next)=>{
      if(exec.callId===stale.identity.call_id){entered.resolve(exec.signal);await resume.promise;}
      return next();
    });
    const starting=post('start',stale);
    const signal=await entered.promise;
    assert.equal((await post('cancel',{...stale,registration:randomUUID()})).value.accepted,false);
    assert.equal(signal.aborted,false);
    unregister();definition=makeDefinition();unregister=ctx.tools.register(definition);resume.resolve();
    assert.equal((await starting).value.result.is_error,true);
    assert.equal(calls,0);
    const message={role:'user',id:'native-hook',source:{kind:'post-tool'},content:[{type:'text',text:'first'},{type:'text',text:'second'}]};
    const contexts=[{id:message.id,source:message.source,text:['first','second']}];
    ctx.on('tools/post-execute',async(_exec,_result,next)=>({...await next(),additionalContexts:[message]}));
    const inputs=[];
    for(const session of ['one','two']){
      const selected=await capture(session),input=request(selected,session);
      inputs.push(input);
      const started=await outcome('start',input);
      assert.deepEqual(started.result.metadata,{dsh:{meta:null}});
      assert.equal(started.result.value,join(directory,session));assert.deepEqual(started.result.additional_contexts,contexts);
      await assert.rejects(escaped(),/no longer owns/);
      assert.equal((await post('start',input)).status,200);
      assert.equal((await post('start',{...input,identity:{...input.identity,request_sha256:'b'.repeat(64)}})).status,400);
      assert.equal((await post('outcome',{...input,identity:{...input.identity,request_sha256:'b'.repeat(64)}})).value.state,'unknown');
      assert.equal((await post('outcome',{...input,registration:randomUUID()})).value.state,'unknown');
      const wrong=request(selected,session==='one'?'two':'one');
      assert.deepEqual(await outcome('start',wrong),{state:'unknown'});
      await post('release',{view:selected.view});
    }
    assert.equal(calls,2);
    await ctx.fiber.dispose();
    post=await open();
    for(const input of inputs){
      const recovered=await outcome('outcome',input);
      assert.deepEqual(recovered,{state:'unknown'});
      assert.equal((await post('start',input)).status,200);
    }
    const missing=randomUUID();
    assert.equal((await outcome('outcome',{...inputs[0],effect:missing,identity:{...inputs[0].identity,invocation_id:missing}})).state,'unknown');
    assert.equal(calls,2);
    await t.test('published Claude Code Mods reads the market Agent cwd and denies a real tool body',
      async()=>{
        await (await ctx.plugin((await load('@deepseek-ai/dsh-agent')).AgentRegistry)).await();
        const mods=await load('@deepseek-ai/dsh-experimental-claude-code-mods');
        await (await ctx.plugin(mods.default)).await();
        let observed,allowedCall,handledCall;
        await (await ctx.plugin(mods.defineMod({name:'market-guard',register(on){
          on('tool.call',async(api,event,next)=>{
            observed=await api.session.cwd();
            if(event.tool_use_id===handledCall)return {result:'answered in the mod'};
            if(event.tool_use_id!==allowedCall)return {deny:'denied by the market mod'};
            const downstream=await next(event);
            return {...downstream,result:'post-hook rendering'};
          });
        }}))).await();
        ctx.tools.register(definition);
        const input=request(await capture('two'),'two');
        input.args={};
        const result=(await outcome('start',input)).result;
        assert.equal(result.is_error,true);assert.match(JSON.stringify(result),/denied by the market mod/);
        assert.equal(result.metadata.dsh.error.code,'MOD_DENIED');
        assert.equal(observed,join(directory,'two'));assert.equal(calls,2);
        const handled=request(await capture('two'),'two');
        handled.args={};handledCall=handled.identity.call_id;
        const answer=(await outcome('start',handled)).result;
        assert.equal(answer.is_error,false);assert.equal(answer.value,'answered in the mod');assert.equal(calls,2);
        const wrapped=request(await capture('one'),'one');
        allowedCall=wrapped.identity.call_id;
        const completed=(await outcome('start',wrapped)).result;
        assert.equal(completed.value,join(directory,'one'));assert.equal(completed.is_error,false);
        assert.deepEqual(completed.content,[{type:'text',text:'post-hook rendering'}]);
        assert.equal(calls,3);
      });
  });

test('pooled keep-alive sockets survive past five seconds idle and deliver nine concurrent session writes',{skip:!root,timeout:20000},async t=>{
  const directory=await mkdtemp(join(tmpdir(),'rsi-tool-keepalive-nine-'));
  const {load}=await cohortModules(root);
  const ctx=new (await load('@deepseek-ai/cordis')).Context(),tools=await load('@deepseek-ai/dsh-tools');
  for(const name of ['dsh-session-projection','dsh-system-prompt'])await ctx.plugin((await load('@deepseek-ai/'+name)).default);
  await ctx.plugin(tools.default);
  const sessions=applicationSessions(()=>{throw Error('unexpected native request');});
  let active=0,peak=0;
  const barrier=Promise.withResolvers();
  ctx.tools.register(tools.defineTool({name:'write_probe',description:'concurrent session write',
    parameters:{session:{type:'string',required:true}},isConcurrencySafe:()=>true,
    output:{schema:{type:'string'},render:(_,value)=>[{type:'text',text:value}]},
    async execute({session}){
      peak=Math.max(peak,++active);
      if(active===9)barrier.resolve();
      await barrier.promise;
      active--;
      return 'wrote:'+session;
    }}));
  const key=randomUUID(),listener=await fixtureTools(ctx,{load,key,generation:randomUUID(),directory,sessions});
  const agent=new Agent({keepAlive:true,maxSockets:9});
  t.after(async()=>{barrier.resolve();agent.destroy();await ctx.fiber.dispose();await sessions.close();await rm(directory,{recursive:true,force:true});});
  const post=(path,payload)=>new Promise((resolve,reject)=>{
    const body=Buffer.from(JSON.stringify(payload));
    const req=request({hostname:'127.0.0.1',port:listener.port,path:'/v1/'+path,method:'POST',agent,
      headers:{authorization:key,'content-type':'application/json','content-length':body.length}},res=>{
      const chunks=[];res.on('data',c=>chunks.push(c));
      res.on('end',()=>resolve({status:res.statusCode,socket:req.socket?.localPort,value:JSON.parse(Buffer.concat(chunks).toString())}));
    });
    req.on('error',reject);req.end(body);
  });
  const ids=Array.from({length:9},(_,i)=>'concurrent-'+(i+1));
  const captures=await Promise.all(ids.map(id=>post('capture',{view:randomUUID(),header:{id,cwd:directory},reserved:[],modelSelection:nativeSelection})));
  for(const reply of captures)assert.equal(reply.status,200);
  // Exceed Node's default 5000 ms server keepAliveTimeout while holding the pooled sockets idle.
  await new Promise(resolve=>setTimeout(resolve,5200));
  const outcomes=await Promise.all(captures.map((reply,index)=>{
    const session=ids[index],view=reply.value,effect=randomUUID();
    return post('start',{view:view.view,session,effect,name:'write_probe',args:{session},
      registration:view.tools[0].registration,
      identity:{owner_id:'nine',invocation_id:effect,call_id:effect,request_sha256:'c'.repeat(64)}});
  }));
  assert.equal(peak,9);
  for(const [index,reply] of outcomes.entries()){
    assert.equal(reply.status,200);
    assert.equal(reply.value.state,'settled');
    assert.equal(reply.value.result.value,'wrote:'+ids[index]);
  }
});
