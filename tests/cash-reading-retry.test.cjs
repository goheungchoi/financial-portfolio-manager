// Cash reading retry (artifacts/reviews/2026-12-22-cash-reading-retry): the other market's balance for a buy's funding check
// is tried once more when unusable, the Korean read waits its turn at KIS (bounded) instead of being skipped while the queue
// is busy, and a refusal names its cause and keeps its attempts. Fake broker and fake balances only.
const test=require('node:test');const assert=require('node:assert/strict');const {DatabaseSync}=require('node:sqlite');
const {KisService}=require('../electron/kis-service.cjs');const {LiveEngine}=require('../electron/live-engine.cjs');
const {FundingLedger,READ_NOTE,NOT_RETRIED}=require('../electron/funding-ledger.cjs');const {fundingRead}=require('../electron/funding-read.cjs');
const {reasonText}=require('../electron/activity-today.cjs');
const delay=ms=>new Promise(r=>setTimeout(r,ms));
const iso=(ago=0)=>new Date(Date.now()-ago).toISOString();
const KR={accountKey:'acct',environment:'live',reportedTotal:1000000,cash:1000000,settledCash:1000000,holdings:[]};
const US={accountKey:'acct:US',environment:'live',reportedTotal:0,cash:0,holdings:[],unsettled:{buyKRW:0,sellKRW:0}};
const us=(ago=0)=>({...US,timestamp:iso(ago),fx:{usdKRW:1300,timestamp:Date.now()}});
const fail=code=>Object.assign(new Error(code));
// A ledger whose other-market read answers from a list, one entry per read (a function, a reading, or an Error to throw).
function ledgerOf(answers,{calls=[],pause=20,bound=300}={}){const db=new DatabaseSync(':memory:');let i=0;
  const l=new FundingLedger(db,{fresh:async()=>{throw new Error('fresh must not be read for an order');},balance:async m=>{calls.push('balance '+m);const a=answers[Math.min(i++,answers.length-1)];const v=typeof a==='function'?await a():a;if(v instanceof Error)throw v;return v;},fx:()=>({usdKRW:1300,timestamp:Date.now()}),regime:'separate'});
  l.retryPauseMs=pause;l.retryBoundMs=bound;l.init();return l;}
function service(answer,calls){const s=new KisService();s.send=async(operation,payload)=>{calls.push(operation);return answer(operation,payload);};return s;}
function engine(broker,ledger){const kr=new LiveEngine(ledger.db,broker,()=>({status:'connected',snapshot:KR}));kr.costs={get:()=>({krCommissionPct:0,krSellTaxPct:0}),context:()=>null};
  kr.funding=ledger;kr.configure({symbols:[],lossLimit:{mode:'off',value:0}},'ENABLE LIVE');return kr;}
const broker=calls=>service(async op=>{if(op==='prepare-order')return {ticket:'t',balance:{...KR,timestamp:iso()},checkedAt:Date.now()};if(op==='place-order')return {brokerOrderId:String(calls.length),ticketAgeMs:3};return [];},calls);

test('a good first reading: one read, no pause, the same reading, no attempts on the order (as before)',async()=>{
  const calls=[];const good=us();const l=ledgerOf([good],{calls});
  const t=Date.now();const r=await l.readOther('KR');assert.equal(r.reading,good);assert.equal(r.cause,null);assert.equal(r.attempts.length,1);assert.ok(Date.now()-t<20);
  assert.equal(await l.otherReading('KR'),good,'otherReading gives the reading alone');
  const kr=engine(broker(calls),ledgerOf([us()],{calls}));const o=kr.propose({symbol:'005930',side:'Buy',quantity:1,limitPrice:1000});const sent=await kr.submit(o.id,'PLACE LIVE ORDER');
  assert.equal(sent.status,'Accepted');assert.equal('otherAttempts' in sent.timings,false);assert.ok(Number.isFinite(sent.timings.otherMarketMs));
});

test('a read that throws, then succeeds: sent, with both attempts on the order',async()=>{
  const calls=[];const kr=engine(broker(calls),ledgerOf([fail('REQUEST_FAILED'),us()],{calls}));
  const o=kr.propose({symbol:'005930',side:'Buy',quantity:1,limitPrice:1000});const sent=await kr.submit(o.id,'PLACE LIVE ORDER');
  assert.equal(sent.status,'Accepted');assert.deepEqual(calls.filter(c=>c.startsWith('balance')),['balance US','balance US']);
  assert.equal(sent.timings.otherAttempts.length,2);assert.equal(sent.timings.otherAttempts[0].threw,'REQUEST_FAILED');assert.equal(sent.timings.otherAttempts[1].ageSec,0);
});

