// The early retry after a size failure (2027-01-01): one try 10 minutes after a review was refused before anything was sent,
// only when its inputs changed, at most one per interval, never moving the schedule when it is skipped or refused again.
// Paper account, fake provider, a moved Date.now. No AI call, no broker.
const test=require('node:test');const assert=require('node:assert/strict');const {DatabaseSync}=require('node:sqlite');
const {Automation}=require('../electron/automation.cjs');const {PaperEngine}=require('../electron/paper-engine.cjs');
const RC=require('../electron/review-context.cjs'),SR=require('../electron/size-retry.cjs');
const MIN=60000,realNow=Date.now,realShape=RC.shape;let now=realNow(),tooLarge=false;
// The request does not fit: the real shaping with a limit nothing fits.
test.beforeEach(()=>{now=realNow();Date.now=()=>now;tooLarge=true;RC.shape=(c,o)=>realShape(c,tooLarge?{...o,limit:10,refuse:10}:o);});
test.afterEach(()=>{Date.now=realNow;RC.shape=realShape;});
const settle=async a=>{await new Promise(r=>setTimeout(r,20));while(a.busy)await new Promise(r=>setImmediate(r));};
function fixture({interval=120,failAt=null}={}){
  const db=new DatabaseSync(':memory:');const paper=new PaperEngine(db,[{symbol:'990001',name:'F',price:50000}],()=>[{symbol:'990001',price:50000,sequence:1,timestamp:Date.now(),volume:10,stale:false}]);
  paper.saveAccount({...paper.account(),paused:false});const calls=[],logs=[];
  const provider={request:async op=>{if(op==='decision'){calls.push(now);if(failAt)throw new Error(failAt);}return {provider:'openai',decision:{action:'Hold',symbol:'',quantity:0,explanation:'x'}};}};
  const a=new Automation(db,paper,provider,(id,who,title,body)=>logs.push([title,body]));a.providerStatus.aiConnected=true;a.notify=()=>{};
  a.configure({provider:'openai',intervalMinutes:interval,closedMarketReviews:'keep',skipUnchanged:false});a.marketHours=()=>({open:true,markets:[],preOpen:null,next:null});a.config.enabled=true;a.sessionArmed=true;
  a.reviewsSeen=0;const review=a.review.bind(a);a.review=(...x)=>{a.reviewsSeen++;return review(...x);};
  // New guidelines change the inputs' hash.
  a.change=()=>{a.config.guidelines='Invented guideline '+now;};
  return {db,a,calls,logs,titles:t=>logs.filter(l=>l[0]===t)};}
const at=async(a,t)=>{now=t;a.tick();await settle(a);};
const fail=async a=>{tooLarge=true;const t=now;await assert.rejects(a.review('Scheduled review'));assert.match(a.lastError,/^CONTEXT_/);a.reviewsSeen=0;return t;};

test('changed inputs: one try after 10 minutes; if it fits it is a normal review and the interval counts from it',async()=>{
  const {db,a,calls}=fixture();try{const t=await fail(a);assert.equal(calls.length,0);assert.equal(a.failedInput.unsent,true);
    assert.equal(a.nextReviewAt(),t+10*MIN,'Home shows it');a.change();tooLarge=false;
    await at(a,t+10*MIN-1000);assert.equal(a.reviewsSeen,0,'not before');await at(a,t+10*MIN);assert.equal(a.reviewsSeen,1);assert.equal(calls.length,1);
    assert.equal(a.failedInput,null);assert.equal(a.lastStart,t+10*MIN);assert.equal(a.nextReviewAt(),t+130*MIN);}finally{db.close();}});

test('the same inputs: skipped, nothing built or sent, the schedule unchanged, and not tried again',async()=>{
  const {db,a,calls,titles}=fixture();try{const t=await fail(a),start=a.reviewStart;tooLarge=false;
    await at(a,t+10*MIN);assert.equal(a.reviewsSeen,1);assert.equal(calls.length,0);assert.equal(titles('Review size').length,1,'the request was not built again');
    assert.match(titles('Early retry · nothing to do')[0][1],/Nothing in the inputs changed/);assert.equal(titles('Review skipped · same inputs as a failed review').length,0);assert.equal(a.failedInput.skipped,undefined);
    assert.equal(a.lastStart,t);assert.equal(a.reviewStart,start);assert.equal(a.nextReviewAt(),t+120*MIN);
    a.change();for(const m of [11,20,40,119])await at(a,t+m*MIN);assert.equal(a.reviewsSeen,1,'one per interval, changed or not');
    await at(a,t+120*MIN);assert.equal(a.reviewsSeen,2,'the scheduled one on time');assert.equal(calls.length,1);}finally{db.close();}});

