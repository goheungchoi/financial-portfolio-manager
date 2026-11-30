const test=require('node:test');const assert=require('node:assert/strict');const {DatabaseSync}=require('node:sqlite');
// The tracker with a real LiveEngine over a fake KIS broker, a controllable order book and an open U.S. session.
function setup({market='US',history={orders:[]},revise,cash=1e6}={}){
  const {Automation}=require('../electron/automation.cjs');const {PaperEngine}=require('../electron/paper-engine.cjs');const {LiveEngine}=require('../electron/live-engine.cjs');
  const db=new DatabaseSync(':memory:');const sent=[];const events=[];let n=0;
  const snapshot={accountKey:market==='US'?'acct:US':'acct',environment:'mock',reportedTotal:cash,cash,holdings:[]};
  const engine=new LiveEngine(db,{request:async(op,data)=>{sent.push([op,data?.command??data]);if(op==='orders')return history;if(op==='revise-order'){if(revise)return revise(data.command);n++;return {brokerOrderId:'R'+n};}return {};}},()=>({status:'connected',snapshot}),{market});
  // Trading is on with today's limits saved, as when the app tracks its orders; a stopped engine refuses raising a buy
  // (tests/shared-funding.test.cjs), and a raise is checked against the saved limits (1.5.48 audit, A1).
  engine.configure({symbols:[],maxOrderKRW:null,maxDailyTurnoverKRW:null,maxCompanyPct:null,lossLimit:{mode:'off',value:0}},'ENABLE MOCK');
  const a=new Automation(db,new PaperEngine(db,[{symbol:'005930',price:1,name:'F'}],()=>[]),{request:async()=>({})},(id,kind,title,body)=>events.push({id,title,body}));
  if(market==='US')a.usLive=engine;else a.live=engine;a.config.scope=market==='US'?'us':'kis';a.sessionOpen=()=>true;
  const book={bid:272.04,ask:272.18};a.orderBook=async()=>book.bid==null?{status:'unavailable'}:{status:'available',retrievedAt:Date.now(),data:{bid:book.bid,ask:book.ask}};
  const add=(extra={})=>{const o={id:'o1',accountKey:snapshot.accountKey,symbol:market==='US'?'NASD:NWTH':'005930',side:'Sell',quantity:1,limitPrice:274.36,status:'Accepted',brokerOrderId:'B1',day:engine.day(),market,...extra};engine.save(o);return o;};
  const revisions=()=>sent.filter(s=>s[0]==='revise-order').map(s=>s[1].cancel?'cancel':s[1].price);
  return {a,engine,sent,events,book,add,revisions,history};}

