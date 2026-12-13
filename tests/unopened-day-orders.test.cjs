'use strict';
// S1 (artifacts/reviews/2026-12-14-value-step/stop-day-guard.md): past midnight (or New York's day change) while KIS still
// settles, the engine's trading day is not opened and it refuses every send (DAILY_SESSION_SETUP_REQUIRED). An armed order
// that was hit then used to be closed as rejected for good; it now stays armed and is sent once the day is opened. The real
// engines on the mock broker; invented stocks, prices and amounts.
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');const {DatabaseSync}=require('node:sqlite');
const {MockKis}=require('./helpers/mock-kis.cjs'),{appHarness}=require('./helpers/app-harness.cjs'),SC=require('../electron/settlement-check.cjs');
const W='the trading day is not opened yet',KR='005930',US='NASD:ZZZZ',at={KR:70000,US:100};
function rig({market='KR',limit='off',db}={}){const sym=market==='US'?US:KR,m=new MockKis({kr:{cash:10000000,holdings:[{symbol:KR,quantity:10,price:at.KR}]},us:{cash:50000,holdings:[{symbol:US,quantity:10,price:at.US}]},prices:{[KR]:at.KR,[US]:at.US}});
  const st={settling:false},real=m.balance.bind(m);
  // Korea: KIS lists yesterday's sale and has not netted it. U.S.: a reading the U.S. hold marks (main.cjs useUs).
  m.balance=k=>{const b=real(k);if(!st.settling||k!==market&&!st.both)return b;if(k==='US')return {...b,settlementHeld:'KIS is moving a settlement'};const raw={dnca_tot_amt:b.cash,nxdy_excc_amt:b.cash,prvs_rcdl_excc_amt:b.cash,bfdy_buy_amt:0,thdt_buy_amt:0,bfdy_sll_amt:2000000,thdt_sll_amt:0,bfdy_tlex_amt:0,thdt_tlex_amt:0};return {...b,raw,settlementCheck:SC.krCheck(raw)};};
  const h=appHarness({mock:m,...(db?{db}:{})});const limits=limit==='on'?{lossLimit:{mode:'percent',value:5}}:{};if(!db)h.enable(limits);const a=h.automation({scope:'both',trailingStops:true,conditionalMaxOrderPct:50});a.sessionOpen=()=>true;
  a.marketQuotes=()=>Object.entries(m.prices).map(([symbol,price])=>({symbol,price,timestamp:Date.now(),retrievedAt:Date.now()}));a.placementPrice=async o=>({price:m.prices[o.symbol]});const alerts=[];a.notify=(id,text)=>alerts.push([id,text]);
  const e=h.engine(market),r={h,a,e,m,st,alerts,sym,market,limits,scope:a.watchScope()};
  r.night=()=>{h.refresh();e.observeBalance(h.state[market.toLowerCase()]);st.settling=true;h.refresh();e.writePolicy(e.identity(),{...e.policy(),day:'2020-01-02'});return r;};
  r.netted=()=>{st.settling=false;h.refresh();e.observeBalance(h.state[market.toLowerCase()]);return r;};
  r.row=id=>a.desk.rows('conditional_orders',r.scope).find(x=>x.id===id);r.fire=async id=>{await a.fireConditional(r.row(id));return r.row(id);};
  r.arm=(purpose,{side='Sell',quantity=1,...patch}={})=>{const set=a.desk.setOrder(r.scope,{action:'add',symbol:sym,side,quantity,limitPrice:null,conditions:[{expr:`price("${sym}")`,op:side==='Sell'?'<=':'>=',value:at[market]}],combine:'all',purpose,expiresInHours:2,reason:'fixture'},{config:a.config,universe:[sym],quotes:a.marketQuotes()});assert.equal(set.status,'armed',JSON.stringify(set));if(Object.keys(patch).length)a.desk.update(r.row(set.id),patch);return set.id;};
  r.sent=()=>e.orders().filter(o=>o.status!=='Ready');r.said=id=>h.logs.filter(l=>l[0]===id&&l[2].startsWith('Conditional order'));return r;}
