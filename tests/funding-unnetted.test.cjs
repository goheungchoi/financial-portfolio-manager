// Item A2 (the user, 2026-12-01: "Yes inside 1.6.2."; the planner's rulings): outside KIS's overnight state too, the
// funding check's Korean cash is the smallest of deposit, settled cash and the D+2 cash the reading's own parts add up to,
// so a reading whose settled cash is higher than its parts never funds the difference; a live reading missing a figure
// refuses buys (and a raise of a buy), a mock one keeps the smaller of deposit and settled cash. Through the real ledger;
// made-up accounts and amounts; no network.
const test=require('node:test'),assert=require('node:assert/strict');const {DatabaseSync}=require('node:sqlite');
const {FundingLedger}=require('../electron/funding-ledger.cjs');const SC=require('../electron/settlement-check.cjs');
const RATE=1300,RHO=RATE*1.02;
const fields=({dnca=5000000,nxdy,prvs,bfdyBuy=0,thdtBuy=0,bfdySell=0,thdtSell=0,bfdyFee=0,thdtFee=0}={})=>{const e=dnca-bfdyBuy-thdtBuy+bfdySell+thdtSell-bfdyFee-thdtFee;
  return {dnca_tot_amt:dnca,nxdy_excc_amt:nxdy??e,prvs_rcdl_excc_amt:prvs??e,bfdy_buy_amt:bfdyBuy,thdt_buy_amt:thdtBuy,bfdy_sll_amt:bfdySell,thdt_sll_amt:thdtSell,bfdy_tlex_amt:bfdyFee,thdt_tlex_amt:thdtFee,scts_evlu_amt:0,tot_evlu_amt:dnca};};
const reading=(raw,env='live')=>{const c=SC.krCheck(raw);return {accountKey:'acct',environment:env,timestamp:new Date().toISOString(),cash:raw.dnca_tot_amt,settledCash:raw.prvs_rcdl_excc_amt,raw,...(c?{settlementCheck:c}:{})};};
function setup(kr){const db=new DatabaseSync(':memory:');const us=()=>({accountKey:'acct:US',environment:kr.environment,cash:0,timestamp:new Date().toISOString(),fx:{usdKRW:RATE,timestamp:Date.now()},unsettled:{buyKRW:0}});
  const L=new FundingLedger(db,{fresh:async m=>m==='KR'?kr:us(),fx:()=>({usdKRW:RATE,timestamp:Date.now()})});L.init();
  const buy=(market,cost)=>L.admit({order:{id:market+Math.random(),accountKey:market==='US'?'acct:US':'acct',symbol:market==='US'?'NYSE:FXTB':'990090',side:'Buy',quantity:1,limitPrice:cost,status:'Ready'},market,cost,balance:null,environment:kr.environment});
  return {db,L,us,buy};}

test('D+1 netted but D+2 not (the relation off, not the overnight state): the parts\' figure, never the un-netted D+2',async()=>{
  const kr=reading(fields({thdtBuy:2000000,nxdy:3000000,prvs:5000000}));assert.ok(kr.settlementCheck?.relationOff&&!kr.settlementCheck.overnight,'the made-up shape');
  assert.deepEqual(FundingLedger.krCash(kr),{overnight:false,kCash:3000000,lowered:true,basis:SC.LOWER_BASIS});
  let t=setup(kr);assert.equal((await t.buy('KR',3000000)).fits,true);t=setup(kr);await assert.rejects(t.buy('KR',3000001),/INSUFFICIENT_CAPACITY/,'before A2 the room was 5,000,000');
  t=setup(kr);await assert.rejects(t.buy('US',Math.ceil(3000000/RHO)+1),/INSUFFICIENT_CAPACITY/);
  assert.equal(Math.floor(t.L.capacityFrom({account:'acct',market:'US',kr,us:t.us(),rate:RATE})*100)/100,Math.floor(3000000/RHO*100)/100,'the room is the same figure');
});

test('the state with a trade today (not the narrow overnight state): the parts\' figure',async()=>{
  const kr=reading(fields({bfdyBuy:2000000,thdtBuy:100000,nxdy:5000000,prvs:5000000}));assert.ok(!kr.settlementCheck?.overnight,'a trade today: not the narrow state');
  assert.equal(FundingLedger.krCash(kr).kCash,2900000);const t=setup(kr);await assert.rejects(t.buy('KR',2900001),/INSUFFICIENT_CAPACITY/);assert.equal((await setup(kr).buy('KR',2900000)).fits,true);
});

