import {captureAgentView} from './agent-view.mjs';
import {followAssistant,followAgentAssistant} from './assistant.mjs';
import {workbenchControl} from './control.mjs';
import {inboxReader} from '../session/inbox/inbox-state.mjs';
import {lastUsedModel} from './model.mjs';
import {workbenchOwners} from './owner.mjs';
import {nativeCapture} from '../history/native-pages.mjs';

const childIdentity=new Set(['subagent']);

export function historyHeader(meta) {
  const cwd=meta.creation_cwd??meta.cwd;
  return {version:4,id:meta.id,createdAt:meta.created_at,...(cwd?{cwd}:{}),
    ...(meta.preset?{agentPreset:meta.preset}:{}),isSeeded:meta.inherited,
    ...(meta.plugin_child_depth===undefined?{}:{parentSession:meta.parent,origin:'subagent',delegationDepth:meta.plugin_child_depth})};
}

function childCatalog(projected,native) {
  if(!projected?.length)return native;
  if(!native.length)return projected;
  const known=new Set(projected.map(child=>child.id));
  return [...projected,...native.filter(child=>!known.has(child.id))];
}

const CONTROL_SPAN_FACTOR=32;
const CONTROL_TYPES=new Set(['model/selection','agent-preset/selected','goal/change','plan/mode',
  'agent/inbox/spliced','workspace-root/change','session/title']);

/** Page boundaries follow the release controller's message and turn coordinates, bounding control-only runs. */
function pageOf(session,api,end,{max,window}) {
  let start=0,messages=0,turns=0,controls=0;
  const maxControls=Math.max(max*CONTROL_SPAN_FACTOR,CONTROL_SPAN_FACTOR);
  for(let i=end-1;i>=0;i--) {
    const event=session.eventAt(i);
    if(window && event.type==='turn/start' && ++turns>=window.minTurns && messages>=window.minMessages) {start=i;break;}
    if(['user/message','assistant/message'].includes(event.type)&&api.isAppendSurfaceEvent(event)) {
      if(++messages>=max) {
        start=event.seq;
        for(const source of event.sourceEventSeqs??[])start=Math.min(start,source);
        break;
      }
      continue;
    }
    if(!window && CONTROL_TYPES.has(event.type) && ++controls>=maxControls) {
      start=event.seq;
      for(let j=i;j<end;j++)for(const source of session.eventAt(j).sourceEventSeqs??[])start=Math.min(start,source);
      break;
    }
  }
  return {records:session.snapshotEvents(start,end).map(event=>({type:'event',event})),hasMore:start>0};
}

