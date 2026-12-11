'use strict';
// Paid before seen (F1; found in live use; invented data only, amounts not scaled from any account). A U.S. fill flagged
// paid before seen (U.S. cash moved by its amount in the reading before the app listed it) explains that earlier movement
// once, by the movement's amount, for the flow detector, and only when the detector saw and holds it. Before, the movement
// stood unexplained and was recorded as a detected deposit or withdrawal. The performance corrections count the flag too.
// Readings are wired as main.cjs does without a funding route: Korean cash less the KRW known to fund U.S. buys, the
// provisional and unsettled KRW of KIS's settlement figures, U.S. cash and pending proceeds less the buys in flight plus the
// sales in flight.
const test=require('node:test');const assert=require('node:assert/strict');const {DatabaseSync}=require('node:sqlite');
const {InFlight,value,coveredInFlight}=require('../electron/valuation.cjs');const {FlowDetector}=require('../electron/flow-detector.cjs');
const {PerformanceHistory,reviewPerformance}=require('../electron/performance.cjs');const {settlement}=require('../electron/integrated-settlement.cjs');
const {performanceCorrections}=require('../electron/performance-corrections.cjs');
const MIN=60000,HOUR=3600000,DAY=86400000,FX=1300;
// fix:false is the detector before this fix: the flag explains nothing.
function desk({fix=true,start='2026-10-28T14:00:00Z'}={}){let t=Date.parse(start);const db=new DatabaseSync(':memory:');
  const f=new InFlight(db,()=>t),perf=new PerformanceHistory(db,()=>t),det=new FlowDetector(db,perf,()=>t);const recorded=[],heldLog=[];
  const read=(us,orders=[])=>{const u={accountKey:'a:US',timestamp:new Date(t).toISOString(),currency:'USD',cash:us.cash,pendingSaleProceeds:us.pending??0,unsettled:{buyKRW:Math.round((us.buys??0)*FX),sellKRW:Math.round((us.sells??0)*FX)}};
    const r=f.observe('a',{us:u,orders,fx:FX}),fund=settlement(u);
    const usExplained=range=>{const x=f.explained('a',range);return fix?x:{...x,paidBeforeSeen:[]};};
    // us.unread: the detector gets no U.S. cash this reading (as main passes for a provisional U.S. reading).
    recorded.push(...det.observe('a',{usExplained,krCash:1000000-fund.confirmedKRW,provisionalKRW:fund.uncertainKRW,unsettledKRW:fund.unsettledKRW,
      usCash:us.unread?null:u.cash+u.pendingSaleProceeds-Math.max(0,r.buysUSD-coveredInFlight(r,null,FX))+r.sellsUSD,fx:FX,orders,readAt:{KR:t,US:us.unread?null:t}}));heldLog.push(det.pending('a'));return r;};
  return {read,at:ms=>{t+=ms;},now:()=>t,held:()=>det.pending('a'),heldLog,recorded,open:()=>JSON.parse(db.prepare('SELECT payload FROM inflight_settlement').get().payload).open,f,det,db,perf};}
// A fill as the app lists it: seen filled at the reading that first lists it.
const fill=(d,id,side,usd,qty=1)=>({id,side,filled:qty,fillPrice:usd/qty,resultCosts:{netCash:side==='Sell'?usd:-usd},market:'US',symbol:'990001',status:'Filled',createdAt:d.now(),filledObservedAt:d.now()});
const quiet=(d,us,orders,hours=4)=>{for(let h=0;h<hours;h++){d.at(HOUR);d.read(us,orders);}};
const amounts=d=>d.recorded.map(x=>Math.round(x.amount*100)/100);
const flagged=d=>d.f.evidence.events('a').filter(e=>e.kind==='flag'&&e.why==='paid before seen');

// One sale whose proceeds show a reading before it is listed, then KIS's report, settlement and the age rule.
function oneSale(opts){const d=desk(opts);d.read({cash:500});d.at(MIN);
  d.read({cash:500,pending:100});d.at(MIN);const A=fill(d,'A','Sell',100);d.read({cash:500,pending:100},[A]);const listed=d.open().find(p=>p.id==='A');const heldAtListing=d.held();
  quiet(d,{cash:500,pending:100,sells:100},[A]);d.at(HOUR);d.read({cash:600},[A]);quiet(d,{cash:600},[A],2);d.at(6*DAY);d.read({cash:600},[A]);quiet(d,{cash:600},[A],3);return {d,listed,heldAtListing};}