test('a live reading with a CORE field blank: buys refused with a plain reason, no room; a consistent reading is unchanged',async()=>{
  const raw=fields({thdtBuy:2000000});delete raw.bfdy_buy_amt;const kr=reading(raw);
  const t=setup(kr);await assert.rejects(t.buy('KR',1000),e=>e.message==='FUNDING_BALANCE_STALE'&&/missing a figure the cash check needs/.test(JSON.stringify(e.detail??e)));
  await assert.rejects(setup(kr).buy('US',10),/FUNDING_BALANCE_STALE/);assert.equal(t.L.capacityFrom({account:'acct',market:'US',kr,us:t.us(),rate:RATE}),null);
  const ok=reading(fields({thdtBuy:2000000}));assert.deepEqual(FundingLedger.krCash(ok),{overnight:false,kCash:3000000,basis:null},'consistent: no lowering, no basis');
  // Settled cash below the parts' figure: settled cash, as before (the rule only ever lowers).
  assert.equal(FundingLedger.krCash(reading(fields({thdtBuy:2000000,prvs:2500000}))).kCash,2500000);
});

test('mock: the thin shape (no parts) keeps the smaller of deposit and settled cash, said; a full mock reading is lowered like a live one',async()=>{
  const thin=reading({dnca_tot_amt:5000000,prvs_rcdl_excc_amt:4000000},'mock');
  assert.deepEqual(FundingLedger.krCash(thin),{overnight:false,kCash:4000000,basis:SC.MOCK_BASIS});assert.equal((await setup(thin).buy('KR',4000000)).fits,true,'mock buys still possible');
  assert.equal(FundingLedger.krCash(reading(fields({thdtBuy:2000000,nxdy:3000000,prvs:5000000}),'mock')).kCash,3000000);
  // The test stand-in (tests/helpers/mock-kis.cjs) gives the full parts now.
  const {MockKis}=require('./helpers/mock-kis.cjs');const m=new MockKis({environment:'mock'});const b=m.balance('KR');
  assert.ok(b?.raw,'the stand-in gives raw fields');for(const k of SC.CORE)assert.equal(typeof b.raw[k],'number',k);assert.equal(SC.krCheck(b.raw),null,'consistent');
});

test('a raised buy limit with a live figure missing is refused and the order stays where it is; the tracker waits 60 s; lowering is never checked',async()=>{
  const raw=fields();delete raw.thdt_sll_amt;const kr=reading(raw);const {L}=setup(kr);
  const order={id:'K1',accountKey:'acct',symbol:'990090',side:'Buy',quantity:1,limitPrice:1000,status:'Accepted'};L.track(order);const before=JSON.stringify(L.row('K1'));
  await assert.rejects(L.admitRevision({order,market:'KR',price:1100,balance:null,environment:'live'}),/FUNDING_BALANCE_STALE/);assert.equal(JSON.stringify(L.row('K1')),before,'the commitment untouched');
  // A revision that needs no more cash (the same or a lower price) is not refused by this rule.
  assert.deepEqual(await L.admitRevision({order,market:'KR',price:900,balance:null,environment:'live'}),{delta:0});
  // Through the engine and the tracker: no request to KIS, the order unchanged, and the next try no sooner than 60 s later.
  const {LiveEngine}=require('../electron/live-engine.cjs');const src=require('node:fs').readFileSync(require('node:path').join(__dirname,'../electron/live-engine.cjs'),'utf8');
  assert.ok(src.includes("if(!cancel&&order.side==='Buy'&&price>(order.currentPrice??order.limitPrice)){"),'only a raise of a buy reaches the funding check');
  const auto=require('node:fs').readFileSync(require('node:path').join(__dirname,'../electron/automation.cjs'),'utf8');
  assert.ok(auto.includes("if(!cancel&&code!=='ORDER_UNCERTAIN'){const failed=(o.failedRevisions??0)+1;engine.annotate?.(o.id,{failedRevisions:failed,[retryKey]:now+60000});"),'a refused revision is tried again no sooner than 60 s later');
  const db=new DatabaseSync(':memory:');const sent=[];const snap={accountKey:'acct',environment:'live',reportedTotal:5000000,cash:5000000,holdings:[]};
  const e=new LiveEngine(db,{request:async(op,d)=>{sent.push(op);return op==='orders'?{orders:[]}:{brokerOrderId:'R1'};}},()=>({status:'connected',snapshot:snap}));
  e.funding=new FundingLedger(db,{fresh:async m=>m==='KR'?kr:{accountKey:'acct:US',environment:'live',cash:0,timestamp:new Date().toISOString(),fx:{usdKRW:RATE,timestamp:Date.now()}},fx:()=>({usdKRW:RATE,timestamp:Date.now()})});e.funding.init();
  e.configure({symbols:[],maxOrderKRW:null,maxDailyTurnoverKRW:null,maxCompanyPct:null,lossLimit:{mode:'off',value:0}},'ENABLE LIVE');
  const o={id:'K2',accountKey:'acct',symbol:'990090',side:'Buy',quantity:1,limitPrice:1000,status:'Accepted',brokerOrderId:'B2',day:e.day(),market:'KR'};e.save(o);
  const r=await e.revise('K2',{price:1100}).then(()=>'sent',x=>x.message);assert.equal(r,'FUNDING_BALANCE_STALE');assert.ok(!sent.includes('revise-order'),'nothing sent to KIS');
  const after=e.orders().find(x=>x.id==='K2');assert.equal(after.limitPrice,1000);assert.equal(after.pendingRevision,undefined);assert.equal(after.status,'Accepted');
});

