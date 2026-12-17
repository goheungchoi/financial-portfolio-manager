// Home's next review time (review interval, review 2 Part B, 2026-12-17): nextReviewAt is the time the tick really starts the
// next scheduled review, also when it crosses a market close, with an order wait, and with "off" or "pre-open". The real tick,
// the real market hours and deferForPendingOrder; review is stubbed. Each start is compared with the last time shown before it.
const test=require('node:test');const assert=require('node:assert/strict');const {DatabaseSync}=require('node:sqlite');
const at=s=>Date.parse(s);const PRE=require('../electron/market-hours.cjs').PRE_OPEN_MS;
const ORDER={id:'o1',side:'Buy',quantity:1,symbol:'990010',status:'Pending',market:'KR'};
function rig({scope,mode,start,normal=60,orders=[],range=null,ext=null,environment='mock',closedDays=null}){
  const {Automation}=require('../electron/automation.cjs');const {PaperEngine}=require('../electron/paper-engine.cjs');const db=new DatabaseSync(':memory:');
  const a=new Automation(db,new PaperEngine(db,[{symbol:'990010',price:100,name:'F'}],()=>[]),{request:async()=>({})},()=>{});
  a.config={...a.config,scope,closedMarketReviews:mode,autoReviewInterval:Boolean(range),intervalMinutes:normal,...(range?{intervalShortest:range[0],intervalLongest:range[1]}:{}),enabled:true,...(ext?{sessionKrNxt:true,sessionUsPre:true,sessionUsAfter:true,sessionUsDaytime:true}:{})};a.sessionArmed=true;a.live={getConnection:()=>({snapshot:{environment}})};if(closedDays)a.closedDays=new Set(closedDays);
  const r={a,now:start,starts:[],orders};a.watchScope=()=>scope+':acct';
  a.keepAliveTick=()=>{};a.sectorTick=()=>{};a.checkAiAlerts=()=>{};a.syncLearning=()=>{};a.learningLastRun=Infinity;a.reflections={tick:async()=>{}};a.digest={tick:()=>{}};a.scoutTick=()=>{};
  a.emergencyState=()=>({active:false,activeMarkets:[]});a.observeEmergency=()=>{};a.lossWaits=()=>{};a.schedulerStatus=()=>({label:'Monitoring'});a.lastDeskCheck=Infinity;a.lastScheduleObservation=Infinity;
  a.priceTrigger=()=>null;a.slowFactor=()=>1;a.pendingOrders=()=>r.orders;a.severalOpenNow=()=>false;a.applyFillBaselines=()=>{};a.trialRunning=()=>false;a.newsEvents={pending:()=>[]};
  const real=Date.now;Date.now=()=>r.now;try{a.restoreClock();a.lastStart=a.lastRun=a.reviewStart=r.now;a.reviewSessionKey=a.sessionKey(r.now);a.saveClock();}finally{Date.now=real;}
  // An AI choice made by the review at the start (a longer one ends at the next open in scope, as in the tool's path).
  r.choose=minutes=>{const real=Date.now;Date.now=()=>r.now;try{return a.reviewInterval.set(a.watchScope(),{minutes,reason:'x'},a.config,{heldMoves:[{symbol:'990010',changePct:-5}],nextOpenAt:a.nextRegularOpen(r.now),lastStart:a.reviewStart});}finally{Date.now=real;}};a.reviewInterval.clock=()=>r.now;
  a.review=async trigger=>{r.starts.push([trigger,r.now]);a.lastStart=a.lastRun=a.reviewStart=r.now;a.reviewSessionKey=a.sessionKey(r.now);a.saveClock();};
  // Every step records the time shown; afterwards each must be the start that followed it (within one step).
  r.run=(hours,{step=300000,until}={})=>{const real=Date.now;Date.now=()=>r.now;const shown=[];try{const end=r.now+hours*3600000;
    while(r.now<end&&!(until&&r.starts.length>=until)){shown.push([r.now,a.nextReviewAt()]);r.now+=step;a.tick();}}finally{Date.now=real;}
    for(const [t,s] of shown){const next=r.starts.find(([,x])=>x>t);if(!next)continue;assert.ok(s<=next[1]&&next[1]-s<step,`at ${new Date(t).toISOString()} Home shows ${new Date(s).toISOString()}; the ${next[0]} starts ${new Date(next[1]).toISOString()}`);}
    return r.starts.map(([k,t])=>[k,new Date(t).toISOString()]);};
  return r;}
