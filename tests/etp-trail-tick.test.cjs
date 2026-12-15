// R5: a Korean ETF's trailing-stop level is rounded down to its own price step (1 won below 2,000, else 5), not
// the stock steps; the kind comes from the security master through the caller; unknown (an ETN too: the master holds
// none) stays a stock. A level that rises this way writes one Journal line, once. Invented figures.
const test=require('node:test');const assert=require('node:assert/strict');const {DatabaseSync}=require('node:sqlite');
const T=require('../electron/trailing-stops.cjs');const {AgentDesk}=require('../electron/agent-desk.cjs');

test('ETF at 43,170 less 2,189 gives 40,980; a stock with the same numbers 40,950; the U.S. unchanged',()=>{
  const trail={active:true,kind:'atr',distance:2189};
  assert.equal(T.rawLevel(trail,43170,'KR',true),40980);assert.equal(T.rawLevel(trail,43170,'KR',false),40950);assert.equal(T.rawLevel(trail,43170,'KR'),40950,'default: the stock steps');
  assert.equal(T.roundDown(1999.6,'KR',true),1999);assert.equal(T.roundDown(2003.9,'KR',true),2000);assert.equal(T.roundDown(51234,'KR',true),51230);assert.equal(T.roundDown(51234,'KR',false),51200);
  assert.equal(T.roundDown(123.456,'US',true),123.45);assert.equal(T.roundDown(123.456,'US',false),123.45);
});

test('the kind is read from the security master: etf and etn are ETPs; a stock, an unknown symbol or a U.S. one is not',()=>{
  const db=new DatabaseSync(':memory:');const d=new AgentDesk(db);
  assert.equal(d.etp('100001'),false,'no securities table: unknown, the stock steps');
  db.exec('CREATE TABLE securities(symbol TEXT PRIMARY KEY,market TEXT,type TEXT)');for(const [s,t] of [['100001','etf'],['100002','etn'],['100003','stock']])db.prepare('INSERT INTO securities VALUES(?,?,?)').run(s,'KOSPI',t);
  assert.equal(d.etp('100001'),true);assert.equal(d.etp('100002'),true);assert.equal(d.etp('100003'),false);assert.equal(d.etp('100009'),false);assert.equal(d.etp('NASD:TEST'),false);
});

const order=(t,symbol='100001')=>({id:'C-1',symbol,side:'Sell',trail:t,conditions:[{expr:`price("${symbol}")`,op:'<=',value:t.level}]});
const now0=Date.parse('2026-03-03T01:00:00Z');const regular=()=>true;
test('step: an armed ETF stop rises once, to its own step, with one Journal line, then stays; it never falls',()=>{
  // Armed before the update: rounded with the stock steps.
  const t=T.create({pct:null,atrMultiple:2,activateAt:null},{floor:37390,price:43170,atr:1094.5,now:now0,market:'KR'});assert.equal(t.level,40950);
  const memory=new Map();let o=order(t);const q=(price,s)=>({price,timestamp:now0+s*1000});
  assert.equal(T.step(o,q(43170,1),{now:now0+1000,regular,memory,etp:true}),null,'the first quote seeds the memory');
  const r=T.step(o,q(43170,2),{now:now0+2000,regular,memory,etp:true});assert.equal(r.patch.trail.level,40980);assert.equal(r.patch.conditions[0].value,40980);
  assert.deepEqual(r.events,[{title:'Trailing stop level corrected · 100001',body:'Stop now 40,980, was 40,950: the ETF price step; the high 43,170 is unchanged.'}]);
  o={...o,...r.patch};const again=T.step(o,q(43120,3),{now:now0+3000,regular,memory,etp:true});assert.ok(again===null||again.patch.trail.level===40980,'stays');assert.deepEqual(again?.events??[],[],'the line is not repeated');
  // Read as a stock again (kind unknown for a moment): the level does not come back down.
  const back=T.step(o,q(43170,4),{now:now0+4000,regular,memory,etp:false});assert.ok(back===null||back.patch.trail.level===40980,'never falls');assert.deepEqual(back?.events??[],[]);
  // A fixed stop has no trail and nothing moves it.
  assert.equal(T.step({...order(t),trail:null},q(43170,5),{now:now0+5000,regular,memory,etp:true}),null);
});

