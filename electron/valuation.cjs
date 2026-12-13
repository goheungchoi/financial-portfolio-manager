// One account valuation (audit 2026-11-04, Stage 2): every consumer reads net equity from here, per currency before FX:
//   net equity = cash assets + long market value + receivables - settlement payables - margin principal
//                - current short liability - accrued financing
// Each component is counted once, says whether it was observed (a broker figure), derived (from the app's own fill
// records or other observed figures) or unknown, and names its source. Unknown is never zero: it makes the value
// incomplete or a range.
// - Korean cash is KIS projected settled cash (prvs_rcdl_excc_amt), which already nets Korean trades awaiting
//   settlement; nothing is added or subtracted for them again. Without it, deposit cash is used and the value is
//   incomplete while Korean trades may be unsettled.
// - U.S. buys paid through integrated margin: KIS keeps their KRW in the Korean deposit until settlement and reports the
//   amount (ustl_buy_amt_smtl), not how it is paid. The part known to be KRW-funded is subtracted in both bounds; the
//   rest is subtracted in the low bound only (it may already have left U.S. cash).
// - U.S. buys filled but in no broker figure yet (inFlight; for example a U.S. buy paid from unsettled sale proceeds
//   was in neither currency until settlement): the fills the tracker holds open, subtracted in the low bound only; which
//   fills KIS's figures cover is decided by the tracker's evidence, never by subtracting KIS's aggregate. U.S. sales
//   filled but not yet in the pending proceeds raise the high bound.
// - Credit accounts (margin loans, short sales) take KIS net assets (nass_amt), which already deduct loans and short
//   obligations, so nothing is deducted twice; the app's own sum is kept beside it as a bridge. Until the field
//   meanings are verified (Stage 3) such a value is marked unverified, not exact; without net assets it is incomplete.
// The headline is the low bound: an estimate whenever the bounds differ, never presented as reconciled.
// 2026-11-05: in-flight U.S. fills are no longer netted against KIS's aggregates (fix review of 34474f7).
const VERSION='net-equity 2026-11-05';
const STALE_MS=15*60000;
const SC=require('./settlement-check.cjs');
const sum=(rows,f)=>rows.reduce((n,r)=>n+f(r),0);
const finite=v=>typeof v==='number'&&Number.isFinite(v);
const at=s=>{const t=Date.parse(s?.timestamp??'');return Number.isFinite(t)?t:null;};
// A component: amount as it enters net equity (liabilities negative); low/high when it is a range.
const part=(name,amount,basis,source,extra={})=>({name,amount,low:extra.low??amount,high:extra.high??amount,basis,source,...(extra.note?{note:extra.note}:{})});
function equityOf(components){return {low:sum(components,c=>c.low),high:sum(components,c=>c.high)};}

function korea(k,{us,now,funding=null,inFlight=null,rate=null}){
  if(!k)return {currency:'KRW',available:false,reasons:['Korean balance not loaded']};
  const reasons=[],components=[];const long=k.holdings??[];
  // B1: a reading KIS is still settling is never exact; its cash is worked out from KIS's own parts where they give it, as a
  // range when a purchase is listed (settlement-check.cjs estimateKr).
  const est=k.settlementEstimated??null;if(k.settlementProvisional)reasons.push(est?SC.ESTIMATE_REASON:SC.UNESTIMATED_REASON);
  const settled=finite(k.settledCash)?k.settledCash:null;
  if(est)components.push(part('cash',est.low,'derived','Korean cash once KIS nets the listed trades: deposit less buys and fees, plus sales',{low:est.low,high:est.high,...(est.high>est.low?{note:'KIS may already have taken the listed purchase from the deposit'}:{})}));
  else if(settled!=null)components.push(part('cash',settled,'observed','KIS projected settled cash (prvs_rcdl_excc_amt), Korean settlements netted'));
  else{components.push(part('cash',k.cash,'observed','KIS deposit cash (dnca_tot_amt); Korean trades awaiting settlement are not netted'));reasons.push('projected settled cash was not reported, so Korean trades awaiting settlement are not netted');}
  components.push(part('long',sum(long,h=>h.quantity*h.price),'observed','Korean holdings at their latest prices'));
  // U.S. buys awaiting settlement through integrated margin (electron/integrated-settlement.cjs).
  const {unsettledKRW:total,confirmedKRW:known}=require('./integrated-settlement.cjs').settlement(us);
  // C1d-2 (funding-transfers.cjs): with the recorder, the Korean low deducts only the KRW KIS has shown for U.S. buys and
  // the reported amount no tracked buy explains; the U.S. side carries the buys whose route is not yet shown. The high
  // deducts what the funding tracker confirms, at most the low's amount (the rest is in the U.S. high: combined unchanged).
  const split0=funding&&total>0?fundingSplit(funding,total,known,splitContext(us,inFlight,funding,rate)):null;
  // F-d1 (multi-order R5): KRW KIS has settled from Korea for K1 groups, gone from its report but not yet seen leaving
  // Korean cash (the Korean reading after the U.S. one), is still Korean money owed: deducted in the low and the high.
  // The loss value already deducts it (krwUnpaidKRW); it subtracts this component whole, so the loss value is unchanged.
  const settledUnpaid=funding?Math.max(0,Number(funding.krwSettledUnpaidKRW)||0):0;
  const split=split0?{...split0,krLow:split0.krLow+settledUnpaid,krHigh:split0.krHigh+settledUnpaid}:settledUnpaid>0?{krLow:settledUnpaid,krHigh:settledUnpaid}:null;
  if(split){if(split.krLow>0||split.krHigh>0)components.push(part('usBuyFunding',-split.krLow,split.krLow===split.krHigh?'observed':'derived','U.S. buys awaiting settlement (ustl_buy_amt_smtl): the KRW KIS has shown for them'+(settledUnpaid>0?`, and ₩${Math.round(settledUnpaid).toLocaleString('en-US')} KIS settled from Korea not yet seen leaving Korean cash`:''),{low:-split.krLow,high:-split.krHigh,note:split.krLow===split.krHigh?'paid in KRW':`${Math.round(split.krLow-split.krHigh)} of it may have been paid in USD`}));}
  else if(total>0)components.push(part('usBuyFunding',-total,known===total?'observed':'derived','U.S. buys awaiting settlement (ustl_buy_amt_smtl)',{low:-total,high:-known,note:known===total?'paid in KRW':`${Math.round(total-known)} of it may have been paid in USD`}));
  const credit=Boolean(k.loanTotal||k.shortProceeds||(k.shorts??[]).length);let brokerNet=null;
  // B3a (found in live use, a distribution short opened and covered in KIS's own app): KIS's net assets (nass_amt) are
  // total value less tot_loan_amt, and count a short as zero at any price (its row is in the holdings' value at +market
  // and in tot_loan_amt at -market); the sale proceeds are in no cash figure. So the account's value is net assets plus
  // each short's proceeds less its obligation at market (stln_slng_chgs - loan_amt). Exact only when every credit row is
  // a distribution short (no margin loan, no own-stock-loan short) and both identities hold to the won: net assets =
  // total - loans, and loans = the shorts' obligations. Otherwise the range below stays, naming what is unconfirmed.
  const settledShort=(()=>{const shorts=k.shorts??[];if(!shorts.length||long.some(h=>(h.loans??[]).length))return false;
    if(!shorts.every(s=>s.source==='distribution'&&finite(s.loanAmount)&&finite(s.proceeds)))return false;
    if(![k.netAssets,k.grossTotal,k.loanTotal].every(finite))return false;
    return Math.abs(k.netAssets-(k.grossTotal-k.loanTotal))<=1&&Math.abs(k.loanTotal-sum(shorts,s=>s.loanAmount))<=1;})();
  if(credit&&settledShort){const shorts=k.shorts,obligation=sum(shorts,s=>s.loanAmount),gain=sum(shorts,s=>s.proceeds-s.loanAmount);
    const funding=components.filter(c=>c.name==='usBuyFunding');components.length=0;
    components.push(part('netAssets',k.netAssets+gain,'observed',"KIS net assets (nass_amt, which counts a short as zero) plus each short's sale proceeds less its obligation at market (stln_slng_chgs - loan_amt)"),...funding);
    return finish('KRW',k,components,reasons,{credit:{loanTotal:k.loanTotal,shortProceeds:k.shortProceeds??null,shortLiability:obligation,shortGain:gain,brokerNet:k.netAssets,settled:true}},now,{reportedTotal:k.reportedTotal,grossTotal:k.grossTotal});}
  if(credit){
    // Why the range stays (B3a): which credit rows are not yet confirmed.
    if((k.shorts??[]).some(s=>s.source==='self'))reasons.push('an own-stock-loan short (자기대주) is open, whose rows are not yet confirmed');
    if(long.some(h=>(h.loans??[]).length))reasons.push('a margin loan (융자) is open, whose rows are not yet confirmed');
    const shortLiability=sum(k.shorts??[],s=>s.quantity*s.price);
    const computed=sum(components,c=>c.amount)+(k.shortProceeds??0)-(k.loanTotal??0)-shortLiability;
    brokerNet=finite(k.netAssets)?k.netAssets:null;
    if(brokerNet==null)reasons.push('margin or short positions are open and KIS net assets were not reported');
    // Net assets already deduct loans and short obligations; the U.S. funding adjustment still applies.
    const funding=components.filter(c=>c.name==='usBuyFunding');components.length=0;
    // Stage 3 (U4 unresolved): KIS does not say whether net assets deduct short obligations and interest, nor whether
    // short-sale proceeds are already in projected cash. The value is the range over those readings, the lowest the
    // headline, so an unconfirmed field never becomes trusted equity or a risk input on its own.
    const inCash=computed-(k.shortProceeds??0),readings=[brokerNet,computed,inCash].filter(finite);const lo=Math.min(...readings),hi=Math.max(...readings);
    components.push(part('netAssets',lo,brokerNet!=null?'observed':'derived','KIS net assets (nass_amt), and the app sum with short proceeds counted apart from or inside projected cash',{low:lo,high:hi,note:'credit field meanings unconfirmed (U4)'}),...funding);
    reasons.push('credit field meanings are not yet verified against the KIS contract (Stage 3), and accrued financing is not reported');
    return finish('KRW',k,components,reasons,{credit:{loanTotal:k.loanTotal??null,shortProceeds:k.shortProceeds??null,shortLiability,computedNet:computed,brokerNet},unverified:true},now,{reportedTotal:k.reportedTotal,grossTotal:k.grossTotal??null});
  }
  return finish('KRW',k,components,reasons,{},now,{reportedTotal:est?est.reported.reportedTotal:k.reportedTotal,bridge:bridge(k,components)});
}
// The Korean value against KIS's own total (tot_evlu_amt, projected cash plus holdings at the broker price), part by
// part: holdings at the latest prices against the broker's prices, the cash in the broker's total against projected
// settled cash, and the U.S. buy funding KIS's total does not net. A nonzero cash difference means the two cash
// figures do not mean the same thing and is reported, not hidden. Null without the broker's figures.
function bridge(k,components){
  const r=k.raw??{};const total=finite(r.tot_evlu_amt)?r.tot_evlu_amt:null,brokerLong=finite(r.scts_evlu_amt)?r.scts_evlu_amt:null;if(total==null||brokerLong==null)return null;
  const get=n=>components.find(c=>c.name===n);const cash=get('cash').amount,long=get('long').amount,funding=get('usBuyFunding');
  const items=[{name:'prices',amount:long-brokerLong,note:'holdings at the latest prices against the broker price'},{name:'cashBasis',amount:cash-(total-brokerLong),note:'projected settled cash against the cash in the KIS total'},...(funding?[{name:'usBuyFunding',amount:funding.low,high:funding.high,note:'U.S. buys awaiting settlement, not netted in the KIS total'}]:[])];
  return {brokerTotal:total,field:'tot_evlu_amt',items,explained:Math.abs(items.find(i=>i.name==='cashBasis').amount)<1};
}
function unitedStates(u,{inFlight,now,funding=null,rate=null}){
  if(!u)return {currency:'USD',available:false,reasons:['U.S. balance not loaded']};
  const reasons=[],components=[];
  components.push(part('cash',u.cash,'observed','KIS U.S. deposit (frcr_dncl_amt_2)'));
  const pending=finite(u.pendingSaleProceeds)?Math.max(0,u.pendingSaleProceeds):0;
  // Sales the tracker holds in flight (InFlight below) may be missing from the pending proceeds: they raise the high
  // bound only. Which sales KIS's total covers is the tracker's evidence, never KIS's total less the app's.
  const sells=Math.max(0,inFlight?.sellsUSD??0);
  if(pending>0||sells>0)components.push(part('receivable',pending,'observed','U.S. sale proceeds awaiting settlement (frcr_sll_amt_smtl)',{low:pending,high:pending+sells,...(sells>0?{note:`${sells.toFixed(2)} of filled sales not yet reported by KIS`}:{})}));
  components.push(part('long',sum(u.holdings??[],h=>h.quantity*h.price),'observed','U.S. holdings at their latest prices'));
  // Buys the tracker holds in flight: every open fill, subtracted in the low bound only. Fix review of 34474f7, P1: the
  // amount KIS reports awaiting settlement was subtracted from them, so an older reported purchase cancelled a newer
  // unreported one and a purchase raised equity, labelled exact. Coverage is the tracker's: a fill it matched to KIS
  // evidence is no longer open; one it could not tell apart (unresolved) stays in the low bound, where both obligations
  // count, and out of the high bound, where it may already be counted, and the value says so.
  // M-1.6c1: less the pieces a reported group carries already (coverage, capped per group).
  const buys=Math.max(0,(inFlight?.buysUSD??0)-coveredInFlight(inFlight,funding,rate));
  if(buys>0.005)components.push(part('inFlightBuys',-buys,'derived','U.S. buys the app saw fill that no KIS evidence covers yet (fill records)',{low:-buys,high:0,note:'paid from U.S. cash or proceeds at settlement, or already deducted'}));
  for(const [k,what] of [['buysUSD','buys'],['sellsUSD','sales']]){const u=inFlight?.unresolved?.[k]??0,o=inFlight?.overdue?.[k]??0;if(u>0.005)reasons.push(`$${u.toFixed(2)} of U.S. ${what} in flight may already be in KIS figures: unresolved, so the value is a range`);
    if(o>0.005)reasons.push(`$${o.toFixed(2)} of U.S. ${what} in flight from before the age rule; they close at the next reading`);}
  // Bootstrap B1 (stage 2b): fills from before tracking started stay in flight until evidence or the age rule closes them.
  // C1d-2: the U.S. buys KIS reports whose KRW part it has not shown carry their reported amount here, in the low bound.
  {const {unsettledKRW:total,confirmedKRW:known}=require('./integrated-settlement.cjs').settlement(u);const split=funding&&total>0&&rate>0?fundingSplit(funding,total,known,splitContext(u,inFlight,funding,rate)):null;
    if(split&&(split.usLowKRW>0||split.usHighKRW>0)){components.push(part('fundingRouteOpen',-split.usLowKRW/rate,'derived','U.S. buys KIS reports awaiting settlement whose KRW part it has not shown',{low:-split.usLowKRW/rate,high:-split.usHighKRW/rate,note:'assumed paid from U.S. cash or proceeds; KIS may take KRW'}));
      if(split.usLowKRW>0)reasons.push(`${funding.usOrders||1} U.S. buy${(funding.usOrders||1)>1?'s':''}: funding route not yet shown by KIS, so the value is an estimate`);}}
  // F-d3: a U.S. buy whose report KIS dropped before taking U.S. cash or exchanging KRW is still owed (awaiting-krw): in
  // the low and the high until KIS's debit or the Korean exchange is seen.
  {const owed=Math.max(0,Number(funding?.usAwaitingUSD)||0);if(owed>0.005){components.push(part('fundingAwaiting',-owed,'derived','U.S. buys KIS settled before taking their payment: owed until its U.S. debit or KRW exchange is seen',{low:-owed,high:-owed}));reasons.push(`${owed.toFixed(2)} of U.S. buys settled by KIS awaits its payment (U.S. debit or KRW exchange)`);}}
  const pre=inFlight?.pretracking?.count??0;if(pre)reasons.push(`${pre} pre-tracking U.S. fill${pre>1?'s':''} awaiting verification: the value is provisional`);
  return finish('USD',u,components,reasons,{},now,{reportedTotal:u.reportedTotal});
}
// C1d-2: the split of KIS's reported amount (total, in KRW) between the markets, from the recorder (funding-transfers.cjs
// current): the Korean low takes the KRW shown plus the provisional amount; the U.S. low the groups not yet shown. The
// Korean high takes the confirmed amount, at most the Korean low's; the rest of it lowers the U.S. high, so the combined
// bounds equal those without the recorder (M1). What the groups and the provisional amount do not cover stays Korean.
// M-1.6a: the provisional amount (KIS's report no tracked buy explains) is split as KIS pays: from U.S. money first, KRW
// for the shortfall (settlement clean-up ruling "Option 1, USD first": KIS was seen paying USD first when USD was there,
// and KRW when it was not). usP: of P less the U.S. buys InFlight still holds as possibly
// reported (they carry their obligation already), the part U.S. money can pay (ctx.usMoneyUSD at ctx.rate). Without a rate, or
// without U.S. money, all of it stays Korean, as before. The combined value counts it once either way.
function fundingSplit(f,total,known,ctx=null){const P=Math.max(0,f.provisionalKRW??0),rate=ctx?.rate>0?ctx.rate:null;
  // F1 (review): U.S. money already excludes every in-flight buy, so the flagged ones come off P first, and U.S. money
  // pays what is left of it: min(max(0, P − R), money).
  const usP=rate==null?0:Math.min(Math.max(0,P-Math.max(0,ctx.reportedInFlightUSD??0)*rate),Math.max(0,ctx.usMoneyUSD??0)*rate);
  const kr=Math.min(total,Math.max(0,(f.krwKRW??0)+P-usP)),usLow=Math.min(total-kr,Math.max(0,(f.usReportedKRW??0)+usP)),krLow=total-usLow;
  const krHigh=Math.min(known,krLow);return {krLow,krHigh,usLowKRW:usLow,usHighKRW:known-krHigh};}
