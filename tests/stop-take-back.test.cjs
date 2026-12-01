// Item 9 (the user, 2026-12-01: "The app cancels its own waiting sale and sends the stop at once."; the planner's rulings):
// a hit cash stop takes back, from sales the app's agents made, just the shares it needs; proposals first, then sales at
// KIS from the highest price; nothing is sent for a sale's shares before KIS's cancel shows in the order's record; never
// your own orders, another stop's, an extended-session or unclear one; only when the stop's own send is allowed; once per
// firing; a cancel in flight is followed from the records, also after a restart. Made-up stock 990001; no network.
const test=require('node:test'),assert=require('node:assert/strict');const {DatabaseSync}=require('node:sqlite');

// st.held: shares held; the app's balance shows them all orderable (KIS's count includes the app's own open sales here,
// and the app subtracts them itself). cancel: 'ok' (KIS takes the cancel; confirmed by st.confirm), 'refuse', 'unclear'.
function rig({held=3,cancel='ok',several=true,history=[],sendError=null,day=null,db=new DatabaseSync(':memory:'),store=new Map()}={}){const {Automation}=require('../electron/automation.cjs');const {PaperEngine}=require('../electron/paper-engine.cjs');
  const events=[],alerts=[],proposed=[],cancels=[];const st={held,price:1000,cancel,sendError};
  const live={market:'KR',enabled:true,autoEnabled:true,severalOpen:several,history:()=>history,...(day?{day:()=>day}:{}),identity:()=>'acct',getState:()=>({loss:null}),orders:()=>[...store.values()],
    context:async()=>({environment:'kis',market:'KR',currency:'KRW',equity:1e7,cash:5e6,positions:{'990001':{quantity:st.held}},universe:[{symbol:'990001',price:st.price}],quotes:[{symbol:'990001',price:st.price,stale:false}],orders:[],risk:{baseline:1e7,lossLimit:{mode:'off',value:0}},marketSession:{open:true,status:'open'}}),
    propose:c=>{const o={id:'P'+(store.size+1),status:'Ready',expiresAt:Date.now()+600000,...c};store.set(o.id,o);proposed.push(c.quantity);return o;},
    annotate:(id,p)=>{if(store.has(id))store.set(id,{...store.get(id),...p});},
    autoSubmit:async id=>{if(st.sendError){const e=new Error(st.sendError);e.code=st.sendError;throw e;}const o={...store.get(id),status:'Accepted',brokerOrderId:'K'+id};store.set(id,o);return o;},
    revise:async(id,{cancel:c})=>{cancels.push(id);const o=store.get(id);if(st.cancel==='refuse')throw new Error('BROKER_REJECTED');if(st.cancel==='unclear'){store.set(id,{...o,status:'Cancellation uncertain'});throw new Error('ORDER_UNCERTAIN');}store.set(id,{...o,cancelRequestedAt:Date.now()});return {};}};
  Object.defineProperty(live,'riskBalance',{get:()=>({holdings:[{symbol:'990001',quantity:st.held,creditKind:'cash'}]})});
  const a=new Automation(db,new PaperEngine(db,[{symbol:'990001',name:'F',price:1000}],()=>[]),{request:async()=>({})},(id,kind,title,body)=>events.push({title,body}));
  a.live=live;a.configure({scope:'kis',autoSubmit:true,conditionalOrders:true,conditionalAutoSubmit:true});a.notify=(id,text)=>alerts.push(text);
  a.marketQuotes=()=>[{symbol:'990001',price:st.price,timestamp:Date.now()}];a.placementPrice=async()=>({price:st.price});a.emergencyState=()=>({active:false});
  const arm=(quantity=3,purpose='stop_loss')=>a.desk.setOrder(a.watchScope(),{action:'add',symbol:'990001',side:'Sell',quantity,limitPrice:null,conditions:[{expr:'price("990001")',op:'<=',value:2000}],combine:'all',purpose,expiresInHours:1,reason:'fixture'},{config:a.config,universe:['990001'],quotes:a.marketQuotes()}).id;
  const row=id=>a.desk.rows('conditional_orders',a.watchScope()).find(x=>x.id===id);
  const tick=async id=>{a.desk.update(row(id),{nextCheckAt:0});a.conditionalMonitoringActive=()=>true;a.lastDeskCheck=0;a.firing=false;a.tick();for(let i=0;i<500&&(i<5||a.firing);i++)await new Promise(r=>setImmediate(r));return row(id);};
  // An app order of 990001 (a sale), made by `madeBy` (review, conditional, ticket or none).
  const sale=(id,quantity,extra={})=>{store.set(id,{id,symbol:'990001',side:'Sell',quantity,filled:0,limitPrice:1100,status:'Accepted',brokerOrderId:'B'+id,madeBy:'review',...extra});return id;};
  const confirm=(id,extra={})=>store.set(id,{...store.get(id),status:'Canceled',...extra});
  return {a,db,st,store,events,alerts,proposed,cancels,arm,row,tick,sale,confirm};}
