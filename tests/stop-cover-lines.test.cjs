// Item 3b and 3c (review of the released stop code, 2026-12-01; the planner's rulings). 3b: with no limit on armed orders,
// stocks outside the app's price lists rotate in and out of being checked past the reader's 40 per market; Home and the
// tool answer say how many are not checked right now. 3c: a holding whose stops cover fewer shares than are held is said on
// Home and in the Journal (information, dismissable per holding); the review's own list is unchanged. Made-up stocks.
const test=require('node:test'),assert=require('node:assert/strict');const {DatabaseSync}=require('node:sqlite');

function rig(){const {Automation}=require('../electron/automation.cjs');const {PaperEngine}=require('../electron/paper-engine.cjs');
  const db=new DatabaseSync(':memory:');const store=[];
  const a=new Automation(db,new PaperEngine(db,[{symbol:'990001',name:'F',price:1000}],()=>[]),{request:async()=>({})},()=>{});
  a.live={market:'KR',enabled:true,autoEnabled:true,identity:()=>'acct',getState:()=>({loss:null}),orders:()=>store};a.configure({scope:'kis',conditionalOrders:true});
  a.marketQuotes=()=>[{symbol:'990001',price:1000,timestamp:Date.now()}];let positions={'990001':{quantity:5}};a.brokerPositions=()=>positions;
  const arm=(quantity,purpose='stop_loss')=>a.desk.setOrder(a.watchScope(),{action:'add',symbol:'990001',side:'Sell',quantity,limitPrice:null,conditions:[{expr:'price("990001")',op:'<=',value:900}],combine:'all',purpose,expiresInHours:1,reason:'fixture'},{config:a.config,universe:['990001'],quotes:a.marketQuotes()}).id;
  return {a,store,arm,hold:q=>{positions={'990001':{quantity:q}};},rows:()=>a.uncoveredHoldings(a.watchScope(),positions)};}

test('3c: stops covering fewer shares than held are listed; split stops covering all, or no stop at all, are not',()=>{
  const r=rig();assert.deepEqual(r.rows(),[],'no stop: the agents\' and your choice, not listed');
  r.arm(3);assert.deepEqual(r.rows(),[{symbol:'990001',heldQuantity:5,coveredQuantity:3,uncovered:true}]);
  r.arm(2);assert.deepEqual(r.rows(),[],'split 3 + 2: every share covered');
  r.arm(1,'take_profit');r.hold(7);assert.deepEqual(r.rows(),[{symbol:'990001',heldQuantity:7,coveredQuantity:5,uncovered:true}],'a take-profit is not a stop');
});

test('3c: a purchase still open with its own linked stop is counted with what it buys',()=>{
  const r=rig();const id=r.arm(5);r.a.desk.update(r.a.desk.orders(r.a.watchScope()).find(o=>o.id===id),{linkedBuy:{id:'B1',market:'KR'}});
  r.store.push({id:'B1',symbol:'990001',side:'Buy',quantity:5,filled:2,status:'Partially filled'});r.hold(2);
  assert.deepEqual(r.rows(),[],'2 of 5 bought, its stop of 5: a position being built is not short of cover');
  r.hold(7);assert.deepEqual(r.rows(),[{symbol:'990001',heldQuantity:7,coveredQuantity:2,uncovered:true}],'5 older shares with no stop are not hidden by the new purchase\'s stop');
  r.store[0]={...r.store[0],filled:5,status:'Filled'};r.hold(10);assert.deepEqual(r.rows(),[{symbol:'990001',heldQuantity:10,coveredQuantity:5,uncovered:true}],'filled: the stop covers its 5');
});

test('review point 8, 3c: a firing stop counts as cover; a linked purchase that cannot be read makes the cover "not known", not a number',async()=>{
  const r=rig();const a1=r.arm(3);r.arm(2);r.a.desk.update(r.a.desk.orders(r.a.watchScope()).find(o=>o.id===a1),{status:'firing'});assert.deepEqual(r.rows(),[],'3 firing + 2 armed cover 5');
  const u=rig();const id=u.arm(5);u.a.desk.update(u.a.desk.orders(u.a.watchScope()).find(o=>o.id===id),{linkedBuy:{id:'B9',market:'KR'}});u.hold(7);
  assert.deepEqual(u.rows(),[{symbol:'990001',heldQuantity:7,coveredQuantity:null,uncovered:true,coverUnknown:true}],'its purchase B9 cannot be read');
  const {uncoveredLine}=await import('../src/unwatched-orders.mjs');assert.equal(uncoveredLine({desk:{unprotected:u.rows()}}).line,'Stops cover fewer shares than you hold: 990001 (cover of 7 not known).');
  u.a.dismissUncovered(u.a.watchScope(),'990001');assert.deepEqual(u.rows(),[],'dismissed at "7|unknown"');
  u.store.push({id:'B9',symbol:'990001',side:'Buy',quantity:5,filled:5,status:'Filled'});assert.deepEqual(u.rows(),[{symbol:'990001',heldQuantity:7,coveredQuantity:5,uncovered:true}],'readable again: the counts changed, so it is listed again');
});

