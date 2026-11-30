import {isDeepStrictEqual} from 'node:util';

export function projectionFrame(previous,snapshot){
  if(snapshot.asOfSeq<=(previous?.asOfSeq??-1))return;
  const changes=[];
  for(const [key,val] of Object.entries(snapshot.values)){
    if(!previous||!isDeepStrictEqual(previous.values[key],val))changes.push({key,val});
  }
  if(changes.length)return {type:'projection',seq:snapshot.asOfSeq,changes};
}

/** Live mirrors share per-event changes; Host-wide readers authorize their baselines and updates. */
export function workbenchControl(authorize, {maxBacklog = 2048} = {}) {
  const sessions=new Map(),listeners=new Set(),watched=new Map();
  let hostWide=0;
  // Route before reconstructing frames: only Host-wide readers or readers of
  // this session justify per-event projection work.
  const interested=id=>hostWide>0||watched.has(id);
  function watch(sessionId,delta){
    if(sessionId===undefined){hostWide+=delta;return;}
    const count=(watched.get(sessionId)??0)+delta;
    if(count)watched.set(sessionId,count);else watched.delete(sessionId);
  }
  function notify(id,previous,value){
    const change=projectionFrame(previous,value);
    if(!change)return;
    const frame={...change,sessionId:id};
    for(const listener of listeners)listener.push(frame,previous===undefined);
  }
  function open(id,value,intermediate){
    let entry=sessions.get(id);
    function publish(snapshot,intermediate){
      let previous=entry.value;
      if(snapshot.asOfSeq<=previous.asOfSeq)return;
      if(interested(id)){
        if(intermediate)for(const step of intermediate(previous,snapshot)){
          notify(id,previous,step);previous=step;
        }
        notify(id,previous,snapshot);
      }
      entry.value=snapshot;
    }
    if(entry){entry.references++;publish(value,intermediate);}
    else {
      entry={value,references:1};sessions.set(id,entry);
      if(interested(id))notify(id,undefined,value);
    }
    return {publish,close(){
      if(--entry.references===0)sessions.delete(id);
    }};
  }
  async function* observe(signal,sessionId,allows){
    signal.throwIfAborted();
    let pending=[],wake,closed=false,overflow;
    const listener={
      push(frame,baseline){
        if(sessionId!==undefined&&(baseline||frame.sessionId!==sessionId))return;
        if(allows&&!allows(frame.sessionId))return;
        if(pending.length>=maxBacklog){
          overflow=Error('Session projection observer backlog exceeded capacity');
          listener.close();return;
        }
        pending.push(frame);wake?.();
      },
      close(){
        if(closed)return;
        closed=true;pending=[];listeners.delete(listener);watch(sessionId,-1);
        signal.removeEventListener('abort',listener.close);wake?.();
      },
    };
    const visible=async id=>{try{await authorize(id,signal);return true;}catch(error){if(signal.aborted)throw error;return false;}};
    listeners.add(listener);watch(sessionId,1);signal.addEventListener('abort',listener.close,{once:true});
    try{
      if(sessionId===undefined){
        const projections=Object.create(null);
        const initial=Array.from(sessions,([id,entry])=>[id,entry.value]);
        for(const [id,value] of initial)if(allows?allows(id):await visible(id))projections[id]=value;
        yield {type:'baseline',value:{projections}};
      }else yield {type:'ready'};
      while(!closed){
        if(!pending.length){await new Promise(resolve=>{wake=resolve;});wake=undefined;if(overflow)throw overflow;continue;}
        const batch=pending;pending=[];
        let lastId,admitted;
        for(const frame of batch){
          if(overflow)throw overflow;
          if(closed)return;
          if(sessionId!==undefined){
            const {sessionId:_,...change}=frame;
            yield change;
          }else if(allows){
            if(allows(frame.sessionId))yield frame;
          }else{
            if(frame.sessionId!==lastId){lastId=frame.sessionId;admitted=await visible(lastId);}
            if(admitted&&!closed)yield frame;
          }
        }
      }
      if(overflow)throw overflow;
    }finally{listener.close();}
  }
  return {open,control:(signal,allows)=>observe(signal,undefined,allows),
    observeProjections:({sessionId},signal)=>observe(signal,sessionId),
    close(){for(const listener of [...listeners])listener.close();listeners.clear();sessions.clear();},
  };
}
