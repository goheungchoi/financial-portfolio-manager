'use strict';
// V1 (found in live use): KIS reported a U.S. buy awaiting settlement a reading before the app listed its fill, and the buy
// was deducted twice, as the report no buy explained and as the fill in flight. The tracker now matches the report to the one
// set of whole orders it fits. Tracker, recorder, value, record and detector wired as main.cjs wires them; invented data only.
// EARLY_SEEDS=n raises the random runs.
const test=require('node:test');const assert=require('node:assert/strict');const {DatabaseSync}=require('node:sqlite');const fs=require('node:fs'),path=require('node:path');
const {InFlight,value,marketValue,coveredInFlight,splitContext,reportedOpenIds}=require('../electron/valuation.cjs');const {FundingTracker}=require('../electron/integrated-settlement.cjs');
const {FundingTransfers}=require('../electron/funding-transfers.cjs');const {PerformanceHistory}=require('../electron/performance.cjs');const {FlowDetector}=require('../electron/flow-detector.cjs');
const {UsBalanceHold}=require('../electron/settlement-check.cjs');const {performanceCorrections}=require('../electron/performance-corrections.cjs');
const A='acct',FX=1300,KR0=10000000,K=s=>Date.parse(s+'+09:00'),c2=v=>Math.round(v*100)/100,MIN=60000,DAY=86400000;
const order=(id,usd,at,x={})=>({id,market:'US',symbol:'NYSE:'+id,side:'Buy',status:'Filled',quantity:1,filled:1,fillPrice:usd,resultCosts:{netCash:-usd},createdAt:at,filledObservedAt:at,...x});
// attach:false: the app as it was. release: the won room freed at the match. failUS: the recorder's reading is lost once.
// yes: the recorder's dry run always agrees, so a test reaches the tracker's own guards.
function desk({attach=true,release=undefined,yes=false}={}){const on={attach};const db=new DatabaseSync(':memory:');let t=K('2026-12-10T15:00:00');const clock=()=>t;let f,rec,fd,perf;const settled=[];
  const open=()=>{perf=new PerformanceHistory(db,clock);fd=new FlowDetector(db,perf,clock);rec=new FundingTransfers(db,{performance:perf,clock,log:()=>{}});f=new InFlight(db,clock,release===undefined?{}:{releaseAtAttach:release});f.onSettled=(a,x)=>settled.push([x.orderId,x.why]);
    const c=performanceCorrections(db,{inFlight:f});perf.corrections=(a,rows)=>c.byDay(a,rows);perf.settlement=a=>f.snapshot(a);};open();
  const ft=new FundingTracker(db,clock),hold=new UsBalanceHold({clock});let used=null;const found=[];
  const ids=tr=>({openOrderIds:new Set(tr.open.filter(p=>p.side==='Buy').map(p=>String(p.id))),openBuysUSD:tr.buysUSD,reportedOpenIds:reportedOpenIds(tr),attached:f.attached(A)});
  const firstSeen=new Map();const read=({kr=KR0,cash=0,pending=0,buyKRW=0,orders=[],fx=FX,worth=null,failUS=false}={})=>{orders=orders.map(o=>{const k=o.id+':'+o.filled;if(!firstSeen.has(k))firstSeen.set(k,t);return {...o,filledObservedAt:firstSeen.get(k)};});const ts=new Date(t).toISOString(),shares=worth??orders.reduce((n,o)=>n+o.filled*o.fillPrice,0);
    const raw={accountKey:A+':US',environment:'live',timestamp:ts,cash,pendingSaleProceeds:pending,fx:{usdKRW:fx,timestamp:ts},holdings:shares?[{symbol:'X',quantity:1,price:shares}]:[],unsettled:{buyKRW:Math.round(buyKRW),sellKRW:Math.round(pending*fx)},raw:{}};
    const h=hold.accept(raw);if(!h.held&&!h.provisional){ft.annotate(raw,fx);used=raw;}const korea={accountKey:A,environment:'live',timestamp:ts,cash:kr,settledCash:kr,holdings:[]};
    if(!h.held){f.observe(A,{us:used,orders,fx,krwGroups:rec.current(A).krwRouteGroups,netting:h.provisional?null:rec.peekNet(A,{us:used,orders,fx,...ids(f.current(A))}),attachable:on.attach&&!h.provisional?x=>yes||rec.peekAttach(A,{us:used,orders,fx,...x}):null});
      if(!h.provisional&&!failUS)rec.observeUS(A,{us:used,orders,fx,...ids(f.current(A))});}
    rec.observeKR(A,{korea,orders:[]});const route=rec.current(A),tr=f.current(A),input={korea,us:used,fx:{usdKRW:fx},inFlight:tr,funding:route,now:t};
    found.push(...fd.observe(A,{usExplained:x=>f.explained(A,x),krCash:kr-route.krwUnpaidKRW,usCash:used.cash+used.pendingSaleProceeds-Math.max(0,tr.buysUSD-coveredInFlight(tr,route,fx))+tr.sellsUSD-route.usUSD-rec.unfinishedUSD(A,f.attached(A)),fx,orders,attributedKRW:route.attributedKRW,provisionalKRW:route.provisionalKRW,
      provisionalOutsideKRW:Math.max(0,route.provisionalKRW-(splitContext(used,tr,route,fx)?.reportedInFlightUSD??0)*fx),unsettledKRW:used.unsettled.buyKRW,funding:route.explained,krwUnpaid:route.krwUnpaidKRW,readAt:{KR:t,US:Date.parse(used.timestamp)}}).filter(x=>x.detected));
    const v=value(input);perf.record(A,{totals:{KRW:v.markets.KR.equity.low,USD:v.markets.US.equity.low,equityKRW:v.combined.low},cash:{},rows:[],fx:{usdKRW:fx},valuation:v});
    return {low:Math.round(v.combined.low),high:Math.round(v.combined.high),KR:Math.round(v.markets.KR.equity.low),US:c2(v.markets.US.equity.low),loss:c2(marketValue('US',input).loss.low)*fx+marketValue('KR',input).loss.low,provisional:route.provisionalKRW,open:tr.open.map(p=>p.usd),held:h.held};};
  const d={read,db,update:()=>{on.attach=true;open();return d;},settled,found,go:ms=>{t+=ms;},set:s=>{t=K(s);},now:()=>t,restart:open,get f(){return f;},get rec(){return rec;},get fd(){return fd;},get perf(){return perf;},
    states:()=>rec.rows(A).map(r=>[r.state,r.usd,r.reportedKRW]),transfers:()=>perf.flows(A).filter(x=>x.transfer).map(x=>[x.market,x.amount]),detected:()=>perf.flows(A).filter(x=>!x.transfer).map(x=>[x.market,x.amount]),held:()=>fd.pending(A).map(x=>[x.market,x.amount]),
    index:()=>perf.series(A,'COMBINED').at(-1).index,state:()=>f.state(A)};return d;}
