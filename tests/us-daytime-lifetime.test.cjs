// A U.S. order sent in the KIS daytime session lives until that session ends, not until New York midnight (KIS's notice
// of 2026-12-02: a daytime order not filled is cancelled before pre-market starts; F-KIS-US-HOURS-2026-12). Before the
// fix, one made after 20:00 New York carried that New York date, and the reconcile closed it as "expired at the session
// end" at New York midnight (14:00 KST in winter, 13:00 in summer) while KIS could still fill it until 04:00 New York,
// and only that day's history was read. The real reconcile runs against a stand-in KIS here, under a fixed clock.
const test=require('node:test');const assert=require('node:assert/strict');const {DatabaseSync}=require('node:sqlite');
const {LiveEngine}=require('../electron/live-engine.cjs');const MS=require('../electron/market-sessions.cjs');const {activeUntil}=require('../electron/screen-wiring.cjs');
const ny=(day,hm)=>MS.zoned(day,hm,'America/New_York');const kst=t=>new Date(t).toLocaleString('en-GB',{timeZone:'Asia/Seoul',hour:'2-digit',minute:'2-digit'});
const row=(orderId,extra={})=>({orderId,originalOrderId:null,kind:'order',symbol:'NASD:ABCD',side:'Buy',quantity:1,filled:0,remaining:1,orderPrice:100,fillPrice:null,status:'Pending',...extra});
// files: the New York day KIS lists the order under (not confirmed; both are tried). reads: each day asked for.
// answer(day): the rows of a day, or a throw (in place of files).
function engine({files,fill=false,answer=null}={}){const db=new DatabaseSync(':memory:');const snapshot={accountKey:'acct:US',environment:'live',reportedTotal:1000,cash:1000,holdings:[]};const reads=[];
  const broker={request:async(op,p)=>{if(op!=='orders')return {};reads.push(p.startDate);if(answer)return {orders:answer(p.startDate)};return {orders:p.startDate===files?[row('B1',fill?{filled:1,remaining:0,fillPrice:100,status:'Filled'}:{})]:[]};}};
  const e=new LiveEngine(db,broker,()=>({status:'connected',snapshot}),{market:'US'});return {e,reads};}
const add=(e,{createdAt,day,session='us-daytime'})=>e.save({id:'o1',accountKey:'acct:US',symbol:'NASD:ABCD',side:'Buy',quantity:1,limitPrice:100,status:'Accepted',brokerOrderId:'B1',day,createdAt,session,market:'US'});
const status=e=>[e.orders()[0].status,e.orders()[0].closedReason??null];

