const {randomUUID}=require('node:crypto');const {seoulDate}=require('./kis-activity.cjs');
// Daily account value history, user-recorded deposits/withdrawals and benchmark closes.
// Returns are time-weighted: flows are applied at the start of their day, so deposits do not count as gains.
const INDEXES={KOSPI:{market:'KR',label:'KOSPI'},KOSDAQ:{market:'KR',label:'KOSDAQ'},KOSPI200:{market:'KR',label:'KOSPI 200'},SPX:{market:'US',label:'S&P 500'},COMP:{market:'US',label:'Nasdaq Composite'},NDX:{market:'US',label:'Nasdaq 100'},DJI:{market:'US',label:'Dow Jones'},SOX:{market:'US',label:'Philadelphia Semiconductor'},VIX:{market:'US',label:'VIX'}};
const PERIODS=[['1W',7],['1M',30],['3M',91],['YTD','ytd'],['1Y',365],['All',null]];
const isDay=value=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&!Number.isNaN(Date.parse(value+'T00:00:00Z'));
const shift=(day,days)=>new Date(Date.parse(day+'T00:00:00Z')-days*86400000).toISOString().slice(0,10);
// The valuation behind a day's value (electron/valuation.cjs): both bounds, whether exact or complete, its scope,
// reasons, version and source times, and how far the uncertain range narrowed and widened during the day, per series
// (KRW: Korea, USD: the U.S., COMBINED: both, in KRW), measured between consecutive readings.
// Release review 2026-11-05, P1: the day's change in the headline cannot say how much of it was uncertainty resolving
// and how much market movement (a range resolving to its low end while prices rise looks like one resolving to its high
// end while prices fall). So nothing is inferred: a narrowing could account for anything from none to all of a rise in
// the headline, a widening for none to all of a fall, and those days' P/L is a range and provisional (series). A
// correction needs settlement or funding evidence and goes through valuation-corrections.cjs. resolvedKRW, written by
// the earlier rule, is ignored.
const SCOPES={KRW:v=>v.markets?.KR?.equity,USD:v=>v.markets?.US?.equity,COMBINED:v=>v.combined};
function bounds(valuation,prev){const c=valuation.combined;if(!c||c.low==null)return prev??null;
  const same=prev&&!prev.previousDay,range={};
  for(const [k,f] of Object.entries(SCOPES)){const e=f(valuation),width=e&&Number.isFinite(e.low)&&Number.isFinite(e.high)?e.high-e.low:null;const last=prev?.ranges?.[k]?.last??null;const before=same?prev.ranges?.[k]:null;
    const change=width!=null&&last!=null?width-last:0;range[k]={last:width,narrowed:(before?.narrowed??0)+(change<-1?-change:0),widened:(before?.widened??0)+(change>1?change:0)};}
  return {version:valuation.version,low:c.low,high:c.high,exact:c.exact,complete:c.complete,scope:c.scope,reasons:c.reasons.slice(0,6),at:{KR:valuation.markets.KR.at??null,US:valuation.markets.US.at??null,fx:valuation.fx?.at??null},ranges:range};}
// The U.S. buys a valuation correction settled in a day's range, in U.S. dollars: the day's last reading held them unresolved
// (deducted in the headline, perhaps already in KIS's figures) and the correction gives their amount back, so the part of
// the range they made is a fact for that day. Taken only when a correction raises the day's value by one order's unresolved
// buys, or by all of them, to the cent (in won: that amount at the day's rate, to the won). Any other correction, or a
// piece still open, leaves the range as recorded.
function settledByCorrection(row,adjustments){
  const last=row.valuation?.ranges?.USD?.last,pieces=(row.settlement?.last?.pieces??[]).filter(p=>p?.side==='Buy'&&p.why&&p.usd>0);if(!pieces.length||!(last>0))return 0;
  const orders=new Map();for(const p of pieces){const k=p.orderId??p.pid;orders.set(k,(orders.get(k)??0)+p.usd);}
  const amounts=[...orders.values(),pieces.reduce((n,p)=>n+p.usd,0)].filter(v=>v<=last+0.01);
  for(const a of adjustments)if(a.day===row.day){const hit=amounts.find(v=>a.market==='US'?Math.abs(a.amount-v)<0.01:a.market==='KR'&&row.fx>0&&Math.abs(a.amount-v*row.fx)<=1);if(hit)return hit;}
  return 0;}
