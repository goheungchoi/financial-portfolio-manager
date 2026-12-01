// Item B (the user, 2026-12-01: "Fix the double count"; artifacts/reviews/2026-12-01-phone-and-live-issues/itemB-design.md):
// a filled Korean buy's funding is released by KIS's evidence (FundingLedger.releaseEvidenceKR), so the purchase is no
// longer subtracted twice (in KIS's D+2 cash and as a commitment) for three business days. Through the real ledger, its
// capacity and its admission check. Made-up accounts, stocks, dates and amounts; no network.
const test=require('node:test'),assert=require('node:assert/strict');const {DatabaseSync}=require('node:sqlite');
const {FundingLedger}=require('../electron/funding-ledger.cjs');const {krCheck}=require('../electron/settlement-check.cjs');
const DAY='2026-11-10',PREV='2026-11-09',T=(h,m=0,day=DAY)=>Date.parse(`${day}T${String(h).padStart(2,'0')}:${String(m).padStart(2,'0')}:00+09:00`);
const FILL=T(10),RATE=1300,RHO=RATE*1.02;
// KIS's summary fields of a consistent Korean reading: deposit, D+1 and D+2 cash, the day's and the previous day's buys,
// sales and fees. D+2 = deposit − buys + sales − fees unless given.
function raw({dnca=6000000,thdtBuy=3090000,bfdyBuy=0,thdtSell=0,bfdySell=0,thdtFee=500,bfdyFee=0,prvs}={}){const d2=prvs??dnca-thdtBuy-bfdyBuy+thdtSell+bfdySell-thdtFee-bfdyFee;
  return {dnca_tot_amt:dnca,nxdy_excc_amt:d2,prvs_rcdl_excc_amt:d2,thdt_buy_amt:thdtBuy,bfdy_buy_amt:bfdyBuy,thdt_sll_amt:thdtSell,bfdy_sll_amt:bfdySell,thdt_tlex_amt:thdtFee,bfdy_tlex_amt:bfdyFee,scts_evlu_amt:0,tot_evlu_amt:dnca};}
function reading(at,fields=raw(),extra={}){const check=krCheck(fields);return {accountKey:'acct',environment:'mock',timestamp:new Date(at).toISOString(),cash:fields.dnca_tot_amt,settledCash:fields.prvs_rcdl_excc_amt,raw:fields,...(check?{settlementCheck:check}:{}),...extra};}
function setup(){const db=new DatabaseSync(':memory:');db.exec('CREATE TABLE live_intents(id TEXT PRIMARY KEY,payload TEXT NOT NULL);CREATE TABLE kr_calendar(day TEXT PRIMARY KEY,open INTEGER NOT NULL,fetchedAt INTEGER NOT NULL)');
  const s={now:T(10,5),kr:null,us:null};
  const L=new FundingLedger(db,{clock:()=>s.now,fresh:async m=>m==='KR'?s.kr:s.us,fx:()=>({usdKRW:RATE,timestamp:s.now})});L.init();
  const add=o=>{db.prepare('INSERT INTO live_intents VALUES(?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload').run(o.id,JSON.stringify(o));L.track(o);return o;};
  // An app buy: 3 shares at 1,030,000 (gross 3,090,000; KIS's net cash 3,090,500 with its fee), filled at 10:00 KST.
  const buy=(id,extra={})=>({id,accountKey:'acct',market:'KR',symbol:'990070',side:'Buy',quantity:3,filled:3,fillPrice:1030000,limitPrice:1030000,status:'Filled',resultCosts:{netCash:-3090500},day:DAY,createdAt:T(9,59),filledObservedAt:FILL,brokerOrderId:'0000000101',...extra});
  const hist={rows:{},readAt:{}};const history={rows:d=>hist.rows[d]??[],readAt:d=>hist.readAt[d]??null};
  const row=(orderId,amount,extra={})=>({orderId,originalOrderId:null,side:'Buy',filled:3,quantity:3,remaining:0,executionAmount:amount,status:'Filled',...extra});
  const usFresh=()=>({accountKey:'acct:US',environment:'mock',cash:0,timestamp:new Date(s.now).toISOString(),fx:{usdKRW:RATE,timestamp:s.now},unsettled:{buyKRW:0}});
  const room=R=>L.capacityFrom({account:'acct',market:'US',kr:R,us:usFresh(),rate:RATE});
  const usBuy=async(R,usd)=>{s.kr=R;s.us=usFresh();return L.admit({order:{id:'U'+Math.random(),accountKey:'acct:US',symbol:'NYSE:FXTA',side:'Buy',quantity:1,limitPrice:usd,status:'Ready'},market:'US',cost:usd,balance:null,environment:'mock'});};
  return {db,L,s,add,buy,hist,history,row,room,usBuy};}