const every=(d,x,from,to)=>{const out=[];for(let k=from;k<=to;k++)for(const h of ['10','20','23']){d.set(`2026-12-${k}T${h}:00:00`);out.push(d.read(x));}return out;};
// KIS reports 350 at 23:30; the app lists the fill a minute later.
function early(pre,{opts={},usd=350,krw=usd*FX,orders=null,before=null}={}){const d=desk(opts);d.read(pre);d.set('2026-12-11T23:29:00');d.read({...pre,...before?.(d)});d.set('2026-12-11T23:30:00');const sent=d.now()-20000;d.read({...pre,buyKRW:krw,...before?.(d)});
  d.set('2026-12-11T23:31:00');const o=orders?orders(sent,d):[order('X',usd,sent)],s={...pre,buyKRW:krw,orders:o};const at=d.read(s);return {d,s,at,o,sent};}
// The same buy listed a minute before KIS reports it: what the app has always handled.
function ordinary(pre,{krw=455000}={}){const d=desk();d.read(pre);d.set('2026-12-11T23:29:00');d.read(pre);d.set('2026-12-11T23:30:00');const o=[order('X',350,d.now()-20000)];d.read({...pre,orders:o});d.set('2026-12-11T23:31:00');const s={...pre,buyKRW:krw,orders:o};return {d,s,at:d.read(s)};}
const clean=(d,{index=1}={})=>{assert.deepEqual(d.detected(),[]);assert.deepEqual(d.held(),[]);assert.ok(Math.abs(d.index()-index)<1e-4,'index '+d.index());assert.deepEqual(d.f.current(A).open,[]);};

test('paid from dollars: deducted once from the fill\'s reading, through settlement, with no flow and no index change',()=>{
  const {d,s,at}=early({pending:700}),T=KR0+700*FX;assert.deepEqual([at.low,at.high,at.loss,at.provisional,at.open],[T,T,T,0,[]]);assert.deepEqual(d.states(),[['us',350,455000]]);
  for(const r of every(d,s,12,14))assert.equal(r.low,T);d.set('2026-12-15T08:25:00');const p={...s,pending:0,cash:350,buyKRW:0};assert.equal(d.read(p).low,T);for(const r of every(d,p,15,18))assert.equal(r.low,T);
  clean(d);assert.deepEqual(d.states().map(x=>x[0]),['booked']);assert.deepEqual(d.transfers(),[]);
  const old=early({pending:700},{opts:{attach:false}});assert.equal(old.at.low,T-455000,'before: deducted twice');});
test('paid in won, to its end: the transfer is booked at the match, the Korean fall ends it, nothing is detected',()=>{
  const {d,s,at}=early({});assert.deepEqual([at.low,at.high,at.KR,at.US,at.loss],[KR0,KR0,KR0-455000,350,KR0]);assert.deepEqual(d.transfers().sort(),[['KR',-455000],['US',350]]);every(d,s,12,14);
  d.set('2026-12-15T08:24:00');assert.equal(d.read({...s,cash:-350,buyKRW:0}).held,true);d.set('2026-12-15T08:25:00');const p={...s,kr:KR0-455000,buyKRW:0};assert.equal(d.read(p).low,KR0);for(const r of every(d,p,15,18))assert.equal(r.low,KR0);
  clean(d);assert.deepEqual(d.states().map(x=>x[0]),['booked']);assert.equal(d.transfers().length,2);});
