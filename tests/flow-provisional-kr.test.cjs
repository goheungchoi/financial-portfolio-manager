'use strict';
// A provisional Korean reading (BalanceHold: KIS has not yet netted last night's settlement and no earlier reading can be
// held, as after a restart past midnight; found in live use) is not compared by the flow detector. Invented data only.
const test=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs'),path=require('node:path');const {DatabaseSync}=require('node:sqlite');
const {FlowDetector}=require('../electron/flow-detector.cjs');const {PerformanceHistory}=require('../electron/performance.cjs');const {BalanceHold,krCheck}=require('../electron/settlement-check.cjs');
const MIN=60000,HOUR=3600000,FX=1300,at=s=>Date.parse(s+'+09:00');
// Deposit 5,000,000 and a sale of 1,000,000 (fees 200) on the 10th: projected cash 5,999,800 once netted.
const DEP=5000000,SALE=1000000,FEE=200,NET=DEP+SALE-FEE;
const raw=(dep,d1,d2,x={})=>({dnca_tot_amt:dep,nxdy_excc_amt:d1,prvs_rcdl_excc_amt:d2,bfdy_buy_amt:0,thdt_buy_amt:0,bfdy_sll_amt:0,thdt_sll_amt:0,bfdy_tlex_amt:0,thdt_tlex_amt:0,...x});
const evening=(extra=0)=>raw(DEP+extra,DEP+extra,NET+extra,{thdt_sll_amt:SALE,thdt_tlex_amt:FEE}),overnight=(extra=0)=>raw(DEP+extra,DEP+extra,DEP+extra,{bfdy_sll_amt:SALE,bfdy_tlex_amt:FEE}),netted=(extra=0)=>raw(DEP+extra,NET+extra,NET+extra,{bfdy_sll_amt:SALE,bfdy_tlex_amt:FEE});
// The app's path: KIS's fields, krCheck, BalanceHold, then the detector as main.cjs calls it. fix:false: as before the fix.
function desk({fix=true}={}){let t=at('2026-11-10T18:00:00');const db=new DatabaseSync(':memory:'),perf=new PerformanceHistory(db,()=>t);let det=new FlowDetector(db,perf,()=>t),hold=new BalanceHold({clock:()=>t});const recorded=[];let route=null;
  const read=(r,{us=500,orders=[],...more}={})=>{const snap={accountKey:'a',timestamp:new Date(t).toISOString(),settledCash:r.prvs_rcdl_excc_amt,raw:r,settlementCheck:krCheck(r)};const h=hold.accept(snap);
    const found=det.observe('a',{krCash:h.balance.settledCash,usCash:us,fx:FX,orders,readAt:{KR:Date.parse(h.balance.timestamp),US:t},...(fix?{krProvisional:h.provisional}:{}),...more});recorded.push(...found);return h;};
  return {read,set:s=>{t=at(s);},go:ms=>{t+=ms;},now:()=>t,restart:()=>{det=new FlowDetector(db,perf,()=>t);hold=new BalanceHold({clock:()=>t});},held:()=>det.pending('a'),watch:()=>JSON.parse(db.prepare('SELECT payload FROM flow_watch').get().payload),
    save:w=>db.prepare('UPDATE flow_watch SET payload=?').run(JSON.stringify(w)),amounts:()=>recorded.map(f=>[f.market,f.amount]),recorded,since:b=>det.flowsSince('a','KR',b)};}
const sale=d=>[{id:'S',market:'KR',symbol:'990001',side:'Sell',status:'Filled',quantity:100,filled:100,fillPrice:10000,resultCosts:{netCash:SALE-FEE},createdAt:at('2026-11-10T10:00:00'),filledObservedAt:at('2026-11-10T10:00:05')}];
const every=(d,r,hours,o,step=5*MIN)=>{for(let i=0;i<hours*HOUR/step;i++){d.go(step);const h=d.read(r,o);if(r.prvs_rcdl_excc_amt===r.dnca_tot_amt&&r.bfdy_sll_amt)assert.equal(h.provisional,true);}};
function night(opts,hours,during){const d=desk(opts),orders=sale(d);d.read(evening(),{orders});d.set('2026-11-11T00:06:00');d.restart();const h=d.read(overnight(),{orders});assert.equal(h.provisional,true);during?.(d,orders);every(d,overnight(d.extra??0),hours,{orders});return {d,orders};}