export function workbenchHistory({ctx,api,llm,RemoteError,read,release:releaseRead=read,listChildren,authorize,command,submit,inbox,storage,creationMeta}) {
  const owners=workbenchOwners({ctx,api,llm,command,submit,read,release:releaseRead,inbox,storage,creationMeta});
  const live=workbenchControl(authorize);
  function badRequest(reason) {return new RemoteError('gateway/bad-request',reason,{});}
  function windowOf({throughSeq,beforeSeq,maxMessages:max=50,turnWindow:window}) {
    if(throughSeq!==undefined&&(!Number.isSafeInteger(throughSeq)||throughSeq< -1||Object.is(throughSeq,-0)))
      throw badRequest('throughSeq must be an integer greater than or equal to -1');
    if(beforeSeq!==undefined&&(!Number.isSafeInteger(beforeSeq)||beforeSeq<0||Object.is(beforeSeq,-0)))
      throw badRequest('beforeSeq must be a non-negative safe integer');
    if(!Number.isSafeInteger(max)||max<=0)throw badRequest('maxMessages must be a positive safe integer');
    if(window!==undefined) {
      if(!Number.isSafeInteger(window.minMessages)||window.minMessages<=0||window.minMessages>max)
        throw badRequest('turnWindow.minMessages must be a positive safe integer no greater than maxMessages');
      if(!Number.isSafeInteger(window.minTurns)||window.minTurns<=0)
        throw badRequest('turnWindow.minTurns must be a positive safe integer');
    }
    return {max,window};
  }
  async function open(request,signal,captured,first) {
    const {address}=request;
    const child=address.kind==='subagent';
    if(address.kind!=='session'&&(!child||!address.parentSessionId||!address.childSessionId))
      throw new Error('Subagent history requires its native parent authority');
    const id=child?address.childSessionId:address.sessionId;
    const call=(operation,override=signal)=>read(id,operation,override,child?address.parentSessionId:undefined);
    const release=operation=>releaseRead(id,operation,undefined,child?address.parentSessionId:undefined);
    const meta=captured??await call({type:'open'});
    if(!meta) {
      if(child)throw new RemoteError('subagent/not-found','subagent is unavailable',
        {parentSessionId:address.parentSessionId,childSessionId:id});
      throw new RemoteError('session/not-found',`session "${id}" not found`,{sessionId:id});
    }
    if(meta.id!==id)throw new Error('Session history unavailable for this identity');
    const owner=await owners.open(historyHeader(meta),meta,call,release,signal,first);
    const session=owner.journal.session;
    async function projections(){
      const base=ctx.sessionProjections.snapshot(session),{spawned}=owner.source.current;
      const modelSelection=owner.model(),pending=owner.input.snapshot();
      const native=spawned.size?(await listChildren(session.id,signal)).filter(child=>spawned.has(child.id)):[];
      const subagentCatalog=childCatalog(base.values.subagentCatalog,native);
      const imageLimits=ctx.get('attachments')?.imageLimits;
      return {...base,values:{...base.values,subagentCatalog,modelSelection,inbox:pending,
        ...(imageLimits?{imageLimits}:{})}};
    }
    // A native wake may cover several committed DSH events. The original
    // registry advances its cells incrementally against this bounded log view.
    let prefix,inboxPrefix;
    function* intermediate(previous,next){
      let {modelSelection,inbox,imageLimits}=previous.values;
      const {spawned}=owner.source.current;
      let native=previous.values.subagentCatalog.filter(child=>spawned.has(child.id));
      for(let seq=previous.asOfSeq+1;seq<next.asOfSeq;seq++){
        prefix??={header:session.header,inheritedEventCount:session.inheritedEventCount,
          eventAt:index=>session.eventAt(index),snapshotEvents:(start=0,end=prefix.seq)=>session.snapshotEvents(start,end)};
        prefix.seq=seq+1;
        const event=session.eventAt(seq),base=ctx.sessionProjections.snapshot(prefix);
        if(event.type==='model/selection')modelSelection={...modelSelection,next:event.data};
        if(event.type==='request/header')modelSelection={...modelSelection,lastUsed:lastUsedModel(api.canonicalHeader(event.data.header))};
        if(event.type==='agent/inbox/spliced'){
          inboxPrefix??=inboxReader(owner.journal,seq=>owner.source.current.session.eventAt(seq));
          inbox=inboxPrefix.prefix(seq+1).snapshot();
        }
        if(event.type==='tool/result'&&next.values.subagentCatalog.length){
          native=next.values.subagentCatalog.filter(child=>spawned.has(child.id)&&owner.applicationSeq(spawned.get(child.id))<=seq);
        }
        const subagentCatalog=childCatalog(base.values.subagentCatalog,native);
        yield {...base,values:{...base.values,subagentCatalog,modelSelection,inbox,...(imageLimits?{imageLimits}:{})}};
      }
    }
    const view={session,owner,call,projections,intermediate,
      get through(){return owner.cursor().fact_seq;},get controlThrough(){return owner.cursor().control_seq;},
      get mapping(){return owner.mapping();},
      releaseModel:key=>release({type:'model_close',key}),
      watchSettlement:owner.watchSettlement,
      async advance(through,controlThrough) {
        await owner.apply({...owner.meta,through,selection_cursor:{kind:'durable',fact_seq:through,control_seq:controlThrough}},call,release,signal);
        if(view.publish)view.publish(await projections(),intermediate);
      },
      async wait(cursor,after,observer=signal) {
        if(session.seq>after)return owner.cursor();
        const version=owner.version,stop=new AbortController();
        const lifetime=observer?AbortSignal.any([observer,stop.signal]):stop.signal;
        try {
          const next=await Promise.race([call({type:'wait',cursor},lifetime),owner.wait(version,lifetime).then(()=>owner.cursor())]);
          const current=owner.cursor();
          return {fact_seq:Math.max(next.fact_seq,current.fact_seq),control_seq:Math.max(next.control_seq,current.control_seq)};
        }finally{stop.abort();}
      },
    };
    return view;
  }
  function validateHistoryAddress(address,session,projections) {
    if(address.kind==='session'){
      if(session.header.origin==='subagent')throw new RemoteError('session/agent-busy','Subagent history requires its parent address',
        {reason:'use subagent delivery for this child session'});
      return;
    }
    // The Host already checked the direct parent in the same authorized read.
    if(session.header.origin==='subagent'){
      const identity=(projections??ctx.sessionProjections.snapshot(session,childIdentity)).values.subagent;
      if(identity==null||identity.seq<session.inheritedEventCount){
        const reason=identity===null?'corrupt':'unsupported';
        throw new RemoteError('subagent/catalog-diagnostic','Subagent descriptor is '+reason,
          {parentSessionId:address.parentSessionId,childSessionId:session.id,reason});
      }
      if(address.mode==='unknown'||address.mode===identity.mode)return;
    }else if(address.mode==='continuable')return;
    throw new RemoteError('subagent/unauthorized','Subagent mode does not match the supplied address',{childSessionId:session.id});
  }
  return {
    async close(){live.close();await owners.close();},
    revision:owners.revision,
    async snapshot(meta) {
      const journal=owners.journal(meta.id);
      const local=journal?.hasLocalEvents;
      const saved=local?undefined:await storage?.metadata(meta.id);
      const hint=saved?.header?.id===meta.id&&saved.header.createdAt===meta.created_at?saved:undefined;
      const header={...historyHeader(meta),...(meta.parent?{parentSession:meta.parent}:{})};
      const declared=journal?.session.header??hint?.header;
      if(meta.inherited&&declared?.parentSession===meta.parent&&declared?.origin==='subagent') {
        header.origin=declared.origin;
        if(declared.delegationDepth!==undefined)header.delegationDepth=declared.delegationDepth;
      }
      const count=local?journal.ownedEventCount:hint?.ownedEventCount??0;
      return {header,formatStatus:'current',revision:JSON.stringify([meta.created_at,
        meta.selection_cursor.fact_seq,meta.selection_cursor.control_seq,count])};
    },
    owner:session=>owners.get(session),
    async *observeAgent(id,signal) {
      const view=await open({address:{kind:'session',sessionId:id}},signal);
      const observer=live.open(id,await view.projections(),view.intermediate);
      view.publish=observer.publish;
      try{yield* followAgentAssistant(view,llm,signal);}
      finally{observer.close();}
    },
    metadata:(id,signal,metadataOnly=false)=>read(id,{type:'open',...(metadataOnly?{metadata_only:true}:{})},signal),
    async stored(id,signal) {
      const captured=await nativeCapture(operation=>read(id,operation,signal),operation=>releaseRead(id,operation),
        owners.cursor(id)??{fact_seq:0,control_seq:0},signal);
      if(captured.meta&&captured.meta.id!==id)throw Error('Session history unavailable for this identity');
      return captured;
    },
    async queueItem(id,itemId,signal) {
      const meta=await read(id,{type:'open'},signal);
      if(!meta)return;
      const {session}=meta.selection_cursor.kind==='draft'
        ?await captureAgentView({inbox},this,id,signal)
        :await open({address:{kind:'session',sessionId:id}},signal,meta);
      const owner=owners.get(session),row=await owner.input.pending(itemId,signal);
      if(row)return {...row,kind:owner.meta.selection_cursor.kind,turn:owner.source.current.mapping.turnId};
    },
    async selectModel({sessionId,provider,model,reasoningEffort},signal) {
      const view=await open({address:{kind:'session',sessionId}},signal);
      const selected={provider,model,...(reasoningEffort===undefined?{}:{reasoningEffort})};
      const observer=live.open(sessionId,await view.projections(),view.intermediate);
      try{
        view.owner.driver.accept(selected);
        observer.publish(await view.projections(),view.intermediate);
        await view.owner.driver.ready(signal);
        return {selected};
      }finally{observer.close();}
    },
    async capture(id,meta,signal,first){
      const view=await open({address:{kind:'session',sessionId:id}},signal,meta,first);
      return view.session;
    },
    async imageReference(sessionId,id,signal){
      // Digest-only clients omit the metadata required by the original store.
      const {session}=await open({address:{kind:'session',sessionId}},signal);
      const find=blocks=>blocks?.find(block=>block.type==='image'&&block.attachment.attachmentId===id)?.attachment;
      for(let seq=session.seq-1;seq>=0;--seq){
        const {type,data}=session.eventAt(seq);
        const ref=find(type==='user/message'?data.content:data.message?.content);
        if(ref)return ref;
        if(type==='agent/inbox/spliced')for(const message of data.inserted){
          const inserted=find(message.content);
          if(inserted)return inserted;
        }
      }
      throw Error('Image is not referenced by this Session');
    },
    async captureAgent(id,meta,signal){
      const view=await open({address:{kind:'session',sessionId:id}},signal,meta);
      return {session:view.session,options:view.owner.model().next,sourceCursor:view.owner.meta.selection_cursor,
        preset:view.owner.source.current.preset??view.owner.meta.preset};
    },
    control:live.control,
    async forkTurn({sessionId,atSeq},signal){
      const {session}=await open({address:{kind:'session',sessionId}},signal);
      if(atSeq!==undefined && (!Number.isSafeInteger(atSeq)||atSeq<0||atSeq>=session.seq))
        throw new Error('Invalid Session fork cursor');
      for(let seq=atSeq??session.seq-1;seq>=0;seq--){
        const event=session.eventAt(seq);
        if(event.type==='turn/end' && event.data.rsi?.session===sessionId)return event.data.rsi.turn;
        if(atSeq!==undefined)throw new Error('This fork cursor requires an interrupted-history seed');
      }
      throw new Error('Session has no completed local Turn to fork');
    },
    async projections({sessionId},signal) {
      const view=await open({address:{kind:'session',sessionId}},signal);
      return {kind:'sequenced',...await view.projections()};
    },
    observeProjections:live.observeProjections,
    async assistantOutput(sessionId,afterSeq,throughSeq,maxMessages,signal) {
      const {session}=await open({address:{kind:'session',sessionId}},signal);
      if(throughSeq>session.seq-1)
        throw new RemoteError('gateway/internal','Session history no longer covers the wait cursor',{});
      const records=[];
      for(let i=throughSeq;i>afterSeq;i--) {
        const event=session.eventAt(i);
        if(event.type!=='assistant/message'||!api.isAppendSurfaceEvent(event))continue;
        if(records.length===maxMessages)return {records,truncated:true};
        records.push({type:'event',event});
      }
      return {records,truncated:false};
    },
    async page(request,signal) {
      const window=windowOf(request);
      const {session}=await open(request,signal);
      validateHistoryAddress(request.address,session);
      const latest=session.seq-1,through=request.throughSeq??latest,before=request.beforeSeq??through+1;
      if(through>latest)throw badRequest(`session history cut ${through} exceeds ${latest}`);
      return {cursor:through,...pageOf(session,api,Math.min(before,through+1),window)};
    },
    async *follow(request,signal) {
      const window=windowOf(request);
      const view=await open(request,signal),{session,advance,through,projections}=view;
      let opening=await projections();
      validateHistoryAddress(request.address,session,opening);
      const observer=live.open(session.id,opening,view.intermediate);
      view.publish=observer.publish;
      try {
      const snapshot=async (assistantStream,immediate)=>{
        const values=immediate&&opening.asOfSeq===session.seq-1?opening:await projections();
        opening=undefined;
        return {type:'snapshot',header:session.header,cursor:values.asOfSeq,...pageOf(session,api,values.asOfSeq+1,window),
          projections:values,...(assistantStream?{assistantStream}:{})};
      };
      if(request.assistantStream){yield* followAssistant(view,llm,signal,snapshot);return;}
      const first=await snapshot(undefined,true);
      let after=first.cursor+1;yield first;
      let cursor={control_seq:view.controlThrough,fact_seq:through};
      while(!signal.aborted) {
        const next=await view.wait(cursor,after);
        if(next.fact_seq<cursor.fact_seq||next.control_seq<cursor.control_seq)throw new Error('Session observation moved backwards');
        const start=after;
        await advance(next.fact_seq,next.control_seq);
        cursor=next;
        const events=session.snapshotEvents(start);after=session.seq;
        for(const event of events)yield {type:'event',event};
      }
      }finally{observer.close();}
    },
  };
}
