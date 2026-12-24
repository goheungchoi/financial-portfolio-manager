// OpenAI refusal fix, step R3 (artifacts/reviews/2026-11-13-openai-rate-limit: design 6, review Q1, Q3, Q5, Q6 and the
// notes to R2/R3): a console line when a wait starts or grows, one alert per outage or stall while a market is open,
// one recovery notice, and the wait on Home and in the notice list. No network: the provider is a fake.
const test=require('node:test');const assert=require('node:assert/strict');const {DatabaseSync}=require('node:sqlite');
const {Automation}=require('../electron/automation.cjs');const {PaperEngine}=require('../electron/paper-engine.cjs');
const MIN=60000,T0=Date.parse('2026-11-06T01:05:00Z');
function world({open=true}={}){const db=new DatabaseSync(':memory:');const logs=[],sent=[];
  const a=new Automation(db,new PaperEngine(db,[{symbol:'005930',price:1,name:'F'}],()=>[]),{request:async()=>({})},(id,kind,title,body)=>logs.push({title,body}));
  a.random=()=>0;a.configure({scope:'kis',provider:'openai',shareKisWithOpenAI:true});a.sessionOpen=()=>a.isOpen;a.isOpen=open;a.providerStatus={aiConnected:true,openaiConnected:true,anthropicConnected:true};a.notify=(id,message)=>sent.push({id,message});return {a,db,logs,sent};}
const fail=(code,p=null)=>Object.assign(new Error(code),p?{providerError:p}:{});
const RATE=fail('AI_RATE_LIMITED',{status:429,errorCode:'rate_limit_exceeded',requestId:'req_r',message:'Rate limit reached for gpt-6-sol on tokens per day (TPD): Limit 100000, Used 100000.'});
const QUOTA=fail('AI_QUOTA_EXHAUSTED',{status:429,errorCode:'credit_balance_exhausted',requestId:'req_q'});

