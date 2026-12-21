// Item A (the user, 2026-12-01: "Allow on the smallest figure." and "Buys are held to the smallest cash figure.";
// artifacts/reviews/2026-12-01-phone-and-live-issues/itemA-design.md): while KIS nets last night's settlement (the
// overnight state, held or provisional), buys are checked against the smallest of the fresh deposit, the D+2 cash
// expected from the reading's own parts, and the last consistent reading's cash, instead of being refused as stale (held)
// or counting the un-netted settlement as cash (provisional). Through the real funding check with stand-in KIS readings.
// Made-up accounts and amounts; no network.
const test=require('node:test'),assert=require('node:assert/strict');const {DatabaseSync}=require('node:sqlite');
const {FundingLedger}=require('../electron/funding-ledger.cjs');const SC=require('../electron/settlement-check.cjs');
const RATE=1300,RHO=RATE*1.02,NOW=Date.parse('2026-11-11T00:30:00+09:00');
// The overnight state: a previous-day buy listed, no trade today, D+1 and D+2 equal to the deposit (KIS has not netted).
function overnightRaw({dnca=5000000,bfdyBuy=2000000,bfdyFee=300,bfdySell=0}={}){return {dnca_tot_amt:dnca,nxdy_excc_amt:dnca,prvs_rcdl_excc_amt:dnca,bfdy_buy_amt:bfdyBuy,thdt_buy_amt:0,bfdy_sll_amt:bfdySell,thdt_sll_amt:0,bfdy_tlex_amt:bfdyFee,thdt_tlex_amt:0,scts_evlu_amt:0,tot_evlu_amt:dnca};}
const snap=(raw,at,extra={})=>{const check=SC.krCheck(raw);return {accountKey:'acct',environment:'live',timestamp:new Date(at).toISOString(),cash:raw.dnca_tot_amt,settledCash:raw.prvs_rcdl_excc_amt,raw,...(check?{settlementCheck:check}:{}),...extra};};
// The evening's consistent reading: D+2 already net of the day's buy.
// Its raw fields consistent (A2: a live reading's own parts must add up to its settled cash).
const evening=(settled=2999700)=>({accountKey:'acct',environment:'live',timestamp:new Date(NOW-3600000).toISOString(),cash:5000000,settledCash:settled,raw:{dnca_tot_amt:5000000,nxdy_excc_amt:settled,prvs_rcdl_excc_amt:settled,bfdy_buy_amt:0,thdt_buy_amt:5000000-settled,bfdy_sll_amt:0,thdt_sll_amt:0,bfdy_tlex_amt:0,thdt_tlex_amt:0}});
function setup(kr){const db=new DatabaseSync(':memory:');const s={kr,now:NOW,fxAt:NOW};
  const us=()=>({accountKey:'acct:US',environment:'live',cash:0,timestamp:new Date(s.now).toISOString(),fx:{usdKRW:RATE,timestamp:s.fxAt},unsettled:{buyKRW:0}});
  const L=new FundingLedger(db,{clock:()=>s.now,fresh:async m=>m==='KR'?s.kr:us(),fx:()=>({usdKRW:RATE,timestamp:s.fxAt})});L.init();
  const buy=(market,cost)=>L.admit({order:{id:market+Math.random(),accountKey:market==='US'?'acct:US':'acct',symbol:market==='US'?'NYSE:FXTA':'990080',side:'Buy',quantity:1,limitPrice:cost,status:'Ready'},market,cost,balance:null,environment:'live'});
  return {db,L,s,us,buy};}

