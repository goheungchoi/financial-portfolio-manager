'use strict';
// B1 and B2 (artifacts/reviews/2026-12-14-value-step/design-b.md; found in live use): a Korean reading taken while KIS
// settles last night's trades, with no earlier reading to hold (a restart), is valued from KIS's own parts, marked; the
// daily-loss check waits: it claims no breach from it and takes no baseline. Invented figures throughout:
// deposit 5,000,000, a listed sale or purchase of 2,000,000 (fees 1,000), and stocks of 1,000,000 or 3,000,000.
const test=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs');const path=require('node:path');const {DatabaseSync}=require('node:sqlite');
const {LiveEngine}=require('../electron/live-engine.cjs');const SC=require('../electron/settlement-check.cjs');const {marketValue,value}=require('../electron/valuation.cjs');const {combinePortfolio}=require('../electron/portfolio-view.cjs');
const {BalanceHold,krCheck,expectedCash,BOUND_MS}=SC;
const FEE=1000,TRADE=2000000,TRUE={sale:7999000,buy:5999000,both:6999000};
const reading=(kind,{netted=false,price=1000,raw:over={},...extra}={})=>{const buy=kind==='buy'||kind==='both'?TRADE:0,sell=kind==='sale'||kind==='both'?TRADE:0,q=buy&&!sell?3000:buy?2000:1000,net=5000000-buy+sell-FEE;
  const set=netted?net:5000000,raw={dnca_tot_amt:5000000,nxdy_excc_amt:set,prvs_rcdl_excc_amt:set,bfdy_buy_amt:buy,thdt_buy_amt:0,bfdy_sll_amt:sell,thdt_sll_amt:0,bfdy_tlex_amt:FEE,thdt_tlex_amt:0,scts_evlu_amt:q*price,tot_evlu_amt:set+q*price,...over};const c=krCheck(raw);
  return {accountKey:'a',environment:'mock',source:'kis',timestamp:new Date().toISOString(),raw,cash:5000000,settledCash:set,reportedTotal:set+q*price,holdings:[{symbol:'000001',name:'X',quantity:q,price,cost:1000,marketValue:q*price}],...(c?{settlementCheck:c}:{}),...extra};};
const LIMITS={symbols:[],maxOrderKRW:null,maxDailyTurnoverKRW:null,maxCompanyPct:null,lossLimit:{mode:'percent',value:5}};
// The app's path: useKr (main.cjs) then observeBalance. start(): a restart on the same database (a new hold, no risk balance).
function app(){const db=new DatabaseSync(':memory:');const a={now:0};
  a.start=()=>{a.hold=new BalanceHold({clock:()=>a.now});a.state={status:'connected',snapshot:null};a.kis=null;
    a.e=new LiveEngine(db,{request:async()=>({balance:a.kis,quotes:[{symbol:'000001',price:1000,retrievedAt:Date.now()}],marketSession:{open:false,status:'closed'}})},()=>a.state);
    a.e.balanceHold=a.hold;a.e.netEquityOf=s=>marketValue('KR',{korea:s});return a;};
  a.read=r=>{a.kis=r;const x=a.hold.accept(r);a.state={status:'connected',snapshot:x.balance,...(x.held?{heldReading:r}:{})};a.e.observeBalance(a.state.heldReading??a.state.snapshot);return x;};
  a.on=()=>a.e.configure(LIMITS,'ENABLE MOCK');a.loss=()=>a.e.currentLoss();a.policy=()=>a.e.policy();
  a.yesterday=()=>a.e.writePolicy('a',{...a.policy(),day:'2020-01-02'});// the policy as a new day finds it
  return a.start();}
const buy={side:'Buy'};