test('one console line when a wait starts and when it grows; none for a retry inside the same call',()=>{
  const {a,logs}=world();a.noteProviderOutcome('openai',RATE,T0);a.noteProviderOutcome('openai',RATE,T0+3000);a.noteProviderOutcome('openai',RATE,T0+3*MIN);
  const lines=logs.filter(l=>/^AI provider wait/.test(l.title));assert.deepEqual(lines.map(l=>l.title),['AI provider wait','AI provider wait longer']);
  assert.match(lines[0].body,/^OpenAI is limiting requests \(rate_limit_exceeded\)\. Automatic AI calls to OpenAI wait until 10:07 KST \(failure 1 in a row\)\. Your own requests still run\. Armed stops still work while auto trading runs\. Emergency loss reviews are still tried, less often\. Your loss-limit response is "Review more often", so reaching the daily loss limit does nothing until a review completes\.$/);
});
test('a rate limit alerts once at the third failure while a market is open, with the kept message in the console; never again for the same outage',()=>{
  const {a,sent,logs}=world();let t=T0;
  for(let i=0;i<2;i++){a.noteProviderOutcome('openai',RATE,t);a.checkAiAlerts(t);t=a.providerBackoff('openai').until;}assert.equal(sent.length,0,'not at one or two');
  a.noteProviderOutcome('openai',RATE,t);for(let i=0;i<179;i++)a.checkAiAlerts(t+i*90000);
  assert.equal(sent.length,1);assert.equal(sent[0].id,`ai-outage:openai:${T0}`);
  assert.match(sent[0].message,/^AI reviews are failing: OpenAI is limiting requests \(rate_limit_exceeded\) since 10:05 KST; last completed review none today\. Next try \d\d:\d\d KST\. Armed stops still work while auto trading runs\. Emergency loss reviews are still tried, less often\. Your loss-limit response is "Review more often", so reaching the daily loss limit does nothing until a review completes\.$/);
  assert.match(logs.find(l=>l.title==='AI provider alert').body,/Message: Rate limit reached for gpt-6-sol on tokens per day \(TPD\)/,'a daily limit shows its message line');
});
test('used-up credit (Q1) and an unfamiliar 429 code (Q6) alert at the first failure, naming the code',()=>{
  const {a,sent}=world();a.noteProviderOutcome('openai',QUOTA,T0);a.checkAiAlerts(T0);
  assert.equal(sent.length,1);assert.match(sent[0].message,/OpenAI refuses requests: the account credit or spend limit is used up \(credit_balance_exhausted\).*Add credit or raise the limit on the provider account\./);
  const {a:b,sent:s2}=world();b.noteProviderOutcome('openai',fail('AI_RATE_LIMITED',{status:429,errorCode:'some_new_billing_code'}),T0);b.checkAiAlerts(T0);
  assert.equal(s2.length,1);assert.match(s2[0].message,/OpenAI refused requests with an unfamiliar code \(some_new_billing_code\)/);
});
test('no alert while every market of the scope is closed; it comes at the open',()=>{
  const {a,sent}=world({open:false});a.noteProviderOutcome('openai',QUOTA,T0);a.checkAiAlerts(T0);assert.equal(sent.length,0);
  a.isOpen=true;a.checkAiAlerts(T0+MIN);assert.equal(sent.length,1);
});
test('a connection failure without a provider record names its code and does not say the provider is down',()=>{
  const {a,sent}=world();let t=T0;for(let i=0;i<3;i++){a.noteProviderOutcome('openai',fail('AI_REQUEST_FAILED'),t);t=a.providerBackoff('openai').until;}a.checkAiAlerts(t);
  assert.match(sent[0].message,/AI reviews are failing: AI requests are failing \(AI_REQUEST_FAILED\)/);assert.ok(!/unavailable|limiting/.test(sent[0].message));
  const {a:b}=world();b.noteProviderOutcome('openai',fail('AI_SERVER_ERROR',{status:503,errorCode:'server_is_overloaded'}),T0);assert.equal(b.providerReason('openai').text,'OpenAI is unavailable');
});
test('one recovery notice after an alerted outage; none when no alert was sent',async()=>{
  const {a,sent,logs}=world();a.noteProviderOutcome('openai',QUOTA,T0);a.checkAiAlerts(T0);a.noteProviderOutcome('openai',null,T0+65*MIN);a.noteProviderOutcome('openai',null,T0+70*MIN);
  assert.deepEqual(sent.map(s=>s.id),[`ai-outage:openai:${T0}`,`ai-recovered:openai:${T0}`]);assert.equal(sent[1].message,'AI reviews are running again: OpenAI failed from 10:05 to 10:05 KST (1 attempt).');
  assert.ok(logs.some(l=>l.title==='AI provider recovered'));
  const {a:b,sent:s2}=world();b.noteProviderOutcome('openai',RATE,T0);b.noteProviderOutcome('openai',null,T0+5*MIN);assert.equal(s2.length,0,'one failure, no alert, no recovery notice');
});
test('Q3: one alert when no review has completed for 30 minutes of an open session after a failed attempt, unless an outage alert covers it',()=>{
  const {a,sent}=world();a.lastSuccess=0;a.lastErrorAt=T0;a.lastError='STALE_DECISION';
  a.checkAiAlerts(T0+10*MIN);assert.equal(sent.length,0);a.lastErrorAt=T0+20*MIN;a.checkAiAlerts(T0+31*MIN);a.checkAiAlerts(T0+40*MIN);
  assert.equal(sent.length,1);assert.equal(sent[0].id,`ai-stalled:${T0}`);assert.match(sent[0].message,/^No AI review has completed for 30 minutes while the Korean market is open \(last completed review none today; last error STALE_DECISION\)\./);
  a.lastSuccess=T0+45*MIN;a.checkAiAlerts(T0+46*MIN);assert.equal(a.stallFrom,null,'a completed review ends the stall');
  const {a:b,sent:s2}=world();b.noteProviderOutcome('openai',QUOTA,T0);b.lastErrorAt=T0;b.checkAiAlerts(T0);b.checkAiAlerts(T0+40*MIN);assert.deepEqual(s2.map(s=>s.id),[`ai-outage:openai:${T0}`],'covered by the outage alert');
});
test('Q5: the wait is in the state Home reads, with the next try and the details behind More',()=>{
  const {a}=world();a.noteProviderOutcome('openai',RATE,Date.now());const [w]=a.getState().providerWait;
  assert.equal(w.name,'OpenAI');assert.equal(w.kind,'rate');assert.equal(w.code,'rate_limit_exceeded');assert.equal(w.requestId,'req_r');assert.match(w.message,/tokens per day/);assert.match(w.summary,/^OpenAI is limiting requests\. Next try \d\d:\d\d\.$/);
  const {a:q}=world();q.noteProviderOutcome('openai',QUOTA,Date.now());assert.match(q.getState().providerWait[0].summary,/^OpenAI refuses requests: the account credit or spend limit is used up\. Add credit or raise the limit; next check \d\d:\d\d\.$/);
  const {a:none}=world();assert.deepEqual(none.getState().providerWait,[]);
  // Home and the notice list read it (source checks; the screenshot is in the R3 evidence).
  const fs=require('node:fs'),path=require('node:path');const home=fs.readFileSync(path.join(__dirname,'../src/Dashboard.tsx'),'utf8'),main=fs.readFileSync(path.join(__dirname,'../electron/main.cjs'),'utf8');
  assert.ok(home.includes('const blocks=[...holds.map(h=>h.summary),...waits.map(w=>w.summary)'));assert.ok(main.includes("id:'provider-wait-'+w.vendor"));
});