test('one sale paid before seen: nothing held once listed, nothing recorded through settlement and age',()=>{
  const {d,listed,heldAtListing}=oneSale();assert.equal(listed.unresolved.why,'paid before seen');assert.deepEqual(heldAtListing,[]);
  assert.deepEqual(d.held(),[]);assert.deepEqual(d.recorded,[]);assert.deepEqual(d.open(),[]);
  assert.deepEqual(flagged(d).map(e=>[e.side,e.movementUSD]),[['Sell',100]]);});

// Two sales of about the same amount, the first paid before seen, then KIS's sales total rising by the first (it settles the
// second in its place: the tracker's strict match, unchanged), then the second's proceeds after gap minutes.
function twoSales(opts,{buy=false,gap=1}={}){const d=desk(opts);d.read({cash:900});d.at(MIN);
  d.read({cash:900,pending:100});d.at(MIN);const A=fill(d,'A','Sell',100);d.read({cash:900,pending:100},[A]);d.at(MIN);let orders=[A];const b=buy?226:0;
  if(buy){d.read({cash:900,pending:100,buys:b},orders);d.at(MIN);orders=[A,fill(d,'P','Buy',b,2)];d.read({cash:900,pending:100,buys:b},orders);d.at(MIN);}
  orders=[...orders,fill(d,'B','Sell',99.8)];d.read({cash:900,pending:100,buys:b},orders);d.at(MIN);
  d.read({cash:900,pending:100,buys:b,sells:100},orders);for(let m=0;m<gap;m+=Math.min(30,gap)){d.at(Math.min(30,gap)*MIN);if(m+Math.min(30,gap)<gap)d.read({cash:900,pending:100,buys:b,sells:100},orders);}
  d.read({cash:900,pending:199.8,buys:b,sells:100},orders);quiet(d,{cash:900,pending:199.8,buys:b,sells:199.8},orders);
  d.at(HOUR);d.read({cash:1099.8-b,buys:0,sells:0},orders);quiet(d,{cash:1099.8-b},orders,2);d.at(6*DAY);d.read({cash:1099.8-b},orders);quiet(d,{cash:1099.8-b},orders,3);return d;}
test('two near-equal sales, the first paid before seen: nothing held, nothing recorded',()=>{
  const d=twoSales();assert.deepEqual(d.held(),[]);assert.deepEqual(d.recorded,[]);});
test('two near-equal sales with a buy of another amount KIS reported before it was listed between them: nothing recorded',()=>{
  const d=twoSales({},{buy:true});assert.deepEqual(d.held(),[]);assert.deepEqual(d.recorded,[]);});

// The mirror for buys: buy A's payment shows a reading before it is listed, then buy B of about A's amount and its payment,
// both paid from U.S. cash (KIS reports no unsettled buys for them), then the age rule.
function twoBuys(opts){const d=desk(opts);d.read({cash:900});d.at(MIN);
  d.read({cash:800});d.at(MIN);const A=fill(d,'A','Buy',100);d.read({cash:800},[A]);d.at(MIN);const B=fill(d,'B','Buy',99.8);d.read({cash:800},[A,B]);d.at(MIN);
  d.read({cash:700.2},[A,B]);quiet(d,{cash:700.2},[A,B]);d.at(6*DAY);d.read({cash:700.2},[A,B]);quiet(d,{cash:700.2},[A,B],3);return d;}
test('buys, the mirror: one paid before seen and a second of about its amount: nothing held, nothing recorded',()=>{
  const d=twoBuys();assert.deepEqual(d.held(),[]);assert.deepEqual(d.recorded,[]);});

test('before the fix each case records a false flow of a fill\'s amount',()=>{
  assert.deepEqual(amounts(oneSale({fix:false}).d),[100]);assert.deepEqual(amounts(twoSales({fix:false})),[99.8]);
  assert.equal(amounts(twoSales({fix:false},{buy:true})).length,1);assert.deepEqual(amounts(twoBuys({fix:false})),[-100]);});