test('the double count while the relation is off: the parts already subtract the day\'s buys and the commitment still holds them (accepted; item B gives no evidence from such a reading)',async()=>{
  const kr=reading(fields({thdtBuy:2000000,nxdy:3000000,prvs:5000000}));const {L,buy}=setup(kr);
  L.track({id:'K3',accountKey:'acct',market:'KR',symbol:'990091',side:'Buy',quantity:1,filled:1,fillPrice:2000000,limitPrice:2000000,status:'Filled',resultCosts:{netCash:-2000000}});
  await assert.rejects(buy('KR',1000001),/INSUFFICIENT_CAPACITY/,'3,000,000 less the 2,000,000 still committed');
  assert.deepEqual(L.releaseEvidenceKR('acct',kr,{rows:()=>[],readAt:()=>Date.now()}),[],'no evidence release from a relation-off reading');
});

test('the reviews\' room says the lowered figure\'s basis outside the overnight state too',()=>{
  const {LiveEngine}=require('../electron/live-engine.cjs');const kr=reading(fields({thdtBuy:2000000,nxdy:3000000,prvs:5000000}));const {L,us}=setup(kr);
  const e=new LiveEngine(new DatabaseSync(':memory:'),{request:async()=>({})},()=>({status:'connected',snapshot:{accountKey:'acct:US',environment:'live',cash:0,holdings:[]}}),{market:'US'});
  e.funding=L;e.krReading=()=>kr;const w=e.wonRule(us()).wonRule;assert.equal(w.cashBasis,SC.LOWER_BASIS);assert.equal(w.roomUSD,Math.floor(3000000/RHO*100)/100);
  e.krReading=()=>reading(fields({thdtBuy:2000000}));assert.equal('cashBasis' in e.wonRule(us()).wonRule,false);
});

test('the reviewer\'s cases: a ₩1 difference is not a lowering; a missing figure is said to the reviews; held or provisional readings with a field missing; empty and absent raw',()=>{
  // Fee rounding: expected ₩1 below settled cash is within krCheck's tolerance: no lowering, no basis.
  const r1=fields({thdtBuy:2000000,thdtFee:1,prvs:3000000});assert.equal(SC.expectedCash(r1),2999999);assert.deepEqual(FundingLedger.krCash(reading(r1)),{overnight:false,kCash:3000000,basis:null});
  assert.equal(FundingLedger.krCash(reading(fields({thdtBuy:2000000,thdtFee:2,prvs:3000000}))).kCash,2999998,'₩2: lowered');
  // A live figure missing: no cash, the reason said (fundingHold and wonRule show it).
  const raw=fields();delete raw.bfdy_sll_amt;assert.deepEqual(FundingLedger.krCash(reading(raw)),{overnight:false,missing:true,kCash:NaN,basis:SC.MISSING_BASIS});
  const {LiveEngine}=require('../electron/live-engine.cjs');const kr=reading(raw);const {L,us}=setup(kr);const e=new LiveEngine(new DatabaseSync(':memory:'),{request:async()=>({})},()=>({status:'connected',snapshot:{accountKey:'acct:US',environment:'live',cash:0,holdings:[]}}),{market:'US'});
  e.funding=L;e.krReading=()=>kr;const w=e.wonRule(us()).wonRule;assert.equal(w.roomUSD,null);assert.equal(w.cashBasis,SC.MISSING_BASIS);
  // A held or provisional reading with a field missing: the overnight path wins and gives no figure (refused).
  const held=SC.fundingReading({snapshot:reading(fields({thdtBuy:2000000})),fresh:{...reading(raw),settlementCheck:{overnight:true}}});assert.ok(Number.isNaN(FundingLedger.krCash(held).kCash));
  assert.ok(Number.isNaN(FundingLedger.krCash({...reading(raw),settlementProvisional:'x',settlementCheck:{overnight:true}}).kCash));
  // Mock with an empty raw: the smaller of deposit and settled cash, said; live with raw absent (a stand-in): the same, unsaid.
  assert.deepEqual(FundingLedger.krCash({accountKey:'acct',environment:'mock',cash:5000000,settledCash:4000000,raw:{}}),{overnight:false,kCash:4000000,basis:SC.MOCK_BASIS});
  assert.deepEqual(FundingLedger.krCash({accountKey:'acct',environment:'live',cash:5000000,settledCash:4000000}),{overnight:false,kCash:4000000,basis:null});
});

test('a raise of a ticket order with a live figure missing is refused too (the hold-back for shorts does not apply to tickets, the check still runs)',async()=>{
  const raw=fields();delete raw.thdt_buy_amt;const {L}=setup(reading(raw));const order={id:'T1',accountKey:'acct',symbol:'990092',side:'Buy',quantity:1,limitPrice:1000,status:'Accepted',madeBy:'ticket'};L.track(order);
  await assert.rejects(L.admitRevision({order,market:'KR',price:1200,balance:null,environment:'live'}),e=>e.message==='FUNDING_BALANCE_STALE'&&e.missingField===true);
});