test('paid partly in each: only the won part is a transfer',()=>{const {d,s,at}=early({cash:200}),T=KR0+200*FX;assert.deepEqual(at,ordinary({cash:200}).at);assert.equal(at.low,T);assert.deepEqual(d.transfers().sort(),[['KR',-195000],['US',150]]);
  every(d,s,12,14);d.set('2026-12-15T08:24:00');d.read({...s,cash:-150,buyKRW:0});d.set('2026-12-15T08:25:00');const p={...s,cash:0,kr:KR0-195000,buyKRW:0};d.read(p);for(const r of every(d,p,15,18))assert.equal(r.low,T);clean(d);});
test('an order listed in parts after its report is matched once it is whole, at its whole amount',()=>{
  for(const flagged of [false,true]){const d=desk(),pre={pending:700};d.read(pre);d.set('2026-12-11T23:30:00');const sent=d.now()-20000,part=n=>order('X',3.5,sent,{quantity:100,filled:n,status:n<100?'Partially filled':'Filled',resultCosts:null});
    if(flagged)d.read({...pre,orders:[part(30)]});d.go(MIN);d.read({...pre,buyKRW:455000,orders:flagged?[part(30)]:[]});d.go(MIN);if(!flagged)assert.deepEqual(d.read({...pre,buyKRW:455000,orders:[part(30)]}).open,[105],'30 of 100 does not fit');
    d.go(MIN);const s={...pre,buyKRW:455000,orders:[part(100)]},r=d.read(s);assert.deepEqual([r.low,r.open],[KR0+910000,[]]);assert.deepEqual(d.states(),[['us',350,455000]]);every(d,s,12,18);clean(d);}});
test('one report for two buys, and a report that came while another buy was open',()=>{
  const two=early({pending:900},{usd:500,orders:t=>[order('X',300,t),order('Y',200,t)]});assert.deepEqual([two.at.low,two.at.open],[KR0+900*FX,[]]);assert.deepEqual(two.d.states(),[['us',500,650000]]);
  let z;const other=early({pending:900},{before:d=>({orders:[z??=order('Z',120,d.now()-MIN)]}),orders:t=>[z,order('X',350,t)]});assert.deepEqual([other.at.low,other.at.open],[KR0+900*FX,[120]]);
  other.d.go(MIN);const r=other.d.read({...other.s,buyKRW:455000+156000});assert.deepEqual([r.low,r.open],[KR0+900*FX,[]],'its own report then settles the other');every(other.d,{...other.s,buyKRW:611000},12,18);clean(other.d);});
test('not matched: two buys it fits, two reports that fit, an order placed after the report, another amount, a sale, a recorder that cannot carry it',()=>{
  assert.deepEqual(early({pending:900},{orders:t=>[order('X',350,t),order('Y',350,t)]}).at.open,[350,350]);
  assert.deepEqual(early({pending:900},{orders:(t,d)=>[order('X',350,d.now()-5000)]}).at.open,[350],'placed after the report');
  assert.deepEqual(early({pending:900},{orders:t=>[order('X',300,t)]}).at.open,[300]);
  const d=desk(),pre={pending:900};d.read(pre);d.set('2026-12-11T23:30:00');const t=d.now()-20000;d.read({...pre,buyKRW:455000});d.go(MIN);d.read({...pre,buyKRW:910000});d.go(MIN);assert.deepEqual(d.read({...pre,buyKRW:910000,orders:[order('X',350,t)]}).open,[350],'two reports fit');
  d.go(MIN);assert.deepEqual(d.read({...pre,buyKRW:910000,orders:[order('X',350,t),order('Y',350,t)]}).open,[350,350],'two reports, two equal buys: not told apart');
  const gone=desk();gone.read(pre);gone.set('2026-12-11T23:30:00');gone.read({...pre,buyKRW:455000});gone.go(MIN);gone.read({...pre,cash:-0,pending:550});gone.go(MIN);assert.deepEqual(gone.read({...pre,pending:550,orders:[order('X',350,gone.now()-3*MIN)]}).open,[350],'KIS no longer reports it');});
test('a buy already open when the update starts is matched at its first reading; a won buy too',()=>{
  for(const pre of [{pending:700},{}]){const d=desk({attach:false});d.read(pre);d.set('2026-12-11T23:30:00');const t=d.now()-20000;d.read({...pre,buyKRW:455000});d.go(MIN);const s={...pre,buyKRW:455000,orders:[order('X',350,t)]};d.read(s);every(d,s,12,12);
    d.set('2026-12-13T09:00:00');const T=KR0+(pre.pending??0)*FX;const n=d.update();const r=n.read({...s,buyKRW:458000});assert.equal(r.low,T-3000,'KIS revalued it by 3,000 meanwhile');assert.deepEqual(r.open,[]);every(n,{...s,buyKRW:458000},13,18);clean(n,{index:(T-3000)/T});}});