// 2026-12-17 is a Thursday. Korea 09:00-15:30 KST (00:00-06:30Z); the U.S. 09:30-16:00 New York (14:30-21:00Z in December).
test('Korea: a review due after the close is shown at the next open ("off"), or the pre-open review ("pre-open")',()=>{
  assert.deepEqual(rig({scope:'kis',mode:'off',start:at('2026-12-17T06:00:00Z')}).run(20,{until:1}),[['Scheduled review','2026-12-18T00:00:00.000Z']]);
  assert.deepEqual(rig({scope:'kis',mode:'pre-open',start:at('2026-12-17T06:00:00Z')}).run(20,{until:2}),[['Pre-open review',new Date(at('2026-12-18T00:00:00Z')-PRE).toISOString()],['Scheduled review',new Date(at('2026-12-18T00:00:00Z')-PRE+3600000).toISOString()]]);
});
test('Korea, "off": an interval or an order wait that ends after the open gives the later time',()=>{
  assert.deepEqual(rig({scope:'kis',mode:'off',start:at('2026-12-17T23:30:00Z'),normal:240}).run(6,{until:1}),[['Scheduled review','2026-12-18T03:30:00.000Z']]);
  // An order wait set by a review while closed is released at the open (the open markets changed).
  assert.deepEqual(rig({scope:'kis',mode:'off',start:at('2026-12-17T23:00:00Z'),orders:[ORDER]}).run(3,{until:1}),[['Scheduled review','2026-12-18T00:00:00.000Z']]);
  // A wait set during the session runs past the close: the open of the next day.
  assert.deepEqual(rig({scope:'kis',mode:'off',start:at('2026-12-17T05:30:00Z'),orders:[ORDER]}).run(20,{until:1}),[['Scheduled review','2026-12-18T00:00:00.000Z']]);
});
test('the U.S. and both markets, with "off" and "pre-open"',()=>{
  assert.deepEqual(rig({scope:'us',mode:'off',start:at('2026-12-17T20:30:00Z')}).run(20,{until:1}),[['Scheduled review','2026-12-18T14:30:00.000Z']]);
  const us=rig({scope:'us',mode:'pre-open',start:at('2026-12-17T20:30:00Z')}).run(20,{until:2});assert.equal(us[0][0],'Pre-open review');assert.equal(us[1][1],new Date(at('2026-12-18T14:30:00Z')-PRE+3600000).toISOString());
  // Both: after the Korean close the U.S. session is next.
  assert.deepEqual(rig({scope:'both',mode:'off',start:at('2026-12-17T06:00:00Z')}).run(20,{until:1}),[['Scheduled review','2026-12-17T14:30:00.000Z']]);
  const both=rig({scope:'both',mode:'pre-open',start:at('2026-12-17T06:00:00Z')}).run(20,{until:3});assert.equal(both[0][0],'Pre-open review');
  // "keep": as before, the interval alone.
  assert.deepEqual(rig({scope:'kis',mode:'keep',start:at('2026-12-17T06:00:00Z')}).run(2,{until:1}),[['Scheduled review','2026-12-17T07:00:00.000Z']]);
});
test('the status line and the Start message name the time the review really runs',()=>{
  const {Automation}=require('../electron/automation.cjs');
  // "pre-open", the pre-open review has run: the status names the scheduled review after the open.
  const r=rig({scope:'kis',mode:'pre-open',start:at('2026-12-17T06:00:00Z')});r.run(20,{until:1});assert.equal(r.starts[0][0],'Pre-open review');
  const real=Date.now;Date.now=()=>r.now;try{r.a.schedulerStatus=Automation.prototype.schedulerStatus;const s=r.a.schedulerStatus();
    assert.equal(s.label,'Monitoring',JSON.stringify(s));assert.match(s.detail,/^Markets closed; the pre-open review has run\. Next review Fri 09:50 KST, after the Korean open\.$/);}finally{Date.now=real;}
  // "off", a review at 08:30 KST with Normal 240: Start says the first review runs after the open, at 12:30.
  const o=rig({scope:'kis',mode:'off',start:at('2026-12-17T23:30:00Z'),normal:240});const L=require('../electron/auto-launch.cjs');
  Date.now=()=>o.now;try{assert.equal(L.startMessage(o.a),'Auto trading started. Markets are closed; the first review runs after the open, at 12:30 KST.');}finally{Date.now=real;}
});