test('refused again: nothing sent, no second early retry, the schedule and the failure streak unchanged; the next interval may have one',async()=>{
  const {db,a,calls,titles}=fixture();try{a.configure({maxConsecutiveFailures:2});a.config.enabled=true;a.sessionArmed=true;const t=await fail(a);assert.equal(a.guardrails.failureStreak,1);
    a.change();await at(a,t+10*MIN);assert.equal(a.reviewsSeen,1);assert.equal(titles('Review size').length,2,'built again');assert.equal(calls.length,0);
    assert.equal(a.guardrails.failureStreak,1);assert.equal(a.config.enabled,true,'two failures in a row would have stopped it');assert.match(titles('Review failed').at(-1)[1],/This was the early retry; nothing was sent/);
    assert.equal(a.nextReviewAt(),t+120*MIN);assert.equal(a.failedInput.at,t,'the first failure stands');
    a.change();for(const m of [20,40,119])await at(a,t+m*MIN);assert.equal(a.reviewsSeen,1);
    a.config.maxConsecutiveFailures=0;await at(a,t+120*MIN);assert.equal(a.reviewsSeen,2);assert.equal(a.guardrails.failureStreak,2,'the scheduled one counts');
    a.change();await at(a,t+130*MIN);assert.equal(a.reviewsSeen,3,'its own early retry');assert.equal(calls.length,0);}finally{db.close();}});

test('no early retry: a failure after a request was sent, another kind of failure, an interval that comes first, auto trading off',async()=>{
  for(const code of ['CONTINUATION_OVER_BUDGET','AI_CONTEXT_LIMIT','AI_REQUEST_FAILED']){const {db,a,calls}=fixture({failAt:code});try{tooLarge=false;const t=now;await assert.rejects(a.review('Scheduled review'));const sent=calls.length;assert.ok(sent>=1);a.reviewsSeen=0;const failed=a.lastRun;
    a.change();await at(a,t+10*MIN);await at(a,t+30*MIN);assert.equal(a.reviewsSeen,0,code);assert.equal(calls.length,sent);assert.equal(a.nextReviewAt(),failed+120*MIN);}finally{db.close();}}
  for(const interval of [5,10]){const {db,a}=fixture({interval});try{const t=await fail(a);assert.equal(a.earlyRetryAt(),null);assert.equal(a.nextReviewAt(),t+interval*MIN);}finally{db.close();}}
  {const {db,a}=fixture();try{const t=await fail(a);a.config.enabled=false;a.change();await at(a,t+10*MIN);assert.equal(a.reviewsSeen,0);}finally{db.close();}}
});

test('it waits for a closed market, a pending order and the provider, and Home shows that time',async()=>{
  const wait=async(set,clear,until)=>{const {db,a}=fixture();try{const t=await fail(a);a.change();tooLarge=false;set(a,t);assert.equal(a.nextReviewAt(),t+until*MIN);
    await at(a,t+10*MIN);assert.equal(a.reviewsSeen,0);clear(a,t);await at(a,t+until*MIN);assert.equal(a.reviewsSeen,1);}finally{db.close();}};
  await wait((a,t)=>{a.config.closedMarketReviews='off';a.marketHours=(x=Date.now())=>x<t+25*MIN?{open:false,markets:[],preOpen:null,next:{market:'KR',at:t+25*MIN}}:{open:true,markets:[],preOpen:null,next:null};},()=>{},25);
  await wait((a,t)=>{a.deferForPendingOrder=(x=Date.now())=>x<t+40*MIN?{orders:[{id:'o1',side:'Buy',quantity:1,symbol:'990001',status:'Accepted'}],until:t+40*MIN}:null;},()=>{},40);
  await wait((a,t)=>{a.providerWaitFor=()=>Date.now()<t+15*MIN?t+15*MIN:0;},()=>{},15);
});

