// R3: KIS can list several app orders of one U.S. day as one trade row (quantities added, average price). The row is
// matched to the group of app fills that makes it up, so the tax estimate no longer reports a false mismatch; the broker
// row stays the record. Invented figures.
const test=require('node:test');const assert=require('node:assert/strict');const {DatabaseSync}=require('node:sqlite');
const {TradingCosts}=require('../electron/trading-costs.cjs');
const RATES={'2026-03-03':1300,'2026-03-04':1300,'2026-03-05':1300};
function world(){const db=new DatabaseSync(':memory:');db.exec('CREATE TABLE live_intents(id TEXT PRIMARY KEY,accountKey TEXT,payload TEXT)');const costs=new TradingCosts(db);
  costs.currentAccount=()=>({accountKey:'a',environment:'live'});costs.saveRates(Object.entries(RATES).map(([date,value])=>({date,value})),'test');
  // An app fill on the U.S. day 2026-03-03 (Seoul 2026-03-04 morning).
  const app=(id,side,qty,price,min,{account='a:US',filledBy=null,symbol='NASD:TEST'}={})=>{const at=Date.parse('2026-03-03T15:00:00Z')+min*60000;
    db.prepare('INSERT INTO live_intents VALUES(?,?,?)').run(id,account,JSON.stringify({id,accountKey:account,environment:'live',market:'US',side,symbol,filled:qty,fillPrice:price,day:'2026-03-04',createdAt:at,...(filledBy!=null?{filledObservedAt:at+filledBy}:{}),resultCosts:{commission:0.1,transactionTax:0}}));};
  const rows=list=>costs.importTrades('a',list.map(([side,quantity,price])=>({ticker:'TEST',side,quantity,price,tradeDate:'2026-03-03',settlementDate:'2026-03-04',feesUSD:0.2,settlementKRW:null,exchangeRate:1300})));
  return {db,costs,app,rows,m:()=>costs.matchedFills()};}
const MISMATCH=side=>`broker and app records of NASD:TEST ${side} on 2026-03-03 do not match`;

test('two sales in one row: matched, no issue; the row is the record, with the group linked',()=>{
  const w=world();w.app('s1','Sell',1,100,1,{filledBy:5000});w.app('s2','Sell',1,101,3,{filledBy:2000});w.rows([['Sell',2,100.5]]);
  const {fills,issues}=w.m();assert.deepEqual(issues,[]);assert.equal(fills.length,1,'one row, the app fills not counted again');
  const f=fills[0];assert.equal(f.quantity,2);assert.equal(f.price,100.5);assert.equal(f.feesUSD,0.2);assert.equal(f.source,'KIS trade history');
  assert.equal(f.placedAt,Date.parse('2026-03-03T15:01:00Z'),'the earliest order');assert.equal(f.filledBy,Date.parse('2026-03-03T15:03:00Z')+2000,'the latest fill seen');
  assert.equal(f.appOrderId,'s1');assert.deepEqual(f.appOrderIds,['s1','s2']);
});

test('three buys in one row; buys as well as sales',()=>{
  const w=world();w.app('b1','Buy',1,50,1);w.app('b2','Buy',2,51,2);w.app('b3','Buy',1,52,3);w.rows([['Buy',4,51]]);
  const {fills,issues}=w.m();assert.deepEqual(issues,[]);assert.deepEqual(fills[0].appOrderIds,['b1','b2','b3']);assert.equal(fills[0].filledBy,null,'no fill time seen');
});

test('an average off by 0.01, or quantities that do not add up: the issue stays as before',()=>{
  let w=world();w.app('s1','Sell',1,100,1);w.app('s2','Sell',1,101,2);w.rows([['Sell',2,100.51]]);assert.deepEqual(w.m().issues,[MISMATCH('sell')]);
  assert.ok(!w.m().fills.some(f=>f.appOrderIds),'nothing linked');
  w=world();w.app('s1','Sell',1,100,1);w.app('s2','Sell',1,101,2);w.rows([['Sell',3,100.5]]);assert.deepEqual(w.m().issues,[MISMATCH('sell')]);
});

