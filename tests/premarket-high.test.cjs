// R6: a U.S. trailing stop's high comes from regular-session prices only. A catch-up uses completed U.S. days only (KIS's
// bar of the current day holds pre-market and after-hours prices); the day of a gap is due and applied at the first check
// on a later day; a trail armed with a price from outside the session starts at the first accepted quote, and a
// replacement keeps its carried high. Korea is unchanged (its daily bars are KRX's). Invented figures.
const test=require('node:test');const assert=require('node:assert/strict');const {DatabaseSync}=require('node:sqlite');
const T=require('../electron/trailing-stops.cjs');const {AgentDesk,COND_DEFAULTS}=require('../electron/agent-desk.cjs');const {regularOpen}=require('../electron/market-hours.cjs');
const SYM='NASD:TEST',ny=(day,hm)=>Date.parse(`${day}T${hm}:00-05:00`);// early March: New York is UTC-5
const order=t=>({id:'C-1',symbol:SYM,side:'Sell',purpose:'stop_loss',conditions:[{expr:`price("${SYM}")`,op:'<=',value:t.level}],trail:t});
// Armed Monday 2026-03-02 in the session at 100, 5% below the high.
const armed=()=>T.create({pct:5,atrMultiple:null,activateAt:null},{floor:90,price:100,now:ny('2026-03-02','10:00'),market:'US'});
const bars=[{date:'2026-03-03',high:105},{date:'2026-03-04',high:110}];

test('catch-up before the open, in the session and after the close: today\'s higher bar is ignored, yesterday\'s is used',()=>{
  for(const hm of ['08:00','11:00','18:00']){const r=T.catchUp(order(armed()),bars,{now:ny('2026-03-04',hm),from:ny('2026-03-03','10:00')});
    assert.equal(r.patch.trail.high,105,hm);assert.equal(r.patch.trail.level,99.75,hm);assert.deepEqual(r.patch.trail.catchUpDue,{day:'2026-03-04',retryAt:null},`${hm}: the day is due`);}
});

test('a gap on D: due on D, applied at the first check of the next day without a new gap, once',()=>{
  const first=T.catchUp(order(armed()),bars,{now:ny('2026-03-04','11:00'),from:ny('2026-03-03','10:00')}).patch;let o={...order(armed()),...first};
  assert.equal(T.due(o.trail,'US',ny('2026-03-04','23:59')),false,'not on the same day');assert.equal(T.due(o.trail,'US',ny('2026-03-05','00:01')),true);
  const next=T.catchUp(o,[...bars,{date:'2026-03-05',high:120}],{now:ny('2026-03-05','00:01'),from:null});
  assert.equal(next.patch.trail.high,110,'D\'s bar, now complete');assert.equal(next.patch.trail.level,104.5);assert.equal(next.patch.trail.catchUpDue,null,'cleared; a due run makes no day due');
  o={...o,...next.patch};assert.equal(T.due(o.trail,'US',ny('2026-03-06','11:00')),false,'not again');
  assert.ok(o.trail.level>=first.trail.level);
});

test('D\'s bar missing: retried after 5 minutes, dropped after 5 days; a restart while due still covers D',()=>{
  let t={...armed(),catchUpDue:{day:'2026-03-04',retryAt:null},watchedDay:'2026-03-04'};
  let r=T.catchUp(order(t),bars.slice(0,1),{now:ny('2026-03-05','09:00'),from:null});assert.deepEqual(r.patch.trail.catchUpDue,{day:'2026-03-04',retryAt:ny('2026-03-05','09:00')+T.RETRY_MS});
  t=r.patch.trail;assert.equal(T.due(t,'US',ny('2026-03-05','09:04')),false);assert.equal(T.due(t,'US',ny('2026-03-05','09:05')),true);
  assert.deepEqual(T.catchUp(order(t),bars.slice(0,1),{now:ny('2026-03-09','09:00'),from:null}).patch.trail.catchUpDue.day,'2026-03-04','kept on day 5');
  assert.equal(T.catchUp(order(t),bars.slice(0,1),{now:ny('2026-03-10','09:00'),from:null}).patch.trail.catchUpDue,null,'dropped after 5 days');
  // Restarted the next day: live tracking moved watchedDay on, the due day still starts the catch-up.
  const restarted={...armed(),watchedDay:'2026-03-05',catchUpDue:{day:'2026-03-04',retryAt:null}};assert.equal(T.catchUpStart(restarted),'2026-03-04');
  assert.equal(T.catchUp(order(restarted),bars,{now:ny('2026-03-06','08:00'),from:ny('2026-03-05','16:30')}).patch.trail.high,110);
  // The unavailable read keeps the due day and waits for its retry.
  const un=T.catchUp(order(restarted),null,{now:ny('2026-03-06','08:00'),from:null}).patch.trail;assert.equal(un.catchUpDue.retryAt,ny('2026-03-06','08:00')+T.RETRY_MS);
});

