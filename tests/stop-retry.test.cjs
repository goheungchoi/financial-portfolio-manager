// Item 3 (the user, 2026-12-01: "keep it armed and try again"): a fired stop whose step before the send failed for a
// passing reason, with nothing sent, stays armed and is tried again while its condition holds (10 s, 30 s, then every
// 60 s, at most 5 minutes of tries that follow one another); 3a: KIS's balance at the send showing fewer cash shares free
// than the app's own is tried again for those. Found in live use: a trailing stop's preparation failed once with an unknown
// KIS gateway code (REQUEST_FAILED), nothing was sent, and the stop was closed. With the review of item 3 (eight points).
// Made-up stock 990001; no network.
const test=require('node:test'),assert=require('node:assert/strict');const {DatabaseSync}=require('node:sqlite');
const CP=require('../electron/credit-paths.cjs');

// The engine's send fails or succeeds in the given order; a failure leaves the proposal Ready (as a failure in
// prepare-order does), unless the step says it got further (status). A step may also be a reply ({reply}) the engine
// records. st: the shares held and the price, changeable during a test.
function rig(steps,{held=10,balance=false}={}){const {Automation}=require('../electron/automation.cjs');const {PaperEngine}=require('../electron/paper-engine.cjs');
  const db=new DatabaseSync(':memory:');const store=new Map();const events=[],alerts=[],proposed=[];const st={held,price:1000};
  // balance: the engine's own balance (riskBalance), so an open app sale counts against the shares free, with several
  // orders open at once allowed (the second rerun's A and C).
  // st.orderable: what KIS's balance says can be ordered (it leaves out a sale KIS has taken, and your own sale in KIS's
  // app); st.loans: margin-loan lots; st.readAt: when the balance was read (the app's poll). Unset: as before.
  const live={market:'KR',enabled:true,autoEnabled:true,identity:()=>'acct',getState:()=>({loss:null}),orders:()=>[...store.values()],
    context:async()=>({environment:'kis',market:'KR',currency:'KRW',equity:1e7,cash:5e6,positions:{'990001':{quantity:st.held}},universe:[{symbol:'990001',price:st.price}],quotes:[{symbol:'990001',price:st.price,stale:false}],orders:[],risk:{baseline:1e7,lossLimit:{mode:'off',value:0}},marketSession:{open:true,status:'open'}}),
    propose:c=>{const o={id:'P'+(store.size+1),status:'Ready',...c};store.set(o.id,o);proposed.push(c.quantity);return o;},annotate:(id,p)=>{if(store.has(id))store.set(id,{...store.get(id),...p});},
    autoSubmit:async id=>{const step=steps.shift();if(step?.error){if(step.status)store.set(id,{...store.get(id),status:step.status});throw step.error;}const o={...store.get(id),status:'Accepted',...(step?.reply??{})};store.set(id,o);return o;}};
  // A getter defined on the engine itself (a spread would read it once): each read is the balance as it is now.
  if(balance){live.severalOpen=true;Object.defineProperty(live,'riskBalance',{get:()=>({...(st.readAt?{timestamp:new Date(st.readAt).toISOString()}:{}),holdings:[{symbol:'990001',quantity:st.held,...(st.orderable!=null?{availableQuantity:st.orderable}:{}),...(st.loans?{loans:st.loans}:{}),creditKind:'cash'}]})});}
  const a=new Automation(db,new PaperEngine(db,[{symbol:'990001',name:'F',price:1000}],()=>[]),{request:async()=>({})},(id,kind,title,body)=>events.push({title,body}));
  a.live=live;a.configure({scope:'kis',autoSubmit:true,conditionalOrders:true,conditionalAutoSubmit:true});a.notify=(id,text)=>alerts.push(text);
  a.marketQuotes=()=>[{symbol:'990001',price:st.price,timestamp:Date.now()}];a.placementPrice=async()=>({price:st.price});a.emergencyState=()=>({active:false});
  const arm=(purpose='stop_loss',quantity=10,side='Sell')=>a.desk.setOrder(a.watchScope(),{action:'add',symbol:'990001',side,quantity,limitPrice:null,conditions:[{expr:'price("990001")',op:side==='Sell'?'<=':'>=',value:side==='Sell'?2000:500}],combine:'all',purpose,expiresInHours:1,reason:'fixture'},{config:a.config,universe:['990001'],quotes:a.marketQuotes()}).id;
  const row=id=>a.desk.rows('conditional_orders',a.watchScope()).find(x=>x.id===id);
  const fire=async id=>{await a.fireConditional(row(id));return row(id);};
  // One pass of the tick's watch (deskDue), as every 5 seconds: the stop's next check is made due first.
  const tick=async id=>{a.desk.update(row(id),{nextCheckAt:0});a.conditionalMonitoringActive=()=>true;a.lastDeskCheck=0;a.firing=false;a.tick();for(let i=0;i<500&&(i<5||a.firing);i++)await new Promise(r=>setImmediate(r));return row(id);};
  return {a,db,st,store,events,alerts,proposed,arm,row,fire,tick,steps};}