test('today\'s shape: a purchase a little larger than the cash left: room 0 and a U.S. buy refused before KIS\'s proof, positive and admitted after it',async()=>{
  const {db,L,s,add,buy,hist,history,row,room,usBuy}=setup();add(buy('K1'));
  hist.rows[DAY]=[row('101',3090000)];
  // A reading 30 s after the fill (inside the 60 s margin): nothing yet. KIS's D+2 cash already has the purchase out
  // (2,909,500) and the commitment (3,090,500) is still held: room 0, the U.S. buy refused.
  s.now=T(10,0)+30000;hist.readAt[DAY]=s.now;const early=reading(s.now);assert.equal(early.settlementCheck,undefined,'the made-up reading is consistent');
  assert.deepEqual(L.releaseEvidenceKR('acct',early,history),[]);assert.equal(room(early),0);
  await assert.rejects(usBuy(early,100),/INSUFFICIENT_CAPACITY/);
  // Five minutes after the fill, history read a minute before: released, the filled part with its fee.
  s.now=T(10,5);hist.readAt[DAY]=T(10,30);const R=reading(s.now);const out=L.releaseEvidenceKR('acct',R,history);
  assert.deepEqual(out.map(x=>[x.orderId,x.tradeDay,x.field,x.gross]),[['K1',DAY,'thdt_buy_amt',3090000]]);assert.equal(out[0].cents,FundingLedger.filledCents(L.row('K1')));
  assert.equal(L.commitments('acct').krw,0);assert.equal(Math.round(room(R)*100)/100,Math.floor(2909500/RHO*100)/100);
  const ok=await usBuy(R,1000);assert.equal(ok.fits,true,'admitted after the proof');
  const rel=db.prepare("SELECT reason,citationId,reconciliationId FROM funding_releases WHERE orderId='K1'").all();assert.equal(rel.length,1);
  assert.equal(rel[0].reason,'settled by evidence');assert.equal(rel[0].reconciliationId,'evidence:K1');assert.match(rel[0].citationId,/thdt_buy_amt 3090000, prvs_rcdl_excc_amt 2909500, dnca_tot_amt 6000000; history .*: 1 buy fills, gross 3090000/);
});

test('no double release with the age path, either order',()=>{
  const a=setup();a.add(a.buy('K1'));a.hist.rows[DAY]=[a.row('101',3090000)];a.hist.readAt[DAY]=T(10,30);
  assert.equal(a.L.releaseEvidenceKR('acct',reading(T(10,5)),a.history).length,1);assert.deepEqual(a.L.releaseAgedKR('acct',{now:T(10,0,'2026-11-20')}),[],'age finds nothing left');
  const b=setup();b.add(b.buy('K1'));b.hist.rows[DAY]=[b.row('101',3090000)];b.hist.readAt[DAY]=T(10,4,'2026-11-20');
  assert.equal(b.L.releaseAgedKR('acct',{now:T(10,0,'2026-11-20')}).length,1);assert.deepEqual(b.L.releaseEvidenceKR('acct',reading(T(10,5)),b.history),[],'evidence finds nothing left');
  for(const {db} of [a,b])assert.equal(db.prepare("SELECT COUNT(*) n FROM funding_releases WHERE orderId='K1'").get().n,1);
});