test('a real deposit or withdrawal in the match\'s own reading is recorded, and nothing else',()=>{
  for(const pre of [{pending:700},{},{cash:200}])for(const x of [300000,-300000])for(const when of ['report','match','later']){const d=desk();d.read(pre);d.set('2026-12-11T23:29:00');d.read(pre);let kr=KR0;const move=w=>{if(w===when)kr+=x;return kr;};
    d.go(MIN);const t=d.now()-20000;d.read({...pre,buyKRW:455000,kr:move('report')});d.go(MIN);const s={...pre,buyKRW:455000,orders:[order('X',350,t)]};d.read({...s,kr:move('match')});if(when==='match')assert.deepEqual(d.held(),[['KR',x]]);d.go(MIN);d.read({...s,kr:move('later')});every(d,{...s,kr},12,18);
    // In the report's own reading unknown funding appears, which was and is not compared.
    assert.deepEqual(d.detected(),when==='report'?[]:[['KR',x]],JSON.stringify([pre,x,when]));assert.deepEqual(d.held(),[]);}});
test('a dollar deposit in the match\'s own reading is recorded at its own amount',()=>{const d=desk(),pre={cash:700};d.read(pre);d.set('2026-12-11T23:30:00');const t=d.now()-20000;d.read({...pre,buyKRW:455000});d.go(MIN);const s={cash:900,buyKRW:455000,orders:[order('X',350,t)]};d.read(s);every(d,s,12,18);assert.deepEqual(d.detected(),[['US',200]]);});
test('the app stops between the two records of a match: nothing is held, and nothing is recorded',()=>{
  for(const pre of [{pending:700},{},{cash:200}])for(const gone of [false,true]){const d=desk(),T=KR0+((pre.pending??0)+(pre.cash??0))*FX;d.read(pre);d.set('2026-12-11T23:30:00');const t=d.now()-20000;d.read({...pre,buyKRW:455000});d.go(MIN);const s={...pre,buyKRW:455000,orders:[order('X',350,t)]};
    const r=d.read({...s,failUS:true});assert.deepEqual([r.low,r.open],[T,[]],'deducted once meanwhile');assert.deepEqual(d.held(),[],'not held: the match the recorder has not taken up is known');d.restart();d.go(MIN);
    if(gone&&pre.pending){const p={...s,pending:0,cash:350,buyKRW:0};assert.equal(d.read(p).low,T);every(d,p,12,18);}else{assert.equal(d.read(s).low,T);assert.equal(d.states()[0][2],455000);every(d,s,12,14);}
    assert.deepEqual(d.detected(),[],JSON.stringify([pre,gone]));assert.deepEqual(d.held(),[]);}});
test('the second record made only after KIS took the payment: the buy was payable in dollars before it, so no transfer is booked',()=>{const d=desk(),pre={pending:360},T=KR0+360*FX;d.read(pre);d.set('2026-12-11T23:30:00');const t=d.now()-20000;d.read({...pre,buyKRW:455000});d.go(MIN);
  const s={...pre,buyKRW:455000,orders:[order('X',350,t)]};d.read({...s,failUS:true});d.restart();d.go(MIN);const p={...s,pending:0,cash:10,buyKRW:0};assert.equal(d.read(p).low,T);every(d,p,12,18);assert.deepEqual(d.transfers(),[]);clean(d);});
test('a match waits out a reading in which another buy settles, and any paired credit',()=>{const d=desk(),pre={cash:900};d.read(pre);d.set('2026-12-10T23:00:00');const z=order('Z',200,d.now());d.read({...pre,orders:[z]});d.go(MIN);d.read({...pre,orders:[z],buyKRW:260000});
  d.set('2026-12-11T23:30:00');const t=d.now()-20000;d.read({...pre,orders:[z],buyKRW:715000});d.go(MIN);const s={cash:700,buyKRW:455000,orders:[z,order('X',350,t)]};assert.deepEqual(d.read(s).open,[350]);
  const st=d.state();st.credit={Buy:[{cents:5000,at:d.now()}],Sell:[]};const bare=JSON.parse(JSON.stringify(st));bare.credit.Buy=[];d.f.save(A,st);d.go(MIN);assert.equal(d.read(s).open.length,1);d.f.save(A,bare);d.go(MIN);assert.deepEqual([d.read(s).open,d.read(s).low],[[],KR0+900*FX]);});
test('its payment shown before KIS drops the report is its own, not a later equal buy\'s',()=>{const {d,s,sent}=early({cash:700});d.set('2026-12-14T23:29:00');d.read({...s,cash:350});d.go(MIN);d.read({...s,cash:350,orders:[...s.orders,order('Y',350,sent+3*DAY)]});assert.deepEqual(d.f.current(A).open.map(p=>[p.id,p.unresolved?.why??null]),[['Y',null]]);});
test('an order of which an earlier part was already settled by its own report is left as it is',()=>{const d=desk(),pre={pending:700};d.read(pre);d.set('2026-12-11T23:20:00');const t=d.now()-20000,part=n=>order('X',3.5,t,{quantity:100,filled:n,resultCosts:null});d.read({...pre,orders:[part(30)]});d.go(MIN);d.read({...pre,orders:[part(30)],buyKRW:136500});d.go(MIN);d.read({...pre,orders:[part(30)],buyKRW:455000});
  d.go(MIN);assert.deepEqual(d.read({...pre,orders:[part(100)],buyKRW:455000}).open,[245]);});