test('a weekend between: Friday\'s gap is applied on Saturday; Saturday is not made due',()=>{
  const weekday=d=>![0,6].includes(new Date(d+'T12:00:00Z').getUTCDay());
  const t={...armed(),watchedDay:'2026-03-06',catchUpDue:{day:'2026-03-06',retryAt:null}};
  const r=T.catchUp(order(t),[{date:'2026-03-06',high:112}],{now:ny('2026-03-07','10:00'),from:ny('2026-03-06','17:00'),exchangeDay:weekday});
  assert.equal(r.patch.trail.high,112);assert.equal(r.patch.trail.catchUpDue,null);
});

test('the arming day is never due; activateAt reached only by a pre-market high does not activate',()=>{
  const r=T.catchUp(order(armed()),[{date:'2026-03-02',high:130}],{now:ny('2026-03-02','18:00'),from:ny('2026-03-02','10:30')});
  assert.equal(r.patch.trail.catchUpDue,null);assert.equal(r.patch.trail.high,100);
  const waiting=T.create({pct:5,atrMultiple:null,activateAt:108},{floor:90,price:100,now:ny('2026-03-02','10:00'),market:'US'});
  const w=T.catchUp(order(waiting),bars,{now:ny('2026-03-04','08:00'),from:ny('2026-03-03','10:00')}).patch.trail;assert.equal(w.active,false);assert.equal(w.level,90);
});

test('Korea is unchanged: today\'s KRX bar is used at once and nothing is due',()=>{
  const kr=T.create({pct:5,atrMultiple:null,activateAt:null},{floor:9000,price:10000,now:Date.parse('2026-03-02T01:00:00Z'),market:'KR'});
  const o={id:'C-2',symbol:'100001',side:'Sell',purpose:'stop_loss',conditions:[{expr:'price("100001")',op:'<=',value:kr.level}],trail:kr};
  const r=T.catchUp(o,[{date:'2026-03-03',high:10500}],{now:Date.parse('2026-03-03T05:00:00Z'),from:Date.parse('2026-03-02T05:00:00Z')});
  assert.equal(r.patch.trail.high,10500);assert.equal('catchUpDue' in r.patch.trail,false);
});

const ON={...COND_DEFAULTS,conditionalOrders:true,trailingStops:true,conditionalMaxActive:5};
const STOP={action:'add',id:'',symbol:SYM,side:'Sell',quantity:4,limitPrice:null,conditions:[{expr:`price("${SYM}")`,op:'<=',value:90}],combine:'all',purpose:'stop_loss',expiresInHours:24,reason:'r',replaces:null,credit:null,trail:{pct:5,atrMultiple:null,activateAt:null}};
const regular=(market,t)=>regularOpen(market,t,new Set());
function desk(at){const d=new AgentDesk(new DatabaseSync(':memory:'),()=>at.now);return d;}
const arm=(d,args,quote)=>d.setOrder('us:a',{...STOP,...args},{config:ON,universe:[SYM],quotes:[{symbol:SYM,...quote}],positions:{[SYM]:{quantity:4}},regular});