test('no evidence from a reading that is not consistent: overnight, relation off, held, provisional, a missing field, another account',()=>{
  const {L,add,buy,hist,history,row}=setup();add(buy('K1'));hist.rows[DAY]=[row('101',3090000)];hist.readAt[DAY]=T(10,30);const at=T(10,5);
  const off=reading(at,raw({prvs:2950000}));assert.ok(off.settlementCheck?.relationOff);
  const overnight=reading(at,{...raw({thdtBuy:0,thdtFee:0,bfdyBuy:3090000}),nxdy_excc_amt:6000000,prvs_rcdl_excc_amt:6000000});assert.ok(overnight.settlementCheck?.overnight);
  const missing=reading(at);delete missing.raw.thdt_buy_amt;
  for(const R of [off,overnight,reading(at,raw(),{settlementHeld:'held'}),reading(at,raw(),{settlementProvisional:'provisional'}),missing,reading(at,raw(),{accountKey:'other'})])
    assert.deepEqual(L.releaseEvidenceKR('acct',R,history),[]);
  assert.ok(L.commitments('acct').krw>3000000,'still committed');
});

test('an outside purchase of the same size on the day, the app\'s fill not yet in KIS\'s figure: nothing; once the figure covers both: the app\'s only',()=>{
  const {L,s,add,buy,hist,history,row}=setup();add(buy('K1'));hist.rows[DAY]=[row('101',3090000),row('202',3090000)];hist.readAt[DAY]=T(10,30);
  assert.deepEqual(L.releaseEvidenceKR('acct',reading(T(10,5),raw({thdtBuy:3090000})),history),[],'KIS lists one of the two buys');
  s.now=T(10,6);const both=reading(T(10,6),raw({thdtBuy:6180000,thdtFee:1000}));hist.readAt[DAY]=T(10,30);
  assert.deepEqual(L.releaseEvidenceKR('acct',both,history).map(x=>[x.orderId,x.gross]),[['K1',6180000]]);
});

test('history missing, failed, or read more than 120 s before the reading: age only; the app order must be in it with its fills',()=>{
  const {L,add,buy,hist,history,row}=setup();add(buy('K1'));const R=reading(T(10,5));hist.rows[DAY]=[row('101',3090000)];
  assert.deepEqual(L.releaseEvidenceKR('acct',R,history),[],'never read');
  hist.readAt[DAY]=T(10,5)-121000;assert.deepEqual(L.releaseEvidenceKR('acct',R,history),[],'too old');hist.readAt[DAY]=T(10,5)-60000;assert.deepEqual(L.releaseEvidenceKR('acct',R,history),[],'read before the reading (a later purchase could stand in)');
  hist.readAt[DAY]=T(10,30);assert.deepEqual(L.releaseEvidenceKR('acct',R,{rows:()=>{throw new Error('x');},readAt:history.readAt}),[],'failed');
  hist.rows[DAY]=[row('101',1030000,{filled:1,remaining:2,status:'Partially filled'})];assert.deepEqual(L.releaseEvidenceKR('acct',R,history),[],'the history lists fewer shares than the app saw filled');
  hist.rows[DAY]=[row('999',3090000)];assert.deepEqual(L.releaseEvidenceKR('acct',R,history),[],'the app order is not in the history');
  hist.rows[DAY]=[row('105',3090000,{originalOrderId:'101'})];assert.equal(L.releaseEvidenceKR('acct',R,history).length,1,'found through its revision');
});

test('the day rolls over between the fill and the reading: the previous business day\'s buys (bfdy_buy_amt) and that day\'s history read after its close',()=>{
  const {L,s,add,buy,hist,history,row}=setup();add(buy('K1',{day:PREV,createdAt:T(9,59,PREV),filledObservedAt:T(10,0,PREV)}));hist.rows[PREV]=[row('101',3090000)];s.now=T(9,11);
  const R=reading(T(9,10),raw({thdtBuy:0,thdtFee:0,bfdyBuy:3090000,bfdyFee:500}));assert.equal(R.settlementCheck,undefined);
  hist.readAt[PREV]=T(15,0,PREV);assert.deepEqual(L.releaseEvidenceKR('acct',R,history),[],'that day\'s history read before its 20:00 close, and long before the reading');
  hist.readAt[PREV]=T(20,30,PREV);assert.deepEqual(L.releaseEvidenceKR('acct',R,history).map(x=>[x.orderId,x.field]),[['K1','bfdy_buy_amt']]);
});