// A stored record that parses to an object with its day (R1, release gate 1.5.52), or null.
const readable=payload=>{let p=null;try{p=JSON.parse(payload);}catch{}return p&&typeof p==='object'&&!Array.isArray(p)&&typeof p.day==='string'?p:null;};
class PerformanceHistory {
  constructor(db,clock=Date.now){
    this.db=db;this.clock=clock;
    db.exec('CREATE TABLE IF NOT EXISTS nav_history(account TEXT NOT NULL,day TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(account,day));CREATE TABLE IF NOT EXISTS cash_flows(id TEXT PRIMARY KEY,account TEXT NOT NULL,payload TEXT NOT NULL);CREATE TABLE IF NOT EXISTS benchmark_closes(idx TEXT NOT NULL,day TEXT NOT NULL,close REAL NOT NULL,PRIMARY KEY(idx,day))');
  }
  // Keeps the latest valuation of each Seoul day; a market missing from this refresh keeps its earlier value for the day.
  // awaitingUS: the U.S. balance has not loaded yet (at startup). Korean equity is net of KRW committed to unsettled U.S.
  // buys, which comes from that balance, so nothing is recorded until it arrives.
  record(account,state,{awaitingUS=false}={}){
    if(typeof account!=='string'||!account||!state?.totals||awaitingUS&&state.totals.USD==null)return null;const {KRW,USD,equityKRW}=state.totals;if(KRW==null&&USD==null)return null;
    const day=seoulDate(this.clock()),existing=this.db.prepare('SELECT payload FROM nav_history WHERE account=? AND day=?').get(account,day);const prior=existing?JSON.parse(existing.payload):{};
    // Each market keeps the day's first, highest and lowest observed value and a snapshot of its holdings.
    const holdings=market=>(state.rows??[]).filter(r=>r.market===market&&Number.isFinite(r.quantity)&&Number.isFinite(r.price)).slice(0,80).map(r=>({symbol:r.symbol,name:r.name??r.symbol,quantity:r.quantity,value:r.quantity*r.price,cost:Number.isFinite(r.cost)?r.quantity*r.cost:null}));
    const band=(old,equity,cash,market)=>({equity,cash,open:old?.open??equity,high:Math.max(old?.high??equity,equity),low:Math.min(old?.low??equity,equity),positions:holdings(market)});
    const combined=equityKRW??prior.equityKRW??null;
    // Stage 3.2: the settlement tracker's uncertainty at this reading (settlement hook, set by main): last, this reading's
    // snapshot; seen, every uncertain piece of any reading that day (by id and amount); a failed read is kept as such.
    const settlement=this.settlement?(()=>{let snap=null,error=null;try{snap=this.settlement(account);if(!snap||!Array.isArray(snap.pieces))throw new Error('SNAPSHOT_INVALID');}catch(e){error=String(e?.message??e).slice(0,80);}
      const seen=[...(prior.settlement?.seen??[])];for(const p of snap?.pieces??[])if(!seen.some(s=>s.pid===p.pid&&s.usd===p.usd&&s.side===p.side))seen.push(p);
      // The most U.S. buy obligation open at any reading of the day (stage 3.4 review, CN5); unknown when a reading lacks it.
      const openMax=Math.max(prior.settlement?.openBuysMaxUSD??0,snap?.open?.buysUSD??0),openUnknown=Boolean(prior.settlement?.openUnknown||snap&&!snap.open);
      const openPids=[...new Set([...(prior.settlement?.openPids??[]),...(snap?.open?.pids??[])])];
      return {last:snap,seen,openBuysMaxUSD:openMax,...(snap?.open?.pids?{openPids}:{}),...(openUnknown?{openUnknown:true}:{}),...(error||prior.settlement?.error?{error:error??prior.settlement.error}:{})};})():null;
    const row={day,at:this.clock(),...(state.valuation?{valuation:bounds(state.valuation,prior.valuation??this.lastValuation(account,day))}:{}),KRW:KRW==null?prior.KRW??null:band(prior.KRW,KRW,state.cash?.KRW??null,'KR'),USD:USD==null?prior.USD??null:band(prior.USD,USD,state.cash?.USD??null,'US'),fx:state.fx?.usdKRW??prior.fx??null,equityKRW:combined,
      equityKRWHigh:combined==null?null:Math.max(prior.equityKRWHigh??combined,combined),equityKRWLow:combined==null?null:Math.min(prior.equityKRWLow??combined,combined),...(settlement?{settlement}:{}),
      // C1d-2: a U.S. buy whose funding route KIS had not shown at any reading of the day (the day's per-market split is an estimate).
      ...(state.fundingRoute||prior.fundingRoute?{fundingRoute:{open:Math.max(prior.fundingRoute?.open??0,state.fundingRoute?.open??0)}}:{})};
    this.db.prepare('INSERT INTO nav_history VALUES(?,?,?) ON CONFLICT(account,day) DO UPDATE SET payload=excluded.payload').run(account,day,JSON.stringify(row));return row;
  }
  // The last valuation recorded before day (yesterday's last reading): where today's resolution is measured from.
  // Release gate 1.5.52 (perf-fix-plan.md R1, R2): every reader of a nav_history or cash_flows payload parses each row on
  // its own. A row that cannot be parsed, or is not a record of the expected shape, is skipped: the day behaves exactly as
  // a day that was never recorded. Nothing is deleted or rewritten. The first skip in a run, per table, is logged once
  // through onSkipped (set by main to the app log), with the days (or flow ids) of the rows skipped.
  parseRows(table,rows){const out=[],bad=[];for(const r of rows){const p=readable(r.payload);if(p)out.push(p);else bad.push(r.day??r.id??'?');}
    if(bad.length&&!(this.skipLogged??=new Set()).has(table)){this.skipLogged.add(table);try{this.onSkipped?.(table,bad);}catch{}}return out;}
  // The latest readable record before day (a damaged latest row no longer hides the one before it).
  lastValuation(account,day){const v=this.parseRows('nav_history',this.db.prepare('SELECT day,payload FROM nav_history WHERE account=? AND day<? ORDER BY day DESC LIMIT 10').all(account,day))[0]?.valuation??null;return v?{ranges:v.ranges??{},previousDay:true}:null;}
  // A skipped deposit or withdrawal would otherwise be counted as gain or loss: the summary says how many there are
  // (review of the 1.5.52 fixes, change 1).
  unreadableFlows(account){return this.db.prepare('SELECT payload FROM cash_flows WHERE account=?').all(account).filter(r=>!readable(r.payload)).length;}
  history(account){return this.parseRows('nav_history',this.db.prepare('SELECT day,payload FROM nav_history WHERE account=? ORDER BY day').all(account));}
  flows(account){return this.parseRows('cash_flows',this.db.prepare('SELECT id,payload FROM cash_flows WHERE account=?').all(account)).sort((a,b)=>a.day.localeCompare(b.day)||a.createdAt-b.createdAt);}
  addFlow(account,value){
    const today=seoulDate(this.clock());
    if(typeof account!=='string'||!account||!value||!isDay(value.day)||value.day>today||!['KR','US'].includes(value.market)||!Number.isFinite(value.amount)||value.amount===0||Math.abs(value.amount)>1e12||typeof(value.note??'')!=='string'||String(value.note??'').length>200)throw new Error('INVALID_FLOW');
    // C1d-2: a funding transfer has a deterministic id (funding:<order key>:<leg>), so it can never be written twice.
    const fixed=typeof value.id==='string'&&/^funding:[^\s]{1,160}$/.test(value.id)?value.id:null;
    const flow={id:fixed??randomUUID(),day:value.day,market:value.market,currency:value.market==='US'?'USD':'KRW',amount:value.market==='US'?Math.round(value.amount*100)/100:Math.round(value.amount),note:String(value.note??'').trim(),createdAt:this.clock(),...(value.detected?{detected:true}:{}),...(value.transfer?{transfer:true}:{}),
      ...(Array.isArray(value.pendingIds)&&value.pendingIds.length?{pendingIds:value.pendingIds.slice(0,40).map(String)}:{}),
      ...(value.transfer&&value.awaitingExchange?{awaitingExchange:true}:{}),...(value.transfer&&value.source==='exchange'?{source:'exchange'}:{}),...(value.transfer&&value.source==='funding'&&fixed?{source:'funding'}:{}),
      // When the money moved, if known (release review 2026-11-05, P1): after one balance reading and by the next. A flow
      // entered by hand has only its date. createdAt and confirmedAt say when it was recorded, never when it happened.
      ...(Number.isFinite(value.occurredBy)?{occurredBy:value.occurredBy}:{}),...(Number.isFinite(value.occurredAfter)?{occurredAfter:value.occurredAfter}:{})};
    // Item 9: a deposit or withdrawal you record replaces a detected one it matches (not yet confirmed; same market and
    // sign; the amount within ₩10,000 or $10; your date between the detected change's earliest and latest Seoul day), so
    // the same money is never counted twice. Your record takes its part ids, so the held change stays explained.
    if(!value.detected&&!value.transfer&&!fixed){const span=f=>[f.occurredAfter??f.occurredBy,f.occurredBy].map(t=>Number.isFinite(t)?seoulDate(t):f.day);
      const twin=this.flows(account).find(f=>f.detected&&!f.transfer&&f.market===flow.market&&Math.sign(f.amount)===Math.sign(flow.amount)&&Math.abs(f.amount-flow.amount)<(flow.market==='US'?10:10000)&&(([a,b])=>flow.day>=a&&flow.day<=b)(span(f)));
      if(twin){this.removeFlow(account,twin.id);if(twin.pendingIds?.length)flow.pendingIds=[...new Set([...(flow.pendingIds??[]),...twin.pendingIds])].slice(0,40);flow.replaced={id:twin.id,amount:twin.amount};}}
    this.db.prepare('INSERT INTO cash_flows VALUES(?,?,?)').run(flow.id,account,JSON.stringify(flow));return flow;
  }
  // A recorded transfer whose currency exchange has now been seen: kept as it is, marked so it is not matched again.
  markExchanged(account,ids,exchange){for(const id of ids){const row=this.db.prepare('SELECT payload FROM cash_flows WHERE id=? AND account=?').get(id,account);if(!row)continue;
    this.db.prepare('UPDATE cash_flows SET payload=? WHERE id=? AND account=?').run(JSON.stringify({...JSON.parse(row.payload),exchangedAt:exchange.at,exchange:{KRW:exchange.KRW,USD:exchange.USD}}),id,account);}}
  // A flow you recorded that the flow detector found explains a held cash change (M-1c): it keeps the change's part ids, so
  // the change is not counted again (flowsSince) and the flow explains no other change.
  explainHeld(account,id,{pendingIds,at}){const row=this.db.prepare('SELECT payload FROM cash_flows WHERE id=? AND account=?').get(id,account);if(!row)return;const f=JSON.parse(row.payload);
    this.db.prepare('UPDATE cash_flows SET payload=? WHERE id=? AND account=?').run(JSON.stringify({...f,pendingIds:[...new Set([...(f.pendingIds??[]),...(pendingIds??[]).map(String)])].slice(0,40),explainedHeldAt:at}),id,account);}
  removeFlow(account,id){this.db.prepare('DELETE FROM cash_flows WHERE id=? AND account=?').run(id,account);}
  // A detected flow the user confirmed keeps its amount and stops being flagged.
  confirmFlow(account,id){const row=this.db.prepare('SELECT payload FROM cash_flows WHERE id=? AND account=?').get(id,account);if(!row)throw new Error('INVALID_FLOW');
    const {detected,...flow}=JSON.parse(row.payload);this.db.prepare('UPDATE cash_flows SET payload=? WHERE id=? AND account=?').run(JSON.stringify({...flow,confirmedAt:this.clock()}),id,account);}
  // Money moved in one market since a time (the daily loss baseline's), split into confirmed (recorded or confirmed by
  // you) and unresolved (detected, awaiting you); without a time, that Seoul day's.
  // Release review 2026-11-05, P1: a flow belongs after the baseline by when the money moved, never by when it was
  // recorded or confirmed (a deposit from two days ago entered today is already in the baseline). With its window known,
  // it is after the baseline when it moved after it, before when it moved by it, and otherwise uncertain; with only its
  // date, after when the date is later than the baseline's Seoul date, before when earlier, uncertain on that date.
  // uncertain: the flows whose side of the baseline cannot be told, for the loss scenarios; ids: which flows were counted.
  flowsSince(account,market,since,day=seoulDate(this.clock())){const mine=this.flows(account).filter(f=>f.market===market);
    // range: the lowest and highest total of the uncertain items (each real or not), item by item so that changes in
    // both directions are not netted (stage 2b.4 review of f26d33f).
    const range=list=>({low:list.reduce((n,f)=>n+Math.min(0,f.amount),0),high:list.reduce((n,f)=>n+Math.max(0,f.amount),0)});
    if(!Number.isFinite(since)){const list=mine.filter(f=>f.day===day);return {confirmed:list.filter(f=>!f.detected).reduce((n,f)=>n+f.amount,0),unresolved:list.filter(f=>f.detected).reduce((n,f)=>n+f.amount,0),uncertain:{confirmed:0,unresolved:0},ids:list.map(f=>f.id),range:range(list.filter(f=>f.detected))};}
    const baseDay=seoulDate(since);const side=f=>Number.isFinite(f.occurredBy)?(f.occurredBy<=since?'before':Number.isFinite(f.occurredAfter)&&f.occurredAfter>=since?'after':'uncertain'):f.day<baseDay?'before':f.day>baseDay?'after':'uncertain';
    const sum=(list,detected)=>list.filter(f=>Boolean(f.detected)===detected).reduce((n,f)=>n+f.amount,0);const after=mine.filter(f=>side(f)==='after'),unsure=mine.filter(f=>side(f)==='uncertain');
    return {confirmed:sum(after,false),unresolved:sum(after,true),uncertain:{confirmed:sum(unsure,false),unresolved:sum(unsure,true)},ids:after.map(f=>f.id),uncertainIds:unsure.map(f=>f.id),range:range([...after.filter(f=>f.detected),...unsure])};}
  // Net deposits (positive) and withdrawals in one market's currency on one Seoul day.
  flowsOn(account,day,market){return this.flows(account).filter(f=>f.day===day&&f.market===market).reduce((sum,f)=>sum+f.amount,0);}
  saveCloses(index,rows){if(!INDEXES[index])throw new Error('INVALID_INDEX');const insert=this.db.prepare('INSERT INTO benchmark_closes VALUES(?,?,?) ON CONFLICT(idx,day) DO UPDATE SET close=excluded.close');for(const row of rows)if(isDay(row.day)&&Number.isFinite(row.close)&&row.close>0)insert.run(index,row.day,row.close);}
  closes(index){return this.db.prepare('SELECT day,close FROM benchmark_closes WHERE idx=? ORDER BY day').all(index).map(row=>({day:row.day,close:row.close}));}
  // Money movements by category (audit 2026-11-04, Stage 2): external (recorded or confirmed deposits and withdrawals),
  // transfer (between the Korean and U.S. accounts, including integrated-margin funding) and unresolved (detected,
  // awaiting you). Settlements and fees are explained from trades by the flow detector and are not recorded as flows.
  movements(account){return this.flows(account).map(f=>({...f,category:f.detected?'unresolved':f.transfer?'transfer':'external'}));}
  // series: 'KRW' (Korea account), 'USD' (U.S. account) or 'COMBINED' (KRW, U.S. flows converted at that day's rate).
  // unresolved: 'include' (the headline since item 9, the user's answer (A), 2026-11-17: a detected change awaiting you,
  // and a cash change the flow detector holds (held, set by main; those an open order, a U.S. buy or a settlement may
  // explain are left out), count as deposits or withdrawals) or 'exclude' (the other scenario: they were income or no
  // money moved; the headline from 2026-11-04 (14f8b3d) until item 9, and still what the review context reads).
  // adjustments: versioned valuation corrections (electron/valuation-corrections.cjs), each {day, market, amount} in
  // its market's currency; the recorded values are never changed, the series is computed with them.
  // corrections (stage 3.1, electron/performance-corrections.cjs, set by main): each recorded day's accounting correction
  // in U.S. dollars (the settlement ledger's cash-free changes of the low basis). It is not investment P/L: P/L and the
  // daily return leave it out.
  series(account,kind,{unresolved='include',adjustments=this.adjustments?.(account)??[]}={}){
    // Transfers between the Korean and U.S. accounts move money within the account: they count in each market's series
    // and not in the combined one.
    const history=this.history(account),flows=[...this.flows(account).filter(f=>unresolved==='include'||!f.detected),
      // Held parts that count, each on the Seoul day of its `by` (where its detected flow will fall), so the headline does
      // not move when the change is recorded or confirmed.
      ...(unresolved==='include'?this.heldCounted(account):[])];let previous=null,index=1,lastFx=null,settledBefore=0;const points=[];
    // Settlement simplification S2b: a day's return is its P/L over a base that leaves out the corrections still open in
    // the previous day's value (openUSD, from the settlement ledger: a pre-tracking buy opened as a correction lowers the
    // recorded value until it closes), in U.S. dollars, converted at the previous day's rate in the combined series. A base
    // that is still not positive gives the day no return (never a silent 0%), except a zero base with zero P/L: nothing
    // invested, nothing gained.
    const NO_BASE='the day\'s starting value was not positive';let netUSD=0;
    // A correction read that fails is never taken as "no corrections" (stage 3.1 review, P2): every day of the U.S. and
    // combined series then has no return and no P/L, with the reason.
    let corrections=new Map(),failed=null;if(kind!=='KRW'&&this.corrections)try{corrections=this.corrections(account,history);if(!(corrections instanceof Map))throw new Error('CORRECTIONS_INVALID');}catch(e){corrections=new Map();failed=`settlement corrections could not be read (${String(e?.message??e).slice(0,80)})`;}
    // R2 (2026-12-16): a day's stored count of open funding routes is checked against the recorder now: the day stays an
    // estimate while a group open on it is still open (reported at or before the day's last reading), and is plain once
    // they all settled. An unmatched group (its payment never fully found) marks every day from its report to its end with
    // its own reason, with or without a stored count. No recorder, or an unreadable one: the stored count, as before.
    let routes=null;if(kind!=='COMBINED'&&this.fundingRoutes)try{const r=this.fundingRoutes(account);if(r&&Array.isArray(r.open)&&Array.isArray(r.unmatched))routes=r;}catch{}
    for(const row of history){
      lastFx=row.fx??lastFx;const recorded=kind==='KRW'?row.KRW?.equity:kind==='USD'?row.USD?.equity:row.equityKRW;if(!Number.isFinite(recorded))continue;
      // The valuation corrections in force for the day (S4a: historical restatements are gone).
      const adj=adjustments.filter(a=>a.day===row.day&&(kind==='COMBINED'||a.currency===kind)).reduce((n,a)=>n+(kind==='COMBINED'&&a.currency==='USD'?(lastFx==null?NaN:a.amount*lastFx):a.amount),0);const value=recorded+adj;
      const flow=flows.filter(f=>f.day===row.day&&(kind==='COMBINED'?!f.transfer:f.currency===kind)).reduce((sum,f)=>sum+(kind==='COMBINED'&&f.currency==='USD'?(lastFx==null?NaN:f.amount*lastFx):f.amount),0);
      // Flows recorded on days without a valuation are folded into the next valued day.
      const skipped=previous?flows.filter(f=>f.day>previous.day&&f.day<row.day&&(kind==='COMBINED'?!f.transfer:f.currency===kind)).reduce((sum,f)=>sum+(kind==='COMBINED'&&f.currency==='USD'?(lastFx==null?NaN:f.amount*lastFx):f.amount),0):0;
      // The valuation range narrowing or widening that day (bounds above): P/L is a range, never an inferred flow.
      // What a correction settled of the range (settledByCorrection) is taken out of the widening on the day it starts and out
      // of the narrowing on the day it ends. The range of a U.S. buy is in the U.S. and combined series, never the Korean one.
      const range=row.valuation?.ranges?.[kind]??null,settled=kind==='KRW'?0:settledByCorrection(row,adjustments)*(kind==='COMBINED'?row.fx:1),step=settled-settledBefore;settledBefore=settled;
      const left=(v,cut)=>cut>0?(v-cut<(kind==='USD'?0.01:1)?0:v-cut):v,narrowed=left(range?.narrowed??0,-step),widened=left(range?.widened??0,step);
      const netFlow=flow+skipped,base=previous?previous.value+netFlow:null;
      // The day's correction in the series' currency (U.S. dollars at the day's rate in the combined series).
      const cx=previous?corrections.get(row.day):null,rate=kind==='COMBINED'?lastFx:1,conv=v=>v*(rate??NaN);
      const correction=cx?.items?.length?conv(cx.usd):0;const lost=Boolean(failed&&previous);
      // A day the settlement tracker's state was not recorded for, or could not be read (U4), is unavailable (blocked).
      const blocked=[...(previous?cx?.unavailable??[]:[])];
      const out=Boolean(lost||blocked.length);
      const offset=!previous||kind==='KRW'||!(Math.abs(previous.openUSD)>=0.005)?0:-previous.openUSD*(kind==='COMBINED'?previous.fx??NaN:1),returnBase=previous?base-offset:null,gained=previous?value-previous.value-netFlow-correction:null;
      const dailyReturn=out||!previous?null:returnBase>0&&Number.isFinite(returnBase)?gained/returnBase:returnBase===0&&Math.abs(gained)<0.005?0:null;
      const noBase=Boolean(previous&&!out&&dailyReturn==null);if(noBase)blocked.push(NO_BASE);
      if(dailyReturn!=null)index*=1+dailyReturn;
      // Unrealized P/L and holdings: native for one market; the all-markets series converts U.S. values at the day's rate.
      const parts=kind==='COMBINED'?[[row.KRW,1],[row.USD,lastFx]]:[[kind==='KRW'?row.KRW:row.USD,1]];
      const positions=parts.every(([m,f])=>!m||m.positions&&Number.isFinite(f))?parts.flatMap(([m,f])=>(m?.positions??[]).map(p=>({...p,value:p.value*f,cost:p.cost==null?null:p.cost*f}))):null;
      const unrealized=positions&&positions.length&&positions.every(p=>p.cost!=null)?positions.reduce((sum,p)=>sum+p.value-p.cost,0):positions&&!positions.length?0:null;
      const cash=parts.reduce((sum,[m,f])=>sum==null||!m||m.cash==null||!Number.isFinite(f)?null:sum+m.cash*f,0);
      // C1a: a band adjustment of the series' market replaces the recorded high and low. With the value adjusted, the band
      // still contains it: the value is the day's last reading, so it cannot lie outside the day's range.
      const bandAdj=adjustments.find(a=>a.day===row.day&&a.band&&a.market===(kind==='COMBINED'?'COMBINED':kind==='KRW'?'KR':'US'))??null;
      const recHigh=kind==='COMBINED'?row.equityKRWHigh:(kind==='KRW'?row.KRW:row.USD)?.high,recLow=kind==='COMBINED'?row.equityKRWLow:(kind==='KRW'?row.KRW:row.USD)?.low;
      const high=(h=>adj&&Number.isFinite(h)?Math.max(h,value):h)(bandAdj?.band?.high??recHigh),low=(l=>adj&&Number.isFinite(l)?Math.min(l,value):l)(bandAdj?.band?.low??recLow);
      const known=previous?value-previous.value-netFlow-correction:null,pnl=lost||(blocked.length&&!noBase)?null:known;
      const ranged=pnl!=null&&(narrowed||widened)?{pnlRange:{low:pnl-narrowed,high:pnl+widened},provisional:'the valuation range changed this day; P/L is shown as a range'}:{};
      // Stage 3.4: how the settlement treatment touched the day (consumers label such days and never call them verified).
      // pending (stage 3.4 review, CN5): U.S. buys awaiting settlement evidence during the day; a payment made meanwhile is
      // counted twice until it is matched or reconciled, so the day's return is shown but not verified.
      // C1d-2 (M8): a day with a U.S. buy whose funding route KIS had not shown is an estimate in the market series.
      const routeDay=kind!=='COMBINED'&&Boolean(row.fundingRoute?.open)&&Boolean(previous),seen=g=>!(g.reportedAt>row.at);
      const routeUnknown=kind!=='COMBINED'&&Boolean(previous)&&Boolean(routes?.unmatched.some(g=>seen(g)&&(!Number.isFinite(g.endedAt)||seoulDate(g.endedAt)>=row.day)));
      const routeOpen=routeDay&&(!routes||routes.open.some(seen));
      const settlement=[...(previous&&cx?.pending||routeOpen?['pending']:[]),...(routeUnknown?['routeUnknown']:[]),...(cx?.items?.length?['corrected']:[]),...(lost||blocked.length?['unavailable']:[])];
      points.push({day:row.day,value,...(adj?{recorded,adjustment:adj}:{}),...(settlement.length?{settlement}:{}),...(previous&&cx?.pending?{pendingObligation:cx.pending}:{}),...(routeOpen||routeUnknown?{fundingRouteOpen:true}:{}),flow:netFlow,...(cx?.items?.length?{correction,correctionItems:cx.items,correctionLabel:'accounting correction, not investment return'}:{}),
        ...(lost||blocked.length?{unavailable:[...(lost?[failed]:[]),...blocked]}:{}),
        ...(noBase?{returnOnly:true}:{}),...(offset?{returnBase}:{}),dailyReturn,index,pnl,...(lost||(blocked.length&&!noBase)?{}:ranged),high:Number.isFinite(high)?high:value,low:Number.isFinite(low)?low:value,...(bandAdj?{bandCorrected:bandAdj.version??true,...(bandAdj.band.estimated?{bandEstimated:true}:{})}:{}),cash,unrealized,positions});
      if(previous&&cx?.items?.length&&Number.isFinite(cx.usd))netUSD+=cx.usd;previous={day:row.day,value,openUSD:kind==='KRW'?0:corrections.get(row.day)?.openUSD??0,fx:lastFx};
    }
    // S2b (c): a correction day is an estimate only while the corrections have not netted to zero: a correction still open
    // at the last day, or corrections that do not cancel (a reconciliation with no opening, a rounding record). Once they
    // net to zero the day's return is exact; the corrections stay listed in the corrections card.
    if(Math.abs(previous?.openUSD??0)>=0.005||Math.abs(netUSD)>=0.005)for(const p of points)if(p.settlement?.includes('corrected'))p.correctionOpen=true;
    return points;
  }
  // The held parts that count in the headline, as flows (item 9 section 4).
  heldCounted(account){let held=[];try{held=this.held?.(account)??[];}catch{held=[];}
    return held.filter(p=>p.counted&&Number.isFinite(p.amount)&&Number.isFinite(p.by)).map(p=>({day:seoulDate(p.by),market:p.market,currency:p.market==='US'?'USD':'KRW',amount:p.amount,held:true}));}
  // Period returns, money gain after flows and the matching benchmark change, all from the same start and end days.
  // With money changes awaiting you (detected flows not confirmed, held changes) the summary is provisional: the headline
  // counts them as deposits or withdrawals (item 9, answer (A)), and provisional.excluded gives the period results if
  // they were income or no money moved (scenarios, not a guaranteed range). Held changes something else may explain are
  // listed, not counted.
  summary(account,kind,benchmark,{unresolved='include',adjustments}={}){
    const points=this.series(account,kind,{unresolved,...(adjustments?{adjustments}:{})});if(points.length<1)return {kind,points,periods:[],start:null,end:null,benchmark};
    const end=points.at(-1),closes=benchmark?this.closes(benchmark):[];const closeOn=day=>closes.filter(c=>c.day<=day).at(-1)??null;
    const periods=PERIODS.map(([label,days])=>{
      const target=days==null?points[0].day:days==='ytd'?end.day.slice(0,4)+'-01-01':shift(end.day,days);
      const start=[...points].reverse().find(p=>p.day<=target)??points[0];const partial=start.day>target&&days!=null;
      if(start.day===end.day)return {label,start:start.day,end:end.day,partial,twr:null,gain:null,flows:0,benchmark:null};
      const inside=points.filter(p=>p.day>start.day&&p.day<=end.day),flows=inside.reduce((sum,p)=>sum+p.flow,0),corrections=inside.reduce((sum,p)=>sum+(p.correction??0),0);
      const from=closeOn(start.day),to=closeOn(end.day),unavailable=inside.filter(p=>p.unavailable).map(p=>`${p.day}: ${p.unavailable.join('; ')}`);
      return {label,start:start.day,end:end.day,partial,twr:unavailable.length?null:end.index/start.index-1,gain:inside.some(p=>p.unavailable&&!p.returnOnly)?null:end.value-start.value-flows-corrections,flows,
        ...(affected(inside)?{settlementAffected:affected(inside)}:{}),...(corrections?{corrections}:{}),...(unavailable.length?{unavailable}:{}),benchmark:from&&to&&from.day!==to.day?to.close/from.close-1:null};
    });
    const analytics=Object.fromEntries(periods.map(p=>[p.label,analyze(points,p.start)]));
    const mine=f=>f.day>=points[0].day&&(kind==='COMBINED'||f.currency===kind);let held=[];if(unresolved==='include')try{held=this.held?.(account)??[];}catch{held=[];}
    const open=unresolved==='include'?[...this.movements(account).filter(f=>f.category==='unresolved'&&mine(f)).map(f=>({day:f.day,market:f.market,currency:f.currency,amount:f.amount})),
      ...held.map(p=>({day:seoulDate(p.by),market:p.market,currency:p.market==='US'?'USD':'KRW',amount:p.amount,held:true,counted:Boolean(p.counted),...(p.reason?{reason:p.reason}:{})})).filter(mine)]:[];
    const ranged=points.filter(p=>p.pnlRange).map(p=>({day:p.day,pnl:p.pnl,low:p.pnlRange.low,high:p.pnlRange.high}));
    const provisional=open.length||ranged.length?{...(open.length?{unresolved:open,scenario:'headline counts these as deposits or withdrawals (those not counted are named only); excluded gives the results if they were income or no money moved',
      excluded:this.summary(account,kind,benchmark,{unresolved:'exclude',...(adjustments?{adjustments}:{})}).periods.map(({label,twr,gain})=>({label,twr,gain}))}:{}),...(ranged.length?{rangeChanges:ranged}:{})}:null;
    const unreadable=this.unreadableFlows(account);
    return {kind,benchmark,start:points[0].day,end:end.day,points:points.map(({positions,...p})=>p),periods,analytics,...(provisional?{provisional}:{}),...(unreadable?{unreadableFlows:unreadable}:{})};
  }
}
// Stage 3.4: the days of a window the settlement treatment touched, by kind; null when none.
// S2b (c): corrections count only while they have not netted to zero (correctionOpen).
function affected(days){const n=k=>days.filter(p=>(p.settlement??[]).includes(k)&&(k!=='corrected'||p.correctionOpen)).length;const out={pending:n('pending'),corrected:n('corrected'),unavailable:n('unavailable'),...(n('routeUnknown')?{routeUnknown:n('routeUnknown')}:{})};return Object.values(out).some(Boolean)?out:null;}
// Risk and attribution for the points from a start day: peak, trough, drawdowns, volatility, best and worst days,
// daily P/L and the change in each holding's unrealized P/L.
// Stage 3.4: an unavailable day breaks the time-weighted chain. The
// window's return, its drawdowns from that day on and its gain (when a day is unavailable) are then unavailable, never
// read from the flat index or the raw values. Day statistics use the days with a return and say how many lack one.
// C1a: the points from the first one holding money, when every earlier one is exactly 0 (an account not yet funded is
// not a fall: the U.S. series starts with zeros before its first transfer). A later 0 still counts. analyze takes the
// peak, the trough and the intraday high and low from these; returns and drawdowns use the index, which those zeros do
// not move, so the first funded day keeps its return.
function funded(points){const i=points.findIndex(p=>p.value>0);return i>0&&points.slice(0,i).every(p=>p.value===0)?points.slice(i):points;}
function analyze(points,from){
  const pts=points.filter(p=>p.day>=from);if(!pts.length)return null;const valued=funded(pts);const first=pts[0],last=pts.at(-1);
  const days=pts.slice(1);const rets=days.map(p=>p.dailyReturn).filter(Number.isFinite);
  const gaps=days.filter(p=>p.unavailable),blocked=gaps,firstGap=gaps[0]?.day??null;
  let top=-Infinity,maxDd=0;const drawdown=pts.map(p=>{if(firstGap!=null&&p.day>=firstGap)return {day:p.day,drawdownPct:null};top=Math.max(top,p.index);const dd=p.index/top-1;maxDd=Math.min(maxDd,dd);return {day:p.day,drawdownPct:dd*100};});
  const by=(list,key,dir)=>list.reduce((best,p)=>best==null||dir*(p[key]-best[key])>0?p:best,null);
  const mean=rets.length?rets.reduce((a,b)=>a+b,0)/rets.length:null;const sd=rets.length>=5?Math.sqrt(rets.reduce((a,b)=>a+(b-mean)**2,0)/(rets.length-1)):null;
  const peak=by(valued,'value',1),trough=by(valued,'value',-1),high=by(valued,'high',1),low=by(valued,'low',-1);
  const best=by(days.filter(p=>Number.isFinite(p.dailyReturn)),'dailyReturn',1),worst=by(days.filter(p=>Number.isFinite(p.dailyReturn)),'dailyReturn',-1);
  let contributions=null;
  if(first.positions&&last.positions){const map=new Map();const add=(list,key)=>{for(const p of list){if(p.cost==null)continue;const row=map.get(p.symbol)??{symbol:p.symbol,name:p.name,start:0,end:0,held:{}};row[key]=p.value-p.cost;row.held[key]=true;map.set(p.symbol,row);}};
    add(first.positions,'start');add(last.positions,'end');contributions=[...map.values()].map(r=>({symbol:r.symbol,name:r.name,startUnrealized:r.start,endUnrealized:r.end,change:r.end-r.start,status:r.held.start&&r.held.end?'held':r.held.end?'new':'closed'})).sort((a,b)=>b.change-a.change);}
  const r2=v=>v==null?null:Math.round(v*100)/100;
  const corrections=days.reduce((a,p)=>a+(p.correction??0),0);
  return {from:first.day,to:last.day,days:pts.length,startValue:first.value,endValue:last.value,twrPct:gaps.length?null:r2((last.index/first.index-1)*100),gain:blocked.some(p=>!p.returnOnly)?null:last.value-first.value-days.reduce((a,p)=>a+p.flow,0)-corrections,
    ...(corrections?{corrections}:{}),...(affected(days)?{settlementAffected:affected(days)}:{}),returnDays:rets.length,unavailableDays:blocked.map(p=>({day:p.day,reasons:p.unavailable})),...(gaps.length?{chainBrokenFrom:firstGap}:{}),
    peak:{value:peak.value,day:peak.day},trough:{value:trough.value,day:trough.day},intradayHigh:{value:high.high,day:high.day,...(high.bandEstimated?{estimated:true}:{})},intradayLow:{value:low.low,day:low.day,...(low.bandEstimated?{estimated:true}:{})},
    maxDrawdownPct:gaps.length?null:r2(maxDd*100),currentDrawdownPct:gaps.length?null:r2(drawdown.at(-1).drawdownPct),volatilityPct:sd==null?null:r2(sd*Math.sqrt(252)*100),
    bestDay:best?{day:best.day,returnPct:r2(best.dailyReturn*100),pnl:best.pnl}:null,worstDay:worst?{day:worst.day,returnPct:r2(worst.dailyReturn*100),pnl:worst.pnl}:null,
    positiveDaysPct:rets.length?r2(rets.filter(v=>v>0).length/rets.length*100):null,unrealized:last.unrealized,cashSharePct:last.cash!=null&&last.value>0?r2(last.cash/last.value*100):null,
    dailyPnl:days.map(p=>({day:p.day,pnl:p.pnl,returnPct:p.dailyReturn==null?null:r2(p.dailyReturn*100),...(p.pnlRange?{pnlRange:p.pnlRange}:{}),...(p.unavailable?{unavailable:p.unavailable}:{}),...(p.correction?{correction:p.correction}:{})})),
    drawdown:drawdown.map(d=>({day:d.day,drawdownPct:r2(d.drawdownPct)})),contributions};
}
// D1 (artifacts/reviews/2026-11-12-risk-figures/design.md): the review must not get a peak, trough, volatility or best
// and worst day computed across days whose value is not valid. A day is invalid when it has no return (unavailable) or a
// value that is not positive; a return into or out of such a day is invalid too.
// With one in the window those figures are left out with the reason, and the last unbroken run of valid days is given
// on its own (sinceChainResumed: 2 days or more; volatility and best and worst day from 5 returns, as analyze does).
// null when the window has no invalid day: the section is then exactly as before.
function riskBreak(points,from,to){
  // Days at exactly 0 before the account first holds money (an empty account, not a bad record) are left out first.
  const pts=funded(points.filter(p=>p.day>=from&&p.day<=to));const why=p=>p.unavailable?String(p.unavailable[0]).slice(0,120):!(p.value>0)?'value not positive':null;
  // The window's first day is only a starting value: its own missing return (from before the window) does not count.
  const bad=pts.map((p,i)=>({p,i,why:i===0?(!(p.value>0)?'value not positive':null):why(p)})).filter(x=>x.why);if(!bad.length)return null;
  const r2=v=>v==null?null:Math.round(v*100)/100;
  const list=bad.slice(0,4).map(x=>`${x.p.day}: ${x.why}`).join('; ')+(bad.length>4?`; ${bad.length-4} more`:'');
  const text=`Return chain broken from ${bad[0].p.day} (${list}). Peak, trough, drawdowns, volatility and best and worst days would mix values across it; do not derive them from other figures.`;
  // The run starts at the last invalid day when only its return is missing (its own value is positive), else after it.
  const last=bad.at(-1),usable=last.p.value>0;const run=pts.slice(usable?last.i:last.i+1);let resumed=null;
  if(run.length>=2){let index=1,top=1,maxDd=0;const rets=[];const withRet=[];
    if(run.slice(1).some(p=>!Number.isFinite(p.dailyReturn)))return {from:bad[0].p.day,text,resumed:null};
    for(const [i,p] of run.entries()){if(i>0){index*=1+p.dailyReturn;rets.push(p.dailyReturn);withRet.push(p);}top=Math.max(top,index);maxDd=Math.min(maxDd,index/top-1);}
    const cur=index/top-1;const by=(list,key,dir)=>list.reduce((b,p)=>b==null||dir*(p[key]-b[key])>0?p:b,null);const peak=by(run,'value',1),trough=by(run,'value',-1);
    const enough=rets.length>=5;const mean=enough?rets.reduce((x,y)=>x+y,0)/rets.length:null;const sd=enough?Math.sqrt(rets.reduce((x,y)=>x+(y-mean)**2,0)/(rets.length-1)):null;
    const day=p=>p&&{day:p.day,returnPct:r2(p.dailyReturn*100),pnl:p.pnl==null?null:Math.round(p.pnl)};
    resumed={from:run[0].day,to:run.at(-1).day,days:run.length,peak:{value:Math.round(peak.value),day:peak.day},trough:{value:Math.round(trough.value),day:trough.day},maxDrawdownPct:r2(maxDd*100),currentDrawdownPct:r2(cur*100),
      ...(enough?{volatilityPct:r2(sd*Math.sqrt(252)*100),bestDay:day(by(withRet,'dailyReturn',1)),worstDay:day(by(withRet,'dailyReturn',-1))}:{note:`${rets.length} day return${rets.length===1?'':'s'} since the chain resumed; volatility and best and worst days need 5`})};}
  return {from:bad[0].p.day,text,resumed};
}
// The performance part of the AI review context (main's automation.performanceSummary), from one series' summary.
// Stage 3.4: a period without a return is listed with its reasons, never left out or given a number; accounting
// corrections and days without a return are listed apart.
function reviewSummary(s){return {since:s.start,currency:s.kind,benchmark:s.benchmark==='SPX'?'S&P 500':'KOSPI',timeWeightedReturns:s.periods.filter(p=>p.start!==p.end).map(p=>({period:p.label,from:p.start,partial:p.partial,returnPct:p.twr==null?null:+(p.twr*100).toFixed(2),...(p.unavailable?{unavailable:p.unavailable.slice(0,3).map(x=>String(x).slice(0,240))}:{}),...(p.corrections?{accountingCorrections:Math.round(p.corrections*100)/100}:{}),...(p.settlementAffected?{settlementAffected:p.settlementAffected}:{}),benchmarkPct:p.benchmark==null?null:+(p.benchmark*100).toFixed(2)})),...(()=>{const a=s.analytics?.['3M']??s.analytics?.All;if(!a)return {};const m1=s.analytics?.['1M'];const day=d=>d&&{day:d.day,returnPct:d.returnPct,pnl:Math.round(d.pnl)};const top=(a.contributions??[]).filter(c=>c.change!==0);
      const broken=riskBreak(s.points,a.from,a.to);
      return {risk:{window:`${a.from} to ${a.to}`,...(broken?{peak:null,trough:null}:{peak:{value:Math.round(a.peak.value),day:a.peak.day},trough:{value:Math.round(a.trough.value),day:a.trough.day}}),maxDrawdownPct:broken?null:a.maxDrawdownPct,currentDrawdownPct:broken?null:a.currentDrawdownPct,maxDrawdown1mPct:m1&&!riskBreak(s.points,m1.from,m1.to)?m1.maxDrawdownPct:null,
        ...(broken?{volatilityPct:null,bestDay:null,worstDay:null,positiveDaysPct:null}:{volatilityPct:a.volatilityPct,bestDay:day(a.bestDay),worstDay:day(a.worstDay),positiveDaysPct:a.positiveDaysPct}),daysWithReturn:a.returnDays,daysWithoutReturn:a.unavailableDays.length,...(a.chainBrokenFrom?{returnChainBrokenFrom:a.chainBrokenFrom}:{}),
        ...(broken?{returnChainBrokenFrom:broken.from,riskUnavailable:broken.text,...(broken.resumed?{sinceChainResumed:broken.resumed}:{})}:{})},
        recentDailyPnl:a.dailyPnl.slice(-5).map(p=>({day:p.day,pnl:p.pnl==null?null:Math.round(p.pnl),returnPct:p.returnPct,...(p.unavailable?{unavailable:true}:{}),...(p.correction?{accountingCorrection:Math.round(p.correction*100)/100}:{})})),
        settlement:(()=>{const pts=s.points.filter(p=>p.day>a.from);const corr=pts.filter(p=>p.correction).map(p=>({day:p.day,amount:Math.round(p.correction*100)/100}));const un=pts.filter(p=>p.unavailable).map(p=>({day:p.day,why:String(p.unavailable[0]).slice(0,200)}));
          return corr.length||un.length?{accountingCorrections:corr.slice(-5),daysWithoutReturn:un.slice(-5),label:'accounting corrections (settlement changes with no cash or market move) are not investment return; days without a return could not be read and are unknown, not zero'}:undefined;})(),unrealizedPnl:a.unrealized==null?null:Math.round(a.unrealized),cashSharePct:a.cashSharePct,
        holdingContribution:top.length?{basis:'Change in unrealized P/L over the window',best:top.slice(0,3).map(c=>({symbol:c.symbol,change:Math.round(c.change),status:c.status})),worst:top.slice(-3).reverse().filter(c=>c.change<0).map(c=>({symbol:c.symbol,change:Math.round(c.change),status:c.status}))}:undefined};})()};}
