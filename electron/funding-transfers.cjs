'use strict';
// C1d-2 (settlement clean-up, artifacts/reviews/2026-11-14-settlement-cleanup/c1/c1d2-design.md): the KRW part of each
// U.S. buy, booked once as a transfer between the markets where KIS's figures show it, and the split of KIS's reported
// amount awaiting settlement (ustl_buy_amt_smtl) between the markets until then.
//
// KIS settles a U.S. buy from U.S. cash first and exchanges KRW for any shortfall (seen on several settlements).
// Until KIS's figures show the KRW part, the U.S. side carries the buy: an obligation in the U.S. low bound, nothing
// deducted in Korea ("assumed paid from U.S. cash or proceeds; KIS may take KRW"). The KRW part becomes known:
// - K1, at the report: the reported amount rises by the buy's KRW while the U.S. side holds no money that could pay it.
//   The rise is booked: Korea - the reported KRW, U.S. + the buy's net USD. From then on it is a Korean deduction.
// - K2, at settlement: the reported amount falls by the buy's KRW. The U.S. cash it took is the USD part; the rest
//   (the shortfall) is paid by an exchange, seen as a fall in Korean D+2 cash within one Korean business day, within
//   5% of the shortfall at the rate: booked as Korea - that fall, U.S. + the shortfall. A K1 buy that KIS pays partly in
//   USD after all gets a reversal entry of its own (the original is kept).
// Every amount booked is a KIS figure (the reported KRW, the Korean fall, the U.S. cash taken, the fill's net USD); the
// rate only attributes. Nothing is ever a detected flow or an alert, and the funding check before an order never reads
// this. Each booking has a deterministic id (funding:<key>:...), so a repeat or a restart writes nothing twice.
// explained(): cumulative amounts per market the flow detector leaves out (only changes this recorder has seen: M2).
const {randomUUID}=require('node:crypto');const {seoulDate}=require('./kis-activity.cjs');const B=require('./business-days.cjs');
const BAND=0.05,MAX_SET=8,EXCHANGE_BAND=0.015,PAIR_MAX_MS=30*60000;
// P1: settled provisional KRW (a report no group explains) is matched to its Korean fall with the flow detector's own
// tolerance for a settlement's payment, so both readers of one fall agree (planner C2).
const PROV_MIN=1000,DETECT_FLOOR=10000,PROV_LIFE_MS=86400000,nearPay=(a,b)=>Math.abs(a-b)<=Math.max(DETECT_FLOOR,Math.abs(b)*0.03);
// S3a-2: the states whose KRW has not been seen leaving Korean cash (current().krwUnpaidKRW); and the states KIS still
// reports (the split's groups).
const UNPAID=new Set(['krw','awaiting-kr','awaiting-reversal','exchanged']),REPORTED=new Set(['us','krw','kr-paid']);
// M-1.6c2: groups KIS paid at least in part from KRW, as far as its figures have shown it.
const KRW_ROUTE=new Set(['krw','kr-paid','awaiting-kr','awaiting-krw','awaiting-reversal','exchanged']);
// Of those, the ones KIS has settled (its reported total fell by them): awaiting the Korean fall, a KRW shortfall or a
// reversal, or booked by KRW or an exchange within 10 days. Booked by age is no evidence of how KIS paid.
// A K1 group KIS paid partly in USD ends booked by reversal with an exchange (exchangedKRW): a KRW-route settlement too;
// a full reversal (KIS paid it all in USD) is not.
// Not awaiting-krw: the Korean side does not deduct a shortfall before its exchange is seen (UNPAID), so until then the
// U.S. side keeps the obligation (a report gone before KIS's debit would otherwise read as paid: a false gain).
const krwSettled=(r,now)=>['awaiting-kr','awaiting-reversal','exchanged'].includes(r.state)||r.state==='booked'&&(['krw','exchange'].includes(r.via)||r.via==='reversal'&&r.exchangedKRW>0)&&now-(r.settledAt??r.krPaidAt??r.exchangedAt??0)<=10*86400000;
// The first set (fewest members, then the earliest in the given order) whose amount(c) totals target within the band:
// the payment of groups of equal amount is the same whichever of them it is (no booking follows from it).
function firstSet(cands,target,amount){if(!(target>0)||!cands.length)return null;const c=cands.slice(0,MAX_SET),n=c.length,masks=[];
  for(let m=1;m<1<<n;m++)masks.push(m);const bits=m=>{let k=0;for(let i=0;i<n;i++)if(m&1<<i)k++;return k;},order=m=>c.map((_,i)=>m&1<<i?'0':'1').join('');
  masks.sort((a,b)=>bits(a)-bits(b)||order(a).localeCompare(order(b)));
  for(const m of masks){const s=c.filter((_,i)=>m&1<<i),t=s.reduce((x,r)=>x+amount(r),0);if(Math.abs(t-target)<=BAND*target)return s;}
  return null;}
const won=v=>Math.round(v),usd=v=>Math.round(v*100)/100;
const splitWon=(total,weights)=>{const sum=weights.reduce((n,w)=>n+w,0);let given=0;return weights.map((w,k)=>{const v=k===weights.length-1?total-given:won(sum>0?total*w/sum:0);given+=v;return v;});};
// K1 step (m1/k1-design.md, cleared with C1-C3): a group KIS reported with part of it payable from U.S. money, USD first,
// keeps its U.S. part (usOwedUSD, the U.S. money it can use; its KRW at the reading's rate, as usShare of KIS's KRW) owed
// in the U.S.; only the rest of KIS's KRW is KRW, booked as the transfer pair (krUSD at that rate). The share is of the
// KRW, so a revaluation rescales both parts and a batch's band stays on the U.S. side, where the members are. A row
// without usShare (any group before this step) is all of one kind.
const usPart=r=>Number.isFinite(r.usShare)?(r.usOwedUSD??r.usd*r.usShare):0,krPartKRW=r=>Number.isFinite(r.usShare)?r.reportedKRW*(1-r.usShare):r.reportedKRW,usPartKRW=r=>r.reportedKRW-krPartKRW(r);
const netUSD=o=>{const n=o?.resultCosts?.netCash;return Number.isFinite(n)?Math.abs(n):Math.abs((Number(o?.filled)||0)*(Number(o?.fillPrice)||0));};
const fillAt=o=>Number.isFinite(o.filledObservedAt)?o.filledObservedAt:Number.isFinite(o.createdAt)?o.createdAt:null;
const isBuy=o=>o&&o.side==='Buy'&&Number(o.filled)>0&&(o.market==='US'||String(o.accountKey??'').endsWith(':US'));
// The one set among the candidates whose amount(c) totals target within the band, or null (none, several, or too many).
// M-1.6d T1 (oldest first): KIS settles by U.S. trade date, so when several sets of groups fit a settlement, the
// earlier-reported groups are the ones settling: the one prefix of the groups in report order (then fill order) that fits
// within the band, or null when none or more than one prefix does.
function oldestPrefix(groups,target,amount){if(!(target>0)||!groups.length)return null;const g=[...groups].sort((a,b)=>(a.reportedAt??0)-(b.reportedAt??0)||(a.filledAt??0)-(b.filledAt??0));
  let t=0,found=null;for(let i=0;i<g.length;i++){t+=amount(g[i]);if(Math.abs(t-target)<=BAND*target){if(found)return null;found=g.slice(0,i+1);}}return found;}
function uniqueSet(cands,target,amount){if(!(target>0)||!cands.length||cands.length>MAX_SET)return null;let found=null;
  for(let m=1;m<1<<cands.length;m++){let t=0;const s=[];for(let i=0;i<cands.length;i++)if(m&1<<i){t+=amount(cands[i]);s.push(cands[i]);}
    if(Math.abs(t-target)<=BAND*target){if(found)return null;found=s;}}
  return found;}
// M-1.6b (multi-order design, c1 half 2): a batch, when uniqueSet gives up (more than MAX_SET candidates, or several sets
// fit): KIS reports what filled since its last report, in the order trades occur. The whole candidate set when its total
// fits the band; else the one prefix by fill time whose total fits; else none (the amount stays provisional and the
// valuation's split places it). Only which orders belong is assumed (all, or the earliest); every amount booked stays
// KIS's (the reported KRW) or the fills' (their USD).
function batchSet(cands,target,amount){if(!(target>0)||!cands.length)return null;const fits=t=>Math.abs(t-target)<=BAND*target;
  const sorted=[...cands].sort((a,b)=>(a.filledAt??Infinity)-(b.filledAt??Infinity)||String(a.key).localeCompare(String(b.key)));
  if(fits(sorted.reduce((n,r)=>n+amount(r),0)))return sorted;
  let t=0,found=null;for(let k=0;k<sorted.length-1;k++){t+=amount(sorted[k]);if(fits(t)){if(found)return null;found=sorted.slice(0,k+1);}}return found;}