test('arming with a pre-market or daytime quote: the trail starts at the first accepted quote; in the session, at the quote',()=>{
  const at={now:ny('2026-03-03','08:00')};let d=desk(at);
  const r=arm(d,{},{price:104,retrievedAt:at.now,venue:'regular'});assert.equal(r.status,'armed');let o=d.orders('us:a')[0];
  assert.equal(o.trail.startOnQuote,true);assert.equal(o.trail.active,false);assert.equal(o.trail.level,90);assert.equal(o.conditions[0].value,90);assert.match(T.armedText(o),/from the first regular-session price/);
  const s=T.step(o,{price:101,timestamp:ny('2026-03-03','09:31')},{now:ny('2026-03-03','09:31'),regular:t=>regular('US',t),memory:new Map()});assert.equal(s.patch.trail.active,true);assert.equal(s.patch.trail.high,101);assert.equal(s.patch.trail.level,95.95);
  // The daytime venue, at night: the same.
  at.now=ny('2026-03-02','23:00');d=desk(at);arm(d,{},{price:104,retrievedAt:at.now,venue:'daytime'});assert.equal(d.orders('us:a')[0].trail.startOnQuote,true);
  // In the session (a review's quote minutes old): the trail starts at it, as before.
  at.now=ny('2026-03-03','11:00');d=desk(at);arm(d,{},{price:104,retrievedAt:at.now-240000,venue:'regular'});o=d.orders('us:a')[0];assert.equal(o.trail.active,true);assert.equal(o.trail.high,104);assert.equal(o.trail.startOnQuote,undefined);
  // Without the session test (older callers) and in Korea: unchanged.
  at.now=ny('2026-03-03','08:00');d=desk(at);d.setOrder('us:a',STOP,{config:ON,universe:[SYM],quotes:[{symbol:SYM,price:104}],positions:{[SYM]:{quantity:4}}});assert.equal(d.orders('us:a')[0].trail.high,104);
});

test('replacing outside the session keeps the carried high and ignores the quote; in the session it takes the higher',()=>{
  const at={now:ny('2026-03-03','11:00')};const d=desk(at);arm(d,{},{price:100,retrievedAt:at.now,venue:'regular'});const first=d.orders('us:a')[0];assert.equal(first.trail.high,100);
  at.now=ny('2026-03-03','18:00');const r=arm(d,{replaces:first.id,conditions:[{expr:`price("${SYM}")`,op:'<=',value:92}]},{price:120,retrievedAt:at.now,venue:'regular'});assert.equal(r.status,'armed');
  const o=d.orders('us:a').find(x=>x.id===r.id);assert.equal(o.trail.high,100,'the after-hours 120 is not a high');assert.equal(o.trail.active,true);assert.equal(o.trail.startOnQuote,undefined);assert.equal(o.trail.level,95);
  at.now=ny('2026-03-04','11:00');const r2=arm(d,{replaces:o.id},{price:120,retrievedAt:at.now,venue:'regular'});assert.equal(d.orders('us:a').find(x=>x.id===r2.id).trail.high,120);
});