// Fills never flagged paid before seen: the tracker's state, the explained changes and the detector are those before the
// fix, reading for reading.
test('no change for fills never flagged: same state with and without the fix',()=>{
  const run=opts=>{const d=desk(opts);const out=[];let B1=null,S1=null;
    const steps=[[{cash:1000},()=>[]],[{cash:1000},()=>[B1??=fill(d,'B1','Buy',120)]],[{cash:880},()=>[B1]],[{cash:880,buys:120},()=>[B1]],[{cash:880,buys:120},()=>[B1,S1??=fill(d,'S1','Sell',80)]],[{cash:880,pending:80,buys:120},()=>[B1,S1]],[{cash:880,pending:80,buys:120,sells:80},()=>[B1,S1]],[{cash:960,buys:0,sells:0},()=>[B1,S1]]];
    for(const [us,orders] of steps){d.at(10*MIN);const r=d.read(us,orders());out.push({buys:r.buysUSD,sells:r.sellsUSD,open:d.open().map(p=>[p.id,p.usd,p.unresolved?.why??null]),explained:d.f.explained('a').usd,held:d.held()});}
    assert.equal(flagged(d).length,0);return {out,recorded:d.recorded.map(x=>x.amount)};};
  assert.deepEqual(run(),run({fix:false}));});

// Review 1, item 1: the reading the movement happened in was not compared (KIS's settlement figures changed in it, so
// unknown funding changed): the detector never held it, and the flag explains nothing.
test('the movement\'s reading not compared (a sale, KIS reporting a buy in it): the flag explains nothing, nothing recorded',()=>{
  for(const fix of [true,false]){const d=desk({fix});d.read({cash:900});d.at(MIN);d.read({cash:900,pending:100,buys:50});d.at(MIN);const A=fill(d,'A','Sell',100);
    d.read({cash:900,pending:100,buys:50},[A]);quiet(d,{cash:900,pending:100,buys:50,sells:100},[A]);
    assert.equal(flagged(d).length,1);assert.deepEqual(d.recorded,[],`fix ${fix}`);assert.deepEqual(d.held(),[]);}});
test('a buy shown both ways in one reading (cash falls, KIS reports it), listed the next: the flag explains nothing, nothing recorded',()=>{
  for(const fix of [true,false]){const d=desk({fix});d.read({cash:900});d.at(MIN);d.read({cash:800,buys:100});d.at(MIN);const A=fill(d,'A','Buy',100);
    d.read({cash:800,buys:100},[A]);quiet(d,{cash:800,buys:100},[A],5);d.at(18*HOUR);d.read({cash:800,buys:0},[A]);quiet(d,{cash:800},[A],3);d.at(6*DAY);d.read({cash:800},[A]);quiet(d,{cash:800},[A],3);
    assert.equal(flagged(d).length,1);assert.deepEqual(d.recorded,[],`fix ${fix}`);}});
// The mirror: the movement was compared and held, the reading that lists the fill is not compared. The flag is carried to
// the next compared reading.
test('the listing reading not compared: the flag is carried to the next compared reading; nothing recorded',()=>{
  const run=fix=>{const d=desk({fix});d.read({cash:900});d.at(MIN);d.read({cash:900,pending:100});d.at(MIN);const A=fill(d,'A','Sell',100);
    d.read({cash:900,pending:100,buys:50},[A]);const carried=JSON.parse(d.db.prepare('SELECT payload FROM flow_watch').get().payload).paidCarry;quiet(d,{cash:900,pending:100,buys:50,sells:100},[A]);return {d,carried};};
  const {d,carried}=run(true);assert.deepEqual(carried?.map(p=>p.usd),[100]);assert.deepEqual(d.recorded,[]);assert.deepEqual(d.held(),[]);
  assert.equal(JSON.parse(d.db.prepare('SELECT payload FROM flow_watch').get().payload).paidCarry,undefined,'consumed');
  assert.deepEqual(amounts(run(false).d),[100]);});

