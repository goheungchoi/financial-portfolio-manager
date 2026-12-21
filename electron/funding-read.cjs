// Cash reading retry, amendment 1 (artifacts/reviews/2026-12-22-cash-reading-retry): the Korean balance an order's funding
// check reads before its broker check waits its turn at KIS instead of being skipped while the queue is busy (the periodic
// and manual refreshes still skip). A refresh asked for this purpose is shared when it began after the new ask (or has
// not begun); one that began before it may predate a fill, so another is queued. The wait is bounded at waitMs; then the
// stored reading comes back marked timed out and the two-minute rule decides, as before. The read is queued in line,
// never inside an order's hold, and stays queued after a timeout (its reading is then used as any refresh's). A failed
// read gives the stored reading marked failed. The marks (funding-ledger.cjs READ_NOTE) go on a copy, never on the
// stored reading.
// service: the KIS service (request(operation, payload, {onStart})); reading(): the stored reading the check uses (null
// when not connected); applied(snapshot) / failed(error): what a finished refresh does to the app's state; generation():
// the connection's generation (a reply from an older one is not used); code(error): the app's code for an error.
const {READ_NOTE}=require('./funding-ledger.cjs');
const FUNDING_WAIT_MS=8000;
function fundingRead({service,reading,applied,failed,generation=()=>0,code=e=>String(e?.message??'UNKNOWN'),waitMs=FUNDING_WAIT_MS,clock=Date.now}){
  let current=null;
  const read=()=>{
    if(!reading())return Promise.resolve(null);
    const asked=clock();
    if(!current||current.startedAt!=null&&current.startedAt<asked){const g=generation();const entry={startedAt:null};
      entry.promise=service.request('refresh',undefined,{onStart:t=>{entry.startedAt=t;}})
        .then(snapshot=>{if(g!==generation())return {ok:false,code:'BROKER_UNAVAILABLE'};applied(snapshot);return {ok:true};},error=>{if(g===generation())failed(error);return {ok:false,code:code(error)};})
        .finally(()=>{if(current===entry)current=null;});
      current=entry;}
    let timer;
    return Promise.race([current.promise,new Promise(resolve=>{timer=setTimeout(()=>resolve({timedOut:true}),waitMs);timer.unref?.();})]).finally(()=>clearTimeout(timer)).then(result=>{
      const r=reading();if(!r||result.ok)return r;
      return {...r,[READ_NOTE]:result.timedOut?{timedOut:true,waitedMs:clock()-asked}:{failed:result.code??'BROKER_UNAVAILABLE'}};});};
  read.pending=()=>current;
  return read;}
module.exports={fundingRead,FUNDING_WAIT_MS};
