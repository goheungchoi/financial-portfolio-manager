// Order ticket, part 1 (artifacts/reviews/2026-12-22-order-ticket): your own order's price mode. Fixed (the default, also
// when the form sends none) is never moved in price; follow moves with the market, never past its bound, which is
// required; orders with no mode (the AI's, conditional ones, yours placed before) are tracked as before. Before this change
// your own order followed the market with no limit (step 1, own-order.test.cjs; turned around here). Fake broker only.
const test=require('node:test');const assert=require('node:assert/strict');const {DatabaseSync}=require('node:sqlite');
function setup({market='US',limits={}}={}){
  const {Automation}=require('../electron/automation.cjs');const {PaperEngine}=require('../electron/paper-engine.cjs');const {LiveEngine}=require('../electron/live-engine.cjs');
  const db=new DatabaseSync(':memory:');const sent=[];const events=[];let n=0;const sym=market==='US'?'NASD:TEST':'990010';
  const snapshot={accountKey:market==='US'?'acct:US':'acct',environment:'mock',reportedTotal:1e9,cash:1e9,holdings:[{symbol:sym,quantity:10,price:100}]};
  const engine=new LiveEngine(db,{request:async(op,data)=>{sent.push([op,data?.command??data]);if(op==='orders')return {orders:[]};if(op==='revise-order'){n++;return {brokerOrderId:'R'+n};}return {};}},()=>({status:'connected',snapshot}),{market});
  engine.configure({symbols:[],maxOrderKRW:null,maxDailyTurnoverKRW:null,maxCompanyPct:null,lossLimit:{mode:'off',value:0},...limits},'ENABLE MOCK');
  const a=new Automation(db,new PaperEngine(db,[{symbol:'990010',price:1,name:'F'}],()=>[]),{request:async()=>({})},(id,kind,title,body)=>events.push({title,body}));
  if(market==='US')a.usLive=engine;else a.live=engine;a.config.scope=market==='US'?'us':'kis';a.sessionOpen=()=>true;
  const k=market==='KR'?1000:1;const book={bid:100*k,ask:100.1*k};a.orderBook=async()=>({status:'available',retrievedAt:Date.now(),data:{bid:book.bid,ask:book.ask}});
  // Your ticket as main's live:propose / us:propose make it, then accepted at KIS.
  const ticket=(command={})=>{const p=engine.propose({symbol:sym,side:'Buy',quantity:1,limitPrice:100*k,...command},{ticket:true});engine.annotate(p.id,{madeBy:'ticket'});const o={...engine.orders().find(x=>x.id===p.id),status:'Accepted',brokerOrderId:'B'+p.id.slice(0,4)};engine.save(o);return o;};
  const add=(extra={})=>{const o={id:'old',accountKey:snapshot.accountKey,symbol:sym,side:'Buy',quantity:1,limitPrice:100*k,status:'Accepted',brokerOrderId:'B1',day:engine.day(),market,...extra};engine.save(o);return o;};
  const revisions=()=>sent.filter(s=>s[0]==='revise-order').map(s=>s[1].cancel?'cancel':s[1].price);
  const at=(ask,bid=ask-k)=>{book.ask=ask;book.bid=bid;};
  return {a,engine,book,ticket,add,revisions,events,k,at,sym};}

for(const market of ['US','KR'])test(market+': your own order at a fixed price (the default) is never moved: big moves, the 0.2% rule, the 60-second stranded rule',async()=>{
  const s=setup({market});const k=s.k;const o=s.ticket();assert.equal(o.priceMode,'fixed');assert.equal(o.tracking,undefined);
  s.at(150*k);await s.a.trackOrders();s.at(400*k);await s.a.trackOrders();
  s.at(100.15*k,100.05*k);const t=Date.now();await s.a.trackOrders(t);await s.a.trackOrders(t+61000);await s.a.trackOrders(t+125000);
  assert.deepEqual(s.revisions(),[],'never revised');assert.equal(s.engine.orders()[0].limitPrice,100*k);
  const sale=setup({market});sale.ticket({side:'Sell',priceMode:'fixed'});sale.at(21*k,20*k);await sale.a.trackOrders();assert.deepEqual(sale.revisions(),[]);
});