// The reviewer's cases (partB-cases.md, round 2 findings 2 and 3), with the real tick as the reference.
test('the reviewer\'s cases: AI choices across a close, "pre-open" with both markets, an order wait after a restart',()=>{
  // "off", Korea, Normal 10, a longer choice of 464 at 11:05 KST: shown 18:49 before; the review runs at the next open.
  let r=rig({scope:'kis',mode:'off',start:at('2026-12-17T02:05:00Z'),normal:10,range:[5,1440]});assert.equal(r.choose(464).status,'saved');
  assert.deepEqual(r.run(24,{until:1}),[['Scheduled review','2026-12-18T00:00:00.000Z']]);
  // "pre-open", both markets, a longer choice ending at the U.S. open (23:30 KST): the pre-open review at 23:20 comes first.
  r=rig({scope:'both',mode:'pre-open',start:at('2026-12-17T06:00:00Z'),normal:60,range:[5,1440]});assert.equal(r.choose(1440).status,'saved');
  assert.deepEqual(r.run(12,{until:1}),[['Pre-open review',new Date(at('2026-12-17T14:30:00Z')-PRE).toISOString()]]);
  // "pre-open", both markets, a choice of 227 at 13:40 KST: due 17:27 in closed hours; the pre-open review at 23:20.
  r=rig({scope:'both',mode:'pre-open',start:at('2026-12-17T04:40:00Z'),normal:60,range:[5,1440]});assert.equal(r.choose(227).status,'saved');
  assert.deepEqual(r.run(12,{until:1}),[['Pre-open review',new Date(at('2026-12-17T14:30:00Z')-PRE).toISOString()]]);
  // The same with no AI choice (the formula as before): 14:40 KST was shown while Korea was open.
  r=rig({scope:'both',mode:'pre-open',start:at('2026-12-17T05:40:00Z')});assert.deepEqual(r.run(12,{until:1}),[['Pre-open review',new Date(at('2026-12-17T14:30:00Z')-PRE).toISOString()]]);
  // "off", Korea, an order wait past the open: a review at 08:00 KST, then a restart (the review's open markets are not kept),
  // so the wait holds until 10:00 KST.
  r=rig({scope:'kis',mode:'off',start:at('2026-12-17T23:00:00Z'),orders:[ORDER]});r.a.reviewSessionKey=undefined;
  assert.deepEqual(r.run(4,{until:1}),[['Scheduled review','2026-12-18T01:00:00.000Z']]);
});