test('through the app loop: a gap after the close stores the completed day only; the next morning applies D without a new gap',async()=>{
  const {Automation}=require('../electron/automation.cjs');const {PaperEngine}=require('../electron/paper-engine.cjs');
  const db=new DatabaseSync(':memory:');const events=[];const a=new Automation(db,new PaperEngine(db,[{symbol:'005930',price:100,name:'F'}],()=>[]),{request:async()=>({})},(id,kind,title,body)=>events.push({title,body}));
  a.configure({scope:'kis',trailingStops:true,conditionalOrders:true});a.series={closes:()=>null,ensure:async()=>{}};a.marketQuotes=()=>[];a.usQuotes=[];const scope=a.watchScope();
  const {trail,...fixed}=STOP;a.desk.setOrder(scope,fixed,{config:{...a.config,conditionalOrders:true},universe:[SYM],quotes:[{symbol:SYM,price:100}]});
  const t=armed();a.desk.update(a.desk.orders(scope)[0],{trail:t,conditions:[{expr:`price("${SYM}")`,op:'<=',value:t.level}]});
  let answer=bars;a.dailyBars=async()=>answer;const row=()=>a.desk.orders(scope)[0];
  const D=ny('2026-03-04','18:00');a.trackTrailing(scope,D);await a.trailCatchChain;assert.equal(row().trail.high,105);assert.deepEqual(row().trail.catchUpDue,{day:'2026-03-04',retryAt:null});
  for(let s=5;s<=30;s+=5){a.trackTrailing(scope,D+s*1000);await a.trailCatchChain;}assert.equal(row().trail.high,105,'not before the day is over');
  // Ticks every 5 seconds through to the next New York day (no gap): the first check of 03-05 applies 03-04.
  const next=ny('2026-03-05','00:00');a.trailSeen.set(row().id,{stepAt:next-5000,acceptedAt:null,regularSince:null});a.trackTrailing(scope,next+1000);await a.trailCatchChain;
  assert.equal(row().trail.high,110);assert.equal(row().trail.level,104.5);assert.equal(row().trail.catchUpDue,null);
  let reads=0;a.dailyBars=async()=>{reads++;return answer;};for(let s=6;s<=60;s+=5){a.trackTrailing(scope,next+s*1000);await a.trailCatchChain;}assert.equal(reads,0,'once');
});

// ---- Review round 1 (A to G, I), through the app loop where it applies. Invented figures.
function loop(){const {Automation}=require('../electron/automation.cjs');const {PaperEngine}=require('../electron/paper-engine.cjs');
  const db=new DatabaseSync(':memory:');const events=[];const a=new Automation(db,new PaperEngine(db,[{symbol:'005930',price:100,name:'F'}],()=>[]),{request:async()=>({})},(i,k,title,body)=>events.push({title,body}));
  a.configure({scope:'kis',trailingStops:true,conditionalOrders:true});a.marketQuotes=()=>[];a.usQuotes=[];const at={now:0};a.desk.clock=()=>at.now;const scope=a.watchScope();
  const cache={v:null};a.series={closes:()=>cache.v?.value?.closes??null,cached:()=>cache.v,ensure:async()=>{}};const quote={v:null};a.watchQuotes=()=>quote.v?[quote.v]:[];
  let last=null;const arm=(now,q,args={})=>{at.now=now;const r=a.desk.setOrder(scope,{...STOP,expiresInHours:240,...args},{config:{...ON,conditionalMaxHours:240},universe:[SYM],quotes:[{symbol:SYM,retrievedAt:now,venue:'regular',...q}],positions:{[SYM]:{quantity:4}},regular:a.trailRegular(),lastClose:(s,n)=>a.trailLastClose(s,n)});if(r.id)last=r.id;return r;};
  const row=()=>a.desk.orders(scope).find(o=>o.id===last);
  const tick=async(now,price)=>{at.now=now;quote.v=price?{symbol:SYM,price,timestamp:now,venue:'regular'}:null;a.trackTrailing(scope,now);await a.trailCatchChain;};
  const steady=(now)=>a.trailSeen.set(row().id,{stepAt:now-5000,acceptedAt:null,regularSince:null});
  return {a,arm,row,tick,steady,cache,events,scope,at};}

test('A: armed outside the session, the high starts at the lower of the price and the last completed close',()=>{
  const read=ny('2026-03-03','07:00'),bars={at:read,value:{closes:[{date:'2026-03-02',close:101,high:103},{date:'2026-03-03',close:108,high:109}]}};
  const fresh=(c=bars)=>{const y=loop();y.cache.v=c;return y;};let x=fresh();
  x.arm(ny('2026-03-03','08:00'),{price:104});let t=x.row().trail;assert.equal(t.high,101,'pre-market 104 above the close 101: the close');assert.equal(t.startedFrom,'close');assert.equal(t.level,95.95);assert.equal(t.startOnQuote,undefined);
  x=fresh();x.arm(ny('2026-03-03','08:05'),{price:99});assert.equal(x.row().trail.high,99,'below the close: the price');
  // A price far below the close: the high is the price, so the stop is below it and does not fire at once.
  x=fresh();x.arm(ny('2026-03-03','08:10'),{price:60},{conditions:[{expr:`price("${SYM}")`,op:'<=',value:50}]});t=x.row().trail;assert.equal(t.high,60);assert.ok(t.level<60);
  // No close: the first accepted quote or completed day.
  x=fresh(null);x.arm(ny('2026-03-03','08:15'),{price:104});assert.equal(x.row().trail.startOnQuote,true);
  // A close from a bar read during its own day (unfinished then) is not used.
  x=fresh({at:ny('2026-03-02','15:00'),value:{closes:[{date:'2026-03-02',close:101,high:103}]}});x.arm(ny('2026-03-03','08:20'),{price:104});assert.equal(x.row().trail.startOnQuote,true);
});