for(const market of ['US','KR'])test(market+': following the market: moves with the ask, never past your bound; a sale never below its least',async()=>{
  const s=setup({market});const k=s.k;const o=s.ticket({priceMode:'follow',bound:120*k});assert.equal(o.priceMode,'follow');assert.deepEqual(o.tracking,{bound:120*k});
  s.at(110*k);await s.a.trackOrders();s.at(400*k);await s.a.trackOrders();
  assert.deepEqual(s.revisions(),[110*k,120*k],'to the ask, then held at the bound');
  const sale=setup({market});sale.ticket({side:'Sell',priceMode:'follow',bound:90*k});sale.at(96*k,95*k);await sale.a.trackOrders();sale.at(21*k,20*k);await sale.a.trackOrders();
  assert.deepEqual(sale.revisions(),[95*k,90*k]);
});

test('follow needs a bound, on the right side; the engine refuses it, not only the form',()=>{
  const s=setup();const p=c=>{try{s.engine.propose({symbol:s.sym,side:'Buy',quantity:1,limitPrice:100,...c},{ticket:true});return 'ok';}catch(e){return e.message;}};
  assert.equal(p({priceMode:'follow'}),'PRICE_BOUND_REQUIRED');assert.equal(p({priceMode:'follow',bound:99}),'PRICE_BOUND_REQUIRED','a buy\'s most below its start');
  assert.equal(p({priceMode:'follow',bound:0}),'PRICE_BOUND_REQUIRED');assert.equal(p({side:'Sell',priceMode:'follow',bound:101}),'PRICE_BOUND_REQUIRED','a sale\'s least above its start');
  assert.equal(p({priceMode:'fixed',bound:120}),'INVALID_ORDER');assert.equal(p({priceMode:'market'}),'INVALID_ORDER');
  assert.equal(p({priceMode:'follow',bound:120}),'ok');assert.equal(p({}),'ok');
  assert.throws(()=>s.engine.propose({symbol:s.sym,side:'Buy',quantity:1,limitPrice:100,priceMode:'fixed'}),/INVALID_ORDER/,'only your ticket sets a mode');
  // A follow order saved with no usable bound (not made by propose) is held like a fixed one.
  const h=setup();h.add({madeBy:'ticket',priceMode:'follow'});h.at(150);return h.a.trackOrders().then(()=>assert.deepEqual(h.revisions(),[]));
});

test('orders with no mode are tracked as before: yours placed before this change, and the AI\'s',async()=>{
  const s=setup();s.add({madeBy:'ticket'});s.at(150);await s.a.trackOrders();s.at(400);await s.a.trackOrders();assert.deepEqual(s.revisions(),[150,400],'as today, until it closes');
  const r=setup();r.add({madeBy:'review',tracking:{bound:120}});r.at(150);await r.a.trackOrders();assert.deepEqual(r.revisions(),[120]);
});

// The user, 2026-12-22: "Never move it". The other two shorts are the control: in the same market they are raised.
test('a fixed short sale is never moved, the uptick floor raise included; other shorts are raised as before',async()=>{
  const run=async extra=>{const s=setup({market:'KR'});s.add({side:'Sell',credit:{kind:'short'},limitPrice:100000,...extra});s.a.krShortSession=()=>'regular';
    s.a.marketQuotes=()=>[{symbol:'990010',price:105000,receivedAt:Date.now()}];s.at(105100,105000);// the last trade is above its price
    await s.a.trackOrders();await s.a.trackOrders(Date.now()+20000);return s;};
  assert.deepEqual((await run({madeBy:'ticket',priceMode:'fixed'})).revisions(),[],'fixed: 0 revisions');
  for(const [name,extra] of [['the AI\'s',{madeBy:'review'}],['conditional',{madeBy:'conditional'}],['a ticket that follows',{madeBy:'ticket',priceMode:'follow',tracking:{bound:95000}}]]){
    const got=(await run(extra)).revisions();assert.ok(got.length>=1&&got[0]>=105000,name+': raised to the floor '+JSON.stringify(got));}
});