// F1 (the independent review): interval 120, stop after 2 failures in a row, and the early retry fails on something else.
const before={'a KIS data error':a=>{a.assembleReviewContext=async()=>{throw new Error('INCOMPLETE_BALANCE');};},
  'settings changed':a=>{a.staleReason=()=>'settings';},'the daily AI limit':a=>{a.reserveCall=()=>{throw new Error('AI_BUDGET_EXHAUSTED');};}};
for(const [name,set] of Object.entries(before))test('an early retry that fails before a request was sent never counts or moves the clock: '+name,async()=>{
  const {db,a,calls,titles}=fixture();try{const t=await fail(a);a.config.maxConsecutiveFailures=2;const clock=[a.lastRun,a.lastStart,a.reviewStart,a.reviewSessionKey],first=a.failedInput.state;a.change();tooLarge=false;a.sessionKey=()=>'another session';set(a);
    await at(a,t+10*MIN);assert.equal(a.reviewsSeen,1);assert.equal(calls.length,0);assert.equal(titles('Review failed').length,2);
    assert.equal(a.guardrails.failureStreak,1);assert.equal(a.config.enabled,true);assert.deepEqual([a.lastRun,a.lastStart,a.reviewStart,a.reviewSessionKey],clock);
    assert.equal(a.failedInput.state,first);assert.equal(a.lastErrorAt,t+10*MIN);assert.equal(a.nextReviewAt(),t+120*MIN);}finally{db.close();}});
test('an early retry that fails after a request was sent counts as today',async()=>{
  const {db,a,calls}=fixture({failAt:'AI_MODEL_UNAVAILABLE'});try{const t=await fail(a);a.config.maxConsecutiveFailures=2;a.change();tooLarge=false;
    await at(a,t+10*MIN);assert.ok(calls.length>=1);assert.equal(a.guardrails.failureStreak,2);assert.equal(a.config.enabled,false,'the second failure in a row stops it');assert.equal(a.lastStart,t+10*MIN);}finally{db.close();}});

test('refused at entry: tried once, not at every tick',async()=>{
  const {db,a}=fixture();try{const t=await fail(a);a.change();a.review=async()=>{a.reviewsSeen++;throw new Error('CLAUDE_TRADING_BLOCKED');};
    for(let s=0;s<=300;s+=5)await at(a,t+10*MIN+s*1000);assert.equal(a.reviewsSeen,1);assert.equal(a.nextReviewAt(),t+120*MIN);}finally{db.close();}});

test('skipped by the unchanged check or the review gate: one plain line, no saving or gate record',async()=>{
  for(const config of [{skipUnchanged:true,reviewGate:'off'},{skipUnchanged:false,reviewGate:'on'}]){const {db,a,calls,logs,titles}=fixture();try{
    tooLarge=false;await a.review('User request');const sent=calls.length;now+=2*MIN;const t=await fail(a);a.configure(config);a.config.enabled=true;a.sessionArmed=true;const saved=[];a.recordSaving=k=>saved.push(k);
    const rows=()=>db.prepare('SELECT COUNT(*) n FROM review_gate_log').get().n,was=rows();tooLarge=false;await at(a,t+10*MIN);
    assert.equal(a.reviewsSeen,1);assert.equal(calls.length,sent);assert.deepEqual(saved,[]);assert.equal(rows(),was);assert.equal(titles('Early retry · nothing to do').length,1);assert.match(titles('Early retry · nothing to do')[0][1],/since the last/);
    assert.equal(logs.filter(l=>l[0].startsWith('Review skipped')).length,0);assert.equal(a.nextReviewAt(),t+120*MIN);}finally{db.close();}}});

test('a refused early retry keeps the first failure as the price baseline: a move split across it still counts',async()=>{
  const {db,a}=fixture();try{const t=await fail(a),q=a.failedInput.state;q.quotes={...(q.quotes??{}),'990001':{price:100}};a.change();await at(a,t+10*MIN);assert.equal(a.failedInput.state,q);assert.equal(a.failedInput.earlyTried,true);
    // 2% before the retry and 2% after it: past the 3% trigger from the first failure, not from the retry.
    assert.equal(SR.priceTriggerMoved(a.failedInput,{kind:'move',symbol:'990001',price:104.04},{tolerance:3}),true);assert.equal(SR.priceTriggerMoved(a.failedInput,{kind:'move',symbol:'990001',price:102},{tolerance:3}),false);}finally{db.close();}});