test('a restart after midnight with last day\'s sale not yet netted: nothing is held or recorded, however long it lasts',()=>{
  for(const hours of [0.75,9]){const {d,orders}=night({},hours);assert.deepEqual(d.held(),[]);d.go(5*MIN);d.read(netted(),{orders});every(d,netted(),5,{orders});assert.deepEqual(d.held(),[]);assert.deepEqual(d.amounts(),[]);}
  const {d,orders}=night({fix:false},9);every(d,netted(),5,{orders});assert.deepEqual(d.amounts(),[['KR',-(SALE-FEE)],['KR',SALE-FEE]],'before: a false withdrawal, then a false deposit');});
test('past the hold\'s bound, without a restart: the same',()=>{
  const d=desk(),orders=sale(d);d.read(evening(),{orders});d.set('2026-11-11T00:06:00');assert.equal(d.read(overnight(),{orders}).held,true);d.go(3*HOUR);assert.equal(d.read(overnight(),{orders}).provisional,true);every(d,overnight(),5,{orders});
  assert.deepEqual(d.held(),[]);every(d,netted(),5,{orders});assert.deepEqual(d.amounts(),[]);});
test('a real deposit or withdrawal made during the state is found at the first consistent reading, with its window from the last compared one',()=>{
  for(const x of [300000,-300000]){const {d,orders}=night({},1,d=>{d.extra=x;});assert.deepEqual(d.held(),[]);d.go(5*MIN);d.read(netted(x),{orders});assert.deepEqual(d.held().map(q=>[q.market,q.amount]),[['KR',x]]);
    const found=d.now();assert.equal(d.since(at('2026-11-10T23:00:00')).held.uncertain,x,'a baseline inside the window: its side is uncertain');
    every(d,netted(x),3,{orders});assert.deepEqual(d.amounts(),[['KR',x]]);assert.equal(d.recorded[0].occurredAfter,at('2026-11-10T18:00:00'));assert.equal(d.recorded[0].occurredBy,found);}});
test('a held Korean change is neither aged nor resolved by provisional readings; its wait goes on after them',()=>{
  const d=desk(),orders=sale(d);d.read(evening(),{orders});d.set('2026-11-10T23:30:00');d.read(evening(-300000),{orders});const held=d.held();assert.deepEqual(held.map(q=>q.amount),[-300000]);d.go(25*MIN);d.read(evening(-300000),{orders});
  d.set('2026-11-11T00:06:00');d.restart();d.read(overnight(-300000),{orders});every(d,overnight(-300000),6,{orders});assert.deepEqual(d.held(),held);assert.deepEqual(d.amounts(),[]);
  d.go(5*MIN);d.read(netted(-300000),{orders});assert.deepEqual(d.amounts(),[],'25 minutes of its 2 hours have passed');every(d,netted(-300000),1.5,{orders});assert.deepEqual(d.amounts(),[]);every(d,netted(-300000),0.25,{orders});assert.deepEqual(d.amounts(),[['KR',-300000]]);});
test('a held Korean change that has gone back by the first consistent reading: nothing is recorded',()=>{
  const d=desk(),orders=sale(d);d.read(evening(),{orders});d.set('2026-11-10T23:30:00');d.read(evening(-300000),{orders});d.set('2026-11-11T00:06:00');d.restart();d.read(overnight(),{orders});every(d,overnight(),4,{orders});
  assert.deepEqual(d.held().map(q=>q.amount),[-300000]);d.go(5*MIN);d.read(netted(),{orders});assert.deepEqual(d.held(),[]);every(d,netted(),3,{orders});assert.deepEqual(d.amounts(),[]);});
test('a Korean order filled during the state is counted once, at the first consistent reading',()=>{
  const {d,orders}=night({},1);const o=[...orders,{id:'B',market:'KR',symbol:'990002',side:'Buy',status:'Filled',quantity:10,filled:10,fillPrice:20000,resultCosts:{netCash:-200030},createdAt:d.now(),filledObservedAt:d.now()+MIN}];
  every(d,overnight(),1,{orders:o});assert.deepEqual(d.held(),[]);d.go(5*MIN);d.read(netted(-200030),{orders:o});assert.deepEqual(d.held(),[]);every(d,netted(-200030),3,{orders:o});assert.deepEqual(d.amounts(),[]);});