// Review 1, items 3 and 5: the flag counts the movement it explains, once, not the pieces' amounts.
test('an amount corrected after the fill was listed (net known later): nothing recorded',()=>{
  const run=fix=>{const d=desk({fix});d.read({cash:500});d.at(MIN);d.read({cash:500,pending:9975});d.at(MIN);
    const A={id:'A',side:'Sell',filled:10,fillPrice:1000,market:'US',symbol:'990001',status:'Filled',createdAt:d.now(),filledObservedAt:d.now()};
    d.read({cash:500,pending:9975},[A]);d.at(5*MIN);const A2={...A,resultCosts:{netCash:9975}};d.read({cash:500,pending:9975},[A2]);
    quiet(d,{cash:500,pending:9975,sells:9975},[A2]);d.at(HOUR);d.read({cash:10475},[A2]);d.at(6*DAY);d.read({cash:10475},[A2]);quiet(d,{cash:10475},[A2],3);return d;};
  const d=run(true);assert.ok(d.f.evidence.events('a').some(e=>e.kind==='piece-corrected'));assert.deepEqual(flagged(d).map(e=>e.movementUSD),[9975]);
  assert.deepEqual(d.recorded,[]);assert.deepEqual(amounts(run(false)),[9975]);});
test('a fill listed at an amount a little off the cash seen (inside the tracker\'s tolerance): nothing recorded',()=>{
  const run=fix=>{const d=desk({fix});d.read({cash:500});d.at(MIN);d.read({cash:500,pending:1000});d.at(MIN);const A=fill(d,'A','Sell',1040);
    d.read({cash:500,pending:1000},[A]);quiet(d,{cash:500,pending:1000,sells:1000},[A]);d.at(6*DAY);d.read({cash:1500},[A]);quiet(d,{cash:1500},[A],3);return d;};
  assert.deepEqual(run(true).recorded,[]);assert.deepEqual(amounts(run(false)),[1000]);});
// Known remainder: two equal fills listed together after one movement are both flagged (which one was paid cannot be told);
// the movement is explained once, and the other fill's own cash, which its flag keeps from matching it, is recorded.
test('known remainder: two equal sales listed together after one movement: one flow of a fill\'s amount (two before)',()=>{
  const run=fix=>{const d=desk({fix});d.read({cash:900});d.at(MIN);d.read({cash:900,pending:100});d.at(MIN);const A=fill(d,'A','Sell',100),B=fill(d,'B','Sell',100);
    d.read({cash:900,pending:100},[A,B]);d.at(30*MIN);d.read({cash:900,pending:200},[A,B]);quiet(d,{cash:900,pending:200,sells:200},[A,B],3);d.at(HOUR);d.read({cash:1100},[A,B]);d.at(6*DAY);d.read({cash:1100},[A,B]);quiet(d,{cash:1100},[A,B],3);return d;};
  const d=run(true);assert.deepEqual(flagged(d).map(e=>[e.pieces.length,e.movementUSD]),[[2,100]]);assert.deepEqual(amounts(d),[100]);assert.deepEqual(amounts(run(false)),[100,100]);});
// Known remainder (review 1, item 4): KIS's report settles the second sale in the first's place; from then until the
// second's proceeds show, the second's amount stands as a fall. Past HOLD_MS it is recorded, and the proceeds then as a rise.
test('known remainder: the second sale\'s proceeds 150 minutes after KIS\'s report: an opposite pair (one flow before)',()=>{
  assert.deepEqual(amounts(twoSales({},{gap:150})),[-99.8,99.8]);assert.deepEqual(amounts(twoSales({fix:false},{gap:150})),[99.8]);});