// Loss-limit wording (2026-12-24): "loss limits still run" was not true with the default response, whose only effect is a review.
test('every outage text says what the loss limit still does, by the response chosen and by what really waits',async()=>{
  const {a,sent}=world();a.noteProviderOutcome('openai',QUOTA,T0);a.checkAiAlerts(T0);
  assert.match(sent[0].message,/provider account\. Armed stops still work while auto trading runs\. Emergency loss reviews wait too\. Your loss-limit response is "Review more often", so reaching the daily loss limit does nothing meanwhile\.$/);
  for(const kind of ['quota','rate','stall','held'])for(const [action,words] of [['block-buys',/The daily loss limit still blocks new AI buys\.$/],['stop',/The daily loss limit still stops auto trading\.$/],['review',/does nothing (meanwhile|until a review completes)\.$/]]){a.config.lossAction=action;assert.match(a.lossWords(kind),words,kind+' '+action);}
  a.config.lossAction='review';
  // The words agree with the engine: with used-up credit an emergency waits as long as the rest, on a rate wait at most 2 minutes.
  const now=Date.now();a.setProviderBackoff('openai',{count:5,kind:'quota',firstAt:now,lastAt:now,until:now+3600000});assert.equal(a.providerWaitUntil('openai',{emergency:true}),now+3600000);
  assert.equal(a.emergencyDetail(),'Emergency reviews wait: the AI credit or spend limit is used up (see its line here).');
  a.setProviderBackoff('openai',{count:5,kind:'rate',firstAt:now,lastAt:now,until:now+1800000});assert.equal(a.providerWaitUntil('openai',{emergency:true}),now+120000);
  assert.equal(a.emergencyDetail(),'Emergency loss-reduction reviews are active.');
  // Another company's failure, or reviews made by the rules, take nothing from the loss limit.
  assert.equal(a.lossWords('quota','anthropic'),'Armed stops still work while auto trading runs. The daily loss limit works as usual.');
  a.setProviderBackoff('openai',{count:0,until:0});a.setProviderBackoff('anthropic',{count:1,kind:'quota',firstAt:now,lastAt:now,until:now+3600000});assert.equal(a.emergencyDetail(),'Emergency loss-reduction reviews are active.');
  a.config.provider='local';assert.equal(a.lossWords('quota','openai'),'Armed stops still work while auto trading runs. The daily loss limit works as usual.');
});
test('the stall alert says it too, and no text says "loss limits still run" any more',()=>{
  const {a,sent}=world();a.lastErrorAt=T0;a.lastError='DECISION_FAILED';a.checkAiAlerts(T0);a.checkAiAlerts(T0+31*MIN);
  assert.equal(sent.length,1);assert.match(sent[0].message,/^No AI review has completed for 30 minutes.*Armed stops still work while auto trading runs\. Your loss-limit response is "Review more often", so reaching the daily loss limit does nothing until a review completes\.$/);
  const read=f=>require('node:fs').readFileSync(require('node:path').join(__dirname,'../electron',f),'utf8');for(const f of ['automation.cjs','main.cjs'])assert.doesNotMatch(read(f),/loss limits (still run|continue)/i,f);
  // Home reads both sentences from the engine.
  assert.match(read('main.cjs'),/title:'Daily loss limit reached',detail:automation\.emergencyDetail\(\)/);assert.match(read('main.cjs'),/Your own reviews still run\. \$\{automation\.lossWords\(w\.kind,w\.vendor\)\}/);
});