test('U.S. cash is still compared: a deposit made during the state is held, and recorded once Korean cash is compared',()=>{
  const {d,orders}=night({},0.25);every(d,overnight(),4,{orders,us:700});assert.deepEqual(d.held().map(q=>[q.market,q.amount]),[['US',200]]);assert.deepEqual(d.amounts(),[]);
  d.go(5*MIN);d.read(netted(),{orders,us:700});assert.deepEqual(d.amounts(),[['US',200]]);});
test('an exchange made during the state is a transfer, not a deposit and a withdrawal',()=>{
  const {d,orders}=night({},0.25);every(d,overnight(-260000),4,{orders,us:700});assert.deepEqual(d.amounts(),[]);d.go(5*MIN);d.read(netted(-260000),{orders,us:700});
  assert.deepEqual(d.recorded.map(f=>[f.market,f.amount,Boolean(f.transfer)]),[['KR',-260000,true],['US',200,true]]);assert.deepEqual(d.held(),[]);});
test('what the funding recorder books in won during the state is explained at the first consistent reading',()=>{
  const d=desk(),orders=sale(d),f=k=>({orders,funding:{KR:k,US:0}});d.read(evening(),f(0));d.set('2026-11-11T00:06:00');d.restart();d.read(overnight(),f(0));every(d,overnight(),1,f(-130000));assert.deepEqual(d.held(),[]);
  d.go(5*MIN);d.read(netted(-130000),f(-130000));every(d,netted(-130000),3,f(-130000));assert.deepEqual(d.held(),[]);assert.deepEqual(d.amounts(),[]);});
test('unknown funding settled during the state: the later Korean fall is its payment',()=>{
  const d=desk(),orders=sale(d),f=p=>({orders,funding:{KR:0,US:0},provisionalKRW:p,unsettledKRW:p});d.read(evening(),f(400000));d.set('2026-11-11T00:06:00');d.restart();d.read(overnight(),f(400000));every(d,overnight(),1,f(0));
  d.go(5*MIN);d.read(netted(-400000),f(0));every(d,netted(-400000),3,f(0));assert.deepEqual(d.held(),[]);assert.deepEqual(d.amounts(),[]);});
test('the first reading ever, provisional: nothing is started from it',()=>{
  const d=desk(),orders=sale(d);d.set('2026-11-11T00:06:00');d.read(overnight(),{orders});assert.throws(()=>d.watch());d.go(HOUR);d.read(netted(),{orders});every(d,netted(),3,{orders});assert.deepEqual(d.amounts(),[]);});
// The same with any amounts: the cash is KIS's, sale netted or not (x: what moved besides), p and u the unknown and total unsettled KRW.
function funded(p,u,{before=null,hours=1,orders:extra=[],...base}={}){const d=desk(),orders=[...sale(d),...extra],o=(p,u,more={})=>({orders,funding:{KR:0,US:0},provisionalKRW:p,unsettledKRW:u,...base,...more});
  d.read(evening(),o(p,u));before?.(d,o);d.set('2026-11-11T00:06:00');d.restart();d.read(overnight(),o(p,u));return {d,o,end:(x,a,b=a,more)=>{d.go(5*MIN);d.read(netted(x),o(a,b,more));every(d,netted(x),3,o(a,b,more));}};}
const RATES=[FX,null];
test('a rise after the pause always shows, whatever happened to unknown funding meanwhile',()=>{
  for(const fx of RATES)for(const [p,u] of [[100000,600000],[0,0],[100000,100000],[700000,700000]]){const {d,o,end}=funded(400000,400000,{fx});every(d,overnight(300000),1,o(p,u));end(300000,p,u);assert.deepEqual(d.amounts(),[['KR',300000]],JSON.stringify([fx,p,u]));assert.deepEqual(d.held(),[]);}});
test('unknown funding paid off in the pause takes out a Korean fall up to it; a real withdrawal beyond it shows as the rest',()=>{
  for(const fx of RATES){for(const [x,rest] of [[-400000,[]],[-250000,[]],[-650000,[['KR',-250000]]]]){const {d,o,end}=funded(400000,400000,{fx});every(d,overnight(),1,o(0,0));end(x,0);assert.deepEqual(d.amounts(),rest,JSON.stringify([fx,x]));assert.deepEqual(d.held(),[]);}
    // Paid in two readings: the amounts add up.
    const {d,o,end}=funded(400000,400000,{fx});every(d,overnight(),0.5,o(150000,150000));every(d,overnight(),0.5,o(0,0));end(-400000,0);assert.deepEqual(d.amounts(),[]);}});