const gateway=()=>Object.assign(new Error('REQUEST_FAILED'),{brokerCode:'EGW00215'});
const lot=(available,held)=>({error:Object.assign(new Error('EXCEEDS_LOT'),{available,held})});

test('a stop whose check before the send failed with an unknown KIS gateway code is tried again and sent; one line, no alert',async()=>{
  const r=rig([{error:gateway()},{}]);const id=r.arm();const t=Date.now();
  const first=await r.fire(id);assert.equal(first.status,'armed');assert.equal(first.waiting,'tried again shortly (REQUEST_FAILED)');assert.equal(first.stopRetries,1);
  assert.ok(first.nextCheckAt-t>=10000&&first.nextCheckAt-t<12000,'10 seconds');
  assert.match(r.events.find(e=>e.title==='Conditional order · waiting').body,/not sent: REQUEST_FAILED \(KIS EGW00215\) before the send; nothing reached the broker\. It stays armed and is tried again while its condition holds, up to 7 tries\./);
  const done=await r.fire(id);assert.equal(done.status,'submitted');assert.match(done.outcome,/^Submitted at 1000 for 10 shares\. It was tried 2 times\.$/);assert.deepEqual(r.alerts,[]);
});

test('the tries come 10 s, 30 s, then 60 s apart; the Activity line is said once; after 5 minutes it is closed with the alert',async()=>{
  const r=rig(Array.from({length:4},gateway).map(error=>({error})));const id=r.arm();const gaps=[];
  for(let i=0;i<4;i++){const t=Date.now();const o=await r.fire(id);gaps.push(Math.round((o.nextCheckAt-t)/1000));}
  assert.deepEqual(gaps,[10,30,60,60]);assert.equal(r.events.filter(e=>e.title==='Conditional order · waiting').length,1);assert.deepEqual(r.alerts,[]);
  // Five minutes from the first failure: the next try would fall past it, so it is closed as rejected, with the alert.
  r.a.desk.update(r.row(id),{stopRetrySince:Date.now()-250000});r.steps.push({error:gateway()});const end=await r.fire(id);
  assert.equal(end.status,'rejected');assert.match(end.outcome,/^Not sent: REQUEST_FAILED \(KIS EGW00215\) before the send on every try for 5 minutes \(temporary\)\. Nothing reached the broker\. It was tried 5 times\./);
  assert.equal(r.alerts.length,1);assert.match(r.alerts[0],/^Stop loss for 990001 was rejected/);
  assert.equal(r.a.desk.unprotected(r.a.watchScope(),{'990001':{quantity:10}})[0].temporary,true,'listed as unprotected, "for a passing reason"');
});

test('network, timeout, server, rate-limit and unreadable-reply failures are tried again; the app\'s own checks, lasting refusals and a refused sign-in are not',async()=>{
  for(const code of ['NETWORK_UNAVAILABLE','REQUEST_TIMEOUT','SERVER_ERROR','RATE_LIMITED','INVALID_RESPONSE']){const r=rig([{error:new Error(code)}]);const id=r.arm();assert.equal((await r.fire(id)).waiting,`tried again shortly (${code})`,code);}
  for(const code of ['INVALID_ORDER','PRICE_MOVED','DAILY_TURNOVER_LIMIT','BROKER_REJECTED','CREDIT_PATH_UNVERIFIED','AUTH_FAILED']){const r=rig([{error:new Error(code)}]);const id=r.arm();assert.equal((await r.fire(id)).status,'rejected',code);}
  // A take-profit keeps the earlier rule (closed on REQUEST_FAILED); only stops are tried again under item 3.
  const tp=rig([{error:gateway()}]);assert.equal((await tp.fire(tp.arm('take_profit'))).status,'rejected');
  // Review point 4: a cash Buy labelled stop_loss is not a stop for this rule.
  const buy=rig([{error:gateway()}]);assert.equal((await buy.fire(buy.arm('stop_loss',1,'Buy'))).status,'rejected','no other Buy');
});