test('I: a quote of the last 10 minutes of the session, or minutes old at arming, is a regular-session price',()=>{
  let x=loop();x.arm(ny('2026-03-02','15:52'),{price:104});assert.equal(x.row().trail.high,104);assert.equal(x.row().trail.startedFrom,'price');
  x=loop();x.arm(ny('2026-03-02','15:58'),{price:105,retrievedAt:ny('2026-03-02','15:45')});assert.equal(x.row().trail.high,105);
  x=loop();x.arm(ny('2026-03-02','16:05'),{price:106});assert.notEqual(x.row().trail.high,106,'after the close: not');
});

test('B: a trail waiting for its first price starts from completed days at a catch-up; the level never falls',async()=>{
  const x=loop();x.arm(ny('2026-03-07','12:00'),{price:104});assert.equal(x.row().trail.startOnQuote,true);await x.tick(ny('2026-03-07','12:01'));
  x.a.dailyBars=async()=>[{date:'2026-03-09',high:110},{date:'2026-03-10',high:112},{date:'2026-03-11',high:111}];x.a.trailSeen.clear();
  await x.tick(Date.parse('2026-03-11T18:00:00-04:00'));const t=x.row().trail;assert.equal(t.active,true);assert.equal(t.high,112,'not the unfinished 03-11');assert.equal(t.startOnQuote,undefined);assert.equal(t.level,106.4);
  assert.ok(x.events.some(e=>/Trailing stop caught up/.test(e.title)));
});

test('C: a replacement keeps the due day of the stop it replaces, so that day\'s high is not lost',async()=>{
  const x=loop();x.arm(ny('2026-03-02','10:00'),{price:100});x.a.dailyBars=async()=>[{date:'2026-03-03',high:112}];await x.tick(ny('2026-03-02','10:01'),100);
  x.a.trailSeen.clear();await x.tick(ny('2026-03-03','13:00'),105);assert.equal(x.row().trail.catchUpDue.day,'2026-03-03');
  const r=x.arm(ny('2026-03-03','14:00'),{price:105},{replaces:x.row().id,conditions:[{expr:`price("${SYM}")`,op:'<=',value:92}]});assert.equal(r.status,'armed');
  assert.deepEqual(x.row().trail.catchUpDue,{day:'2026-03-03',retryAt:null,carried:true});
  x.steady(ny('2026-03-04','00:01'));await x.tick(ny('2026-03-04','00:01'));assert.equal(x.row().trail.high,112);assert.equal(x.row().trail.level,106.4);assert.equal(x.row().trail.catchUpDue,null);
  // A different distance starts afresh: nothing carried.
  const y=loop();y.arm(ny('2026-03-02','10:00'),{price:100});y.a.dailyBars=async()=>[];y.a.trailSeen.clear();await y.tick(ny('2026-03-03','13:00'),100);
  y.arm(ny('2026-03-03','14:00'),{price:100},{replaces:y.row().id,trail:{pct:6,atrMultiple:null,activateAt:null}});assert.equal(y.row().trail.catchUpDue,undefined);
});