test('a reading that turns relation-off after a release takes nothing back',()=>{
  const {db,L,add,buy,hist,history,row,room}=setup();add(buy('K1'));hist.rows[DAY]=[row('101',3090000)];hist.readAt[DAY]=T(10,30);
  assert.equal(L.releaseEvidenceKR('acct',reading(T(10,5)),history).length,1);const off=reading(T(10,10),raw({prvs:2800000}));assert.ok(off.settlementCheck?.relationOff);
  assert.deepEqual(L.releaseEvidenceKR('acct',off,history),[]);assert.equal(L.commitments('acct').krw,0,'still released (append-only)');
  assert.equal(db.prepare("SELECT COUNT(*) n FROM funding_releases WHERE orderId='K1'").get().n,1);assert.ok(room({...off,settledCash:2800000})>0,'the room follows that reading\'s own figures');
});

test('a partial fill, then a cancelled remainder: only the filled part, by its cumulative amount; the remainder stays committed',()=>{
  const {L,s,add,buy,hist,history,row}=setup();add(buy('K1',{filled:1,status:'Partially filled',resultCosts:{netCash:-1030200},filledObservedAt:undefined,lastFillSeenAt:FILL}));
  hist.rows[DAY]=[row('101',1030000,{filled:1,remaining:2,status:'Partially filled'})];hist.readAt[DAY]=T(10,30);
  const first=L.releaseEvidenceKR('acct',reading(T(10,5),raw({thdtBuy:1030000,thdtFee:200})),history);assert.equal(first.length,1);
  const left=L.commitments('acct').krw;assert.ok(left>2000000,`the two unfilled shares stay: ${left}`);
  // A second share fills, then the order is cancelled: only the difference is released; the cancelled share stays (U8).
  add(buy('K1',{filled:2,status:'Canceled',resultCosts:{netCash:-2060400},filledObservedAt:T(10,20),lastFillSeenAt:T(10,20)}));hist.rows[DAY]=[row('101',2060000,{filled:2,remaining:0,status:'Canceled'})];hist.readAt[DAY]=T(10,30);
  s.now=T(10,25);const second=L.releaseEvidenceKR('acct',reading(T(10,25),raw({thdtBuy:2060000,thdtFee:400})),history);assert.equal(second.length,1);
  assert.equal(L.releasedCents('K1'),Math.round(L.row('K1').amount*100-(L.row('K1').remainderQty??0)*(L.row('K1').perShare??0)*100),'never more than filled');
  assert.ok(L.commitments('acct').krw>0,'the cancelled share stays committed');
});

test('two purchases the same day: one reading releases both, or neither',()=>{
  const {L,s,add,buy,hist,history,row}=setup();add(buy('K1'));add(buy('K2',{brokerOrderId:'0000000102',filledObservedAt:T(10,1)}));hist.rows[DAY]=[row('101',3090000),row('102',3090000)];hist.readAt[DAY]=T(10,30);
  assert.deepEqual(L.releaseEvidenceKR('acct',reading(T(10,5),raw({thdtBuy:3090000})),history),[],'KIS lists one');
  s.now=T(10,6);assert.deepEqual(L.releaseEvidenceKR('acct',reading(T(10,6),raw({thdtBuy:6180000,thdtFee:1000,dnca:9000000})),history).map(x=>x.orderId).sort(),['K1','K2']);
});

test('a sale and a deposit between the fill and the reading do not hide the proof',()=>{
  const {L,add,buy,hist,history,row}=setup();add(buy('K1'));hist.rows[DAY]=[row('101',3090000),{...row('103',500000),side:'Sell'}];hist.readAt[DAY]=T(10,30);
  const R=reading(T(10,5),raw({dnca:7000000,thdtSell:500000,thdtFee:900}));assert.equal(R.settlementCheck,undefined);
  assert.equal(L.releaseEvidenceKR('acct',R,history).length,1);
});