test('the daytime session KIS gives after 2026-12-07: 10:00 to 18:00 KST in winter, 10:00 to 17:00 in summer; after-market to 09:00 KST',()=>{
  const w=MS.usDaytimeSession(ny('2026-12-07','21:30'));assert.equal(w.day,'2026-12-08');assert.equal(kst(w.startAt),'10:00');assert.equal(kst(w.endAt),'18:00');
  const s=MS.usDaytimeSession(ny('2027-03-14','21:30'));assert.equal(s.day,'2027-03-15');assert.equal(kst(s.startAt),'10:00','21:00 New York in summer time');assert.equal(kst(s.endAt),'17:00');
  assert.equal(kst(MS.sessionsOn('US','2026-12-08').find(x=>x.id==='us-after').endAt),'09:00','19:00 New York in standard time');
  assert.equal(kst(MS.sessionsOn('US','2027-03-15').find(x=>x.id==='us-after').endAt),'09:00','20:00 New York in summer time');
  assert.equal(kst(MS.sessionsOn('US','2026-10-20').find(x=>x.id==='us-daytime').startAt),'09:00','before 2026-12-07 the earlier 20:00 start stays');
  assert.match(MS.sessionsOn('US','2026-12-08').find(x=>x.id==='us-daytime').venue,/routed by KIS/);assert.equal(MS.sessionsOn('US','2026-12-04').find(x=>x.id==='us-daytime').venue,'KIS (Blue Ocean)');
  assert.equal(MS.usDaytimeSession(ny('2026-12-04','21:00')),null,'Friday evening: no daytime session (Saturday is no U.S. trading day)');
});
// before: within the margin after the end (DAYTIME_GRACE_MS, 10 minutes: a fill KIS lists late, a PC clock running fast);
// after: past it.
for(const [season,made,midnight,before,after] of [
  ['winter',ny('2026-12-07','21:30'),ny('2026-12-08','00:30'),ny('2026-12-08','04:05'),ny('2026-12-08','04:11')],
  ['the first summer-time evening',ny('2027-03-14','21:30'),ny('2027-03-15','00:30'),ny('2027-03-15','04:05'),ny('2027-03-15','04:11')]]){
  const day=MS.localDay(made,'America/New_York');
  test(`${season}: an unfilled daytime order stays open past New York midnight and expires only when its session ends`,async t=>{
    for(const files of [day,MS.usDaytimeSession(made).day]){
      const {e,reads}=engine({files});add(e,{createdAt:made,day});
      t.mock.timers.enable({apis:['Date'],now:midnight});
      try{await e.reconcile();assert.deepEqual(status(e),['Accepted',null],`${season}, filed under ${files}: open after New York midnight`);
        assert.deepEqual([...new Set(reads)].sort(),[day,MS.usDaytimeSession(made).day].sort(),'both days read');
        assert.ok(activeUntil(e.orders()[0])===MS.usDaytimeSession(made).endAt+MS.DAYTIME_GRACE_MS,'the nightly-read guard counts it until the session ends and the margin');
        t.mock.timers.setTime(before);await e.reconcile();assert.deepEqual(status(e),['Accepted',null],'five minutes after the end: still within the margin');
        t.mock.timers.setTime(after);await e.reconcile();assert.deepEqual(status(e),['Canceled','expired at the session end'],'past the end and the margin: KIS cancelled it');}
      finally{t.mock.timers.reset();}}
  });
  test(`${season}: a daytime order filled after New York midnight is seen as filled, on whichever day KIS lists it`,async t=>{
    for(const files of [day,MS.usDaytimeSession(made).day]){const {e}=engine({files,fill:true});add(e,{createdAt:made,day});
      t.mock.timers.enable({apis:['Date'],now:midnight});try{await e.reconcile();assert.equal(e.orders()[0].status,'Filled',`filed under ${files}`);}finally{t.mock.timers.reset();}}
  });
}
test('every other U.S. order is as before: read on its day, expired once that New York day is past; activeUntil unchanged',async t=>{
  const made=ny('2026-12-08','10:00');const {e,reads}=engine({files:'2026-12-08'});add(e,{createdAt:made,day:'2026-12-08',session:'us-regular'});
  t.mock.timers.enable({apis:['Date'],now:ny('2026-12-08','23:00')});
  try{await e.reconcile();assert.deepEqual(status(e),['Accepted',null]);assert.deepEqual(reads,['2026-12-08']);
    t.mock.timers.setTime(ny('2026-12-09','00:30'));await e.reconcile();assert.deepEqual(status(e),['Canceled','expired at the session end']);}
  finally{t.mock.timers.reset();}
  assert.equal(activeUntil({market:'US',createdAt:made,day:'2026-12-08',session:'us-regular'}),ny('2026-12-08','19:00'),'KIS after-market ends 19:00 New York in winter');
  assert.equal(activeUntil({market:'US',createdAt:ny('2026-12-07','21:30'),day:'2026-12-07'}),ny('2026-12-08','19:00'),'an order without a session keeps the wider rule');
  assert.equal(activeUntil({market:'US',createdAt:ny('2027-03-15','10:00'),day:'2027-03-15',session:'us-regular'}),ny('2027-03-15','20:00'),'20:00 New York in summer time');
});