test('held: the fresh reading with the smallest of deposit, expected cash and the earlier reading; Korean and U.S. buys within it admitted, over it refused',async()=>{
  const fresh=snap(overnightRaw(),NOW);assert.ok(fresh.settlementCheck?.overnight,'the made-up reading is in the overnight state');
  // Each figure the smallest in turn: the earlier reading's, the expected (E = 5,000,000 − 2,000,000 − 300), the deposit.
  for(const [held,raw,want] of [[evening(2500000),overnightRaw(),2500000],[evening(4000000),overnightRaw(),2999700],[evening(9000000),overnightRaw({bfdyBuy:0,bfdyFee:0,bfdySell:6000000}),5000000]]){
    const kr=SC.fundingReading({snapshot:held,fresh:snap(raw,NOW)});assert.equal(kr.holdCash.kCash,want);assert.equal(kr.timestamp,new Date(NOW).toISOString(),'the fresh reading\'s time');
    const {buy}=setup(kr);assert.equal((await buy('KR',want)).fits,true,`a Korean buy of ${want}`);
    const t=setup(kr);await assert.rejects(t.buy('KR',want+1),/INSUFFICIENT_CAPACITY/);
    const u=setup(kr);assert.equal((await u.buy('US',Math.floor(want/RHO))).fits,true,'a U.S. buy within it');const v=setup(kr);await assert.rejects(v.buy('US',Math.ceil(want/RHO)+1),/INSUFFICIENT_CAPACITY/);}
  // Before item A the same held reading was refused as stale.
  const old=setup(evening());await assert.rejects(old.buy('KR',1000),/FUNDING_BALANCE_STALE/);
});

test('a figure missing or not a number, or the earlier reading of another account: refused as before, never the un-netted figure',async()=>{
  const raw=overnightRaw();delete raw.bfdy_buy_amt;assert.equal(SC.holdCash({raw,held:evening()}),null,'a CORE field missing');
  assert.equal(SC.holdCash({raw:{...overnightRaw(),dnca_tot_amt:'5000000'},held:evening()}),null,'not a number');
  assert.equal(SC.holdCash({raw:overnightRaw(),held:{...evening(),settledCash:NaN,cash:NaN}}),null,'the earlier figure not a number');
  const other=SC.fundingReading({snapshot:{...evening(),accountKey:'other'},fresh:snap(overnightRaw(),NOW)});assert.equal(other.holdCash,undefined,'another account: not paired');
  // A reading flagged overnight with no smallest figure attached: the check refuses, and no room is given.
  const bare=snap(overnightRaw(),NOW);const {L,buy,us}=setup(bare);await assert.rejects(buy('KR',1000),/FUNDING_BALANCE_STALE/);
  assert.equal(L.capacityFrom({account:'acct',market:'US',kr:bare,us:us(),rate:RATE}),null);
  const noFee=overnightRaw();delete noFee.bfdy_tlex_amt;assert.equal(SC.holdCash({raw:noFee}).expected,3000000,'a missing fee field counts as 0');
});

test('provisional (after 3 hours, or with no earlier reading): the same smallest figure, so the un-netted deposit is never counted',async()=>{
  const prov={...snap(overnightRaw(),NOW),settlementProvisional:'held for 3 hours'};
  // With an earlier consistent reading of the account.
  let kr=SC.fundingReading({snapshot:prov,consistent:evening(2800000)});assert.equal(kr.holdCash.kCash,2800000);
  let t=setup(kr);await assert.rejects(t.buy('KR',2999700),/INSUFFICIENT_CAPACITY/,'fits the expected cash and the deposit, not the earlier reading');
  // With none: min(deposit, expected).
  kr=SC.fundingReading({snapshot:prov,consistent:null});assert.equal(kr.holdCash.kCash,2999700);t=setup(kr);await assert.rejects(t.buy('KR',3000000),/INSUFFICIENT_CAPACITY/,'fits the deposit (5,000,000), not the expected cash');
  t=setup(kr);assert.equal((await t.buy('KR',2999700)).fits,true);
  // Before item A a provisional reading counted the deposit: 5,000,000 would have been the room.
  assert.equal(Math.min(prov.cash,prov.settledCash),5000000);
});