test('one fill with its own row plus a pair in another: the exact match first, then the pair',()=>{
  const w=world();w.app('a1','Sell',2,100.5,1);w.app('p1','Sell',1,99,2);w.app('p2','Sell',1,101,3);w.rows([['Sell',2,100.5],['Sell',2,100]]);
  const {fills,issues}=w.m();assert.deepEqual(issues,[]);
  assert.deepEqual(fills.map(f=>[f.price,f.appOrderId,f.appOrderIds??null]).sort((a,b)=>a[0]-b[0]),[[100,'p1',['p1','p2']],[100.5,'a1',null]]);
});

test('two subsets fit the row: ambiguous, nothing guessed; one subset fits: matched, the other fill kept as a mismatch',()=>{
  let w=world();for(const [id,p] of [['x1',100],['x2',100],['x3',100]])w.app(id,'Sell',1,p,id.charCodeAt(1));w.rows([['Sell',2,100]]);
  assert.deepEqual(w.m().issues,[MISMATCH('sell')]);assert.ok(!w.m().fills.some(f=>f.appOrderIds));
  w=world();w.app('y1','Sell',1,100,1);w.app('y2','Sell',1,102,2);w.app('y3','Sell',5,90,3);w.rows([['Sell',2,101]]);
  const m=w.m();assert.deepEqual(m.fills.find(f=>f.appOrderIds)?.appOrderIds,['y1','y2']);assert.deepEqual(m.issues,[MISMATCH('sell')],'y3 has no row');
});

test("another account's fill, another ticker or another side is never taken into a group",()=>{
  let w=world();w.app('s1','Sell',1,100,1);w.app('s2','Sell',1,101,2,{account:'b:US'});w.rows([['Sell',2,100.5]]);
  assert.ok(!w.m().fills.some(f=>f.appOrderIds),'b is not this taxpayer here');
  w=world();w.app('s1','Sell',1,100,1);w.app('s2','Buy',1,101,2);w.rows([['Sell',2,100.5]]);assert.ok(!w.m().fills.some(f=>f.appOrderIds));
  w=world();w.app('s1','Sell',1,100,1);w.app('s2','Sell',1,101,2,{symbol:'NASD:OTHER'});w.rows([['Sell',2,100.5]]);assert.ok(!w.m().fills.some(f=>f.appOrderIds));
});

test('the order in which fills arrive does not change the result',()=>{
  const run=order=>{const w=world();const spec={s1:[1,100],s2:[1,101],s3:[2,90]};order.forEach((id,i)=>w.app(id,'Sell',spec[id][0],spec[id][1],[5,1,3][i]));w.rows([['Sell',2,100.5],['Sell',2,90]]);
    const m=w.m();return JSON.stringify([m.issues,m.fills.map(f=>[f.price,[...(f.appOrderIds??[f.appOrderId])].sort()]).sort()]);};
  const a=run(['s1','s2','s3']);assert.equal(run(['s3','s2','s1']),a);assert.equal(run(['s2','s3','s1']),a);assert.match(a,/"s1","s2"/);
});

test('the tax figures from a grouped row are those of the row alone',()=>{
  const w=world();w.app('b1','Buy',2,90,0);w.rows([['Buy',2,90]]);
  w.app('s1','Sell',1,100,10);w.app('s2','Sell',1,101,12);w.rows([['Buy',2,90],['Sell',2,100.5]]);
  const sales=w.costs.ledger().sales;assert.equal(sales.length,1,'one sale, from the row');assert.equal(sales[0].quantity,2);assert.deepEqual(w.m().issues,[]);
});

test('a group with one unknown fill time has none; a buy placed between its sales is then of unknown order, as the ledger says',()=>{
  const w=world();w.app('b0','Buy',4,80,-60,{filledBy:1000});w.app('s1','Sell',1,100,1,{filledBy:5000});w.app('b1','Buy',1,99,2,{filledBy:1000});w.app('s2','Sell',1,101,3);
  w.rows([['Buy',4,80],['Sell',2,100.5],['Buy',1,99]]);
  const sale=w.m().fills.find(f=>f.side==='Sell');assert.deepEqual(sale.appOrderIds,['s1','s2']);assert.equal(sale.filledBy,null,'s2 has no fill time: the group is not known filled by the time of s1');
  // The ledger itself (not the year's summary, which follows today's date).
  const {buildLedger}=require('../electron/tax-ledger.cjs');const L=buildLedger({fills:w.m().fills,rateOn:()=>1300});
  assert.equal(L.sales[0].costKRW??null,null,'not ordered as if the whole sale came before b1');assert.ok(JSON.stringify(L).includes('order of same-day buys and sales on 2026-03-03'));
});
