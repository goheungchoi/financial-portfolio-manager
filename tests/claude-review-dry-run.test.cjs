'use strict';
// New Claude models, review 1 of M3 + M4 (artifacts/reviews/2026-12-24-new-claude-models/m3-m4-review1.md): a trading model
// whose row says reviewNeedsDryRun (Claude Opus 5.6) reviews only with a completed dry run on it for the account in use,
// checked when the review runs. Claude Opus 5.5 keeps its rule (checked when saving). The reviews are the engine's own
// review(), the saved settings are a stored record, the account keys come from the app's KIS client; every network is a fake.
const test=require('node:test');const assert=require('node:assert/strict');const {DatabaseSync}=require('node:sqlite');require('./fixtures/order-book.cjs');
const M=require('../electron/ai-models.cjs');const RI=require('../electron/review-instructions.cjs');const {Automation}=require('../electron/automation.cjs');const {PaperEngine}=require('../electron/paper-engine.cjs');
const {LiveEngine}=require('../electron/live-engine.cjs');const {KisReadOnlyClient}=require('../electron/kis-client.cjs');
const OLD='claude-opus-5-5',OPUS='claude-opus-5-6';const HOLD={action:'Hold',symbol:'',quantity:0,explanation:'Hold.',credit:'none',loanDate:''};

// A saved record as an edited or restored one would be: nothing of configure() has run on it.
function world(model,{account='acct',db=new DatabaseSync(':memory:'),connected=true,saved=true}={}){const ops=[],logs=[],alerts=[];
  const make=()=>new Automation(db,new PaperEngine(db,[{symbol:'005930',price:100,name:'F'}],()=>[]),{request:async(op,p)=>{ops.push([op,p?.options?.openaiModel??null]);return {decision:HOLD,usage:{inputTokens:1,outputTokens:1},provider:'openai'};}},(id,kind,title,body)=>logs.push({title,body}));
  if(saved){make();const row=JSON.parse(db.prepare('SELECT payload FROM automation_settings WHERE id=1').get().payload);
    db.prepare('UPDATE automation_settings SET payload=? WHERE id=1').run(JSON.stringify({...row,scope:'kis',provider:'openai',shareKisWithOpenAI:true,shareKisWithAnthropic:true,anthropicUnlimitedCalls:true,anthropicUnlimitedBudget:true,openaiModel:model,reasoningEffort:'medium'}));}
  const a=make();assert.equal(a.config.openaiModel,model,'the record as saved');
  const conn={account,connected};const snap=()=>({accountKey:conn.account,environment:'mock',reportedTotal:10000000,cash:5000000,holdings:[{symbol:'005930',name:'Samsung',quantity:10,cost:200000,price:217000}]});
  a.live=new LiveEngine(db,{request:async()=>({balance:snap(),quotes:[{symbol:'005930',price:217000,retrievedAt:Date.now()}],marketSession:{open:true,status:'open'}})},()=>conn.connected?{status:'connected',snapshot:snap()}:{status:'disconnected',snapshot:null});
  a.evidence={get:async()=>({})};a.notify=(id,text)=>alerts.push([id,text]);a.providerStatus={aiConnected:true,openaiConnected:true,anthropicConnected:true};a.setClaudeFirstReview({state:'done'});
  const review=t=>a.review(t).then(()=>null,e=>e.message);return {a,db,ops,logs,alerts,conn,review,sent:()=>ops.filter(([op])=>op==='decision').length};}
// A completed dry run as the app stores it.
let n=0;function dryRun(db,model,key='acct',extra={}){const id='d'+(++n),ts=Date.now()-1000000+n;
  db.prepare('INSERT INTO dry_runs VALUES(?,?,?)').run(id,ts,JSON.stringify({id,timestamp:ts,mode:'review',summary:{account:{key,label:'KIS'}},review:{model,decision:{action:'Hold'},calls:1,costUSD:0.3,measurement:{totals:{costUSD:0.3},requests:[{answerForm:'enforced'}]},instructions:{version:RI.INSTRUCTIONS_VERSION,fingerprint:RI.fingerprint(undefined,{tables:true})},...extra}}));
  db.prepare('INSERT INTO ai_calls VALUES(?,?,?)').run(id+'-c','2026-12-24',JSON.stringify({reviewId:id,model,kind:'dry-run',status:'completed',usage:{inputTokens:1},accountedMicro:300000}));}