test('the app wires it at each Korean balance reading and right after each history read of today, never from a held or provisional reading',()=>{
  const main=require('node:fs').readFileSync(require('node:path').join(__dirname,'../electron/main.cjs'),'utf8');
  assert.ok(main.includes('const evidenceKR=()=>{const s=kisState.snapshot;if(!s?.accountKey||kisState.heldReading||s.settlementProvisional)return;'));
  assert.ok(main.includes('fundingLedger.releaseEvidenceKR(s.accountKey,s,history)'));assert.ok(main.includes('live.onHistoryRead=()=>evidenceKR();'));
  assert.ok(main.includes('// Item B: and by KIS\'s evidence (evidenceKR, below), at each reading and right after each history read of today.\n    evidenceKR();'));
  // The engine calls onHistoryRead after today's history is recorded and its read time set.
  const {LiveEngine}=require('../electron/live-engine.cjs');const calls=[];const e=new LiveEngine(new DatabaseSync(':memory:'),{request:async()=>({orders:[]})},()=>({status:'connected',snapshot:{accountKey:'acct',environment:'mock',cash:0,holdings:[]}}));
  e.onHistoryRead=day=>calls.push([day,e.historyReadAt]);return e.readHistory().then(()=>{assert.equal(calls.length,1);assert.equal(calls[0][0],e.day());assert.ok(calls[0][1]>0,'the read time is set before the hook');});
});

test('the ordinary day through the wiring order, a Korea-only account with no U.S. reading: purchase, reading, history read after it: released at that history read',()=>{
  const {L,s,add,buy,hist,history,row}=setup();add(buy('K1'));hist.rows[DAY]=[row('101',3090000)];
  // 10:05 reading; the last history read was 10:04: nothing at the reading.
  s.now=T(10,5);hist.readAt[DAY]=T(10,4);const R=reading(T(10,5));assert.deepEqual(L.releaseEvidenceKR('acct',R,history),[]);
  // The next history read at 10:05:30: the same reading, 30 s old: released then.
  s.now=T(10,5)+30000;hist.readAt[DAY]=s.now;assert.equal(L.releaseEvidenceKR('acct',R,history).length,1);
  // A reading more than 5 minutes old at the history read: nothing.
  const b=setup();b.add(b.buy('K1'));b.hist.rows[DAY]=[b.row('101',3090000)];b.s.now=T(10,11);b.hist.readAt[DAY]=b.s.now;assert.deepEqual(b.L.releaseEvidenceKR('acct',reading(T(10,5)),b.history),[]);
});

test('a fill that arrives between the reading and the history read: the history\'s gross exceeds the reading\'s total, nothing until a later reading covers it',()=>{
  const {L,s,add,buy,hist,history,row}=setup();add(buy('K1'));const R=reading(T(10,5));
  // A purchase in KIS's app at 10:05:10, in the 10:05:30 history but not in the 10:05 reading.
  hist.rows[DAY]=[row('101',3090000),row('202',1000000,{filled:1,quantity:1})];s.now=T(10,5)+30000;hist.readAt[DAY]=s.now;
  assert.deepEqual(L.releaseEvidenceKR('acct',R,history),[]);
  s.now=T(10,6)+30000;hist.readAt[DAY]=s.now;assert.equal(L.releaseEvidenceKR('acct',reading(T(10,6),raw({thdtBuy:4090000,thdtFee:600})),history).length,1);
});

test('the own-fills sum dates an app record without a day field as the grouping does (its acceptance or creation in Seoul)',()=>{
  const {db,L,add,buy,hist,history,row}=setup();add(buy('K1'));
  // K2: an app buy of the day with no day field and no commitment left (released before), not in KIS's total.
  db.prepare('INSERT INTO live_intents VALUES(?,?)').run('K2',JSON.stringify(buy('K2',{day:undefined,acceptedAt:T(9,30),brokerOrderId:'0000000102'})));
  hist.rows[DAY]=[row('101',3090000)];hist.readAt[DAY]=T(10,30);
  assert.deepEqual(L.releaseEvidenceKR('acct',reading(T(10,5)),history),[],'KIS\'s total covers K1 only; K2, dated by its acceptance, is in the own sum');
});