test('not tried again when the order may be at KIS; a condition no longer met ends the tries',async()=>{
  const r=rig([{error:gateway(),status:'Submitting'}]);const id=r.arm();const o=await r.fire(id);
  assert.equal(o.status,'submitted');assert.equal(o.unconfirmed,true,'unclear: left to the order history, never resent');
  const c=rig([{error:gateway()}]);const cid=c.arm();await c.fire(cid);assert.equal(c.row(cid).stopRetries,1);
  c.st.price=3000;const back=await c.fire(cid);assert.equal(back.status,'armed');assert.equal(back.stopRetries,0);assert.equal(back.stopRetrySince,null);assert.equal(back.waiting,null);
});

test('review point 1, through the tick: a recovery ends the retries and drops a left-over cap; the next hit starts afresh',async()=>{
  const r=rig([{error:gateway()},{error:gateway()},{error:gateway()},{error:gateway()},{}]);const id=r.arm();
  for(let i=0;i<3;i++)await r.tick(id);assert.equal(r.row(id).stopRetries,3,'three failed tries through the tick');
  r.st.price=3000;const up=await r.tick(id);assert.equal(up.status,'armed');assert.equal(up.stopRetries,0,'the price back above the stop: cleared by the tick');assert.equal(up.stopRetrySince,null);
  r.st.price=1000;const again=await r.tick(id);assert.equal(again.status,'armed','a new hit with one passing failure is tried again, not closed');assert.equal(again.stopRetries,1);
  // A left-over freeCap: dropped on the recovery; the next hit sells every share free.
  const c=rig([lot(1,3),{}],{held:3});const cid=c.arm('stop_loss',3);await c.tick(cid);assert.equal(c.row(cid).freeCap,1);
  c.st.price=3000;assert.equal((await c.tick(cid)).freeCap,null);c.st.price=1000;const sold=await c.tick(cid);
  assert.equal(sold.status,'submitted');assert.deepEqual(c.proposed,[3,3],'3 of 3, not 1');
});

test('review point 2: the five minutes count only tries that follow one another (a restart, a Stop and Start, a wait behind another order)',async()=>{
  // An app restart, or Stop then Start: the last try was minutes ago; the next failure starts a fresh count and window.
  const r=rig([{error:gateway()}]);const id=r.arm();r.a.desk.update(r.row(id),{stopRetries:4,stopRetrySince:Date.now()-600000,stopRetryLastAt:Date.now()-400000});
  const o=await r.fire(id);assert.equal(o.status,'armed','not closed on its second try');assert.equal(o.stopRetries,1);assert.ok(Date.now()-o.stopRetrySince<5000);
  // A wait behind another open order (no try possible): the count starts again after it.
  const w=rig([{error:gateway()},{error:gateway()}]);const wid=w.arm();await w.fire(wid);assert.equal(w.row(wid).stopRetries,1);
  w.a.holdReason=()=>({why:'another order in Korea is open'});const held=await w.fire(wid);assert.equal(held.waiting,'another order in Korea is open');assert.equal(held.stopRetries,0,'the hold ends the run of tries');
  delete w.a.holdReason;w.a.desk.update(w.row(wid),{stopRetrySince:Date.now()-400000});const next=await w.fire(wid);assert.equal(next.status,'armed');assert.equal(next.stopRetries,1);
});

