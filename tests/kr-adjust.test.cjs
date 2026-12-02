// kr-adjust (found in live use; artifacts/reviews/2026-12-02-agent-review/kr-adjust-note.md): when a won-paid U.S. buy is
// booked paid (from KIS's exchange, or by the Korean fall, S3a-2), its Korean transfer legs are brought to exactly what
// KIS took, from the legs actually booked (the report's leg keeps that day's figure when KIS re-rates the reported total);
// what the flow detector leaves out is unchanged; a one-time repair at start corrects a leg 1.6.4 computed from the
// re-rated figure with the wrong sign. Made-up figures; a made-up account and order.
const test=require('node:test');const assert=require('node:assert/strict');const {DatabaseSync}=require('node:sqlite');
const {PerformanceHistory}=require('../electron/performance.cjs');const {FundingTransfers}=require('../electron/funding-transfers.cjs');const {BrokerBalances}=require('../electron/broker-raw.cjs');
const FX=1340,K=s=>Date.parse(s+'+09:00');
function rig(){const db=new DatabaseSync(':memory:');let t=K('2026-11-09T22:00:00');const clock=()=>t,notes=[];const perf=new PerformanceHistory(db,clock);
  const f=new FundingTransfers(db,{performance:perf,clock,log:(a,b)=>notes.push(a+' | '+b)}),bb=new BrokerBalances(db,clock);
  const us=(cash,buyKRW,orders,dncl,x={})=>{const raw={usd:{frcr_dncl_amt_2:cash},summary:{tot_dncl_amt:dncl,ustl_buy_amt_smtl:buyKRW}},ts=new Date(t).toISOString();bb.record('A','US',{raw,timestamp:ts});
    if(!x.provisional)f.observeUS('A',{us:{cash,timestamp:ts,pendingSaleProceeds:0,unsettled:{buyKRW,sellKRW:0},raw},orders,fx:FX,openOrderIds:new Set(x.open??[]),openBuysUSD:x.openUSD??0});};
  const kr=settled=>{const ts=new Date(t).toISOString();bb.record('A','KR',{raw:{dnca_tot_amt:settled},timestamp:ts});f.observeKR('A',{korea:{cash:settled,settledCash:settled,timestamp:ts}});};
  const o={id:'o1',side:'Buy',filled:1,fillPrice:100,market:'US',accountKey:'A:US',createdAt:t,filledObservedAt:t,resultCosts:{netCash:-100}};
  const krLegs=()=>perf.flows('A').filter(x=>x.market==='KR'&&x.id.startsWith('funding:o1:')).reduce((n,x)=>n+x.amount,0);
  const dump=()=>JSON.stringify(db.prepare('SELECT * FROM funding_transfers ORDER BY key').all())+JSON.stringify(db.prepare('SELECT * FROM cash_flows ORDER BY id').all());
  return {db,f,perf,notes,us,kr,o,krLegs,dump,to:s=>{t=K(s);},leg:id=>perf.flows('A').find(x=>x.id==='funding:o1:'+id)};}
// Reported at ₩134,000 (booked so at the report), then re-rated by KIS to each figure of `rerates`.
function reported(rerates){const w=rig();w.us(0,0,[],3000000);w.kr(3000000);w.to('2026-11-09T23:00:00');w.us(0,0,[w.o],3000000,{open:['o1'],openUSD:100});
  w.to('2026-11-09T23:36:00');w.us(0,134000,[w.o],3000000);rerates.forEach((x,k)=>{w.to('2026-11-10T0'+(k+1)+':00:00');w.us(0,x,[w.o],3000000);});return w;}