// The whole account's entry of a combined review's performance.history (ALL, 2026-12-03, the user: "I want the agents to see
// the main drawdown as well"; artifacts/reviews/2026-12-03-whole-drawdown): the COMBINED summary (both markets in won,
// transfers between them not flows), with no benchmark (the account holds both markets), reliability from both markets'
// unconfirmed and being-checked money changes (not the Korean uncertain funding: the combined value does not move with it),
// and drawdownSinceStart, the All analytics (since recording began; Home shows the period chosen there, 1M by default, so
// its figure can be smaller; null when the chain is broken).
const WHOLE_ACCOUNT_BASIS='The whole account in won: both markets, U.S. values at each day\'s exchange rate; money moved between the Korean and U.S. sides is not a deposit or withdrawal. drawdownSinceStart is the account\'s main drawdown (from the highest point of the time-weighted return since recording began; the app\'s screens show the same series for the period chosen there); risk covers the last 3 months, as for KR and US. KR and US are each side on its own, and a side\'s drawdown can be far from the account\'s. These figures leave out money changes not yet confirmed, so they can differ slightly from the screen. No benchmark: the account holds both markets. performance.drawdownFromObservedPeakPct is a different figure: today\'s fall from the highest value observed during the day. cashSharePct is cash alone: a fund held to park cash is a holding and is not in it (planGap.cashPct and portfolioExposure.cashPct count it the same way).';
function wholeAccountPerformance(s,{unconfirmed=[],checking=[]}={}){
  const r=reviewPerformance(s,{unconfirmed,checking}),a=s.analytics?.All??null;
  const drawdownSinceStart=!a?null:a.currentDrawdownPct==null?{from:a.from,currentDrawdownPct:null,maxDrawdownPct:null,unavailable:a.chainBrokenFrom?`a day without a return on ${a.chainBrokenFrom} breaks the time-weighted chain`:'not available'}:{from:a.from,currentDrawdownPct:a.currentDrawdownPct,maxDrawdownPct:a.maxDrawdownPct};
  return {basis:WHOLE_ACCOUNT_BASIS,...r,currency:'KRW',benchmark:null,timeWeightedReturns:(r.timeWeightedReturns??[]).map(p=>({...p,benchmarkPct:null})),drawdownSinceStart};
}
// The review context's performance for one market (main's automation.performanceSummary, stage 3.5: one function for main
// and the stage 3 gate harness): the summary, the money changes not yet settled, and whether the returns measure market
// performance (cash movements not yet reconciled and settlement-affected days make them unreliable).
function reviewPerformance(s,{unconfirmed=[],checking=[],uncertainKRW=0}={}){
  const reliability=returnReliability({unconfirmed,checking,uncertainKRW,settlement:(s.analytics?.['3M']??s.analytics?.All)?.settlementAffected??null});
  // A deposit or withdrawal record that could not be read: the returns are estimates (review of the 1.5.52 fixes).
  return {...reviewSummary(s),...(unconfirmed.length?{unconfirmedFlows:unconfirmed}:{}),...(checking.length?{cashChangesBeingChecked:checking}:{}),...(s.unreadableFlows?{unreadableFlows:{count:s.unreadableFlows,fact:`${s.unreadableFlows} recorded deposit or withdrawal record${s.unreadableFlows===1?'':'s'} could not be read; returns are estimates and may count ${s.unreadableFlows===1?'it':'them'} as gain or loss.`}}:{}),returnReliability:reliability};}