test('extended-session orders and tracking off: not tracked, as before',async()=>{
  const s=setup();s.ticket();s.add({id:'ext',madeBy:'ticket',session:'us-pre'});s.at(300);await s.a.trackOrders();assert.deepEqual(s.revisions(),[]);
  const src=require('fs').readFileSync(require('path').join(__dirname,'../electron/automation.cjs'),'utf8');assert.ok(src.includes("if(this.config.orderTracking!==false&&this.config.scope!=='paper'&&!this.trackingOrders"));
});

// Review 1 of part 1.
test('the AI sees a fixed order as not tracked, with the plain fact; other orders as before',()=>{
  const s=setup();const fixed=s.ticket();const view=s.a.openOrderView({...fixed,status:'Accepted'});
  assert.equal(view.tracked,false);assert.equal(view.fixedPrice,'fixed price: the app does not move it');
  const follow=s.a.openOrderView({...s.ticket({priceMode:'follow',bound:120}),status:'Accepted'});assert.equal(follow.tracked,true);assert.equal('fixedPrice' in follow,false);
  const old=s.add({madeBy:'review',tracking:{bound:120}});const v=s.a.openOrderView(old);assert.equal(v.tracked,true);assert.equal('fixedPrice' in v,false);
  assert.deepEqual(Object.keys(v),['symbol','side','quantity','filled','status','placedAt','price','revisions','bounds','tracked'],'the same keys as before');
  const k=setup({market:'KR'});const short=k.a.openOrderView({...k.add({side:'Sell',priceMode:'fixed',credit:{kind:'short'}})});assert.equal(short.fixedPrice,'fixed price: the app does not move it','a short sale too');
});

test('only the tracker could hold "fixed"; now the engine refuses a price change, a cancel is allowed',async()=>{
  const s=setup();const o=s.ticket();
  await assert.rejects(s.engine.revise(o.id,{price:150}),/PRICE_FIXED/);assert.deepEqual(s.revisions(),[]);
  await s.engine.revise(o.id,{cancel:true});assert.deepEqual(s.revisions(),['cancel']);
  const f=setup();const fo=f.ticket({priceMode:'follow',bound:120});await f.engine.revise(fo.id,{price:110});assert.deepEqual(f.revisions(),[110],'a follow order can be moved');
  const n=setup();n.add({madeBy:'ticket',priceMode:'follow'});await assert.rejects(n.engine.revise('old',{price:110}),/PRICE_FIXED/,'follow with no usable bound: held');
  const k=setup({market:'KR'});k.add({side:'Sell',priceMode:'fixed',credit:{kind:'short'},limitPrice:100000});
  await assert.rejects(k.engine.revise('old',{price:101000}),/PRICE_FIXED/,'a short sale too');
});

test('annotate cannot change or remove a price mode or a follow order\'s bound',()=>{
  const s=setup();const o=s.ticket();
  for(const patch of [{priceMode:'follow'},{priceMode:undefined},{priceMode:null}])assert.throws(()=>s.engine.annotate(o.id,patch),/INVALID_REQUEST/,JSON.stringify(patch));
  assert.equal(s.engine.annotate(o.id,{madeBy:'ticket',priceMode:'fixed'}).priceMode,'fixed','the same mode is fine');
  const f=s.ticket({priceMode:'follow',bound:120});
  for(const patch of [{tracking:{bound:500}},{tracking:{}},{tracking:null}])assert.throws(()=>s.engine.annotate(f.id,patch),/INVALID_REQUEST/,JSON.stringify(patch));
  assert.deepEqual(s.engine.annotate(f.id,{tracking:{bound:120,cancelAfter:'2026-12-22T06:00:00.000Z'}}).tracking.bound,120,'other tracking fields with the same bound');
  const r=s.add({madeBy:'review'});assert.equal(s.engine.annotate(r.id,{tracking:{bound:130}}).tracking.bound,130,'orders with no mode as before');
  assert.throws(()=>s.engine.annotate(r.id,{priceMode:'fixed'}),/INVALID_REQUEST/,'a mode is set by propose only');
});
