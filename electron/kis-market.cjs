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
module.exports={buildKisMarket,krSessionAt,FRESH_MS};
