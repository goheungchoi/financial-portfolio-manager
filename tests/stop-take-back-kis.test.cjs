// Item 9 at KIS (review of item 9, N1 and N2): the take-back on the mock KIS (tests/helpers/mock-kis.cjs) with the real
// engine and the day's order history read, as KIS gives it: the order number zero-padded at the place reply and listed
// without the zeros in history. The app's own sale must be known as the app's (found: it was read as the user's own and
// never taken back). Made-up stock 990001, prices and quantities; no network.
const test=require('node:test'),assert=require('node:assert/strict');const {DatabaseSync}=require('node:sqlite');
const {MockKis}=require('./helpers/mock-kis.cjs');const {LiveEngine}=require('../electron/live-engine.cjs');
const S='990001';

function world({held=3,several=true}={}){
  const m=new MockKis({environment:'live',kr:{cash:4000000,holdings:[{symbol:S,name:'F',quantity:held,cost:9000*held,price:10000}]},prices:{[S]:10000}});const db=new DatabaseSync(':memory:');
  const l=new LiveEngine(db,m.broker('KR'),()=>({status:'connected',snapshot:m.balance('KR')}),{severalOpen:several});l.instrumentOf=()=>({market:'KOSPI',type:'stock'});l.closedKrDays=()=>[];
  l.configure({symbols:[],lossLimit:{mode:'off',value:0}},'ENABLE LIVE');l.enableAuto('ENABLE AUTO LIVE');
  const {Automation}=require('../electron/automation.cjs');const {PaperEngine}=require('../electron/paper-engine.cjs');const events=[];
  const a=new Automation(db,new PaperEngine(db,[{symbol:'005930',price:70000,name:'A'}],()=>[]),{request:async()=>({})},(id,kind,title,body)=>events.push({title,body}));a.live=l;a.usLive=null;
  a.marketQuotes=()=>[{symbol:S,price:m.prices[S],timestamp:Date.now(),retrievedAt:Date.now()}];a.sessionOpen=()=>true;a.syncHistories=async()=>{};a.emergencyState=()=>({active:false});
  a.orderBook=async s=>({status:'available',retrievedAt:Date.now(),data:{bid:m.prices[s],ask:m.prices[s]+10,quoteAt:Date.now()}});a.placementPrice=async()=>({price:m.prices[S]});
  a.configure({scope:'kis',autoSubmit:true,conditionalOrders:true,conditionalAutoSubmit:true});
  // A review's sale at KIS (made by a review, sent), or left as a proposal.
  const reviewSale=async(quantity,{send=true,price=10100}={})=>{const p=l.propose({symbol:S,side:'Sell',quantity,limitPrice:price});l.annotate(p.id,{madeBy:'review'});if(send)await l.submit(p.id,'PLACE LIVE ORDER');await l.syncHistory();return l.orders().find(o=>o.id===p.id);};
  const arm=quantity=>a.desk.setOrder(a.watchScope(),{action:'add',symbol:S,side:'Sell',quantity,limitPrice:null,conditions:[{expr:`price("${S}")`,op:'<=',value:9500}],combine:'all',purpose:'stop_loss',expiresInHours:1,reason:'fixture'},{config:a.config,universe:[S],quotes:a.marketQuotes()}).id;
  const row=id=>a.desk.rows('conditional_orders',a.watchScope()).find(x=>x.id===id);
  const fire=async id=>{m.price(S,9000);await a.fireConditional(row(id));return row(id);};
  const sells=()=>m.book.KR.filter(r=>r.kind==='order'&&r.side==='Sell');const openSells=()=>m.open('KR').filter(r=>r.side==='Sell');
  return {m,l,a,db,events,reviewSale,arm,row,fire,sells,openSells};}

test('N1: the app\'s own sale at KIS is known as the app\'s through the padded number and taken back; never two sales open for the same shares',async()=>{
  const w=world();const sale=await w.reviewSale(3);assert.match(sale.brokerOrderId,/^0+\d+$/,'padded at the place reply');
  assert.ok(w.l.history().some(h=>h.orderId===sale.brokerOrderId.replace(/^0+/,'')),'unpadded in history');
  const id=w.arm(3);const waiting=await w.fire(id);assert.equal(waiting.status,'armed');assert.match(waiting.waiting,/^waiting for the cancel of the app's sale/);
  assert.equal(w.m.book.KR.filter(r=>r.kind==='cancel').length,1,'one cancel sent');assert.equal(w.sells().length,1,'nothing sent for the shares before the cancel shows');
  await w.l.reconcile();await w.l.syncHistory();assert.equal(w.l.orders().find(o=>o.id===sale.id).status,'Canceled');
  const done=await w.fire(id);assert.equal(done.status,'submitted');assert.equal(w.sells().length,2);assert.ok(w.openSells().length<=1,'never two open sales');
});

test('N1: a refused cancel, a lost reply and a partial fill before the cancel',async()=>{
  // Refused: the stop waits behind the sale; nothing is sent.
  const r=world();await r.reviewSale(3);r.m.fault('revise-order',{reject:'APBK0000'});const rid=r.arm(3);const rw=await r.fire(rid);
  assert.equal(rw.status,'armed');assert.equal(r.sells().length,1,'no stop sale');
  // The reply lost: followed from history, never resent; once history shows the cancel, the stop sells.
  const lost=world();const ls=await lost.reviewSale(3);lost.m.fault('revise-order','lost');const lid=lost.arm(3);await lost.fire(lid);
  assert.equal(lost.sells().length,1);await lost.l.reconcile();await lost.l.syncHistory();const lo=lost.l.orders().find(o=>o.id===ls.id);
  if(lo.status==='Canceled'){const done=await lost.fire(lid);assert.equal(done.status,'submitted');}else assert.equal(lost.row(lid).status,'armed','still unclear: waits');
  assert.equal(lost.m.book.KR.filter(r=>r.kind==='cancel').length,1,'never resent');
  // A partial fill before the cancel: 1 filled, 2 cancelled; the stop sells the 2 left.
  const p=world();const ps=await p.reviewSale(3);p.m.fill('KR',ps.brokerOrderId,1);await p.l.reconcile();await p.l.syncHistory();const pid=p.arm(3);await p.fire(pid);
  await p.l.reconcile();await p.l.syncHistory();const pd=await p.fire(pid);assert.equal(pd.status,'submitted');assert.equal(p.sells().at(-1).quantity,2);
});

test('N1: your own sale in KIS\'s app beside a review proposal: nothing is taken, not even the proposal',async()=>{
  const w=world();w.m.userOrder('KR',{symbol:S,side:'Sell',quantity:1,orderPrice:12000});const prop=await w.reviewSale(2,{send:false});await w.l.syncHistory();
  const id=w.arm(2);const r=await w.fire(id);assert.equal(r.status,'armed');assert.notEqual(w.l.orders().find(o=>o.id===prop.id).reason,'TAKEN_BY_STOP','the proposal is not withdrawn');
  assert.equal(w.m.book.KR.filter(x=>x.kind==='cancel').length,0);
});

test('N2: one order at a time: a stop with enough free shares is not held behind the app\'s own takeable sale; the take-back decides and takes it',async()=>{
  const w=world({held:5,several:false});await w.reviewSale(2);const id=w.arm(5);const r=await w.fire(id);
  assert.notEqual(r.waiting,'another order in Korea is open');assert.equal(w.m.book.KR.filter(x=>x.kind==='cancel').length,1,'taken back');
  const one=world({held:3,several:false});await one.reviewSale(1);const oid=one.arm(1);await one.fire(oid);assert.equal(one.m.book.KR.filter(x=>x.kind==='cancel').length,1);
});