// The split's U.S. side (M-1.6a): U.S. money that could pay a report (cash and pending proceeds, less the U.S. buys in
// flight and the U.S. groups not yet shown) and the in-flight buys flagged as possibly reported. Both markets use it.
function splitContext(us,inFlight,funding,rate){if(!(rate>0)||!us)return null;const grouped=groupedOrders(funding);
  const money=(Number(us.cash)||0)+(Number(us.pendingSaleProceeds)||0)-Math.max(0,(inFlight?.buysUSD??0)-coveredInFlight(inFlight,funding,rate))-Math.max(0,funding?.usReportedKRW??0)/rate;
  // M-1.6c1: a flagged piece a group covers is the group's, not part of the provisional amount.
  const reported=(inFlight?.open??[]).filter(p=>p.side==='Buy'&&REPORTED.includes(p.unresolved?.why)&&!grouped.has(String(p.id))).reduce((n,p)=>n+(Number(p.usd)||0),0);
  return {rate,usMoneyUSD:money,reportedInFlightUSD:reported};}
// M-1.6c1 (Alt 3): an in-flight U.S. buy piece whose order is in a group KIS still reports (funding-transfers current
// reportedGroups) is covered by that group, which carries its obligation (the U.S. owing it, or the Korean KRW paying it):
// the piece is not deducted again. Per group at most its reported KRW at the rate, so a piece of a buy KIS has not reported
// yet (a batch booked with one small buy missing) stays deducted. InFlight itself is unchanged: no piece is closed.
const groupedOrders=funding=>new Set((funding?.reportedGroups??[]).flatMap(g=>(g.orders??[]).map(String)));
function coveredInFlight(inFlight,funding,rate){if(!(rate>0))return 0;const open=(inFlight?.open??[]).filter(p=>p.side==='Buy');let n=0;
  for(const g of funding?.reportedGroups??[]){const ids=new Set((g.orders??[]).map(String));const s=open.filter(p=>ids.has(String(p.id))).reduce((t,p)=>t+(Number(p.usd)||0),0);n+=Math.min(s,Math.max(0,g.reportedKRW||0)/rate);}
  // M-1.6d (R5, seed 116): never more than KIS reports now. A group the recorder could not match to KIS's settlement
  // (equal amounts: no unique set) stays "reported" after KIS's report is gone; its obligation follows KIS's figure, so
  // covering its pieces beyond that figure counted them nowhere (a false gain).
  if(Number.isFinite(funding?.reportedKRW))n=Math.min(n,Math.max(0,funding.reportedKRW)/rate);
  // M-1.6c2: a group KIS settled through the KRW route covers its pieces still in flight up to its KRW part (the reported
  // KRW less the USD KIS took), until the tracker closes them a reading later.
  for(const g of funding?.krwSettledGroups??[]){const ids=new Set((g.orders??[]).map(String));const s=open.filter(p=>ids.has(String(p.id))).reduce((t,p)=>t+(Number(p.usd)||0),0);n+=Math.min(s,Math.max(0,(g.reportedKRW||0)/rate-(g.paidUSD||0)));}
  return n;}