test('the order\'s reserved cash: kept until KIS settles the report or the age rule, or freed at the match',()=>{
  const run=(release,end)=>{const {d,s}=early({pending:700},{opts:{release}});const at=[...d.settled];every(d,s,12,14);const before=[...d.settled];if(end==='settled'){d.set('2026-12-15T08:25:00');d.read({...s,pending:0,cash:350,buyKRW:0});}else every(d,s,15,18);return [at,before,d.settled];};
  assert.deepEqual(run(true,'settled'),[[['X','evidence']],[['X','evidence']],[['X','evidence']]]);assert.deepEqual(run(true,'age')[2],[['X','evidence']],'once');
  assert.deepEqual(run(false,'settled'),[[],[],[['X','evidence']]]);assert.deepEqual(run(false,'age'),[[],[],[['X','age']]]);assert.deepEqual(run(undefined,'age'),run(false,'age'),'kept unless decided otherwise');});
test('KIS\'s rate differs a little from the app\'s: matched, deducted once at KIS\'s amount as an ordinary buy is, with no flow',()=>{
  for(const k of [0.996,0.998,1.002,1.004]){const {d,s,at}=early({pending:700},{krw:Math.round(455000*k)}),o=ordinary({pending:700},{krw:Math.round(455000*k)});assert.deepEqual(at,o.at,String(k));assert.deepEqual(at.open,[]);every(d,s,12,18);assert.deepEqual([d.detected(),d.held()],[[],[]]);}});
const dump=d=>JSON.stringify(['inflight_settlement','funding_transfers','flow_watch','nav_history'].map(t=>d.db.prepare(`SELECT * FROM ${t}`).all()).concat([d.f.evidence.events(A),d.settled,d.detected(),d.transfers()])).replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g,'id');
test('a report and a buy further apart than the fee bound ($1 or 0.5%) are not matched: everything is as without the match, on every route',()=>{
  // KIS reports k of the buy, the rest two readings after the fill is listed, and settles all of it on the 15th.
  const run=(pre,k,attach,usd=350)=>{const full=usd*FX,part=Math.round(full*k),{d,s,at}=early(pre,{opts:{attach},usd,krw:part,orders:t=>[order('X',usd,t)]});d.go(MIN);d.read(s);d.go(MIN);const all={...s,buyKRW:full};d.read(all);every(d,all,12,14);
    const cash=pre.cash??0,u=Math.min(cash,usd),won=(usd-u)*FX;d.set('2026-12-15T08:24:00');if(won){d.read({...all,cash:cash-usd,buyKRW:0});d.go(MIN);}const p={...all,cash:cash-u,kr:KR0-won,buyKRW:0};d.read(p);const last=every(d,p,15,19).at(-1);return {d,at,last};};
  for(const pre of [{cash:700},{},{cash:200}]){const T=KR0+(pre.cash??0)*FX,tag=JSON.stringify(pre);
    for(const k of [0.994,0.96,1.006,1.04]){const on=run(pre,k,true),off=run(pre,k,false);assert.deepEqual(on.at.open,[350],tag+k);assert.equal(dump(on.d),dump(off.d),tag+k);if(k<1){assert.equal(on.last.low,T,tag+k);clean(on.d);}}
    const near=run(pre,0.996,true);assert.deepEqual([near.at.open,near.last.low],[[],T],tag);clean(near.d);}
  assert.deepEqual(run({cash:700},0.992,true,100).at.open,[],'a small buy: within $1');assert.deepEqual(run({cash:700},0.988,true,100).at.open,[100]);});
test('the recorder\'s reading of a match is lost and the next one also brings a new unknown report: nothing is held or recorded',()=>{
  for(const pre of [{cash:900},{},{cash:200}])for(const restart of [true,false])for(const lost of [1,2]){const d=desk(),cash=pre.cash??0,T=KR0+cash*FX,tag=JSON.stringify([pre,restart,lost]);d.read(pre);d.set('2026-12-11T23:30:00');const t=d.now()-20000,X=order('X',350,t),Y=order('Y',200,t+30000);d.read({...pre,buyKRW:455000});
    for(let i=0;i<lost;i++){d.go(MIN);assert.equal(d.read({...pre,buyKRW:455000,orders:[X],failUS:true}).low,T,tag);assert.deepEqual(d.held(),[],tag);}if(restart)d.restart();
    d.go(MIN);d.read({...pre,buyKRW:715000,orders:[X]});assert.deepEqual(d.held(),[],tag);d.go(MIN);const s={...pre,buyKRW:715000,orders:[X,Y]};assert.deepEqual([d.read(s).low,d.rec.unfinishedUSD(A,d.f.attached(A))],[T,0],tag);every(d,s,12,14);
    if(cash===200){assert.deepEqual([d.detected(),d.held()],[[],[]],tag);continue;}// Two buys paid partly in won and settled in one reading: the ordinary limits of a mixed payment.
    d.set('2026-12-15T08:24:00');const u=Math.min(cash,550),won=(550-u)*FX;if(won){d.read({...s,cash:cash-550,buyKRW:0});d.go(MIN);}const p={...s,cash:cash-u,kr:KR0-won,buyKRW:0};d.read(p);every(d,p,15,19);clean(d);}});