test('a read that throws twice: refused (a U.S. buy without its Korean reading), the code in the words',async()=>{
  const l=ledgerOf([fail('REQUEST_FAILED')]);const r=await l.readOther('US');assert.equal(r.reading,null);assert.equal(r.attempts.length,2);
  assert.equal(r.cause,'the Korean cash reading failed twice (KIS: REQUEST_FAILED)');
  const e=await l.inputs('US',us(),{account:'acct',environment:'live',other:r.reading,otherCause:r.cause}).then(()=>null,x=>x);
  assert.equal(e?.message,'FUNDING_BALANCE_STALE');assert.match(e.detail,/^a Korean balance read within two minutes is required — /);
  assert.equal(reasonText(e.message,e.detail),'the Korean cash reading failed twice (KIS: REQUEST_FAILED)');
  assert.equal(reasonText(e.message,'a Korean balance read within two minutes is required'),'the cash reading was too old to check its funding','without a cause, as before');
});

test('an old reading, then a fresh one: sent; old twice: refused with its age',async()=>{
  const l=ledgerOf([us(200000),us()]);const r=await l.readOther('KR');assert.equal(r.cause,null);assert.deepEqual(r.attempts.map(a=>a.ageSec),[200,0]);
  const calls=[];const kr=engine(broker(calls),ledgerOf([us(200000)],{calls}));const o=kr.propose({symbol:'005930',side:'Buy',quantity:1,limitPrice:1000});
  const e=await kr.submit(o.id,'PLACE LIVE ORDER').then(()=>null,x=>x);assert.equal(e?.message,'FUNDING_BALANCE_STALE');
  assert.match(reasonText(e.message,e.detail),/^the U\.S\. cash reading was 20\d seconds old$/);
  assert.equal(e.timings.otherAttempts.length,2,'the attempts on the refusal');assert.ok(Number.isFinite(e.timings.otherMarketMs));assert.equal(calls.includes('place-order'),false,'nothing sent');
});

test('a failed read that gave back the stored reading: retried; the words name the failure and the stored age',async()=>{
  const stale={...us(150000),[READ_NOTE]:{failed:'RATE_LIMITED'}};
  const r=await ledgerOf([stale]).readOther('KR');assert.equal(r.attempts.length,2);assert.match(r.cause,/^the U\.S\. cash reading failed twice \(KIS: RATE_LIMITED\); the stored reading was 15\d seconds old$/);
  const fresh={...us(30000),[READ_NOTE]:{failed:'RATE_LIMITED'}};const ok=await ledgerOf([fresh]).readOther('KR');
  assert.equal(ok.reading,fresh,'a stored reading inside two minutes is used, as before');assert.equal(ok.attempts.length,1);
  assert.equal(ok.cause,'the U.S. cash reading failed (KIS: RATE_LIMITED); the stored reading was 30 seconds old','but it keeps its cause (review 1, fix 3)');
});

test('codes a second read cannot change are not retried',async()=>{
  assert.deepEqual([...NOT_RETRIED].sort(),['ACCOUNT_CHANGED','BROKER_UNAVAILABLE','KIS_NOT_CONNECTED','TOKEN_EXPIRED','TOKEN_NOT_HELD']);
  for(const code of NOT_RETRIED){const calls=[];const r=await ledgerOf([fail(code),us()],{calls}).readOther('KR');assert.equal(calls.length,1,code);assert.equal(r.cause,`the U.S. cash reading failed (KIS: ${code})`);}
  const calls=[];await ledgerOf([{...us(200000),[READ_NOTE]:{failed:'TOKEN_EXPIRED'}},us()],{calls}).readOther('KR');assert.equal(calls.length,1,'a failed mark with such a code');
});

test('a wait that timed out is not retried; the second attempt is bounded',async()=>{
  const calls=[];const r=await ledgerOf([{...us(200000),[READ_NOTE]:{timedOut:true,waitedMs:8000}},us()],{calls}).readOther('US');
  assert.equal(calls.length,1);assert.match(r.cause,/^the Korean cash reading waited 8 seconds for KIS and timed out; the stored reading was 20\d seconds old$/);
  const t=Date.now();const slow=await ledgerOf([fail('REQUEST_FAILED'),()=>delay(5000).then(us)],{bound:200}).readOther('KR');
  assert.ok(Date.now()-t<1500,'bounded');assert.equal(slow.attempts[1].noAnswer,true);
  assert.equal(slow.cause,'the U.S. cash reading failed (KIS: REQUEST_FAILED), then got no answer from KIS within 1 second','its own bound fired: no answer, not a busy queue (review 1, fix 2)');
});