// Each market's day for the daily digest (main's automation.performanceToday): its return, or why it has none, its
// accounting correction and its settlement treatment.
function todayFigures(perf,account,day){return [['KR','KRW','Korea'],['US','USD','U.S.']].flatMap(([market,currency,label])=>{const p=perf.series(account,currency).find(x=>x.day===day);
  return p?[{market,currency,label,dailyReturn:p.dailyReturn,pnl:p.pnl??null,correction:p.correction??0,unavailable:p.unavailable??null,settlement:p.settlement??[]}]:[];});}
function benchmarkFor(kind){return kind==='USD'?'SPX':'KOSPI';}
// When a market's session for a trading day is over and its index readings are closes: 15:40 Seoul for Korean indexes,
// 16:20 New York for U.S. ones (after the closing auctions and the VIX settle). An index row fetched before then is an
// intraday reading and is not stored as that day's close.
const nyOffset=day=>{const name=new Date(day+'T12:00:00Z').toLocaleString('en-US',{timeZone:'America/New_York',timeZoneName:'shortOffset'});const m=/GMT([+-]\d+)/.exec(name);const h=m?Number(m[1]):-5;return (h<0?'-':'+')+String(Math.abs(h)).padStart(2,'0')+':00';};
const sessionEnd=(market,day)=>market==='US'?Date.parse(`${day}T16:20:00${nyOffset(day)}`):Date.parse(`${day}T15:40:00+09:00`);
const finishedRows=(index,rows,now=Date.now())=>(rows??[]).filter(r=>isDay(r?.day)&&sessionEnd(INDEXES[index]?.market??'KR',r.day)<=now);
// Whether a Korean or U.S. session ended after `since` (and by `now`): index closes should be refreshed then.
function closedSince(since,now=Date.now()){
  for(let back=0;back<=3;back++){const day=new Date(now+9*3600000-back*86400000).toISOString().slice(0,10);
    for(const market of ['KR','US']){const end=sessionEnd(market,day);if(end>since&&end<=now)return true;}}
  return false;
}
// Whether a market's returns measure market performance, apart from whether its balance is reliable: unconfirmed
// detected flows, cash changes not yet explained, and unknown funding of unsettled U.S. buys (Korean value) are inside them.
// settlement (stage 3.4): the window's settlement-affected days (analyze().settlementAffected): days without a return,
// and accounting corrections make the returns unverified.
function returnReliability({unconfirmed=[],checking=[],uncertainKRW=0,settlement=null}){
  const money=(amount,currency)=>currency==='USD'?`$${Math.abs(amount).toFixed(2)}`:`₩${Math.abs(Math.round(amount)).toLocaleString('en-US')}`;
  const reasons=[...unconfirmed.map(f=>`a detected ${f.amount>0?'deposit':'withdrawal'} of ${money(f.amount,f.currency)} on ${f.day} is not confirmed; returns treat it as one`),
    ...checking.map(f=>`a cash change of ${f.amount>0?'+':'−'}${money(f.amount,f.currency)} since ${String(f.since).slice(0,16).replace('T',' ')} UTC is not yet explained; returns count it as gain or loss`),
    ...(uncertainKRW>0?[`funding of ₩${Math.round(uncertainKRW).toLocaleString('en-US')} of unsettled U.S. buys is not yet known, so Korean value may be understated`]:[]),
    ...(settlement?.unavailable?[`${settlement.unavailable} recorded day${settlement.unavailable>1?'s have':' has'} no return (the account or the settlement tracker could not be read then); returns spanning ${settlement.unavailable>1?'them':'it'} are unavailable, not zero`]:[]),
    ...(settlement?.pending?[`${settlement.pending} day${settlement.pending>1?'s have':' has'} a U.S. buy still awaiting settlement: ${settlement.pending>1?'those returns are estimates':'that return is an estimate'} until it settles, by KIS evidence or after 3 business days`]:[]),
    ...(settlement?.routeUnknown?[`${settlement.routeUnknown} day${settlement.routeUnknown>1?'s have':' has'} a U.S. buy whose payment KIS never fully showed: ${settlement.routeUnknown>1?'those returns stay estimates':'that return stays an estimate'}`]:[]),
    ...(settlement?.corrected?[`${settlement.corrected} day${settlement.corrected>1?'s include':' includes'} accounting corrections, kept out of returns`]:[])];
  return reasons.length?{reliable:false,reasons}:{reliable:true};
}
module.exports={PerformanceHistory,INDEXES,benchmarkFor,analyze,riskBreak,reviewSummary,reviewPerformance,wholeAccountPerformance,WHOLE_ACCOUNT_BASIS,todayFigures,finishedRows,closedSince,sessionEnd,returnReliability};