const CASES=[['none',()=>{}],['the other model only',(db,m)=>dryRun(db,m===OLD?OPUS:OLD)],['this model on another account',(db,m)=>dryRun(db,m,'other')],['this model on this account',(db,m)=>dryRun(db,m)]];

test('every Claude trading model but Opus 5.5 needs its dry run when a review runs',()=>{
  assert.deepEqual(M.CLAUDE_TRADING_MODELS.filter(id=>M.MODELS[id].reviewNeedsDryRun!==true),[OLD],'a new trading model carries the flag');
});

test('Opus 5.6 in a saved record: no dry run, one on 5.5 only or one on another account sends nothing; its own on this account does',async()=>{
  for(const [name,put] of CASES){const w=world(OPUS);put(w.db,OPUS);const ok=name==='this model on this account';
    for(const t of ['User request','Scheduled review','Emergency loss response','Price movement trigger'])assert.equal(await w.review(t),ok?null:'CLAUDE_TRADING_BLOCKED',name+' · '+t);
    if(ok){assert.ok(w.sent()>=1,name);assert.ok(w.ops.every(([,m])=>m===OPUS));assert.equal(w.a.reviewDryRunNeeded(),null);assert.ok(!w.alerts.some(([id])=>/CLAUDE_TRADING_DRY_RUN/.test(id)));}
    else{assert.deepEqual(w.ops,[],name+': no provider call at all');assert.equal(w.db.prepare('SELECT COUNT(*) n FROM live_intents').get().n,0,'no order');assert.equal(w.db.prepare('SELECT COUNT(*) n FROM reviews').get().n,0,'no decision');
      assert.deepEqual(w.alerts.map(([id])=>id),['claude-review-CLAUDE_TRADING_DRY_RUN'],'one alert for four refusals');assert.equal(w.logs.filter(l=>l.title==='Claude review not started').length,1);
      assert.match(w.alerts[0][1],/^Claude review not started: Claude Opus 5\.6 has no completed dry run on this account\. No review runs until it has one, emergency loss reviews included; armed stops still work while auto trading runs\. Run one \(Dashboard → Dry run → Claude Opus 5\.6\), or choose another model\.$/);
      assert.equal(w.a.reviewDryRunNeeded().name,'Claude Opus 5.6');}}
});

test('Opus 5.5 is not checked at review time: it sends in all four cases, as before',async()=>{
  for(const [name,put] of CASES){const w=world(OLD);put(w.db,OLD);for(const t of ['User request','Emergency loss response'])assert.equal(await w.review(t),null,name+' · '+t);
    assert.ok(w.sent()>=2,name);assert.ok(w.ops.every(([,m])=>m===OLD));assert.equal(w.a.reviewDryRunNeeded(),null);assert.ok(!w.logs.some(l=>l.title==='Claude review not started'));}
});

test('a dry run with older instructions, or behind 60 newer ones, still counts; a failed one does not',async()=>{
  const w=world(OPUS);dryRun(w.db,OPUS,'acct',{instructions:{version:'x',fingerprint:'0123456789abcdef'}});for(let i=0;i<60;i++)dryRun(w.db,OLD);
  assert.equal(w.a.completedClaudeDryRun(OPUS),null,'out of the newest 50');assert.equal(await w.review('User request'),null);assert.ok(w.sent()>=1);
  const f=world(OPUS);dryRun(f.db,OPUS,'acct',{failed:'AI_TIMEOUT'});f.db.prepare('INSERT INTO dry_runs VALUES(?,?,?)').run('bad',Date.now(),'not json');assert.equal(await f.review('User request'),'CLAUDE_TRADING_BLOCKED');assert.deepEqual(f.ops,[]);
});

test('after the refusal, a dry run on the model opens the next review; another account closes it again',async()=>{
  const w=world(OPUS);assert.equal(await w.review('User request'),'CLAUDE_TRADING_BLOCKED');dryRun(w.db,OPUS);assert.equal(await w.review('User request'),null);const sent=w.ops.length;assert.ok(sent>=1);
  w.conn.account='other';assert.equal(await w.review('Scheduled review'),'CLAUDE_TRADING_BLOCKED');assert.equal(w.ops.length,sent);assert.equal(w.alerts.filter(([id])=>/DRY_RUN/.test(id)).length,2,'said again: the reviews had run in between');
});