// Planner review M1/M5/B1: the session's day is read from the start; a refusal of it is no rows while that day has not
// begun in New York, and once it has begun the order is left as it was for the pass. Neither is a failed check (a failed
// check blocks every new U.S. order, stops included). Without a read of it the order closes at that day's after-market end.
test('M1/B1: a refused session day never fails the check; once begun, the order is left as it was until the after-market ends',async t=>{
  const made=ny('2026-12-07','21:30'),own='2026-12-07',next='2026-12-08';const notes=[];
  const {e,reads}=engine({answer:d=>{if(d===next)throw new Error('KIS_REFUSED');return [row('B1')];}});e.onOrderNote=(o,title)=>notes.push(title);add(e,{createdAt:made,day:own});
  t.mock.timers.enable({apis:['Date'],now:ny('2026-12-07','22:00')});
  try{await e.reconcile();assert.deepEqual(reads,[own,next],'both days are asked for from the start');assert.equal(e.reconcileHealth.failures,0,'a date not begun: no rows');assert.deepEqual(notes,[]);
    t.mock.timers.setTime(ny('2026-12-08','01:00'));await e.reconcile();assert.equal(e.reconcileHealth.failures,0,'a begun day refused: no failed check');
    assert.deepEqual(status(e),['Accepted',null]);assert.deepEqual(notes,['Daytime order kept open'],'said once in the console');
    t.mock.timers.setTime(ny('2026-12-08','05:00'));await e.reconcile();assert.deepEqual(status(e),['Accepted',null],'not closed as expired without a read of both days');
    assert.equal(e.reconcileHealth.failures,0);assert.equal(notes.length,1);
    t.mock.timers.setTime(ny('2026-12-08','18:59'));await e.reconcile();assert.deepEqual(status(e),['Accepted',null]);
    t.mock.timers.setTime(ny('2026-12-08','19:00'));await e.reconcile();assert.deepEqual(status(e),['Canceled','expired at the session end'],'closed at the session day\'s after-market end (19:00 New York in winter)');
    assert.ok(Number.isFinite(e.orders()[0].expiredAt));assert.equal(notes.at(-1),'Daytime order closed without KIS history');}
  finally{t.mock.timers.reset();}
});
// B1: revised in KIS's app after New York midnight, the revision is on the session day and the original row shows
// nothing left; one failed read of that day must not close the order, and the revision's fill is booked once it is read.
test('B1: an own-day "nothing left" row alone never closes a daytime order while its session day is unread',async t=>{
  const made=ny('2026-12-07','21:30'),own='2026-12-07',next='2026-12-08';let fail=true,revFilled=false;
  const {e}=engine({answer:d=>d===own?[row('B1',{remaining:0})]:(()=>{if(fail)throw new Error('KIS_DOWN');return [row('B2',{originalOrderId:'B1',...(revFilled?{filled:1,remaining:0,fillPrice:99,status:'Filled'}:{})})];})()});
  const {FundingLedger}=require('../electron/funding-ledger.cjs');e.funding=new FundingLedger(e.db,{fresh:async()=>null});e.funding.init();add(e,{createdAt:made,day:own});
  t.mock.timers.enable({apis:['Date'],now:ny('2026-12-08','01:30')});
  try{await e.reconcile();assert.deepEqual(status(e),['Accepted',null],'left as it was');assert.equal(e.funding.row(e.orders()[0].id).state,'open');assert.equal(e.reconcileHealth.failures,0);
    fail=false;revFilled=true;t.mock.timers.setTime(ny('2026-12-08','03:00'));await e.reconcile();
    const o=e.orders()[0];assert.equal(o.status,'Filled','the revision\'s fill is booked');assert.equal(o.fillPrice,99);assert.equal(e.funding.row(o.id).state,'filled-unpaid');}
  finally{t.mock.timers.reset();}
});
// M5: KIS may file a daytime order under its session day; a fill before New York midnight is seen then, not after it.
test('M5: an order KIS files under the session day is seen before New York midnight',async t=>{
  const made=ny('2026-12-07','21:30'),own='2026-12-07',next='2026-12-08';
  const {e}=engine({answer:d=>d===next?[row('B1',{filled:1,remaining:0,fillPrice:100,status:'Filled'})]:[]});add(e,{createdAt:made,day:own});
  t.mock.timers.enable({apis:['Date'],now:ny('2026-12-07','22:31')});try{await e.reconcile();assert.equal(e.orders()[0].status,'Filled');}finally{t.mock.timers.reset();}
});
// M4: the reread after expiry is for daytime orders only, at 1, 5, 15, 60 and 180 minutes after and at the next daytime
// session's start, then never; Korean and other U.S. orders make no call once nothing is open (as before the change).
test('M4: rereads after expiry are paced and for daytime orders only',async t=>{
  const made=ny('2026-12-07','21:30'),own='2026-12-07';const {e,reads}=engine({answer:()=>[row('B1')]});add(e,{createdAt:made,day:own});
  t.mock.timers.enable({apis:['Date'],now:ny('2026-12-08','04:11')});
  try{await e.reconcile();const expiredAt=e.orders()[0].expiredAt;const n0=reads.length;const at=[];
    const next=MS.usDaytimeSession(MS.usDaytimeSession(made).endAt+60000).startAt,nm=(next-expiredAt)/60000;
    const steps=[...Array.from({length:400},(_,i)=>(i+1)/2),...Array.from({length:144},(_,i)=>200+i*10),nm-0.5,nm,nm+0.5].sort((a,b)=>a-b);
    for(const m of steps){t.mock.timers.setTime(expiredAt+m*60000);const before=reads.length;await e.reconcile();if(reads.length>before)at.push(m);}
    assert.deepEqual(at,[1,5,15,60,180,nm],'1, 5, 15, 60 and 180 minutes, then the next daytime session start; nothing more');assert.ok(reads.length>n0);
    assert.deepEqual(status(e),['Canceled','expired at the session end']);}
  finally{t.mock.timers.reset();}
});
test('M4: Korean and regular U.S. expired orders: no rereads; the Korean reconcile reads each open day once and expires as before',async t=>{
  const {e,reads}=engine({answer:()=>[row('B1')]});e.save({id:'o1',accountKey:'acct:US',symbol:'NASD:ABCD',side:'Buy',quantity:1,limitPrice:100,status:'Accepted',brokerOrderId:'B1',day:'2026-12-08',createdAt:ny('2026-12-08','10:00'),session:'us-regular',market:'US'});
  t.mock.timers.enable({apis:['Date'],now:ny('2026-12-09','00:30')});
  try{await e.reconcile();assert.deepEqual(status(e),['Canceled','expired at the session end']);assert.equal(e.orders()[0].expiredAt,undefined);const n=reads.length;
    for(const m of [1,5,15,60,600])t.mock.timers.setTime(ny('2026-12-09','00:30')+m*60000),await e.reconcile();assert.equal(reads.length,n,'no reread of a regular U.S. order');}
  finally{t.mock.timers.reset();}
  const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(':memory:');const kr=[];const snapshot={accountKey:'acct:KR',environment:'live',reportedTotal:1000,cash:1000,holdings:[]};
  const k=new LiveEngine(db,{request:async(op,p)=>{kr.push([op,p.startDate,p.endDate]);return {orders:[{orderId:'K1',originalOrderId:null,kind:'order',quantity:1,filled:0,remaining:1,status:'Pending'}]};}},()=>({status:'connected',snapshot}),{market:'KR'});
  const ko=(id,day)=>k.save({id,accountKey:'acct:KR',symbol:'990001',side:'Buy',quantity:1,limitPrice:1000,status:'Accepted',brokerOrderId:'K1',day,createdAt:Date.parse(day+'T01:00:00Z'),market:'KR'});
  ko('k1','2026-12-07');ko('k2','2026-12-08');
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-08T03:00:00Z')});
  try{await k.reconcile();assert.deepEqual(kr,[['orders','2026-12-07','2026-12-07'],['orders','2026-12-08','2026-12-08']],'each open day once, in order');
    const by=id=>k.orders().find(o=>o.id===id);assert.equal(by('k1').status,'Canceled');assert.equal(by('k1').closedReason,'expired at the session end');assert.equal(by('k1').expiredAt,undefined);assert.equal(by('k2').status,'Accepted');
    t.mock.timers.setTime(Date.parse('2026-12-09T03:00:00Z'));await k.reconcile();assert.equal(by('k2').status,'Canceled');const n=kr.length;
    for(const m of [1,5,15,60])t.mock.timers.setTime(Date.parse('2026-12-09T03:00:00Z')+m*60000),await k.reconcile();assert.equal(kr.length,n,'nothing open: no Korean call');}
  finally{t.mock.timers.reset();}
});
test('a late fill is said in the console and the order\'s reason says KIS reported it after the session ended',async t=>{
  const made=ny('2026-12-07','21:30'),own='2026-12-07';let filled=false;const notes=[];
  const {e}=engine({answer:d=>d===own?[row('B1',filled?{filled:1,remaining:0,fillPrice:101,status:'Filled'}:{})]:[]});e.onOrderNote=(o,title)=>notes.push(title);add(e,{createdAt:made,day:own});
  t.mock.timers.enable({apis:['Date'],now:ny('2026-12-08','04:11')});
  try{await e.reconcile();filled=true;t.mock.timers.setTime(ny('2026-12-08','04:16'));await e.reconcile();
    assert.deepEqual(status(e),['Filled','filled; KIS reported it after the session ended']);assert.deepEqual(notes,['Late fill booked']);
    t.mock.timers.setTime(ny('2026-12-08','04:26'));await e.reconcile();assert.deepEqual(notes,['Late fill booked'],'booked once');}
  finally{t.mock.timers.reset();}
});
// M2: a fill KIS lists after the app closed the order as expired is still booked, and the funding follows it.
test('M2: a late fill on an order closed as expired is booked; it stays closed',async t=>{
  const made=ny('2026-12-07','21:30'),own='2026-12-07';let filled=false;
  const {e}=engine({answer:d=>d===own?[row('B1',filled?{filled:1,remaining:0,fillPrice:101,status:'Filled'}:{})]:[]});
  const {FundingLedger}=require('../electron/funding-ledger.cjs');e.funding=new FundingLedger(e.db,{fresh:async()=>null});e.funding.init();add(e,{createdAt:made,day:own});
  t.mock.timers.enable({apis:['Date'],now:ny('2026-12-08','04:11')});
  try{await e.reconcile();assert.deepEqual(status(e),['Canceled','expired at the session end']);assert.ok(Number.isFinite(e.orders()[0].expiredAt));assert.equal(e.funding.row(e.orders()[0].id).state,'cancel-reported');
    filled=true;t.mock.timers.setTime(ny('2026-12-08','04:20'));await e.reconcile();
    const o=e.orders()[0];assert.equal(o.filled,1,'the late fill is booked');assert.equal(o.fillPrice,101);assert.equal(o.status,'Filled');
    assert.equal(e.funding.row(o.id).state,'filled-unpaid','the funding commitment follows the fill');}
  finally{t.mock.timers.reset();}
});
test('M2: a later history row showing nothing new does not reopen an expired order',async t=>{
  const made=ny('2026-12-07','21:30'),own='2026-12-07';const {e}=engine({answer:d=>d===own?[row('B1')]:[]});add(e,{createdAt:made,day:own});
  t.mock.timers.enable({apis:['Date'],now:ny('2026-12-08','04:11')});
  try{await e.reconcile();t.mock.timers.setTime(ny('2026-12-08','04:30'));await e.reconcile();assert.deepEqual(status(e),['Canceled','expired at the session end']);}
  finally{t.mock.timers.reset();}
});
// M3: KIS may give an order number again the next day; another order's row is never taken for this one.
test('M3: the other day row is taken only for the same stock, side and quantity; with one number on both days, the more filled row',async t=>{
  const made=ny('2026-12-07','21:30'),own='2026-12-07',next='2026-12-08';
  for(const [label,ownRows,nextRows,want] of [
    ['another stock under the same number the next day',[],[row('B1',{symbol:'NYSE:WXYZ',filled:1,remaining:0,fillPrice:55,status:'Filled'})],'Accepted'],
    ['another side',[],[row('B1',{side:'Sell',filled:1,remaining:0,fillPrice:55,status:'Filled'})],'Accepted'],
    ['another quantity',[],[row('B1',{quantity:7,filled:7,remaining:0,fillPrice:55,status:'Filled'})],'Accepted'],
    ['the own day row and a reused number for another stock the next day',[row('B1')],[row('B1',{symbol:'NYSE:WXYZ',filled:1,remaining:0,fillPrice:55,status:'Filled'})],'Accepted'],
    ['one number on both days, the session day row holding the fill',[row('B1')],[row('B1',{filled:1,remaining:0,fillPrice:100,status:'Filled'})],'Filled'],
    ['one number on both days, the own day row holding the fill',[row('B1',{filled:1,remaining:0,fillPrice:100,status:'Filled'})],[row('B1')],'Filled'],
    ['the same order the next day',[],[row('B1',{filled:1,remaining:0,fillPrice:100,status:'Filled'})],'Filled']]){
    const {e}=engine({answer:d=>d===own?ownRows:d===next?nextRows:[]});add(e,{createdAt:made,day:own});
    t.mock.timers.enable({apis:['Date'],now:ny('2026-12-08','01:00')});try{await e.reconcile();assert.equal(e.orders()[0].status,want,label);}finally{t.mock.timers.reset();}}
});
test('a failing read of a later required day keeps what earlier days settled, and fails the check',async t=>{
  const {e}=engine({answer:d=>{if(d==='2026-12-08')throw new Error('KIS_DOWN');return [row('B1',{filled:1,remaining:0,fillPrice:100,status:'Filled'})];}});
  e.save({id:'o1',accountKey:'acct:US',symbol:'NASD:ABCD',side:'Buy',quantity:1,limitPrice:100,status:'Accepted',brokerOrderId:'B1',day:'2026-12-07',createdAt:ny('2026-12-07','10:00'),session:'us-regular',market:'US'});
  e.save({id:'o2',accountKey:'acct:US',symbol:'NASD:ABCD',side:'Buy',quantity:1,limitPrice:100,status:'Accepted',brokerOrderId:'B2',day:'2026-12-08',createdAt:ny('2026-12-08','10:00'),session:'us-regular',market:'US'});
  t.mock.timers.enable({apis:['Date'],now:ny('2026-12-08','12:00')});
  try{await assert.rejects(e.reconcile(),/KIS_DOWN/);assert.equal(e.orders().find(o=>o.id==='o1').status,'Filled','the earlier day is applied');assert.equal(e.reconcileHealth.failures,1);}
  finally{t.mock.timers.reset();}
});
// Planner review B2, the rule for a daytime order: it is closed only in a pass that read both its days (or at the
// fallback time); fills are booked from any day read and never go down; every close sets expiredAt for the rereads.
const ledger=e=>{const {FundingLedger}=require('../electron/funding-ledger.cjs');e.funding=new FundingLedger(e.db,{fresh:async()=>null});e.funding.init();};
test('B2 (scenario 2a): revised at 23:30 New York, the session day failing at 23:59:59 does not close the order; the revision\'s fill is booked',async t=>{
  const made=ny('2026-12-07','21:30'),own='2026-12-07',next='2026-12-08';let fail=true,revFilled=false;
  const {e}=engine({answer:d=>d===own?[row('B1',{remaining:0})]:(()=>{if(fail)throw new Error('KIS_DOWN');return [row('B2',{originalOrderId:'B1',...(revFilled?{filled:1,remaining:0,fillPrice:98,status:'Filled'}:{})})];})()});
  ledger(e);add(e,{createdAt:made,day:own});
  t.mock.timers.enable({apis:['Date'],now:ny('2026-12-07','23:59')+59000});
  try{await e.reconcile();assert.deepEqual(status(e),['Accepted',null]);assert.equal(e.funding.row(e.orders()[0].id).state,'open');assert.equal(e.reconcileHealth.failures,0);
    fail=false;revFilled=true;t.mock.timers.setTime(ny('2026-12-08','03:00'));await e.reconcile();
    const o=e.orders()[0];assert.equal(o.status,'Filled');assert.equal(o.fillPrice,98);assert.equal(e.funding.row(o.id).state,'filled-unpaid');}
  finally{t.mock.timers.reset();}
});
test('B2: own-day fills are booked while the session day is unread, and the filled figure never goes down',async t=>{
  const made=ny('2026-12-07','21:30'),own='2026-12-07';let ownRows=[];
  const {e}=engine({answer:d=>{if(d!==own)throw new Error('KIS_DOWN');return ownRows;}});ledger(e);
  e.save({id:'o1',accountKey:'acct:US',symbol:'NASD:ABCD',side:'Buy',quantity:3,limitPrice:100,status:'Accepted',brokerOrderId:'B1',day:own,createdAt:made,session:'us-daytime',market:'US'});
  t.mock.timers.enable({apis:['Date'],now:ny('2026-12-08','01:00')});
  try{ownRows=[row('B1',{quantity:3,filled:1,remaining:2,fillPrice:100,status:'Partially filled'})];await e.reconcile();
    assert.equal(e.orders()[0].filled,1,'booked at 01:00 with the session day unread');assert.equal(e.orders()[0].status,'Partially filled');
    ownRows=[];t.mock.timers.setTime(ny('2026-12-08','02:00'));await e.reconcile();assert.equal(e.orders()[0].filled,1,'the row gone: the higher figure is kept');
    ownRows=[row('B1',{quantity:3,filled:3,remaining:0,fillPrice:100,status:'Filled'})];t.mock.timers.setTime(ny('2026-12-08','03:00'));await e.reconcile();
    assert.equal(e.orders()[0].status,'Filled','all filled at 03:00, booked though the session day is still unread');}
  finally{t.mock.timers.reset();}
});
for(const [path,ownFirst,when] of [
  ['KIS reports it cancelled',[row('B1',{kind:'cancel',status:'Canceled',remaining:0})],ny('2026-12-08','01:00')],
  ['KIS shows nothing left',[row('B1',{remaining:0})],ny('2026-12-08','01:00')],
  ['expired at the session end',[row('B1')],ny('2026-12-08','04:11')]]){
  test(`B2: closed because ${path}, it gets expiredAt and a later fill is still booked`,async t=>{
    const made=ny('2026-12-07','21:30'),own='2026-12-07';let rows=ownFirst;const {e}=engine({answer:d=>d===own?rows:[]});ledger(e);add(e,{createdAt:made,day:own});
    t.mock.timers.enable({apis:['Date'],now:when});
    try{await e.reconcile();const c=e.orders()[0];assert.equal(c.status,'Canceled');assert.ok(Number.isFinite(c.expiredAt),'expiredAt set');
      rows=[row('B1',{filled:1,remaining:0,fillPrice:102,status:'Filled'})];t.mock.timers.setTime(c.expiredAt+60000);await e.reconcile();
      const o=e.orders()[0];assert.equal(o.filled,1,'late fill booked');assert.equal(o.status,'Filled');assert.equal(e.funding.row(o.id).state,'filled-unpaid');}
    finally{t.mock.timers.reset();}
  });
}
test('B2: closed at the fallback time, a fill KIS first shows after 21:00 New York is booked by the 180-minute reread',async t=>{
  const made=ny('2026-12-07','21:30'),own='2026-12-07',next='2026-12-08';let fail=true,filled=false;
  const {e}=engine({answer:d=>{if(d===next){if(fail)throw new Error('KIS_DOWN');return filled?[row('B1',{filled:1,remaining:0,fillPrice:97,status:'Filled'})]:[];}return [];}});ledger(e);add(e,{createdAt:made,day:own});
  t.mock.timers.enable({apis:['Date'],now:ny('2026-12-08','19:00')});
  try{await e.reconcile();assert.deepEqual(status(e),['Canceled','expired at the session end']);const x=e.orders()[0].expiredAt;
    fail=false;for(const m of [1,5,15,60])t.mock.timers.setTime(x+m*60000),await e.reconcile();assert.equal(e.orders()[0].filled??0,0);
    filled=true;t.mock.timers.setTime(ny('2026-12-08','21:30'));await e.reconcile();assert.equal(e.orders()[0].filled??0,0,'no slot between 20:00 and 22:00');
    t.mock.timers.setTime(x+180*60000);await e.reconcile();assert.equal(e.orders()[0].status,'Filled','booked at +180 minutes');}
  finally{t.mock.timers.reset();}
});
test('a failed reread does not use up its slot: it is tried again on the next pass',async t=>{
  const made=ny('2026-12-07','21:30'),own='2026-12-07';let fail=false,filled=false;
  const {e,reads}=engine({answer:d=>{if(fail)throw new Error('KIS_DOWN');return d===own?[row('B1',filled?{filled:1,remaining:0,fillPrice:100,status:'Filled'}:{})]:[];}});add(e,{createdAt:made,day:own});
  t.mock.timers.enable({apis:['Date'],now:ny('2026-12-08','04:11')});
  try{await e.reconcile();const x=e.orders()[0].expiredAt;fail=true;t.mock.timers.setTime(x+60000);await e.reconcile();
    fail=false;filled=true;t.mock.timers.setTime(x+90000);const n=reads.length;await e.reconcile();assert.ok(reads.length>n,'retried on the next pass');assert.equal(e.orders()[0].status,'Filled');}
  finally{t.mock.timers.reset();}
});
// Follow-up (planner, after round 4).
test('a revision known from the session day is kept while that day is unread: its number and price, so the commitment holds',async t=>{
  const made=ny('2026-12-07','21:30'),own='2026-12-07',next='2026-12-08';let fail=false;
  const {e}=engine({answer:d=>d===own?[row('B1',{remaining:0})]:(()=>{if(fail)throw new Error('KIS_DOWN');return [row('B2',{originalOrderId:'B1',orderPrice:105})];})()});ledger(e);add(e,{createdAt:made,day:own});
  t.mock.timers.enable({apis:['Date'],now:ny('2026-12-08','01:00')});
  try{await e.reconcile();let o=e.orders()[0];assert.equal(o.currentBrokerOrderId,'B2');assert.equal(o.currentPrice,105);const amount=e.funding.row(o.id).amount;
    fail=true;t.mock.timers.setTime(ny('2026-12-08','01:30'));await e.reconcile();o=e.orders()[0];
    assert.equal(o.currentBrokerOrderId,'B2','not back to the original number');assert.equal(o.currentPrice,105);assert.equal(e.funding.row(o.id).amount,amount,'the commitment does not drop');}
  finally{t.mock.timers.reset();}
});
for(const [label,kisRow,want,funding] of [
  ['KIS rejected it',row('B1',{status:'Rejected',remaining:0}),['Rejected',null],'released'],
  ['KIS cancelled it',row('B1',{kind:'cancel',status:'Canceled',remaining:0}),['Canceled',null],'cancel-reported']]){
  test(`after a fallback close, a reread that reads both days takes KIS's own final status: ${label}`,async t=>{
    const made=ny('2026-12-07','21:30'),own='2026-12-07',next='2026-12-08';let fail=true;
    const {e}=engine({answer:d=>{if(d===next&&fail)throw new Error('KIS_DOWN');return d===own?[kisRow]:[];}});ledger(e);add(e,{createdAt:made,day:own});
    t.mock.timers.enable({apis:['Date'],now:ny('2026-12-08','19:00')});
    try{await e.reconcile();assert.deepEqual(status(e),['Canceled','expired at the session end']);const x=e.orders()[0].expiredAt;
      fail=false;t.mock.timers.setTime(x+60000);await e.reconcile();assert.deepEqual(status(e),want);assert.equal(e.funding.row(e.orders()[0].id).state,funding);
      t.mock.timers.setTime(x+5*60000);await e.reconcile();assert.deepEqual(status(e),want,'never reopened');}
    finally{t.mock.timers.reset();}
  });
}
test('before New York midnight, a refused session day holding an order KIS cancelled is said once in the console',async t=>{
  const made=ny('2026-12-07','21:30'),own='2026-12-07',next='2026-12-08';const notes=[];
  const {e}=engine({answer:d=>{if(d===next)throw new Error('KIS_REFUSED');return [row('B1',{kind:'cancel',status:'Canceled',remaining:0})];}});e.onOrderNote=(o,title)=>notes.push(title);add(e,{createdAt:made,day:own});
  t.mock.timers.enable({apis:['Date'],now:ny('2026-12-07','22:00')});
  try{await e.reconcile();await e.reconcile();assert.deepEqual(status(e),['Accepted',null]);assert.deepEqual(notes,['Daytime order kept open']);}
  finally{t.mock.timers.reset();}
});
test('before New York midnight, a refused session day with nothing to close writes no note',async t=>{
  const made=ny('2026-12-07','21:30'),own='2026-12-07',next='2026-12-08';const notes=[];
  const {e}=engine({answer:d=>{if(d===next)throw new Error('KIS_REFUSED');return [row('B1')];}});e.onOrderNote=(o,title)=>notes.push(title);add(e,{createdAt:made,day:own});
  t.mock.timers.enable({apis:['Date'],now:ny('2026-12-07','22:00')});try{await e.reconcile();assert.deepEqual(notes,[]);}finally{t.mock.timers.reset();}
});