test('the own-market read inside the check (a revision) gets the same retry; a skipped read is retried',async()=>{
  const db=new DatabaseSync(':memory:');const reads=[];const answers={KR:[{...KR,timestamp:iso(200000),[READ_NOTE]:{skippedBusy:true}},{...KR,timestamp:iso()}],US:[us()]};
  const l=new FundingLedger(db,{fresh:async m=>{reads.push(m);return answers[m].shift()??answers[m].at(-1)??us();},fx:()=>({usdKRW:1300,timestamp:Date.now()}),regime:'separate'});l.retryPauseMs=10;l.init();
  const i=await l.inputs('KR',null,{account:'acct',environment:'live'});assert.equal(i.kCash,1000000);assert.deepEqual(reads,['KR','KR','US']);
  const db2=new DatabaseSync(':memory:');const l2=new FundingLedger(db2,{fresh:async m=>m==='KR'?{...KR,timestamp:iso(200000),[READ_NOTE]:{skippedBusy:true}}:us(),fx:()=>({usdKRW:1300,timestamp:Date.now()}),regime:'separate'});l2.retryPauseMs=10;l2.init();
  const e=await l2.inputs('KR',null,{account:'acct',environment:'live'}).then(()=>null,x=>x);assert.equal(e?.message,'FUNDING_BALANCE_STALE');
  assert.match(reasonText(e.message,e.detail),/^the Korean cash reading was skipped twice \(KIS busy\); the stored reading was 20\d seconds old$/);
});

// The Korean read (funding-read.cjs) against a real KisService queue with a fake worker.
function krRead(svc,{waitMs=400,stored}={}){const state={reading:stored??{...KR,timestamp:iso(150000)},applied:0};
  const read=fundingRead({service:svc,reading:()=>state.reading,applied:s=>{state.applied++;state.reading=s;},failed:()=>{},waitMs});return {read,state};}

test('a busy queue, then a fresh read: the read waits its turn and is used',async()=>{
  const calls=[];const svc=service(async op=>{if(op==='refresh')return {...KR,timestamp:iso()};await delay(100);return [];},calls);
  for(let i=0;i<3;i++)void svc.request('book-'+i).catch(()=>{});
  assert.equal(svc.isBusy,true);const {read,state}=krRead(svc);const r=await read();
  assert.equal(r[READ_NOTE],undefined);assert.ok(Date.now()-Date.parse(r.timestamp)<1000);assert.equal(state.applied,1);
  assert.deepEqual(calls,['book-0','book-1','book-2','refresh'],'after the reads already in line');
});

test('busy for longer than the bound: the stored reading marked timed out; the ledger refuses with the cause',async()=>{
  const calls=[];const svc=service(async op=>{if(op==='refresh')return {...KR,timestamp:iso()};await delay(300);return [];},calls);
  for(let i=0;i<3;i++)void svc.request('book-'+i).catch(()=>{});
  const {read,state}=krRead(svc,{waitMs:200});const r=await read();assert.equal(r[READ_NOTE].timedOut,true);assert.equal(state.reading[READ_NOTE],undefined,'the stored reading is never marked');
  const l=ledgerOf([()=>r]);const out=await l.readOther('US');assert.equal(out.attempts.length,1);assert.match(out.cause,/^the Korean cash reading waited \d+ seconds? for KIS and timed out; the stored reading was 15\d seconds old$/);
  await delay(800);assert.equal(state.applied,1,'the queued read still ran and its reading is the app\'s');
});

test('two orders asking at once share one refresh; a refresh that began before the ask is not used',async()=>{
  const calls=[];let release;const gate=new Promise(r=>{release=r;});
  const svc=service(async op=>{if(op==='refresh'){await gate;return {...KR,timestamp:iso()};}return [];},calls);
  const {read}=krRead(svc,{waitMs:2000});const a=read(),b=read();await delay(20);
  assert.deepEqual(calls,['refresh'],'one refresh for both');
  const c=read();await delay(20);release();await Promise.all([a,b,c]);
  assert.deepEqual(calls,['refresh','refresh'],'the third asked after the first began: its own refresh');
});

