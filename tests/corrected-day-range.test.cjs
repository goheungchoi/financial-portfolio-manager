// A valuation correction that gives back an unresolved U.S. buy also settles that buy's part of the day's range: the P/L
// range no longer offers it as possible gain or loss (electron/performance.cjs settledByCorrection). Invented figures.
const test=require('node:test');const assert=require('node:assert/strict');const {DatabaseSync}=require('node:sqlite');
const {PerformanceHistory}=require('../electron/performance.cjs');const {ValuationCorrections}=require('../electron/valuation-corrections.cjs');
const FX=1300,buy=(usd,orderId='b',extra={})=>({pid:orderId+'#'+usd,orderId,side:'Buy',usd,why:'reported before seen',...extra}),sale={pid:'s#1',orderId:'s',side:'Sell',usd:50,why:'paid before seen'};
// Four days: a $200 buy deducted twice on the Korean side on days 2 and 3 and a $50 sale unresolved throughout; day 4 the buy is matched.
function world({pieces=[buy(200),sale],fx4=FX,x=200}={}){const db=new DatabaseSync(':memory:'),perf=new PerformanceHistory(db),corr=new ValuationCorrections(db);perf.adjustments=a=>corr.inForce(a);
  const open=x+50,row=(day,kr,usd,comb,list,fx=FX)=>db.prepare('INSERT INTO nav_history VALUES(?,?,?)').run('a',day,JSON.stringify({day,at:Date.parse(day+'T12:00:00Z'),fx,KRW:{equity:kr,cash:kr,open:kr,high:kr,low:kr,positions:[]},USD:{equity:1000,cash:1000,open:1000,high:1000,low:1000,positions:[]},equityKRW:kr+1000*fx,equityKRWHigh:kr+1000*fx,equityKRWLow:kr+1000*fx,
    valuation:{ranges:{KRW:{last:0,narrowed:0,widened:0},USD:usd,COMBINED:comb}},settlement:{last:{pieces:list},seen:list}}));
  const r=(last,narrowed,widened)=>({last,narrowed,widened});
  row('2026-03-02',1e7,r(0,0,0),r(0,0,0),[]);row('2026-03-03',1e7-x*FX,r(open,0,open),r(open*FX,0,open*FX),pieces);row('2026-03-04',1e7-x*FX,r(open,0,0),r(open*FX,0,0),pieces);row('2026-03-05',1e7,r(50,x,0),r(50*fx4,x*fx4,open*(fx4-FX)),[sale],fx4);
  return {db,perf,corr,fix:(amount=x*FX,market='KR',days=['2026-03-03','2026-03-04'])=>corr.apply('a',days.map(day=>({day,market,amount,reason:'deducted twice',evidence:'invented'})),{by:'test'}),
    range:(kind,day)=>perf.series('a',kind).find(p=>p.day===day).pnlRange??null};}
const R=x=>x&&{low:Math.round(x.low*100)/100,high:Math.round(x.high*100)/100};

test('corrected days: the buy leaves the range on the day it starts and the day it ends; the sale still unresolved stays',()=>{
  const w=world();assert.deepEqual(R(w.range('COMBINED','2026-03-03')),{low:-260000,high:65000},'before: the doubled buy is a loss the range may give back');assert.deepEqual(R(w.range('COMBINED','2026-03-05')),{low:0,high:260000});
  w.fix();assert.deepEqual(R(w.range('COMBINED','2026-03-03')),{low:0,high:65000},'the sale only');assert.equal(w.range('COMBINED','2026-03-04'),null);assert.equal(w.range('COMBINED','2026-03-05'),null,'nothing of the range moved that day');
  assert.deepEqual(R(w.range('USD','2026-03-03')),{low:0,high:50});assert.equal(w.range('USD','2026-03-05'),null);
  const p=w.perf.series('a','COMBINED');assert.ok(p.slice(1).every(d=>Math.abs(d.pnl)<0.01),'P/L itself unchanged by the rule');});
test('corrected days: a U.S. correction of the same buy, and one of all the buys together, settle the range too',()=>{
  const w=world();w.fix(200,'US');assert.deepEqual(R(w.range('USD','2026-03-03')),{low:200,high:250});assert.equal(w.range('USD','2026-03-05'),null);
  const two=world({pieces:[buy(120,'b'),buy(80,'c'),sale]});two.fix();assert.deepEqual(R(two.range('COMBINED','2026-03-03')),{low:0,high:65000});
  const parts=world({pieces:[buy(120,'b'),buy(80,'b'),buy(30,'c')],x:200});parts.fix();assert.deepEqual(R(parts.range('COMBINED','2026-03-03')),{low:0,high:65000},'one order listed in two parts');});
test('corrected days: one of two unresolved buys corrected leaves the other in the range',()=>{
  const w=world({pieces:[buy(120,'b'),buy(80,'c'),sale]});w.fix(120*FX);assert.deepEqual(R(w.range('USD','2026-03-03')),{low:0,high:130});assert.deepEqual(R(w.range('USD','2026-03-05')),{low:-80,high:0});});
test('corrected days: any other correction leaves the range as recorded',()=>{
  const same=(w,why)=>{const v=w.perf.series('a','USD').find(p=>p.day==='2026-03-03');assert.equal(Math.round((v.pnlRange.high-v.pnlRange.low)*100)/100,250,why);};
  for(const [amount,market,why] of [[200*FX+2,'KR','two won off'],[-200*FX,'KR','a value lowered'],[199.98,'US','two cents off'],[50*FX,'KR',"the sale's amount"]]){const w=world();w.fix(amount,market);same(w,why);}
  const resolved=world({pieces:[buy(200,'b',{why:null}),sale]});resolved.fix();same(resolved,'a buy that was not unresolved');
  const none=world();none.db.prepare("UPDATE nav_history SET payload=json_remove(payload,'$.settlement')").run();none.fix();same(none,'a day with no settlement record');});
test('corrected days: a correction withdrawn brings the recorded range back',()=>{const w=world();w.fix();w.fix(0);assert.deepEqual(R(w.range('COMBINED','2026-03-03')),{low:-260000,high:65000});assert.deepEqual(R(w.range('COMBINED','2026-03-05')),{low:0,high:260000});});
test('corrected days: a rate change on the day it ends leaves only what the rate did',()=>{const w=world({fx4:1310});w.fix();const r=R(w.range('COMBINED','2026-03-05')),p=w.perf.series('a','COMBINED').at(-1).pnl;assert.equal(Math.round(p-r.low),2000);assert.equal(Math.round(r.high-p),2500);});
test('corrected days: the Korean series has no U.S. buy in its range',()=>{const w=world();w.db.prepare("UPDATE nav_history SET payload=json_set(payload,'$.valuation.ranges.KRW.widened',260000) WHERE day='2026-03-03'").run();w.fix();assert.deepEqual(R(w.range('KRW','2026-03-03')),{low:0,high:260000});});
test('corrected days: a correction settles its own day only',()=>{const w=world();w.fix(200*FX,'KR',['2026-03-03']);assert.deepEqual(R(w.range('COMBINED','2026-03-05')),{low:0,high:260000},'day 4 follows an uncorrected day 3');});