test('B1: a sale listed: KIS\'s own parts, one figure; KIS\'s figures and the raw fields are kept; the reading is marked',()=>{
  const r=reading('sale'),x=new BalanceHold().accept(r),b=x.balance;assert.equal(x.provisional,true);
  assert.deepEqual([b.settledCash,b.reportedTotal,b.cash],[6999000,TRUE.sale,5000000]);assert.equal(b.settledCash,expectedCash(r.raw));
  assert.deepEqual(b.settlementEstimated,{low:6999000,high:6999000,reported:{settledCash:5000000,reportedTotal:6000000}});assert.equal(b.raw,r.raw);assert.ok(b.settlementProvisional);
  assert.equal(r.settledCash,5000000,'the reading itself is not changed');
  const after=reading('sale',{netted:true});assert.deepEqual([b.settledCash,b.reportedTotal],[after.settledCash,after.reportedTotal],'the figure KIS shows once it has netted it');
});
test('B1: a purchase listed: a range, as if KIS had not yet taken it from the deposit to as if it had; the low end everywhere a single figure is read',()=>{
  const b=new BalanceHold().accept(reading('buy')).balance;assert.deepEqual([b.settledCash,b.reportedTotal,b.settlementEstimated.low,b.settlementEstimated.high],[2999000,TRUE.buy,2999000,5000000]);
  const m=new BalanceHold().accept(reading('both')).balance;assert.deepEqual([m.settlementEstimated.low,m.settlementEstimated.high],[4999000,7000000],'a sale beside it is owed either way');
});
test('B1: no estimate: a figure missing or not a number, a margin loan, a short; the reading stays as KIS gave it, marked',()=>{
  const est=r=>SC.estimateKr(r),r=reading('sale');
  assert.equal(est({...r,raw:{...r.raw,bfdy_sll_amt:null}}),null);assert.equal(est({...r,raw:undefined}),null);
  for(const k of ['bfdy_buy_amt','thdt_buy_amt','bfdy_sll_amt','thdt_sll_amt','bfdy_tlex_amt','thdt_tlex_amt']){const {[k]:_,...raw}=r.raw;assert.equal(est({...r,raw}),null,k+' missing');assert.equal(est({...r,raw:{...r.raw,[k]:-1}}),null,k+' negative');}
  const tiny=est({...r,raw:{...r.raw,bfdy_buy_amt:.5}}).settlementEstimated;assert.ok(tiny.low<tiny.high,'a purchase under 1 won is still a range');
  assert.equal(est({...r,holdings:undefined}),null);assert.equal(est({...r,holdings:[{symbol:'000001',quantity:1}]}),null);
  assert.equal(est({...r,loanTotal:5}),null);assert.equal(est({...r,shortProceeds:5}),null);assert.equal(est({...r,shorts:[{symbol:'000001'}]}),null);assert.equal(est({...r,holdings:[{...r.holdings[0],loans:[{quantity:1}]}]}),null);assert.ok(est(r));
  assert.equal(est({...r,holdings:[{...r.holdings[0],marketValue:1500000}]}).reportedTotal,6999000+1500000,'KIS\'s own market value, not quantity x price');assert.equal(est({...r,holdings:[{...r.holdings[0],marketValue:undefined}]}).reportedTotal,TRUE.sale,'quantity x price without one');
  const b=new BalanceHold().accept({...r,loanTotal:5}).balance;assert.deepEqual([b.settledCash,b.reportedTotal,b.settlementEstimated],[5000000,6000000,undefined]);assert.ok(b.settlementProvisional);
});
test('B1: the valuation is never exact on a provisional reading and says why: one figure, a range, or as KIS gave it',()=>{
  const us={accountKey:'a:US',timestamp:new Date().toISOString(),cash:100,holdings:[],reportedTotal:100},v=r=>value({korea:new BalanceHold().accept(r).balance,us,fx:{usdKRW:1300}});
  const s=v(reading('sale'));assert.deepEqual([s.markets.KR.equity.low,s.markets.KR.equity.high,s.markets.KR.exact,s.combined.exact],[TRUE.sale,TRUE.sale,false,false]);assert.deepEqual(s.combined.reasons,['Korea: '+SC.ESTIMATE_REASON]);assert.equal(s.markets.KR.broker.reportedTotal,6000000,'KIS\'s own total');
  const b=v(reading('buy'));assert.deepEqual([b.markets.KR.equity.low,b.markets.KR.equity.high],[TRUE.buy,8000000]);assert.equal(b.combined.exact,false);
  const u=v(reading('sale',{loanTotal:0,raw:{bfdy_tlex_amt:FEE},shortProceeds:1}));assert.equal(u.markets.KR.exact,false);assert.ok(u.combined.reasons.includes('Korea: '+SC.UNESTIMATED_REASON));
  const ok=value({korea:reading('sale',{netted:true}),us,fx:{usdKRW:1300}});assert.equal(ok.combined.exact,true);assert.deepEqual(ok.combined.reasons,[]);
  const p=combinePortfolio(new BalanceHold().accept(reading('sale')).balance,null,null);assert.deepEqual([p.cash.KRW,p.totals.KRW],[6999000,TRUE.sale],'the screens read the same figure');
});
test('B1: the review and the scout read the corrected equity and cash, and a Korea-only review that it is an estimate; held: unchanged',async()=>{
  const a=app();for(const [kind,extra] of [['sale',{}],['buy',{understatedUpToKRW:2001000}]]){a.start();a.read(reading(kind));const c=await a.e.context();
    assert.deepEqual([c.equity,c.cash,c.depositCash],[TRUE[kind],TRUE[kind]-(kind==='buy'?3000000:1000000),5000000],kind);assert.deepEqual(c.equityUncertainty,{...extra,reasons:[SC.ESTIMATE_REASON]});}
  a.start();a.read(reading('sale',{loanTotal:1}));assert.deepEqual((await a.e.context()).equityUncertainty,{reasons:[SC.UNESTIMATED_REASON]});
  a.start();a.read(reading('sale',{netted:true}));a.read(reading('sale'));const h=await a.e.context();assert.equal(h.equity,TRUE.sale);assert.equal(h.equityUncertainty,undefined);
});
// The ruling after the first review: a worked-out figure rests on the deposit already holding every earlier settlement,
// which is not proven for trades on consecutive days, so no estimate decides the loss check or opens a day.
test('B2: a restart the same day: a provisional reading, one figure, a range or none, makes the check wait, whatever the loss on it; the day\'s baseline stays and the next consistent reading is measured from it',()=>{
  for(const [kind,extra] of [['sale',{}],['buy',{}],['sale',{loanTotal:1}],['sale',{price:400}]]){const a=app();a.read(reading(kind,{netted:true}));a.on();const base=a.policy();assert.equal(base.baseline,TRUE[kind]);
    a.start();a.read(reading(kind,extra));const l=a.loss();assert.deepEqual([l.waiting,l.breached,l.ambiguous,l.unavailable??false,l.loss,l.equity,l.baseline,l.limitKRW,l.unopened],[true,false,false,false,null,null,TRUE[kind],TRUE[kind]*.05,undefined]);
    assert.match(l.reasons.join(' '),/cannot be checked yet.*sales are sent as usual/);assert.deepEqual(a.e.getState().loss,l);assert.equal(a.e.lossRestriction(buy),'DAILY_LOSS_RESTRICTED');assert.equal(a.e.lossRestriction({side:'Sell'}),null);
    assert.equal(a.e.riskBalance??null,null,'never the risk balance');assert.deepEqual(a.policy(),base);
    a.read(reading(kind,{netted:true,price:400}));const n=a.loss();assert.deepEqual([n.breached,n.waiting],[true,undefined],'a real loss is a breach as soon as KIS has netted it');}
});
test('B2: a figure wrong by an earlier settlement the deposit does not hold yet opens no day: the case the estimate cannot see',()=>{
  // A purchase of 3,000,000 the day before is still to leave the deposit: the own parts say 7,999,000, KIS then 4,999,000.
  const a=app();const x=a.read(reading('sale'));assert.equal(x.balance.reportedTotal,TRUE.sale);a.on();assert.equal(a.policy().baseline,null);
  const r=reading('sale',{netted:true}),later={...r,settledCash:r.settledCash-3000000,reportedTotal:r.reportedTotal-3000000};delete later.settlementCheck;a.read(later);assert.deepEqual([a.policy().baseline,a.loss().breached,a.loss().loss],[TRUE.sale-3000000,false,0]);
});
test('B2: Start on a new day takes no baseline while KIS settles; the first consistent reading gives an ordinary one',()=>{
  for(const r of [reading('sale'),reading('buy'),reading('sale',{loanTotal:1})]){const b=app();b.read(r);b.on();
    let p=b.policy(),l=b.loss();assert.deepEqual([p.baseline,p.dayPeakEquity??null,p.baselinePending],[null,null,undefined]);assert.deepEqual([l.waiting,l.unavailable??false,l.breached,l.loss,l.unopened],[true,false,false,null,undefined]);assert.equal(b.e.lossRestriction(buy),'DAILY_LOSS_RESTRICTED');
    b.e.writePolicy('a',{...p,baselineWaiting:{since:123}});b.on();assert.equal(b.policy().baselineWaiting.since,123,'Start again: still waiting');b.start();b.read(r);assert.equal(b.loss().waiting,true,'and after a restart');
    b.read(reading('buy',{netted:true}));p=b.policy();l=b.loss();assert.equal(p.baseline,TRUE.buy);assert.deepEqual([p.baselineWaiting,p.baselineLate,p.baselinePending],[undefined,undefined,undefined]);assert.deepEqual([l.waiting??false,l.late??false,l.restrictedForDay??false],[false,false,false]);assert.equal(b.e.lossRestriction(buy),null,'no restriction for the rest of the day');}
  // A day already pending (its opening could not be read) stays pending through such a reading, and late after it.
  const c=app();c.e.netEquityOf=()=>{throw new Error('X');};c.read(reading('buy',{netted:true}));c.on();assert.ok(c.policy().baselinePending);c.start();c.read(reading('buy'));c.on();assert.ok(c.policy().baselinePending);assert.equal(c.policy().baselineWaiting,undefined);assert.equal(c.loss().unavailable,true);assert.equal(c.loss().waiting,undefined,'unavailable stays unavailable');
  c.read(reading('buy',{netted:true}));assert.ok(c.policy().baselineLate);assert.equal(c.loss().restrictedForDay,true);
});
test('B2: past midnight with the app running the check waits, held and after 3 hours; the day is not opened, so no order is sent, and it says so',()=>{
  for(const kind of ['sale','buy']){const a=app();a.read(reading(kind,{netted:true}));a.on();const held=a.e.riskBalance;a.yesterday();a.now=1000;
    assert.equal(a.read(reading(kind)).held,true);const waits=()=>{const l=a.loss();assert.deepEqual([l.waiting,l.unopened,l.baseline,l.breached],[true,true,null,false]);assert.match(l.reasons.join(' '),/no Korean order can be sent by the app, stops included/);assert.equal(a.policy().day,'2020-01-02');assert.equal(a.e.riskBalance,held);
      assert.equal(a.e.revisionStop({symbol:'000001',accountKey:'a',side:'Sell'},{price:1000,remaining:1,notional:1000}),'DAILY_SESSION_SETUP_REQUIRED');};waits();
    a.now+=BOUND_MS;assert.equal(a.read(reading(kind)).provisional,true);waits();
    a.read(reading(kind,{netted:true}));assert.equal(a.policy().baseline,TRUE[kind]);assert.equal(a.policy().baselineLate,undefined);assert.deepEqual([a.loss().loss,a.loss().waiting??false],[0,false]);}
  // Start in that state opens the day, without a baseline: orders can be sent again and the check still waits.
  const s=app();s.read(reading('sale',{netted:true}));s.on();s.yesterday();s.start();s.read(reading('sale'));assert.equal(s.loss().unopened,true);s.on();assert.deepEqual([s.loss().waiting,s.loss().unopened,s.policy().baseline],[true,undefined,null]);assert.equal(s.e.revisionStop({symbol:'000001',accountKey:'a',side:'Sell'},{price:1000,remaining:1,notional:1000}),'DAILY_LOSS_RESTRICTED','past the day check; a raise is a buy, which waits');
  // A new day with no such reading still has no result before its first reading, as before.
  const b=app();b.read(reading('sale',{netted:true}));b.on();b.yesterday();assert.equal(b.loss(),null);
});
test('B2: the U.S. engine is as it was: a provisional U.S. reading never waits, on the same day or a new one',()=>{
  const us=(over={})=>({accountKey:'a:US',environment:'mock',timestamp:new Date().toISOString(),cash:1000,reportedTotal:1000,holdings:[],...over});let shot=us();
  const e=new LiveEngine(new DatabaseSync(':memory:'),{},()=>({snapshot:shot}),{market:'US'});e.observeBalance(shot);e.configure(LIMITS,'ENABLE MOCK');shot=us({settlementProvisional:'x'});
  assert.equal(e.currentLoss().waiting,undefined);assert.equal(e.currentLoss().loss,0);e.writePolicy('a:US',{...e.policy(),day:'2020-01-02'});assert.equal(e.currentLoss(),null);assert.equal(e.getState().loss,null);e.observeBalance(shot);assert.equal(e.policy().day,'2020-01-02');
  e.riskBalance=null;e.configure(LIMITS,'ENABLE MOCK');assert.equal(e.policy().baseline,1000);assert.equal(e.policy().baselineWaiting,undefined);
});
test('B2: a settling reading that did not pass the hold (no mark on it) opens no day either',()=>{
  const shot=reading('sale'),e=new LiveEngine(new DatabaseSync(':memory:'),{},()=>({snapshot:shot}));assert.equal(shot.settlementProvisional,undefined);e.configure(LIMITS,'ENABLE MOCK');assert.equal(e.policy().baseline,null);assert.equal(e.currentLoss().waiting,true);
});
test('B2: with the loss limit off nothing waits',()=>{
  const a=app();a.read(reading('buy'));a.e.configure({...LIMITS,lossLimit:{mode:'off',value:0}},'ENABLE MOCK');const l=a.loss();assert.deepEqual([l.waiting,l.breached,l.loss],[false,false,null]);assert.equal(a.e.lossRestriction(buy),null);
});
test('the app wiring: the engine gets the reading the app uses, or the new one while another is held',()=>{
  const m=fs.readFileSync(path.join(__dirname,'..','electron','main.cjs'),'utf8');assert.ok(m.includes('return {snapshot:r.balance,...(r.held?{heldReading:snapshot}:{})};};'));assert.ok(m.includes('live?.observeBalance(kisState.heldReading??kisState.snapshot);'));
});
// The automation side: the engine's own loss result while KIS settles, and what a review's Buy and an armed Buy do.
const {MockKis}=require('./helpers/mock-kis.cjs');const {appHarness}=require('./helpers/app-harness.cjs');
const waitingLoss=()=>{const a=app();a.read(reading('buy'));a.on();return a.loss();};
test('B2: while waiting a review\'s Buy is not proposed, whatever the loss-limit response; a sale is; nothing is called a breach',async()=>{
  for(const lossAction of ['review','block-buys','stop'])for(const action of ['Buy','Sell']){const m=new MockKis({kr:{cash:10000000,holdings:[{symbol:'005930',quantity:10,price:70000}]},us:{cash:5000},prices:{'005930':70000}});const h=appHarness({mock:m}).enable(),a=h.automation({lossAction});
    const real=h.kr.getState.bind(h.kr),loss=waitingLoss();h.kr.getState=()=>({...real(),loss});const e=a.emergencyState();assert.deepEqual([e.active,e.waitingMarkets,e.unavailableMarkets,e.ambiguousMarkets,e.lateMarkets],[false,['KR'],[],[],[]]);
    h.decide({action,symbol:'005930',quantity:1,credit:'none',loanDate:'',...(action==='Buy'?{plan:{stopPrice:60000}}:{})});await a.review('User request').catch(()=>{});const r=JSON.parse(h.db.prepare('SELECT payload FROM reviews').get().payload);
    if(action==='Sell')assert.notEqual(r.proposalId,null,lossAction+': the sale is proposed');
    else{assert.equal(r.proposalId,null,lossAction);assert.match(r.executionNote,/^Guardrail: KIS has not finished settling last night's trades, so the daily loss cannot be checked yet\. New buys wait until it can\. No loss is claimed/);assert.ok(h.logs.some(x=>x[2]==='Guardrail · buys wait (KIS is settling)'));}}
});
test('B2: an armed Buy that triggers while waiting: rejected as today; with the switch it stays armed and is checked again in 5 minutes; a stop is sent either way',async()=>{
  const {Automation}=require('../electron/automation.cjs'),{PaperEngine}=require('../electron/paper-engine.cjs');
  for(const waits of [false,true]){const db=new DatabaseSync(':memory:'),logs=[];const a=new Automation(db,new PaperEngine(db,[{symbol:'005930',name:'X',price:1000}],()=>[]),{},(...x)=>logs.push(x));let proposed=0;
    assert.equal(a.armedBuyWaitsForKis,false,'the default is today\'s behaviour');a.armedBuyWaitsForKis=waits;
    a.configure({scope:'kis',autoSubmit:true,conditionalOrders:true,conditionalAutoSubmit:true,lossAction:'review'});a.marketQuotes=()=>[{symbol:'005930',price:1000,timestamp:Date.now()}];a.placementPrice=async()=>({price:1000});
    let loss=waitingLoss();a.live={market:'KR',identity:()=>'a',autoEnabled:true,enabled:true,getState:()=>({loss}),orders:()=>[],context:async()=>({marketSession:{open:true},quotes:a.marketQuotes(),positions:{'005930':{quantity:5}},equity:100000,cash:100000}),propose:()=>({id:'p'+(++proposed),status:'Ready'}),autoSubmit:async id=>({id,status:'Accepted'})};
    const row=id=>a.desk.rows('conditional_orders',a.watchScope()).find(o=>o.id===id);
    const arm=side=>{const r=a.desk.setOrder(a.watchScope(),{action:'add',symbol:'005930',side,quantity:1,limitPrice:null,conditions:[{expr:'price("005930")',op:'<=',value:2000}],combine:'all',purpose:side==='Buy'?'entry':'stop_loss',expiresInHours:1,reason:'test'},{config:a.config,universe:['005930'],quotes:a.marketQuotes()});return a.desk.orders(a.watchScope()).find(x=>x.id===r.id);};
    const o=arm('Buy'),t=Date.now();await a.fireConditional(o);assert.equal(proposed,0);const r=row(o.id);
    if(!waits){assert.equal(r.status,'rejected');assert.match(r.outcome,/KIS has not finished settling.*No loss is claimed/);}
    else{assert.equal(r.status,'armed');assert.equal(r.waiting,'KIS is still settling last night\'s trades');assert.ok(Math.abs(r.nextCheckAt-t-300000)<5000);const said=()=>logs.filter(x=>x[2]==='Conditional order · waiting').length;assert.equal(said(),1);await a.fireConditional(r);assert.equal(said(),1,'said once');
      loss=null;await a.fireConditional(row(o.id));assert.equal(proposed,1,'sent once KIS has finished');}
    const before=proposed;loss=waitingLoss();await a.fireConditional(arm('Sell'));assert.equal(proposed,before+1,'a protective sale is not held back');}
});
test('B2: outside the state nothing is added: no waitingMarkets in the review\'s emergency facts, and none for the U.S.',async()=>{
  const m=new MockKis({kr:{cash:10000000,holdings:[{symbol:'005930',quantity:10,price:70000}]},us:{cash:5000},prices:{'005930':70000}});const h=appHarness({mock:m}).enable(),a=h.automation({});
  assert.equal('waitingMarkets' in a.emergencyState(),false);const real=h.kr.getState.bind(h.kr);const {context,emergency}=await a.assembleReviewContext({watchScope:a.watchScope(),trigger:'User request',setStage(){}});assert.doesNotMatch(JSON.stringify([context,emergency]),/waitingMarkets|equityUncertainty|baselineWaiting|settlementEstimated/);
  h.kr.getState=()=>({...real(),loss:waitingLoss()});assert.deepEqual(a.emergencyState().waitingMarkets,['KR']);
});
test('B2: a long wait is named for Home: after 3 hours, or at once while the market is open; an ordinary night is not',()=>{
  const m=new MockKis({kr:{cash:10000000},us:{cash:5000},prices:{'005930':70000}});const h=appHarness({mock:m}).enable(),a=h.automation({});const real=h.kr.getState.bind(h.kr);let loss=waitingLoss(),policy={};h.kr.getState=()=>({...real(),policy,loss});
  const night=Date.parse('2026-11-05T00:10:00+09:00'),H=3600000;assert.deepEqual(a.lossWaits(night),[]);assert.deepEqual(a.lossWaits(night+3*H-1),[]);assert.deepEqual(a.lossWaits(night+3*H),[{market:'KR',since:night,unopened:false,open:false}]);
  loss=null;assert.deepEqual(a.lossWaits(night+4*H),[]);loss={...waitingLoss(),unopened:true};const open=Date.parse('2026-11-05T10:00:00+09:00');assert.deepEqual(a.lossWaits(open),[{market:'KR',since:open,unopened:true,open:true}],'timed afresh, and at once in the session');
  loss=null;a.lossWaits(open);loss=waitingLoss();policy={baselineWaiting:{since:night}};assert.equal(a.lossWaits(night+3*H)[0].since,night,'from the Start that found it');
  const auto=fs.readFileSync(path.join(__dirname,'..','electron','automation.cjs'),'utf8'),main=fs.readFileSync(path.join(__dirname,'..','electron','main.cjs'),'utf8');assert.ok(auto.includes('this.lossWaits(Date.now(),emergency);'),'timed by the app\'s own loop');assert.ok(main.includes("for(const w of automation.lossWaits())items.push({id:'loss-waiting-'+w.market"));
});