// Review 1, item 2: the performance corrections' low series counts the flag. A buy paid a reading before it is listed: the
// listing lowers the recorded value (the buy in flight) with no cash or market move, a correction; its close by age raises
// it back, another. With the real value() and the real corrections, no day shows a loss.
test('corrections count the flag: a paid-before-seen buy makes no P/L on any day (a loss never returned before)',()=>{
  const run=counted=>{const d=desk({start:'2026-10-27T01:00:00Z'});const f=d.f,perf=d.perf;
    const tracker=counted?f:new Proxy(f,{get(t,k){if(k==='explained')return (a,o)=>{const x=t.explained(a,{...o,separatePaidBeforeSeen:true});return {usd:x.usd,through:x.through,pretracking:x.pretracking};};const v=t[k];return typeof v==='function'?v.bind(t):v;}});
    const corr=performanceCorrections(d.db,{inFlight:tracker});perf.corrections=(a,rows)=>corr.byDay(a,rows);perf.settlement=a=>f.snapshot(a);
    const rec=(cash,holding,r)=>{const us={accountKey:'a:US',timestamp:new Date(d.now()).toISOString(),currency:'USD',cash,pendingSaleProceeds:0,reportedTotal:cash+holding,holdings:holding?[{symbol:'990001',quantity:1,price:holding,value:holding}]:[],unsettled:{buyKRW:0,sellKRW:0}};
      const usd=value({us,fx:{usdKRW:FX},inFlight:r,now:d.now()}).markets.US.equity.low;perf.record('a',{totals:{KRW:1000000,USD:usd,equityKRW:1000000+usd*FX},cash:{KRW:1000000,USD:cash},rows:[],fx:{usdKRW:FX}});};
    let r=d.read({cash:1000});rec(1000,0,r);d.at(DAY);r=d.read({cash:900});d.at(MIN);const A=fill(d,'A','Buy',100);r=d.read({cash:900},[A]);rec(900,100,r);
    for(let i=0;i<7;i++){d.at(DAY);r=d.read({cash:900},[A]);rec(900,100,r);}
    const s=perf.series('a','USD');return {pts:(s.points??s).map(p=>({day:p.day,value:p.value,correction:p.correction??0,pnl:p.pnl})),recorded:d.recorded};};
  const now=run(true),before=run(false);assert.deepEqual(now.recorded,[]);
  assert.ok(now.pts.every(p=>!p.pnl),JSON.stringify(now.pts));assert.equal(now.pts[1].value,900);assert.equal(now.pts[1].correction,-100);
  assert.equal(now.pts.reduce((n,p)=>n+p.correction,0),0,'the flag and the close cancel');
  assert.equal(before.pts[1].pnl,-100,'before: a loss on the listing day');assert.equal(before.pts.reduce((n,p)=>n+(p.pnl??0),0),-100,'never returned');});

// What a review is shown (main passes the detector's pending changes of the market as checking). The reading before a
// fill is listed holds the change for that one reading, as for any fill listed late. After that: one sale, nothing. Two
// near-equal sales with a buy between: nothing, except from KIS's report settling the second sale in the first's place
// until the second's proceeds show (here one reading). Before the fix a change stood until recorded.
test('review context: no cash change being checked once the fills are listed, beyond KIS\'s report and the proceeds',()=>{
  const told=d=>d.heldLog.map((h,i)=>[i,reviewPerformance({periods:[]},{checking:h.filter(x=>x.market==='US')})]).filter(([,r])=>r.cashChangesBeingChecked||r.returnReliability.reasons?.some(x=>/not yet explained/.test(x))).map(([i,r])=>[i,r.cashChangesBeingChecked?.map(x=>x.amount)]);
  assert.deepEqual(told(oneSale().d),[[1,[100]]]);
  assert.deepEqual(told(twoSales({},{buy:true})),[[1,[100]],[6,[-99.8]]]);
  assert.ok(told(twoSales({fix:false},{buy:true})).length>3,'before the fix the review was told at reading after reading');});

// Review 2, item 1: the flag explains only the part made at the reading that read the U.S. snapshot the movement was seen
// in, never another held part of about its amount, and a part once explained cannot be explained again.
test('a real deposit held, then a sale whose proceeds show in a reading not compared: the deposit is recorded',()=>{
  const run=fix=>{const d=desk({fix});d.read({cash:500});d.at(MIN);d.read({cash:600});d.at(MIN);d.read({cash:600,pending:100,buys:50});d.at(MIN);const A=fill(d,'A','Sell',100);
    d.read({cash:600,pending:100,buys:50},[A]);quiet(d,{cash:600,pending:100,buys:50,sells:100},[A]);return d;};
  const d=run(true);assert.equal(flagged(d).length,1);assert.deepEqual(amounts(d),[100],'the real deposit');assert.deepEqual(amounts(run(false)),[100]);});
test('a part explained by a flag is not explained again by a second flag of the same reading',()=>{
  // The sale's proceeds (+100) show, then a real deposit of 50 arrives in the reading that lists the sale.
  const d=desk();d.read({cash:500});d.at(MIN);d.read({cash:500,pending:100});const movedAt=d.now();d.at(MIN);const A=fill(d,'A','Sell',100);
  d.read({cash:550,pending:100},[A]);assert.deepEqual(d.held().map(x=>x.amount),[50],'the deposit of 50 stays held');
  const [ev]=flagged(d);d.db.prepare('INSERT INTO settlement_events(account,at,kind,payload) VALUES(?,?,?,?)').run('a',d.now(),'flag',JSON.stringify({pieces:ev.pieces,why:'paid before seen',side:'Sell',movementUSD:100,movementReadAt:movedAt}));
  d.at(MIN);d.read({cash:550,pending:100},[A]);assert.deepEqual(d.held().map(x=>x.amount),[50],'not explained twice');});