// Part B review 1.
test('item 4: with "pre-open", the other market\'s pre-open review when one market\'s has run and none is open yet',()=>{
  // Both, Normal 1000, 08:50 KST: Korea's pre-open review has just run; Korea opens and closes without a review; the U.S. one at 23:20.
  const r=rig({scope:'both',mode:'pre-open',start:at('2026-12-17T23:50:00Z'),normal:1000});r.a.preOpenKey='KR:'+at('2026-12-18T00:00:00Z');r.a.saveClock();
  assert.deepEqual(r.run(16,{until:1}),[['Pre-open review',new Date(at('2026-12-18T14:30:00Z')-PRE).toISOString()]]);
});
test('item 3: no open within a week shows the interval time, not nothing',()=>{
  const days=[];for(let d=Date.parse('2026-12-18');d<Date.parse('2026-12-31');d+=86400000)days.push(new Date(d).toISOString().slice(0,10));
  const r=rig({scope:'kis',mode:'off',start:at('2026-12-17T06:00:00Z'),closedDays:days});const real=Date.now;Date.now=()=>r.now;try{assert.equal(r.a.nextReviewAt(),r.now+3600000);}finally{Date.now=real;}
});
test('item 2: the answer is kept at most a minute, dropped when the clock goes back, and the environment is in its key',()=>{
  const r=rig({scope:'kis',mode:'off',start:at('2026-12-17T06:00:00Z')});let clocks=0;const made=r.a.marketClock.bind(r.a);r.a.marketClock=o=>{clocks++;return made(o);};
  const real=Date.now;Date.now=()=>r.now;try{const first=r.a.nextReviewAt();r.now+=30000;assert.equal(r.a.nextReviewAt(),first);assert.equal(clocks,1,'kept within the minute');
    r.now+=31000;r.a.nextReviewAt();assert.equal(clocks,2,'worked out again after a minute');
    r.now-=5000;r.a.nextReviewAt();assert.equal(clocks,3,'the clock went back');
    r.a.live={getConnection:()=>({snapshot:{environment:'live'}})};r.a.nextReviewAt();assert.equal(clocks,4,'the environment changed');}finally{Date.now=real;}
});
test('item 1: one calculation reads no marketHours, and each market and day once',()=>{
  const {Automation}=require('../electron/automation.cjs');const orig=Automation.prototype.marketHours;let calls=0;Automation.prototype.marketHours=function(...x){calls++;return orig.apply(this,x);};
  try{const r=rig({scope:'both',mode:'pre-open',start:at('2026-12-18T23:30:00Z'),normal:1440,ext:true,environment:'live'});let reads=0;const made=r.a.marketClock.bind(r.a);r.a.marketClock=o=>{const c=made(o);r.clock=c;return c;};
    const real=Date.now;Date.now=()=>r.now;try{calls=0;const t0=performance.now();const at=r.a.nextReviewAt();r.ms=performance.now()-t0;reads=r.clock.reads();assert.ok(at>r.now);}finally{Date.now=real;}
    assert.equal(calls,0,'no marketHours read');assert.ok(reads<=20,'rows read: '+reads);}finally{Automation.prototype.marketHours=orig;}
});
test('extended sessions over a weekend: the time shown is when the tick starts the review',()=>{
  // Both, every extended session on, a live account, "off": a review in the U.S. after-market on Friday evening.
  const r=rig({scope:'both',mode:'off',start:at('2026-12-19T00:30:00Z'),ext:true,environment:'live'});const got=r.run(60,{until:1,step:1800000});assert.equal(got.length,1);assert.ok(Date.parse(got[0][1])>at('2026-12-20T00:00:00Z'),got[0][1]);
});
test('item 5: the status line with "off" names a review later than the open',()=>{
  const {Automation}=require('../electron/automation.cjs');const r=rig({scope:'kis',mode:'off',start:at('2026-12-17T23:30:00Z'),normal:240});
  const real=Date.now;Date.now=()=>r.now;try{r.a.schedulerStatus=Automation.prototype.schedulerStatus;assert.equal(r.a.schedulerStatus().detail,'Markets closed. Next review Fri 12:30 KST, after the Korean open.');}finally{Date.now=real;}
});