test('D: a stale research answer is not a read (the real ResearchService); the catch-up retries',async()=>{
  const T2=require('../electron/trailing-stops.cjs');const {ResearchService}=require('../electron/research-service.cjs');const clk={now:ny('2026-03-03','08:00')};let fail=false;
  const rs=new ResearchService({db:new DatabaseSync(':memory:'),master:null,kis:async()=>{if(fail)throw new Error('TIMEOUT');return {closes:[{date:'2026-03-03',high:120,close:104,open:1,low:1}]};},provider:null,clock:()=>clk.now});
  const x=loop();x.arm(ny('2026-03-02','10:00'),{price:100});x.a.dailyBars=async s=>T2.freshBars(await rs.source(s,'daily',true));
  await x.tick(clk.now);assert.equal(x.row().trail.high,100);assert.equal(x.row().trail.catchUpDue.day,'2026-03-03');
  fail=true;clk.now=ny('2026-03-04','00:01');x.steady(clk.now);await x.tick(clk.now);
  assert.equal(x.row().trail.high,100,'the cached pre-market 120 does not come back');assert.equal(x.row().trail.catchUp.status,'unavailable');assert.equal(x.row().trail.catchUpDue.day,'2026-03-03');
  fail=false;clk.now+=T2.RETRY_MS;x.steady(clk.now);await x.tick(clk.now);assert.equal(x.row().trail.catchUp.status,'done');
});

test('E: trailing switched off and on clears the due day; a day before catchUpFrom is not due unless carried',async()=>{
  const x=loop();x.arm(ny('2026-03-02','10:00'),{price:100});let reads=0;x.a.dailyBars=async()=>{reads++;return [{date:'2026-03-03',high:112}];};
  x.a.trailSeen.clear();await x.tick(ny('2026-03-03','13:00'));assert.equal(x.row().trail.catchUpDue.day,'2026-03-03');
  x.a.configure({...x.a.config,trailingStops:false});x.a.configure({...x.a.config,trailingStops:true});assert.equal(x.row().trail.catchUpDue,null);
  reads=0;for(let s=0;s<600;s+=5){x.steady(ny('2026-03-04','00:01')+s*1000);await x.tick(ny('2026-03-04','00:01')+s*1000);}assert.equal(reads,0);
  const t={...armed(),catchUpFrom:'2026-03-05',catchUpDue:{day:'2026-03-03',retryAt:null}};assert.equal(T.due(t,'US',ny('2026-03-06','10:00')),false);
  assert.equal(T.due({...t,catchUpDue:{...t.catchUpDue,carried:true}},'US',ny('2026-03-06','10:00')),true);
});

test('F: a second gap day while the first is still due: both days are applied, each once',async()=>{
  const x=loop();x.arm(ny('2026-03-02','10:00'),{price:100});let bars=[];x.a.dailyBars=async()=>bars;
  x.a.trailSeen.clear();await x.tick(ny('2026-03-03','13:00'));x.a.trailSeen.clear();await x.tick(ny('2026-03-04','11:00'));
  assert.equal(x.row().trail.catchUpDue.day,'2026-03-03');assert.equal(x.row().trail.catchUpDue.last,'2026-03-04');
  bars=[{date:'2026-03-03',high:105},{date:'2026-03-04',high:120}];const r=ny('2026-03-04','11:00')+T.RETRY_MS+1000;x.steady(r);await x.tick(r);
  assert.equal(x.row().trail.high,105,'03-03 applied; 03-04 not yet over');assert.deepEqual(x.row().trail.catchUpDue,{day:'2026-03-04',retryAt:null});
  x.steady(ny('2026-03-05','00:01'));await x.tick(ny('2026-03-05','00:01'));assert.equal(x.row().trail.high,120);assert.equal(x.row().trail.level,114);assert.equal(x.row().trail.catchUpDue,null);
});