test('a deposit in the catch-up reading of a lost match is recorded at its own amount',()=>{const d=desk(),pre={cash:700};d.read(pre);d.set('2026-12-11T23:30:00');const t=d.now()-20000;d.read({...pre,buyKRW:455000});d.go(MIN);const s={...pre,buyKRW:455000,orders:[order('X',350,t)]};d.read({...s,failUS:true});d.restart();d.go(MIN);const p={...s,cash:900};d.read(p);every(d,p,12,18);assert.deepEqual(d.detected(),[['US',200]]);});
test('the detector takes each matched amount off once: a reading without the recorder, or one it could not judge, does not repeat it',()=>{
  const watch=()=>{const db=new DatabaseSync(':memory:');let t=K('2026-12-11T23:30:00');const clock=()=>t,fd=new FlowDetector(db,new PerformanceHistory(db,clock),clock),base={krCash:KR0,usCash:500,fx:FX,unsettledKRW:755000,funding:{KR:0,US:0}};return {fd,now:()=>t,read:x=>{t+=MIN;fd.observe(A,{...base,...x});return fd.pending(A).map(p=>[p.market,p.amount]);}};};
  for(const without of [{attributedKRW:null},{attributedKRW:undefined}]){const w=watch();w.read({provisionalKRW:755000,attributedKRW:0});assert.deepEqual(w.read({provisionalKRW:300000,attributedKRW:455000}),[]);w.read({provisionalKRW:300000,...without});
    assert.deepEqual(w.read({provisionalKRW:300000,attributedKRW:455000,krCash:KR0+500000}),[['KR',500000]],'compared, so the deposit is seen');}
  // Not judged (a U.S. fill with no U.S. cash read) but saved, because the first outside order was seen in it.
  const w=watch();w.read({provisionalKRW:755000,attributedKRW:0});const us=order('U',50,w.now()+30000),out={id:'kis:20261210:1',day:'20261210',market:'KR',symbol:'000001',side:'Buy',quantity:1,filled:1,fillPrice:30000,outside:true,createdAt:w.now()-DAY,resultCosts:{netCash:-30000,basis:'broker'}};
  w.read({provisionalKRW:300000,attributedKRW:455000,usCash:null,orders:[us],outside:[out]});assert.deepEqual(w.read({provisionalKRW:300000,attributedKRW:455000,krCash:KR0+500000,outside:[out]}),[['KR',500000]]);});
test('what never takes part: a rest whose earlier part was settled, a piece marked otherwise, a report over 7 days old (the recorder agreeing to all)',()=>{
  {const d=desk({yes:true}),pre={pending:700};d.read(pre);d.set('2026-12-11T23:20:00');const t=d.now()-20000,part=n=>order('X',3.5,t,{quantity:100,filled:n,resultCosts:null});d.read({...pre,orders:[part(30)]});d.go(MIN);assert.deepEqual(d.read({...pre,orders:[part(30)],buyKRW:136500}).open,[]);d.go(MIN);d.read({...pre,orders:[part(30)],buyKRW:455000});
    d.go(MIN);assert.deepEqual(d.read({...pre,orders:[part(100)],buyKRW:455000}).open,[245],'the rest alone fits the second report, but it is not a whole order');}
  {const d=desk({yes:true}),pre={pending:900};d.read(pre);d.set('2026-12-11T23:20:00');const t=d.now()-20000,part=n=>order('X',3.5,t,{quantity:100,filled:n,resultCosts:null});d.read({...pre,orders:[part(30)]});d.go(MIN);d.read({...pre,orders:[part(30)],buyKRW:136500});d.go(MIN);d.read({...pre,orders:[part(30)],buyKRW:591500});
    d.go(MIN);assert.deepEqual(d.read({...pre,orders:[part(100)],buyKRW:591500}).open,[245],'a report of the whole order\'s amount, when part of it is already settled');}
  const marked=mark=>{const d=desk({yes:true}),pre={pending:700};d.read(pre);d.set('2026-12-11T23:30:00');const t=d.now()-20000;d.read({...pre,buyKRW:455000});const st=d.state();for(const e of st.evidence)if(e.kind==='unmatched')e.kind='kept back';d.f.save(A,st);d.go(MIN);const s={...pre,buyKRW:455000,orders:[order('X',350,t)]};assert.deepEqual(d.read(s).open,[350]);
    const now=d.state();for(const e of now.evidence)if(e.kind==='kept back')e.kind='unmatched';Object.assign(now.open[0],mark);d.f.save(A,now);d.go(MIN);return d.read(s).open;};
  assert.deepEqual(marked({}),[]);assert.deepEqual(marked({unresolved:{why:'reported before seen'}}),[]);
  for(const m of [{pretracking:true},{conflict:true},{zeroReported:true},{unresolved:{why:'paid before seen'}},{unresolved:{why:'evidence short'}}])assert.deepEqual(marked(m),[350],JSON.stringify(m));
  const late=at=>{const d=desk({yes:true}),pre={pending:700};d.read(pre);d.set('2026-12-11T23:30:00');const t=d.now()-20000;d.read({...pre,buyKRW:455000});d.set(at);return d.read({...pre,buyKRW:455000,orders:[order('X',350,t)]}).open;};
  assert.deepEqual(late('2026-12-18T23:29:00'),[]);assert.deepEqual(late('2026-12-18T23:31:00'),[350]);});
