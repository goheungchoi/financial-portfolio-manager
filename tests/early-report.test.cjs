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
// back:false: an age close returns nothing, as before V2.
function desk({attach=true,release=undefined,yes=false,back=true}={}){const on={attach};const db=new DatabaseSync(':memory:');let t=K('2026-12-10T15:00:00');const clock=()=>t;let f,rec,fd,perf;const settled=[];
  const open=()=>{perf=new PerformanceHistory(db,clock);fd=new FlowDetector(db,perf,clock);rec=new FundingTransfers(db,{performance:perf,clock,log:()=>{}});f=new InFlight(db,clock,{returnDouble:back,...(release===undefined?{}:{releaseAtAttach:release})});f.onSettled=(a,x)=>settled.push([x.orderId,x.why]);
    const c=performanceCorrections(db,{inFlight:f});perf.corrections=(a,rows)=>c.byDay(a,rows);perf.settlement=a=>f.snapshot(a);};open();
  const ft=new FundingTracker(db,clock),hold=new UsBalanceHold({clock});let used=null;const found=[];
  const ids=tr=>({openOrderIds:new Set(tr.open.filter(p=>p.side==='Buy').map(p=>String(p.id))),openBuysUSD:tr.buysUSD,reportedOpenIds:reportedOpenIds(tr),attached:f.attached(A)});
  const firstSeen=new Map();const read=({kr=KR0,cash=0,pending=0,buyKRW=0,orders=[],fx=FX,worth=null,failUS=false}={})=>{orders=orders.map(o=>{const k=o.id+':'+o.filled;if(!firstSeen.has(k))firstSeen.set(k,t);return {...o,filledObservedAt:firstSeen.get(k)};});const ts=new Date(t).toISOString(),shares=worth??orders.reduce((n,o)=>n+o.filled*o.fillPrice,0);
    const raw={accountKey:A+':US',environment:'live',timestamp:ts,cash,pendingSaleProceeds:pending,fx:{usdKRW:fx,timestamp:ts},holdings:shares?[{symbol:'X',quantity:1,price:shares}]:[],unsettled:{buyKRW:Math.round(buyKRW),sellKRW:Math.round(pending*fx)},raw:{}};
    const h=hold.accept(raw);if(!h.held&&!h.provisional){ft.annotate(raw,fx);used=raw;}const korea={accountKey:A,environment:'live',timestamp:ts,cash:kr,settledCash:kr,holdings:[]};
    if(!h.held){f.observe(A,{us:used,orders,fx,krwGroups:rec.current(A).krwRouteGroups,funding:rec.current(A),netting:h.provisional?null:rec.peekNet(A,{us:used,orders,fx,...ids(f.current(A))}),attachable:on.attach&&!h.provisional?x=>yes||rec.peekAttach(A,{us:used,orders,fx,...x}):null});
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
// V2: what an unmatched report had already deducted of a buy that closes by age comes back as the gain that undoes the loss.
const returns=d=>d.f.evidence.events(A).filter(e=>e.kind==='piece-closed'&&e.side==='Buy').map(e=>[e.why,e.usd??null,e.returnedUSD??0]);
const given=d=>returns(d).reduce((n,x)=>n+x[2],0);
const unchanged=(a,b)=>{const rows=d=>JSON.stringify([d.db.prepare('SELECT * FROM nav_history').all(),d.db.prepare('SELECT * FROM flow_watch').all(),d.detected(),d.transfers(),d.f.explained(A,{since:0}),d.f.openCorrections(A)]).replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g,'id');assert.equal(rows(a),rows(b),'stored values, flows and the detector\'s total');};
const pairOf=run=>{const a=run({}),b=run({back:false});unchanged(a,b);return [a,b];};
test('V2: two equal buys and one report: the report comes back once when they close by age, and the index ends where it started',()=>{
  const [d,old]=pairOf(opts=>{const {d,s}=early({pending:900},{opts,orders:t=>[order('X',350,t),order('Y',350,t)]});every(d,s,12,14);assert.ok(d.index()<0.97,'deducted twice while open');every(d,s,15,18);assert.deepEqual(d.f.current(A).open,[]);return d;});
  assert.deepEqual(returns(d).map(x=>x[0]),['age','age']);assert.equal(given(d),350,'the report\'s amount, not both buys\'');assert.ok(Math.abs(old.index()-1)>0.03,'before: the loss stayed');assert.ok(Math.abs(d.index()-1)<1e-6,'index '+d.index());});
test('V2: KIS settles the report first: nothing comes back twice',()=>{
  for(const n of [1,2]){const [d]=pairOf(opts=>{const {d,s}=early({cash:900},{opts,orders:t=>[order('X',350,t),order('Y',350,t)]});d.go(MIN);const s2={...s,buyKRW:910000};d.read(s2);every(d,s2,12,14);
    d.set('2026-12-15T08:25:00');const p=n===1?{...s2,cash:550,buyKRW:455000}:{...s2,cash:200,buyKRW:0};d.read(p);every(d,p,15,18);return d;});assert.ok(Math.abs(d.index()-1)<1e-6,n+': index '+d.index()+' '+JSON.stringify(returns(d)));assert.deepEqual(d.f.current(A).open,[]);assert.deepEqual(d.detected(),[]);}});
test('V2: a buy listed in parts after a report it does not fit until it is whole',()=>{
  const [d,old]=pairOf(opts=>{const d=desk({...opts,attach:false}),pre={pending:700};d.read(pre);d.set('2026-12-11T23:30:00');const t=d.now()-20000,part=n=>order('X',3.5,t,{quantity:100,filled:n,status:n<100?'Partially filled':'Filled',resultCosts:null});
    d.read({...pre,buyKRW:455000});d.go(MIN);d.read({...pre,buyKRW:455000,orders:[part(30)]});d.go(MIN);const s={...pre,buyKRW:455000,orders:[part(100)]};d.read(s);d.restart();every(d,s,12,18);return d;});
  assert.equal(given(d),350);assert.ok(Math.abs(d.index()-1)<1e-6,'index '+d.index());assert.ok(Math.abs(old.index()-1)>0.03);});
test('V2: a report the recorder tied to its buy was never deducted twice: nothing comes back',()=>{
  const [d,old]=pairOf(opts=>{const {d,s}=(()=>{const d=desk(opts),pre={cash:900};d.read(pre);d.set('2026-12-11T23:30:00');const t=d.now()-20000,X=order('X',350,t),Y=order('Y',350,t);d.read({...pre,orders:[X]});d.go(MIN);d.read({...pre,orders:[X]});d.go(MIN);const s={...pre,orders:[X,Y]};d.read(s);d.go(MIN);const r={...s,buyKRW:455000};d.read(r);return {d,s:r};})();every(d,s,12,18);return d;});
  assert.equal(given(d),0);assert.equal(d.index(),old.index());assert.ok(Math.abs(d.index()-1)<1e-6);});
test('V2: a matched buy, one no report doubled, one from before tracking and one paid before it was seen return nothing',()=>{
  {const {d,s}=early({pending:700});every(d,s,12,18);assert.equal(given(d),0,'matched');}
  {const d=desk(),pre={pending:700};d.read(pre);d.set('2026-12-11T23:30:00');const s={...pre,orders:[order('X',350,d.now()-20000)]};d.read(s);every(d,s,12,18);assert.deepEqual(returns(d),[['age',350,0]],'never reported');}
  for(const first of [0,455000]){const d=desk();let s={pending:700,buyKRW:first,orders:[order('X',350,d.now()-3600000)]};d.read(s);d.go(MIN);s={...s,buyKRW:first+260000};d.read(s);assert.equal(d.f.current(A).open.length,1);assert.equal(d.f.current(A).open[0].unresolved.why==='reported before seen',first>0);for(const k of [11,14,15,16])every(d,s,k,k);assert.deepEqual(returns(d),[['age',350,0]],'before tracking');}
  {const d=desk(),pre={cash:900};d.read(pre);d.set('2026-12-11T23:30:00');const t=d.now()-20000;d.read({cash:550,buyKRW:455000});d.go(MIN);const s={cash:550,buyKRW:455000,orders:[order('X',350,t)]};d.read(s);assert.equal(d.f.current(A).open[0]?.unresolved?.why,'paid before seen');d.go(MIN);s.buyKRW+=260000;d.read(s);assert.equal(d.f.current(A).open[0]?.unresolved?.why,'paid before seen');every(d,s,12,18);assert.equal(given(d),0,'paid before seen');}});
test('V2: what a paired credit stood for is taken off first; a report that may be the fewest buys is used first, a tied one by its amount',()=>{
  const {d,s}=early({pending:900},{orders:t=>[order('X',350,t),order('Y',350,t)]});every(d,s,12,14);const st=d.state();st.credit={Buy:[{cents:35000,at:d.now()}],Sell:[]};d.f.save(A,st);every(d,s,15,16);assert.deepEqual(returns(d),[['age',350,0],['age',350,350]]);
  const log=()=>({evidence:[[700,['A','B']],[300,['A']],[320,['A','C']]].map(([amount,open])=>({channel:'reported',side:'Buy',kind:'unmatched',amount,open}))}),used=x=>x.evidence.map(e=>e.usedCents??0);
  const a=log();assert.equal(InFlight.spendDouble(a,['A'],30000),30000);assert.deepEqual(used(a),[0,30000,0]);assert.equal(InFlight.spendDouble(a,['B'],80000),70000,'never more than the report');
  const b=log();InFlight.spendDouble(b,['A'],32000,true);assert.deepEqual(used(b),[0,0,32000]);});
test('V2: the tracker alone: a buy in a recorder group, and one from before tracking, return nothing though a report is left',()=>{
  const run=({groups=[],before=false,unread=false,extra=0})=>{let t=K('2026-12-11T22:00:00');const f=new InFlight(new DatabaseSync(':memory:'),()=>t),X=order('X',350,before?t-3600000:t+30000),read=(buyKRW,orders,g=[])=>f.observe(A,{us:{environment:'live',timestamp:new Date(t).toISOString(),cash:900,pendingSaleProceeds:0,unsettled:{buyKRW,sellKRW:0}},orders,fx:FX,funding:unread?null:{reportedGroups:g}});
    const base=before?455000:0;read(base,before?[X]:[]);t+=MIN;read(base,[X]);t+=MIN;read(base+260000,[X]);t+=MIN;read(base+455000,[X],groups);t+=MIN;read(base+455000+extra,[X],groups);t=K('2026-12-17T12:00:00');read(base+455000+extra,[X],groups);return f.evidence.events(A).filter(e=>e.kind==='piece-closed').map(e=>[e.why,e.returnedUSD??0]);};
  assert.deepEqual(run({}),[['age',350]]);const g=k=>[{orders:['X'],reportedKRW:k}];assert.deepEqual(run({groups:g(455000),extra:260000}),[['age',0]],'all of it covered');assert.deepEqual(run({groups:g(260000)}),[['age',150]],'the part the group does not cover is deducted, and reported');assert.deepEqual(run({unread:true}),[['age',0]],'the recorder could not be read');assert.deepEqual(run({before:true}),[['age',0]]);});
// The tracker alone, a minute a step: [KRW KIS reports, the orders, {cash, funding, fx}]; then past the age rule. What each order's closes returned.
const alone=(steps,first=0)=>{let t=K('2026-12-11T22:00:00');const f=new InFlight(new DatabaseSync(':memory:'),()=>t),at=t,read=([buy,orders=[],{cash=2000,funding={},fx=FX,netting=null}={}])=>f.observe(A,{us:{environment:'live',timestamp:new Date(t).toISOString(),cash,pendingSaleProceeds:0,unsettled:{buyKRW:buy*FX,sellKRW:0}},orders:orders.map(([id,usd,of=usd,placed=30000])=>order(id,of/100,at+placed,{quantity:100,filled:Math.round(100*usd/of),status:usd<of?'Partially filled':'Filled',resultCosts:null})),fx,funding,netting});
  read([first]);for(const s of steps){t+=MIN;read(s);}t=K('2026-12-17T12:00:00');read(steps.at(-1));assert.deepEqual(f.current(A).open,[]);const out={};for(const e of f.evidence.events(A))if(e.kind==='piece-closed')(out[e.orderId]??=[]).push(e.why+':'+(e.returnedUSD??0));return out;};
const tied=(id,usd)=>({reportedGroups:[{orders:[id],reportedKRW:usd*FX}]});
test('V2: a rest left by short evidence returns what a report had deducted of it, and nothing when a won-settled group covers it',()=>{const X=[['X',350]],steps=f=>[[0,X],[200,X],[540,X],[540,X,{funding:f}]];
  assert.deepEqual(alone(steps({})),{X:['age:10']});assert.deepEqual(alone(steps({krwSettledGroups:[{orders:['X'],reportedKRW:455000,paidUSD:0}]})),{X:['age:0']});
  assert.deepEqual(alone(steps({krwSettledGroups:[{orders:['X'],reportedKRW:455000,paidUSD:346}]})),{X:['age:6']},'4 of the 10 covered');
  const p=[['X',105,350]],g={reportedGroups:[{orders:['X'],reportedKRW:200*FX}]};assert.deepEqual(alone([[0,p],[200,p],[200,X],[350,X],[480,X],[480,X,{funding:g}]]),{X:['age:105','age:45']},'two pieces share one cover of 200, with 280 of the reports left');});
test('V2: what uses a report up: its settlement, KIS\'s zero; a cash movement is no report',()=>{
  const two=[['X',350],['Y',250]];assert.deepEqual(alone([[0,two],[200,two],[400,two],[50,two,{cash:1650}]]),{X:['evidence:0'],Y:['age:50']},'X settled: 350 of the 400 used');
  const part=[['X',153,340]],whole=[['X',340]];assert.deepEqual(alone([[0,part],[330,part],[330,whole],[0,whole,{cash:1847}]]),{X:['zero-report:0','age:177']},'153 of the 330 used at the zero');
  const same=[['X',350],['Y',350]];assert.deepEqual(alone([[0,same],[0,same,{cash:1800}]]),{X:['age:0'],Y:['age:0']},'a cash fall that fits neither');
  const X=[['X',350]];assert.deepEqual(alone([[600],[200,X,{netting:{settledKRW:600*FX,newKRW:200*FX}}],[200,X]]),{X:['age:200']},'a settlement and a new report in one reading: the new one');
  assert.deepEqual(alone([[0,X],[200,X],[200,X,{fx:null}]]),{X:['age:0']},'no rate at the close');});
test('V2: a group uses its report at the report\'s own rate, once, also past a reading of the recorder that failed; each settlement draws on it once',()=>{const two=[['X',350],['Y',350]];
  assert.deepEqual(alone([[0,two],[350,two],[350,two,{funding:tied('X',350),fx:1400}],[350,two]]),{X:['age:0'],Y:['age:0']},'nothing left over at another rate');
  const jitter=[];for(let k=0;k<8;k++)jitter.push([600,[['X',350]],{fx:k%2?1300:1400}]);assert.deepEqual(alone([[600],[600,[['X',350]]],...jitter]),{X:['age:0']},'a report that only the rate moves deducts nothing more');
  assert.deepEqual(alone([[600],[600,[['X',350]]],[550,[['X',350]],{fx:1100}]]),{X:['age:0']},'more dollars at a lower rate, though the won fell');
  assert.deepEqual(alone([[700,[['X',350]]]],500),{X:['age:200']},'what KIS already reported when tracking began is not part of the rise');
  assert.deepEqual(alone([[0,two],[350,two],[700,two],[700,two,{funding:tied('X',350)}],[700,two,{funding:null}],[700,two,{funding:tied('X',350)}]]),{X:['age:0'],Y:['age:350']});
  const four=[['X',350],['Y',350],['Z',350],['W',350]],g={funding:tied('X',350)};assert.deepEqual(Object.values(alone([[0,four],[350,four],[700,four],[1050,four],[1050,four,g],[700,four,{...g,cash:1650}],[350,four,{...g,cash:1300}],[350,four,{cash:1300}]])).flat().sort(),['age:0','age:0','age:0','age:350']);});
test('V2: a buy placed after a report is not one it may be, though it fits once whole',()=>{const after=p=>alone([[350],[350,[['X',105,350,p]]],[350,[['X',350,350,p]]]]);
  assert.deepEqual(after(30000),{X:['age:105','age:245']});assert.deepEqual(after(90000),{X:['age:0','age:0']});});
test('V2: only the return series takes it; an older close without the amount, and a superseded piece, count as before',()=>{
  const {d,s}=early({pending:900},{orders:t=>[order('X',350,t),order('Y',350,t)]});every(d,s,12,18);const at=K('2026-12-16T00:00:00'),whole=d.f.explained(A,{since:at,sides:['Buy']}).usd,less=d.f.explained(A,{since:at,sides:['Buy'],lessReturned:true}).usd;
  assert.equal(whole,700);assert.equal(less,350);const pids=new Set(d.f.evidence.events(A).filter(e=>e.kind==='piece-closed').map(e=>e.pieceId));assert.equal(d.f.explained(A,{since:at,sides:['Buy'],lessReturned:true,excludePieces:pids}).usd,0);
  const old=early({pending:900},{opts:{back:false},orders:t=>[order('X',350,t),order('Y',350,t)]});every(old.d,old.s,12,18);assert.equal(old.d.f.explained(A,{since:at,sides:['Buy'],lessReturned:true}).usd,700);
  const read=n=>fs.readFileSync(path.join(__dirname,'..','electron',n),'utf8');assert.ok(read('performance-corrections.cjs').includes('lessReturned:true'));for(const n of ['main.cjs','flow-detector.cjs','settlement-baseline.cjs'])assert.ok(!read(n).includes('lessReturned'),n);
  assert.match(read('main.cjs'),/krwGroups:c\.krwRouteGroups,funding:c\}/);});
test('V2: random lives closing by age: stored values and flows as without it, and no index further from the truth where no flow was detected',()=>{let helped=0;
  for(let seed=1;seed<=(Number(process.env.EARLY_SEEDS)||60);seed++){const run=opts=>{const r=rng(seed),sizes=Array.from({length:2+Math.floor(r()*3)},()=>[250,250,350][Math.floor(r()*3)]),T=sizes.reduce((a,b)=>a+b,0),pre={cash:r()<0.5?T+200:Math.round(T*0.4)},d=desk(opts);d.read(pre);d.set('2026-12-11T22:10:00');d.read(pre);
      const t0=d.now(),join=r()<0.6,b=sizes.map((usd,i)=>{const k=join?0:i*3,e=r()<0.6;return {usd,report:k+1+(e?0:1),list:k+(e?2:1),o:order('B'+i,usd,t0+k*MIN+10000)};});if(r()<0.5)b.at(-1).report=99;let s;for(let k=1;k<=12;k++){d.go(MIN);if(r()<0.15)d.restart();s={...pre,orders:b.filter(x=>x.list<=k).map(x=>x.o),buyKRW:b.filter(x=>x.report<=k).reduce((n,x)=>n+x.usd*FX,0)};d.read(s);}
      // Every other life: KIS takes one reported buy, or all of them, in dollars before the age close.
      const paid=seed%2&&pre.cash>=T?(r()<0.6?[b.find(x=>x.report<99)]:b.filter(x=>x.report<99)).filter(Boolean):[],sum=paid.reduce((n,x)=>n+x.usd,0);every(d,s,12,14);if(sum){d.set('2026-12-15T08:25:00');s={...s,cash:pre.cash-sum,buyKRW:s.buyKRW-sum*FX};d.read(s);}
      every(d,s,15,18);assert.deepEqual(d.f.current(A).open,[]);return d;};const a=run({}),b=run({back:false});unchanged(a,b);assert.ok(given(a)<=2000);if(a.detected().length)continue;const i=Math.abs(a.index()-1),j=Math.abs(b.index()-1);assert.ok(i<=j+1e-9,'seed '+seed+': '+j+' -> '+i);assert.ok(i<3e-4,'seed '+seed+' index '+a.index());if(j-i>1e-4)helped++;}
  assert.ok(helped>0);});