test('the reviews\' U.S. room equals the check\'s and says its basis during the hold; outside it, unchanged and no basis',async()=>{
  const {LiveEngine}=require('../electron/live-engine.cjs');const kr=SC.fundingReading({snapshot:evening(2500000),fresh:snap(overnightRaw(),NOW)});const {L,us}=setup(kr);
  const e=new LiveEngine(new DatabaseSync(':memory:'),{request:async()=>({})},()=>({status:'connected',snapshot:{accountKey:'acct:US',environment:'live',cash:0,holdings:[]}}),{market:'US'});
  e.funding=L;e.krReading=()=>kr;const w=e.wonRule(us()).wonRule;
  assert.equal(w.roomUSD,Math.floor(L.capacityFrom({account:'acct',market:'US',kr,us:us(),rate:RATE})*100)/100);assert.equal(w.roomUSD,Math.floor(2500000/RHO*100)/100);assert.equal(w.cashBasis,SC.HOLD_BASIS);
  e.krReading=()=>evening(2500000);const plain=e.wonRule(us()).wonRule;assert.equal('cashBasis' in plain,false);assert.equal(plain.roomUSD,w.roomUSD,'the same figure here, from the reading in use');
  // The Korean context's buying power while the hold applies (live.fundingHold, as main wires it).
  const k=new LiveEngine(new DatabaseSync(':memory:'),{request:async()=>({})},()=>({status:'connected',snapshot:{accountKey:'acct',environment:'live',cash:0,holdings:[]}}));
  const main=require('node:fs').readFileSync(require('node:path').join(__dirname,'../electron/main.cjs'),'utf8');
  assert.ok(main.includes("live.fundingHold=()=>{const r=krFunding();if(!r)return null;const c=require('./funding-ledger.cjs').FundingLedger.krCash(r);return c.basis?{fundingCashKRW:Number.isFinite(c.kCash)?Math.floor(c.kCash):null,cashBasis:c.basis}:null;};"));
  assert.ok(require('node:fs').readFileSync(require('node:path').join(__dirname,'../electron/live-engine.cjs'),'utf8').includes("...(this.market==='KR'&&this.fundingHold?"));assert.ok(k);
});

test('everything else in the check still applies in the hold: commitments, the rate\'s freshness, the hold-back for losing shorts',async()=>{
  const kr=SC.fundingReading({snapshot:evening(4000000),fresh:snap(overnightRaw(),NOW)});
  let t=setup(kr);t.L.track({id:'K0',accountKey:'acct',market:'KR',symbol:'990081',side:'Buy',quantity:1,filled:0,limitPrice:1000000,status:'Accepted'});
  await assert.rejects(t.buy('KR',2999700-999999),/INSUFFICIENT_CAPACITY/,'an open Korean buy is still committed');
  t=setup(kr);t.s.fxAt=NOW-5*60000;await assert.rejects(t.buy('US',100),/FX_STALE/);
  const short=SC.fundingReading({snapshot:evening(4000000),fresh:{...snap(overnightRaw(),NOW),shorts:[{symbol:'990082',quantity:1,proceeds:null}]}});t=setup(short);
  await assert.rejects(t.buy('KR',1000),/SHORT_SHORTFALL_UNKNOWN/,'the losing-shorts rule still runs on the reading');
});

test('the smallest figure at zero or below: no buy admitted, the room 0, nothing throws but the refusal',async()=>{
  const kr=SC.fundingReading({snapshot:evening(-50000),fresh:snap(overnightRaw(),NOW)});assert.ok(kr.holdCash.kCash<=0);
  const {L,buy,us}=setup(kr);await assert.rejects(buy('KR',1),/INSUFFICIENT_CAPACITY/);await assert.rejects(buy('US',1),/INSUFFICIENT_CAPACITY/);
  assert.equal(L.capacityFrom({account:'acct',market:'US',kr,us:us(),rate:RATE}),0);
});