function finish(currency,s,components,reasons,extra,now,broker){
  const t=at(s);const stale=t==null||now-t>STALE_MS;if(stale)reasons.push(t==null?'balance time unknown':`balance is ${Math.round((now-t)/60000)} minutes old`);
  const missing=components.filter(c=>!finite(c.low)||!finite(c.high));if(missing.length)reasons.push(`not a number: ${missing.map(c=>c.name).join(', ')}`);
  const equity=missing.length?{low:null,high:null}:equityOf(components);
  const complete=!missing.length&&!reasons.some(r=>/not reported|not netted|not a number/.test(r));
  return {currency,available:true,at:t,stale,complete,exact:complete&&!extra.unverified&&!(currency==='KRW'&&s.settlementProvisional)&&equity.high-equity.low<0.005,components,equity,broker,reasons,...extra};
}
// korea, us: the broker snapshots as the app holds them (holdings priced at the latest quotes); fx: {usdKRW, source,
// timestamp}; inFlight: {buysUSD, sellsUSD} from fills KIS may not report yet. Returns both markets and the combined
// value in KRW: low (the headline), high, whether it is exact, complete, which markets it covers and why not.
function value({korea:k=null,us=null,fx=null,inFlight=null,funding=null,now=Date.now()}={}){
  const rate=fx?.usdKRW>0&&Number.isFinite(fx.usdKRW)?fx.usdKRW:null;
  const KR=korea(k,{us,now,funding,inFlight,rate}),US=unitedStates(us,{inFlight,now,funding,rate});
  const reasons=[...(KR.available?[]:['Korean balance not loaded']),...(US.available?[]:['U.S. balance not loaded'])];
  const usLow=US.equity?.low,usHigh=US.equity?.high;const usZero=US.available&&usLow===0&&usHigh===0;
  if(US.available&&rate==null&&!usZero)reasons.push('no USD/KRW rate');
  const scope=[...(KR.available?['KR']:[]),...(US.available&&(rate!=null||usZero)?['US']:[])];
  const conv=v=>v==null?null:v*(rate??0);
  const low=scope.length&&scope.every(m=>(m==='KR'?KR:US).equity.low!=null)?(scope.includes('KR')?KR.equity.low:0)+(scope.includes('US')?conv(usLow):0):null;
  const high=low==null?null:(scope.includes('KR')?KR.equity.high:0)+(scope.includes('US')?conv(usHigh):0);
  const complete=scope.length===2&&KR.complete&&US.complete;
  for(const [m,v] of [['Korea',KR],['U.S.',US]])if(v.available)for(const r of v.reasons)reasons.push(`${m}: ${r}`);
  return {version:VERSION,at:now,fx:rate?{usdKRW:rate,source:fx.source??null,at:at(fx)}:null,markets:{KR,US},
    combined:{low,high,headline:low,exact:complete&&KR.exact&&US.exact&&high-low<0.5,complete,scope,stale:[KR,US].some(v=>v.available&&v.stale),reasons}};
}
// U.S. fills KIS may not reflect yet (value's inFlight), decided by evidence at each U.S. balance reading:
// - each order's fills are kept as its cumulative execution amount (KIS net cash when known, otherwise gross) and
//   quantity. A reading adds the new cumulative amount less the last one (fix review 2026-11-05, P2: the new quantity
//   at the new average misstated a partial fill whose average moved), so an order's pieces sum to its final amount to
//   the cent. A changed amount at the same quantity (a price correction, or fees becoming known) corrects the order's
//   open pieces; each piece says whether its amount is net of fees or gross;
// - new pieces are compared with the previous reading: if U.S. cash plus pending proceeds already moved by their
//   amount, KIS reflects them; otherwise they are in flight;
// - fills in flight leave on evidence. Each piece of evidence is a change first seen at one reading, recorded with its
//   time, the fills open then and what it was allocated to, and used at most once (fix review 2026-11-05, P1):
//   - a rise since the previous reading in what KIS reports awaiting settlement for a side (ustl_buy_amt_smtl / sales)
//     settles the oldest open fills of that side whose total it matches within the tolerance either way. A rise that
//     matches none is recorded as unmatched and is not carried forward: a fill seen later stays open, marked
//     unresolved, because KIS may have reported it before the app saw it fill;
//   - a cash movement settles fills of a side while only that side is open (buys and sales together net, so it cannot
//     be divided). A fall in reported buys (with the fall in U.S. cash that comes with it) is a reported buy settling:
//     it settles only fills marked unresolved for having been reported before they were seen, which it resolves;
//   - cash and the reported total are not independent: one purchase may show in both, in one reading or apart (fix
//     review of 34474f7, P1). Every allocation through one channel, new fills reflected at once included, is recorded
//     and paired with a later (or same-reading) allocation of the same amount and side through the other channel within
//     PAIR_DAYS; the fills the second would clear stay open, marked unresolved, instead of being cleared twice. A
//     reported trade settling with a cash payment resolves them: cash has then gone out for both, whichever was which;
//   - a reported rise matching no open fill while fills of its side are open may cover part of them: they are marked
//     unresolved;
//   - a movement that matches no set of open fills (an unrelated deposit or withdrawal) settles nothing;
//   - strict uniqueness (stage 2b, A5): evidence settles fills only when exactly one set of open fills of its side
//     matches it; when several sets fit (equal amounts on different fills, or different combinations), or more than
//     BOUND fills could be candidates, nothing is applied and the candidate sets are recorded;
//   - exact amounts (stage 2b): the evidence amount is allocated to the set's fills oldest first, each up to its own
//     amount, in cents; a fill not fully covered keeps its remainder in flight, unresolved ("evidence short"), and
//     (release gate H1, 1.5.50) unless the remainder is within a fee-sized bound of the fill (FEE_BOUND: the larger of
//     $1.00 and 0.5% of the fill): the app's fee estimate against what KIS charged. Such a fill closes with its evidence
//     and the difference is recorded on the close (feeUSD), a cash-free correction like an age close; a remainder that
//     is already open from before this rule closes the same way at the next reading. Larger shortfalls stay open;
//     nothing is written off; evidence beyond the set stays unallocated;
// - a reading older than the last one is ignored;
// - the first reading (bootstrap B1, stage 2b; replaces the five-day rule of a7d075a): every fill listed then, or
//   filled before tracking started and listed later, stays in flight, unresolved and awaiting verification, whatever its
//   age. Neither its order or fill time nor a KIS settled-trade record (U6 not verified) makes it history. Those KIS's
//   reported total could cover are marked as possibly reported; evidence resolves them like any other fill;
// - settlement by age (settlement simplification S1a, user decision 2026-11-10; it replaces the overdue rule): a piece
//   still open SETTLE_DAYS business days of the U.S. market after its trade date (filledAt, else when it opened) is
//   closed, event piece-closed {why:'age'}. Its amount leaves the open totals; InFlight.explained counts the close as a
//   cash-free basis change, so returns and the flow detector treat it as a correction, never a gain or a deposit.
//   onSettled(account, {orderId, why}) is called, inside the reading's transaction, for each order left with no open
//   piece by a close, by evidence or by age, so the funding ledger can release its filled part.
// The state (open fills, cumulative amounts, the last reading, the evidence) survives restarts (inflight_settlement).
// Stage 2b.2: each reading is one transaction, and its evidence, allocations and every piece change are also written to
// the settlement evidence ledger (electron/settlement-evidence.cjs): evidence is identified by its reading pair, side
// and field, every allocation is checked there against what is left of the evidence and of the piece, and the events
// are append-only. KIS settled-trade rows linked with certainty to an order are supporting evidence only (A1 off): they
// resolve nothing, but one more than a cent from what was allocated reopens the difference (a conflict). (S5: coverage
// by citation and "under review" are gone.)
// orders: the U.S. engine's.
const MAX_DAYS=7,PAIR_DAYS=4,TOLERANCE=0.95,BOUND=12,EVIDENCE_KEPT=60,DAY=86400000,CREDIT_BAND=0.05;
// When an order filled: when the app saw it filled, or failing that when it was placed.
// When the order was placed (the app creates it before submitting it): a fill cannot have executed earlier. Unlike the
// fill time, which can be when the app first saw the fill (stage 3.2 review, P1), it bounds the execution from below.
const placedTime=o=>{const t=Number.isFinite(o.createdAt)?o.createdAt:Date.parse(o.createdAt??'');return Number.isFinite(t)?t:null;};
const fillTime=o=>Number.isFinite(o.filledObservedAt)?o.filledObservedAt:Number.isFinite(o.createdAt)?o.createdAt:Date.parse(o.createdAt??'');
// Why a fill may already be covered by what KIS reports awaiting settlement.
const REPORTED=['reported before seen','reported total moved by an unmatched amount'];
// Early reports (V1): whether an order's funding commitment is released when its early report is matched to it (as when the
// report follows the fill), or only once KIS's report of it is gone or the age rule is reached. The release lets the app
// buy again sooner, so it is kept apart from the match itself.
const RELEASE_AT_ATTACH=false;
const cents=v=>Math.round(v*100);
class InFlight {
  // settleDays: business days after which an open piece is settled by age (S1a; 3). null turns the age rule off: for tests
  // that need pieces kept open across days (the app never passes it). feeBound:false: see take() below. returnDouble:false:
  // an age close returns nothing (spendDouble), as before V2; for tests.
  constructor(db,clock=Date.now,{settleDays=require('./business-days.cjs').SETTLE_DAYS,feeBound=true,releaseAtAttach=RELEASE_AT_ATTACH,returnDouble=true}={}){this.returnDouble=returnDouble!==false;this.settleDays=settleDays;this.releaseAtAttach=releaseAtAttach===true;this.feeBoundOn=feeBound!==false;this.db=db;this.clock=clock;db.exec('CREATE TABLE IF NOT EXISTS inflight_settlement(account TEXT PRIMARY KEY,payload TEXT NOT NULL)');this.evidence=new (require('./settlement-evidence.cjs').SettlementEvidence)(db,clock);}
  save(account,st){this.db.prepare('INSERT INTO inflight_settlement VALUES(?,?) ON CONFLICT(account) DO UPDATE SET payload=excluded.payload').run(account,JSON.stringify(st));}
  state(account){const r=this.db.prepare('SELECT payload FROM inflight_settlement WHERE account=?').get(account);return r?JSON.parse(r.payload):{basis:null,seen:{},open:[],evidence:[]};}
  // An order's cumulative execution amount in cents and its basis: KIS net cash when known (fees included), otherwise gross.
  static amountOf(o){const net=o.resultCosts?.netCash;return Number.isFinite(net)?{cents:Math.abs(cents(net)),basis:'net'}:{cents:cents(o.filled*o.fillPrice),basis:'gross'};}
  // A fill from before tracking started: an open piece awaiting verification, whatever its age (bootstrap B1).
  static early(o,id,a,now){const t=fillTime(o);
    return {id,side:o.side,usd:a.cents/100,basis:a.basis,at:now,filledAt:Number.isFinite(t)?t:null,placedAt:placedTime(o),pretracking:true,unresolved:{why:'awaiting verification',at:now}};}
  // Every distinct set of the given fills whose total an amount matches within the tolerance either way (fills with equal
  // amounts are different sets), each oldest first; over: more than BOUND fills, so none is considered.
  static sets(open,amount){if(!(amount>0)||!open.length)return {sets:[],over:false};if(open.length>BOUND)return {sets:[],over:true};
    const fits=t=>amount>=TOLERANCE*t&&amount<=t/TOLERANCE,out=[];
    for(let m=1;m<1<<open.length;m++){let t=0;const s=[];for(let i=0;i<open.length;i++)if(m&1<<i){t+=cents(open[i].usd);s.push(open[i]);}if(fits(t/100))out.push(s);}
    return {sets:out,over:false};}
  // The one set that fits, or none when no set or several fit, or there are too many fills to tell (strict A5).
  static match(open,amount){const {sets,over}=InFlight.sets(open,amount);return !over&&sets.length===1?sets[0]:[];}
  // Every fill in any fitting set (all of them over the bound), for marks that resolve nothing.
  static candidates(open,amount){const {sets,over}=InFlight.sets(open,amount);return over?[...open]:[...new Set(sets.flat())];}
  // us: the U.S. balance just read (cash, pendingSaleProceeds, unsettled, timestamp); fx: USD/KRW. Returns {buysUSD,
  // sellsUSD, unresolved: the part of each marked unresolved, open, notes}.
  // One transaction per reading: the state, the evidence, the allocations and the events commit together, or nothing.
  observe(account,input){return this.evidence.tx(()=>this.read(account,input));}
  // krwGroups (M-1.6c2): the funding recorder's groups whose KRW route KIS has shown (funding-transfers current
  // krwRouteGroups, as of its previous reading): a zero-report close of their buys needs no U.S. cash.
  // netting (same-reading netting, funding-transfers.cjs peekNet): KIS's reported buys moved by a net amount that is a
  // settlement of settledKRW and a new report of newKRW: the reported fall below reads the settlement, the reported rise
  // the new report (each its own ledger field), not the net.
  // funding (V2): the recorder's current() as of its previous reading, for what an age close returns (ageOut); null: it could
  // not be read. Left out: no recorder.
  read(account,{us,orders=[],fx=null,krwGroups=null,netting=null,attachable=null,funding=undefined}){
    if(typeof account!=='string'||!account||!us)return {...InFlight.totals({open:[]}),notes:[]};
    const now=this.clock(),st=this.state(account),notes=[];
    // M-1.6c2: unallocated paired credit per side (R4; and C3 for sales), in cents, consumed as flagged pieces close.
    st.credit??={Buy:[],Sell:[]};const creditOf=side=>InFlight.creditCents(st,side);
    const useCredit=(side,c)=>{let left=c;const list=st.credit[side];while(left>0&&list.length){const x=Math.min(list[0].cents,left);list[0].cents-=x;left-=x;if(!list[0].cents)list.shift();}};const basis=(Number(us.cash)||0)+(Number(us.pendingSaleProceeds)||0),readAt=at(us);
    const save=()=>this.save(account,st);
    const reported={buys:fx>0?Math.max(0,Number(us.unsettled?.buyKRW)||0)/fx:0,sells:fx>0?Math.max(0,Number(us.unsettled?.sellKRW)||0)/fx:0};
    const filled=o=>o.filled>0&&o.fillPrice>0&&['Buy','Sell'].includes(o.side);
    // Every piece has its own id and the amount it opened with, which allocations are checked against; pieces saved
    // before ids were kept get them now. An opened piece is an event.
    const ledger=this.evidence,mint=p=>{p.pid??=`${p.id}#${st.pseq=(st.pseq??0)+1}`;p.cents0??=cents(p.usd);return p;};for(const f of st.open)mint(f);
    const opened=p=>{mint(p);ledger.event(account,'piece-opened',{pieceId:p.pid,orderId:p.id,side:p.side,usd:p.usd,basis:p.basis,why:p.unresolved?.why??null,...(p.pretracking?{pretracking:true}:{})});return p;};
    // The first reading starts tracking. Every fill listed then stays in flight, awaiting verification (bootstrap B1),
    // and those KIS's reported total could cover are marked so; recorded as evidence.
    if(st.basis==null){Object.assign(st,{basis,observed:reported,observedKRW:Number(us.unsettled?.buyKRW)||0,readAt,startedAt:now,lastAt:now,evidence:[],seq:0});const early=[];
      for(const o of orders)if(filled(o)){const id=String(o.id),a=InFlight.amountOf(o);st.seen[id]={filled:o.filled,...a};early.push(InFlight.early(o,id,a,now));}
      const log=e=>st.evidence.push({id:`e${st.seq=(st.seq??0)+1}`,at:now,channel:'first reading',open:[],allocated:[],...e});
      for(const [side,key] of [['Buy','buys'],['Sell','sells']]){const mine=early.filter(f=>f.side===side);if(!mine.length)continue;
        const covered=InFlight.candidates(mine,reported[key]);for(const f of covered)f.unresolved={why:'reported before seen',at:now};
        log({side,amount:mine.reduce((n,f)=>n+cents(f.usd),0)/100,kind:'first reading',flagged:mine.map(f=>f.id),possiblyReported:covered.map(f=>f.id)});}
      st.open.push(...early.map(opened));
      // C1b (W3): fills already past the age rule close at this first reading too (opened, then closed by age, in the same
      // transaction), so the first reading's value never subtracts buys settled long ago.
      const notes0=[],closed0=new Map();this.ageOut(account,st,now,notes0,closed0);
      for(const [orderId,why] of closed0)if(!st.open.some(f=>String(f.id)===orderId))this.onSettled?.(account,{orderId,why});save();
      const staying=st.open.length;
      return {...InFlight.totals(st),notes:['tracking of U.S. fills awaiting settlement starts with this reading',...(staying?[`${staying} fill(s) from before tracking stay in flight, awaiting verification, until KIS evidence or the age rule resolves them`]:[]),...notes0]};}
    if(readAt!=null&&st.readAt!=null&&readAt<st.readAt)return {...InFlight.totals(st),notes:['a U.S. balance reading older than the last one was ignored']};
    // State saved before readings were kept: its reported baseline may hold an old unmatched total, so no reported change
    // is evidence at this first reading.
    if(!st.observed){st.observed=reported;delete st.reported;}st.evidence??=[];
    const moved=basis-st.basis;
    // A changed amount without new shares corrects the order's open pieces, latest first; when none is open, KIS's own
    // figures already carry it.
    const adjust=(id,side,delta,basisNow)=>{const mine=st.open.filter(f=>f.id===id);for(const f of mine)f.basis=basisNow;if(!delta)return;
      if(!mine.length){notes.push(`${side} ${id}: execution amount changed by $${(delta/100).toFixed(2)}; none of it is in flight`);return;}
      let left=delta;for(const f of mine.reverse()){const c=Math.max(0,cents(f.usd)+left);left-=c-cents(f.usd);f.cents0+=c-cents(f.usd);ledger.event(account,'piece-corrected',{pieceId:f.pid,orderId:id,fromUSD:f.usd,toUSD:c/100});f.usd=c/100;f.corrected=now;if(!left)break;}
      st.open=st.open.filter(f=>f.usd>0);notes.push(`${side} ${id}: execution amount ${delta>0?'rose':'fell'} by $${Math.abs(delta/100).toFixed(2)}${basisNow==='net'?', fees included':''}; the amount in flight is corrected`);};
    // New fill amounts since the last reading: the cumulative amount less the last one.
    const fresh=[];for(const o of orders){if(!filled(o))continue;const id=String(o.id),a=InFlight.amountOf(o);let was=st.seen[id];
      // An order first listed after tracking started that filled before it (order history arriving after the balance):
      // the same rule as at the first reading, not a new fill this reading can explain.
      if(!was&&Number.isFinite(st.startedAt)&&fillTime(o)<st.startedAt){st.seen[id]={filled:o.filled,...a};st.open.push(opened(InFlight.early(o,id,a,now)));notes.push(`${o.side} ${id}: filled before tracking started; it stays in flight, awaiting verification`);continue;}
      // Saved before cumulative amounts were kept: only the quantity, so the earlier amount is taken at the current average.
      if(typeof was==='number')was={filled:was,cents:Math.round(a.cents*Math.min(was,o.filled)/o.filled),basis:a.basis};
      if(was&&o.filled<was.filled)continue;st.seen[id]={filled:o.filled,...a};const delta=a.cents-(was?.cents??0);
      if(o.filled>(was?.filled??0)&&delta>0)fresh.push({id,side:o.side,usd:delta/100,basis:a.basis,at:now,placedAt:placedTime(o)});else if(delta||was&&was.basis!==a.basis)adjust(id,o.side,delta,a.basis);}
    const net=netting&&fx>0&&netting.settledKRW>0?{fall:netting.settledKRW/fx,rise:Math.max(0,Number(netting.newKRW)||0)/fx}:null;let phase=null;
    let movement=moved;const KEY={Buy:'buys',Sell:'sells'},delta=side=>side==='Buy'&&net&&phase?(phase==='fall'?-net.fall:net.rise):reported[KEY[side]]-st.observed[KEY[side]];
    const settled=new Set(),live=side=>st.open.filter(f=>f.side===side&&!settled.has(f));
    // Fills cash or a reported total may settle: not one marked paid before it was seen, which only the age rule closes (S4b-2: the
    // reconciliation is gone; A1 once U6 is verified would too), since the earlier movement may have been its payment (design v1 A2).
    const payable=side=>live(side).filter(f=>f.unresolved?.why!=='paid before seen');
    // Exact amounts: the run's fills, oldest first, each take what is left of the evidence up to their own amount; a fill
    // not fully covered keeps its remainder in flight, unresolved, with the shortfall (nothing is written off).
    // Each allocation is also written to the ledger (src: its evidence), which refuses more than is left of either.
    // feeBound:false (constructor) keeps every remainder open, as the code before the fee bound did: for tests that
    // simulate data written then (settlement-age H1). The app never passes it.
    const feeBound=f=>this.feeBoundOn?Math.max(100,Math.round((f.cents0??cents(f.usd))*0.005)):-1;
    const take=(run,amountCents,evidence,src=null)=>{let left=amountCents;const out=[];
      for(const f of run){const c=cents(f.usd),a=Math.max(0,Math.min(c,left));left-=a;
        if(a){if(src)ledger.allocate({account,evidenceId:src.evidenceId,pieceId:f.pid,orderId:f.id,cents:a,pieceCents:f.cents0,rule:src.rule});out.push({id:f.id,pid:f.pid,usd:a/100});}if(a===c){settled.add(f);continue;}
        if(a>0&&c-a<=feeBound(f)){f.feeUSD=(c-a)/100;settled.add(f);notes.push(`${f.side} ${f.id}: evidence covered $${(a/100).toFixed(2)}; the $${f.feeUSD.toFixed(2)} difference is within the fee bound, so it is settled (a fee or conversion difference)`);continue;}
        f.usd=(c-a)/100;f.unresolved={why:'evidence short',shortUSD:(c-a)/100,evidence,at:now};notes.push(`${f.side} ${f.id}: evidence covered $${(a/100).toFixed(2)}; $${f.usd.toFixed(2)} stays in flight, unresolved (evidence short)`);}
      return {allocated:out,left};};
    // Ledger evidence for this reading pair: U.S. cash, or the reported total of a side, each its whole movement in the
    // pair, so every allocation drawn from that movement (a fast-path remainder included) shares one amount.
    const pairOf={readingA:`${st.readAt??''}@${st.lastAt??''}`,readingB:`${readAt??''}@${now}`},field=(cash,side)=>cash?'cash':side==='Buy'?'ustl_buy_amt_smtl'+(net&&phase?':'+phase:''):'ustl_sll_amt_smtl';
    const source=(cash,side,extra={})=>ledger.aggregate({account,environment:us.environment??null,market:'US',...pairOf,side,field:field(cash,side),amountCents:Math.abs(cents(cash?moved:delta(side))),...extra});
    const record=(e,run=[],flagged=[],extra={})=>{const id=`e${st.seq=(st.seq??0)+1}`,open=live(e.side).map(f=>f.id);
      // A record about an earlier reading's movement (paid before seen) is a flag only, not evidence of this pair.
      const src=e.earlierReading?null:{evidenceId:source(e.channel==='cash',e.side,extra.krw?{krw:extra.krw,rate:extra.rate}:{}),rule:e.kind},t=take(run,run.length?cents(e.amount):0,id,src);
      const v={id,at:now,...e,...(src?{evidenceId:src.evidenceId}:{}),amount:cents(e.amount)/100,open,allocated:t.allocated,...(run.length&&t.left?{unallocated:t.left/100}:{}),...(flagged.length?{flagged:flagged.map(f=>f.id)}:{}),...extra};
      st.evidence.push(v);return v;};
    const flag=(run,why,extra={},logged={})=>{for(const f of run)f.unresolved={why,at:now,...extra};if(run.length)ledger.event(account,'flag',{pieces:run.map(f=>f.pid),why,...extra,...logged});};
    // An allocation through one channel (cash, or the reported total) not yet paired with one through the other: the two
    // may be one purchase shown both ways, however far apart they were seen (fix review 2026-11-05, P1), so a later
    // allocation of the other channel for the same amount on the same side is paired with it rather than taken as a
    // second event. Pairing lasts PAIR_DAYS; a reported trade settling ends it for the reported side.
    const partner=(channel,side,amount)=>st.evidence.find(e=>e.pairable&&!e.pairedWith&&e.channel!==channel&&e.side===side&&now-e.at<=PAIR_DAYS*86400000&&amount>=TOLERANCE*e.amount&&amount<=e.amount/TOLERANCE);
    const pair=(v,p)=>{v.pairedWith=p.id;p.pairedWith=v.id;};
    // 1. A fall in reported buys or sales is a reported trade settling, with the fall in U.S. cash that comes with it for
    // buys. It resolves fills marked as possibly covered by the reported total, and, when cash fell with it, fills marked
    // as possibly one purchase with an earlier allocation: whether the earlier cash was theirs or the reported trade's,
    // cash has now gone out for both.
    // M-1.6c2: what a buy settlement in this reading paid in U.S. cash that no piece took (spare), with the reported fall it
    // came with, for the zero-report rule, the C2 marks and the paired credit below.
    let spareCents=0,buyFall=0,buyMatched=false;const cashFall=movement<-0.005?-movement:0;
    // M-1.6d (R5 seed 84): what KIS reported before this reading beyond the flagged buys in flight is buys it carries that
    // are not in flight (resolved by its report, A3). A fall within that may be theirs, so it gives no paired credit.
    const otherReported=Math.max(0,(st.observed?.buys??0)-live('Buy').filter(f=>REPORTED.includes(f.unresolved?.why)).reduce((n,f)=>n+(Number(f.usd)||0),0));
    if(funding!==null)this.noteGroups(st,funding?.reportedGroups,fx);
    phase='fall';for(const side of ['Buy','Sell']){const d=delta(side);if(!(d<-0.005))continue;let paid=0;if(side==='Buy'&&movement<-0.005){paid=Math.max(movement,d);movement-=paid;}
      let covered=InFlight.match(live(side).filter(f=>REPORTED.includes(f.unresolved?.why)),-d);
      // F-d3 (multi-order R5, the narrow rule): with r the reported fall the U.S. cash fall did not pay, a no-cash close
      // (A4) needs r paid in KRW: U.S. cash used up after the reading (USD first: KIS takes U.S. cash before KRW). When
      // U.S. cash could have paid r and did not fall, KIS may not have debited yet: the cash fall closes the set it
      // uniquely fits, and the rest is marked and waits (a later cash fall, a KRW-route group, or age), as after a zero.
      if(side==='Buy'&&covered.length){const D=-d,r=D-cashFall,cashAfter=Number(us.cash)||0;
        // The KRW part known to fund the reported buys (krwFundedKRW, the funding tracker) falling with the report is that KRW
        // paying: as much of r as it covers is paid. (Its last value is kept per account, lastKrwFunded.)
        const knownFall=fx>0&&Number.isFinite(st.lastKrwFunded)?Math.max(0,st.lastKrwFunded-(Number(us.unsettled?.krwFundedKRW)||0))/fx:0;
        // USD first: KIS takes U.S. cash before KRW, so KRW paid r only once U.S. cash is used up (at most $0.01 after): any
        // U.S. cash left means KIS has not finished taking USD (a mixed debit to come), whether or not it could pay all of r.
        if(r>Math.max(1,0.005*D)&&cashAfter>0.01&&r-knownFall>Math.max(1,0.005*D)){const fit=cashFall>0.005?InFlight.match(covered,cashFall):[],rest=covered.filter(f=>!fit.includes(f));
          for(const f of rest)if(!f.zeroReported){f.zeroReported={at:now,why:'reported fall, unpaid'};}
          if(rest.length)ledger.event(account,'flag',{pieces:rest.map(f=>f.pid),why:'reported fall, unpaid',unpaidUSD:Math.round(r*100)/100});
          notes.push(`Buy: KIS's reported buys fell by $${D.toFixed(2)} with U.S. cash down $${cashFall.toFixed(2)} and still able to pay the rest: ${rest.length} fill(s) wait for their payment`);
          if(!fit.length){movement+=paid;paid=0;}covered=fit;}}
      const one=paid?InFlight.match(live(side).filter(f=>f.unresolved?.why==='possibly one purchase'&&!covered.includes(f)),-paid):[];
      let left=-d/TOLERANCE;for(const e of st.evidence)if(e.pairable&&!e.pairedWith&&e.channel==='reported'&&e.side===side&&e.amount<=left){e.pairedWith='settled';left-=e.amount;}
      if(covered.length||one.length||paid){const v=record({channel:paid?'cash and reported':'reported',side,amount:-d,kind:'reported settlement'},covered);let oneLeft=cents(-paid);
        if(side==='Buy')for(const a of v.allocated)InFlight.settleDouble(st,[a.id],cents(a.usd));
        if(one.length){const t=take(one,cents(-paid),v.id,{evidenceId:source(true,side),rule:'reported settlement: its payment'});v.allocated.push(...t.allocated);oneLeft=t.left;if(t.left)v.unallocatedPaid=t.left/100;}
        if(side==='Buy'){spareCents=covered.length?0:Math.max(0,oneLeft);buyFall=-d;buyMatched=covered.length>0;}}}
    // M-1.6c2 (multi-order design m1-6c-design.md; rulings R3, R4, C1-C3).
    {const accepted=Boolean(us.unsettled&&typeof us.unsettled==='object'&&!Array.isArray(us.unsettled))&&!us.settlementHeld&&!us.settlementProvisional;
      const krwGroupOf=id=>(krwGroups??[]).find(g=>(g.orders??[]).map(String).includes(String(id)))??null;
      // A flagged buy of a group KIS settled through the KRW route (the recorder saw its reported total fall by the group
      // and U.S. cash not pay all of it) has settled, zero or not: it closes against the group (a part of a batch settling
      // over the bound; the group's KRW part covered it meanwhile, coveredInFlight).
      // The USD KIS took for such a group is what an earlier paired credit (R4) stood for: the close uses that much of it,
      // once per group, so the credit cannot lower another group's deduction.
      {const usedFor=new Set();for(const f of live('Buy'))if(REPORTED.includes(f.unresolved?.why)&&krwGroupOf(f.id)?.settled){const g=krwGroupOf(f.id);
        if(!usedFor.has(g.key)){usedFor.add(g.key);const c=Math.min(creditOf('Buy'),cents(g.paidUSD||0));if(c>0)useCredit('Buy',c);}
        f.closeWhy='krw-route';f.zeroClose={group:g.key??null};settled.add(f);}}
      // R3: KIS's reported buys fell to a 0 it returned (its unsettled block present; numeric() refuses blanks), in an
      // accepted reading, from a positive total: every buy flagged as possibly reported has settled. Marked, then closed below.
      // Only when the flagged buys fit inside the total that fell to zero (within the band): flagged is "possibly"
      // reported, so flagged buys worth more than KIS reported cannot all be in it, and which settled is unknown (T16).
      const flaggedNew=live('Buy').filter(f=>REPORTED.includes(f.unresolved?.why)&&!f.zeroReported);
      // The credit stands for flagged buys already paid in an earlier partial settlement, so it comes off the flagged total.
      const fits=flaggedNew.reduce((n,f)=>n+cents(f.usd),0)-creditOf('Buy')<=Math.round((st.observed?.buys??0)*100*(1+CREDIT_BAND))+1;
      const buyZero=accepted&&Number(us.unsettled.buyKRW)===0&&(st.observed?.buys??0)>0.005;
      if(buyZero&&fits)for(const f of flaggedNew){f.zeroReported={at:now};ledger.event(account,'flag',{pieces:[f.pid],why:'zero-report'});}
      // C1, C2: a marked buy closes against its group when KIS has shown that group's KRW route (no U.S. cash moves for it);
      // otherwise against U.S. cash: this reading's settlement payment no piece took, then any further fall, then the paired
      // credit, oldest first. One that cannot be paid yet stays marked for a later reading's cash, at most until age.
      const marked=live('Buy').filter(f=>f.zeroReported).sort((a,b)=>(a.filledAt??a.at??0)-(b.filledAt??b.at??0));
      // A group whose KRW Korea carries: settled through the KRW route, or a K1 group (krw, kr-paid). Not awaiting-krw:
      // its shortfall is deducted nowhere until the exchange is seen, so its pieces wait for cash or that exchange.
      const carried=g=>g&&(g.settled||['krw','kr-paid'].includes(g.state));
      // The further fall: at the zero reading, any (the debit with the report gone); in a later reading only a fall that
      // fits what is still marked and not paid (the fee bound), so a withdrawal before KIS's debit stays a flow (C2).
      const fall=movement<-0.005?cents(-movement):0,owed=marked.filter(f=>!carried(krwGroupOf(f.id))).reduce((n,f)=>n+cents(f.usd),0)-creditOf('Buy');
      // Or smaller than it, with U.S. cash exhausted after it (USD ran out, KRW takes the rest: R4's second condition): it
      // pays oldest first, and what it does not cover stays marked for the KRW route.
      // M-1.6d (R5 600 seeds): KIS debits a batch's parts in one U.S. cash fall, so the fall may also pay buys the recorder
      // holds as awaiting their USD (awaiting-krw, not deferred: not in flight here): they count in the fit, and their part
      // of the fall is not this tracker's to allocate.
      const awaiting=Math.round(100*(krwGroups??[]).filter(g=>g.state==='awaiting-krw'&&!g.deferred).reduce((n,g)=>n+(Number(g.shortfallUSD)||0),0));
      const fitsAll=!buyZero&&awaiting>0&&owed>0&&Math.abs(fall-owed-awaiting)<=Math.max(100,Math.round((owed+awaiting)*0.005));
      const fitsOwed=owed>0&&(Math.abs(fall-owed)<=Math.max(100,Math.round(owed*0.005))||fall>0&&fall<owed&&(Number(us.cash)||0)<=0.01);
      // F-d4: at the zero's own reading too, the cash pays the marked buys only if it is at least what they owe (the fee
      // bound) or U.S. cash is exhausted after it. A smaller fall with cash left is not KIS's debit (a withdrawal, say):
      // it pays nothing, and the buys wait for the debit. Left: a withdrawal at least as large as the batch in that reading.
      const zeroPays=buyZero&&(spareCents+fall>=owed-Math.max(100,Math.round(Math.max(0,owed)*0.005))||(Number(us.cash)||0)<=0.01);
      let budget=buyZero?(zeroPays?spareCents+fall:0):spareCents+(fitsAll?fall-awaiting:fitsOwed?fall:0);const startBudget=budget;
      for(const f of marked){const g=krwGroupOf(f.id);if(carried(g)){f.closeWhy='zero-report';f.zeroClose={group:g.key??null};settled.add(f);continue;}
        const c=cents(f.usd),cash=Math.min(c,budget),credit=Math.min(c-cash,creditOf('Buy'));
        // Not paid in full: the cash left takes part of it (exactly what U.S. cash paid), and the rest stays marked.
        if(cash+credit<c){if(cash>0&&!credit)try{ledger.allocate({account,evidenceId:source(true,'Buy'),pieceId:f.pid,orderId:f.id,cents:cash,pieceCents:f.cents0,rule:'zero-report: part'});budget-=cash;f.usd=(c-cash)/100;
          notes.push(`Buy ${f.id}: U.S. cash paid $${(cash/100).toFixed(2)} of it at KIS's zero; $${f.usd.toFixed(2)} stays marked for its payment`);}catch{}continue;}
        if(cash>0)try{ledger.allocate({account,evidenceId:source(true,'Buy'),pieceId:f.pid,orderId:f.id,cents:cash,pieceCents:f.cents0,rule:'zero-report'});}catch{continue;}
        budget-=cash;useCredit('Buy',credit);f.closeWhy='zero-report';f.zeroClose={cashUSD:cash/100,creditUSD:credit/100};settled.add(f);InFlight.settleDouble(st,[f.id],cash);}
      // The cash those closes used is not free for step 4.
      {const used=startBudget-budget,fromSpare=Math.min(used,spareCents);spareCents-=fromSpare;if(used-fromSpare>0)movement=Math.min(0,movement+(used-fromSpare)/100);}
      // R4: a reported buy fall with a U.S. cash fall in one reading, outside a zero, with no unique set: a credit only when
      // the two agree within the band, or the cash is the smaller and U.S. cash is exhausted after it (KIS took KRW for the
      // rest: the credit is the cash). Never above the open unresolved buys not already credited.
      if(accepted&&!buyZero&&buyFall>0.005&&!buyMatched&&spareCents>0&&buyFall>otherReported*(1+CREDIT_BAND)+0.01){const x=cashFall,cashAfter=Number(us.cash)||0;
        const agree=Math.abs(x-buyFall)<=CREDIT_BAND*buyFall,exhausted=x<buyFall&&cashAfter<=0.01;
        const room=Math.max(0,live('Buy').filter(f=>f.unresolved&&!settled.has(f)).reduce((n,f)=>n+cents(f.usd),0)-creditOf('Buy'));
        if(agree||exhausted){const c=Math.min(room,agree?Math.min(spareCents,cents(buyFall)):spareCents);
          if(c>0){InFlight.settleDouble(st,live('Buy').filter(f=>f.unresolved).map(f=>f.id),c);st.credit.Buy.push({cents:c,at:now});ledger.event(account,'credit',{side:'Buy',cents:c,why:agree?'cash and report agree':'U.S. cash exhausted'});spareCents-=c;
            notes.push(`Buy: KIS's reported buys fell by $${buyFall.toFixed(2)} and U.S. cash by $${x.toFixed(2)}, matching no single set of fills: $${(c/100).toFixed(2)} is credited against the buys in flight until they close`);}}}
      // C3: KIS shows no sale proceeds pending and no sale reported (both returned, accepted), after either was positive:
      // every flagged sale has settled. Closing a sale only lowers the high bound, so no amount fit is needed.
      const pendingNow=Number(us.pendingSaleProceeds)||0;
      if(accepted&&Number(us.unsettled.sellKRW)===0&&pendingNow<=0.005&&((st.observed?.sells??0)>0.005||(st.lastPending??0)>0.005))
        {// The reading's cash rise is theirs first, oldest first, in the ledger; what no cash paid in this reading (proceeds
         // already counted, or the credit) leaves the basis with no cash movement, like an age close (freeUSD, explained()).
         let rise=movement>0.005?cents(movement):0;const r0=rise;
         for(const f of live('Sell').filter(f=>f.unresolved).sort((a,b)=>(a.filledAt??a.at??0)-(b.filledAt??b.at??0))){const c=cents(f.usd),cash=Math.min(c,rise);let fromCash=0;
           if(cash>0)try{ledger.allocate({account,evidenceId:source(true,'Sell'),pieceId:f.pid,orderId:f.id,cents:cash,pieceCents:f.cents0,rule:'zero-report'});rise-=cash;fromCash=cash;}catch{}
           const credit=Math.min(c-fromCash,creditOf('Sell'));useCredit('Sell',credit);
           f.closeWhy='zero-report';f.zeroClose={cashUSD:fromCash/100,creditUSD:credit/100};if(c-fromCash-credit>0)f.freeUSD=(c-fromCash-credit)/100;settled.add(f);}
         if(r0>rise)movement=Math.max(0,movement-(r0-rise)/100);}}
    // 2. New pieces the reading already moved by (buys down, sales up), all together, within the tolerance either way: a
    // cash allocation like any other, recorded and paired. Paired with an earlier reported allocation, the cash may be
    // that purchase's, so the new pieces stay in flight, marked unresolved.
    const want=fresh.reduce((n,f)=>n+(f.side==='Buy'?-f.usd:f.usd),0),sides=new Set(fresh.map(f=>f.side));
    // Strict and exact (stage 2b): the new fills must be of one side, and the movement must fit them as the only fitting
    // set among them and the side's open fills. New buys and sales together are never reflected at once: their net cash
    // cannot be divided, and an exact net match is no unique allocation (an older open fill may fit as well; review of
    // 2d297f9, P1), so they stay in flight. Nor while fills of the other side are still in flight: the movement is then
    // a net of both sides too.
    let reflected=false;const other=s=>s==='Buy'?'Sell':'Buy';
    if(sides.size===1&&!live(other([...sides][0])).length&&Math.abs(want)>0&&Math.sign(movement)===Math.sign(want)){
      const run=InFlight.match([...payable([...sides][0]),...fresh],Math.abs(movement));reflected=run.length===fresh.length&&run.every(f=>fresh.includes(f));}
    if(reflected){const side=want<0?'Buy':'Sell',p=partner('cash',side,Math.abs(movement));st.open.push(...fresh.map(opened));
      if(p){flag(fresh,'possibly one purchase',{with:p.id});pair(record({channel:'cash',side,amount:Math.abs(movement),kind:'ambiguous'},[],fresh),p);
        notes.push(`${side} ${fresh.map(f=>f.id).join(', ')}: U.S. cash moved by this fill, as the reported settlement total did for an earlier one; whether they are one purchase is unresolved, so it stays in flight`);movement=0;}
      else{const v=record({channel:'cash',side,amount:Math.abs(movement),kind:'reflected at once'},fresh);v.pairable=true;movement=Math.sign(movement)*(v.unallocated??0);}}
    else{st.open.push(...fresh.map(opened));
      // The order list one reading behind the balance: a cash movement in the reading just before, that matched no fill
      // then, may have been their payment, or a withdrawal of the same amount. They stay in flight, marked unresolved;
      // a later settlement of theirs clears them as usual.
      for(const side of ['Buy','Sell']){const mine=fresh.filter(f=>f.side===side);if(!mine.length)continue;
        const e=st.evidence.find(x=>x.channel==='cash'&&x.kind==='unmatched'&&x.side===side&&x.at===st.lastAt&&!x.usedBy);if(!e)continue;const run=InFlight.candidates(mine,e.amount);if(!run.length)continue;
        const p=partner('cash',side,e.amount);
        flag(run,'paid before seen',{evidence:e.id},{side,movementUSD:e.amount,movementReadAt:st.readAt??null});record({channel:'cash',side,amount:e.amount,kind:'possibly paid before seen',earlierReading:e.id},[],run);e.usedBy=st.evidence.at(-1).id;
        notes.push(`${side} ${run.map(f=>f.id).join(', ')}: U.S. cash moved by this amount a reading before the fill was seen (a payment, or a withdrawal); it stays in flight, unresolved`);}}
    // 3. New fills an earlier unmatched rise could be: KIS may have reported them before the app saw them fill, which
    // nothing here can verify, so they stay in flight, marked unresolved.
    for(const e of st.evidence.filter(e=>e.kind==='unmatched'&&e.channel==='reported'&&!e.flagged&&!e.pairedWith&&now-e.at<=MAX_DAYS*86400000)){
      const run=InFlight.candidates(fresh.filter(f=>f.side===e.side&&st.open.includes(f)&&!f.unresolved),e.amount);if(!run.length)continue;
      flag(run,'reported before seen',{evidence:e.id});e.flagged=run.map(f=>f.id);
      notes.push(`${e.side} ${e.flagged.join(', ')}: KIS reported $${e.amount.toFixed(2)} awaiting settlement before the app saw this fill; whether it is this fill is unresolved, so it stays in flight`);}
    // 3b. Early reports (V1): KIS reported a buy before the app listed its fill. Until they are matched the buy is deducted
    // twice: as the report no buy explains and as the fill in flight. The report closes the one set of whole orders it fits,
    // as it does when it follows the fill, if the funding recorder can carry that set (attachable: its dry run).
    if(attachable)this.attachEarly(account,st,{now,orders,notes,live,settled,attachable,dropped:Boolean(net)||delta('Buy')<-Math.max(1,0.05*(st.observed?.buys??0))});
    this.noteDouble(st,live,now);
    // 4. Evidence through one channel: it settles the oldest open fills of its side it matches, unless it pairs with an
    // allocation through the other channel; then the fills it would match stay in flight, marked unresolved.
    const allocate=(channel,side,amount,extra={})=>{const p=partner(channel,side,amount);
      if(p){const run=InFlight.candidates(live(side).filter(f=>!f.unresolved),amount);flag(run,'possibly one purchase',{with:p.id});pair(record({channel,side,amount,kind:run.length?'ambiguous':'paired'},[],run),p);
        if(run.length)notes.push(`${side} ${run.map(f=>f.id).join(', ')}: U.S. cash and the reported settlement total each moved by this amount; whether they are one purchase is unresolved, so it stays in flight`);return;}
      // Strict A5: applied only when exactly one set of the side's open fills fits; otherwise the candidates are kept.
      const pool=payable(side),{sets,over}=InFlight.sets(pool,amount),run=!over&&sets.length===1?sets[0]:[],several=over||sets.length>1;
      const v=record({channel,side,amount,kind:run.length?'settled':several?'ambiguous fit':'unmatched'},run,[],{...extra,...(several?(over?{overBound:pool.length}:{ambiguousCandidates:sets.map(s=>s.map(f=>f.id))}):{})});v.pairable=run.length>0;
      // Several fits of a cash movement: each candidate may be the one paid, so it is marked (a reported total's
      // candidates are marked below, as possibly reported, so that its settling can resolve them).
      if(several&&channel==='cash'){const marked=[];for(const f of over?pool:new Set(sets.flat()))if(!f.unresolved){f.unresolved={why:'ambiguous evidence',evidence:v.id,at:now};marked.push(f.pid);}if(marked.length)ledger.event(account,'flag',{pieces:marked,why:'ambiguous evidence',evidence:v.id});
        // M-1.6c2 (C3): proceeds KIS shows (cash plus pending rose) for sales no unique set fits are already in the value's
        // low; a credit keeps them out of the sales in flight in the high. It only lowers the high, so no agreement is needed.
        if(side==='Sell'){const room=Math.max(0,live('Sell').filter(f=>f.unresolved&&!settled.has(f)).reduce((n,f)=>n+cents(f.usd),0)-InFlight.creditCents(st,'Sell')),c=Math.min(room,cents(amount));
          if(c>0){st.credit.Sell.push({cents:c,at:now});ledger.event(account,'credit',{side:'Sell',cents:c,why:'proceeds shown, no unique set'});}}}
      if(several)notes.push(`${side}: ${channel==='cash'?'U.S. cash':'the reported settlement total'} moved by $${(cents(amount)/100).toFixed(2)}, which ${over?`more than ${BOUND} open fills could explain`:`${sets.length} different sets of open fills fit`}; nothing is settled`);
      // A reported rise matching no open fill while fills of its side are open may cover part of them: they stay in
      // flight, marked unresolved.
      if(!run.length&&channel==='reported'){const rest=live(side).filter(f=>!f.unresolved);if(rest.length){flag(rest,'reported total moved by an unmatched amount',{evidence:v.id});v.flagged=rest.map(f=>f.id);}}};
    // What KIS reports awaiting settlement: a rise is evidence for open fills of its side.
    // KRW evidence: converted at this reading's rate; the KRW amount and the rate are recorded with it.
    // risen (V2): what the report took off the low, from the won KIS's figure rose by. The dollar amount also moves with the
    // rate alone, which deducts nothing more.
    const risenKRW=net?Number(netting.newKRW)||0:Number.isFinite(st.observedKRW)?(Number(us.unsettled?.buyKRW)||0)-st.observedKRW:NaN;
    phase='rise';for(const side of ['Buy','Sell']){const d=delta(side);if(d>0.005)allocate('reported',side,d,{krw:Math.round(d*fx),rate:fx,...(side==='Buy'&&Number.isFinite(risenKRW)?{risen:cents(Math.max(0,risenKRW)/fx)}:{})});}phase=null;
    // The cash movement, while only one side is open (buys and sales together net, so it cannot be divided). Every fill
    // still in flight counts, the new ones too (review of 2d297f9, P1: new buys and sales left out of this check let a
    // movement their net did not match be allocated to one side).
    const openSide=s=>st.open.some(f=>f.side===s&&!settled.has(f));
    if(Math.abs(movement)>0.005&&!(openSide('Buy')&&openSide('Sell')))allocate('cash',movement<0?'Buy':'Sell',Math.abs(movement));
    // H1: a remainder from before the fee bound, already within it, closes now as the same fee difference.
    for(const f of st.open)if(!settled.has(f)&&f.unresolved?.why==='evidence short'&&cents(f.usd)>0&&cents(f.usd)<=feeBound(f)){f.feeUSD=f.usd;settled.add(f);notes.push(`${f.side} ${f.id}: the $${f.usd.toFixed(2)} left after its evidence is within the fee bound, so it is settled (a fee or conversion difference)`);}
    st.open=st.open.filter(f=>!settled.has(f));for(const f of settled)ledger.event(account,'piece-closed',{pieceId:f.pid,orderId:f.id,side:f.side,why:f.closeWhy??'evidence',...(f.zeroClose?{zeroClose:f.zeroClose}:{}),...(Number.isFinite(f.freeUSD)?{freeUSD:f.freeUSD}:{}),...(Number.isFinite(f.feeUSD)?{feeUSD:f.feeUSD}:{})});
    const closedBy=new Map();for(const f of settled)if(!f.attachedTo||this.releaseAtAttach)closedBy.set(String(f.id),closedBy.get(String(f.id))??'evidence');
    this.keptReleases(st,{now,fall:Math.max(0,-delta('Buy')),zero:reported.buys<=0.005,closedBy,settled});
    // A KIS settled-trade row linked with certainty to an order whose pieces evidence resolved contradicts the allocation
    // when it is more than a cent away (design v3 §3, T13). Every version is reconciled against what the conflict already
    // holds, in both directions, kept apart (review of 4b534c1, P1):
    // - the row says more than was allocated (an increased obligation): what evidence an earlier, lower version released
    //   is restored first, if still unused; the rest is an open conflict piece of the order, raised or lowered to it;
    // - the row says less (reduced coverage): no conflict piece stays, and the allocations above it are released back
    //   to their evidence and reported as coverage no longer explained by KIS's record (no obligation is created).
    // Compared only once the order's own amount is net of fees, and while no other piece of the order is open.
    const links=ledger.links(account,orders);st.conflicts??={};
    for(const o of orders){const id=String(o.id),l=links.get(id);if(l?.state!=='linked'||!(l.fields.exchangeRate>0)||!(l.fields.settlementUSD>0)||InFlight.amountOf(o).basis!=='net'||st.open.some(f=>f.id===id&&!f.conflict))continue;
      let base=ledger.allocatedToOrder(account,id);const c0=st.conflicts[id],k=cents(l.fields.settlementUSD);if(!c0&&(!base||Math.abs(k-base)<=1))continue;
      const c=st.conflicts[id]??={released:[]};const was={kCents:c.kCents,version:c.version};Object.assign(c,{groupId:l.groupId,version:l.version,kCents:k});
      const pieces=()=>st.open.filter(f=>f.id===id&&f.conflict),held=()=>pieces().reduce((n,f)=>n+cents(f.usd),0);
      // Restoration is exact (review of 790c852, P2): each released part restores at most what the order still lacks and
      // what is still unused in its evidence version; a part another piece has since used is no longer released (it is
      // that piece's now). Allocation errors are not swallowed.
      if(k>base+1){for(const r of [...c.released].reverse()){if(base>=k)break;const ev=ledger.version(r.evidenceId,r.version),free=ev?Math.max(0,ev.amountCents-ledger.allocated(r.evidenceId,r.version)):0,take=Math.min(r.cents,k-base,free);
          if(take>0){ledger.allocate({account,evidenceId:r.evidenceId,version:r.version,pieceId:r.pieceId,orderId:id,cents:take,rule:'restored: KIS record raised'});r.cents-=take;base+=take;ledger.event(account,'coverage-restored',{orderId:id,evidenceId:r.evidenceId,cents:take});}
          const gone=Math.max(0,r.cents-(free-take));if(gone>0&&base<k){r.cents-=gone;ledger.event(account,'release-used-elsewhere',{orderId:id,evidenceId:r.evidenceId,cents:gone});}}
        c.released=c.released.filter(r=>r.cents>0);}
      const target=k>base+1?k-base:0,have=held();
      if(target>have){st.open.push(opened({id,side:o.side,usd:(target-have)/100,basis:'net',at:now,filledAt:now,conflict:true,unresolved:{why:'conflict',evidence:l.groupId,version:l.version,kUSD:k/100,allocatedUSD:base/100}}));
        notes.push(`${o.side} ${id}: KIS's settled record says $${(k/100).toFixed(2)} where $${(base/100).toFixed(2)} was allocated; $${(target/100).toFixed(2)} is unresolved (conflict)`);}
      else if(target<have){let left=have-target;for(const f of pieces().reverse()){const x=Math.min(cents(f.usd),left);left-=x;f.usd=(cents(f.usd)-x)/100;f.cents0-=x;ledger.event(account,'conflict-reduced',{pieceId:f.pid,orderId:id,cents:x});if(!left)break;}
        st.open=st.open.filter(f=>!(f.conflict&&f.usd<=0));notes.push(`${o.side} ${id}: KIS's settled record now says $${(k/100).toFixed(2)}; the conflict is ${target?`$${(target/100).toFixed(2)}`:'closed'}`);}
      if(k<base-1){const rel=ledger.reduceAllocations(account,id,base-k,'KIS record below the allocation');c.released.push(...rel);
        notes.push(`${o.side} ${id}: KIS's settled record says $${(k/100).toFixed(2)} where $${(base/100).toFixed(2)} was allocated; $${((base-k)/100).toFixed(2)} of that evidence is no longer explained by it (reduced coverage)`);}
      if(was.kCents!==k||was.version!==l.version)ledger.event(account,'conflict',{orderId:id,groupId:l.groupId,version:l.version,kCents:k,allocatedCents:ledger.allocatedToOrder(account,id),conflictCents:held(),releasedCents:c.released.reduce((n,r)=>n+r.cents,0)});
      if(!held()&&!c.released.length&&Math.abs(k-ledger.allocatedToOrder(account,id))<=1)c.settled=now;}
    this.ageOut(account,st,now,notes,closedBy,{funding,fx});
    // A credit never outlives the pieces it can stand for: when the side's open unresolved pieces closed by their own
    // evidence, the credit was their payment (or another's), so it is trimmed to what is still open, newest first.
    // Trimming only raises the deduction; a credit left over would lower a later buy's.
    for(const side of ['Buy','Sell']){const room=st.open.filter(f=>f.side===side&&f.unresolved).reduce((n,f)=>n+cents(f.usd),0),list=st.credit[side];
      const had=InFlight.creditCents(st,side);let over=had-room;while(over>0&&list.length){const last=list.at(-1),x=Math.min(last.cents,over);last.cents-=x;over-=x;if(!last.cents)list.pop();}
      if(had>room)ledger.event(account,'credit-trimmed',{side,fromCents:had,toCents:InFlight.creditCents(st,side)});}
    // Orders whose last open piece closed in this reading: their funding commitment may release its filled part.
    for(const [orderId,why] of closedBy)if(!st.open.some(f=>String(f.id)===orderId))this.onSettled?.(account,{orderId,why});
    const newlyOverdue=[];
    Object.assign(st,{basis,observed:reported,observedKRW:Number(us.unsettled?.buyKRW)||0,readAt:readAt??st.readAt,lastAt:now,lastPending:Number(us.pendingSaleProceeds)||0,lastKrwFunded:Number(us.unsettled?.krwFundedKRW)||0,evidence:st.evidence.slice(-EVIDENCE_KEPT)});
    // Orders no longer listed are forgotten, so the record stays bounded.
    const listed=new Set(orders.map(o=>String(o.id)));for(const id of Object.keys(st.seen))if(!listed.has(id)&&!st.open.some(f=>f.id===id))delete st.seen[id];
    save();return {...InFlight.totals(st),notes,newlyOverdue};
  }
  // Settlement by age (S1a): every piece still open SETTLE_DAYS U.S. business days after its trade date is closed, with
  // its event and note; closedBy collects the orders. C1b: also called at the first reading.
  // V2: a close returns at most what the value deducts of the piece, which is what the low rises by: a piece, or the part of
  // it, a recorder group covers (one KIS still reports, or one settled through the won route) is not deducted, so it returns
  // nothing. Measured with the value's own coverage (coveredInFlight), piece by piece as they leave. Not known (no rate, or
  // the recorder could not be read): nothing is returned.
  ageOut(account,st,now,notes,closedBy,{funding=undefined,fx=null}={}){
    const B=require('./business-days.cjs'),aged=[];let left=st.open;const covered=open=>coveredInFlight({open},funding,fx);
    if(Number.isInteger(this.settleDays)&&this.settleDays>0)for(const f of st.open){const t=Number.isFinite(f.filledAt)?f.filledAt:f.at;const a=B.agedOut('US',{fillAt:t,now,n:this.settleDays});if(!a.aged)continue;aged.push(f);
      // M-1.6c2: a flagged piece closing by age takes back the credit that stood for it (its payment, unnamed). M-1.6d: the
      // credited part already left the basis with the credit, so only the rest is a cash-free change (creditUSD, explained()).
      let credited=0;if(f.unresolved){let left=cents(f.usd);const list=st.credit?.[f.side]??[];while(left>0&&list.length){const x=Math.min(list[0].cents,left);list[0].cents-=x;left-=x;credited+=x;if(!list[0].cents)list.shift();}}
      const rest=left.filter(x=>x!==f),cover=cents(covered(left)-covered(rest));left=rest;
      const back=this.returnDouble&&f.side==='Buy'&&funding!==null&&fx>0&&!f.pretracking&&!f.conflict&&(!f.unresolved||REPORTED.includes(f.unresolved.why)||f.unresolved.why==='evidence short')?InFlight.spendDouble(st,[f.id],cents(f.usd)-credited-cover):0;
      this.evidence.event(account,'piece-closed',{pieceId:f.pid,orderId:f.id,side:f.side,why:'age',usd:f.usd,...(credited?{creditUSD:credited/100}:{}),...(back?{returnedUSD:back/100}:{}),days:this.settleDays,tradeDay:a.tradeDay});
      notes.push(`${f.side} ${f.id} ($${f.usd.toFixed(2)}): settled by age, ${this.settleDays} U.S. business days after its trade date ${a.tradeDay}`);}
    if(aged.length){const gone=new Set(aged);st.open=st.open.filter(f=>!gone.has(f));for(const f of aged)closedBy.set(String(f.id),'age');
}
    return aged;}
  // Early reports (V1). Whole orders only: every piece of an order is open, unmarked or marked as possibly reported, and
  // they sum to all it has filled, so an order listed in parts counts once, at its full amount. The order was placed before
  // the report was read (an order KIS reported was at KIS by then). Exactly one set fits, and no other unmatched report of
  // the last MAX_DAYS fits any order of it (both by the 5% tolerance). The two must then agree within the fee bound evidence
  // closes a piece with (the larger of $1 and 0.5%), at the report's own rate: a report further off would close the buy while
  // part of it is counted nowhere until KIS reports the rest. A set of two or more orders must be of one U.S. trade date
  // (placed and listed, every piece): KIS settles each date on its own day, and the recorder's group settles only whole. One
  // order has one trade date, however late it is listed. Not in a reading whose reported buys fell (a settlement: its own rules act),
  // nor while a paired credit stands (it stands for unnamed buys of the same kind).
  // The ledger takes the report's amount, never more; a small difference from the orders' amount (KIS's rate) moves nothing,
  // since the recorder's group carries the orders at their own amount, so it is kept as shortUSD, not as a fee change.
  attachEarly(account,st,{now,orders,notes,live,settled,attachable,dropped}){
    if(dropped||InFlight.creditCents(st,'Buy')>0)return;
    const reports=st.evidence.filter(e=>e.kind==='unmatched'&&e.channel==='reported'&&e.side==='Buy'&&e.evidenceId&&!e.pairedWith&&Number(e.krw)>0&&now-e.at<=MAX_DAYS*86400000);if(!reports.length)return;
    const whole=()=>InFlight.wholeBuys(st,live);
    const fitsOf=(e,list)=>InFlight.sets(list.filter(o=>o.placedAt<=e.at),e.amount);
    for(const e of reports){if(e.kind!=='unmatched')continue;const list=whole(),{sets,over}=fitsOf(e,list);if(over||sets.length!==1)continue;
      const set=sets[0],ids=set.map(o=>o.id),total=set.reduce((n,o)=>n+cents(o.usd),0);if(Math.abs(cents(e.amount)-total)>Math.max(100,Math.round(total*0.005)))continue;
      const dateIn=require('./business-days.cjs').dateIn;if(set.length>1&&new Set(set.flatMap(o=>o.pieces.flatMap(f=>[dateIn('US',f.placedAt),dateIn('US',Number.isFinite(f.filledAt)?f.filledAt:f.at)]))).size!==1)continue;
      if(reports.some(x=>{if(x===e||x.kind!=='unmatched')return false;const o=fitsOf(x,list);return o.over||o.sets.some(s=>s.some(y=>ids.includes(y.id)));}))continue;
      const pieces=set.flatMap(o=>o.pieces),rest=st.open.filter(f=>f.side==='Buy'&&!settled.has(f)&&!pieces.includes(f)),attached={orders:ids,krw:e.krw,usd:total/100,at:now};
      let ok=false;try{ok=attachable({attached:[...InFlight.attachedOf(st,now),attached],openOrderIds:new Set(rest.map(f=>String(f.id))),openBuysUSD:rest.reduce((n,f)=>n+cents(f.usd),0)/100,reportedOpenIds:reportedOpenIds({open:rest})})===true;}catch{ok=false;}
      if(!ok)continue;
      let left=cents(e.amount);const allocated=[];
      for(const f of pieces){const a=Math.min(cents(f.usd),left);left-=a;if(a>0){this.evidence.allocate({account,evidenceId:e.evidenceId,pieceId:f.pid,orderId:f.id,cents:a,pieceCents:f.cents0,rule:'reported before seen: matched'});allocated.push({id:f.id,pid:f.pid,usd:a/100});}
        f.attachedTo=e.id;settled.add(f);}
      const short=total-allocated.reduce((n,a)=>n+cents(a.usd),0);
      Object.assign(e,{kind:'settled',attached,allocated,pairable:true,...(left>0?{unallocated:left/100}:{}),...(short>0?{shortUSD:short/100}:{})});
      this.evidence.event(account,'attached',{evidence:e.id,evidenceId:e.evidenceId,orders:ids,pieces:pieces.map(f=>f.pid),krw:e.krw,...(short>0?{shortUSD:short/100}:{})});
      if(!this.releaseAtAttach)st.keptReleases=[...(st.keptReleases??[]),...set.map(o=>({orderId:o.id,usd:o.usd,filledAt:Math.max(...o.pieces.map(f=>Number.isFinite(f.filledAt)?f.filledAt:f.at)),report:e.id}))];
      notes.push(`Buy ${ids.join(', ')}: KIS reported $${e.amount.toFixed(2)} awaiting settlement before the app saw this fill, and no other fill or report fits, so the report is this buy's and it is deducted once`);}}
  // The buys whose every piece is open, unmarked or marked as possibly reported, and which sum to all they have filled.
  static wholeBuys(st,live){const by=new Map();for(const f of live('Buy'))by.set(f.id,[...(by.get(f.id)??[]),f]);
    return [...by].filter(([id,p])=>p.every(f=>!f.pretracking&&!f.conflict&&!f.zeroReported&&Number.isFinite(f.placedAt)&&(!f.unresolved||REPORTED.includes(f.unresolved.why)))&&p.reduce((n,f)=>n+cents(f.usd),0)===st.seen[id]?.cents)
      .map(([id,pieces])=>({id,pieces,usd:st.seen[id].cents/100,placedAt:Math.max(...pieces.map(f=>f.placedAt))}));}
  // V2: a report no one buy could be told from (unmatched, or fitting several sets) while a buy it may be is in flight: the
  // low deducts both, a false loss on the day the second came. When KIS's settlement closes the buy, the value gets that back
  // as a gain; a close by age counts as a cash-free change, which would leave the loss in the returns for good. So the close
  // says how much of it the report had already deducted (returnedUSD), and the performance series counts that part as the
  // gain that undoes the loss (explained's lessReturned; the flow detector and the day's baseline never pass it).
  // Counted by report, since several buys can share one: the buys it may be are those open when it came, those it flagged
  // later, and those listed in parts that fit it once whole (early, noteDouble). Each report returns its amount at most once
  // (usedCents), the report that may be the fewest buys first, so one that fits many is left
  // for the others: what its settlement, KIS's zero or a paired credit already gave back is not returned again by age.
  static doubleReports(st,ids){const has=new Set(ids.map(String));return (st.evidence??[]).filter(e=>e.channel==='reported'&&e.side==='Buy'&&['unmatched','ambiguous fit'].includes(e.kind)&&InFlight.doubleIds(e).some(id=>has.has(id)));}
  static doubleIds(e){return [...new Set([...(e.open??[]),...(e.flagged??[]),...(e.early??[])].map(String))];}
  static spendDouble(st,ids,want,own=false){let left=Math.max(0,want),used=0;const amount=e=>e.risen??cents(e.amount),n=e=>own?Math.abs(amount(e)-want):InFlight.doubleIds(e).length;for(const e of InFlight.doubleReports(st,ids).sort((a,b)=>n(a)-n(b))){if(!left)break;const x=Math.min(left,Math.max(0,amount(e)-(e.usedCents??0)));if(!x)continue;e.usedCents=(e.usedCents??0)+x;left-=x;used+=x;}return used;}
  // A settlement KIS showed gave the value its amount back: the group's it belongs to, used up already, then another report's.
  static settleDouble(st,ids,want){let left=want;const has=new Set(ids.map(String));for(const [key,g] of Object.entries(st.groupedCents??{})){if(!key.split(',').some(id=>has.has(id)))continue;const x=Math.min(left,g.left);g.left-=x;left-=x;}
    return InFlight.spendDouble(st,ids,left);}
  // A report the funding recorder tied to its buys (a group) is the group's: nothing is deducted twice, so it returns nothing,
  // also after the group is gone. Once per group, when first seen, from the report nearest its amount, at that report's own
  // rate, and only for its buys still in flight: one settled by its own report has used that. groupedCents keeps, by group,
  // how much of it no settlement has shown yet (settleDouble).
  noteGroups(st,groups,fx){const was=st.groupedCents??{},now={};for(const g of groups??[]){const ids=(g.orders??[]).map(String).sort(),key=ids.join(',');if(!key)continue;if(was[key]){now[key]=was[key];continue;}
      const e=InFlight.doubleReports(st,ids)[0],rate=e?.rate>0?e.rate:fx,open=st.open.filter(f=>f.side==='Buy'&&ids.includes(String(f.id))).reduce((n,f)=>n+cents(f.usd),0);
      now[key]={left:rate>0?InFlight.spendDouble(st,ids,Math.min(open,cents((Number(g.reportedKRW)||0)/rate)),true):0};}
    if(Object.keys(now).length)st.groupedCents=now;else delete st.groupedCents;}
  noteDouble(st,live,now){const reports=st.evidence.filter(e=>e.kind==='unmatched'&&e.channel==='reported'&&e.side==='Buy'&&now-e.at<=MAX_DAYS*86400000);if(!reports.length)return;const list=InFlight.wholeBuys(st,live);
    for(const e of reports){const known=new Set([...(e.open??[]),...(e.flagged??[]),...(e.early??[])]),more=InFlight.candidates(list.filter(o=>o.placedAt<=e.at),e.amount).map(o=>o.id).filter(id=>!known.has(id));if(more.length)e.early=[...(e.early??[]),...more];}}
  // The matched early reports the funding recorder may still have to take up (it skips the ones it has).
  static attachedOf(st,now){return (st.evidence??[]).filter(e=>e.attached&&now-e.attached.at<=MAX_DAYS*86400000).map(e=>e.attached);}
  attached(account){return InFlight.attachedOf(this.state(account),this.clock());}
  // Commitments kept at a match (releaseAtAttach off) are released when the buy would have closed without it: KIS's reported
  // buys fall by a set of the reports only one way fits, or to zero, or the age rule is reached.
  keptReleases(st,{now,fall,zero,closedBy,settled}){const kept=st.keptReleases??[];if(!kept.length)return;const B=require('./business-days.cjs'),gone=new Map();
    const now0=new Set([...settled].filter(f=>f.attachedTo).map(f=>f.attachedTo)),old=kept.filter(k=>!now0.has(k.report)),by=new Map();for(const k of old)by.set(k.report,(by.get(k.report)??0)+cents(k.usd));
    const reports=[...by].map(([id,c])=>({id,usd:c/100})),out=zero&&fall>0.005?reports:fall>0.005?InFlight.match(reports,fall):[];
    for(const k of old)if(out.some(r=>r.id===k.report))gone.set(k,'evidence');
      else if(Number.isInteger(this.settleDays)&&this.settleDays>0&&B.agedOut('US',{fillAt:k.filledAt,now,n:this.settleDays}).aged)gone.set(k,'age');
    for(const [k,why] of gone)if(!closedBy.has(k.orderId))closedBy.set(k.orderId,why);
    st.keptReleases=kept.filter(k=>!gone.has(k));if(!st.keptReleases.length)delete st.keptReleases;}
  // M-1.6c2: the paired credit of a side, in cents (R4, C3).
  static creditCents(st,side){return (st.credit?.[side]??[]).reduce((n,c)=>n+c.cents,0);}
  static totals(st){const sum=(side,only=()=>true)=>st.open.filter(f=>f.side===side&&only(f)).reduce((n,f)=>n+cents(f.usd),0)/100;
    // The credit stands for payments of flagged pieces not yet named: it lowers that side's in flight and unresolved.
    const less=(side,v)=>Math.max(0,Math.round((v-InFlight.creditCents(st,side)/100)*100)/100);
    return {buysUSD:less('Buy',sum('Buy')),sellsUSD:less('Sell',sum('Sell')),unresolved:{buysUSD:less('Buy',sum('Buy',f=>f.unresolved)),sellsUSD:less('Sell',sum('Sell',f=>f.unresolved))},credit:{buysUSD:InFlight.creditCents(st,'Buy')/100,sellsUSD:InFlight.creditCents(st,'Sell')/100},overdue:{buysUSD:sum('Buy',f=>f.overdueAt),sellsUSD:sum('Sell',f=>f.overdueAt)},
      // Evidence released by KIS records lower than what was allocated: reported, not an obligation.
      reducedCoverage:Object.entries(st.conflicts??{}).filter(([,c])=>c.released?.length).map(([orderId,c])=>({orderId,usd:c.released.reduce((n,r)=>n+r.cents,0)/100,groupId:c.groupId,version:c.version})),
      pretracking:{count:st.open.filter(f=>f.pretracking).length,buysUSD:sum('Buy',f=>f.pretracking),sellsUSD:sum('Sell',f=>f.pretracking)},
      open:st.open};}
  current(account){return InFlight.totals(this.state(account));}
  // Stage 3.2: what is uncertain at this reading, recorded with each day's value (performance record). started: when
  // tracking began (null before); pieces: every open piece marked unresolved, by side, with its
  // amount, why, and the fill time when known; totals: the unresolved totals by side.
  snapshot(account){const st=this.state(account),t=InFlight.totals(st);
    const pieces=t.open.filter(f=>f.unresolved).map(f=>({pid:f.pid??null,orderId:String(f.id),side:f.side,usd:f.usd,why:f.unresolved.why??null,filledAt:Number.isFinite(f.filledAt)?f.filledAt:null,placedAt:Number.isFinite(f.placedAt)?f.placedAt:null}));
    // open (stage 3.4 review, CN5): every U.S. buy still counted as an obligation, resolved or not. A payment made while
    // one is open shows as a loss until it is matched or reconciled, so those days are not verified.
    return {at:this.clock(),started:Number.isFinite(st.startedAt)?st.startedAt:null,pieces,totals:{unresolved:t.unresolved},open:{buysUSD:t.buysUSD,buys:t.open.filter(f=>f.side==='Buy').length,pids:t.open.filter(f=>f.side==='Buy'&&f.pid).map(f=>f.pid)}};}
  // Stage 2b.4: how much the tracker moved the flow detector's U.S. cash basis (cash + pending - buys + sales in flight)
  // after since without any cash movement or fill (design v1 §8.1, CN2, CN5, CN25): fills from before tracking opened,
  // conflict pieces opened or reduced, pieces settled by age and fee differences. These are
  // explained changes for the flow detector, never deposits or withdrawals. Fills and cash evidence are already
  // explained by the detector's own fill records. In USD, positive when the basis rose. Counted after a ledger event id (afterId: the last one
  // a reading accounted for), so a change in the same millisecond as a reading is neither missed nor counted twice; a
  // time (since) only when no id was kept. through: the last event id now.
  // pretracking: the part from pre-tracking fills, by order, which the flow detector leaves out for an order whose fill it
  // explains itself in the same comparison (the order first listed then), so nothing is explained twice.
  // (S4b-2: reconciliations, their reversals and their timing candidates are gone.)
  // Stage 3 (performance corrections): until bounds the interval's end (events after it are left out); sides keeps only the pieces of those sides (the recorded low series moves with buys).
  // C1a: excludePieces (the pieces an approved valuation correction supersedes, performance only; the flow detector never
  // passes it) leaves every event of those pieces out.
  // Paid before seen (F1, found in live use): a fill listed a reading after U.S. cash moved by about its amount, that movement
  // logged then as unmatched cash evidence, is flagged; its piece opens in flight and its later close (age, zero report) is
  // cash-free. The flag counts once as a cash-free change of that earlier movement's amount (movementUSD, the evidence's),
  // so over the piece's life the sum is zero whatever amount the piece was opened or corrected at, and two fills flagged by
  // one movement explain it once. A flag written before movementUSD was kept counts nothing (history reads as before).
  // separatePaidBeforeSeen returns these changes apart (paidBeforeSeen: [{usd, evidence, readAt}], readAt the U.S. snapshot
  // the movement was seen in) and leaves them out of usd: the flow detector applies one only to the movement it holds from
  // that snapshot. The performance corrections count them in usd.
  explained(account,{afterId=null,since=null,until=null,sides=null,excludePieces=null,separatePaidBeforeSeen=false,lessReturned=false}={}){const side=new Map(),opening=new Map(),pre={},paid=[];let c=0,through=0;
    const events=this.evidence.events(account).filter(e=>(until==null||e.at<=until)&&!(excludePieces?.has(e.pieceId)));
    for(const e of events){through=Math.max(through,e.seq);if(e.kind==='piece-opened'){side.set(e.pieceId,e.side);opening.set(e.pieceId,e.usd);}if(afterId!=null?!(e.seq>afterId):!(e.at>since))continue;
      if(e.kind==='flag'){if(e.why==='paid before seen'&&Number.isFinite(e.movementUSD)){const pieces=(e.pieces??[]).filter(pid=>!excludePieces?.has(pid)),ps=e.side??side.get(pieces[0]);
        if(pieces.length&&!(sides&&!sides.includes(ps))){const v=(ps==='Sell'?1:-1)*cents(e.movementUSD);
          if(separatePaidBeforeSeen)paid.push({usd:v/100,evidence:e.evidence??null,readAt:Number.isFinite(e.movementReadAt)?e.movementReadAt:null});else c+=v;}}continue;}
      const pieceSide=e.side??side.get(e.pieceId);if(sides&&!sides.includes(pieceSide))continue;const s=pieceSide==='Sell'?1:-1;
      if(e.kind==='piece-opened'&&(e.pretracking||e.why==='conflict')){c+=s*cents(e.usd);if(e.pretracking&&e.why!=='conflict')pre[String(e.orderId)]=(pre[String(e.orderId)]??0)+s*cents(e.usd);}
      else if(e.kind==='conflict-reduced')c-=s*e.cents;
      // V2 (lessReturned, the performance series only): less what an unmatched report had already deducted of it.
      // S1a: a piece settled by age leaves the obligation with no cash movement: the same sign as a reduced conflict.
      else if(e.kind==='piece-closed'&&e.why==='age'&&Number.isFinite(e.usd))c-=s*(cents(e.usd)-cents(Number(e.creditUSD)||0)-(lessReturned?cents(Number(e.returnedUSD)||0):0));
      // H1: a fee difference closed with its evidence leaves the obligation with no cash movement, like an age close.
      else if(e.kind==='piece-closed'&&Number.isFinite(e.feeUSD))c-=s*cents(e.feeUSD);
      // M-1.6c2 (C3): the part of a zero-report close no cash or credit paid in its reading, like an age close.
      else if(e.kind==='piece-closed'&&e.why==='zero-report'&&Number.isFinite(e.freeUSD))c-=s*cents(e.freeUSD);}
    return {usd:c/100,through,pretracking:Object.fromEntries(Object.entries(pre).map(([k,v])=>[k,v/100])),...(separatePaidBeforeSeen?{paidBeforeSeen:paid}:{})};}
  explainedSince(account,since){return this.explained(account,{since}).usd;}
  // S2b: the part of the U.S. low basis that is a correction still open at `until`: buy pieces opened as a correction
  // (a pre-tracking fill or a KIS record above the allocation), less what a reduced conflict took off, until the piece closes (by evidence, by age or otherwise). The recorded value is
  // that much lower than what the account is worth, so a day's return is measured on a base that adds it back. USD.
  // In hindsight a piece whose payment was seen after it opened was never a misstatement: one closed by KIS evidence (the
  // cash fell while it was tracked). It is left out for every day. One closed by age, or still open, counts while open.
  openCorrections(account,{until=null,excludePieces=null}={}){const open=new Map(),side=new Map(),events=this.evidence.events(account).filter(e=>!(excludePieces?.has(e.pieceId)));
    const never=new Set(events.filter(e=>e.kind==='piece-closed'&&e.why==='evidence').map(e=>e.pieceId));
    for(const e of events){if(until!=null&&e.at>until)break;if(never.has(e.pieceId))continue;if(e.kind==='piece-opened')side.set(e.pieceId,e.side);if((e.side??side.get(e.pieceId))!=='Buy')continue;const c=open.get(e.pieceId);
      if(e.kind==='piece-opened'&&(e.pretracking||e.why==='conflict'))open.set(e.pieceId,(c??0)+cents(e.usd));
      else if(c==null)continue;else if(e.kind==='piece-closed')open.delete(e.pieceId);
      else if(e.kind==='conflict-reduced')open.set(e.pieceId,Math.max(0,c-(e.cents??0)));}
    return [...open.values()].reduce((n,c)=>n+c,0)/100;}
}
// One market's net equity for the daily loss and new-exposure checks (the engines' netEquityOf), from the same value()
// every other consumer reads (stage 2b.6: one function for main and the composition harness). KRW committed to U.S. buys
// moves money between the markets: the daily loss leaves it out (transfer flows settle it), while new exposure is
// measured with it deducted. Null when the market's value is not available.
// S3a-2 (settlement clean-up, s3/s3a-f1.md, B): with the funding recorder, the transfers it books are the flows, so the
// loss value follows them. Korea deducts the KRW of K1 groups not yet seen leaving Korean cash (krwUnpaidKRW: booked out at
// the report, ending at the Korean reading that shows the cash fall). The U.S. side carries a buy whose route KIS has not
// shown in full (fundingRouteOpen, low and high alike: its KRW part, if any, comes in as a transfer at settlement).
// low and high, which new exposure, the series and the review read, are not changed.
function marketValue(market,{korea=null,us=null,fx=null,inFlight=null,funding=null,now=Date.now()}={}){
  const v=value({korea,us,fx,inFlight,funding,now}).markets[market];if(!v.available||v.equity.low==null)return null;
  const f=v.components.find(c=>c.name==='usBuyFunding'),route=v.components.find(c=>c.name==='fundingRouteOpen');
  const unpaid=market==='KR'&&Number.isFinite(funding?.krwUnpaidKRW)?funding.krwUnpaidKRW:0,routeRange=route?Math.max(0,(route.high??route.amount)-(route.low??route.amount)):0;
  return {low:v.equity.low,high:v.equity.high,version:VERSION,loss:{low:v.equity.low-(f?.low??0)-unpaid,high:v.equity.high-(f?.high??0)-unpaid-routeRange}};}
// M-1.6c1: the in-flight buys flagged as possibly in KIS's report, by order (for the funding recorder's batch candidates).
const reportedOpenIds=inFlight=>new Set((inFlight?.open??[]).filter(p=>p.side==='Buy'&&REPORTED.includes(p.unresolved?.why)).map(p=>String(p.id)));
module.exports={value,marketValue,VERSION,STALE_MS,InFlight,MAX_DAYS,BOUND,fundingSplit,splitContext,coveredInFlight,reportedOpenIds};