const lines=r=>r.events.filter(e=>e.title==='Stop takes back a sale').map(e=>e.body);

test('a review\'s proposal is withdrawn and the stop sells in the same pass; the outcome names it',async()=>{
  const r=rig();r.sale('R1',3,{status:'Ready',expiresAt:Date.now()+600000,brokerOrderId:null});const id=r.arm();
  const o=await r.tick(id);assert.equal(o.status,'submitted');assert.deepEqual(r.proposed,[3]);assert.deepEqual(r.cancels,[],'nothing at KIS to cancel');
  assert.equal(r.store.get('R1').reason,'TAKEN_BY_STOP');assert.ok(r.store.get('R1').expiresAt<=Date.now(),'can no longer be approved');
  assert.match(lines(r)[0],/withdrew the app's proposal R1 \(Sell 3\) to sell at once; the stop takes 3 of its 3 shares\./);
  assert.match(o.outcome,/It took back the app's proposal R1 \(3 of its 3 shares\)\./);
});

test('a review\'s sale at KIS: cancelled; nothing is sent until the record shows the cancel; then the stop sells, once; a fill during the cancel leaves fewer',async()=>{
  const r=rig();r.sale('R1',3);const id=r.arm();
  const w=await r.tick(id);assert.equal(w.status,'armed');assert.equal(w.waiting,"waiting for the cancel of the app's sale (BR1)");assert.deepEqual(r.cancels,['R1']);assert.deepEqual(r.proposed,[]);
  assert.match(lines(r)[0],/asked KIS to cancel the app's sale BR1 \(Sell 3 at 1100\); the stop takes 3 of its 3 shares\. Nothing is sent for them until KIS confirms the cancel\./);
  await r.tick(id);assert.deepEqual(r.cancels,['R1'],'not cancelled twice');assert.deepEqual(r.proposed,[],'nothing sent while unconfirmed');
  r.confirm('R1');const done=await r.tick(id);assert.equal(done.status,'submitted');assert.deepEqual(r.proposed,[3]);assert.equal(r.store.get('R1').takenByStop.stopId,id,'the cancelled order records why');
  // 1 of the 3 filled before the cancel: 2 held; the stop sells the 2.
  const f=rig();f.sale('R1',3);const fid=f.arm();await f.tick(fid);f.confirm('R1',{filled:1});f.st.held=2;const fd=await f.tick(fid);assert.equal(fd.status,'submitted');assert.deepEqual(f.proposed,[2]);
});

test('a refused cancel: tried once more after 60 seconds only while still open; an order that filled ends it; an unclear one is never retried',async()=>{
  const r=rig({cancel:'refuse'});r.sale('R1',3);const id=r.arm();const w=await r.tick(id);assert.equal(w.status,'armed');assert.match(lines(r)[1]??lines(r)[0],/KIS did not cancel the app's sale BR1 \(BROKER_REJECTED\); the stop waits behind it\./);
  await r.tick(id);assert.deepEqual(r.cancels,['R1'],'not before 60 seconds');r.a.desk.update(r.row(id),{takeBack:{...r.row(id).takeBack,retryAt:0}});
  await r.tick(id);await r.tick(id);assert.deepEqual(r.cancels,['R1','R1'],'once more, then not again');
  // It had filled: the record shows it; the stop finds nothing held and is closed as not needed.
  r.store.set('R1',{...r.store.get('R1'),status:'Filled',filled:3});r.st.held=0;const gone=await r.tick(id);assert.equal(gone.status,'cancelled');
  const u=rig({cancel:'unclear'});u.sale('R1',3);const uid=u.arm();await u.tick(uid);u.a.desk.update(u.row(uid),{takeBack:{...u.row(uid).takeBack,retryAt:0}});
  await u.tick(uid);await u.tick(uid);assert.deepEqual(u.cancels,['R1'],'an unclear cancel is never retried');assert.equal(u.row(uid).status,'armed');
});

test('only what the stop needs: of two app proposals the highest-priced one that covers it; every app sale at KIS that would hold the stop is taken; the extra shares stay held',async()=>{
  const p=rig({held:4});p.sale('R1',2,{limitPrice:1050,status:'Ready',expiresAt:Date.now()+600000,brokerOrderId:null});p.sale('R2',2,{limitPrice:1100,status:'Ready',expiresAt:Date.now()+600000,brokerOrderId:null});
  const pid=p.arm(2);const sold=await p.tick(pid);assert.equal(sold.status,'submitted');assert.equal(p.store.get('R2').reason,'TAKEN_BY_STOP');assert.equal(p.store.get('R1').reason,undefined,'the other proposal stays');
  // Two app sales of the stock at KIS: either would hold the stop at KIS's guard, so both are taken in one decision (F1).
  const r=rig({held:4});r.sale('R1',2,{limitPrice:1050});r.sale('R2',2,{limitPrice:1100});const id=r.arm(2);await r.tick(id);assert.deepEqual(r.cancels.sort(),['R1','R2']);
  assert.ok(lines(r).some(l=>/it would hold the stop at KIS; the stop takes none of its 2 shares/.test(l)),'the one not needed for shares says why it is taken');
  const big=rig({held:5});big.sale('R1',5);const bid=big.arm(2);await big.tick(bid);assert.match(lines(big)[0],/the stop takes 2 of its 5 shares/);big.confirm('R1');const done=await big.tick(bid);
  assert.deepEqual(big.proposed,[2],'the stop sells its 2; the other 3 stay held, the cancelled sale not placed again');assert.equal(done.status,'submitted');
});

test('by who made the order: a review\'s sale and a take-profit\'s are taken back; your ticket, another stop\'s, an older unmarked one, one you took over and an extended-session one are not',async()=>{
  const takes=async(extra,setup=()=>{})=>{const r=rig();r.sale('X1',3,extra);setup(r);const id=r.arm();await r.tick(id);return r.cancels.length>0;};
  assert.equal(await takes({madeBy:'review'}),true,'review');
  assert.equal(await takes({madeBy:'conditional',conditionalId:'TP1'},r=>r.a.desk.write('conditional_orders',{id:'TP1',scope:r.a.watchScope(),status:'submitted',symbol:'990001',side:'Sell',purpose:'take_profit',quantity:3})),true,'a take-profit');
  assert.equal(await takes({madeBy:'conditional',conditionalId:'SL1'},r=>r.a.desk.write('conditional_orders',{id:'SL1',scope:r.a.watchScope(),status:'submitted',symbol:'990001',side:'Sell',purpose:'stop_loss',quantity:3})),false,'another stop\'s');
  assert.equal(await takes({madeBy:'ticket'}),false,'your ticket');assert.equal(await takes({madeBy:undefined}),false,'an older order with no maker');
  assert.equal(await takes({handsOff:{at:1}}),false,'taken over in KIS');assert.equal(await takes({session:'nxt-after'}),false,'an extended session');
  assert.equal(await takes({status:'Cancellation uncertain'}),false,'an unclear state');
});

test('nothing is taken back when the stop\'s own send is not allowed now',async()=>{
  const off=rig();off.a.configure({conditionalAutoSubmit:false});off.sale('R1',3);const oid=off.arm();await off.tick(oid);assert.deepEqual(off.cancels,[],'it would only be proposed');
  const lim=rig();lim.a.armedPause=()=>Date.now()+60000;lim.sale('R1',3);const lid=lim.arm();await lim.tick(lid);assert.deepEqual(lim.cancels,[],'KIS\'s request-limit wait');
  const stopped=rig();stopped.a.recordDecides=()=>true;stopped.a.autoWhileStopped=()=>false;stopped.sale('R1',3);const sid=stopped.arm();await stopped.tick(sid);assert.deepEqual(stopped.cancels,[],'auto trading stopped without the permit');
});

test('the condition no longer holds after the cancel: the stop stays armed and the sale stays cancelled, said; a new firing may take back again',async()=>{
  const r=rig();r.sale('R1',3);const id=r.arm();await r.tick(id);r.confirm('R1');r.st.price=3000;const up=await r.tick(id);
  assert.equal(up.status,'armed');assert.equal(up.takeBack,null);assert.match(lines(r).at(-1),/its condition no longer holds, so it stays armed; sale BR1 stays cancelled and is not placed again\./);assert.deepEqual(r.proposed,[]);
  r.sale('R2',3);r.st.price=1000;await r.tick(id);assert.deepEqual(r.cancels,['R1','R2'],'a new firing');
});

test('once per firing, and a cancel in flight is followed after a restart, never repeated',async()=>{
  const db=new DatabaseSync(':memory:'),store=new Map();const r=rig({db,store});r.sale('R1',3);const id=r.arm();await r.tick(id);assert.deepEqual(r.cancels,['R1']);
  const again=rig({db,store});await again.tick(id);assert.deepEqual(again.cancels,[],'after a restart: followed, not cancelled again');assert.equal(again.row(id).waiting,"waiting for the cancel of the app's sale (BR1)");
  again.confirm('R1');again.a.holdReason=()=>({why:'another order in Korea is open'});await again.tick(id);delete again.a.holdReason;
  again.sale('R3',3);await again.tick(id);assert.deepEqual(again.cancels,[],'the same firing: nothing more is taken back');
});

// The review of item 9 (F1 to F5).
test('F1: what would still hold the stop is decided first: a takeable blocker is taken too; one that cannot be taken means nothing is taken',async()=>{
  // One order at a time: a review proposal of 2 and a review order of 1 at KIS, stop for 2: both are taken, then it sells.
  const one=rig({several:false});one.sale('R1',2,{status:'Ready',expiresAt:Date.now()+600000,brokerOrderId:null});one.sale('R2',1);const oid=one.arm(2);
  const w=await one.tick(oid);assert.deepEqual(one.cancels,['R2']);assert.equal(one.store.get('R1').reason,'TAKEN_BY_STOP');assert.equal(w.waiting,"waiting for the cancel of the app's sale (BR2)");
  one.confirm('R2');const sold=await one.tick(oid);assert.equal(sold.status,'submitted');assert.deepEqual(one.proposed,[2]);
  // Your ticket order of 1 beside a review proposal of 2: the ticket would still hold the stop; nothing is taken.
  const t=rig({several:false});t.sale('R1',2,{status:'Ready',expiresAt:Date.now()+600000,brokerOrderId:null});t.sale('T1',1,{madeBy:'ticket'});const tid=t.arm(2);const tw=await t.tick(tid);
  assert.deepEqual(t.cancels,[]);assert.equal(t.store.get('R1').reason,undefined,'the proposal is not withdrawn');assert.equal(tw.status,'armed');assert.deepEqual(t.proposed,[]);
  // Several open orders allowed: your own sale of the stock in KIS's app (only in KIS's history) would hold it; nothing is taken.
  const k=rig({history:[{orderId:'90001',symbol:'990001',side:'Sell',quantity:1,remaining:1,status:'Pending'}]});k.sale('R1',2,{status:'Ready',expiresAt:Date.now()+600000,brokerOrderId:null});const kid=k.arm(2);
  await k.tick(kid);assert.equal(k.store.get('R1').reason,undefined,'not withdrawn for nothing');assert.deepEqual(k.cancels,[]);
  // Another stock's order at KIS under one order at a time: it cannot be taken; nothing is taken.
  const x=rig({several:false});x.sale('R1',2,{status:'Ready',expiresAt:Date.now()+600000,brokerOrderId:null});x.store.set('O9',{id:'O9',symbol:'990002',side:'Buy',quantity:1,filled:0,status:'Accepted',brokerOrderId:'B9',madeBy:'review'});
  const xid=x.arm(2);await x.tick(xid);assert.equal(x.store.get('R1').reason,undefined);
});

test('F5: a stop KIS\'s open-order guard refuses waits armed behind that order, said once; it is not closed',async()=>{
  const r=rig({sendError:'OPEN_BROKER_ORDERS'});const id=r.arm(2);const w=await r.tick(id);assert.equal(w.status,'armed');assert.equal(w.waiting,'another order for it is open at KIS');
  await r.tick(id);assert.equal(r.events.filter(e=>/another order for it is open at KIS; it stays armed/.test(e.body)).length,1,'said once');assert.deepEqual(r.alerts,[]);
  r.st.sendError=null;assert.equal((await r.tick(id)).status,'submitted','sent once that order is gone');
});

test('N3: a hit stop waiting 5 minutes on end is said once, with the reason of that moment (a cancel, a sale holding its shares, the guard); cleared when it sells or recovers; not for the market closed',async()=>{
  const back=(r,id)=>r.a.desk.update(r.row(id),{hitWaitSince:Date.now()-300001});
  // Waiting for a cancel (F2 as one case of it).
  const r=rig({cancel:'unclear'});r.sale('R1',3);const id=r.arm();await r.tick(id);assert.ok(r.row(id).hitWaitSince>0);back(r,id);
  const w=await r.tick(id);assert.equal(w.status,'armed');assert.deepEqual(r.alerts,["The stop for 990001 was hit and is waiting: waiting for the cancel of the app's sale (BR1)."]);
  assert.deepEqual(r.a.deskState().hitWaits,[{symbol:'990001',why:"waiting for the cancel of the app's sale (BR1)"}]);await r.tick(id);assert.equal(r.alerts.length,1,'said once');
  const {hitWaitsLine}=await import('../src/unwatched-orders.mjs');assert.equal(hitWaitsLine({desk:{hitWaits:[{symbol:'990001',why:'another order in Korea is open'}]}}),'The stop for 990001 was hit and is waiting: another order in Korea is open.');
  r.confirm('R1');const sold=await r.tick(id);assert.equal(sold.status,'submitted');assert.deepEqual(r.a.deskState().hitWaits,[],'sold: cleared');
  // Behind a sale that holds its shares (your ticket, not taken): said with that reason; the condition no longer holding clears it.
  const t=rig();t.sale('T1',3,{madeBy:'ticket'});const tid=t.arm();await t.tick(tid);back(t,tid);await t.tick(tid);assert.match(t.alerts[0],/was hit and is waiting: (a sale already waiting takes its shares|another order for it is open at KIS)\.$/);
  t.st.price=3000;const up=await t.tick(tid);assert.equal(up.hitWaitSince,null);assert.equal(up.hitWaitNoticeAt,null);
  // The market closed: waiting for the session, not a hit stop waiting.
  const c=rig();const cid=c.arm();c.a.live.context=async()=>({environment:'kis',market:'KR',currency:'KRW',equity:1e7,cash:5e6,positions:{'990001':{quantity:3}},universe:[],quotes:[{symbol:'990001',price:1000}],orders:[],marketSession:{open:false,status:'closed'}});
  await c.tick(cid);back(c,cid);await c.tick(cid);assert.deepEqual(c.alerts,[]);assert.equal(c.row(cid).hitWaitSince,null);
});

test('F3: a rest after a take-back starts clean; F4: cancelledFor only for a Canceled order; retire() expires a superseded proposal before now',async()=>{
  // 3 held: a review proposal of 1 (taken back) and your ticket proposal of 1 (not taken, not at KIS): the stop sells 2, a rest of 1.
  const r=rig();r.sale('R1',1,{status:'Ready',expiresAt:Date.now()+600000,brokerOrderId:null});r.sale('T1',1,{status:'Ready',expiresAt:Date.now()+600000,brokerOrderId:null,madeBy:'ticket'});const id=r.arm(3);
  const done=await r.tick(id);assert.equal(done.status,'submitted');assert.deepEqual(r.proposed,[2]);const [rest]=r.a.desk.orders(r.a.watchScope());
  assert.equal(rest.quantity,1);for(const k of ['takeBack','stopEpisodeTries','stopRetries','freeCap'])assert.equal(rest[k],undefined,k);
  const src=require('node:fs').readFileSync(require.resolve('../electron/automation.cjs'),'utf8');assert.match(src,/o\.takenByStop\?\.stopId&&o\.status==='Canceled'\?\{cancelledFor:/);
  assert.match(src,/engine\.annotate\?\.\(proposal\.id,\{expiresAt:Date\.now\(\)-1,reason:'SUPERSEDED'\}\)/);
});

test('P1: KIS numbers restart each day: only today\'s app records are matched; an earlier day\'s number never makes your order the app\'s',async()=>{
  // An app order of an earlier day had KIS number 0000000101; today your own sale in KIS's app has number 101.
  const r=rig({day:'2026-12-01',history:[{orderId:'101',symbol:'990001',side:'Sell',quantity:1,remaining:1,status:'Pending'}]});
  r.sale('Y1',1,{day:'2026-11-30',brokerOrderId:'0000000101',status:'Filled',filled:1});r.sale('R1',3,{day:'2026-12-01',status:'Ready',expiresAt:Date.now()+600000,brokerOrderId:null});
  const id=r.arm(3);await r.tick(id);assert.notEqual(r.store.get('R1').reason,'TAKEN_BY_STOP','yours holds the stop: nothing is taken');assert.deepEqual(r.cancels,[]);
  // The U.S. engine's day is New York's: orders placed before and after Korean midnight within one U.S. session are both the app's.
  const {localDate}=require('../electron/kis-overseas.cjs');const {seoulDate}=require('../electron/kis-activity.cjs');
  const t1=new Date('2026-12-01T14:50:00Z'),t2=new Date('2026-12-01T15:10:00Z');assert.notEqual(seoulDate(t1),seoulDate(t2),'either side of Korean midnight');assert.equal(localDate(t1),localDate(t2),'one New York day');
  const a=rig().a;const us={day:()=>localDate(t2),history:()=>[{orderId:'101',symbol:'NASD:FXTA',side:'Sell',quantity:1,remaining:1,status:'Pending'},{orderId:'102',symbol:'NASD:FXTA',side:'Sell',quantity:1,remaining:1,status:'Pending'}]};
  const rows=[{id:'U1',day:localDate(t1),brokerOrderId:'0000000101',symbol:'NASD:FXTA'},{id:'U2',day:localDate(t2),brokerOrderId:'0000000102',symbol:'NASD:FXTA'}];
  assert.deepEqual(a.outsideOpen(us,rows),[],'both the app\'s');
  assert.equal(a.outsideOpen({...us,day:()=>'2026-12-02'},rows).length,2,'a wrong day can only err to "not the app\'s" (holders: nothing taken)');
});