test('a sale follows the best bid down on every 0.2% move, without limit, however fast the price falls',async()=>{
  // Example: a sale at $274.36 while the bid falls from $272.04 to below $268.
  const {a,engine,book,add,revisions,events}=setup();add();
  await a.trackOrders();assert.deepEqual(revisions(),[272.04]);assert.equal(engine.orders()[0].currentPrice,272.04);
  book.bid=271.74;await a.trackOrders();assert.deepEqual(revisions(),[272.04],'0.11%: unchanged');
  book.bid=271.44;await a.trackOrders();assert.deepEqual(revisions(),[272.04,271.44],'0.22% from the order price');
  for(const p of [267,258.5,238.25])book.bid=p;await a.trackOrders();assert.deepEqual(revisions(),[272.04,271.44,238.25],'a sharp drop: straight to the bid');
  book.bid=262;await a.trackOrders();assert.equal(revisions().at(-1),262,'and back up when the bid rises');
  assert.ok(events.some(e=>e.title==='Order revised'&&/274.36 → 272.04 \(best bid 272.04\)/.test(e.body)));
});
test('a purchase follows the best ask; the agent’s bound holds a floor or cap; partial fills revise what is left',async()=>{
  const b=setup();b.add({side:'Buy',limitPrice:100,quantity:5,filled:2,status:'Partially filled'});b.book.bid=100.5;b.book.ask=101;await b.a.trackOrders();
  assert.deepEqual(b.revisions(),[101]);assert.equal(b.sent.find(s=>s[0]==='revise-order')[1].quantity,3,'3 of 5 left');
  const f=setup();f.add({tracking:{bound:268}});f.book.bid=263;await f.a.trackOrders();assert.deepEqual(f.revisions(),[268],'held at the floor');
  f.book.bid=258;await f.a.trackOrders();await f.a.trackOrders();assert.deepEqual(f.revisions(),[268],'not below it');assert.equal(f.events.filter(e=>e.title==='Order tracking'&&/held at your bound 268/.test(e.body)).length,1,'noted once');
  f.book.bid=271;await f.a.trackOrders();assert.deepEqual(f.revisions(),[268,271],'above the floor again: the bid');
  const c=setup();c.add({side:'Buy',limitPrice:100,tracking:{bound:101.2}});c.book.ask=103;c.book.bid=102.9;await c.a.trackOrders();assert.deepEqual(c.revisions(),[101.2],'held at the cap');
});
test('the agent’s stop time and cancel conditions cancel the order',async()=>{
  const s=setup();s.add({tracking:{cancelAfter:new Date(Date.now()-1000).toISOString()}});await s.a.trackOrders();assert.deepEqual(s.revisions(),['cancel']);assert.ok(s.engine.orders()[0].cancelRequestedAt);
  await s.a.trackOrders();assert.deepEqual(s.revisions(),['cancel'],'cancelled once');assert.ok(s.events.some(e=>e.title==='Order cancelled'&&/stop time/.test(e.body)));
  const c=setup();c.a.usQuotes=[{symbol:'NASD:NWTH',price:300}];c.add({tracking:{cancelIf:[{expr:'price("NASD:NWTH")',op:'>=',value:295}]}});await c.a.trackOrders();assert.deepEqual(c.revisions(),['cancel']);assert.ok(c.events.some(e=>/cancel condition was met: price\("NASD:NWTH"\) >= 295 \(now 300\)/.test(e.body)));
  const k=setup();k.a.usQuotes=[{symbol:'NASD:NWTH',price:290}];k.add({tracking:{cancelIf:[{expr:'price("NASD:NWTH")',op:'>=',value:295}],cancelAfter:new Date(Date.now()+3600000).toISOString()}});await k.a.trackOrders();assert.deepEqual(k.revisions(),[272.04],'neither met: it follows the bid');
});
test('orders it must leave alone: taken over, paused, cancelling, extended session, an earlier day, closed or filled; a closed market, a busy engine or no book',async()=>{
  for(const extra of [{handsOff:{at:1,changes:[]}},{trackingStopped:{at:1,reason:'x'}},{cancelRequestedAt:1},{session:'us-pre'},{day:'2026-10-21'},{status:'Filled'},{status:'Canceled'},{brokerOrderId:null}]){
    const t=setup();t.add(extra);await t.a.trackOrders();assert.deepEqual(t.revisions(),[],JSON.stringify(extra));}
  // Closed: no history read once the day's history was read after the session (found in live use: orders made outside the
  // app need it whole, so a start on a closed market reads it once).
  const closed=setup();closed.a.sessionOpen=()=>false;closed.add();closed.engine.historyReadAt=Date.now();closed.engine.historyKey=closed.engine.identity();await closed.a.trackOrders();assert.deepEqual(closed.revisions(),[]);assert.equal(closed.sent.filter(s=>s[0]==='orders').length,0,'no history read while closed');
  const start=setup();start.a.sessionOpen=()=>false;await start.a.trackOrders();assert.equal(start.sent.filter(s=>s[0]==='orders').length,1,'once at a start on a closed market');
  start.a.lastHistorySync={};await start.a.trackOrders();assert.equal(start.sent.filter(s=>s[0]==='orders').length,1,'and not again');
  const busy=setup();busy.add();busy.engine.busy=true;await busy.a.trackOrders();assert.deepEqual(busy.revisions(),[]);
  const none=setup();none.add();none.book.bid=null;await none.a.trackOrders();await none.a.trackOrders();assert.deepEqual(none.revisions(),[]);assert.equal(none.events.filter(e=>/no usable order book/.test(e.body)).length,1,'noted once');
});
test('a refusal reads the order’s status at once (it may have just filled); an unclear reply pauses it; two orders in one pass',async()=>{
  const r=setup({revise:()=>{throw new Error('BROKER_REJECTED');}});r.add();r.history.orders=[{orderId:'B1',originalOrderId:null,quantity:1,filled:1,remaining:0,fillPrice:285.1,status:'Filled'}];
  await r.a.trackOrders();assert.equal(r.engine.orders()[0].status,'Filled','checked right away');assert.ok(r.events.some(e=>e.title==='Order not revised'&&/may have just filled/.test(e.body)));
  const u=setup({revise:()=>{throw new Error('ORDER_UNCERTAIN');}});u.add();await u.a.trackOrders();await u.a.trackOrders();assert.equal(u.sent.filter(s=>s[0]==='revise-order').length,1,'paused after the unclear reply');
  const two=setup();two.add();two.engine.save({...two.engine.orders()[0],id:'o2',brokerOrderId:'B2',side:'Buy',limitPrice:280});await two.a.trackOrders();assert.deepEqual(two.revisions().sort(),[272.04,272.18].sort());
});
test('the history of every KIS order is read every 60 seconds while a market is open; the tick starts the tracker every 3 seconds unless switched off',async()=>{
  const h=setup();h.history.orders=[{orderId:'K1',originalOrderId:null,quantity:2,filled:0,remaining:2,status:'Pending',symbol:'NASD:CNTS'}];const t0=Date.now();
  await h.a.trackOrders(t0);await h.a.trackOrders(t0+30000);assert.equal(h.sent.filter(s=>s[0]==='orders').length,1,'once a minute');await h.a.trackOrders(t0+61000);assert.equal(h.sent.filter(s=>s[0]==='orders').length,2);
  assert.deepEqual(h.engine.history().map(r=>r.orderId),['K1'],'an order placed in KIS, kept');
  const k=setup();let runs=0;k.a.trackOrders=async()=>{runs++;};k.a.schedulerStatus=()=>({label:'Stopped'});k.a.tick();k.a.tick();assert.equal(runs,1,'every 3 seconds, auto trading off or not');
  k.a.lastTrack=0;k.a.configure({orderTracking:false});k.a.tick();assert.equal(runs,1,'switched off');assert.throws(()=>k.a.configure({orderTracking:'yes'}),/INVALID_SETTINGS/);
});
test('a session KIS will not revise in is noted once, not every 3 seconds',async()=>{
  const s=setup({revise:()=>{throw new Error('SESSION_CLOSED');}});s.add();for(let i=0;i<4;i++)await s.a.trackOrders();
  assert.equal(s.events.filter(e=>/regular session/.test(e.body)).length,1);assert.equal(s.events.filter(e=>e.title==='Order not revised').length,0);
});
test('the agents see each open order as it is: its price now, revisions, bounds, and whether the app still moves it',()=>{
  const {a}=setup();const o={symbol:'NASD:NWTH',side:'Sell',quantity:1,filled:0,status:'Accepted',limitPrice:274.36,currentPrice:279.1,revisions:[{price:272.04},{price:279.1},{cancel:true}],tracking:{bound:270}};
  assert.deepEqual(a.openOrderView(o),{symbol:'NASD:NWTH',side:'Sell',quantity:1,filled:0,status:'Accepted',placedAt:274.36,price:279.1,revisions:2,bounds:{bound:270},tracked:true});
  assert.deepEqual([a.openOrderView({...o,handsOff:{at:1}}).tracked,a.openOrderView({...o,handsOff:{at:1}}).takenOverByUser],[false,true],'you took it over in KIS');
  assert.equal(a.openOrderView({...o,trackingStopped:{reason:'KIS did not confirm a revision'}}).paused,'KIS did not confirm a revision');assert.equal(a.openOrderView({...o,cancelRequestedAt:1}).cancelling,true);
  a.configure({orderTracking:false});assert.equal(a.openOrderView(o).tracked,false,'switched off');assert.equal(a.openOrderView({...o,currentPrice:undefined}).price,274.36);
});
test('the trading review and the scout see open orders; the scout is told an open Sell has not sold anything',async()=>{
  // The scout once read an acted Sell verdict as a completed sale while the order was still open.
  const src=require('node:fs').readFileSync(require.resolve('../electron/automation.cjs'),'utf8');
  assert.match(src,/context\.orderFollowUp=\{orders:pending\.map\(o=>this\.openOrderView\(o\)\)/,'trading review');
  const {Automation}=require('../electron/automation.cjs');const {PaperEngine}=require('../electron/paper-engine.cjs');const {LiveEngine}=require('../electron/live-engine.cjs');
  const db=new DatabaseSync(':memory:');const paper=new PaperEngine(db,[{symbol:'005930',price:100,name:'Fixture'}],()=>[]);const snapshot={accountKey:'acct',environment:'mock',reportedTotal:1000000,cash:1000000,holdings:[]};
  const live=new LiveEngine(db,{request:async()=>({balance:snapshot,quotes:[],marketSession:{open:true,status:'open'}})},()=>({status:'connected',snapshot}));
  live.exposure={policy:()=>({leveragedEtps:{enabled:false},margin:{enabled:false},short:{enabled:false}}),context:()=>({products:[],warnings:[],leveragedEtps:{allowed:false}}),creditRisk:()=>null};let seen=null;
  const a=new Automation(db,paper,{request:async(op,payload)=>{seen=payload.context;return {plan:{summary:'s',cashTargetPct:null,focus:'f',targets:[{symbol:'005930',name:'Samsung',role:'hold',targetWeightPct:null,thesis:'t',risks:''},{symbol:'NASD:NWTH',name:'Northwind',role:'hold',targetWeightPct:null,thesis:'t',risks:''}],briefAnswers:[],retrospective:''},usage:{inputTokens:1,outputTokens:1}};}},()=>{});
  a.live=live;a.usLive={identity:()=>'acct:US',context:async()=>({market:'US',currency:'USD',equity:500,cash:0,positions:{'NASD:NWTH':{quantity:1}}}),getState:()=>({})};a.refreshUS=async()=>({});a.providerStatus.aiConnected=true;a.discovery={list:()=>[],symbols:()=>[]};
  a.pendingOrders=()=>[{symbol:'NASD:NWTH',side:'Sell',quantity:1,filled:0,status:'Accepted',limitPrice:274.36}];
  a.configure({scope:'both',provider:'openai',shareKisWithOpenAI:true,openaiModel:'gpt-6-sol',reasoningEffort:'low'});await a.scout();
  assert.ok(seen,'the scout ran');assert.equal(seen.openOrders?.orders?.[0]?.symbol,'NASD:NWTH');assert.match(seen.openOrders.note,/placed but not filled/);
});
test('your revision in KIS, as the mock account recorded it, stops the tracker and shows the agents your price',async()=>{
  // A mock-account buy 0000040100 at $171.25 revised in KIS to $175 as 40200; history keeps
  // 40100 with nothing left on it and 40200 open.
  const {a,engine,add,history,revisions}=setup();history.orders=[{orderId:'40100',originalOrderId:null,kind:'order',status:'Pending',orderPrice:171.25,filled:0,remaining:0,quantity:1},{orderId:'40200',originalOrderId:'40100',kind:'revision',status:'Pending',orderPrice:175,filled:0,remaining:1,quantity:1}];
  add({symbol:'NASD:AAPL',side:'Buy',limitPrice:171.25,brokerOrderId:'0000040100'});await engine.reconcile();const o=engine.orders()[0];
  assert.deepEqual([o.status,o.currentBrokerOrderId,o.currentPrice],['Accepted','0000040200',175],'open, under your number and price');assert.equal(o.handsOff.changes[0].kind,'revision');
  await a.trackOrders();assert.deepEqual(revisions(),[],'left to you');const view=a.openOrderView(o);assert.deepEqual([view.price,view.tracked,view.takenOverByUser],[175,false,true]);
});
// Found in live use: a Korean ETF buy inside its bound stayed below the ask all day, and its stop time near the close was
// never acted on. Made-up values; with the six points of the item 5 review.
const P=require('../electron/order-pricing.cjs');
const kr=()=>{const s=setup({market:'KR',cash:1e8});s.book.bid=1051000;s.book.ask=1051075;return s;};
const etfBuy=(s,extra={})=>s.add({side:'Buy',symbol:'990005',limitPrice:1051000,quantity:3,tracking:{bound:1051600},...extra});
test('live case: an ask within the bound on a finer tick than the stock table is reached, at KIS\'s own price',async()=>{
  assert.deepEqual(P.target({side:'Buy',book:{bid:1051000,ask:1051075},bound:1051600,market:'KR'}),{price:1051075,best:1051075,atBound:false});
  assert.deepEqual(P.target({side:'Sell',book:{bid:1051025,ask:1051100},bound:1050600,market:'KR'}),{price:1051025,best:1051025,atBound:false},'a sale at the bid, not rounded below it');
  // The U.S.: a quote in fractions of a cent is rounded to the cent, and the rounding never crosses the bound.
  assert.equal(P.target({side:'Buy',book:{bid:200,ask:200.001},bound:null,market:'US'}).price,200.01);
  assert.equal(P.target({side:'Buy',book:{bid:200,ask:200.004},bound:200.005,market:'US'}).price,200,'rounding up would pass the bound: held at it, rounded down');
  // Beyond the bound: held at the bound, rounded so it is never crossed (a purchase's down, a sale's up).
  const over=P.target({side:'Buy',book:{bid:1051500,ask:1051700},bound:1051600,market:'KR'});assert.equal(over.atBound,true);assert.ok(over.price<=1051600);
  const under=P.target({side:'Sell',book:{bid:1050400,ask:1050500},bound:1050600,market:'KR'});assert.equal(under.atBound,true);assert.ok(under.price>=1050600);
  // Through the tracker, with a real engine: a minute after it became unable to fill, at the ask; never "held at your bound".
  const s=kr();etfBuy(s);const t0=Date.now();
  await s.a.trackOrders(t0);assert.deepEqual(s.revisions(),[],'first sight: waits');
  await s.a.trackOrders(t0+30000);assert.deepEqual(s.revisions(),[],'30 s: still waits');
  await s.a.trackOrders(t0+61000);assert.deepEqual(s.revisions(),[1051075],'after 60 s: at the ask');
  assert.ok(!s.events.some(e=>/held at your bound/.test(e.body)),'never "held at your bound" below the ask');
});
test('review 3: a flickering or creeping ask does not restart the wait; the move goes to the target of that moment, at most once a minute',async()=>{
  const s=kr();etfBuy(s);const t0=Date.now();
  for(let k=0;k<=20;k++){s.book.ask=k%2?1051080:1051075;await s.a.trackOrders(t0+k*3000);}
  assert.deepEqual(s.revisions(),[1051075],'moved at 60 s to the ask of that moment, though the ask changed every tick');
  s.book.ask=1051090;await s.a.trackOrders(t0+90000);assert.deepEqual(s.revisions(),[1051075],'30 s after a move: waits');
  await s.a.trackOrders(t0+121000);assert.deepEqual(s.revisions(),[1051075,1051090],'a minute after the move: once more');
  // A sale above the bid the same way; within the minute a 0.11% dip still waits (the first test).
  const d=kr();d.add({side:'Sell',symbol:'990005',limitPrice:1051100,quantity:3});d.book.bid=1051050;d.book.ask=1051100;
  await d.a.trackOrders(t0);await d.a.trackOrders(t0+61000);assert.deepEqual(d.revisions(),[1051050]);
});
test('review 2: a refused revision waits 60 seconds before the next try, counts toward the cap, and is said once; an unclear reply is not counted',async()=>{
  const s=setup({market:'KR',revise:()=>{throw new Error('BROKER_REJECTED');}});s.add({side:'Buy',symbol:'990005',limitPrice:1000,quantity:3});s.book.bid=1100;s.book.ask=1110;
  const t0=Date.now();for(let k=0;k<200;k++)await s.a.trackOrders(t0+k*3000);// 10 minutes at the tracker's 3-second pace
  assert.equal(s.revisions().length,10,'one try a minute, not one a tick');assert.equal(s.engine.orders()[0].failedRevisions,10);
  assert.equal(s.events.filter(e=>e.title==='Order not revised').length,1,'the reason said at the first failure only');
  const many=n=>Array.from({length:n},(_,i)=>({at:i,from:'B'+i,to:'B'+(i+1),price:1000+i}));
  const c=setup({market:'KR'});c.add({side:'Buy',symbol:'990005',limitPrice:1000,quantity:3,revisions:many(50),failedRevisions:10});c.book.bid=1100;c.book.ask=1110;
  await c.a.trackOrders();assert.deepEqual(c.revisions(),[],'50 revisions and 10 refused tries: the cap');
  assert.match(c.events.find(e=>e.title==='Order tracking stopped').body,/50 revisions and 10 refused tries today, the most the app does for one order/);
  const u=setup({market:'KR',revise:()=>{throw new Error('ORDER_UNCERTAIN');}});u.add({side:'Buy',symbol:'990005',limitPrice:1000,quantity:3});u.book.bid=1100;u.book.ask=1110;
  await u.a.trackOrders();assert.equal(u.engine.orders()[0].failedRevisions,undefined,'paused, not counted');
});
test('at most 60 revisions for one order: past them it stays at its price, said once; the stop time still cancels it; review 1: a short is still raised to its floor',async()=>{
  assert.equal(P.MAX_REVISIONS_PER_ORDER,60,'one constant');
  const many=Array.from({length:60},(_,i)=>({at:i,from:'B'+i,to:'B'+(i+1),price:274-i*0.01}));
  const s=setup();s.add({revisions:many});s.book.bid=260;await s.a.trackOrders();await s.a.trackOrders();assert.deepEqual(s.revisions(),[],'not moved, however far the bid');
  assert.equal(s.events.filter(e=>e.title==='Order tracking stopped').length,1,'said once');
  assert.match(s.events.find(e=>e.title==='Order tracking stopped').body,/60 revisions today, the most the app does for one order; it stays at its price\. Its stop time and cancel conditions still apply\./);
  const c=setup();c.add({revisions:[...many.slice(0,59),{at:99,from:'X',to:'Y',cancel:true}]});c.book.bid=260;await c.a.trackOrders();assert.deepEqual(c.revisions(),[260],'59 price revisions and a cancel: still tracked');
  const t=setup();t.add({revisions:many,tracking:{cancelAfter:new Date(Date.now()-1000).toISOString()}});await t.a.trackOrders();assert.deepEqual(t.revisions(),['cancel']);
  // The uptick floor raise of a short is a rule, not a chase: it passes the cap. Any other move of a capped short does not.
  const k=setup({market:'KR'});k.add({side:'Sell',symbol:'990010',limitPrice:1000,quantity:1,credit:{kind:'short',type:'22'},revisions:many});k.book.bid=990;k.book.ask=995;
  let last=1004;k.a.krShortSession=()=>'regular';k.a.marketQuotes=()=>[{symbol:'990010',price:last,retrievedAt:Date.now()}];const sent=[];k.engine.revise=async(id,{price})=>{sent.push(price);return {};};
  await k.a.trackOrders();assert.deepEqual(sent,[1005],'raised to the floor past the cap');
  k.engine.save({...k.engine.orders()[0],currentPrice:1005});last=900;await k.a.trackOrders();assert.deepEqual(sent,[1005],'no chase down past the cap');
});
test('N1: a refused move does not delay a short\'s uptick floor raise; a refused raise waits its own 60 seconds',async()=>{
  const k=setup({market:'KR'});k.add({side:'Sell',symbol:'990010',limitPrice:1010,quantity:1,credit:{kind:'short',type:'22'}});k.book.bid=1000;k.book.ask=1001;
  const t0=Date.now();let last=1004,at=t0+3000;k.a.krShortSession=()=>'regular';k.a.marketQuotes=()=>[{symbol:'990010',price:last,retrievedAt:at}];
  const tries=[];let refuse=true;k.engine.revise=async(id,{price})=>{tries.push(price);if(refuse)throw new Error('BROKER_REJECTED');return {};};k.engine.reconcile=async()=>{};
  await k.a.trackOrders(at);assert.deepEqual(tries,[1005],'a move down to the floor, refused');
  last=1012;at=t0+12000;await k.a.trackOrders(at);assert.deepEqual(tries,[1005,1013],'the floor passed the price: raised at once, not at 63 s');
  at=t0+15000;await k.a.trackOrders(at);assert.deepEqual(tries,[1005,1013],'the refused raise waits');
  refuse=false;at=t0+73000;await k.a.trackOrders(at);assert.deepEqual(tries,[1005,1013,1013],'tried again 60 s after its own refusal');
});
test('review 4: the early cancel acts only for a stop time from the tracker\'s end up to the close; a refused cancel is tried every 15 seconds',async()=>{
  const END=Date.parse('2026-11-25T06:20:00Z'),CLOSE=Date.parse('2026-11-25T06:30:00Z');// 15:20 and 15:30 KST, a Wednesday
  const run=async(cancelAfter,at)=>{const s=kr();s.a.sessionEnds=()=>({appEndAt:END,closeAt:CLOSE});etfBuy(s,{tracking:{cancelAfter}});s.book.ask=1051000;await s.a.trackOrders(at);return s;};
  assert.deepEqual((await run('2026-11-25T06:20:00.000Z',END-5*60000)).revisions(),[],'15:15: kept');
  const at1519=await run('2026-11-25T06:20:00.000Z',END-60000);assert.deepEqual(at1519.revisions(),['cancel'],'15:19 with a 15:20 stop time: cancelled');
  assert.ok(at1519.events.some(e=>e.title==='Order cancelled'&&/falls after the app stops tracking orders and before the close, so it is cancelled before then/.test(e.body)));
  assert.deepEqual((await run('2026-11-25T06:25:00.000Z',END-60000)).revisions(),['cancel'],'15:25, before the close: cancelled');
  assert.deepEqual((await run('2026-11-25T06:30:00.000Z',END-60000)).revisions(),[],'at the close: left to KIS\'s end of day');
  assert.deepEqual((await run('2026-11-26T03:00:00.000Z',END-60000)).revisions(),[],'tomorrow: left alone');
  const r=setup({market:'KR',revise:c=>{if(c.cancel)throw new Error('BROKER_REJECTED');return {};}});r.a.sessionEnds=()=>({appEndAt:END,closeAt:CLOSE});
  r.add({side:'Buy',symbol:'990005',limitPrice:1000,quantity:3,tracking:{cancelAfter:'2026-11-25T06:20:00.000Z'}});r.book.bid=1000;r.book.ask=1000;
  for(let k=0;k<30;k++)await r.a.trackOrders(END-90000+k*3000);assert.equal(r.sent.filter(x=>x[0]==='revise-order').length,6,'90 seconds: one try every 15 seconds');
  // The ends are the market's own: 15:20 and 15:30 KST on a Korean trading day.
  assert.deepEqual(setup({market:'KR'}).a.sessionEnds('KR',Date.parse('2026-11-25T05:00:00Z')),{appEndAt:END,closeAt:CLOSE});
});
test('review 5 and 6: a book of strings or half won is not usable; an order that ends leaves the stranded clock',async()=>{
  const reply=(bid,ask)=>({status:'available',retrievedAt:Date.now(),data:{bid,ask}});
  assert.equal(P.usableBook(reply(1000.5,1001),Date.now(),'KR'),null,'half a won');assert.equal(P.usableBook(reply('1000',1001),Date.now(),'KR'),null,'a string');
  assert.equal(P.usableBook(reply(NaN,1001),Date.now(),'US'),null);assert.ok(P.usableBook(reply(200.005,200.01),Date.now(),'US'),'the U.S. takes fractions of a cent');
  const s=kr();etfBuy(s);await s.a.trackOrders();assert.equal(s.a.strandedSince.has('o1'),true);
  s.engine.save({...s.engine.orders()[0],status:'Filled',filled:3});await s.a.trackOrders();assert.equal(s.a.strandedSince.has('o1'),false,'filled: removed');
});
