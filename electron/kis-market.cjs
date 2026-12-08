// The Market feed (the chip): the Korean holdings' quotes, each judged by its own market's hours (found in live use on
// 1.6.3: "Stale" every weekday evening while the feed worked, because any session of any market in scope, a U.S. one
// included, counted as open). The app expects Korean quotes to update only in the KRX regular session: the stream is
// the KRX trades feed (H0STCNT0) and the poll reads KRX prices; no Nextrade prices are received. krSession: whether that
// session is on now (true), off (false: the quotes are closed, never stale), or unknown (null: judged by age as before).
// Inside it a quote is stale when it has none or its last update is more than 60 s old (the stream down and the poll
// skipped behind a busy request line shows so, truthfully). Display only: no order, stop, review or alert reads it.
const FRESH_MS=60000;
function krSessionAt(now=Date.now(),{closedDays=new Set()}={}){
  try{return require('./market-sessions.cjs').marketStatus('KR',now,{closedDays}).open.includes('krx-regular');}catch{return null;}
}
function buildKisMarket(state,quotes,now=Date.now(),{krSession=null}={}) {
  const colors=['#66d9c0','#8ca5ff','#f3ba70','#e39acb','#b9c98b'];
  const normalized=state.snapshot.holdings.map(row=>{
    const quote=quotes.get(row.symbol);
    const timestamp=quote?.source==='stream'?quote.timestamp:quote?.retrievedAt;
    const old=!quote || now-(quote.source==='stream'?quote.receivedAt:quote.retrievedAt)>FRESH_MS || now-timestamp>FRESH_MS;
    return {symbol:row.symbol,price:quote?.price ?? row.price,timestamp,timeBasis:quote?.source==='stream'?'exchange':'retrieval',stale:old&&krSession!==false};
  });
  // priceSource: the account balance's own price until a live quote arrives, so screens can tell settling from a move.
  const holdings=state.snapshot.holdings.map((row,index)=>({symbol:row.symbol,name:row.name,quantity:row.quantity,cost:row.cost,price:normalized[index].price,priceSource:quotes.get(row.symbol)?.price!=null?'quote':'balance',sector:'Unknown',color:colors[index%colors.length]}));
  const times=normalized.map(q=>q.timestamp).filter(Number.isFinite);
  return {source:'kis',environment:state.snapshot.environment,status:state.status==='error'?'error':normalized.some(q=>q.stale)?'stale':'connected',paused:false,error:state.error,
    krSession,lastQuoteAt:times.length?Math.max(...times):null,
    // Which request failed, when, and KIS's code (2026-11-19), so the Market feed can say so.
    ...(state.status==='error'?{failure:{code:state.error??null,request:state.errorRequest??null,at:state.errorAt??null,brokerCode:state.brokerCode??null,brokerMessage:state.brokerMessage??null}}:{}),accountTimestamp:state.snapshot.timestamp,quotes:normalized,snapshot:{cash:state.snapshot.cash,holdings,reportedTotal:state.snapshot.reportedTotal}};
}
// The chip's U.S. part (the user, 2026-12-03: the chip read "Closed" while the U.S. was open). U.S. prices come from
// the U.S. refresh (about once a minute, electron/main.cjs refreshUS), not the stream, so the U.S. part reports that
// refresh. session: which U.S. session the app may trade is open, by the user's switches (environment and enabled as
// market-sessions takes them): 'regular', 'extended' (a switched-on pre-market, after-market or KIS daytime session,
// named by sessionLabel), 'closed' (none the app may trade; an extended session the app does not trade counts as closed),
// or null (unknown). refreshedAt: when the last refresh succeeded. stale: no success in the last 3 minutes, judged only
// in the regular session (or an unknown one), where the app is known to receive moving quotes; which prices KIS's quote
// calls return in the extended sessions is not confirmed (planner, 2026-12-08), so there the part says "open", never
// "live" or "stale". error: the refresh's public code while it fails; it is a warning only while a session the app
// trades is open. Display only, like krSession.
const US_FRESH_MS=180000;
function usSessionAt(now=Date.now(),{environment='mock',enabled={}}={}){
  try{const M=require('./market-sessions.cjs');const today=M.localDay(now,'America/New_York');const rows=[];
    for(let i=-1;i<=1;i++)rows.push(...M.sessionsOn('US',new Date(Date.parse(today+'T00:00:00Z')+i*86400000).toISOString().slice(0,10),{environment,enabled}));
    const open=rows.filter(x=>x.startAt<=now&&now<x.endAt);if(open.some(x=>x.regular))return {kind:'regular',label:'Regular session'};
    const ext=open.find(x=>x.tradable==='app')??null;return ext?{kind:'extended',label:ext.label}:{kind:'closed',label:null};}catch{return null;}
}
function usFeed({session=null,refreshedAt=null,error=null,errorSince=null}={},now=Date.now()){
  const at=Number.isFinite(refreshedAt)?refreshedAt:null,kind=session?.kind??null;
  return {session:kind,sessionLabel:session?.label??null,refreshedAt:at,stale:(kind==='regular'||kind==null)&&(at==null||now-at>US_FRESH_MS),error:error??null,errorSince:Number.isFinite(errorSince)?errorSince:null};
}
module.exports={buildKisMarket,krSessionAt,usSessionAt,usFeed,FRESH_MS,US_FRESH_MS};
