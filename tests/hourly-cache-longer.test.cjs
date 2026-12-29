// Design 4 (2026-12-29): the saved instructions kept with keep-alives between reviews more than an hour apart, while a market
// the app trades is open and only when that costs clearly less than writing them again. Gaps of an hour or less: as before
// (hourly-cache-b and -c). No request leaves the process.
const test=require('node:test'),assert=require('node:assert/strict');const {DatabaseSync}=require('node:sqlite');
const MIN=60000,HOUR=60*MIN,at=s=>Date.parse(s);
const OK={vendor:'anthropic',model:'claude-opus-5-6',usage:{inputTokens:24813,outputTokens:1,cachedTokens:24800,cacheWriteTokens:0,serviceTier:'standard'},stopReason:'max_tokens',cache:{read:24800,write:0,write5m:0,write1h:0}};
// A real Automation on a made-up clock: its own schedule and market hours; Korea's regular session is 09:00-15:30.
function rig({start,minutes=120,scope='kis',model='claude-opus-5-6',answer=async()=>OK}={}){
  const {Automation}=require('../electron/automation.cjs');const {PaperEngine}=require('../electron/paper-engine.cjs');const db=new DatabaseSync(':memory:');const real=Date.now;const r={now:at(start),sent:[],logs:[]};
  r.with=fn=>{Date.now=()=>r.now;try{return fn();}finally{Date.now=real;}};
  r.a=r.with(()=>{const a=new Automation(db,new PaperEngine(db,[{symbol:'990001',price:1,name:'F'}],()=>[]),{request:async(op,p)=>{if(op!=='keep-alive')throw new Error(op);r.sent.push([r.now,p]);return answer();}},(id,kind,title,body)=>r.logs.push({kind,title,body}));
    a.providerStatus.aiConnected=a.providerStatus.anthropicConnected=true;a.configure({provider:'openai',reasoningEffort:'medium'});Object.assign(a.config,{openaiModel:model,enabled:true,scope,intervalMinutes:minutes,autoReviewInterval:false,closedMarketReviews:'off',anthropicUnlimitedCalls:true,anthropicUnlimitedBudget:true});
    a.sessionArmed=true;a.watchScope=()=>'s:x';a.reviewDryRunMissing=()=>false;a.providerWaitFor=()=>0;return a;});
  // A review that starts now, as review() decides the mark and ends (its clocks), without its requests.
  r.review=()=>r.with(()=>{const a=r.a,most=a.keepAliveBound(r.now,model);a.noteKeepAlives('r',a.keepAliveEntry);const mark=a.cacheHourFor(r.now,model,most);a.keepAliveEntry=mark?{at:r.now,pings:0,lastPingAt:null,model,stamp:a.prefixStamp(),most}:null;a.cacheHourReview={ok:true};a.lastStart=a.lastRun=a.reviewStart=r.now;return most;});
  r.run=async(until,step=MIN)=>{while(r.now<until){r.now+=step;r.with(()=>a_tick(r.a,r.now));if(r.a.keepAliveBusy){Date.now=()=>r.now;try{while(r.a.keepAliveBusy)await new Promise(x=>setImmediate(x));}finally{Date.now=real;}}}};
  const a_tick=(a,now)=>a.keepAliveTick(now);r.db=db;return r;}
const gaps=r=>r.sent.map(([t],i)=>Math.round((t-(i?r.sent[i-1][0]:r.start))/MIN));