test('the engine refreshes lastFillSeenAt whenever an order\'s fills grow (the real applyHistory), so a partly filled open order qualifies',()=>{
  const {LiveEngine}=require('../electron/live-engine.cjs');const e=new LiveEngine(new DatabaseSync(':memory:'),{request:async()=>({})},()=>({status:'connected',snapshot:{accountKey:'acct',environment:'mock',cash:0,holdings:[]}}));
  const o={id:'K1',accountKey:'acct',symbol:'990070',side:'Buy',quantity:3,filled:0,limitPrice:1000,status:'Accepted',brokerOrderId:'101',day:DAY};
  const row=(f,st)=>({orderId:'101',originalOrderId:null,symbol:'990070',side:'Buy',quantity:3,filled:f,remaining:3-f,rejected:0,executionAmount:f*1000,averagePrice:1000,orderPrice:1000,status:st});
  const a=e.applyHistory(o,[row(1,'Partially filled')]);assert.equal(a.status,'Partially filled');assert.ok(a.lastFillSeenAt>0,'set on the first fill');assert.equal(a.filledObservedAt,undefined,'filledObservedAt only once closed, as before');
  assert.equal(e.applyHistory({...a,lastFillSeenAt:1},[row(1,'Partially filled')]).lastFillSeenAt,1,'unchanged while the fills do not grow');
  assert.ok(e.applyHistory({...a,lastFillSeenAt:1},[row(3,'Filled')]).lastFillSeenAt>1,'refreshed when they grow');
});

test('all of a day or none: an app buy with no fill time, or whose ledger quantity differs from its record, holds the whole day back',()=>{
  const {L,add,buy,hist,history,row}=setup();add(buy('K1'));add(buy('K2',{brokerOrderId:'0000000102',filledObservedAt:undefined}));hist.rows[DAY]=[row('101',3090000),row('102',3090000)];hist.readAt[DAY]=T(10,30);
  const R=reading(T(10,6),raw({thdtBuy:6180000,thdtFee:1000,dnca:9000000}));assert.deepEqual(L.releaseEvidenceKR('acct',R,history),[],'K2 has no fill time');
  const b=setup();b.add(b.buy('K1'));b.hist.rows[DAY]=[b.row('101',3090000)];b.hist.readAt[DAY]=T(10,30);
  b.db.prepare('UPDATE live_intents SET payload=? WHERE id=?').run(JSON.stringify(b.buy('K1',{filled:2})),'K1');
  assert.deepEqual(b.L.releaseEvidenceKR('acct',reading(T(10,5)),b.history),[],'the ledger says 3 filled, the record 2');
});

test('the previous Korean business day across a weekend and a holiday from the KIS calendar',()=>{
  const MON='2026-11-16',FRI='2026-11-13';const {db,L,s,add,buy,hist,history,row}=setup();s.now=T(9,11,MON);
  add(buy('K1',{day:FRI,createdAt:T(9,59,FRI),filledObservedAt:T(10,0,FRI)}));hist.rows[FRI]=[row('101',3090000)];hist.readAt[FRI]=T(20,30,FRI);
  const R=reading(T(9,10,MON),raw({thdtBuy:0,thdtFee:0,bfdyBuy:3090000,bfdyFee:500}));
  assert.deepEqual(L.releaseEvidenceKR('acct',R,history).map(x=>[x.tradeDay,x.field]),[[FRI,'bfdy_buy_amt']],'Friday is the business day before Monday');
  // With Friday a holiday in the calendar, the business day before Monday is Thursday: Friday's buys are not checked.
  const c=setup();c.s.now=T(9,11,MON);c.db.prepare('INSERT INTO kr_calendar VALUES(?,?,?)').run(FRI,0,0);c.add(c.buy('K1',{day:FRI,createdAt:T(9,59,FRI),filledObservedAt:T(10,0,FRI)}));c.hist.rows[FRI]=[c.row('101',3090000)];c.hist.readAt[FRI]=T(20,30,FRI);
  assert.deepEqual(c.L.releaseEvidenceKR('acct',R,c.history),[]);
});