test('time alone is no reason for an early retry',()=>{
  assert.equal(SR.earlyVerdict({at:now,exact:'a'},{exact:'a'},{retry:true,why:'31 minutes since'}).retry,false);
  assert.equal(SR.earlyVerdict({at:now,exact:'a'},{exact:'a'},{retry:true,why:'x',kinds:['price']}).retry,true);
});

// Round 3 (2027-01-02), F1: only the AI's own review gets an early retry.
test('another decision maker or trading model ends the waiting early retry; the next review comes as scheduled',async()=>{
  for(const back of [false,true]){const {db,a,calls}=fixture();try{const t=await fail(a);assert.equal(a.nextReviewAt(),t+10*MIN);
    a.configure({provider:'local'});if(back)a.configure({provider:'openai'});a.change();tooLarge=false;
    assert.equal(a.earlyRetryAt(),null);assert.equal(a.nextReviewAt(),t+120*MIN);for(const m of [10,11,40,119])await at(a,t+m*MIN);assert.equal(a.reviewsSeen,0);assert.equal(calls.length,0);
    await at(a,t+120*MIN);assert.equal(a.reviewsSeen,1);}finally{db.close();}}
  {const {db,a}=fixture();try{const t=await fail(a);a.configure({openaiModel:a.config.openaiModel==='gpt-6-luna'?'gpt-6-sol':'gpt-6-luna'});assert.equal(a.nextReviewAt(),t+120*MIN);}finally{db.close();}}
  {const {db,a}=fixture();try{const t=await fail(a);a.configure({guidelines:'Invented'});assert.equal(a.nextReviewAt(),t+10*MIN,'another setting keeps it');}finally{db.close();}}
  // Changed while the failing review still ran: the failure belongs to the earlier choice.
  {const {db,a}=fixture();try{const real=RC.shape;RC.shape=(...x)=>{a.config={...a.config,provider:'local'};return real(...x);};await assert.rejects(a.review('Scheduled review'));assert.match(a.lastError,/^CONTEXT_/);assert.equal(a.failedInput.unsent,false);}finally{db.close();}}
});

test('an early retry that fails after a decision counts, also when no AI request was sent',async()=>{
  const {db,a,calls,titles}=fixture();try{const t=await fail(a);a.change();const build=a.assembleReviewContext.bind(a);a.assembleReviewContext=async x=>{const r=await build(x);a.config.provider='local';return r;};
    const log=a.log.bind(a);a.log=(id,who,title,body)=>{if(title==='Decision')throw new Error('INVENTED');return log(id,who,title,body);};
    await at(a,t+10*MIN);assert.equal(a.reviewsSeen,1);assert.equal(calls.length,0);assert.equal(titles('Review failed').length,2);assert.doesNotMatch(titles('Review failed').at(-1)[1],/nothing was sent/);
    assert.equal(a.guardrails.failureStreak,2);assert.equal(a.lastStart,t+10*MIN);}finally{db.close();}});

// F2: past the 30-minute backstop a late retry still compares what can change a decision.
test('an early retry delayed past 30 minutes runs for a price move and is skipped when nothing moved',async()=>{
  for(const moved of [true,false]){const {db,a,calls,titles}=fixture();try{const t=await fail(a),f=a.failedInput;
    // The failed review held one share at 100; the price is now 105 or still 100. The inputs' hash does not show it.
    const RG=require('../electron/review-gate.cjs'),state=RG.decisionState;const row=price=>s=>({...s,positions:{...s.positions,'990001':1},quotes:{...s.quotes,'990001':{price,stale:false}}});
    f.state=row(100)(f.state);RG.decisionState=c=>row(moved?105:100)(state(c));tooLarge=false;a.deferForPendingOrder=(x=Date.now())=>x<t+40*MIN?{orders:[{id:'o1',side:'Buy',quantity:1,symbol:'990001',status:'Accepted'}],until:t+40*MIN}:null;
    try{await at(a,t+10*MIN);assert.equal(a.reviewsSeen,0);await at(a,t+40*MIN);}finally{RG.decisionState=state;}
    assert.equal(a.reviewsSeen,1);assert.equal(calls.length,moved?1:0);assert.equal(titles('Early retry · nothing to do').length,moved?0:1);}finally{db.close();}}});