test('no extra KIS read: a free queue reads once, as the skipped-when-busy refresh did when free',async()=>{
  const calls=[];const svc=service(async()=>({...KR,timestamp:iso()}),calls);const {read}=krRead(svc);await read();assert.deepEqual(calls,['refresh']);
  const none=krRead(svc,{stored:null});none.state.reading=null;assert.equal(await none.read(),null,'not connected: nothing read');assert.deepEqual(calls,['refresh']);
});

test('a read that fails gives the stored reading marked failed',async()=>{
  const svc=service(async()=>{throw new Error('REQUEST_FAILED');},[]);const {read}=krRead(svc);const r=await read();assert.equal(r[READ_NOTE].failed,'REQUEST_FAILED');
});

test('no deadlock: a queue full of book reads and a prior order\'s prepare under its hold; the read is made before the order\'s own hold',async()=>{
  const calls=[];const svc=service(async op=>{if(op==='refresh')return {...KR,timestamp:iso()};await delay(60);return op==='prepare-order'?{ticket:'p'}:[];},calls);
  const prior=svc.hold(async()=>{await svc.request('prepare-order');await delay(100);await svc.request('place-order');},{label:'prior order'});
  for(let i=0;i<3;i++)void svc.request('book-'+i).catch(()=>{});
  const {read}=krRead(svc,{waitMs:3000});const r=await read();await prior;
  assert.equal(r[READ_NOTE],undefined);assert.deepEqual(calls,['prepare-order','place-order','book-0','book-1','book-2','refresh']);
});

test('the batch case: the first order\'s read fails once, the retry covers it; the second order reads again',async()=>{
  const calls=[];const l=ledgerOf([fail('RATE_LIMITED'),us(),us()],{calls});const kr=engine(broker(calls),l);
  const a=kr.propose({symbol:'005930',side:'Buy',quantity:1,limitPrice:1000});const first=await kr.submit(a.id,'PLACE LIVE ORDER');kr.save({...first,status:'Filled',filled:1,fillPrice:1000});// the first fills before the second is sent
  const b=kr.propose({symbol:'000660',side:'Buy',quantity:1,limitPrice:1000});const second=await kr.submit(b.id,'PLACE LIVE ORDER');
  assert.equal(first.status,'Accepted');assert.equal(second.status,'Accepted');assert.equal(first.timings.otherAttempts.length,2);assert.equal('otherAttempts' in second.timings,false);
  assert.deepEqual(calls.filter(c=>c.startsWith('balance')),['balance US','balance US','balance US'],'the second order does not reuse the first one\'s reading');
});

test('no U.S. reading (no U.S. account) for a Korean buy: not retried, no pause, the check goes on as before',async()=>{
  const calls=[];const l=ledgerOf([null,us()],{calls,pause:500});const t=Date.now();const r=await l.readOther('KR');
  assert.equal(r.reading,null);assert.equal(r.cause,null);assert.equal(calls.length,1);assert.ok(Date.now()-t<100);
  const k=[];const kr=await ledgerOf([null,us()],{calls:k}).readOther('US');assert.equal(k.length,2,'a missing Korean reading is retried: the check needs it');assert.equal(kr.cause,null);
});

// Review 1 fixes.
test('the words say what each attempt was (fix 1)',async()=>{
  const C=(...a)=>FundingLedger.readCause('KR',a,200000);
  assert.equal(C({ageSec:200},{threw:'RATE_LIMITED'}),'the Korean cash reading was 200 seconds old, then failed (KIS: RATE_LIMITED)');
  assert.equal(C({skippedBusy:true,ageSec:200},{threw:'RATE_LIMITED'}),'the Korean cash reading was skipped (KIS busy), then failed (KIS: RATE_LIMITED)');
  assert.equal(C({threw:'RATE_LIMITED'},{threw:'REQUEST_FAILED'}),'the Korean cash reading failed (KIS: RATE_LIMITED), then failed (KIS: REQUEST_FAILED)','"twice" only for the same failure');
  assert.equal(C({threw:'X'},{failed:'X',ageSec:200}),'the Korean cash reading failed twice (KIS: X); the stored reading was 200 seconds old');
  assert.equal(C({none:true},{noAnswer:true,boundSec:2}),'the Korean cash reading was not available, then got no answer from KIS within 2 seconds');
  const r=await ledgerOf([us(200000),fail('RATE_LIMITED')]).readOther('KR');assert.equal(r.cause,'the U.S. cash reading was 200 seconds old, then failed (KIS: RATE_LIMITED)');
});