test('the planner\'s review: a zero amount proves nothing; KIS\'s total must cover the app\'s own fills; a later purchase cannot stand in; the ledger checks the relation itself; no evidence on a non-business day',()=>{
  // A history row with a filled quantity and an amount of 0, and a KIS total of 0: nothing.
  let a=setup();a.add(a.buy('K1'));a.hist.rows[DAY]=[a.row('101',0)];a.hist.readAt[DAY]=T(10,30);
  assert.deepEqual(a.L.releaseEvidenceKR('acct',reading(T(10,5),raw({thdtBuy:0,thdtFee:0})),a.history),[],'zero amount');
  // A history amount too small, matched by KIS's total: the app's own fills (3 × 1,030,000) are not covered.
  a=setup();a.add(a.buy('K1'));a.hist.rows[DAY]=[a.row('101',1000)];a.hist.readAt[DAY]=T(10,30);
  assert.deepEqual(a.L.releaseEvidenceKR('acct',reading(T(10,5),raw({thdtBuy:1000,thdtFee:0})),a.history),[],'the app\'s own fills not covered');
  // An unknown fill price: no evidence release.
  a=setup();a.add(a.buy('K1',{fillPrice:null}));a.hist.rows[DAY]=[a.row('101',3090000)];a.hist.readAt[DAY]=T(10,30);
  assert.deepEqual(a.L.releaseEvidenceKR('acct',reading(T(10,5)),a.history),[],'no fill price');
  // History read at 10:04 lists only the app's fill; the 10:05 reading's total is a purchase the user made after the read.
  a=setup();a.add(a.buy('K1'));a.hist.rows[DAY]=[a.row('101',3090000)];a.hist.readAt[DAY]=T(10,4);
  assert.deepEqual(a.L.releaseEvidenceKR('acct',reading(T(10,5)),a.history),[],'history read before the reading');
  // A reading without a settlementCheck mark whose own figures break KIS's relation: the ledger checks it itself.
  a=setup();a.add(a.buy('K1'));a.hist.rows[DAY]=[a.row('101',3090000)];a.hist.readAt[DAY]=T(10,30);
  const unmarked=reading(T(10,5),raw({prvs:2950000}));delete unmarked.settlementCheck;assert.deepEqual(a.L.releaseEvidenceKR('acct',unmarked,a.history),[],'relation off, unmarked');
  // A reading taken on Saturday: none (KIS's "today" is still Friday).
  const SAT='2026-11-14',FRI='2026-11-13';a=setup();a.add(a.buy('K1',{day:FRI,createdAt:T(9,59,FRI),filledObservedAt:T(10,0,FRI)}));a.hist.rows[FRI]=[a.row('101',3090000)];a.hist.readAt[FRI]=T(20,30,FRI);
  assert.deepEqual(a.L.releaseEvidenceKR('acct',reading(T(10,0,SAT),raw({thdtBuy:0,thdtFee:0,bfdyBuy:3090000,bfdyFee:500})),a.history),[],'non-business day');
  assert.deepEqual(a.L.releaseEvidenceKR('acct',reading(T(10,0,SAT),raw()),a.history),[],'non-business day, today\'s figure');
});

test('a reading stamped more than 10 s in the future is not evidence',()=>{
  const {L,s,add,buy,hist,history,row}=setup();add(buy('K1'));hist.rows[DAY]=[row('101',3090000)];hist.readAt[DAY]=T(10,30);s.now=T(10,5);
  assert.deepEqual(L.releaseEvidenceKR('acct',reading(T(10,5)+11000),history),[],'11 s ahead');assert.equal(L.releaseEvidenceKR('acct',reading(T(10,5)+5000),history).length,1,'5 s ahead: within the margin');
});
