// Exchange evidence (found in live use; artifacts/reviews/2026-12-02-agent-review/awaiting-kr-design.md): a K1 group KIS
// settled is marked exchanged from KIS's exchange in its stored U.S. readings (the USD deposit back up by the group's
// dollars from below zero and the won deposit down by F within [R, R x 1.015], in one reading) and booked at the next
// Korean reading, so a deposit landing in the same Korean interval as the payment no longer hides it, the Korean value never
// jumps before that reading, and several groups settled the same morning each find their own fall. Made-up figures; a
// made-up account and orders.
const test=require('node:test');const assert=require('node:assert/strict');const {DatabaseSync}=require('node:sqlite');
const {PerformanceHistory}=require('../electron/performance.cjs');const {FundingTransfers}=require('../electron/funding-transfers.cjs');const {BrokerBalances}=require('../electron/broker-raw.cjs');
const V=require('../electron/valuation.cjs');
const FX=1340,K=s=>Date.parse(s+'+09:00');
function rig(){const db=new DatabaseSync(':memory:');let t=K('2026-11-09T23:00:00');const clock=()=>t,notes=[];const perf=new PerformanceHistory(db,clock);
  const f=new FundingTransfers(db,{performance:perf,clock,log:(a,b)=>notes.push(a+' | '+b)}),bb=new BrokerBalances(db,clock);let kr=null,korea=null,usSnap=null;
  const b=(id,usd)=>({id,side:'Buy',filled:1,fillPrice:usd,market:'US',accountKey:'A:US',createdAt:t,filledObservedAt:t,resultCosts:{netCash:-usd}});
  // A U.S. reading: stored as KIS gave it; fed to the recorder unless provisional (mid-settlement, as main.cjs does).
  const us=(cash,buyKRW,orders,dncl,x={})=>{const raw={usd:{frcr_dncl_amt_2:cash},summary:{tot_dncl_amt:dncl,ustl_buy_amt_smtl:buyKRW}},ts=new Date(t).toISOString();bb.record('A','US',{raw,timestamp:ts});
    const s={accountKey:'A:US',environment:'live',cash,timestamp:ts,pendingSaleProceeds:0,unsettled:{buyKRW,sellKRW:0},raw,holdings:[],fx:{usdKRW:FX,timestamp:ts}};
    if(!x.provisional){usSnap=s;f.observeUS('A',{us:s,orders,fx:FX,openOrderIds:new Set(x.open??[]),openBuysUSD:x.openUSD??0});}};
  const krRead=(settled,x={})=>{const ts=new Date(t).toISOString();if(!x.unchanged)bb.record('A','KR',{raw:{dnca_tot_amt:settled,prvs_rcdl_excc_amt:settled},timestamp:ts});kr=settled;korea={accountKey:'A',environment:'live',cash:settled,settledCash:settled,timestamp:ts,holdings:[]};f.observeKR('A',{korea});};
  // What the flow detector compares at a Korean reading: the Korean basis (D+2 cash less the KRW not yet seen leaving) and
  // what the recorder says to leave out (explained.KR, its fund('KR')).
  const mark=()=>{const c=f.current('A');return {basis:kr-c.krwUnpaidKRW,expl:c.explained.KR};};
  const unexplained=(a,z)=>z.basis-a.basis-(z.expl-a.expl);
  // The Korean value the app records (valuation.marketValue, as main.cjs uses), its daily-loss figure with it.
  const value=()=>{const v=V.marketValue('KR',{korea,us:usSnap,fx:{usdKRW:FX},funding:f.current('A'),now:t});return v?[v.low,v.loss.low]:null;};
  return {db,f,notes,b,us,krRead,mark,unexplained,value,to:s=>{t=K(s);},row:k=>f.rows('A').find(r=>r.key===k),state:()=>f.rows('A').map(r=>r.key+':'+r.state).sort(),flows:()=>perf.flows('A').map(x=>[x.id.replace('funding:',''),x.market,x.amount])};}
// K1 buys (no U.S. cash), each reported the next morning; the won deposit 3,000,000.
function reported(buys=[['o1',100,134000]]){const w=rig();w.us(0,0,[],3000000);w.krRead(3000000);const os=[];let rep=0;
  for(const [id,u,krw] of buys){w.to('2026-11-09T23:41:00');const o=w.b(id,u);os.push(o);w.us(0,rep,os,3000000,{open:[id],openUSD:u});w.to('2026-11-10T09:0'+os.length+':00');rep+=krw;w.us(0,rep,os,3000000);}
  return {w,o:os[0],os};}