test('G: while no regular-session price was seen, the review, the tool reply and position memory say the stop is the floor',()=>{
  const x=loop();const r=x.arm(ny('2026-03-02','08:00'),{price:104});assert.match(r.note,/No regular-session price of NASD:TEST seen yet: the stop is the floor until one is\./);
  const {armedView}=require('../electron/agent-desk.cjs');const v=armedView(x.row(),ON).trail;assert.equal(v.notStarted,'No regular-session price seen yet: the stop is the floor until one is.');assert.equal(v.high,null);
  const src=require('node:fs').readFileSync(require('node:path').join(__dirname,'..','electron','position-memory.cjs'),'utf8');assert.match(src,/the trail had not started; the floor applied/);
  const desk=require('node:fs').readFileSync(require('node:path').join(__dirname,'..','src','AgentDesk.tsx'),'utf8');assert.match(desk,/no regular-session price seen yet · stop \$\{num\(t\.level,us\)\}, the floor/);
});

// ---- Review round 2 (points 1 to 5), through the app loop. Invented figures; February 2026, New York UTC-5.
const bar=(date,high,close=high)=>({date,high,close,open:1,low:1});
function wired(){const x=loop();const {ResearchService}=require('../electron/research-service.cjs');const kis={bars:[],fail:false,reads:0};
  const rs=new ResearchService({db:new DatabaseSync(':memory:'),master:null,kis:async()=>{kis.reads++;if(kis.fail)throw new Error('TIMEOUT');return {closes:kis.bars};},provider:null,clock:()=>x.at.now});
  x.a.series={closes:s=>rs.cached(s,'daily')?.value?.closes??null,cached:s=>rs.cached(s,'daily'),ensure:(s,refresh=false)=>rs.source(s,'daily',refresh)};x.a.dailyBars=async s=>T.freshBars(await rs.source(s,'daily',true));
  const armW=async(now,q,args={})=>{x.at.now=now;await x.a.warmTrail(SYM);return x.arm(now,q,args);};
  return {...x,kis,armW};}
const realNow=Date.now;function at(t,f){Date.now=()=>t;try{return f();}finally{Date.now=realNow;}}

test('1: replacing a trail that has not started (activateAt) with the same spec keeps the due day',async()=>{
  const x=wired();x.kis.bars=[bar('2026-02-03',112)];x.arm(ny('2026-02-02','10:00'),{price:100},{trail:{pct:5,atrMultiple:null,activateAt:110}});
  x.a.trailSeen.clear();await x.tick(ny('2026-02-03','13:00'),105);
  x.arm(ny('2026-02-03','14:00'),{price:105},{replaces:x.row().id,trail:{pct:5,atrMultiple:null,activateAt:110},conditions:[{expr:`price("${SYM}")`,op:'<=',value:92}]});
  assert.equal(x.row().trail.active,false);assert.equal(x.row().trail.catchUpDue.carried,true);
  x.steady(ny('2026-02-04','00:01'));await x.tick(ny('2026-02-04','00:01'));assert.equal(x.row().trail.active,true);assert.equal(x.row().trail.high,112);assert.equal(x.row().trail.level,106.4);
});

test('2: armed 18:00 on a day that closed up: starts at the day before\'s close, then that day\'s close counts; the next open gaps down and it fires',async()=>{
  const x=wired();x.kis.bars=[bar('2026-02-02',101,100),bar('2026-02-03',111,110)];
  await at(ny('2026-02-03','18:00'),()=>x.armW(ny('2026-02-03','18:00'),{price:110}));let t=x.row().trail;assert.equal(t.high,100);assert.deepEqual(t.closeDue,{days:['2026-02-03'],cap:110,retryAt:null});
  x.steady(ny('2026-02-04','00:01'));await x.tick(ny('2026-02-04','00:01'));t=x.row().trail;assert.equal(t.high,110,'D\'s close, not its high 111');assert.equal(t.level,104.5);assert.equal(t.closeDue,null);
  assert.ok(x.events.some(e=>/Close 110\.00 on 02-03/.test(e.body)));assert.ok(99<=t.level,'an open at 99 fires');
  // The arming price below D's close caps it; D's high above both never counts.
  const y=wired();y.kis.bars=[bar('2026-02-02',101,100),bar('2026-02-03',130,110)];await at(ny('2026-02-03','18:00'),()=>y.armW(ny('2026-02-03','18:00'),{price:106}));
  y.steady(ny('2026-02-04','00:01'));await y.tick(ny('2026-02-04','00:01'));assert.equal(y.row().trail.high,106);
});