test('create, startFromFill and catchUp use the ETP step when told so',()=>{
  const c=T.create({pct:null,atrMultiple:2,activateAt:null},{floor:37390,price:43170,atr:1094.5,now:now0,market:'KR',etp:true});assert.equal(c.level,40980);
  const w=T.create({pct:null,atrMultiple:2,activateAt:null},{floor:37390,price:43170,atr:1094.5,now:now0,market:'KR',awaitingFill:true,etp:true});
  assert.equal(T.startFromFill(order(w),{fillPrice:43170,now:now0,etp:true}).trail.level,40980);assert.equal(T.startFromFill(order(w),{fillPrice:43170,now:now0}).trail.level,40950);
  const later=now0+3*86400000,bars=[{date:'2026-03-04',high:43170},{date:'2026-03-05',high:42290}];
  const base={...T.create({pct:null,atrMultiple:2,activateAt:null},{floor:37390,price:42060,atr:1094.5,now:now0,market:'KR'}),catchUpFrom:'2026-03-04',watchedDay:'2026-03-03'};
  assert.equal(T.catchUp(order(base),bars,{now:later,from:now0,etp:true}).patch.trail.level,40980);assert.equal(T.catchUp(order(base),bars,{now:later,from:now0}).patch.trail.level,40950);
});

test('every caller passes the kind (agent-desk create and carry, the plan stop at its fill; automation fill, step, catch-up)',()=>{
  const fs=require('node:fs'),path=require('node:path'),src=f=>fs.readFileSync(path.join(__dirname,'..','electron',f),'utf8');const desk=src('agent-desk.cjs'),auto=src('automation.cjs');
  assert.equal((desk.match(/T\.create\([^;]*etp/g)??[]).length,2);assert.match(desk,/T\.rawLevel\(t,high,market,etp\)/);
  assert.match(auto,/T\.startFromFill\(o,\{[^}]*etp:this\.desk\.etp\(o\.symbol\)\}\)/);assert.match(auto,/T\.step\(o,quote,\{[^}]*etp:this\.desk\.etp\(o\.symbol\)\}\)/);assert.match(auto,/T\.catchUp\(fresh,bars,\{[^}]*etp:this\.desk\.etp\(fresh\.symbol\)\}\)/);
});

test('catchUp at app start: the armed ETF stop rises with no quote and no new high, with one Journal line, once',()=>{
  // Armed before the update with the stock steps; the app restarts the next morning, before the session opens.
  const t={...T.create({pct:null,atrMultiple:2,activateAt:null},{floor:37390,price:43170,atr:1094.5,now:now0,market:'KR'}),catchUpFrom:'2026-03-04',watchedDay:'2026-03-03'};
  const next=now0+86400000-3*3600000,r=T.catchUp(order(t),[],{now:next,from:now0,etp:true});
  assert.equal(r.patch.trail.level,40980);assert.equal(r.patch.trail.high,43170);
  assert.deepEqual(r.events,[{title:'Trailing stop level corrected · 100001',body:'Stop now 40,980, was 40,950: the ETF price step; the high 43,170 is unchanged.'}]);
  const o={...order(t),...r.patch},again=T.catchUp(o,[],{now:next+600000,from:next,etp:true});assert.equal(again.patch.trail.level,40980);assert.deepEqual(again.events,[],'not repeated');
  // A stock, or the stop of a new high: no correction line.
  assert.deepEqual(T.catchUp(order(t),[],{now:next,from:now0}).events,[]);
  assert.ok(!T.catchUp(order(t),[{date:'2026-03-04',high:44310}],{now:next+86400000,from:now0,etp:true}).events.some(e=>/corrected/.test(e.title)));
});