test('one report for two buys of different U.S. dates is not matched: everything is as without the match; of one date, or one order listed late, it is',()=>{
  // X and Y placed at the given times, reported as one at 23:30 (the 11th in the U.S.), listed a minute later; KIS settles X on the 15th and Y on the 16th.
  const run=(x,y,attach)=>{const pre={cash:1400},T=KR0+1400*FX,{d,s,at}=early(pre,{opts:{attach},usd:760,orders:()=>[order('X',190,K(x)),...(y?[order('Y',570,K(y))]:[])]});every(d,s,12,14);d.set('2026-12-15T08:24:00');const p={...s,cash:1210,buyKRW:741000};d.read(p);every(d,p,15,15);d.set('2026-12-16T08:24:00');const q={...s,cash:640,buyKRW:0};d.read(q);const last=every(d,q,16,22).at(-1);assert.equal(last.low,T);return {d,at};};
  const late='2026-12-11T23:29:30';for(const x of ['2026-12-11T05:30:00','2026-12-11T13:59:00']){const on=run(x,late,true),off=run(x,late,false);assert.deepEqual(on.at.open,[190,570],x);assert.equal(dump(on.d),dump(off.d));clean(on.d);}
  assert.deepEqual(run('2026-12-11T13:58:00','2026-12-11T13:59:00',true).at.open,[190,570],'placed on one U.S. date, listed on the next: which date KIS traded them is not known');
  assert.deepEqual(early({cash:1400},{usd:760,orders:()=>[order('X',190,K('2026-12-11T14:01:00')),order('Y',570,K(late))]}).at.open,[],'one U.S. date');
  assert.deepEqual(early({cash:1400},{orders:()=>[order('X',350,K('2026-12-11T05:30:00'))]}).at.open,[],'one order');});
test('a matched report is used up: the next equal buy is matched to its own report',()=>{const d=desk(),pre={pending:900};d.read(pre);d.set('2026-12-11T23:30:00');const t=d.now()-20000,X=order('X',350,t),Y=order('Y',350,t+1000);d.read({...pre,buyKRW:455000});d.go(MIN);assert.deepEqual(d.read({...pre,buyKRW:455000,orders:[X]}).open,[]);
  d.go(MIN);d.read({...pre,buyKRW:910000,orders:[X]});d.go(MIN);const s={...pre,buyKRW:910000,orders:[X,Y]};assert.deepEqual([d.read(s).open,d.read(s).low],[[],KR0+900*FX]);assert.deepEqual(d.states(),[['us',350,455000],['us',350,455000]]);});