test('a marked reading fresh at the read but stale at the check: refused with its cause and its attempts on the order (fix 3)',async()=>{
  let shift=0;const calls=[];const l=ledgerOf([{...us(119000),[READ_NOTE]:{failed:'RATE_LIMITED'}}],{calls});l.clock=()=>Date.now()+shift;
  const b=service(async op=>{if(op==='prepare-order'){shift=5000;return {ticket:'t',balance:{...KR,timestamp:new Date(Date.now()+5000).toISOString()},checkedAt:Date.now()};}if(op==='place-order')return {brokerOrderId:'1',ticketAgeMs:3};return [];},calls);
  const kr=engine(b,l);const o=kr.propose({symbol:'005930',side:'Buy',quantity:1,limitPrice:1000});const e=await kr.submit(o.id,'PLACE LIVE ORDER').then(()=>null,x=>x);
  assert.equal(e?.message,'FUNDING_BALANCE_STALE');assert.equal(reasonText(e.message,e.detail),'the U.S. cash reading failed (KIS: RATE_LIMITED); the stored reading was 119 seconds old');
  assert.equal(e.timings.otherAttempts.length,1);assert.equal(e.timings.otherAttempts[0].failed,'RATE_LIMITED');assert.equal(calls.includes('place-order'),false);
  // The same reading unmarked keeps the plain sentence, as before.
  shift=0;const p=ledgerOf([us(119000)]);p.clock=()=>Date.now()+shift;const r=await p.readOther('KR');assert.equal(r.cause,null);
});

test('the Korean read ends at one deadline, the retry included (fix 4)',async()=>{
  // A failure just before the deadline: no pause, no retry.
  let l=ledgerOf([()=>delay(250).then(()=>{throw fail('REQUEST_FAILED');}),us()],{pause:100,bound:5000});l.readDeadlineMs=300;
  let t=Date.now();let r=await l.readOther('US');assert.equal(r.attempts.length,1);assert.ok(Date.now()-t<400,'no retry past the deadline: '+(Date.now()-t));
  // A failure early: the retry gets only what is left of the deadline, not its own bound.
  l=ledgerOf([()=>delay(50).then(()=>{throw fail('REQUEST_FAILED');}),()=>delay(5000).then(us)],{pause:50,bound:5000});l.readDeadlineMs=400;
  t=Date.now();r=await l.readOther('US');const took=Date.now()-t;assert.equal(r.attempts.length,2);assert.equal(r.attempts[1].noAnswer,true);assert.ok(took>=380&&took<600,'ends at the deadline: '+took);
  // A first read that never answers ends at the deadline too.
  l=ledgerOf([()=>delay(5000).then(us)],{bound:5000});l.readDeadlineMs=200;t=Date.now();r=await l.readOther('US');assert.ok(Date.now()-t<350);assert.equal(r.attempts[0].noAnswer,true);
  // The U.S. read keeps its first attempt as before (later list); its retry is bounded by RETRY_BOUND_MS.
  const {READ_DEADLINE_MS,RETRY_BOUND_MS,RETRY_PAUSE_MS}=require('../electron/funding-ledger.cjs');assert.equal(READ_DEADLINE_MS,10000);assert.ok(RETRY_PAUSE_MS<READ_DEADLINE_MS&&RETRY_BOUND_MS<READ_DEADLINE_MS);
});

// Follow-up to review 1: wording.
test('a clean retry after a marked first attempt carries no cause; seconds are whole, rounded up, singular for one',async()=>{
  const r=await ledgerOf([{...us(200000),[READ_NOTE]:{failed:'RATE_LIMITED'}},us()]).readOther('KR');assert.equal(r.attempts.length,2);assert.equal(r.cause,null,'the reading used is clean');
  const C=(...a)=>FundingLedger.readCause('KR',a,null);
  assert.equal(C({noAnswer:true,boundSec:1}),'the Korean cash reading got no answer from KIS within 1 second');
  assert.equal(C({timedOut:true,waitedSec:1}),'the Korean cash reading waited 1 second for KIS and timed out');
  assert.equal(C({ageSec:1}),'the Korean cash reading was 1 second old');
  const l=ledgerOf([()=>delay(5000).then(us)],{bound:5000});l.readDeadlineMs=150;const x=await l.readOther('US');assert.equal(x.attempts[0].boundSec,1,'150 ms is 1 second, not 0');
  const y=ledgerOf([()=>delay(5000).then(us)],{bound:5000});y.readDeadlineMs=1200;const z=await y.readOther('US');assert.equal(z.attempts[0].boundSec,2,'1.2 seconds rounds up to 2');
});