test('an account that connects or changes while the account data is read is checked before anything is sent',async()=>{
  for(const connected of [true,false]){const w=world(OPUS);dryRun(w.db,OPUS);w.conn.connected=connected;const read=w.a.assembleReviewContext.bind(w.a);
    w.a.assembleReviewContext=async o=>{w.conn.connected=true;w.conn.account='other';return read(o);};assert.notEqual(await w.review('User request'),null);assert.deepEqual(w.ops,[]);assert.equal(w.alerts.filter(([id])=>id==='claude-review-CLAUDE_TRADING_DRY_RUN').length,1);}
  const off=world(OPUS);off.conn.connected=false;assert.notEqual(await off.review('User request'),null);assert.deepEqual(off.ops,[]);assert.equal(off.a.reviewDryRunNeeded(),null,'no account: Home asks for the connection, not a dry run');
});

test('a refusal by the second check alone is said once, and again only after a review has passed both',async()=>{
  const w=world(OPUS),tag=w.a.accountTag.bind(w.a),read=w.a.assembleReviewContext.bind(w.a);let late=false;w.a.accountTag=()=>late?null:tag();
  w.a.assembleReviewContext=async x=>{const r=await read(x);late=false;return r;};const run=async()=>{late=true;return w.review('User request');};const said=()=>w.alerts.filter(([id])=>id==='claude-review-CLAUDE_TRADING_DRY_RUN').length;
  w.a.config.maxConsecutiveFailures=2;w.a.config.enabled=true;let trips=0;w.a.trip=()=>{trips++;};const from=Date.now();
  for(let i=0;i<3;i++)assert.equal(await run(),'CLAUDE_TRADING_BLOCKED');assert.equal(said(),1);
  assert.ok(!w.logs.some(l=>l.title==='Review failed'),'a gate, not a failed review');assert.equal(trips,0);assert.equal(w.a.guardrails.failed(),1,'none counted before this one');w.a.guardrails.succeeded();
  assert.ok(!w.a.lastErrorAt&&!w.a.lastError);assert.ok(w.a.lastRun>=from,'the attempt counts for the timing');assert.equal(w.a.busy,false);
  assert.equal(w.logs.filter(l=>l.title==='Claude review not started').length,1);assert.equal(w.sent(),0);
  dryRun(w.db,OPUS);assert.equal(await run(),null);assert.equal(said(),1);w.conn.account='second';await run();assert.equal(said(),2,'a new refusal after a passed review');
});

test('events that started a review the second check refuses are kept and held, as at the first',async()=>{
  const w=world(OPUS),tag=w.a.accountTag.bind(w.a),read=w.a.assembleReviewContext.bind(w.a);let late=true;w.a.accountTag=()=>late?null:tag();w.a.assembleReviewContext=async x=>{const r=await read(x);late=false;return r;};
  const kept=[],held=[];w.a.restoreEvents=(s,e)=>kept.push(e);w.a.holdEvents=(s,k,until)=>held.push(until);const evidence={kind:'agent',events:[]};w.a.triggerEvidence=evidence;
  assert.equal(await w.review('Agent trigger'),'CLAUDE_TRADING_BLOCKED');
  assert.deepEqual(kept,[evidence]);assert.equal(held.length,1);assert.ok(held[0]>Date.now());
});

test('a review on a GPT model or on the local rules also ends the quiet: the same refusal is said again after it',async()=>{
  for(const away of [a=>{a.config.openaiModel='gpt-6-sol';},a=>{a.config.provider='local';}]){const w=world(OPUS);const said=()=>w.alerts.filter(([id])=>id==='claude-review-CLAUDE_TRADING_DRY_RUN').length;
    await w.review('User request');await w.review('User request');assert.equal(said(),1);const back={openaiModel:w.a.config.openaiModel,provider:w.a.config.provider};
    away(w.a);assert.equal(await w.review('User request'),null);Object.assign(w.a.config,back);assert.equal(await w.review('User request'),'CLAUDE_TRADING_BLOCKED');assert.equal(said(),2);}
});