test('this morning\'s shape: the deposit and the payment in one Korean interval; marked at the exchange, booked at the Korean reading; the detector sees the deposit only',()=>{
  const {w,o}=reported();assert.equal(w.row('o1').state,'krw');const before=w.mark(),v0=w.value();
  w.to('2026-11-11T07:02:00');w.us(-100,0,[o],3000000,{provisional:true});// KIS settled from the USD deposit
  w.to('2026-11-11T07:04:00');w.us(-100,0,[o],9000000,{provisional:true});// a deposit
  w.to('2026-11-11T07:08:00');w.us(0,0,[o],8865000);// the exchange: +$100, -₩135,000 (0.75% over R)
  assert.equal(w.row('o1').state,'exchanged');assert.deepEqual(w.row('o1').exchange,{F:135000,at:K('2026-11-11T07:08:00'),evidence:'us-exchange'});
  assert.deepEqual(w.value(),v0,'the value does not move before the Korean reading');assert.equal(w.f.current('A').krwUnpaidKRW,134000);
  w.to('2026-11-11T07:29:00');w.krRead(8865000);
  const r=w.row('o1');assert.equal(r.state,'booked');assert.equal(r.via,'krw');assert.equal(r.krPaidAt,K('2026-11-11T07:08:00'));assert.equal(r.exchangedKRW,135000);assert.equal(r.evidence,'us-exchange');
  assert.equal(w.f.current('A').krwUnpaidKRW,0,'no second deduction');assert.deepEqual(w.value(),[8865000,8865000],'cash, nothing deducted');
  assert.equal(w.unexplained(before,w.mark()),6000000,'the detector sees the deposit, not the deposit less the payment');
  assert.deepEqual(w.flows(),[['o1:out','KR',-134000],['o1:in','US',100],['o1:kr-adjust','KR',-1000]],'the transfer totals what KIS exchanged');
  w.to('2026-11-13T09:00:00');w.krRead(8865000);assert.equal(w.row('o1').state,'booked','a later expiry date finds it booked');
});
test('before the fix the same readings left the deposit less the payment and the group waiting (the case found in live use)',()=>{
  const {w,o}=reported();const before=w.mark();w.to('2026-11-11T07:02:00');w.us(-100,0,[o],3000000,{provisional:true});w.to('2026-11-11T07:04:00');w.us(-100,0,[o],9000000,{provisional:true});
  w.db.exec("DELETE FROM broker_balances WHERE market='US'");w.to('2026-11-11T07:08:00');w.us(0,0,[o],8865000);
  assert.equal(w.row('o1').state,'awaiting-kr');w.to('2026-11-11T07:29:00');w.krRead(8865000);assert.equal(w.unexplained(before,w.mark()),5865000);
});
test('the usual shape: the value as the code before gave it (no spike), the fall booked once, the detector sees nothing',()=>{
  const {w,o}=reported();const before=w.mark(),seen=[w.value()];w.to('2026-11-11T07:02:00');w.us(-100,0,[o],3000000,{provisional:true});
  w.to('2026-11-11T07:08:00');w.us(0,0,[o],2865000);seen.push(w.value());w.to('2026-11-11T07:23:00');w.us(0,0,[o],2865000);seen.push(w.value());
  w.to('2026-11-11T07:39:00');w.krRead(2865000);seen.push(w.value());
  assert.deepEqual(seen.map(v=>v[0]),[2866000,2866000,2866000,2865000],'never above the value before (the day\'s high and peak see no spike)');assert.deepEqual(seen.map(v=>v[1]),[2866000,2866000,2866000,2865000]);
  assert.equal(w.row('o1').state,'booked');assert.equal(w.unexplained(before,w.mark()),0,'the fall is the payment and its spread');
});
test('two and three groups settled the same morning, exchanged in separate readings and in one; one Korean reading: each booked, no false withdrawal',()=>{
  {const {w,os}=reported([['o1',100,134000],['o2',60,80400]]);const before=w.mark();
    w.to('2026-11-11T07:02:00');w.us(-160,0,os,3000000,{provisional:true});w.to('2026-11-11T07:07:00');w.us(-60,0,os,2865000,{provisional:true});w.to('2026-11-11T07:08:00');w.us(0,0,os,2784000);
    assert.deepEqual(w.state(),['o1:exchanged','o2:exchanged']);w.to('2026-11-11T07:39:00');w.krRead(2784000);
    assert.deepEqual(w.state(),['o1:booked','o2:booked']);assert.equal(w.unexplained(before,w.mark()),0,'no withdrawal detected');assert.equal(w.f.current('A').krwUnpaidKRW,0);}
  const three=[['o1',100,134000],['o2',60,80400],['o3',45,60300]];
  {const {w,os}=reported(three);const before=w.mark();
    w.to('2026-11-11T07:02:00');w.us(-205,0,os,3000000,{provisional:true});w.to('2026-11-11T07:08:00');w.us(0,0,os,3000000-276700);// one exchange for all three
    assert.deepEqual(w.state(),['o1:exchanged','o2:exchanged','o3:exchanged']);w.to('2026-11-11T07:39:00');w.krRead(2723300);
    assert.deepEqual(w.state(),['o1:booked','o2:booked','o3:booked']);assert.equal(w.unexplained(before,w.mark()),0);assert.equal(w.row('o1').exchangedKRW+w.row('o2').exchangedKRW+w.row('o3').exchangedKRW,276700,'the parts total KIS\'s won');}
  {const {w,os}=reported(three);const before=w.mark();// three separate exchanges, one Korean reading
    w.to('2026-11-11T07:02:00');w.us(-205,0,os,3000000,{provisional:true});w.to('2026-11-11T07:05:00');w.us(-105,0,os,2865000,{provisional:true});w.to('2026-11-11T07:07:00');w.us(-45,0,os,2784000,{provisional:true});
    w.to('2026-11-11T07:08:00');w.us(0,0,os,2723250);w.to('2026-11-11T07:39:00');w.krRead(2723250);assert.deepEqual(w.state(),['o1:booked','o2:booked','o3:booked']);assert.equal(w.unexplained(before,w.mark()),0);
    assert.ok(['o1','o2','o3'].every(k=>w.row(k).evidence==='us-exchange'),'each from its own exchange');}
});
test('nothing marked: a Korean reading inside the pair (changed, or only the recorder\'s last read); F above the band; F below R; a deposit in the exchange reading; a pair over 30 minutes apart',()=>{
  const base=w=>{w.to('2026-11-11T07:02:00');w.us(-100,0,[w.o],3000000,{provisional:true});w.to('2026-11-11T07:04:00');w.us(-100,0,[w.o],9000000,{provisional:true});};
  for(const [label,go,next] of [
    ['a changed Korean reading inside',w=>{w.to('2026-11-11T07:06:00');w.krRead(8865000);},8865000],
    ['an unchanged Korean read inside (the recorder\'s read time)',w=>{w.to('2026-11-11T07:06:00');w.krRead(3000000,{unchanged:true});},8865000],
    ['above 1.5%',()=>{},9000000-136100],['below R',()=>{},9000000-133000],
  ]){const r=reported();r.w.o=r.o;base(r.w);go(r.w);r.w.to('2026-11-11T07:08:00');r.w.us(0,0,[r.o],next);assert.equal(r.w.row('o1').state,'awaiting-kr',label);assert.equal(r.w.f.current('A').krwUnpaidKRW,134000,label);}
  {const {w,o}=reported();w.to('2026-11-11T07:02:00');w.us(-100,0,[o],3000000,{provisional:true});w.to('2026-11-11T07:08:00');w.us(0,0,[o],8865000);assert.equal(w.row('o1').state,'awaiting-kr','the won deposit rose: no exchange pair');}
  {const {w,o}=reported();w.to('2026-11-11T07:02:00');w.us(-100,0,[o],3000000,{provisional:true});w.to('2026-11-11T12:08:00');w.us(0,0,[o],2865000);assert.equal(w.row('o1').state,'awaiting-kr','five hours apart');}
  {const {w,o}=reported();w.o=o;base(w);w.to('2026-11-11T07:08:00');w.us(0,0,[o],9000000-136100);assert.equal(w.notes.filter(n=>/outside 0 to 1\.5% above/.test(n)).length,1,'said once');
    w.to('2026-11-11T07:10:00');w.us(0,0,[o],9000000-136100);assert.equal(w.notes.filter(n=>/outside 0 to 1\.5% above/.test(n)).length,1,'not again for the same reading');}
});
test('ambiguous: two waiting groups of the same dollars, or one group and a set of two with the same dollars and won: none marked, said; the old path settles them',()=>{
  for(const buys of [[['a1',100,134000],['a2',100,134000]],[['o1',100,134000],['o2',60,80400],['o3',40,53600]]]){const {w,os}=reported(buys);
    w.to('2026-11-11T07:02:00');w.us(-os.reduce((n,o)=>n+o.fillPrice,0),0,os,3000000,{provisional:true});const total=os.reduce((n,o)=>n+o.fillPrice,0);w.to('2026-11-11T07:08:00');w.us(-total+100,0,os,2865000,{provisional:true});// $100 for ₩135,000: fits two ways
    w.to('2026-11-11T07:13:00');w.us(0,0,os,2865000-135000,{provisional:true});w.to('2026-11-11T07:14:00');w.us(0,0,os,2730000);// the rest, then a consistent reading
    assert.equal(w.f.rows('A').filter(r=>r.state==='exchanged').length,0,buys.length+' groups');assert.ok(w.notes.some(n=>/fits more than one awaiting U\.S\. buy; none is booked/.test(n)));}
});
test('expiry with nothing seen: the deduction ends without a detected deposit, and the line says what the app could not see',()=>{
  const {w,o}=reported();w.to('2026-11-11T07:08:00');w.us(0,0,[o],3000000);assert.equal(w.row('o1').state,'awaiting-kr');w.to('2026-11-11T07:13:00');w.krRead(3000000);const before=w.mark();
  w.to('2026-11-12T09:30:00');w.krRead(3000000);assert.equal(w.row('o1').state,'unmatched');assert.equal(w.row('o1').releasedExplained,true);
  assert.equal(w.unexplained(before,w.mark()),0,'no phantom deposit');assert.ok(w.notes.some(n=>/saw no Korean cash fall and no exchange in the U\.S\. readings.*not counted as a deposit/.test(n)));
});
test('catch-up at start: books a waiting group whose fall is behind it; an unmatched one without touching what the detector leaves out; repeats write nothing; nothing on a record without such a group',()=>{
  const prep=w=>{w.to('2026-11-11T07:02:00');w.us(-100,0,[w.o],3000000,{provisional:true});w.to('2026-11-11T07:04:00');w.us(-100,0,[w.o],9000000,{provisional:true});
    w.to('2026-11-11T07:08:00');w.f.exchangeScan=()=>[];w.us(0,0,[w.o],8865000);delete w.f.exchangeScan;};
  const {w,o}=reported();w.o=o;prep(w);w.to('2026-11-11T07:29:00');w.krRead(8865000);assert.equal(w.row('o1').state,'awaiting-kr');const before=w.mark();
  const r=w.f.catchUp('A');assert.deepEqual(r.map(x=>x.keys),[['o1']]);assert.equal(w.row('o1').state,'booked');assert.equal(w.row('o1').evidence,'us-exchange (catch-up)');assert.equal(w.row('o1').krPaidAt,K('2026-11-11T07:08:00'));
  assert.equal(w.unexplained(before,w.mark()),0,'the deduction\'s end is left out; the fall was already read (07:29)');assert.deepEqual(w.value(),[8865000,8865000]);
  const dump=()=>JSON.stringify(w.db.prepare('SELECT * FROM funding_transfers ORDER BY key').all())+JSON.stringify(w.db.prepare('SELECT * FROM cash_flows ORDER BY id').all());
  const d1=dump();assert.deepEqual(w.f.catchUp('A'),[]);assert.equal(dump(),d1,'a second start does nothing');
  // A waiting group with no Korean reading after the exchange yet: marked exchanged, booked at that reading.
  {const u=reported();u.w.o=u.o;prep(u.w);u.w.f.catchUp('A');assert.equal(u.w.row('o1').state,'exchanged');u.w.to('2026-11-11T07:29:00');u.w.krRead(8865000);assert.equal(u.w.row('o1').state,'booked');}
  // Unmatched (expired by an older version, its deduction already ended): re-booked, explainedKR untouched.
  {const u=reported();u.w.o=u.o;prep(u.w);u.w.f.exchangeScan=()=>[];u.w.to('2026-11-12T09:30:00');u.w.krRead(8865000);delete u.w.f.exchangeScan;assert.equal(u.w.row('o1').state,'unmatched');
    const e1=u.w.f.current('A').explained.KR;u.w.f.catchUp('A');assert.equal(u.w.row('o1').state,'booked');assert.equal(u.w.f.current('A').explained.KR,e1);assert.ok(u.w.row('o1').unmatchedThen);}
  // Unmatched with no pair in the stored readings: left unmarked, a candidate for a later start.
  {const u=reported();u.w.to('2026-11-11T07:08:00');u.w.us(0,0,[u.o],3000000);u.w.to('2026-11-12T09:30:00');u.w.krRead(3000000);assert.equal(u.w.row('o1').state,'unmatched');
    const m0=JSON.stringify(u.w.f.meta('A'));assert.deepEqual(u.w.f.catchUp('A'),[]);assert.equal(JSON.stringify(u.w.f.meta('A')),m0,'nothing written');}
  const n=rig();n.us(0,0,[],3000000);n.krRead(3000000);const m0=JSON.stringify(n.f.meta('A'));assert.deepEqual(n.f.catchUp('A'),[]);assert.equal(JSON.stringify(n.f.meta('A')),m0);
});
test('a failure inside the step leaves everything as it was (one transaction)',()=>{
  const {w,o}=reported();w.to('2026-11-11T07:02:00');w.us(-100,0,[o],3000000,{provisional:true});w.to('2026-11-11T07:04:00');w.us(-100,0,[o],9000000,{provisional:true});
  w.to('2026-11-11T07:08:00');w.f.exchangeScan=()=>[];w.us(0,0,[o],8865000);delete w.f.exchangeScan;w.to('2026-11-11T07:29:00');w.krRead(8865000);
  const dump=()=>JSON.stringify(w.db.prepare('SELECT * FROM funding_transfers ORDER BY key').all())+JSON.stringify(w.db.prepare('SELECT * FROM cash_flows ORDER BY id').all());const d0=dump();
  const put=w.f.put.bind(w.f);let n=0;w.f.put=(a,k,v)=>{if(++n===2)throw new Error('disk');return put(a,k,v);};
  assert.throws(()=>w.f.catchUp('A'),/disk/);w.f.put=put;assert.equal(dump(),d0);
});
// The report is read in the U.S. evening session (23:30 KST), before Korean midnight, so it is dated a day early; KIS may
// exchange on the second Korean morning after it. Three Korean business days by date: taken; the next day: refused.
test('the window counts three Korean business days from a report read before Korean midnight: Mon 23:36 to Wed taken; Fri 23:36 to Tue taken, Wed refused',()=>{
  const run=(report,exchange)=>{const w=rig();w.to(report.replace('23:36','22:00'));w.us(0,0,[],3000000);w.krRead(3000000);const o=w.b('o1',100);w.to(report.replace('23:36','23:00'));w.us(0,0,[o],3000000,{open:['o1'],openUSD:100});
    w.to(report);w.us(0,134000,[o],3000000);w.to(exchange.replace('07:08','07:02'));w.us(-100,0,[o],3000000,{provisional:true});w.to(exchange);w.us(0,0,[o],2865000);return w.row('o1').state;};
  assert.equal(run('2026-11-09T23:36:00','2026-11-11T07:08:00'),'exchanged','Mon 23:36 to Wed 07:08');
  assert.equal(run('2026-11-13T23:36:00','2026-11-16T07:08:00'),'exchanged','Fri 23:36 to Mon');assert.equal(run('2026-11-13T23:36:00','2026-11-17T07:08:00'),'exchanged','Fri 23:36 to Tue');
  assert.equal(run('2026-11-13T23:36:00','2026-11-18T07:08:00'),'awaiting-kr','Fri 23:36 to Wed: refused');
});
test('the funding check never reads this recorder: the ledger and the engine take nothing from it',()=>{
  const fs=require('node:fs'),path=require('node:path');for(const f of ['funding-ledger.cjs','settlement-check.cjs','buying-power.cjs'])assert.equal(/funding-transfers|krwUnpaid|fundingOf/.test(fs.readFileSync(path.join(__dirname,'../electron',f),'utf8')),false,f);
});