test('the outage and recovery texts name whose calls fail: the reviews only when their own company fails',()=>{
  const {a,sent}=world();a.config.openaiModel='claude-opus-5-5';a.config.routineModel='claude-haiku-5-5';a.config.narrativeModel='claude-opus-5-5';a.config.scoutModel='gpt-6-sol';a.config.reflectionModel='gpt-6-sol';a.config.reasoningEffort='medium';a.config.shareKisWithAnthropic=true;
  a.noteProviderOutcome('openai',QUOTA,T0);a.checkAiAlerts(T0);
  assert.match(sent[0].message,/^Scout calls are failing: OpenAI refuses requests.*since 10:05 KST\. Add credit or raise the limit on the provider account\. Armed stops still work while auto trading runs\. The daily loss limit works as usual\.$/,'reflection is off');
  a.noteProviderOutcome('openai',null,T0+65*MIN);assert.match(sent[1].message,/^Scout calls are running again: OpenAI failed/);
  a.config.reflectionEnabled=true;assert.equal(a.failingCalls('openai'),'Scout and reflection calls are');assert.equal(a.failingCalls('anthropic'),'AI reviews are');
  a.config.routineModel='gpt-6-luna';assert.equal(a.failingCalls('openai'),'Scout, context compacting and reflection calls are');
  for(const k of ['scoutModel','routineModel','reflectionModel'])a.config[k]='claude-opus-5-5';assert.equal(a.failingCalls('openai'),'AI calls are');
});
test('after repeated answer-format failures emergency reviews wait, and every text says so while it lasts',async()=>{
  const {a,logs}=world(),now=Date.now();a.noteReviewOutcome('AI_OUTPUT_INVALID',null,now);
  const code=require('../electron/ai-errors.cjs').FORMAT_CODES[0];a.setReviewBackoff({count:0,until:0});a.noteReviewOutcome(code,null,now);assert.equal(a.emergencyBlock(),null,'one failure pauses nothing');a.noteReviewOutcome(code,null,now);
  await assert.rejects(a.review('Emergency loss response'),/REVIEW_BACKOFF/,'the engine holds it');
  assert.equal(a.emergencyDetail(),'Emergency reviews wait: automatic reviews are paused after repeated failures (see its line here).');
  assert.match(logs.findLast(l=>l.title==='Automatic reviews paused').body,/order tracking continues\. Armed stops still work while auto trading runs\. Emergency loss reviews wait too\. Your loss-limit response is "Review more often", so reaching the daily loss limit does nothing meanwhile\.$/);
  for(const [kind,vendor] of [['rate','openai'],['stall',null],['quota','anthropic']])assert.match(a.lossWords(kind,vendor),/Emergency loss reviews wait too\..*does nothing meanwhile\.$/,kind);
  a.config.lossAction='stop';assert.match(a.lossWords('format'),/wait too\. The daily loss limit still stops auto trading\.$/);
  a.noteReviewOutcome(null);assert.equal(a.emergencyBlock(),null);assert.match(a.lossWords('rate','openai'),/still tried, less often/);
});
test('a Claude trading model that cannot review stops emergency reviews too, and Home says why',()=>{
  const {a}=world();a.providerStatus={anthropicConnected:true};a.config.openaiModel='claude-opus-5-6';a.config.shareKisWithAnthropic=true;a.accountTag=()=>({key:'acct'});
  assert.equal(a.emergencyDetail(),'No emergency review can run: the trading model needs a dry run (see its line here).');a.config.shareKisWithAnthropic=false;
  assert.equal(a.emergencyDetail(),'No emergency review can run. Allow sharing KIS data with Anthropic in Connections first.');
});
test('a queued phone alert about a held model is sent with the words of the settings in force',async()=>{
  const {Notifications}=require('../electron/notifications.cjs');const {a,db}=world();const pushed=[];const n=new Notifications(db,{request:async(op,p)=>pushed.push(p.message)},()=>({mobileAlerts:true}),()=>{});n.renew=id=>a.alertText(id);
  a.config.openaiModel='claude-opus-5-6';a.setProviderBackoff('hold:claude-opus-5-6',{count:0,until:0,model:'claude-opus-5-6',code:'AI_DATA_RETENTION',heldAt:7});assert.ok(a.modelHold('claude-opus-5-6'));
  n.notify('ai-model-held:claude-opus-5-6:7',a.modelHoldWords('claude-opus-5-6'));a.config.lossAction='stop';await n.tick();assert.match(pushed[0],/The daily loss limit still stops auto trading\./);
  n.notify('ai-model-held:claude-opus-5-6:6','an earlier hold');await n.tick();n.notify('other:1','as stored');await n.tick();assert.deepEqual(pushed.slice(1),['an earlier hold','as stored']);
  assert.match(require('node:fs').readFileSync(require('node:path').join(__dirname,'../electron/main.cjs'),'utf8'),/notifier\.renew=id=>automation\.alertText\(id\)/);
});