test('the bound: 12 keep-alives when a one-hour entry is alive, 5 when it is written new, for both trading models',()=>{
  const {Automation}=require('../electron/automation.cjs');
  for(const model of ['claude-opus-5-5','claude-opus-5-6']){const a=Object.create(Automation.prototype);a.config={enabled:true,scope:'kis',openaiModel:model,anthropicUnlimitedCalls:true};a.sessionArmed=true;a.emergencyState=()=>({active:false});a.hourMarkFor=()=>false;a.sessionOpen=()=>true;a.scoutMarkets=()=>['KR'];a.prefixStamp=()=>'s';
    let gap=0;const t=at('2026-12-16T01:00:00Z');a.reviewTimeFrom=()=>t+gap;a.cacheHourReview={ok:true};const real=Date.now;Date.now=()=>t;try{const entry={at:t-30*MIN,pings:0,lastPingAt:null,model,stamp:'s'};
    for(const [minutes,fresh,alive] of [[60,0,0],[61,5,12],[110,5,12],[111,5,12],[330,5,12],[331,0,12],[715,0,12],[716,0,0],[72*60,0,0]]){gap=minutes*MIN;a.keepAliveEntry=null;assert.equal(a.keepAliveBound(t,model),fresh,`${minutes} min, new`);a.keepAliveEntry=entry;assert.equal(a.keepAliveBound(t,model),alive,`${minutes} min, alive`);}
    gap=600*MIN;for(const over of [{stopped:'failed'},{at:t-59*MIN},{model:'other'},{stamp:'old'}]){a.keepAliveEntry={...entry,...over};assert.equal(a.keepAliveBound(t,model),0,'not alive: '+Object.keys(over));}
    a.keepAliveEntry={...entry,at:t-58*MIN};assert.equal(a.keepAliveBound(t,model),12);Date.now=()=>t+2*MIN;assert.equal(a.keepAliveBound(t,model),0,'the request leaves after its hour');Date.now=()=>t;
    a.cacheHourReview={};a.keepAliveEntry=entry;assert.equal(a.keepAliveBound(t,model),0,'no request of that review was answered');
    a.keepAliveEntry={...entry,at:t-300*MIN,lastPingAt:t-20*MIN,pings:5};assert.equal(a.keepAliveBound(t,model),12,'renewed by a keep-alive');assert.equal(a.keepAliveBound(t,'gpt-6-sol'),0,'OpenAI: never');
    a.sessionOpen=()=>false;assert.equal(a.keepAliveBound(t,model),0,'markets closed on the way');a.sessionOpen=()=>true;a.emergencyState=()=>({active:true});assert.equal(a.keepAliveBound(t,model),0);
    }finally{Date.now=real;}}
});
test('a three-hour interval in a session: keep-alives every 55 minutes to the next review; the first and one summary line are logged',async()=>{
  const r=rig({start:'2026-12-16T00:30:00Z',minutes:180});r.start=r.now;assert.equal(r.review(),5);
  r.with(()=>assert.equal(r.a.nextReviewAt(),r.start+180*MIN,'the review is where it was'));
  await r.run(r.start+179*MIN);assert.deepEqual(gaps(r),[55,55,55]);r.with(()=>assert.equal(r.a.nextReviewAt(),r.start+180*MIN));
  assert.equal(r.logs.filter(l=>l.title==='Kept the saved instructions for the next review').length,1,'the first only');
  r.now=r.start+180*MIN;assert.equal(r.review(),0,'closed at 15:30 before the next one, which is tomorrow');
  assert.deepEqual(r.logs.filter(l=>l.title==='Kept the saved instructions until this review').map(l=>l.body),['3 requests, about $0.015 in all.']);
  assert.equal(r.db.prepare('SELECT calls FROM ai_usage').get().calls,3,'each counted');r.db.close();
});
test('the estimate while a review runs counts from that review, not the one before, and leaves the kept answer alone',()=>{
  const r=rig({start:'2026-12-16T00:30:00Z',minutes:90});r.with(()=>{const a=r.a;a.lastStart=a.lastRun=a.reviewStart=r.now-90*MIN;const shown=a.nextReviewAt(),memo=a.nextReviewMemo;assert.ok(shown<=r.now+MIN,'due now');
    assert.equal(a.reviewTimeFrom({base:r.now,lastRun:r.now,reviewStart:r.now,keepMemo:false}),r.now+90*MIN);assert.equal(a.nextReviewMemo,memo);assert.equal(a.keepAliveBound(r.now),5);});r.db.close();
});
test('closed hours, a weekend: no one-hour lifetime and no keep-alive',async()=>{
  // Wednesday 14:00 and Friday 14:00 in Seoul; the next review is after the next open.
  for(const start of ['2026-12-16T05:00:00Z','2026-12-18T05:00:00Z']){const r=rig({start,minutes:120});assert.equal(r.review(),0);assert.equal(r.a.keepAliveEntry,null);await r.run(r.now+5*HOUR,5*MIN);assert.equal(r.sent.length,0);r.db.close();}
});
test('the real next review decides at each keep-alive: moved out of reach, none is sent; an early review starts again',async()=>{
  const r=rig({start:'2026-12-16T00:10:00Z',minutes:180});r.start=r.now;r.review();await r.run(r.start+56*MIN);assert.equal(r.sent.length,1);
  r.a.nextReviewAt=()=>r.start+20*HOUR;await r.run(r.start+100*MIN);assert.equal(r.sent.length,1);await r.run(r.start+117*MIN);assert.equal(r.sent.length,1);assert.equal(r.a.keepAliveEntry.stopped,'lapsed');r.db.close();
  const q=rig({start:'2026-12-16T00:10:00Z',minutes:150});q.start=q.now;q.review();await q.run(q.start+70*MIN);assert.equal(q.sent.length,1);assert.equal(q.review(),12,'an early review reads the living entry');assert.equal(q.a.keepAliveEntry.pings,0);await q.run(q.now+56*MIN);assert.equal(q.sent.length,2);q.db.close();
});
test('it stops on a changed setting, a failure, the budget, and at a fifth of the daily call cap',async()=>{
  {const r=rig({start:'2026-12-16T00:10:00Z',minutes:180});r.start=r.now;r.review();r.a.config.reasoningEffort='high';await r.run(r.start+56*MIN);assert.equal(r.sent.length,0);assert.equal(r.a.keepAliveEntry.stopped,'settings changed');r.db.close();}
  {const r=rig({start:'2026-12-16T00:10:00Z',minutes:180,answer:async()=>{throw new Error('KEEP_ALIVE_FAILED');}});r.start=r.now;r.review();await r.run(r.start+175*MIN);assert.equal(r.sent.length,1,'not tried again');r.db.close();}
  {const r=rig({start:'2026-12-16T00:10:00Z',minutes:180});r.start=r.now;r.review();r.a.budgetBlocked=()=>true;await r.run(r.start+58*MIN);assert.equal(r.sent.length,0);r.db.close();}
  {const r=rig({start:'2026-12-16T00:10:00Z',minutes:180});Object.assign(r.a.config,{anthropicUnlimitedCalls:false,anthropicCallsPerDay:14});assert.equal(r.review(),0,'three are needed, two allowed');r.a.config.anthropicCallsPerDay=15;assert.equal(r.review(),5);r.start=r.now;await r.run(r.start+179*MIN);assert.equal(r.sent.length,3);r.with(()=>assert.equal(r.a.keepAliveCallsLeft(),0));r.db.close();}
});
test('12 keep-alives in one gap, with an entry that can still be read',async()=>{
  const r=rig({start:'2026-12-16T00:10:00Z',minutes:700}),a=r.a;a.config.closedMarketReviews='keep';a.sessionOpen=()=>true;
  assert.equal(r.review(),0,'written new: 12 are too many');r.with(()=>{a.keepAliveEntry={at:r.now-30*MIN,pings:0,lastPingAt:null,model:'claude-opus-5-6',stamp:a.prefixStamp()};});
  r.start=r.now;assert.equal(r.review(),12);await r.run(r.start+699*MIN);assert.deepEqual(gaps(r),Array(12).fill(55));r.now=r.start+700*MIN;r.review();
  assert.deepEqual(r.logs.filter(l=>l.kind==='System').map(l=>[l.title,l.body]),[['Kept the saved instructions until this review','12 requests, about $0.060 in all.']]);r.db.close();
});
test('the fifth of the call cap counts the Seoul day: at midnight it starts again',()=>{
  const r=rig({start:'2026-12-16T14:58:00Z'}),a=r.a;Object.assign(a.config,{anthropicUnlimitedCalls:false,anthropicCallsPerDay:10});
  const row=(id,day,kind)=>r.db.prepare('INSERT INTO ai_calls (id,day,payload) VALUES (?,?,?)').run(id,day,JSON.stringify({kind}));row('a','2026-12-16','keep-alive');row('b','2026-12-16','keep-alive');row('c','2026-12-16','sectors');
  assert.equal(r.with(()=>a.keepAliveCallsLeft()),0);r.now=at('2026-12-16T15:01:00Z');assert.equal(r.with(()=>a.keepAliveCallsLeft()),2);r.db.close();
});
test('after a failed keep-alive: no one-hour lifetime for a longer gap; a gap within the hour as before',async()=>{
  const r=rig({start:'2026-12-16T00:10:00Z',minutes:120,answer:async()=>{throw new Error('KEEP_ALIVE_FAILED');}});assert.equal(r.review(),5);await r.run(r.now+56*MIN);assert.equal(r.a.keepAliveOff,'failed');
  assert.equal(r.review(),0);r.a.config.intervalMinutes=60;assert.equal(r.review(),2);r.db.close();
});
test('a chain that stopped before the review says so and why, never that the instructions were kept',async()=>{
  for(const [change,pings,body] of [[r=>{r.a.config.reasoningEffort='high';},1,'1 request, about $0.005 in all, then stopped: a setting changed. This review writes the instructions again.'],[r=>{r.now+=70*MIN;},2,'2 requests, about $0.010 in all, then stopped: more than an hour passed without one. This review writes the instructions again.']]){
    const r=rig({start:'2026-12-16T00:10:00Z',minutes:240});r.review();await r.run(r.now+pings*55*MIN+MIN);assert.equal(r.sent.length,pings);change(r);r.review();
    assert.deepEqual(r.logs.filter(l=>l.kind==='System').map(l=>[l.title,l.body]),[['Keeping the saved instructions stopped',body]]);r.db.close();}
});
test('a longer gap sends the same one-hour form a review within the hour sends; nothing new reaches Claude',()=>{
  const src=require('node:fs').readFileSync(require.resolve('../electron/automation.cjs'),'utf8');
  assert.equal(src.split('cacheHour:true').length-1,2,'the review and the dry run: one boolean, whatever the gap');assert.ok(!/most[^;]{0,40}options/.test(src.slice(src.indexOf('if(this.cacheHourReview?.id!==id)'),src.indexOf('keepPrefix:true'))),'the bound is not an option of the request');
});