test('review point 3: the cap from KIS\'s balance is for the next try only; a stop sent for fewer shares leaves a stop for the rest',async()=>{
  // 3 held, 1 free at one try: the next sells 1 and a stop for the other 2 stays armed at the same level.
  const r=rig([lot(1,3),{}],{held:3});const id=r.arm('stop_loss',3);const first=await r.fire(id);assert.equal(first.freeCap,1);
  assert.match(r.events.find(e=>e.title==='Conditional order · waiting').body,/KIS's balance shows only 1 990001 shares free, fewer than the app's own balance/);
  const done=await r.fire(id);assert.equal(done.status,'submitted');assert.deepEqual(r.proposed,[3,1]);
  const rest=r.a.desk.orders(r.a.watchScope());assert.equal(rest.length,1);assert.deepEqual([rest[0].quantity,rest[0].restOf,rest[0].conditions[0].value,rest[0].purpose,rest[0].stopRetries,rest[0].freeCap],[2,id,2000,'stop_loss',undefined,undefined]);
  assert.match(done.outcome,new RegExp(`A stop for the other 2 shares stays armed \\(${rest[0].id}\\)\\.`));
  // 3 held, 1 sold at KIS, 2 left: the next try sells the 2; nothing more is armed.
  const s=rig([lot(2,2),{}],{held:3});const sid=s.arm('stop_loss',3);await s.fire(sid);s.st.held=2;const two=await s.fire(sid);
  assert.equal(two.status,'submitted');assert.deepEqual(s.proposed,[3,2]);assert.equal(s.a.desk.orders(s.a.watchScope()).length,0,'no rest: every share held is in the sale');
  // A failed try that is not about the balance drops the cap.
  const d=rig([lot(1,3),{error:gateway()}],{held:3});const did=d.arm('stop_loss',3);await d.fire(did);assert.equal((await d.fire(did)).freeCap,null);
  // The refusal carries the shares free and held on that balance.
  const bal={holdings:[{symbol:'990001',quantity:2,creditKind:'cash'}]};const e=(()=>{try{CP.check(bal,{symbol:'990001',side:'Sell',quantity:5},[]);}catch(x){return x;}})();
  assert.equal(e?.message,'EXCEEDS_LOT');assert.equal(e.available,2);assert.equal(e.held,2);
});

test('review point 5: a refusal at the send that never reached KIS (ORDER_NOT_SENT) gets the same rule for a stop; unclear ones are never resent',async()=>{
  const at=Date.now()+40000;const r=rig([{reply:{status:'Rejected',reason:'ORDER_NOT_SENT',retryAt:at}},{reply:{status:'Rejected',reason:'ORDER_NOT_SENT',notSentCause:'ticket-expired'}},{}]);const id=r.arm();
  const one=await r.fire(id);assert.equal(one.waiting,'tried again shortly (RATE_LIMITED)');assert.ok(one.nextCheckAt>=at,'not before KIS may be asked');
  const two=await r.fire(id);assert.equal(two.waiting,'tried again shortly (TICKET_EXPIRED)');assert.equal(two.stopRetries,2);
  const done=await r.fire(id);assert.equal(done.status,'submitted');assert.match(done.outcome,/It was tried 3 times\./);
  const u=rig([{reply:{status:'Uncertain'}}]);const uid=u.arm();const o=await u.fire(uid);assert.equal(o.status,'submitted');assert.equal(o.unconfirmed,true);
});

test('review point 6: an expired KIS sign-in keeps the stop tried each minute; after 5 minutes it is said once, on Home and in an alert',async()=>{
  const nt={reply:{status:'Rejected',reason:'ORDER_NOT_SENT',notSentCause:'token-expired'}};const r=rig([nt,nt,nt,nt]);const id=r.arm();
  const one=await r.fire(id);assert.equal(one.status,'armed');assert.ok(one.signInSince>0);assert.equal(one.signInNoticeAt,null);assert.deepEqual(r.alerts,[]);
  r.a.desk.update(r.row(id),{signInSince:Date.now()-300001});const late=await r.fire(id);assert.equal(late.status,'armed','still tried');assert.ok(late.signInNoticeAt>0);
  assert.deepEqual(r.alerts,['The stop for 990001 cannot be sent: the KIS sign-in has expired. It is tried again each minute.']);
  assert.deepEqual(r.a.deskState().signInStops,['990001']);await r.fire(id);assert.equal(r.alerts.length,1,'said once');
  const {signInStopsLine}=await import('../src/unwatched-orders.mjs');assert.equal(signInStopsLine({desk:{signInStops:['990001']}}),'The stop for 990001 cannot be sent: the KIS sign-in has expired. Tried again each minute.');
  // Sent at last: the notice ends with it.
  r.steps.length=0;r.steps.push({});const done=await r.fire(id);assert.equal(done.status,'submitted');assert.deepEqual(r.a.deskState().signInStops,[]);
});