test('a payment used at the end of the pause does not hide a later withdrawal of its amount',()=>{
  const {d,o,end}=funded(400000,400000);every(d,overnight(),1,o(0,0));end(-400000,0);every(d,netted(-800000),3,o(0,0));assert.deepEqual(d.amounts(),[['KR',-400000]]);});
test('a Korean change that cancels a held one is its return, also when unknown funding was paid off in the pause',()=>{
  for(const fx of RATES){const {d,o,end}=funded(300000,300000,{fx,before:(d,o)=>{d.set('2026-11-10T23:30:00');d.read(evening(300000),o(300000,300000));assert.deepEqual(d.held().map(q=>q.amount),[300000]);}});
    every(d,overnight(),1,o(0,0));assert.deepEqual(d.held().map(q=>q.amount),[300000]);d.go(5*MIN);d.read(netted(),o(0,0));assert.deepEqual(d.held(),[]);end(0,0);assert.deepEqual(d.amounts(),[]);}});
test('the first consistent reading is not compared (a U.S. buy of unknown funding appears in it): the pause\'s Korean change is found at the next one',()=>{
  for(const fx of RATES)for(const x of [300000,-300000]){const {d,o,end}=funded(0,0,{fx});every(d,overnight(x),1,o(0,0));d.go(5*MIN);d.read(netted(x),o(500000,500000));assert.deepEqual(d.held(),[]);
    d.go(5*MIN);d.read(netted(x),o(500000,500000));assert.deepEqual(d.held().map(q=>[q.market,q.amount]),[['KR',x]]);end(x,0);assert.equal(d.recorded.reduce((n,f)=>n+f.amount,0),x);}});
test('a false fall held by the version before this fix is left as it is, and goes back when KIS nets the sale',()=>{
  const build=()=>{const d=desk(),orders=sale(d);d.read(evening(),{orders});d.set('2026-11-11T00:06:00');d.restart();d.read(overnight(),{orders,krProvisional:undefined});assert.deepEqual(d.held().map(q=>q.amount),[-(SALE-FEE)]);d.go(20*MIN);d.restart();every(d,overnight(),5,{orders});return {d,orders};};
  for(const x of [0,300000]){const {d,orders}=build();assert.deepEqual(d.held().map(q=>q.amount),[-(SALE-FEE)]);assert.deepEqual(d.amounts(),[]);d.go(5*MIN);d.read(netted(x),{orders});every(d,netted(x),4,{orders});assert.deepEqual(d.held(),[]);assert.deepEqual(d.amounts(),x?[['KR',x]]:[]);}});
test('a U.S. change held through a pause is recorded at the 4-day bound, not before',()=>{
  const {d,orders}=night({},0.25);every(d,overnight(),95,{orders,us:700},HOUR);assert.deepEqual(d.amounts(),[]);every(d,overnight(),3,{orders,us:700},HOUR);assert.deepEqual(d.amounts(),[['US',200]]);});
test('the comparison starts again after a pause (another Korean basis): the pause\'s evidence goes with it and hides nothing later',()=>{
  const {d,o}=funded(400000,400000);every(d,overnight(),1,o(0,0));assert.equal(d.watch().settled.filter(e=>e.paused).length,1);const w=d.watch();w.basis={...w.basis,KR:'another'};d.save(w);
  d.go(5*MIN);d.read(netted(),o(0,0));assert.deepEqual(d.watch().settled,[]);assert.equal(d.watch().krPaused,undefined);every(d,netted(),48,o(0,0),HOUR);every(d,netted(-400000),3,o(0,0));assert.deepEqual(d.amounts(),[['KR',-400000]]);});
test('main passes the provisional mark of the Korean reading in use',()=>{
  const src=fs.readFileSync(path.join(__dirname,'../electron/main.cjs'),'utf8');assert.match(src,/flowDetector\.observe\(s\.accountKey,\{[^\n]*krProvisional:Boolean\(s\.settlementProvisional\)/);});