// Review 2, item 2: a flag written before movementUSD was kept counts nothing, so history reads exactly as before.
test('a flag without movementUSD (written by an earlier version) counts nothing: the corrections read as before',()=>{
  const d=desk();d.read({cash:900});d.at(MIN);d.read({cash:800});d.at(MIN);d.read({cash:800},[fill(d,'A','Buy',100)]);
  assert.equal(d.f.explained('a',{since:0,sides:['Buy']}).usd,-100);
  // The ledger is append-only; this test rewrites the flag as an earlier version wrote it.
  for(const {name} of d.db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='settlement_events'").all())d.db.exec('DROP TRIGGER '+name);
  for(const r of d.db.prepare("SELECT id,payload FROM settlement_events WHERE kind='flag'").all()){const p=JSON.parse(r.payload);delete p.movementUSD;delete p.movementReadAt;d.db.prepare('UPDATE settlement_events SET payload=? WHERE id=?').run(JSON.stringify(p),r.id);}
  assert.equal(d.f.explained('a',{since:0,sides:['Buy']}).usd,0);assert.deepEqual(d.f.explained('a',{since:0,separatePaidBeforeSeen:true}).paidBeforeSeen,[]);});
// Review 2, item 3: a reading that does not compare U.S. cash keeps the carry.
test('a flag carried, then a reading without U.S. cash: the carry is kept until U.S. cash is compared; nothing recorded',()=>{
  const carry=d=>JSON.parse(d.db.prepare('SELECT payload FROM flow_watch').get().payload).paidCarry?.map(p=>p.usd);
  const run=fix=>{const d=desk({fix});d.read({cash:900});d.at(MIN);d.read({cash:900,pending:100});d.at(MIN);const A=fill(d,'A','Sell',100);
    d.read({cash:900,pending:100,buys:50},[A]);const c1=carry(d);d.at(MIN);d.read({cash:900,pending:100,buys:50,unread:true},[A]);const c2=carry(d);
    quiet(d,{cash:900,pending:100,buys:50,sells:100},[A]);return {d,c1,c2};};
  const {d,c1,c2}=run(true);assert.deepEqual(c1,[100]);assert.deepEqual(c2,[100],'kept at the reading without U.S. cash');assert.deepEqual(d.recorded,[]);assert.deepEqual(d.held(),[]);
  assert.deepEqual(amounts(run(false).d),[100]);});

// Review 2, item 4: through the funding route, as main.cjs runs with one (route.provisionalKRW, krwUnpaidKRW, usUSD,
// explained, provisionalOutsideKRW; the U.S. balance hold and the funding tracker's annotation), with a won-funded buy
// in flight (U.S. cash 0, KIS reporting it in won until the Korean payment).
const {FundingTracker}=require('../electron/integrated-settlement.cjs');const {UsBalanceHold}=require('../electron/settlement-check.cjs');
const {FundingTransfers}=require('../electron/funding-transfers.cjs');const {splitContext,reportedOpenIds}=require('../electron/valuation.cjs');
function routeDesk({fix=true}={}){const db=new DatabaseSync(':memory:');let t=Date.parse('2026-10-27T23:00:00+09:00');const clock=()=>t,A='acct',RX=1340;
  const perf=new PerformanceHistory(db,clock),fd=new FlowDetector(db,perf,clock),ft=new FundingTracker(db,clock),hold=new UsBalanceHold({clock}),f=new InFlight(db,clock),rec=new FundingTransfers(db,{performance:perf,clock,log:()=>{}});
  let used=null;const recorded=[],routes=[];
  const read=(kr,us,orders)=>{const ts=new Date(t).toISOString();
    const raw={accountKey:A+':US',environment:'live',timestamp:ts,cash:us.cash,...(us.pending?{pendingSaleProceeds:us.pending}:{}),fx:{usdKRW:RX,timestamp:ts},holdings:[],unsettled:{buyKRW:us.buyKRW??0,sellKRW:us.sellKRW??0},raw:{}};
    const h=hold.accept(raw);if(!h.held&&!h.provisional){ft.annotate(raw,RX);used=raw;}const korea={accountKey:A,environment:'live',timestamp:ts,cash:kr,settledCash:kr,holdings:[]};
    const ids=tr=>({openOrderIds:new Set(tr.open.filter(p=>p.side==='Buy').map(p=>String(p.id))),openBuysUSD:tr.buysUSD,reportedOpenIds:reportedOpenIds(tr)});
    if(!h.held){const netting=h.provisional?null:rec.peekNet(A,{us:used,orders,fx:RX,...ids(f.current(A))});f.observe(A,{us:used,orders,fx:RX,krwGroups:rec.current(A).krwRouteGroups,netting});
      if(!h.provisional)rec.observeUS(A,{us:used,orders,fx:RX,...ids(f.current(A))});}
    rec.observeKR(A,{korea,orders:[]});const route=rec.current(A),tr=f.current(A);routes.push(route.krwUnpaidKRW??0);
    const usExplained=x=>{const y=f.explained(A,x);return fix?y:{...y,paidBeforeSeen:[]};};
    recorded.push(...fd.observe(A,{readAt:{KR:t,US:used?Date.parse(used.timestamp):null},krwUnpaid:route.krwUnpaidKRW??0,krCash:korea.settledCash-(route.krwUnpaidKRW??route.krwKRW),
      usCash:used.cash+(used.pendingSaleProceeds??0)-Math.max(0,(tr.buysUSD??0)-coveredInFlight(tr,route,RX))+(tr.sellsUSD??0)-(route.usUSD??0),fx:RX,orders,provisionalKRW:route.provisionalKRW,
      provisionalOutsideKRW:Math.max(0,route.provisionalKRW-(splitContext(used,tr,route,RX)?.reportedInFlightUSD??0)*RX),unsettledKRW:settlement(used).unsettledKRW,usExplained,funding:route.explained}));};
  return {read,at:ms=>{t+=ms;},now:()=>t,recorded,routes,f};}
function routeCase(opts,{sales=1}={}){const d=routeDesk(opts);const KR=3000000;d.read(KR,{cash:0},[]);d.at(MIN);const X=fill(d,'X','Buy',100);d.read(KR,{cash:0},[X]);d.at(MIN);
  d.read(KR,{cash:0,buyKRW:134000},[X]);d.at(10*MIN);d.read(KR,{cash:0,pending:100,buyKRW:134000},[X]);d.at(MIN);let orders=[X,fill(d,'A','Sell',100)];d.read(KR,{cash:0,pending:100,buyKRW:134000},orders);d.at(MIN);
  let pend=100;if(sales===2){orders=[...orders,fill(d,'B','Sell',99.8)];d.read(KR,{cash:0,pending:100,buyKRW:134000},orders);d.at(MIN);
    d.read(KR,{cash:0,pending:100,buyKRW:134000,sellKRW:134000},orders);d.at(MIN);pend=199.8;d.read(KR,{cash:0,pending:pend,buyKRW:134000,sellKRW:134000},orders);}
  for(let i=0;i<4;i++){d.at(HOUR);d.read(KR,{cash:0,pending:pend,buyKRW:134000,sellKRW:Math.round(pend*1340)},orders);}
  d.at(10*HOUR);d.read(KR-134000,{cash:pend},orders);for(let i=0;i<3;i++){d.at(HOUR);d.read(KR-134000,{cash:pend},orders);}d.at(6*DAY);d.read(KR-134000,{cash:pend},orders);return d;}
test('through the funding route with a won-funded buy in flight: one sale and two near-equal sales, nothing recorded',()=>{
  for(const sales of [1,2]){const d=routeCase({},{sales});assert.ok(d.routes.includes(134000),'the route holds the buy\'s won');
    assert.equal(d.f.evidence.events('acct').filter(e=>e.kind==='flag'&&e.why==='paid before seen').length,1);assert.deepEqual(d.recorded,[],`${sales} sale(s)`);}
  assert.deepEqual(routeCase({fix:false}).recorded.map(x=>x.amount),[100]);assert.deepEqual(routeCase({fix:false},{sales:2}).recorded.map(x=>x.amount),[99.8]);});