for(const rerates of [[132000],[133000,132000]]){
  test(`re-rated ${rerates.length===1?'once':'twice'} before settling, the exchange path: the Korean legs total exactly what KIS took; the detector's share is unchanged`,()=>{
    const w=reported(rerates);assert.equal(w.f.rows('A')[0].reportedKRW,132000,'reportedKRW follows KIS');assert.equal(w.leg('out').amount,-134000,'the report\'s leg keeps its figure');
    w.to('2026-11-11T07:02:00');w.us(-100,0,[w.o],3000000,{provisional:true});w.to('2026-11-11T07:08:00');w.us(0,0,[w.o],2867000);// F = 133,000
    const e0=w.f.current('A').explained.KR;w.to('2026-11-11T07:29:00');w.kr(2867000);
    assert.equal(w.f.rows('A')[0].state,'booked');assert.equal(w.leg('kr-adjust').amount,1000);assert.equal(w.krLegs(),-133000,'legs total -F');
    assert.match(w.leg('kr-adjust').note,/KIS took ₩133,000 for the KRW of a U\.S\. buy, not the ₩134,000 booked for it before\./);
    assert.equal(w.f.current('A').explained.KR-e0,132000-133000,'R - F, as before');});
  test(`re-rated ${rerates.length===1?'once':'twice'} before settling, the Korean-fall path (S3a-2): the legs total the fall; the detector's share is unchanged`,()=>{
    const w=reported(rerates);w.to('2026-11-11T07:08:00');w.us(0,0,[w.o],3000000);assert.equal(w.f.rows('A')[0].state,'awaiting-kr');
    const e0=w.f.current('A').explained.KR;w.to('2026-11-11T07:39:00');w.kr(2867000);
    const r=w.f.rows('A')[0];assert.equal(r.state,'booked');assert.equal(r.paidKRW,133000,'the fall kept on the row');assert.equal(w.leg('kr-adjust').amount,1000);assert.equal(w.krLegs(),-133000);
    assert.equal(w.f.current('A').explained.KR,e0,'a plain group adds nothing, as before');});
}
test('no adjust when the legs already total what KIS took (within ₩1); a group stored with no Korean leg is pinned in k1-step C2',()=>{
  const w=reported([]);w.to('2026-11-11T07:08:00');w.us(0,0,[w.o],3000000);w.to('2026-11-11T07:39:00');w.kr(2866000);assert.equal(w.leg('kr-adjust'),undefined);assert.equal(w.krLegs(),-134000);
});
test('the repair at start: a 1.6.4-shaped leg (from the re-rated figure, wrong sign) is replaced under the same id and day; a second start writes nothing',()=>{
  const w=reported([132000]);w.to('2026-11-11T07:02:00');w.us(-100,0,[w.o],3000000,{provisional:true});w.to('2026-11-11T07:08:00');w.us(0,0,[w.o],2867000);w.to('2026-11-11T07:29:00');w.kr(2867000);
  // As 1.6.4 wrote it: R - F = -1,000 instead of +1,000.
  const good=w.leg('kr-adjust');w.perf.removeFlow('A',good.id);w.perf.addFlow('A',{...good,amount:-1000});assert.equal(w.krLegs(),-135000);
  const e0=w.f.current('A').explained.KR;const r=w.f.repairAdjusts('A');
  assert.deepEqual(r.map(x=>[x.key,x.day,x.from,x.to]),[['o1',good.day,-1000,1000]]);assert.equal(w.krLegs(),-133000);assert.equal(w.leg('kr-adjust').day,good.day);
  assert.equal(w.f.current('A').explained.KR,e0,'flows only');assert.ok(w.notes.some(n=>/U\.S\. buy funding corrected \| o1: the transfer adjustment for this U\.S\. buy on .* was ₩-1,000 and is now ₩1,000.*the account value was never affected/.test(n)));
  const d=w.dump();assert.deepEqual(w.f.repairAdjusts('A'),[]);assert.equal(w.dump(),d,'a second start writes nothing');
});
test('the repair leaves an old-path group whose paying fall was never kept, and writes nothing when all legs agree',()=>{
  const w=reported([132000]);w.to('2026-11-11T07:08:00');w.us(0,0,[w.o],3000000);w.to('2026-11-11T07:39:00');w.kr(2867000);
  // As the old path left it: no adjust and no paidKRW on the row.
  const leg=w.leg('kr-adjust');w.perf.removeFlow('A',leg.id);const row=w.f.rows('A')[0];const {paidKRW,...old}=row;w.f.put('A',row.key,old);
  const d=w.dump();assert.deepEqual(w.f.repairAdjusts('A'),[]);assert.equal(w.dump(),d,'left as it is');
  const v=reported([]);const d2=v.dump();assert.deepEqual(v.f.repairAdjusts('A'),[]);assert.equal(v.dump(),d2);
});