test('a real review the budget refuses is remembered, so Home does not say reviews are active just above the least one',async()=>{
  const w=world(OLD);dryRun(w.db,OLD);assert.equal(await w.review('User request'),null);const reserve=JSON.parse(w.db.prepare("SELECT payload FROM ai_calls WHERE id NOT LIKE 'd%-c'").get().payload).reservedMicro,least=M.reservation(w.a.config);assert.ok(reserve>least);
  w.a.config.anthropicUnlimitedBudget=false;w.a.config.anthropicUSDPerDay=1;w.a.vendorUsage=()=>({calls:0,reservedMicro:1e6-reserve+1});const sent=w.sent();
  assert.equal(w.a.emergencyBlock(),null,'not known before one is refused');assert.equal(await w.review('Emergency loss response'),'REVIEW_FAILED');assert.equal(w.a.lastError,'AI_BUDGET_EXHAUSTED');assert.equal(w.sent(),sent);
  assert.equal(w.a.emergencyBlock()?.why,'limit');w.a.config.anthropicUSDPerDay=2;assert.equal(w.a.emergencyBlock(),null,'a raised limit counts at once');
});

test('a mock account\'s dry run does not open the live account: the keys are the KIS client\'s own',async()=>{
  const reply=body=>new Response(JSON.stringify(body),{headers:{tr_cont:''}});
  const key=async environment=>{const c=new KisReadOnlyClient({environment,appKey:'fixture-key',appSecret:'fixture-secret',accountNumber:'12345678',accountProductCode:'01'},async url=>url.endsWith('/oauth2/tokenP')?reply({access_token:'t',expires_in:3600}):reply({rt_cd:'0',output1:[],output2:[{dnca_tot_amt:'500',tot_evlu_amt:'800'}]}),async()=>{});return (await c.getBalance()).accountKey;};
  const mock=await key('mock'),live=await key('live');assert.match(mock,/^[0-9a-f]{64}$/);assert.notEqual(mock,live,'same number and secret, another environment');assert.equal(await key('live'),live);
  const w=world(OPUS,{account:live});dryRun(w.db,OPUS,mock);assert.equal(await w.review('User request'),'CLAUDE_TRADING_BLOCKED');assert.deepEqual(w.ops,[]);
  dryRun(w.db,OPUS,live);assert.equal(await w.review('User request'),null);assert.ok(w.sent()>=1);
});

test('importing a key is not refused for a missing dry run, which needs that key; any other refusal still fails it',()=>{
  const main=require('node:fs').readFileSync(require('node:path').join(__dirname,'../electron/main.cjs'),'utf8');const src=main.slice(main.indexOf('function selectAiDecisions(){'),main.indexOf('async function connectProviderFile('));assert.match(main,/if\(flags\.aiConnected&&selectProvider\)selectAiDecisions\(\);/);
  const select=a=>new Function('automation','require',src+'return selectAiDecisions;')(a,require)();
  for(const model of [OPUS,OLD]){const w=world(model);select(w.a);assert.ok(w.logs.some(l=>l.title==='AI keys loaded; settings unchanged'),model);assert.equal(w.a.config.openaiModel,model);dryRun(w.db,model);const n=w.logs.length;select(w.a);assert.ok(!w.logs.slice(n).some(l=>/settings unchanged/.test(l.title)));}
  const off=world(OPUS);dryRun(off.db,OPUS);off.a.config.shareKisWithAnthropic=false;assert.throws(()=>select(off.a),/CLAUDE_TRADING_CONSENT/);
});

test('a dry run itself runs without one, and a keep-alive does not',async()=>{
  const w=world(OPUS);await w.a.dryRun('review');assert.ok(w.sent()>=1,'the dry run is sent');
  const src=require('node:fs').readFileSync(require('node:path').join(__dirname,'../electron/automation.cjs'),'utf8');assert.match(src,/if\(this\.providerWaitFor\(model\)\|\|this\.reviewDryRunMissing\(model,\{unknown:true\}\)\)return;const reserve=keepAliveReserve/);
  const main=require('node:fs').readFileSync(require('node:path').join(__dirname,'../electron/main.cjs'),'utf8');assert.match(main,/id:'claude-dry-run-needed'/);assert.match(main,/if\(!needsDryRun&&automation\.claudeFirstReview\(\)/);
});