test('2: a changed distance outside the session starts at min(price, max(old high, last close))',()=>{
  const x=wired();x.a.series.cached=()=>({at:ny('2026-02-03','07:00'),value:{closes:[bar('2026-02-02',101,100)]}});
  x.arm(ny('2026-02-03','11:00'),{price:110});x.arm(ny('2026-02-03','18:00'),{price:109},{replaces:x.row().id,trail:{pct:6,atrMultiple:null,activateAt:null}});
  assert.equal(x.row().trail.high,109,'min(109, max(110, 100))');assert.equal(x.row().trail.startedFrom,'close');
});

test('2: an evening read cached from the day before is read again before arming; if that fails, both uncovered days count by their close',async()=>{
  const x=wired();x.kis.bars=[bar('2026-02-02',101,100),bar('2026-02-03',111,110)];x.at.now=ny('2026-02-03','22:00');await x.a.series.ensure(SYM);
  x.kis.reads=0;await at(ny('2026-02-04','03:00'),()=>x.armW(ny('2026-02-04','03:00'),{price:110}));assert.equal(x.kis.reads,1,'read fresh');let t=x.row().trail;
  assert.equal(t.high,110,'D is now complete: its close');assert.deepEqual(t.closeDue.days,['2026-02-04']);
  const y=wired();y.kis.bars=x.kis.bars;y.at.now=ny('2026-02-03','22:00');await y.a.series.ensure(SYM);y.kis.fail=true;
  await at(ny('2026-02-04','03:00'),()=>y.armW(ny('2026-02-04','03:00'),{price:110}));t=y.row().trail;assert.equal(t.high,100);assert.deepEqual(t.closeDue.days,['2026-02-03','2026-02-04']);
  // Armed on a weekend after a fresh read: no day is kept.
  const z=wired();z.kis.bars=[bar('2026-02-06',101,100)];await at(ny('2026-02-07','12:00'),()=>z.armW(ny('2026-02-07','12:00'),{price:104}));assert.equal(z.row().trail.closeDue,undefined);assert.equal(z.row().trail.high,100);
});

test('4: a gap read that fails marks its day due at once, so a replacement before the retry keeps it',async()=>{
  const x=wired();x.arm(ny('2026-02-02','10:00'),{price:100});x.kis.fail=true;x.a.trailSeen.clear();await x.tick(ny('2026-02-03','13:00'),105);
  assert.equal(x.row().trail.catchUp.status,'unavailable');assert.equal(x.row().trail.catchUpDue.day,'2026-02-03');
  x.arm(ny('2026-02-03','13:03'),{price:105},{replaces:x.row().id,conditions:[{expr:`price("${SYM}")`,op:'<=',value:92}]});assert.equal(x.row().trail.catchUpDue.carried,true);
  x.kis.fail=false;x.kis.bars=[bar('2026-02-03',112)];x.steady(ny('2026-02-04','00:01'));await x.tick(ny('2026-02-04','00:01'));assert.equal(x.row().trail.high,112);
});

test('5: with the first due day\'s bar there and a later one missing, the later day stays due',async()=>{
  const x=wired();x.arm(ny('2026-02-02','10:00'),{price:100});x.kis.bars=[];x.a.trailSeen.clear();await x.tick(ny('2026-02-03','13:00'));x.a.trailSeen.clear();await x.tick(ny('2026-02-04','11:00'));
  x.kis.bars=[bar('2026-02-03',105)];x.steady(ny('2026-02-05','00:01'));await x.tick(ny('2026-02-05','00:01'));assert.equal(x.row().trail.high,105);assert.equal(x.row().trail.catchUpDue.day,'2026-02-04');
  x.kis.bars=[bar('2026-02-03',105),bar('2026-02-04',120)];const r=ny('2026-02-05','00:01')+T.RETRY_MS;x.steady(r);await x.tick(r);assert.equal(x.row().trail.high,120);assert.equal(x.row().trail.catchUpDue,null);
});