test('3c: dismissed per holding at its counts; listed again once the shares held or covered change',async()=>{
  const r=rig();r.arm(3);const scope=r.a.watchScope();
  assert.deepEqual(r.a.dismissUncovered(scope,'990001'),{symbol:'990001',heldQuantity:5,coveredQuantity:3,uncovered:true});assert.deepEqual(r.rows(),[]);
  r.hold(6);assert.equal(r.rows().length,1,'held changed');r.a.dismissUncovered(scope,'990001');assert.deepEqual(r.rows(),[]);
  r.arm(1);assert.deepEqual(r.rows(),[{symbol:'990001',heldQuantity:6,coveredQuantity:4,uncovered:true}],'covered changed');
  assert.throws(()=>r.a.dismissUncovered(scope,'990099'),/NOT_FOUND/);
  // The review's own list (agent-desk unprotected, which its context and the review gate read) does not carry the row.
  assert.deepEqual(r.a.desk.unprotected(scope,{'990001':{quantity:6}}),[]);
  const {uncoveredLine}=await import('../src/unwatched-orders.mjs');
  const two={desk:{unprotected:[{symbol:'990001',heldQuantity:5,coveredQuantity:3,uncovered:true},{symbol:'990002',heldQuantity:4,coveredQuantity:1,uncovered:true},{symbol:'990003',held:true}]}};
  assert.deepEqual(uncoveredLine(two),{line:'Stops cover fewer shares than you hold: 990001 (3 of 5) (+1 more).',rows:[{symbol:'990001',text:'990001 (3 of 5).'},{symbol:'990002',text:'990002 (1 of 4).'}]});
  assert.equal(uncoveredLine({desk:{unprotected:[{symbol:'990003',held:true}]}}),null);
  const {heldStopsLine}=await import('../src/unwatched-orders.mjs');assert.ok(!/990001/.test(heldStopsLine(two)??''),'not in the held-stops line');
});

test('3b: past the reader\'s 40 per market, the tool answer for a newly armed order says how many are not checked; stops on held stocks are not affected',()=>{
  const r=rig();const fifty=Array.from({length:50},(_,i)=>`99${String(1000+i)}`);r.a.watchedSymbols=m=>m==='KR'?fifty:[];r.a.marketQuotes=()=>[];
  assert.deepEqual(r.a.outsidePolls(),{KR:50,US:0,capacity:40});
  const order={symbol:'991000',conditions:[{expr:'price("991000")',op:'<=',value:900}]};
  assert.equal(r.a.priceCheckNote(order),'This order\'s stock is outside the app\'s price lists. 50 such stocks in this market are more than the 40 it keeps priced at once, so about 10 are not being checked at any moment and this order may fire late.');
  r.a.marketQuotes=()=>[{symbol:'991000',price:1,timestamp:Date.now()}];assert.equal(r.a.priceCheckNote(order),null,'its stock is polled (a holding): not affected');
  // Review of item 3, point 8: a stop on a held stock whose condition reads an outside stock is affected, and says so.
  const watches={symbol:'991000',conditions:[{expr:'price("991001")',op:'<=',value:900}]};
  assert.equal(r.a.priceCheckNote(watches),'The price this order watches (991001) is outside the app\'s price lists. 49 such stocks in this market are more than the 40 it keeps priced at once, so about 9 are not being checked at any moment and this order may fire late.','991000 is polled now: 49 outside');
  r.a.marketQuotes=()=>[];r.a.watchedSymbols=m=>m==='KR'?fifty.slice(0,40):[];assert.equal(r.a.priceCheckNote(order),null,'40: all kept priced');
  const src=require('node:fs').readFileSync(require.resolve('../electron/automation.cjs'),'utf8');assert.match(src,/\{const note=this\.priceCheckNote\(o\);if\(note\)reply\.priceChecks=note;\}/,'in the set_conditional_order answer');
});