const trail={kind:'pct',pct:5,floor:1,level:70000,high:73000,active:true,activateAt:null,highAt:1,untracked:[]};
const KINDS=[['stop_loss',{}],['take_profit',{}],['exit',{}],['stop_loss',{trail},'trailing'],['stop_loss',{linkedBuy:{id:'P-old',settled:true}},'linked'],['entry',{side:'Buy'}]];

test('every kind, both markets, loss limit on and off: refused by an unopened day it stays armed, and is sent once when the day opens',async()=>{
  for(const market of ['KR','US'])for(const limit of ['off','on'])for(const [purpose,patch,name=purpose] of KINDS){
    if(purpose==='entry'&&market==='KR'&&limit==='on')continue;// the loss-check wait (B2) rejects it first: below
    const r=rig({market,limit}).night(),what=`${market} ${limit} ${name}`,id=r.arm(purpose,patch),t=Date.now();
    let o=await r.fire(id);assert.deepEqual([o.status,o.waiting,o.outcome],['armed',W,undefined],what);const since=o.dayWait.since;await new Promise(x=>setTimeout(x,3));assert.ok(o.nextCheckAt-t>=30000&&o.nextCheckAt-t<32000,what);assert.equal(r.sent().length,0,what);
    const proposals=r.e.orders().length;assert.ok(r.e.orders().every(p=>p.status==='Ready'&&p.expiresAt<=Date.now()),what+': the refused proposal is retired');
    o=await r.fire(id);o=await r.fire(id);assert.equal(o.waiting,W);assert.equal(o.dayWait.since,since,what);assert.equal(r.e.orders().length,proposals,what+': no new proposal per check');
    assert.equal(r.said(id).length,1,what+': one line, not one per check');assert.equal(r.alerts.length,1,what+': one notice');assert.match(r.alerts[0][1],/cannot be sent.*It stays armed/);
    assert.equal(r.a.dayWaitOrders().length,1);
    r.netted();r.a.syncDayWaits();o=r.row(id);assert.deepEqual([o.waiting,o.dayWait,o.nextCheckAt],[null,null,0],what+': checked at once');assert.equal(r.a.dayWaitOrders().length,0);
    o=await r.fire(id);assert.equal(o.status,'submitted',what+': '+o.outcome);assert.equal(r.sent().length,1,what+': one order at the broker');assert.equal(r.said(id).length,2,what);assert.equal(r.alerts.length,1);}
});
test('a Korean entry buy with the loss limit on is still rejected by the loss-check wait (ARMED_BUY_WAITS_FOR_KIS stays off)',async()=>{
  const r=rig({limit:'on'}).night();const o=await r.fire(r.arm('entry',{side:'Buy'}));assert.equal(o.status,'rejected');assert.match(o.outcome,/KIS has not finished settling/);assert.equal(r.alerts.length,0);
});
test('a short\'s cover stop, refused the same way, stays armed',async()=>{
  const r=rig().night();r.a.creditLot=()=>({ok:true,available:5,reserved:0,account:'acct'});r.e.propose=()=>{r.e.save({id:'P',status:'Ready',accountKey:r.e.identity(),symbol:KR,side:'Buy',quantity:1,limitPrice:1,createdAt:Date.now(),expiresAt:Date.now()+60000});return {id:'P',status:'Ready'};};r.e.autoSubmit=async()=>{throw new Error('DAILY_SESSION_SETUP_REQUIRED');};
  const o=await r.fire(r.arm('stop_loss',{side:'Buy',credit:{kind:'cover',loanDate:'2026-11-20',source:'distribution'}}));assert.deepEqual([o.status,o.waiting],['armed',W]);
});
test('a Start opens the day too; the price having recovered by then, the order stays armed and unsent, as at any check',async()=>{
  const r=rig().night(),id=r.arm('stop_loss');await r.fire(id);r.h.enable(r.limits);r.a.syncDayWaits();r.m.prices[KR]=80000;r.h.refresh();let o=await r.fire(id);assert.deepEqual([o.status,o.waiting],['armed',null]);assert.equal(r.sent().length,0);
  r.m.prices[KR]=70000;o=await r.fire(id);assert.equal(o.status,'submitted');
});
test('the price recovering while the day is unopened: not counted, not said again when it is hit again the same day; through the app\'s own loop too',async()=>{
  const r=rig().night(),id=r.arm('stop_loss');await r.fire(id);r.m.prices[KR]=80000;let o=await r.fire(id);assert.deepEqual([o.waiting,o.dayWait.unmet],[null,true]);assert.equal(r.a.dayWaitOrders().length,0);
  r.m.prices[KR]=70000;o=await r.fire(id);assert.equal(o.waiting,W);assert.equal(r.a.dayWaitOrders().length,1);assert.equal(r.said(id).length,1);assert.equal(r.alerts.length,1);
  r.m.prices[KR]=80000;r.a.desk.update(r.row(id),{nextCheckAt:0});r.a.conditionalMonitoringActive=()=>true;r.a.watchData=()=>r.a.formulaData(r.a.marketQuotes());r.a.lastDeskCheck=0;r.a.firing=false;r.a.tick();o=r.row(id);assert.deepEqual([o.status,o.waiting,o.dayWait.unmet],['armed',null,true]);
  assert.match(fs.readFileSync(path.join(__dirname,'..','electron','automation.cjs'),'utf8'),/if\(deskDue&&this\.config\.scope!=='paper'\)try\{this\.syncDayWaits\(\);\}catch/);
});
test('one notice per market and day, however many orders wait, also after a restart; the orders stay armed and waiting through it',async()=>{
  const r=rig().night(),a=r.arm('stop_loss'),b=r.arm('take_profit');await r.fire(a);await r.fire(b);assert.deepEqual(r.alerts.map(x=>x[0]),[`day-unopened:KR:${r.e.day()}`]);assert.equal(r.a.dayWaitOrders().length,2);
  const n=rig({db:r.h.db});n.st.settling=true;n.h.refresh();n.e.enabled=n.e.autoEnabled=true;assert.deepEqual([n.row(a).status,n.row(a).waiting,n.a.dayWaitOrders().length],['armed',W,2]);n.a.syncDayWaits();assert.equal(n.row(a).waiting,W,'still unopened');
  assert.equal((await n.fire(a)).waiting,W);assert.deepEqual([n.alerts.length,n.said(a).length],[0,0]);n.netted();n.a.syncDayWaits();assert.equal((await n.fire(a)).status,'submitted');
});
test('expiry and cancel while waiting: the order ends, is said once, and is never sent',async()=>{
  const r=rig().night(),a=r.arm('stop_loss'),b=r.arm('take_profit');await r.fire(a);await r.fire(b);r.a.desk.update(r.row(a),{expiresAt:Date.now()-1});r.a.desk.cancelOrder(r.scope,b);assert.equal(r.a.dayWaitOrders().length,0);assert.deepEqual([r.row(a).status,r.row(b).status],['expired','cancelled']);
  r.a.desk.orders(r.scope);assert.equal(r.said(a).filter(l=>/expired/.test(l[2])).length,1);assert.deepEqual(r.alerts.map(x=>x[0].split(':')[0]),['day-unopened','day-wait-expired-'+a],'a stop: one notice that it expired');assert.match(r.alerts[1][1],/not protected until a new one is armed/);r.netted();r.a.syncDayWaits();assert.equal(r.sent().length,0);assert.deepEqual([r.row(a).status,r.row(b).status],['expired','cancelled']);
});
test('a stop does not take back the app\'s own sale while the day is unopened: it could not be sent in its place',async()=>{
  const r=rig();r.h.enable();r.h.refresh();const sale=await r.h.send('KR',KR,'Sell',10,70000);assert.equal(sale.status,'Accepted',JSON.stringify(sale));r.night();r.a.oneOpenWait=()=>null;r.a.holdReason=()=>null;let asked=0;r.a.stopTakeBack=async()=>{asked++;return null;};
  const id=r.arm('stop_loss',{quantity:10});let o=await r.fire(id);assert.equal(asked,0);assert.deepEqual([o.status,o.waiting],['armed',W]);assert.equal(r.h.order('KR',sale.id).status,'Accepted');
  r.netted();await r.fire(id);assert.equal(asked,1,'as before once the day is opened');
  // A cancel already sent to KIS for it is still followed.
  r.night();r.a.desk.update(r.row(id),{status:'armed',closedAt:null,takeBack:{pending:['S1'],taken:[]}});await r.fire(id);assert.equal(asked,2);
});
test('a hit stop\'s five-minute notice is not said on top of this one',async()=>{
  const r=rig().night(),id=r.arm('stop_loss');await r.fire(id);r.a.desk.update(r.row(id),{hitWaitSince:Date.now()-600000});const o=await r.fire(id);assert.equal(r.alerts.length,1);assert.equal(o.hitWaitSince??null,null);
});
test('the unopened day is shown with the loss limit off and in both markets; not on a new day before its first ordinary reading, nor when nothing may trade',async()=>{
  const L=await import('../src/unwatched-orders.mjs');
  for(const market of ['KR','US'])for(const limit of ['off','on']){const r=rig({market,limit});assert.equal('unopened' in r.e.getState(),false);assert.deepEqual(r.a.unopenedMarkets(),[]);assert.equal('unopenedMarkets' in r.a.getState(),false);
    r.night();assert.equal(r.e.getState().unopened,true);const s=r.a.getState();assert.deepEqual(s.unopenedMarkets,[market]);assert.deepEqual(s.unopenedNow,[market]);const line=L.dayUnopenedLine(s);assert.match(line,new RegExp(`can't send ${market==='US'?'U\\.S\\.':'Korean'} orders yet, stops included`));assert.equal(/last night/.test(line),market==='KR');assert.match(line,/may not be watched while it is stopped/);assert.equal(L.buysWaitForKis(s),false,'one line for the market, not two');
    // The market closed and nothing waiting: only the market's own panel says it; an armed order waiting brings Home's line back.
    r.a.sessionOpen=()=>false;const q=r.a.getState();assert.deepEqual([q.unopenedMarkets,q.unopenedNow],[[market],undefined]);assert.equal(L.dayUnopenedLine(q),null);assert.equal(r.e.getState().unopened,true);const id=r.arm('stop_loss');await r.fire(id);assert.deepEqual(r.a.getState().unopenedNow,[market]);r.a.sessionOpen=()=>true;
    r.e.enabled=false;assert.deepEqual(r.a.unopenedMarkets(),[]);r.e.enabled=true;r.a.config.scope=market==='US'?'kis':'us';assert.deepEqual(r.a.unopenedMarkets(),[],'not a market the app does not trade');r.a.config.scope='both';
    const day=r.e.policy();r.e.writePolicy(r.e.identity(),{...day,day:r.e.day()});assert.equal(r.e.dayUnopened(),false,'opened by a Start while KIS still settles');r.e.writePolicy(r.e.identity(),day);r.st.settling=false;r.h.refresh();assert.equal(r.e.dayUnopened(),false);assert.equal(r.e.dayNotSet(),true);}
  assert.equal(L.dayUnopenedLine({}),null);assert.equal(L.buysWaitForKis({emergency:{waitingMarkets:['KR']}}),true);assert.equal(L.buysWaitForKis({}),false);
  const main=fs.readFileSync(path.join(__dirname,'..','electron','main.cjs'),'utf8'),live=fs.readFileSync(path.join(__dirname,'..','src','LiveTrading.tsx'),'utf8'),dash=fs.readFileSync(path.join(__dirname,'..','src','Dashboard.tsx'),'utf8');
  assert.ok(main.includes("automation.dayWaitOrders();if(waiting.length)items.push({id:'day-unopened-orders'"));assert.ok(live.includes(`{state.unopened&&<p className="muted small-line" aria-label="Trading day not opened">{dayUnopenedText(us?'US':'KR')}</p>}`));assert.ok(dash.includes('dayUnopenedLine(state),'));
});
test('Korea and the U.S. each get their own notice; a closed market is not counted; the rest of a partly sent stop starts clean',async()=>{
  const r=rig();r.st.both=true;r.night();r.h.us.writePolicy(r.h.us.identity(),{...r.h.us.policy(),day:'2020-01-02'});r.h.us.day=()=>r.e.day();// the same date in both
  const set=r.a.desk.setOrder(r.scope,{action:'add',symbol:US,side:'Sell',quantity:2,limitPrice:null,conditions:[{expr:`price("${US}")`,op:'<=',value:100}],combine:'all',purpose:'stop_loss',expiresInHours:2,reason:'fixture'},{config:r.a.config,universe:[US],quotes:r.a.marketQuotes()});
  const id=r.arm('stop_loss');await r.fire(id);assert.equal((await r.fire(set.id)).waiting,W);assert.deepEqual(r.alerts.map(x=>x[0].split(':')[1]),['KR','US']);
  assert.equal(r.a.dayWaitOrders().length,2);r.m.sessionOpen.KR=false;assert.equal((await r.fire(id)).waiting,'market closed');assert.deepEqual(r.a.dayWaitOrders().map(o=>o.symbol),[US]);
  assert.equal(r.a.desk.armRest(r.row(set.id),1).dayWait,undefined);
});
test('expiry while waiting: a take-profit or an entry buy gets no notice, only its line',async()=>{
  for(const [purpose,patch] of [['take_profit',{}],['entry',{side:'Buy'}]]){const r=rig().night(),id=r.arm(purpose,patch);await r.fire(id);r.a.desk.update(r.row(id),{expiresAt:Date.now()-1});r.a.desk.orders(r.scope);assert.equal(r.alerts.length,1);assert.equal(r.said(id).filter(l=>/expired/.test(l[2])).length,1);}
});
test('only that refusal, with nothing at KIS, waits: an order the record says went out is never armed again, and any other refusal still closes it',async()=>{
  for(const at of ['Submitting','Uncertain','Accepted']){const r=rig().night(),id=r.arm('stop_loss');r.e.autoSubmit=async pid=>{const o=r.e.orders().find(x=>x.id===pid);r.e.save({...o,accountKey:r.e.identity(),status:at});throw new Error('DAILY_SESSION_SETUP_REQUIRED');};const o=await r.fire(id);assert.equal(o.status,'submitted',at);assert.equal(o.unconfirmed,true);assert.equal(o.dayWait,undefined);}
  for(const code of ['LIMIT_CHANGED','DAILY_LOSS_RESTRICTED','CONCENTRATION_LIMIT']){const r=rig().night(),id=r.arm('stop_loss');r.e.autoSubmit=async()=>{throw new Error(code);};const o=await r.fire(id);assert.equal(o.status,'rejected',code);assert.match(o.outcome,new RegExp(code));}
});
test('a later day still unopened is a new wait, with its own line and notice; a wait from an earlier day never counts or holds the order once the day is open',async()=>{
  const r=rig().night(),id=r.arm('stop_loss');await r.fire(id);const real=r.e.day;r.e.day=()=>'2099-01-02';assert.equal(r.a.dayWaitOrders().length,0,'the old day\'s wait');r.a.syncDayWaits();let o=r.row(id);assert.deepEqual([o.status,o.waiting,o.dayWait,o.nextCheckAt],['armed',null,null,0]);
  o=await r.fire(id);assert.equal(o.dayWait.day,'2099-01-02');assert.equal(r.said(id).length,2);assert.equal(r.alerts.length,2);assert.equal(r.a.dayWaitOrders().length,1);
  // A wait left from an earlier day (the app closed over midnight): the next try goes to the send itself, not back to waiting unseen.
  const q=rig().night(),b=q.arm('stop_loss');q.a.desk.update(q.row(b),{waiting:W,dayWait:{day:'2001-01-01',since:1}});const before=q.e.orders().length;await q.fire(b);assert.equal(q.e.orders().length,before+1);assert.equal(q.alerts.length,1);
  r.e.day=real;r.netted();o=await r.fire(id);assert.deepEqual([o.status,o.dayWait],['submitted',null],'sent by its own check before the loop cleared it: no mark left');
});
test('the first three hours of a Korean night: the earlier reading is shown and the new one held; the day is named unopened by that',()=>{
  const r=rig();r.h.refresh();r.e.observeBalance(r.h.state.kr);const shown=r.h.state.kr;r.e.writePolicy(r.e.identity(),{...r.e.policy(),day:'2020-01-02'});
  assert.equal(r.e.getState().unopened,undefined,'a new day before its first reading is not named');r.e.getConnection=()=>({status:'connected',snapshot:shown,heldReading:{...shown}});assert.equal(r.e.getState().unopened,true);assert.deepEqual(r.a.unopenedMarkets(),['KR']);
});