test('a missing key, missing consent or a used-up daily limit stops emergency reviews, and Home and the alerts say so',async()=>{
  const active='Emergency loss-reduction reviews are active.',limit='No emergency review can run: the daily AI call or budget limit is reached. Raise it in Engine settings, or wait for the next day (Korea time).';
  for(const model of ['gpt-6-sol','claude-opus-5-5']){const {a}=world();a.config.openaiModel=model;a.config.reasoningEffort='medium';a.config.shareKisWithAnthropic=true;const claude=model.startsWith('claude');Object.assign(a.config,claude?{anthropicUnlimitedCalls:false,anthropicUnlimitedBudget:false,anthropicCallsPerDay:20,anthropicUSDPerDay:5}:{unlimitedCalls:false,unlimitedBudget:false,maxCallsPerDay:20,maxUSDPerDay:5});
    assert.equal(a.emergencyDetail(),active,model);let mine={calls:20,reservedMicro:0},other={calls:0,reservedMicro:0};a.vendorUsage=v=>(v==='anthropic')===claude?mine:other;
    assert.equal(a.emergencyDetail(),limit,model+' calls');assert.match(a.lossWords('stall'),/Emergency loss reviews wait too\..*does nothing meanwhile\.$/);
    mine={calls:0,reservedMicro:4999999};assert.equal(a.emergencyDetail(),limit,model+' budget');
    a.config[claude?'anthropicUnlimitedBudget':'unlimitedBudget']=true;assert.equal(a.emergencyDetail(),active,'an unlimited budget');
    mine={calls:0,reservedMicro:0};other={calls:1e6,reservedMicro:1e12};assert.equal(a.emergencyDetail(),active,"another company's limit");}
  const {a}=world();a.providerStatus={anthropicConnected:true,aiConnected:true};assert.equal(a.emergencyDetail(),'No emergency review can run. Load your OpenAI key in Connections first.');
  a.providerStatus={openaiConnected:true};a.config.shareKisWithOpenAI=false;assert.equal(a.emergencyDetail(),'No emergency review can run. Allow sharing KIS data with OpenAI in Connections.');
  a.config.scope='paper';assert.equal(a.emergencyDetail(),active,'the paper account sends no KIS data');
});
test('the 30-minute alert is silenced by an outage of the reviews\' own company only',()=>{
  for(const [vendor,scout,expected] of [['openai','gpt-6-sol',0],['anthropic','claude-opus-5-5',1]])for(const before of [true,false]){const {a,sent}=world();a.config.scoutModel=scout;
    if(before){a.noteProviderOutcome(vendor,QUOTA,T0);a.checkAiAlerts(T0);assert.equal(sent.length,1);}
    a.lastSuccess=0;a.lastErrorAt=T0;a.lastError='REVIEW_FAILED';a.checkAiAlerts(T0+MIN);if(!before)a.noteProviderOutcome(vendor,QUOTA,T0+31*MIN);
    a.checkAiAlerts(T0+32*MIN);assert.equal(sent.filter(s=>s.id.startsWith('ai-stalled:')).length,expected,'in that very check');a.checkAiAlerts(T0+40*MIN);const stalls=sent.filter(s=>s.id.startsWith('ai-stalled:'));
    assert.equal(stalls.length,expected,vendor+(before?' alerted before':' alerted in the same check'));assert.equal(sent.filter(s=>s.id.startsWith('ai-outage:')).length,1);}
});
