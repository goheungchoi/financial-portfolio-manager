// Activity and Performance open with what was last read (artifacts/reviews/2026-11-18-activity-tab, step 2). The last
// successful KIS report per kind ('orders', 'profit') is kept in memory and in one row per kind (activity_last), with
// the account it belongs to, so it survives tab changes and restarts. A report of another account is never returned:
// a read for a different account clears the row.
// 'us-profit': the U.S. realized P/L read beside the Korean one (item 1, step 2).
const KINDS=['orders','profit','us-profit'];
// An automatic refresh waits only five minutes since the last read.
const FRESH_MS=5*60000;
class ActivityCache {
  constructor(db){this.db=db;this.memory=new Map();try{db.exec('CREATE TABLE IF NOT EXISTS activity_last(kind TEXT PRIMARY KEY,payload TEXT NOT NULL)');}catch{}}
  // {data, account, savedAt} or null; null and cleared when it belongs to another account.
  get(kind,account){if(!KINDS.includes(kind)||!account)return null;let row=this.memory.get(kind);
    if(!row){try{const r=this.db.prepare('SELECT payload FROM activity_last WHERE kind=?').get(kind);row=r?JSON.parse(r.payload):null;}catch{row=null;}if(row)this.memory.set(kind,row);}
    if(!row)return null;if(row.account!==account){this.clear(kind);return null;}return row;}
  put(kind,account,data){if(!KINDS.includes(kind)||!account||!data)return;const row={account,data,savedAt:Date.now()};this.memory.set(kind,row);
    try{this.db.prepare('INSERT INTO activity_last VALUES(?,?) ON CONFLICT(kind) DO UPDATE SET payload=excluded.payload').run(kind,JSON.stringify(row));}catch{}}
  clear(kind){for(const k of kind?[kind]:KINDS){this.memory.delete(k);try{this.db.prepare('DELETE FROM activity_last WHERE kind=?').run(k);}catch{}}}
}
// Why an automatic refresh does not run now, or null: never ahead of an account request, a review or an order (each
// market's history read holds the KIS queue for all its pages, about 1.3 s each).
function skipReason({kisBusy=false,reviewBusy=false,orderHeld=false}={}){return orderHeld?'order':reviewBusy?'review':kisBusy?'account':null;}
const SKIP_TEXT={order:'an order is being sent',review:'an AI review is running',account:'another account request is running'};
// The profit report reads Korea and the U.S. (item 1, step 2); each side succeeds or fails alone. The Korean fields stay
// at the top level as before; the U.S. report is `us`. A failed side gives its code (krError / usError, with KIS's own
// words for a U.S. refusal) and its last stored read with its time (krStale / usStale), which never enters the combined
// total. Both failing is a failed report with the Korean code, as before. store: what to keep per kind.
// A stored read is offered only when it is of the period asked (startDate, endDate): one of another period is never shown
// beside a fresh side under one period line.
async function profitReport({readKr,readUs,errorCode,cached=()=>null,brokerText=()=>null,startDate=null,endDate=null}) {
  const {combinedProfit}=require('./kis-activity.cjs');let kr=null,us=null,krError=null,usError=null,usBroker=null;
  try{kr=await readKr();}catch(error){krError=errorCode(error);}
  try{us=await readUs();if(!us||typeof us!=='object'||!us.summary){us=null;usError='INVALID_RESPONSE';}}catch(error){usError=errorCode(error);usBroker=brokerText(error);}
  if(!kr&&!us)return {ok:false,error:krError};
  const stale=kind=>{const row=cached(kind);return row&&row.data?.startDate===startDate&&row.data?.endDate===endDate?{data:row.data,savedAt:row.savedAt}:null;};
  const krStale=kr?null:stale('profit'),usStale=us?null:stale('us-profit');
  const data={...(kr??{}),...(krError?{krError}:{}),...(krStale?{krStale}:{}),...(us?{us}:{}),...(usError?{usError}:{}),...(usBroker?{usBrokerMessage:usBroker}:{}),...(usStale?{usStale}:{}),combined:combinedProfit(kr,us)};
  return {ok:true,data,store:{...(kr?{profit:kr}:{}),...(us?{'us-profit':us}:{})}};
}
// The last stored profit report on opening: Korea's and the U.S. reads as kept, each with its own time; the combined total
// only when both are kept and of the same period. When their periods differ, the newer read (by savedAt) is shown and the
// other is left out as not read, so the combined total is never a sum over two periods.
function cachedProfit(krRow,usRow) {
  if(!krRow&&!usRow)return null;const {combinedProfit}=require('./kis-activity.cjs');
  if(krRow&&usRow&&(krRow.data?.startDate!==usRow.data?.startDate||krRow.data?.endDate!==usRow.data?.endDate)){if((usRow.savedAt??0)>(krRow.savedAt??0))krRow=null;else usRow=null;}
  return {...(krRow?.data??{}),...(usRow?{us:usRow.data,usSavedAt:usRow.savedAt}:{}),...(krRow?{krSavedAt:krRow.savedAt}:{}),combined:combinedProfit(krRow?.data??null,usRow?.data??null)};
}
module.exports={ActivityCache,skipReason,SKIP_TEXT,FRESH_MS,KINDS,profitReport,cachedProfit};