test('main wires the funding check, its other-market reading and the reviews\' room to the same reading',()=>{
  const main=require('node:fs').readFileSync(require('node:path').join(__dirname,'../electron/main.cjs'),'utf8');
  assert.ok(main.includes("const krFunding=()=>require('./settlement-check.cjs').fundingReading({snapshot:kisState.snapshot??null,fresh:kisState.heldReading??null,consistent:balanceHold?.consistent??null});"));
  assert.ok(main.includes('usLive.krReading=()=>krFunding();'));
  // Cash reading retry (2026-12-22): the check's own Korean read marks a skipped refresh; the other-market read waits its turn
  // (funding-read.cjs), both from krFunding.
  assert.ok(main.includes("fresh:async market=>{if(market==='KR'){const skipped=kisService.isBusy||kisBusy;await refreshKisBalance();const r=krFunding();"));assert.ok(main.includes("balance:async market=>{if(market==='KR')return fundingKrRead();"));
  assert.ok(main.includes("fundingKrRead=require('./funding-read.cjs').fundingRead({service:kisService,reading:()=>kisState.snapshot?krFunding():null,"));
});

test('a Korean buy placed through the engine in the overnight state: its own prepared reading gets the smallest figure (krHold): admitted within it, refused above it',async()=>{
  const {LiveEngine}=require('../electron/live-engine.cjs');
  const run=async(qty,{withHold=true}={})=>{const db=new DatabaseSync(':memory:');const posts=[];const t0=Date.now();
    // The fresh KIS reading as prepare-order returns it: overnight, no holdCash attached; deposit 5,000,000, expected 2,999,700.
    const fresh=()=>({...snap(overnightRaw(),Date.now()),environment:'mock',reportedTotal:5000000,holdings:[]});const consistent={...evening(2800000),environment:'mock',timestamp:new Date(t0-3600000).toISOString()};
    const broker={request:async(op)=>{if(op==='prepare-order')return {ticket:'t',balance:fresh()};if(op==='place-order'){posts.push(1);return {brokerOrderId:String(posts.length)};}if(op==='orders')return {orders:[]};throw new Error('unexpected '+op);}};
    const us=()=>({accountKey:'acct:US',environment:'mock',cash:0,timestamp:new Date().toISOString(),fx:{usdKRW:RATE,timestamp:Date.now()},unsettled:{buyKRW:0}});
    const L=new FundingLedger(db,{fresh:async m=>m==='KR'?fresh():us(),fx:()=>({usdKRW:RATE,timestamp:Date.now()}),...(withHold?{krHold:b=>SC.holdCash({raw:b.raw,held:consistent,account:b.accountKey})}:{})});L.init();
    const kr=new LiveEngine(db,broker,()=>({status:'connected',snapshot:fresh()}));kr.costs={get:()=>({krCommissionPct:0,krSellTaxPct:0}),context:()=>null};kr.funding=L;
    kr.configure({symbols:[],lossLimit:{mode:'off',value:0}},'ENABLE MOCK');const o=kr.propose({symbol:'990083',side:'Buy',quantity:qty,limitPrice:1000});
    try{return (await kr.submit(o.id,'PLACE MOCK ORDER')).status;}catch(e){return e.message;}};
  // The smallest figure is the earlier reading's 2,800,000: 2,800 shares at 1,000 fit, 2,801 do not.
  assert.equal(await run(2800),'Accepted');assert.equal(await run(2801),'INSUFFICIENT_CAPACITY');
  // Without the hook the overnight reading is refused, never counted at its deposit.
  assert.equal(await run(10,{withHold:false}),'FUNDING_BALANCE_STALE');
});

test('main attaches the smallest figure to a Korean reading that reaches the check on its own (krHold), and the U.S. buying power reads the same Korean cash',()=>{
  const main=require('node:fs').readFileSync(require('node:path').join(__dirname,'../electron/main.cjs'),'utf8');
  assert.ok(main.includes("krHold:b=>{const c=balanceHold?.consistent;return require('./settlement-check.cjs').holdCash({raw:b.raw,held:c&&c.accountKey===b.accountKey&&!c.settlementCheck?.overnight?c:null,account:b.accountKey});}"));
  assert.ok(main.includes("krwCash:(()=>{const r=krFunding();if(!r)return null;const k=require('./funding-ledger.cjs').FundingLedger.krCash(r).kCash;return Number.isFinite(k)?k:null;})(),"));
});