// A group's key: its order ids joined, as before, while a booking id built from it fits addFlow's fixed-id limit
// (funding:<key>:reversal-out within 160 characters); a longer one (5 or more app orders) is a digest of them, so the
// booking keeps a deterministic id and a repeat writes nothing twice.
const keyOf=ids=>{const k=[...ids].sort().join('+');return k.length<=139?k:'g'+require('node:crypto').createHash('sha256').update(k).digest('hex').slice(0,32);};
class FundingTransfers {
  // performance: PerformanceHistory (addFlow); clock; log(title, body): one System line (S3a-2: a group whose Korean
  // payment or exchange is never seen).
  constructor(db,{performance=null,clock=Date.now,log=null}={}){this.db=db;this.performance=performance;this.clock=clock;this.log=log;db.exec('CREATE TABLE IF NOT EXISTS funding_transfers(account TEXT NOT NULL,key TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(account,key))');}
  // S3a-2: a group no evidence closed: the row keeps its reason, one System line says what and how much; no booking.
  unmatched(account,r,reason,now){this.put(account,r.key,{...r,state:'unmatched',expiredAt:now,reason});
    try{this.log?.('U.S. buy funding not matched',`${(r.orders??[]).join('+')}: ${reason}. KRW ${Math.round(r.reportedKRW??0).toLocaleString('en-US')} (U.S. $${usd(r.usd??0).toFixed(2)}); nothing was booked for it.`);}catch{}}
  // M-1.6b: a batch group KIS settles in parts. When no unique set of groups matches a fall F, the one batch group with a
  // prefix of its orders (by fill time) whose share of the group's reported KRW fits F within the band is split: the
  // settled part takes F (KIS's figure), the rest keeps the group's remaining KRW and USD. Several fits, or none: no
  // split (the fall settles nothing now, as before). Returns [the settled part] or null.
  splitBatch(account,groups,F){let found=null;
    for(const g of groups){if(g.via!=='batch'||!(g.parts?.length>1)||!(g.usd>0))continue;const parts=[...g.parts].sort((a,b)=>(a.filledAt??Infinity)-(b.filledAt??Infinity)||String(a.id).localeCompare(String(b.id)));
      let u=0;for(let k=0;k<parts.length-1;k++){u+=parts[k].usd;if(Math.abs(g.reportedKRW*u/g.usd-F)<=BAND*F){if(found)return null;found={g,head:parts.slice(0,k+1),tail:parts.slice(k+1)};}}}
    if(!found)return null;const {g,head,tail}=found,hu=usd(head.reduce((n,p)=>n+p.usd,0));
    const a={...g,key:keyOf(head.map(p=>p.id)),orders:head.map(p=>p.id),usd:hu,reportedKRW:F,parts:head,splitFrom:g.key},b={...g,key:keyOf(tail.map(p=>p.id)),orders:tail.map(p=>p.id),usd:usd(g.usd-hu),reportedKRW:won(g.reportedKRW-F),parts:tail,splitFrom:g.key};
    this.db.prepare('DELETE FROM funding_transfers WHERE account=? AND key=?').run(account,g.key);this.put(account,a.key,a);this.put(account,b.key,b);return [a];}
  // R2 (2026-12-16): for the performance series, the groups whose funding route is open now, with the time each was
  // reported: those current() counts for the valuation's split (usOrders: 'us' groups and split groups KIS still reports),
  // and those KIS settled before its payment was seen (awaiting-krw, awaiting-reversal: the route is still unknown; not
  // awaiting-kr, whose route is known); and the unmatched ones (their payment was never fully found), with when they ended.
  routes(account){const rows=this.rows(account),at=r=>Number.isFinite(r.reportedAt)?r.reportedAt:-Infinity;
    return {open:rows.filter(r=>r.state==='us'||Number.isFinite(r.usShare)&&REPORTED.has(r.state)||r.state==='awaiting-krw'||r.state==='awaiting-reversal').map(r=>({key:r.key,reportedAt:at(r)})),
      unmatched:rows.filter(r=>r.state==='unmatched').map(r=>({key:r.key,reportedAt:at(r),endedAt:Number.isFinite(r.expiredAt)?r.expiredAt:Infinity}))};}
  rows(account){return this.db.prepare("SELECT key,payload FROM funding_transfers WHERE account=? AND key<>'#meta'").all(account).map(r=>({key:r.key,...JSON.parse(r.payload)}));}
  meta(account){const r=this.db.prepare("SELECT payload FROM funding_transfers WHERE account=? AND key='#meta'").get(account);return r?JSON.parse(r.payload):null;}
  put(account,key,v){const {key:_k,...rest}=v;this.db.prepare('INSERT INTO funding_transfers VALUES(?,?,?) ON CONFLICT(account,key) DO UPDATE SET payload=excluded.payload').run(account,key,JSON.stringify(rest));}
  // The split now: Korean deduction (K1 groups), U.S. obligation (groups not yet shown), and the reported amount no
  // tracked buy explains (provisional: purchases outside the app, or a report the rule could not attribute). M4: while
  // KIS reports an amount, every won of it is in exactly one of the three.
  // S3a-2 (s3a-f1.md, B): krwUnpaidKRW, the KRW of K1 groups not yet seen leaving Korean cash (reported and unsettled;
  // settled by KIS with the Korean fall not yet read; partly paid in USD with the exchange not yet read). The Korean
  // daily-loss value and the flow detector's Korean cash deduct it, so the deduction ends at the reading that shows the
  // Korean cash fall, whichever of the U.S. and Korean readings comes first. krwKRW keeps its meaning (the groups KIS
  // still reports, for the valuation's split).
  current(account){const m=this.meta(account),rows=this.rows(account);const us=rows.filter(r=>r.state==='us');
    // K1 step: a split group still reported carries its U.S. part with the 'us' groups and its KRW part in Korea.
    const split=rows.filter(r=>Number.isFinite(r.usShare)&&REPORTED.has(r.state));
    return {krwKRW:won(rows.filter(r=>r.state==='krw'||r.state==='kr-paid').reduce((n,r)=>n+krPartKRW(r),0)),krwUnpaidKRW:won(rows.filter(r=>UNPAID.has(r.state)).reduce((n,r)=>n+krPartKRW(r),0)),usReportedKRW:won(us.reduce((n,r)=>n+r.reportedKRW,0)+split.reduce((n,r)=>n+usPartKRW(r),0)),usUSD:usd(us.reduce((n,r)=>n+r.usd,0)+split.reduce((n,r)=>n+usPart(r),0)),usOrders:us.length+split.length,
      provisionalKRW:won(Math.max(0,m?.provisionalKRW??0)),attributedKRW:won(m?.attributedKRW??0),reportedKRW:won(m?.reportedKRW??0),explained:{KR:won(m?.explainedKR??0),US:usd(m?.explainedUS??0)},
      // F-d1: the KRW of K1 groups KIS has settled from Korea (its report no longer carries them) not yet seen leaving
      // Korean cash: the Korean value deducts it, as the loss value does through krwUnpaidKRW. A partial reversal leaves
      // only the reported KRW less the USD KIS took (at the rate of its settlement).
      // F-d3: the USD still owed by U.S. buys whose report KIS dropped before taking U.S. cash or exchanging KRW (awaiting-krw,
      // not deferred: a deferred group's pieces are still in flight and carry it). The U.S. value deducts it until then.
      usAwaitingUSD:usd(rows.filter(r=>r.state==='awaiting-krw'&&!r.deferred).reduce((n,r)=>n+(r.shortfallUSD??0),0)+(m?.provOwedUS??[]).reduce((n,e)=>n+(e.usd??0),0)),
      krwSettledUnpaidKRW:won(rows.reduce((n,r)=>n+(r.state==='awaiting-kr'||r.state==='exchanged'?r.reportedKRW:r.state==='awaiting-reversal'?Math.max(0,r.reportedKRW-(r.paidUSD??0)*(r.fx??0)):0),0)+(m?.provSettled??[]).reduce((n,e)=>n+(e.krw??0),0)),
      // M-1.6c1: the groups KIS still reports, with their orders, for the valuation's coverage of in-flight pieces.
      reportedGroups:rows.filter(r=>REPORTED.has(r.state)).map(r=>({orders:[...(r.orders??[])],reportedKRW:won(r.reportedKRW??0),state:r.state})),
      // K1 step: a split group's KRW part carries the USD its U.S. part was paid (paidUSD), so the tracker's paired credit
      // for that payment is used when the group's pieces close against the KRW route, as for a K1 group paid partly in USD.
      // M-1.6c2 (C1): the groups whose KRW route KIS has shown (reported KRW-paid, settled with a KRW part, or booked from
      // KRW within ten days), with their orders, for the settlement tracker's zero-report closes.
      krwRouteGroups:rows.filter(r=>KRW_ROUTE.has(r.state)||krwSettled(r,this.clock())||r.state==='booked'&&r.via==='age'&&this.clock()-(r.settledAt??r.krPaidAt??r.exchangedAt??0)<=10*86400000).map(r=>({key:r.key,orders:[...(r.orders??[])],state:r.state,settled:krwSettled(r,this.clock()),paidUSD:usd((r.paidUSD??0)+(r.usPartKey?(rows.find(x=>x.key===r.usPartKey)?.paidUSD??0):0)),...(Number.isFinite(r.usShare)?{usShare:r.usShare}:{}),...(r.state==='awaiting-krw'?{shortfallUSD:usd(r.shortfallUSD??0),deferred:Boolean(r.deferred)}:{})})),
      // The groups KIS settled through the KRW route (its reported total fell by them and U.S. cash did not pay all):
      // their pieces still in flight are covered up to the KRW part until the tracker closes them (no one-reading gap).
      krwSettledGroups:rows.filter(r=>krwSettled(r,this.clock())).map(r=>({key:r.key,orders:[...(r.orders??[])],state:r.state,reportedKRW:won(r.reportedKRW??0),paidUSD:usd(r.paidUSD??0)}))};}
  // S3a (G1, ruling R2): each leg carries the window in which its own market's figure moved: occurredAfter, the reading
  // before that move (after), and occurredBy, the reading that showed it (by, default at). The daily-loss checks place it
  // against their baseline by that window (PerformanceHistory.flowsSince). Where the reading before cannot be named
  // (the recorder's first reading, rows from before this), only occurredBy is kept and the leg stays of uncertain timing.
  // - The Korean figure's U.S.-buy deduction is computed from the U.S. reading and this recorder (valuation.cjs korea),
  //   so a Korean move at a U.S. reading lies after the later of the previous U.S. and Korean readings. A Korean D+2
  //   cash fall lies between two Korean readings.
  // - The U.S. figure depends on U.S. readings only.
  // The booking day stays the day of the reading that booked it.
  book(account,key,leg,{market,amount,day,note,at,by=at,after=null}){if(!this.performance||!amount||this.peeking)return null;const id=`funding:${key}:${leg}`;
    if(this.db.prepare('SELECT 1 FROM cash_flows WHERE id=?').get(id))return null;
    return this.performance.addFlow(account,{id,day,market,amount,transfer:true,source:'funding',occurredBy:by,...(Number.isFinite(after)&&after<by?{occurredAfter:after}:{}),note});}
  // C1d-2b, F4: a reading's bookings, states and explained amounts commit together or not at all (no one-legged transfer).
  tx(fn){const own=!this.db.isTransaction;this.db.exec(own?'BEGIN IMMEDIATE':'SAVEPOINT funding_transfers');
    try{const r=fn();this.db.exec(own?'COMMIT':'RELEASE funding_transfers');return r;}
    catch(error){if(own)this.db.exec('ROLLBACK');else{this.db.exec('ROLLBACK TO funding_transfers');this.db.exec('RELEASE funding_transfers');}throw error;}}
  // One U.S. reading (the reading the app uses; a held or provisional one never comes here: C1d-1, M7). us: the U.S.
  // balance; orders: the account's U.S. orders; openOrderIds: orders the settlement tracker still holds in flight.
  observeUS(account,input){return this.tx(()=>this.readUS(account,input));}
  // Same-reading netting: the split this U.S. reading would make (KIS's settled KRW S and the new report N), for the
  // settlement tracker, which reads the reading first: the reading is run and rolled back (no booking, no System line),
  // so both use one rule. null when the reading splits nothing.
  peekNet(account,input){if(typeof account!=='string'||!account||!this.meta(account))return null;const log=this.log;this.log=null;this.peeking=true;let out=null;
    this.db.exec('SAVEPOINT funding_peek');
    try{this.readUS(account,input);const m=this.meta(account),n=m?.lastNet;if(n&&n.at===this.clock())out={settledKRW:n.settledKRW,newKRW:n.newKRW};}
    finally{this.db.exec('ROLLBACK TO funding_peek');this.db.exec('RELEASE funding_peek');this.log=log;this.peeking=false;}
    return out;}
  // Early reports (V1): whether a group would carry the last of input.attached (the tracker asks before it closes a buy
  // against an earlier report). The reading is run and rolled back, as in peekNet.
  peekAttach(account,input){if(typeof account!=='string'||!account||!this.meta(account))return false;const log=this.log,ids=(input.attached?.at(-1)?.orders??[]).map(String);if(!ids.length)return false;this.log=null;this.peeking=true;
    this.db.exec('SAVEPOINT funding_peek');
    try{this.readUS(account,input);return this.rows(account).some(r=>r.early&&ids.every(id=>r.orders?.includes(id)));}
    finally{this.db.exec('ROLLBACK TO funding_peek');this.db.exec('RELEASE funding_peek');this.log=log;this.peeking=false;}}
  // The U.S. amount of the matched reports (attached) no group here carries yet: this recorder's reading was lost, for example
  // at a restart between the tracker's record and this one. The buy is then in neither figure the flow detector takes off U.S.
  // cash, so its caller takes this off until a group carries it, and no rise is ever seen.
  unfinishedUSD(account,attached=[]){if(!attached?.length)return 0;const state=new Map(this.rows(account).flatMap(r=>(r.orders??[]).map(id=>[String(id),r.state])));
    return usd(attached.filter(a=>(a.orders??[]).some(id=>(state.get(String(id))??'filled')==='filled')).reduce((n,a)=>n+(Number(a.usd)||0),0));}
  // attached (V1): [{orders, krw, usd}], the earlier reports the tracker matched to buys (InFlight.attached). Each not yet in a
  // group takes its KRW out of the provisional amount as a group, before this reading's own change is read.
  // reportedOpenIds (M-1.6c1): of openOrderIds, the buys the settlement tracker flags as possibly in KIS's report; only the
  // batch path may take them (a unique set never does, as before).
  readUS(account,{us,orders=[],fx=null,openOrderIds=new Set(),openBuysUSD=0,reportedOpenIds=new Set(),attached=[]}){
    if(typeof account!=='string'||!account||!us)return this.current(account);
    const now=this.clock(),day=seoulDate(now),R=won(Math.max(0,Number(us.unsettled?.buyKRW)||0)),cash=Number(us.cash)||0,pending=Number(us.pendingSaleProceeds)||0;
    // F3: only sales move U.S. cash plus pending at their fill (the proceeds); KIS takes a buy's cash at settlement, so a
    // buy filling in between is not part of what a settlement took.
    const m=this.meta(account);const buys=orders.filter(isBuy);const effects=Object.fromEntries(orders.filter(o=>Number(o.filled)>0&&o.side==='Sell').map(o=>[String(o.id),netUSD(o)]));
    const aged=t=>t==null||B.agedOut('US',{fillAt:t,now,n:B.SETTLE_DAYS}).aged;
    // M5: at the first reading, buys already past the age rule, or any buy when nothing is reported, are history.
    if(!m){for(const o of buys){const t=fillAt(o),old=R===0||aged(t);if(old)this.put(account,'o:'+o.id,{state:'none',orders:[String(o.id)],usd:usd(netUSD(o)),reason:'history at the first reading'});}}
    // Read after the first-reading step above, so a buy it marked as history is never taken for a new one.
    const rows=new Map(this.rows(account).map(r=>[r.key,r]));const known=new Set([...rows.values()].flatMap(r=>r.orders??[]));
    for(const o of buys){const id=String(o.id);if(known.has(id)||rows.has('o:'+id))continue;const r={state:'filled',orders:[id],usd:usd(netUSD(o)),filledAt:fillAt(o)};this.put(account,'o:'+id,r);rows.set('o:'+id,{key:'o:'+id,...r});}
    // F5: a filled buy KIS never reported, past the age rule, is history by the same rule (its cash was taken, or it
    // settled as USD before any report), so a later buy of the same size keeps its attribution.
    for(const [k,r] of rows)if(r.state==='filled'&&aged(r.filledAt)){const next={...r,state:'none',reason:'settled by age without a KIS report'};this.put(account,k,next);rows.set(k,{key:k,...next});}
    // S3a-3: a group whose Korean payment was read (kr-paid) but whose report KIS never took away by an amount it could be
    // matched to, past the same age rule, is settled: booked, with no flow and no line. If KIS still reports it, that
    // amount is then unattributed (provisional), like any report no tracked buy explains.
    for(const [k,r] of rows)if(r.state==='kr-paid'&&aged(Number.isFinite(r.filledAt)?r.filledAt:r.reportedAt)){const next={...r,state:'booked',via:'age',reason:'settled by age after its Korean payment',settledAt:now};this.put(account,k,next);rows.set(k,{key:k,...next});}
    const meta={...(m??{explainedKR:0,explainedUS:0,provisionalKRW:0}),startedAt:m?.startedAt??now};
    // S3a (G1): the readings before this one, for the legs' windows (book): the U.S. figure's (the previous U.S. reading)
    // and the Korean figure's (the later of the previous U.S. and Korean readings); none at the first reading.
    const prevUS=Number.isFinite(m?.usAt)?m.usAt:null,krAfter=prevUS==null?null:Math.max(prevUS,Number.isFinite(m?.kr?.at)?m.kr.at:-Infinity),window={US:prevUS,KR:krAfter};
    const prevR=m?m.reportedKRW??0:0;let dR=R-prevR;
    // Found in live use, the upgrade step: until then R was KIS's unsettled buys less its unsettled sales, so a
    // reported buy beside a larger sale read as a report falling to 0. Where that fall matched the buy's group the group was
    // taken as settled by KIS before its payment (awaiting-krw); where it did not (sales reported in parts) the group stayed
    // reported and only the meta's R fell. At the first reading under the full amount (no rule mark yet), a rise in R is
    // first matched to awaiting groups nothing has paid: each is restored to its reported state, with no booking, flow or
    // line; what is left is a rise as usual. Groups still reported need nothing: they already count in the split.
    if(m&&m.rule!=='gross'&&dR>0){const stale=[...rows.values()].filter(r=>r.state==='awaiting-krw'&&!r.lateDebit&&!(Number(r.paidUSD)>0.005)&&Number(r.reportedKRW)>0);
      const set=uniqueSet(stale,dR,r=>r.reportedKRW)??(stale.length&&Math.abs(stale.reduce((n,r)=>n+r.reportedKRW,0)-dR)<=BAND*dR?stale:null);
      if(set){for(const r of set){const {paidUSD:_p,shortfallUSD,fx:_f,settledAt:_s,window:_w,deferred,zeroSettled:_z,...kept}=r;const next={...kept,state:'us'};delete next.key;
          this.put(account,r.key,next);rows.set(r.key,{key:r.key,...next});if(!deferred)meta.explainedUS-=Number(shortfallUSD)||0;dR-=r.reportedKRW;}
        if(Math.abs(dR)<=BAND*R)dR=0;}}
    // The U.S. cash change since the previous reading less the fills seen meanwhile: what the settlement itself took.
    const prevFx=m?.effects??{},fillMove=Object.entries(effects).reduce((n,[id,e])=>n+e-(prevFx[id]??0),0);
    const cashMove=m?cash+pending-(m.cash??0)-(m.pending??0)-fillMove:0;
    let live=[...rows.values()];let event=false;
    // A set of filled buys KIS reports at KRW becomes a group (a report in this reading, or an earlier one matched now).
    // usMoney: the U.S. cash and pending proceeds to pay it from.
    const report=(set,KRW,usMoney,extra={})=>{const key=keyOf(set.flatMap(r=>r.orders)),total=usd(set.reduce((n,r)=>n+r.usd,0));for(const r of set)this.db.prepare('DELETE FROM funding_transfers WHERE account=? AND key=?').run(account,r.key);
        // K1 step: the U.S. money this set can use, USD first (KIS settles by trade date and takes U.S. cash first): cash and
        // pending proceeds less what settles before or with it: the U.S. parts of the groups reported earlier, the awaiting
        // shortfalls, the U.S.-owed provisional parts, and the buys in flight no group holds filled no later than the set's
        // latest fill. Not its own pieces, and not buys filled after it. u of it is owed in the U.S.; the rest s is KRW.
        const fills=set.map(r=>r.filledAt).filter(Number.isFinite),latest=fills.length?Math.max(...fills):Infinity;
        const inflight=live.filter(r=>r.state==='filled'&&!set.includes(r)&&r.orders.some(id=>openOrderIds.has(id))&&!(Number.isFinite(r.filledAt)&&r.filledAt>latest)).reduce((n,r)=>n+r.usd,0);
        const claims=inflight+live.filter(r=>!set.includes(r)).reduce((n,r)=>n+(r.state==='us'?r.usd:REPORTED.has(r.state)?usPart(r):r.state==='awaiting-krw'&&!r.deferred?(r.shortfallUSD??0):0),0)+(meta.provOwedUS??[]).reduce((n,e)=>n+(e.usd??0),0);
        // The KRW part is what is left of KIS's KRW after the U.S. part at this reading's rate; within the band of KIS's
        // amount it is all U.S. (as before: a batch's own band is not a KRW part).
        const money=usMoney-claims,u=usd(Math.min(total,Math.max(0,money))),kr=won(KRW-u*fx),s=usd(kr/fx);
        if(u>0.005&&kr>BAND*KRW){// K1 step: part U.S., part KRW. The pair is for the KRW part only, at KIS's KRW.
          const filled=set.map(r=>r.filledAt).filter(Number.isFinite),usShare=(KRW-kr)/KRW;
          this.put(account,key,{state:'krw',orders:set.flatMap(r=>r.orders).sort(),usd:total,usShare,usOwedUSD:u,krUSD:s,krBookedKRW:kr,reportedKRW:KRW,reportedAt:now,via:'report',...extra,...(filled.length?{filledAt:Math.min(...filled)}:{})});
          this.book(account,key,'out',{market:'KR',amount:-kr,day,at:now,after:window.KR,note:'Transfer between markets: KRW paying the part of a U.S. buy U.S. money cannot pay (KIS reported it awaiting settlement).'});
          this.book(account,key,'in',{market:'US',amount:s,day,at:now,after:window.US,note:'Transfer between markets: into the U.S. account, paying part of a U.S. buy with KRW.'});
          meta.explainedKR-=kr;meta.explainedUS+=s;}
        else if(money<=0.005){// K1: nothing in U.S. money could pay it: all of it is KRW.
          // S3a-2: the group keeps its earliest fill time, for the guard on its Korean payment (readKR).
          const filled=set.map(r=>r.filledAt).filter(Number.isFinite);
          this.put(account,key,{state:'krw',orders:set.flatMap(r=>r.orders).sort(),usd:total,reportedKRW:KRW,reportedAt:now,via:'report',...extra,...(filled.length?{filledAt:Math.min(...filled)}:{})});
          this.book(account,key,'out',{market:'KR',amount:-KRW,day,at:now,after:window.KR,note:'Transfer between markets: KRW paying a U.S. buy (KIS reported it awaiting settlement; no U.S. cash could pay it).'});
          this.book(account,key,'in',{market:'US',amount:total,day,at:now,after:window.US,note:'Transfer between markets: into the U.S. account, paying a U.S. buy with KRW.'});
          meta.explainedKR-=KRW;meta.explainedUS+=total;}
        else this.put(account,key,{state:'us',orders:set.flatMap(r=>r.orders).sort(),usd:total,reportedKRW:KRW,reportedAt:now,...extra});};
    // V1: an earlier report the tracker matched to its buys. Its KRW is taken from the provisional amount: all of that when
    // the two agree within the band (KIS revalues it daily), else the report's own. What cannot be taken stays provisional.
    // Each order at all it has filled (its row keeps the part first listed). At a fall (the matched report's reading was
    // missed, say after a restart) the money is the last reading's, before KIS took its payment.
    let provisional0=Math.max(0,m?.provisionalKRW??0);
    if(m&&fx>0)for(const a of attached){const ids=[...new Set((a.orders??[]).map(String))],set=live.filter(r=>r.state==='filled'&&r.orders.every(id=>ids.includes(id)));
      if(!ids.length||set.flatMap(r=>r.orders).length!==ids.length)continue;
      const krw=Math.abs(provisional0-a.krw)<=BAND*a.krw?provisional0:provisional0>a.krw?won(a.krw):0;for(const r of set){const o=buys.find(o=>String(o.id)===r.orders[0]);if(o)r.usd=usd(netUSD(o));}
      if(!(krw>0)||Math.abs(set.reduce((n,r)=>n+r.usd,0)*fx-krw)>BAND*krw)continue;
      report(set,krw,dR<0?(m.cash??0)+(m.pending??0):cash+pending,{early:true});provisional0-=krw;meta.attributedKRW=(meta.attributedKRW??0)+krw;live=this.rows(account);rows.clear();for(const r of live)rows.set(r.key,r);}
    // M-1.6c2: KIS's late debit of a deferred group (its report gone, U.S. cash still holding it): a U.S. cash fall
    // within the band of its shortfall, oldest first. Booked by usd; what it took is not a settlement payment again below.
    let lateDebit=0,groupsCash=0;
    // P1 (C1): a U.S.-owed part of settled provisional KRW ends at the U.S. cash fall that fits it (USD first), oldest first,
    // or after one U.S. business day.
    {const owed=(meta.provOwedUS??[]).slice().sort((a,b)=>a.at-b.at),fall=-(cashMove+lateDebit);
      const paid=fall>0.005?(owed.find(e=>Math.abs(fall-e.usd)<=BAND*e.usd)?[owed.find(e=>Math.abs(fall-e.usd)<=BAND*e.usd)]:oldestPrefix(owed.map(e=>({...e,reportedAt:e.at})),fall,e=>e.usd)):null;
      if(paid){const ats=new Set(paid.map(e=>e.at+':'+e.usd));meta.provOwedUS=(meta.provOwedUS??[]).filter(e=>!ats.has(e.at+':'+e.usd));lateDebit+=paid.reduce((n,e)=>n+e.usd,0);event=true;}
      meta.provOwedUS=(meta.provOwedUS??[]).filter(e=>!B.agedOut('US',{fillAt:e.at,now,n:1}).aged);}
    // F-d3: any group awaiting a KRW shortfall, deferred or not (KIS's report gone with U.S. cash still able to pay it).
    // A group that was not deferred had its shortfall explained as a U.S. rise at the report's fall: the debit takes it back.
    // M-1.6d (R5 600 seeds): KIS debits a batch's parts in one U.S. cash fall: when no single group fits it, the oldest-
    // first prefix of the awaiting groups that does (T1's rule) is debited together, each for its shortfall.
    {const waiting=live.filter(x=>x.state==='awaiting-krw'),fall=-cashMove;
      if(waiting.length>1&&fall>0&&!waiting.some(r=>Math.abs(fall-r.shortfallUSD)<=BAND*r.shortfallUSD)){const set=oldestPrefix(waiting.map(r=>({...r,reportedAt:r.settledAt})),fall,r=>r.shortfallUSD);
        if(set)for(const r of set){const x=r.shortfallUSD;lateDebit+=x;event=true;const next={...rows.get(r.key),state:'booked',paidUSD:usd((r.paidUSD??0)+x),settledAt:now,via:'usd',lateDebit:true};delete next.deferred;delete next.reportedAt_;if(!r.deferred)meta.explainedUS-=x;this.put(account,r.key,next);rows.set(r.key,{key:r.key,...next});}}}
    live=[...rows.values()];
    // K1 step: KIS may debit a mixed buy whole, taking U.S. cash below zero, and credit the exchange of its KRW part a
    // reading later (W6). A U.S. part awaiting its debit is then paid by its own amount out of that fall; the
    // rest is the KRW part's (its exchange).
    for(const r of live.filter(x=>x.state==='awaiting-krw').sort((a,b)=>a.settledAt-b.settledAt)){const fall0=-(cashMove+lateDebit),fall=r.splitOf&&cash< -0.01&&fall0>r.shortfallUSD?r.shortfallUSD:fall0;
      if(fall>0&&Math.abs(fall-r.shortfallUSD)<=BAND*r.shortfallUSD){lateDebit+=fall;event=true;const next={...r,state:'booked',paidUSD:usd((r.paidUSD??0)+fall),settledAt:now,via:'usd',lateDebit:true};delete next.deferred;if(!r.deferred)meta.explainedUS-=fall;this.put(account,r.key,next);rows.set(r.key,{key:r.key,...next});}
      // Smaller, with U.S. cash exhausted after it: KIS took the USD there was and exchanges the rest; the shortfall the
      // Korean exchange must match is what is left.
      else if(fall>0.005&&fall<r.shortfallUSD&&cash<=0.01){lateDebit+=fall;event=true;const next={...r,paidUSD:usd((r.paidUSD??0)+fall),shortfallUSD:usd(r.shortfallUSD-fall),settledAt:now};if(!r.deferred)meta.explainedUS-=fall;this.put(account,r.key,next);rows.set(r.key,{key:r.key,...next});}}
    live=[...rows.values()];
    // One set of groups KIS settled in this reading, with the U.S. cash it took (shared by amount): returns the cash used.
    // USD first (as F-d4 in the tracker): KIS takes all the U.S. cash it can, so a fall smaller than the set's amount with
    // U.S. cash left after it is not KIS's debit (a withdrawal, say): it pays nothing, and the set waits for the debit.
    const settle=(set,paid)=>{event=true;const total=set.reduce((n,r)=>n+r.usd,0),usable=paid>=total*(1-BAND)||cash<=0.01?paid:0,Y=usd(Math.min(total,usable));
      const one=(r,y)=>{
        if(r.state==='us'){const S=usd(r.usd-y);
          // The U.S. side settled: its obligation left, the cash it took left; what stays is the shortfall.
          // F-d3: a residue within the band of the group's amount while U.S. cash could still pay it is the batch's own band (a
          // set booked within 5% of KIS's part), not a KRW shortfall: settled in USD. A real shortfall leaves U.S. cash exhausted.
          if(S<=0.005||S<=BAND*r.usd&&cash>=S)this.put(account,r.key,{...r,state:'booked',paidUSD:y,settledAt:now,via:'usd',...(S>0.005?{bandResidueUSD:S}:{})});
          // M-1.6c2: explained only when the tracker closed its pieces in this reading (as for one buy: the unique
          // reported fall). A batch over the tracker's bound keeps its pieces until their payment (zero-report): then
          // the U.S. basis has not moved, and the group is deferred: a later U.S. cash fall that fits it is KIS's
          // late debit (booked by usd), the Korean exchange is booked as usual.
          else{const deferred=r.orders.some(id=>openOrderIds.has(String(id)));this.put(account,r.key,{...r,state:'awaiting-krw',paidUSD:y,shortfallUSD:S,fx,settledAt:now,window,...(deferred?{deferred:true}:{})});if(!deferred)meta.explainedUS+=S;}}
        else if(r.state==='kr-paid'){// S3a-2: its Korean payment was read before this U.S. reading.
          if(y>0.005)this.unmatched(account,{...r,paidUSD:y,settledAt:now},'KIS took U.S. cash for it after its KRW payment was seen',now);
          else this.put(account,r.key,{...r,state:'booked',settledAt:now,via:'krw'});}
        else{// K1 at the report; settled now.
          if(y>0.005&&r.reportedKRW-y*(fx??0)<=BAND*r.reportedKRW){// F1: KIS paid the whole buy in USD after all: the full reversal, now.
            this.book(account,r.key,'reversal-out',{market:'US',amount:-y,day,at:now,after:window.US,note:'Transfer between markets reversed: KIS paid this U.S. buy in USD.'});
            this.book(account,r.key,'reversal-in',{market:'KR',amount:r.reportedKRW,day,at:now,after:window.KR,note:'Transfer between markets reversed: KRW not taken for this U.S. buy.'});
            this.put(account,r.key,{...r,state:'booked',paidUSD:y,settledAt:now,via:'reversal'});meta.explainedUS-=y;meta.explainedKR+=r.reportedKRW;}
          // Part USD: the U.S. leg back now, where U.S. cash fell (S3a-2; it was booked at the Korean reading); the KRW
          // part waits for the Korean exchange.
          else if(y>0.005){this.book(account,r.key,'reversal-out',{market:'US',amount:-y,day,at:now,after:window.US,note:'Transfer between markets reversed in part: KIS paid part of this U.S. buy in USD.'});
            this.put(account,r.key,{...r,state:'awaiting-reversal',paidUSD:y,fx,settledAt:now,window});meta.explainedUS-=y;}
          // All KRW: settled by KIS; the KRW stays deducted until the Korean cash fall is read (S3a-2).
          else this.put(account,r.key,{...r,state:'awaiting-kr',settledAt:now});}};
      for(const r of set){const share=total>0?r.usd/total:0,y=usd(Y*share);
        if(Number.isFinite(r.usShare)&&REPORTED.has(r.state)){// K1 step: the U.S. part takes the USD first.
          const u=usd(usPart(r)),yu=usd(Math.min(y,u)),usRow={key:r.key+'#us',state:'us',orders:[...r.orders],usd:u,reportedKRW:won(usPartKRW(r)),reportedAt:r.reportedAt,...(Number.isFinite(r.filledAt)?{filledAt:r.filledAt}:{}),splitOf:r.key};
          const krRow={...r,usd:usd(r.krUSD??(r.usd-u)),reportedKRW:won(krPartKRW(r)),usPartKey:usRow.key};delete krRow.usShare;delete krRow.usOwedUSD;delete krRow.krUSD;
          this.put(account,usRow.key,usRow);this.put(account,r.key,krRow);one(usRow,yu);one(krRow,usd(y-yu));}
        else one(r,y);}
      return Y;};
    // Same-reading netting (m1/netting-design.md, cleared with C1-C3): KIS reports one figure, so when one trade date
    // settles and the next is reported in the same reading, R moves by the net, dR = N - S. When dR fits neither a new report
    // nor a settlement of its own, the settlement's evidence names S: the one oldest-first prefix of the groups due (their
    // trade date settled) whose U.S. part this reading's U.S. cash fall pays (USD first: within the band, or all of the cash), and whose remainder N is a new report a set of buys fits. S settles
    // as any settlement; N is booked as any report. Several such prefixes, or none: nothing is split (today's handling,
    // never a gain). A cash fall the prefix does not explain (a withdrawal) splits nothing. For a rise the split is tried
    // first: it needs two fits (a due prefix the cash fall pays, and a remainder new buys fit), a plain report one, so a
    // buy that happens to fit the net is not taken for a report (a KRW group's settlement moves no U.S. cash, so there may
    // be no other evidence: seed 52); a fall is split only when no settlement of whole groups fits it. The new report may
    // take any filled buy, in flight or not: the net amount hid the rise that would have
    // resolved or flagged them. Not at KIS's zero (T2 settles every group then). The design's deferral (keeping the base
    // for a Korean business day) is left out: no profile needed it, and it would hold an unattributed report's KRW out of
    // the split meanwhile. The split is also read by the settlement tracker first (peekNet), so both use one rule. KIS's debit
    // below zero in such a reading is held (settlement-check.cjs usDebit), so the reading after it shows the payment.
    let netted=false;delete meta.lastNet;
    if(m&&fx>0&&dR!==0&&R>0&&!event&&lateDebit===0){const dueUS=r=>B.agedOut('US',{fillAt:Number.isFinite(r.filledAt)?r.filledAt:r.reportedAt,now,n:1}).aged;
      const due=live.filter(r=>REPORTED.has(r.state)&&dueUS(r)).sort((a,b)=>(a.reportedAt??0)-(b.reportedAt??0)||(a.filledAt??0)-(b.filledAt??0));
      if(due.length){const c=Math.max(0,-cashMove),groups=live.filter(r=>REPORTED.has(r.state));
        // A fall KIS's settlement of whole groups explains is settled as before. A batch's part fitting it (splitBatch) is
        // weaker than a split, which needs two fits (a due prefix the cash fall pays, and a remainder new buys fit): the split
        // is tried first, and the part only when none fits.
        const plain=dR<0&&Boolean(uniqueSet(groups,-dR,r=>r.reportedKRW)??oldestPrefix(groups,-dR,r=>r.reportedKRW));
        const fitsNew=x=>Boolean(uniqueSet(live.filter(r=>r.state==='filled'&&!r.orders.some(id=>openOrderIds.has(id))),x,r=>r.usd*fx)??batchSet(live.filter(r=>r.state==='filled'),x,r=>r.usd*fx));
        if(!plain){const fits=[];let owed=0,S=0;
          for(let i=0;i<due.length;i++){const r=due[i];owed+=r.state==='us'?r.usd:usPart(r);S+=r.reportedKRW;
            const paysUS=owed<=0.005?c<=0.005:Math.abs(c-owed)<=BAND*owed||c<owed&&c>0.005&&cash<=0.01;
            if(!paysUS)continue;let N=dR+S;if(N< -DETECT_FLOOR)continue;if(Math.abs(N)<=DETECT_FLOOR)N=0;if(N>0&&!fitsNew(N))continue;fits.push({set:due.slice(0,i+1),N});}
          if(fits.length===1){meta.lastNet={settledKRW:won(fits[0].set.reduce((n,r)=>n+r.reportedKRW,0)),newKRW:won(fits[0].N),at:now};groupsCash+=settle(fits[0].set,c);dR=fits[0].N;netted=true;live=this.rows(account);}}}}
    if(dR>0){const cands=live.filter(r=>r.state==='filled'&&!r.orders.some(id=>openOrderIds.has(id)));
      // M-1.6c1 (Alt 3): a batch may also take buys still in flight that the tracker flags as possibly reported (over its
      // bound it settles none of them); the valuation then counts their obligation once, through the group (coverage).
      const batchCands=live.filter(r=>r.state==='filled'&&(netted||!r.orders.some(id=>openOrderIds.has(id)&&!reportedOpenIds.has(id))));
      const unique=fx>0?uniqueSet(cands,dR,r=>r.usd*fx):null,batch=!unique&&fx>0?batchSet(batchCands,dR,r=>r.usd*fx):null,set=unique??batch;
      // A batch keeps each order's USD and fill time (parts), so a settlement in parts can be split from it (M-1.6b).
      const extra=batch?{via:'batch',parts:batch.flatMap(r=>r.orders.map(id=>({id,usd:r.usd/r.orders.length,filledAt:r.filledAt??null})))}:{};
      if(set){event=true;report(set,dR,cash+pending,extra);}
}
    else if(dR<0){const F=-dR,groups=live.filter(r=>REPORTED.has(r.state));const set=uniqueSet(groups,F,r=>r.reportedKRW)??oldestPrefix(groups,F,r=>r.reportedKRW)??this.splitBatch(account,groups,F);
      const paid0=Math.max(0,-(cashMove+lateDebit)),used=set?settle(set,paid0):0;groupsCash+=used;
      // M-1.6d T2 (the recorder's own zero): KIS's reported buys fell to a 0 it returned (its unsettled block present), in an
      // accepted reading (the caller feeds only completed readings), from a positive total: every group still in a reported
      // state has settled, whether or not a set matched the fall (equal amounts, reports it could not attribute). Each settles
      // as above, with the reading's U.S. cash the matched set did not take. A K1 group moved to awaiting-kr this way is
      // deducted in Korea from then on (F-d1) until its Korean cash fall is read, or it expires unmatched.
      const unsettled=us.unsettled&&typeof us.unsettled==='object'&&!Array.isArray(us.unsettled)?us.unsettled:null;
      if(unsettled&&typeof unsettled.buyKRW==='number'&&unsettled.buyKRW===0&&!us.settlementHeld&&!us.settlementProvisional&&prevR>0){
        const rest=this.rows(account).filter(r=>REPORTED.has(r.state)).sort((a,b)=>(a.reportedAt??0)-(b.reportedAt??0));
        if(rest.length){groupsCash+=settle(rest,Math.max(0,paid0-used));for(const r of rest)this.put(account,r.key,{...this.rows(account).find(x=>x.key===r.key),zeroSettled:now});}}}
    // M4: every won KIS reports is a group's (U.S. obligation or Korean deduction) or provisional: the reported amount
    // no tracked buy explains (purchases outside the app, or a report the rule could not attribute).
    // KIS revalues the KRW it reports at each day's rate: with no buy reported or settled in this reading, a change within
    // the band rescales the groups and the provisional amount together, so the split keeps summing to what KIS reports.
    let groups=this.rows(account).filter(r=>REPORTED.has(r.state));const before=groups.reduce((n,r)=>n+r.reportedKRW,0)+provisional0;
    let rescaled=false;
    if(!event&&dR!==0&&before>0&&R>0&&Math.abs(R-before)<=BAND*before){rescaled=true;const k=R/before;for(const r of groups)this.put(account,r.key,{...r,reportedKRW:won(r.reportedKRW*k)});groups=this.rows(account).filter(r=>REPORTED.has(r.state));}
    const tracked=groups.reduce((n,r)=>n+r.reportedKRW,0);meta.provisionalKRW=Math.max(0,R-tracked);
    // P1 (planner-cleared, m1/p1-design.md): provisional KRW KIS settled in this reading (its total fell, no revaluation) and
    // U.S. cash did not pay (USD first: z, the fall the groups did not take). By USD first again (C1), the part U.S. cash
    // still holds is owed in the U.S. (KIS has not finished taking USD); the rest is Korean, deducted until its fall.
    {const dP=provisional0-meta.provisionalKRW;
      if(m&&dR<0&&!rescaled&&dP>0&&fx>0){const z=Math.max(0,-(cashMove+lateDebit)-groupsCash),k=Math.max(0,dP-z*fx);
        // F1 (planner): the U.S. money that can still pay it is K1's (cash + pending less the in-flight buys and the 'us'
        // groups), less what earlier U.S.-owed parts and awaiting shortfalls already claim; the rest is Korean.
        const claims=Math.max(0,Number(openBuysUSD)||0)+this.rows(account).reduce((n,r)=>n+(r.state==='us'?r.usd:REPORTED.has(r.state)?usPart(r):r.state==='awaiting-krw'&&!r.deferred?(r.shortfallUSD??0):0),0)+(meta.provOwedUS??[]).reduce((n,e)=>n+(e.usd??0),0);
        const money=Math.max(0,cash+pending-claims);
        if(k>=PROV_MIN){const owedUS=cash>0.01?Math.min(k/fx,money):0,kr=won(k-owedUS*fx);
          if(owedUS>0.005)meta.provOwedUS=[...(meta.provOwedUS??[]),{usd:usd(owedUS),at:now}];
          if(kr>=PROV_MIN)meta.provSettled=[...(meta.provSettled??[]),{krw:kr,at:now,fx}];}}}
    // Exchange evidence (found in live use; awaiting-kr-design.md): a K1 group KIS settled is marked exchanged from KIS's
    // exchange in its stored U.S. readings (exchangeScan), and booked at the next Korean reading (readKR).
    if(this.rows(account).some(r=>r.state==='awaiting-kr'))this.exchangeScan(account,meta,{readings:this.storedReadings(account),krReadAt:meta.kr?.readAt??null,catchUp:false});
    Object.assign(meta,{reportedKRW:R,cash,pending,effects,usAt:now,rule:'gross'});this.put(account,'#meta',meta);return this.current(account);}
  // Exchange evidence (found in live use; artifacts/reviews/2026-12-02-agent-review/awaiting-kr-design.md). KIS settles a K1
  // group (all KRW) from the USD deposit, which goes negative by the group's dollars, and then exchanges won to cover it:
  // in one U.S. reading the USD deposit rises by exactly those dollars back from below zero, and the account's won deposit
  // (the U.S. reading's summary tot_dncl_amt, the same figure as the Korean dnca_tot_amt) falls by F, a little more than the
  // group's reported KRW R: KIS's FX spread over the first published rate, seen at 0.77%; EXCHANGE_BAND 1.5% leaves room
  // for another rate, and F below R is never taken. S3a-2 waits for a Korean D+2 fall between two Korean readings instead,
  // which a deposit or other rise in the same interval hides: the group then stayed awaiting-kr, deducted a second time from
  // the Korean value, and expired into nothing booked. The readings mid-settlement (USD below zero) never reach readUS (a
  // provisional reading), so the evidence is read from the stored KIS readings (broker_balances, changed readings only).
  // Strict: the pair is two consecutive stored U.S. readings of this account at most PAIR_MAX_MS apart (in the case found,
  // the USD stayed below zero six minutes), the later one after the group's report and before it ages three Korean
  // business days by date (KIS reports a buy's won in the U.S. evening session, which opens at 23:30 KST, 22:30 in summer,
  // so a report read before Korean midnight is dated a day early, and KIS may exchange on the second Korean morning after
  // it: Mon 23:36 to Wed morning, Fri 23:36 to Tue; the pair, the amount and the band keep the match strict); no Korean
  // reading inside the pair (it may hold the fall:
  // the stored Korean readings show only those that changed, and the recorder's last Korean read time, meta.kr.readAt,
  // shows the latest read whether or not it changed; an unchanged read inside the pair cannot hold the fall); one set of
  // groups only (USD sum exact to $0.01, the USD before at or below minus that sum, F within [R, R x 1.015]). Every
  // fitting pair in the readings is taken (several groups settled the same morning), each group once. Anything else marks
  // nothing and the group goes on as before.
  // Marked: state 'exchanged' with exchange {F, at}. It is still deducted from the Korean value (UNPAID, as awaiting-kr) and
  // nothing is released to the detector: the Korean value rests on the last Korean cash reading, which does not show the
  // fall yet. The first Korean reading after the exchange books it (readKR): booked/krw, the kr-adjust leg R - F for every
  // group (the transfer then totals what KIS exchanged; KIS's spread is not a loss), R - F added to explainedKR, and the
  // falls of all groups booked there taken off the fall S3a-2 may still match. So the value moves once, at that reading, by
  // the Korean cash change alone, and the detector sees only what is not the payment (in the case found: the deposit).
  // catchUp (at start) also takes unmatched groups with nothing booked; when a Korean reading after the exchange is already
  // stored or known, the group is booked at once (the fall is behind): an awaiting-kr group's deduction ends now (its R to
  // explainedKR, as the next compare sees it end), an unmatched one's already ended (explainedKR untouched).
  exchangeScan(account,meta,{readings,krReadAt=null,catchUp}){
    let groups=this.rows(account).filter(r=>(r.state==='awaiting-kr'||catchUp&&r.state==='unmatched'&&!r.krPaidAt)&&!(r.paidUSD>0)&&!Number.isFinite(r.usShare)&&r.usd>0&&r.reportedKRW>0);if(!groups.length||!readings?.length)return [];
    const us=readings.filter(x=>x.market==='US'&&[x.cash,x.dncl].every(Number.isFinite)).sort((a,b)=>a.at-b.at),kr=readings.filter(x=>x.market==='KR').map(x=>x.at).concat(Number.isFinite(krReadAt)?[krReadAt]:[]);
    const note=(key,text)=>{if((meta.exchangeNoted??[]).includes(key))return;meta.exchangeNoted=[...(meta.exchangeNoted??[]),key].slice(-20);try{this.log?.('U.S. buy funding not matched',text);}catch{}};
    const done=[];
    for(let i=1;i<us.length&&groups.length;i++){const a=us[i-1],b=us[i],dUSD=usd(b.cash-a.cash),F=won(a.dncl-b.dncl);if(!(dUSD>0.005)||!(F>0)||!(a.cash<0)||b.at-a.at>PAIR_MAX_MS)continue;
      const open=groups.filter(r=>{const rep=r.reportedAt??r.filledAt;return Number.isFinite(rep)&&rep<=b.at&&!B.agedOut('KR',{fillAt:rep,now:b.at,n:3}).aged;}).slice(0,MAX_SET);if(!open.length)continue;
      const sets=[];for(let mask=1;mask<1<<open.length;mask++){const s=open.filter((_,k)=>mask&1<<k);const u=usd(s.reduce((n,r)=>n+r.usd,0)),R=won(s.reduce((n,r)=>n+r.reportedKRW,0));
        if(Math.abs(u-dUSD)<=0.01&&a.cash<=-u+0.01)sets.push({s,R,inBand:F>=R&&F<=R*(1+EXCHANGE_BAND)});}
      if(!sets.length)continue;const fits=sets.filter(x=>x.inBand),tag=`${b.at}`;
      if(fits.length>1){note('ambiguous:'+tag,`KIS exchanged ₩${F.toLocaleString('en-US')} for $${dUSD.toFixed(2)}, which fits more than one awaiting U.S. buy; none is booked from it.`);continue;}
      if(!fits.length){note('band:'+tag,`KIS exchanged ₩${F.toLocaleString('en-US')} for $${dUSD.toFixed(2)}, outside 0 to 1.5% above the won the app expected; nothing is booked from it.`);continue;}
      if(kr.some(t=>t>a.at&&t<=b.at)){note('inside:'+tag,`KIS exchanged ₩${F.toLocaleString('en-US')} for $${dUSD.toFixed(2)}, but a Korean reading came in between, so it is not taken from this pair.`);continue;}
      const {s,R}=fits[0],krAfter=kr.some(t=>t>b.at);
      // KIS's F split by each group's reported won; the last takes the rounding, so the parts total F exactly.
      let given=0;for(const [k,r] of s.entries()){const f=k===s.length-1?F-given:won(F*r.reportedKRW/R);given+=f;const ex={F:f,at:b.at,evidence:catchUp?'us-exchange (catch-up)':'us-exchange'},prior=r.state==='unmatched'?{unmatchedThen:{expiredAt:r.expiredAt,reason:r.reason}}:{};
        if(krAfter)this.bookExchanged(account,meta,{...r,...prior,exchange:ex},{released:r.state==='awaiting-kr'});
        else this.put(account,r.key,{...r,...prior,state:'exchanged',exchange:ex});}
      try{this.log?.('U.S. buy funding',`${s.flatMap(r=>r.orders??[]).join('+')}: KIS exchanged ₩${F.toLocaleString('en-US')} for $${dUSD.toFixed(2)} to pay ${s.length>1?'these U.S. buys':'this U.S. buy'} (seen in the U.S. balance${catchUp?', from the stored readings':''}); ${krAfter?'the Korean value no longer deducts it':'booked at the next Korean reading'}.`);}catch{}
      done.push({keys:s.map(r=>r.key),F,R,at:b.at});const used=new Set(s.map(r=>r.key));groups=groups.filter(r=>!used.has(r.key));}
    return done;}
  // Books an exchanged group: booked/krw at its exchange, the kr-adjust leg R - F (KIS's won, not the reported won), and
  // what the detector leaves out: R - F when the Korean reading shows the fall now (readKR), or R alone when the fall is
  // behind and the deduction ends now (catch-up, awaiting-kr), or nothing when it already ended (catch-up, unmatched).
  bookExchanged(account,m,r,{released=false,fallNow=false}={}){const R=won(krPartKRW(r)),F=r.exchange.F,day=seoulDate(r.exchange.at);
    const {exchange,...rest}=r;this.put(account,r.key,{...rest,state:'booked',via:'krw',krPaidAt:exchange.at,exchangedKRW:F,evidence:exchange.evidence});
    this.settleLegs(account,r.key,F,{day,at:exchange.at});
    m.explainedKR=(m.explainedKR??0)+(fallNow?won(R-F):released?R:0);return F;}
  // The sum of a group's Korean transfer legs as booked (its own flows); null without the performance record or when the
  // group has no Korean leg at all (stored by a version that booked none: there is nothing to bring to KIS's figure).
  krLegs(account,key,{except=null}={}){if(!this.performance)return null;const p='funding:'+key+':';
    const legs=this.performance.flows(account).filter(x=>typeof x.id==='string'&&x.id.startsWith(p)&&x.market==='KR'&&x.id!==except);return legs.length?won(legs.reduce((n,x)=>n+x.amount,0)):null;}
  // kr-adjust (kr-adjust-note.md): the leg that brings a group's Korean legs to exactly -F, KIS's won for it; nothing when
  // they are within ₩1. The sentence names the won booked before it.
  settleLegs(account,key,F,{day,at,after=null}){const B=this.krLegs(account,key);if(B==null)return 0;const d=won(-F-B);if(Math.abs(d)<=1)return 0;
    this.book(account,key,'kr-adjust',{market:'KR',amount:d,day,at,after,note:`Transfer between markets: KIS took ₩${won(F).toLocaleString('en-US')} for the KRW of a U.S. buy, not the ₩${(-B).toLocaleString('en-US')} booked for it before.`});return d;}
  // One-time repair at start (kr-adjust-note.md; the planner's route (a)): a group booked paid with KIS's won known (an
  // exchange, exchangedKRW; or the fall it was paid by, paidKRW) whose Korean legs do not total it is corrected: its
  // kr-adjust leg is replaced (same id, same day) by the one that does. 1.6.4 computed that leg from the re-rated reportedKRW,
  // with the wrong sign. Groups booked before KIS's won was kept on the row are left as they are (nothing to correct from).
  // Flows only, in the recorder's transaction; idempotent; one System line per group; nothing written when all agree.
  repairAdjusts(account){return this.tx(()=>{const out=[];if(!this.performance)return out;
    for(const r of this.rows(account)){if(!['booked','kr-paid'].includes(r.state))continue;const F=Number.isFinite(r.exchangedKRW)&&String(r.evidence??'').startsWith('us-exchange')?r.exchangedKRW:Number.isFinite(r.paidKRW)?r.paidKRW:null;if(F==null)continue;
      const id='funding:'+r.key+':kr-adjust',leg=this.performance.flows(account).find(x=>x.id===id),A=leg?leg.amount:0,others=this.krLegs(account,r.key,{except:id});if(others==null)continue;const want=won(-F-others);
      if(Math.abs(want-A)<=1)continue;const day=leg?.day??seoulDate(r.krPaidAt??this.clock());if(leg)this.performance.removeFlow(account,id);
      if(Math.abs(want)>1)this.book(account,r.key,'kr-adjust',{market:'KR',amount:want,day,at:leg?.occurredBy??r.krPaidAt??this.clock(),note:`Transfer between markets: KIS took ₩${won(F).toLocaleString('en-US')} for the KRW of a U.S. buy, not the ₩${(-others).toLocaleString('en-US')} booked for it before.`});
      out.push({key:r.key,day,from:A,to:Math.abs(want)>1?want:0});
      try{this.log?.('U.S. buy funding corrected',`${(r.orders??[]).join('+')}: the transfer adjustment for this U.S. buy on ${day} was ₩${A.toLocaleString('en-US')} and is now ₩${(Math.abs(want)>1?want:0).toLocaleString('en-US')}, so the Korean transfer totals the ₩${won(F).toLocaleString('en-US')} KIS took. Only this transfer record changed; the account value was never affected.`);}catch{}}
    return out;});}
  // The stored KIS readings for exchangeScan, since the oldest waiting group's report (none when the table is absent).
  storedReadings(account){const g=this.rows(account).filter(r=>r.state==='awaiting-kr'||r.state==='unmatched'&&!r.krPaidAt);if(!g.length)return [];
    try{return FundingTransfers.readingsFrom(this.db,account,Math.min(...g.map(r=>r.reportedAt??r.filledAt??r.settledAt??0))-60000);}catch{return [];}}
  // Catch-up at start (awaiting-kr-design.md section 4): the scan over the stored readings for groups still awaiting-kr or
  // unmatched with nothing booked. A group it books leaves those states, so it is never taken twice; an unmatched one it
  // cannot book stays a candidate for a later start (the stored readings may have been incomplete). It writes the
  // recorder's own rows and bookings only; a finished day's value is never rewritten here (that goes through a valuation
  // correction with the user's preview). Nothing to do: nothing is written.
  catchUp(account){return this.tx(()=>{const m=this.meta(account);if(!m)return [];
    const done=this.exchangeScan(account,m,{readings:this.storedReadings(account),krReadAt:m.kr?.readAt??null,catchUp:true});
    if(done.length)this.put(account,'#meta',m);return done;});}
  // Stored readings for exchangeScan: broker_balances rows (only changed readings are stored) since a time, U.S. with its USD
  // deposit and the won deposit, Korean with its time.
  static readingsFrom(db,account,since){return db.prepare('SELECT market,at,payload FROM broker_balances WHERE account=? AND at>=? ORDER BY id').all(account,since).map(r=>{let p=null;try{p=JSON.parse(r.payload);}catch{return null;}
    return r.market==='US'?{market:'US',at:r.at,cash:Number(p?.raw?.usd?.frcr_dncl_amt_2),dncl:Number(p?.raw?.summary?.tot_dncl_amt)}:{market:'KR',at:r.at};}).filter(Boolean);}
  // One Korean reading: the change in D+2 cash less the Korean fills seen meanwhile pays any shortfall awaiting it.
  observeKR(account,input){return this.tx(()=>this.readKR(account,input));}
  readKR(account,{korea,orders=[]}){
    if(typeof account!=='string'||!account||!korea)return this.current(account);
    const now=this.clock(),day=seoulDate(now),settled=Number.isFinite(korea.settledCash)?korea.settledCash:Number(korea.cash);if(!Number.isFinite(settled))return this.current(account);
    const m=this.meta(account)??{explainedKR:0,explainedUS:0,provisionalKRW:0,startedAt:now};const kr=orders.filter(o=>Number(o.filled)>0&&o.market!=='US'&&!String(o.accountKey??'').endsWith(':US'));
    const effects=Object.fromEntries(kr.map(o=>{const n=o?.resultCosts?.netCash;const e=Number.isFinite(n)?n:(o.side==='Buy'?-1:1)*(Number(o.filled)||0)*(Number(o.fillPrice)||0);return [String(o.id),e];}));
    const krReadAt=Number.isFinite(Date.parse(korea?.timestamp))?Date.parse(korea.timestamp):now;
    const prev=m.kr,move=prev?settled-prev.settled-Object.entries(effects).reduce((n,[id,e])=>n+e-(prev.effects?.[id]??0),0):0;
    let left=move<0?-move:0;
    // Exchange evidence: the first Korean reading after an exchange holds its fall (KIS's won deposit already showed it): the
    // exchanged groups are booked here, and their falls are taken off what S3a-2 and P1 may still match, so no fall is used
    // twice (two groups settled the same morning, one Korean reading).
    {let fell=0;for(const r of this.rows(account).filter(x=>x.state==='exchanged'&&x.exchange&&krReadAt>x.exchange.at))fell+=this.bookExchanged(account,m,r,{fallNow:true});left=Math.max(0,left-fell);}
    // S3a (G1): the Korean fall lies between the previous Korean reading and this one; a U.S. leg booked here keeps the
    // window of the U.S. settlement reading that moved the U.S. figure (the row's window, from readUS).
    const prevKR=Number.isFinite(prev?.at)?prev.at:null;
    // One awaiting exchange paid by X of KIS's Korean fall: an awaiting-krw shortfall's pair, or an awaiting-reversal
    // group's reversal legs.
    const pay=(r,X)=>{
        if(r.state==='awaiting-krw'){this.book(account,r.key,'out',{market:'KR',amount:-X,day,at:now,after:prevKR,note:'Transfer between markets: KRW exchanged at settlement for the part of a U.S. buy U.S. cash did not cover.'});
          this.book(account,r.key,'in',{market:'US',amount:r.shortfallUSD,day,at:now,by:r.settledAt,after:r.window?.US,note:'Transfer between markets: into the U.S. account, the exchange paying part of a U.S. buy.'});
          // M-1.6c2: a deferred group's shortfall leaves the U.S. basis now (the settled group covers its pieces), not at
          // its report's fall: explained here.
          {const next={...r,state:'booked',exchangedKRW:X,exchangedAt:now,via:'exchange'};delete next.deferred;this.put(account,r.key,next);}m.explainedKR-=X;if(r.deferred)m.explainedUS+=r.shortfallUSD;}
        else{// The K1 booking took the whole reported KRW; KIS exchanged only X: the rest comes back as a reversal.
          // S3a-2: the reported KRW stayed deducted until now (krwUnpaidKRW), so the Korean loss value moves here only, by
          // + reported - X: the KRW leg's window is the Korean pair. The U.S. leg was booked at the U.S. settlement reading
          // (a group settled by the code before S3a-2 gets it now; a repeat books nothing).
          const back=won(r.reportedKRW-X);
          this.book(account,r.key,'reversal-out',{market:'US',amount:-r.paidUSD,day,at:now,by:r.settledAt,after:r.window?.US,note:'Transfer between markets reversed in part: KIS paid part of this U.S. buy in USD.'});
          this.book(account,r.key,'reversal-in',{market:'KR',amount:back,day,at:now,after:prevKR,note:'Transfer between markets reversed in part: KRW not taken for this U.S. buy.'});
          // The detector saw the deduction end (+reported KRW) at the U.S. reading and the exchange (-X) here: the
          // reversal's KRW (reported - X) is what it must leave out.
          this.put(account,r.key,{...r,state:'booked',exchangedKRW:X,exchangedAt:now,via:'reversal'});m.explainedKR+=back;}};
    // M-3.3 (multi-order, m3-3-design.md, cleared): one Korean fall paying several exchanges KIS made between two Korean
    // readings. When no single awaiting row fits it (nor a split group's two parts, nor a set of K1 groups' Korean
    // payments, which keep their match), the first set by firstSet (fewest, then earliest; at most 8) whose needs total it
    // within the band is paid, each row its share of KIS's fall, the last taking the remainder so the legs total it.
    // A fall paying an exchange together with a K1 group's Korean payment stays unmatched (a stated limit).
    {const needOf=r=>r.state==='awaiting-krw'?r.shortfallUSD*(r.fx??0):r.reportedKRW-(r.paidUSD*(r.fx??0));
      const waiting=this.rows(account).filter(x=>x.state==='awaiting-krw'||x.state==='awaiting-reversal').sort((a,b)=>a.settledAt-b.settledAt);
      const single=waiting.some(r=>{const need=needOf(r);if(!(need>0))return false;if(Math.abs(left-need)<=BAND*need)return true;const p=r.state==='awaiting-krw'&&r.splitOf?this.rows(account).find(x=>x.key===r.splitOf&&x.state==='awaiting-kr'):null;return Boolean(p)&&Math.abs(left-need-krPartKRW(p))<=BAND*(need+krPartKRW(p));});
      const due0=r=>B.agedOut('US',{fillAt:Number.isFinite(r.filledAt)?r.filledAt:r.reportedAt,now,n:1}).aged,k1=this.rows(account).filter(x=>(x.state==='awaiting-kr'||x.state==='krw')&&due0(x));
      const set=left>0&&waiting.length>1&&!single&&!firstSet(k1,left,r=>krPartKRW(r))?firstSet(waiting.filter(r=>needOf(r)>0),left,needOf):null;
      if(set&&set.length>1){const fall=won(left),total=set.reduce((n,r)=>n+needOf(r),0);let given=0;left=0;
        set.forEach((r,k)=>{const X=k===set.length-1?fall-given:won(fall*needOf(r)/total);given+=X;pay(r,X);});}}
    for(const r of this.rows(account).filter(x=>x.state==='awaiting-krw'||x.state==='awaiting-reversal').sort((a,b)=>a.settledAt-b.settledAt)){
      const expired=B.agedOut('KR',{fillAt:r.settledAt,now,n:1}).aged;const need=r.state==='awaiting-krw'?r.shortfallUSD*(r.fx??0):r.reportedKRW-(r.paidUSD*(r.fx??0));
      // K1 step: KIS took less USD than a split group's U.S. part with U.S. cash used up, and exchanges that shortfall with
      // the KRW part in one Korean fall: the fall paying both pays the KRW part (booked at the report) and the rest is the
      // shortfall's exchange.
      const partner=r.state==='awaiting-krw'&&r.splitOf?this.rows(account).find(x=>x.key===r.splitOf&&x.state==='awaiting-kr'):null,pk=partner?krPartKRW(partner):0,joint=Boolean(partner)&&left>0&&need>0&&Math.abs(left-need-pk)<=BAND*(need+pk);
      if(left>0&&need>0&&(joint||Math.abs(left-need)<=BAND*need)){const X=won(joint?left-pk:left);left=0;if(joint)this.put(account,partner.key,{...partner,state:'booked',krPaidAt:now,via:'krw'});
        pay(r,X);}
      else if(expired)this.unmatched(account,r,'no Korean exchange within one Korean business day of the U.S. settlement',now);}
    // S3a-2: the Korean payment of K1 groups (all KRW): a fall in D+2 cash (what the exchanges above did not take) within
    // the band of a group's KRW, or of the first set of groups that totals it, pays them. Guard: only once one U.S.
    // business day has passed since the group's fill (its U.S. settlement date), so a Korean withdrawal between KIS's
    // report and the settlement is never taken for it. A group written before S3a-2 has no fill time: its report time
    // stands in (KIS reports the fill on the evening of its New York trade date, so the date is the same; a later report
    // only makes the guard later). Read before KIS's report goes (krw: becomes kr-paid) or after (awaiting-kr: booked).
    const due=r=>B.agedOut('US',{fillAt:Number.isFinite(r.filledAt)?r.filledAt:r.reportedAt,now,n:1}).aged;
    const unpaid=this.rows(account).filter(x=>(x.state==='awaiting-kr'||x.state==='krw')&&due(x)).sort((a,b)=>(a.state==='awaiting-kr'?0:1)-(b.state==='awaiting-kr'?0:1)||(a.settledAt??a.reportedAt)-(b.settledAt??b.reportedAt));
    const paid=left>0?firstSet(unpaid,left,r=>krPartKRW(r)):null;
    if(paid){const fall=won(left);left=0;const shares=splitWon(fall,paid.map(r=>krPartKRW(r)));
      paid.forEach((r,k)=>this.put(account,r.key,r.state==='awaiting-kr'?{...r,state:'booked',krPaidAt:now,via:'krw',paidKRW:shares[k]}:{...r,state:'kr-paid',krPaidAt:now,paidKRW:shares[k]}));
      // kr-adjust (found in live use, kr-adjust-note.md): each paid group's Korean legs are brought to exactly what KIS took
      // (its share of the fall), from the legs actually booked for it (the report's leg stays at the figure of that day when
      // KIS later re-rates the reported total). What the detector leaves out is as before: a split group paid alone keeps
      // its krBookedKRW - fall; a plain group adds nothing (its release and the fall differ only by the re-rating and spread).
      paid.forEach((r,k)=>this.settleLegs(account,r.key,shares[k],{day,at:now,after:prevKR}));
      if(paid.length===1&&Number.isFinite(paid[0].krBookedKRW)){const d=won(paid[0].krBookedKRW-fall);if(d)m.explainedKR+=d;}}
    // Expiry (awaiting-kr-design.md section 3): the end of the deduction is the app ending an estimate, not money moving: its
    // KRW is added to what the flow detector leaves out, so no deposit is detected from it; the line says what was not seen.
    for(const r of this.rows(account).filter(x=>x.state==='awaiting-kr'))if(B.agedOut('KR',{fillAt:r.settledAt,now,n:1}).aged){m.explainedKR=(m.explainedKR??0)+won(krPartKRW(r));
      this.unmatched(account,{...r,releasedExplained:true},'the app saw no Korean cash fall and no exchange in the U.S. readings paying it within one Korean business day of the U.S. settlement; the Korean value no longer deducts it, and that change is not counted as a deposit',now);}
    // P1: settled provisional KRW leaves with a Korean fall within the detector's tolerance (one entry, else the
    // oldest-first prefix), or expires after one Korean business day (a System line).
    {const entries=(m.provSettled??[]).slice().sort((a,b)=>a.at-b.at);let paidKeys=new Set();
      if(left>0&&entries.length){const one=entries.find(e=>nearPay(left,e.krw));let set=one?[one]:null;
        if(!set){let t=0;for(let i=0;i<entries.length;i++){t+=entries[i].krw;if(nearPay(left,t)){set=entries.slice(0,i+1);break;}}}
        if(set){const fall=won(left);left=0;paidKeys=new Set(set.map(e=>e.at+':'+e.krw));
          // K1 step (the provisional pair): a U.S. buy outside the app KIS paid in KRW: KRW out of Korea, into the U.S., booked
          // only here, at the Korean fall that pays it (not at the report, not on expiry), at the rate its entry was read at.
          // The flow detector's P2 evidence already explains this fall, so its explained amounts do not change.
          if(set.every(e=>e.fx>0)){const usdIn=usd(set.reduce((n,e)=>n+e.krw/e.fx,0)*fall/set.reduce((n,e)=>n+e.krw,0)),key='prov-'+set[0].at;
            this.book(account,key,'out',{market:'KR',amount:-fall,day,at:now,after:prevKR,note:'Transfer between markets: KRW paying a U.S. buy outside the app (order not known).'});
            this.book(account,key,'in',{market:'US',amount:usdIn,day,at:now,note:'Transfer between markets: into the U.S. account, paying a U.S. buy outside the app with KRW (order not known).'});}}}
      const keep=[];for(const e of entries){if(paidKeys.has(e.at+':'+e.krw))continue;
        if(now-e.at>PROV_LIFE_MS){try{this.log?.('U.S. buy funding not matched',`KRW ${Math.round(e.krw).toLocaleString('en-US')} KIS settled for U.S. buys the app could not attribute was not seen leaving Korean cash within 24 hours; it is no longer deducted.`);}catch{}continue;}keep.push(e);}
      m.provSettled=keep;}
    m.kr={settled,effects,at:now,readAt:krReadAt};this.put(account,'#meta',m);return this.current(account);}
}
module.exports={FundingTransfers,uniqueSet,BAND};