test('review point 4: a cover stop follows the retry rule; the free-shares rule (3a) is for cash shares only',async()=>{
  const armCover=r=>{r.a.creditLot=()=>({ok:true,available:5,reserved:0,account:'acct'});return r.a.desk.setOrder(r.a.watchScope(),{action:'add',symbol:'990001',side:'Buy',quantity:5,limitPrice:null,conditions:[{expr:'price("990001")',op:'>=',value:500}],combine:'all',purpose:'stop_loss',expiresInHours:1,reason:'fixture',credit:{kind:'cover',loanDate:'2026-11-20',source:'distribution'}},{config:r.a.config,universe:['990001'],lot:{ok:true}}).id;};
  const r=rig([{error:gateway()},{}]);const id=armCover(r);assert.equal((await r.fire(id)).waiting,'tried again shortly (REQUEST_FAILED)');assert.equal((await r.fire(id)).status,'submitted');
  const c=rig([lot(1,5)]);const cid=armCover(c);const o=await c.fire(cid);assert.equal(o.status,'rejected','no freeCap retry for a credit lot');assert.equal(o.freeCap,undefined);
});

test('review point 7: no shares free is "not needed" only when none are held; held but in another sale, it waits, said once',async()=>{
  const none=rig([lot(0,0)]);const n=await none.fire(none.arm());
  assert.equal(n.status,'cancelled');assert.match(n.outcome,/^Not needed: KIS's balance shows no 990001 shares held now\./);assert.deepEqual(none.alerts,[]);
  const r=rig([lot(0,3),lot(0,3),{}],{held:3});const id=r.arm('stop_loss',3);const w=await r.fire(id);assert.equal(w.status,'armed');assert.equal(w.waiting,'its shares are all in another sale');
  await r.fire(id);assert.equal(r.events.filter(e=>/held but all in another sale/.test(e.body)).length,1,'said once');
  const done=await r.fire(id);assert.equal(done.status,'submitted');
});

// The second rerun of item 3 (A, B, C and the row's text).
test('second rerun A, through the tick: a rest stop is never closed behind an open sale; it waits while every free share is taken, then sells; a trailing rest the same',async()=>{
  // The reviewer's case: 3 held, 1 free at KIS; 1 sold, the rest of 2 is not closed 5 seconds later: the 2 the app's
  // balance shows free (3 held, 1 in the first part's sale) are sold by the rest.
  const k=rig([lot(1,3),{},{}],{held:3,balance:true});const kid=k.arm('stop_loss',3);await k.tick(kid);await k.tick(kid);assert.deepEqual(k.proposed,[3,1]);
  const [kr]=k.a.desk.orders(k.a.watchScope());assert.equal(kr.quantity,2);assert.ok(kr.nextCheckAt>Date.now()+20000,'not checked at once');
  const ks=await k.tick(kr.id);assert.equal(ks.status,'submitted','not "cancelled: not needed"');assert.deepEqual(k.proposed,[3,1,2]);
  for(const trailing of [false,true]){
    // 3 held; an app sale of 2 open (priced above the market): the stop sells the 1 free share, and its rest of 2 covers
    // the shares that sale takes, waiting behind it.
    const r=rig([{},{}],{held:3,balance:true});r.store.set('S9',{id:'S9',symbol:'990001',side:'Sell',quantity:2,filled:0,status:'Accepted'});let id;
    if(trailing){r.a.configure({trailingStops:true});id=r.a.desk.setOrder(r.a.watchScope(),{action:'add',symbol:'990001',side:'Sell',quantity:3,limitPrice:null,conditions:[{expr:'price("990001")',op:'<=',value:2000}],combine:'all',purpose:'stop_loss',expiresInHours:1,reason:'fixture',trail:{pct:5,atrMultiple:null,activateAt:null}},{config:r.a.config,universe:['990001'],quotes:[{symbol:'990001',price:1000}]}).id;}
    else id=r.arm('stop_loss',3);const trail=r.row(id).trail??null;assert.equal(Boolean(trail),trailing);
    const done=await r.tick(id);assert.equal(done.status,'submitted');assert.deepEqual(r.proposed,[1]);
    const [rest]=r.a.desk.orders(r.a.watchScope());assert.equal(rest.quantity,2);assert.deepEqual(rest.trail??null,trail,'same trail');
    const waits=await r.tick(rest.id);assert.equal(waits.status,'armed','not closed as "not needed"');assert.equal(waits.waiting,'a sale already waiting takes its shares');
    await r.tick(rest.id);assert.equal(r.events.filter(e=>/a sale already waiting takes 3 of its shares/.test(e.body)).length,1,'said once');assert.deepEqual(r.alerts,[]);
    // That sale is cancelled and the first part fills: 2 held, none in another sale; the rest sells them.
    const first=[...r.store.values()].find(o=>o.id!=='S9'&&o.status==='Accepted');assert.equal(first.quantity,1,'the first part\'s sale');
    r.store.set('S9',{...r.store.get('S9'),status:'Canceled'});r.store.set(first.id,{...first,status:'Filled',filled:1});r.st.held=2;const sold=await r.tick(rest.id);
    assert.equal(sold.status,'submitted');assert.deepEqual(r.proposed,[1,2]);}
});

test('second rerun C: a stop hit behind the app\'s own open sale of all the shares waits; when that sale is cancelled, it sells them',async()=>{
  const r=rig([{}],{held:3,balance:true});r.store.set('S9',{id:'S9',symbol:'990001',side:'Sell',quantity:3,filled:0,status:'Accepted'});const id=r.arm('stop_loss',3);
  const w=await r.tick(id);assert.equal(w.status,'armed');assert.equal(w.waiting,'a sale already waiting takes its shares');assert.deepEqual(r.alerts,[]);
  r.store.set('S9',{...r.store.get('S9'),status:'Canceled'});const sold=await r.tick(id);assert.equal(sold.status,'submitted');assert.deepEqual(r.proposed,[3]);
  // The sale fills instead: no shares held, so the stop is closed as not needed.
  const f=rig([],{held:3,balance:true});f.store.set('S9',{id:'S9',symbol:'990001',side:'Sell',quantity:3,filled:0,status:'Accepted'});const fid=f.arm('stop_loss',3);await f.tick(fid);
  f.store.set('S9',{...f.store.get('S9'),status:'Filled',filled:3});f.st.held=0;const gone=await f.tick(fid);assert.equal(gone.status,'cancelled');assert.match(gone.outcome,/^Not needed: no shares of 990001 are held\./);
});

test('second rerun B: the episode is bounded: 7 failed tries in all, whatever the waits, recoveries or gaps between them; one line, one alert',async()=>{
  const fails=n=>Array.from({length:n},()=>({error:gateway()}));
  const ends=(r,id)=>{const o=r.row(id);assert.equal(o.status,'rejected');assert.match(o.outcome,/It was tried 7 times\./);assert.equal(r.alerts.length,1);
    assert.equal(r.events.filter(e=>e.title==='Conditional order · waiting'&&/nothing reached the broker\. It stays armed/.test(e.body)).length,1,'the first-failure line once');};
  // Another order open between tries: the hold is not a try and does not end the episode.
  const h=rig(fails(7));const hid=h.arm();for(let i=0;i<7;i++){await h.tick(hid);if(h.row(hid).status!=='armed')break;h.a.holdReason=()=>({why:'another order in Korea is open'});await h.tick(hid);delete h.a.holdReason;}ends(h,hid);
  // The price back above the stop for a while (under 5 minutes) between tries.
  const p=rig(fails(7));const pid=p.arm();for(let i=0;i<7;i++){p.st.price=1000;await p.tick(pid);if(p.row(pid).status!=='armed')break;p.st.price=3000;await p.tick(pid);}ends(p,pid);
  // The app's own request-limit hold 2 minutes ahead each time: the runs restart, the episode does not.
  const q=rig(Array.from({length:7},()=>({reply:{status:'Rejected',reason:'ORDER_NOT_SENT',retryAt:Date.now()+120000}})));const qid=q.arm();
  for(let i=0;i<7;i++){q.a.desk.update(q.row(qid),{stopRetryLastAt:Date.now()-150000});await q.tick(qid);if(q.row(qid).status!=='armed')break;}ends(q,qid);
});

test('second rerun B: the condition read as not met for 5 minutes on end ends the episode; the row\'s "tried again" text goes with the run',async()=>{
  const r=rig([{error:gateway()},{error:gateway()}]);const id=r.arm();await r.tick(id);assert.equal(r.row(id).stopEpisodeTries,1);
  r.st.price=3000;const up=await r.tick(id);assert.equal(up.waiting,null,'the "tried again shortly" text is cleared with the run');assert.equal(up.stopEpisodeTries,1,'a short recovery keeps the episode');assert.ok(up.stopUnmetSince>0);
  r.a.desk.update(r.row(id),{stopUnmetSince:Date.now()-300001});const later=await r.tick(id);assert.equal(later.stopEpisodeTries,0,'5 minutes not met: the episode ends');
  r.st.price=1000;const again=await r.tick(id);assert.equal(again.stopEpisodeTries,1);assert.equal(r.events.filter(e=>/nothing reached the broker\. It stays armed/.test(e.body)).length,2,'a new episode says it again');
  // A hold clears the "tried again" text as it ends the run.
  const h=rig([{error:gateway()}]);const hid=h.arm();await h.fire(hid);h.a.holdReason=()=>({why:'another order in Korea is open'});assert.equal((await h.fire(hid)).waiting,'another order in Korea is open');
});

// The third rerun of item 3: shares held by your own sale in KIS's app (N1, N2). The
// balance is refreshed between passes, as the app's poll does (st.held, st.orderable, st.readAt).
test('N1: your own sale in KIS\'s app holds shares: the rest stop still covers them, waits while none is free, and sells them once it is cancelled',async()=>{
  // 3 held; your own sale of 2 in KIS's app (no app order): KIS shows 1 orderable.
  const r=rig([{},{}],{held:3,balance:true});r.st.orderable=1;r.st.readAt=Date.now();const id=r.arm('stop_loss',3);
  const done=await r.tick(id);assert.equal(done.status,'submitted');assert.deepEqual(r.proposed,[1]);
  const [rest]=r.a.desk.orders(r.a.watchScope());assert.equal(rest?.quantity,2,'a rest for the 2 your sale holds');assert.match(done.outcome,/A stop for the other 2 shares stays armed/);
  // The poll: the first part filled, 2 held, none orderable (your sale holds them).
  r.store.set('P1',{...r.store.get('P1'),status:'Filled',filled:1});r.st.held=2;r.st.orderable=0;r.st.readAt=Date.now();
  const w=await r.tick(rest.id);assert.equal(w.status,'armed');assert.equal(w.waiting,'its shares are all in another sale');assert.deepEqual(r.alerts,[]);
  await r.tick(rest.id);assert.equal(r.events.filter(e=>/held but none can be ordered/.test(e.body)).length,1,'said once');
  // You cancel your sale in KIS's app: 2 orderable; the rest sells them.
  r.st.orderable=2;r.st.readAt=Date.now();const sold=await r.tick(rest.id);assert.equal(sold.status,'submitted');assert.deepEqual(r.proposed,[1,2]);
  // No poll between the first fill and the rest's check (the first part's sale still counted on the old reading): the
  // rest sends the 1 free share, and a further rest of 1 stays armed (before: sent for 1, no further rest).
  const s=rig([{},{}],{held:3,balance:true});s.st.orderable=1;s.st.readAt=Date.now();const sid=s.arm('stop_loss',3);await s.tick(sid);
  const [sr]=s.a.desk.orders(s.a.watchScope());s.st.orderable=2;const sent=await s.tick(sr.id);assert.equal(sent.status,'submitted');assert.deepEqual(s.proposed,[1,1]);
  const further=s.a.desk.orders(s.a.watchScope()).filter(o=>o.restOf===sr.id);assert.equal(further.length,1);assert.equal(further[0].quantity,1);
});

test('N2: your own sale of all the shares, seen on the app\'s balance: the stop waits, said once, no alert; only a holding of margin-loan lots alone keeps the refusal',async()=>{
  const r=rig([{}],{held:3,balance:true});r.st.orderable=0;r.st.readAt=Date.now();const id=r.arm('stop_loss',3);
  const w=await r.tick(id);assert.equal(w.status,'armed');assert.equal(w.waiting,'its shares are all in another sale');assert.deepEqual(r.alerts,[]);
  r.st.orderable=3;r.st.readAt=Date.now();assert.equal((await r.tick(id)).status,'submitted','your sale cancelled: sold');
  const m=rig([],{held:3,balance:true});m.st.orderable=3;m.st.loans=[{quantity:3,loanDate:'2026-11-02',availableQuantity:3}];m.st.readAt=Date.now();const mid=m.arm('stop_loss',3);
  const no=await m.tick(mid);assert.equal(no.status,'rejected');assert.match(no.outcome,/margin-loan lots/);
});