test('KIS revalues the report before the fill is listed: the buy takes all of the amount it stands at',()=>{const d=desk(),pre={pending:700};d.read(pre);d.set('2026-12-11T23:30:00');const t=d.now()-20000;d.read({...pre,buyKRW:455000});d.go(MIN);d.read({...pre,buyKRW:458000});d.go(MIN);const r=d.read({...pre,buyKRW:458000,orders:[order('X',350,t)]});assert.deepEqual([r.open,r.provisional,d.states()],[[],0,[['us',350,458000]]]);});
test('main.cjs wires the match: the recorder\'s dry run, the matched reports, the amount the detector takes off',()=>{const main=fs.readFileSync(path.join(__dirname,'..','electron','main.cjs'),'utf8');
  assert.match(main,/attachable:us\.settlementProvisional\?null:x=>fundingTransfers\.peekAttach\(s\.accountKey,\{us,/);assert.equal(main.split('attached:inFlight.attached(s.accountKey)').length,3);assert.ok(main.includes('attributedKRW:route?.attributedKRW??null,'));assert.ok(main.includes('fundingTransfers.unfinishedUSD(s.accountKey,inFlight.attached(s.accountKey))'));});

// ---- random runs
function rng(seed){let a=seed>>>0;return ()=>{a=a+0x6D2B79F5>>>0;let t=a;t=Math.imul(t^t>>>15,t|1);t^=t+Math.imul(t^t>>>7,t|61);return ((t^t>>>14)>>>0)/4294967296;};}
// 1 to 4 buys of clearly different amounts, each listed some readings after its order, some in two parts; KIS reports each by itself, before
// (early) or after the listing; every buy is paid in dollars, won or as the money lasts; optionally one deposit. Truth at each reading: the money
// put in (prices do not move, no fees). The low must equal it whenever every reported buy is listed and every listed buy of
// an early report has been read; a buy reported but not yet listed lowers it by its own amount.
function life(seed,{attach=true,allEarly=null}={}){const r=rng(seed),n=1+Math.floor(r()*4),d=desk({attach}),sizes=[110,190,330,570].sort(()=>r()-0.5).slice(0,n),fund=['usd','won','mixed'][Math.floor(r()*3)],T=sizes.reduce((a,b)=>a+b,0);
  const cash=fund==='usd'?T+200:fund==='won'?0:Math.round(T*(0.2+r()*0.6)),dep=r()<0.4?(r()<0.5?1:-1)*Math.round(200000+r()*300000):0,truth0=KR0+cash*FX,steps=[];d.read({cash});d.set('2026-12-11T23:10:00');d.read({cash});
  const b=sizes.map((usd,i)=>{const sent=d.now()+i*5*MIN+10000,e=allEarly??r()<0.6;const report=i*5+1+(e?0:2),list=i*5+(e?2+Math.floor(r()*2):1);return {usd,e,report,list,o:order('B'+i,usd,sent),part:e&&allEarly==null&&r()<0.35};});
  const last=n*5+6,depAt=dep?2+Math.floor(r()*(last-3)):-1;let kr=KR0;const log=[],start=d.now();let touched=false;
  for(let k=1;k<=last;k++){d.go(MIN);if(k===depAt){kr+=dep;touched=b.some(x=>x.report===k);}const whole=x=>x.list+(x.part?1:0)<=k,some=x=>x.part&&!whole(x),shown=x=>some(x)?{...x.o,quantity:100,filled:45,fillPrice:x.usd/100,status:'Partially filled',resultCosts:null}:x.part?{...x.o,quantity:100,filled:100,fillPrice:x.usd/100}:x.o,orders=b.filter(x=>x.list<=k).map(shown),rep=b.filter(x=>x.report<=k);const s=d.read({kr,cash,orders,buyKRW:rep.reduce((a,x)=>a+x.usd*FX,0),worth:b.filter(x=>x.list<=k).reduce((a,x)=>a+x.usd*(some(x)?0.45:1),0)});
    const ahead=rep.filter(x=>!whole(x)).reduce((a,x)=>a+x.usd*FX,0);log.push([k,s.low,truth0+(kr-KR0)-ahead]);}
  const all={kr,cash,orders:b.map(x=>x.part?{...x.o,quantity:100,filled:100,fillPrice:x.usd/100}:x.o),buyKRW:T*FX};for(const x of every(d,all,12,14))log.push(['day',x.low,truth0+(kr-KR0)]);
  // Settlement of all: dollars first, the rest in won, the debit below zero held for a minute.
  const usd=Math.min(cash,T),won=(T-usd)*FX;d.set('2026-12-15T08:24:00');if(won){d.read({...all,cash:cash-T,buyKRW:0});d.go(MIN);}const end={...all,kr:kr-won,cash:cash-usd,buyKRW:0};for(const x of [d.read(end),...every(d,end,15,19)])log.push(['end',x.low,truth0+(kr-KR0)]);
  return {d,log,dep,touched,early:b.filter(x=>x.e).length,fund,ends:log.filter(x=>x[0]==='end').map(x=>x[1]),desc:JSON.stringify({seed,fund,cash,dep,depAt,b:b.map(x=>[x.usd,x.report,x.list,x.part])}),truth:truth0+dep};}
const SEEDS=Number(process.env.EARLY_SEEDS)||80;
test('P: whatever arrives early, the value is the money put in at every reading, a real deposit is the only flow, and the index does not move',()=>{let matched=0,off=0;
  for(let s=1;s<=SEEDS;s++){const x=life(s);// Buys paid partly in won and all settled in one reading: the app's value on that day is not exact, early report or not,
    // so there the run must equal the one whose reports follow the fills.
    const mixed=x.fund==='mixed'?life(s,{allEarly:false}):null;if(mixed)assert.deepEqual(x.ends,mixed.ends,x.desc);
    for(const [k,low,want] of x.log)if(!(mixed&&k==='end'))assert.ok(Math.abs(low-want)<=2,`${x.desc} at ${k}: ${low}, not ${want}`);matched+=x.early;assert.deepEqual(x.d.f.current(A).open,[],x.desc);assert.deepEqual(x.d.held(),[],x.desc);
    const got=x.d.detected();if(!x.touched)assert.deepEqual(got,mixed&&!mixed.touched?mixed.d.detected():mixed?got:x.dep?[['KR',x.dep]]:[],x.desc);if(!x.touched&&!mixed)assert.ok(Math.abs(x.d.index()-1)<1e-4,x.desc+' index '+x.d.index());
    if(x.early&&life(s,{attach:false}).log.some(([,low,want])=>Math.abs(low-want)>2))off++;}
  assert.ok(matched>SEEDS/2);assert.ok(off>SEEDS/3,'without the match the same runs are wrong: '+off);});
test('no early report: every stored row is the same with and without the match',()=>{
  for(let s=1;s<=SEEDS;s++)assert.equal(dump(life(s,{allEarly:false}).d),dump(life(s,{allEarly:false,attach:false}).d),'seed '+s);});
