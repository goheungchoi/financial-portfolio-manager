'use strict';
// New Claude models, stages M3 and M4 (artifacts/reviews/2026-12-24-new-claude-models: plan.md, m1-m2-review.md): Claude Opus
// 5.6 and Claude Sonnet 5.6 can be chosen, each Claude trading model needs its own dry run, and a model the account may not
// use is held alone. The engine and the Claude client are the app's own; the network is a fake. No real call.
const test=require('node:test');const assert=require('node:assert/strict');const {DatabaseSync}=require('node:sqlite');const fs=require('node:fs'),path=require('node:path');
const M=require('../electron/ai-models.cjs');const A=require('../electron/anthropic-client.cjs');const AG=require('../electron/agent-models.cjs');const RI=require('../electron/review-instructions.cjs');
const {Automation}=require('../electron/automation.cjs');const {PaperEngine}=require('../electron/paper-engine.cjs');
const OLD='claude-opus-5-5',OPUS='claude-opus-5-6',SONNET='claude-sonnet-5-6',HAIKU='claude-haiku-5-5';
const NARR={summary:'Quiet.',regime:'neutral',drivers:[]};const HOLD={action:'Hold',symbol:'',quantity:0,explanation:'Hold.',credit:'none',loanDate:''};
const RETENTION='In order to access this model, your organization or workspace must have data retention enabled.';
const retention=()=>Object.assign(new Error('AI_DATA_RETENTION'),{providerError:{status:400,errorType:'invalid_request_error',requestId:'req_x',noCharge:true}});
const claudeOn={shareKisWithAnthropic:true,anthropicUnlimitedCalls:true,anthropicUnlimitedBudget:true};

function world({db=new DatabaseSync(':memory:'),request,config=true}={}){const ops=[],logs=[],alerts=[];
  const provider={request:async(op,p)=>{ops.push([op,p?.options?.openaiModel??null]);return request?request(op,p):{decision:HOLD,usage:{inputTokens:1,outputTokens:1},provider:'openai'};}};
  const a=new Automation(db,new PaperEngine(db,[{symbol:'005930',price:100,name:'F'}],()=>[]),provider,(id,kind,title,body)=>logs.push({title,body}));
  a.notify=(id,text)=>alerts.push([id,text]);a.providerStatus={aiConnected:true,openaiConnected:true,anthropicConnected:true};a.accountTag=()=>({key:'acct',label:'KIS live'});
  if(config)a.configure({scope:'kis',provider:'openai',shareKisWithOpenAI:true,...claudeOn,openaiModel:'gpt-6-sol',reasoningEffort:'medium'});
  return {a,db,ops,logs,alerts};}
// A completed dry run of the current instructions on this account, as the app stores it.
let n=0;function dryRun(db,model,extra={}){const id='d'+(++n),ts=Date.now()-1000+n;
  db.prepare('INSERT INTO dry_runs VALUES(?,?,?)').run(id,ts,JSON.stringify({id,timestamp:ts,mode:'review',summary:{account:{key:'acct',label:'KIS live'}},review:{model,decision:{action:'Hold'},calls:1,costUSD:0.3,measurement:{totals:{costUSD:0.3},requests:[{answerForm:'enforced'}]},instructions:{version:RI.INSTRUCTIONS_VERSION,fingerprint:RI.fingerprint(undefined,{tables:true})},...extra}}));
  db.prepare('INSERT INTO ai_calls VALUES(?,?,?)').run(id+'-c','2026-12-24',JSON.stringify({reviewId:id,model,kind:'dry-run',status:'completed',usage:{inputTokens:1},accountedMicro:300000}));return id;}

test('M3: who may use which Claude model: both Opus models for every agent, Sonnet 5.6 for all but trading, Haiku for compacting; the screens list the same',async()=>{
  assert.deepEqual([...M.CLAUDE_TRADING_MODELS],[OLD,OPUS]);for(const id of [OLD,OPUS])M.assertTradingModel(id);
  for(const id of [SONNET,HAIKU])assert.throws(()=>M.assertTradingModel(id),/CLAUDE_MODEL_NOT_FOR_TRADING/);assert.throws(()=>M.assertTradingModel('claude-opus-5-6-20261221'),/INVALID_MODEL_SETTINGS/);
  const S=await import('../src/model-company.mjs');const claude=Object.keys(M.MODELS).filter(id=>M.vendorOf(id)==='anthropic');
  for(const agent of AG.AGENTS)assert.deepEqual([...S.claudeModelsFor(agent)].sort(),claude.filter(id=>M.mayServe(id,agent)).sort(),agent);
  assert.deepEqual(S.CLAUDE_TRADING,[...M.CLAUDE_TRADING_MODELS]);
  // Before the first state (nothing set yet in this process) every known model already has its name.
  for(const [id,r] of Object.entries(M.MODELS))assert.equal(S.modelName(id),r.name,id);
});

test('M3: the test-only switch is gone, and no engine or screen file names one trading model in a check',()=>{
  assert.equal('offerAllForTests' in M,false);const read=f=>fs.readFileSync(path.join(__dirname,'..',f),'utf8');
  for(const f of ['electron/automation.cjs','electron/main.cjs','electron/preload.cjs','electron/anthropic-client.cjs','src/Dashboard.tsx','src/EngineSettings.tsx','src/ReplayPanel.tsx'])assert.doesNotMatch(read(f),/['"]claude-(opus|sonnet)-/,f);
});

test('M3: saved settings are never moved to a new model: a restart keeps what was saved',()=>{
  const {a,db}=world();dryRun(db,OLD);a.configure({openaiModel:OLD,claudeTradingConfirmed:true});
  const b=world({db,config:false}).a;assert.equal(b.config.openaiModel,OLD);assert.equal(b.config.scoutModel,'same');assert.equal(b.agentModel('scout').openaiModel,OLD);
});

test('M4: a dry run opens trading on its own model only; the refusal names the model; switching back needs nothing',()=>{
  const {a,db}=world();dryRun(db,OLD);
  assert.throws(()=>a.configure({openaiModel:OPUS,claudeTradingConfirmed:true}),e=>e.message==='CLAUDE_TRADING_DRY_RUN'&&/^Trading on Claude Opus 5\.6 needs a dry run on this version first: Dashboard → Dry run → Claude Opus 5\.6\.$/.test(e.text));
  a.configure({openaiModel:OLD,claudeTradingConfirmed:true});assert.throws(()=>a.configure({openaiModel:OPUS}),/CLAUDE_TRADING_DRY_RUN/,'from Opus 5.5 too');assert.equal(a.config.openaiModel,OLD);
  assert.deepEqual(a.getState().claudeTrading.ready,{[OLD]:true,[OPUS]:false});assert.equal(a.getState().claudeDryRuns[OPUS],null);
  const id=dryRun(db,OPUS);a.stateCache?.clear?.();assert.deepEqual(a.getState().claudeTrading.ready,{[OLD]:true,[OPUS]:true});assert.equal(a.getState().claudeDryRuns[OPUS].id,id);
  a.configure({openaiModel:OPUS});assert.equal(a.config.openaiModel,OPUS);a.configure({enabled:true,autoSubmit:true});assert.equal(a.config.enabled,true);
  // The other way round: only Opus 5.6 was run.
  const w=world();dryRun(w.db,OPUS);assert.throws(()=>w.a.configure({openaiModel:OLD,claudeTradingConfirmed:true}),/CLAUDE_TRADING_DRY_RUN/);w.a.configure({openaiModel:OPUS,claudeTradingConfirmed:true});
  // An older text on that model does not count, whatever another model has.
  const v=world();dryRun(v.db,OLD);dryRun(v.db,OPUS,{instructions:{version:'x',fingerprint:'0123456789abcdef'}});assert.throws(()=>v.a.configure({openaiModel:OPUS,claudeTradingConfirmed:true}),/CLAUDE_TRADING_DRY_RUN/);
  w.a.configure({openaiModel:'gpt-6-sol'});assert.equal(w.a.config.openaiModel,'gpt-6-sol');
});

test('M4: Sonnet 5.6 never trades: not saved, not reviewed when it is in the saved settings, not dry-run, not replayed',async()=>{
  const {a,db,ops,logs}=world();dryRun(db,OPUS);dryRun(db,SONNET);
  assert.throws(()=>a.configure({openaiModel:SONNET,claudeTradingConfirmed:true}),/CLAUDE_MODEL_NOT_FOR_TRADING/);
  for(const m of [SONNET,HAIKU])await assert.rejects(a.dryRun('review',{model:{openaiModel:m,reasoningEffort:'medium'}}),/INVALID_MODEL_SETTINGS/,m);
  assert.throws(()=>a.replayPlan({model:{openaiModel:SONNET,reasoningEffort:'medium'}}),/INVALID_MODEL_SETTINGS/);
  a.config.openaiModel=SONNET;await assert.rejects(a.review('User request'),/CLAUDE_TRADING_BLOCKED/);assert.deepEqual(ops,[]);
  assert.equal(logs.find(l=>l.title==='Claude review not started').body,'Only Claude Opus 5.5 and Claude Opus 5.6 can be the trading model.');
});

test('M4: the ceiling, the estimate and the reservation are the chosen model\'s own',()=>{
  assert.equal(M.WORST_ANSWER[OPUS],Math.ceil(M.WORST_ANSWER[OLD]*1.2),'20% over the largest known Claude answer until it has its own');
  assert.equal(M.orderCeiling({openaiModel:OLD,reasoningEffort:'medium'}),22);assert.equal(M.orderCeiling({openaiModel:OPUS,reasoningEffort:'medium'}),21);
  const {a,db}=world();dryRun(db,OLD);let e=a.dryRunEstimate({model:OPUS});assert.equal(e.model,OPUS);assert.equal(e.estimateUSD,null,'never the other model\'s cost');assert.equal(e.ran,false);
  dryRun(db,OPUS);e=a.dryRunEstimate({model:OPUS});assert.equal(e.estimateUSD,0.3);assert.match(e.basis,/^1 recent claude-opus-5-6 dry run$/);
  assert.equal(a.dryRunEstimate({model:SONNET}).model,'gpt-6-sol','a model that cannot be dry-run is not estimated');
  assert.equal(a.claudeReservation(OPUS,{}).upToUSD,a.claudeReservation(OLD,{}).upToUSD,'the same rates');
});

test('M4: the confirmation shows the cost of the model being confirmed, and its name',async()=>{
  const {claudeConfirmLines}=await import('../src/claudeConfirmLines.mjs');const cfg={intervalMinutes:30,scope:'kis',anthropicUnlimitedBudget:true,anthropicUnlimitedCalls:true,routineModel:'gpt-6-luna',openaiModel:OPUS};
  const state={claudeDryRun:{costUSD:0.9,calls:9},claudeDryRuns:{[OLD]:{costUSD:0.9,calls:9},[OPUS]:null}};
  assert.ok(claudeConfirmLines(cfg,state).includes('There is no measured cost yet.'));state.claudeDryRuns[OPUS]={costUSD:0.25,calls:2};
  assert.ok(claudeConfirmLines(cfg,state).some(l=>l.startsWith('Your last dry run cost $0.25 for 2 requests.')));
  assert.match(fs.readFileSync(path.join(__dirname,'../src/ClaudeConfirm.tsx'),'utf8'),/Trade with \{modelName\(config\.openaiModel\)\}\?/);
});

// The engine with the app's own Claude client over a fake network: what a saved non-trading agent on a new model sends.
const clientWorld=(db,answers)=>{const sent=[];const transport=async(_url,init)=>{const body=JSON.parse(init.body);sent.push(body);const r=answers.shift()??answers.last;
    return r.refuse?new Response(JSON.stringify({type:'error',error:{type:'invalid_request_error',message:r.refuse}}),{status:400,headers:{'content-type':'application/json','request-id':'req_x'}})
      :new Response(JSON.stringify({id:'m',type:'message',role:'assistant',model:body.model,content:[{type:'text',text:JSON.stringify(r)}],stop_reason:'end_turn',stop_details:null,usage:{input_tokens:1000,output_tokens:100,service_tier:'standard'}}),{status:200,headers:{'content-type':'application/json'}});};
  const c=new A.AnthropicClient('sk-ant-fixture-key-0000',transport);
  const w=world({db,config:false,request:(op,p)=>op==='narrative'?c.narrative(p.context,p.options):op==='compact'?c.compact(p.payload,p.options):Promise.reject(new Error('NOT_IN_TEST'))});
  w.a.indexCloses=()=>({});w.a.news=[{title:'KOSPI rises',url:'https://example.com/a',published:new Date().toISOString(),source:'x'}];return {...w,sent};};

test('M3: a new model saved for a non-trading agent runs after a restart: the request, its cost and the record are that model\'s; trading stays where it was',async()=>{
  for(const [id,narrativeUSD] of [[SONNET,(1000*2+100*10)/1e6],[OPUS,(1000*4+100*20)/1e6]]){
    const first=world();dryRun(first.db,OLD);first.a.configure({narrativeModel:id,narrativeEffort:'medium',routineModel:id,routineEffort:'low',scoutModel:id,reflectionModel:id});
    const {a,db,sent}=clientWorld(first.db,[NARR,{summaries:[]}]);// the restart: only the database is kept
    assert.equal(a.config.openaiModel,'gpt-6-sol');for(const agent of ['scout','narrative','compacting','reflection'])assert.equal(a.agentModel(agent).openaiModel,id,agent);
    a.config.scope='paper';await a.buildNarrative();await a.compactResearch('r',{items:['x']});
    assert.deepEqual(sent.map(b=>[b.model,b.output_config.effort]),[[id,'medium'],[id,'low']]);
    const calls=db.prepare('SELECT payload FROM ai_calls').all().map(r=>JSON.parse(r.payload)).filter(c=>c.kind!=='dry-run');assert.equal(calls.length,2);
    for(const c of calls){assert.equal(c.model,id);assert.equal(c.status,'completed');}assert.equal(calls.find(c=>c.kind==='narrative').accountedMicro,Math.round(narrativeUSD*1e6),id+': priced at its own rates');
    assert.equal(a.scoutAvailable()?.includes('dry run')??false,false);assert.equal(a.reflectionProviderBudget().gateClosed,false);
  }
});

test('M3: the retention refusal is matched on Anthropic\'s sentence, not on any 400 that mentions retention',async()=>{
  const ask=async message=>{const t=async()=>new Response(JSON.stringify({type:'error',error:{type:'invalid_request_error',message}}),{status:400,headers:{'content-type':'application/json'}});
    return new A.AnthropicClient('sk-ant-fixture-key-0000',t).narrative({},{openaiModel:OPUS,reasoningEffort:'medium'}).then(()=>null,e=>e.message);};
  assert.equal(await ask(RETENTION),'AI_DATA_RETENTION');assert.equal(await ask('metadata: data retention is not a valid field'),'AI_BAD_REQUEST');
});

test('M3: after the first refusal the held model gets no automatic request, one alert, and no other model is held',async()=>{
  const first=world();dryRun(first.db,OLD);first.a.configure({narrativeModel:OPUS,narrativeEffort:'medium',routineModel:SONNET,routineEffort:'low'});
  const w=clientWorld(first.db,[{refuse:RETENTION},{summaries:[]}]);const {a,sent,alerts,logs}=w;a.config.scope='paper';
  await assert.rejects(a.buildNarrative('Scheduled'));assert.equal(sent.length,1);
  for(let i=0;i<3;i++)await assert.rejects(a.buildNarrative('Scheduled'),/PROVIDER_WAIT/);assert.equal(sent.length,1,'not asked again');
  assert.equal(alerts.length,1);assert.match(alerts[0][1],/^Claude Opus 5\.6 is held: your Anthropic account is set to keep no data\. Held: the market narrative\. Reviews still run\. To clear it, choose another model; or allow 30-day data retention .* then stop and start auto trading or import your Anthropic key again\.$/);assert.equal(logs.filter(l=>l.title==='AI model held').length,1);
  assert.equal(a.providerWaitFor(SONNET),0);assert.equal(a.providerWaitFor(OLD),0);assert.equal(a.providerWaitFor('gpt-6-sol'),0);await a.compactResearch('r',{items:['x']});assert.equal(sent.at(-1).model,SONNET);
  const [h]=a.getState().modelHolds;assert.equal(h.model,OPUS);assert.deepEqual(h.agents,['narrative']);assert.equal(h.summary,alerts[0][1],'Home says the same');assert.equal(a.emergencyDetail(),'Emergency loss-reduction reviews are active.','only the narrative is held');assert.deepEqual(a.getState().providerWait,[],'not a wait of the whole provider');
  // A restart keeps the hold.
  const again=clientWorld(first.db,[{refuse:RETENTION},NARR]);again.a.config.scope='paper';await assert.rejects(again.a.buildNarrative('Scheduled'),/PROVIDER_WAIT/);assert.equal(again.sent.length,0);
  // Your own request goes out: refused again, held on with no second alert; answered, the hold ends.
  await assert.rejects(again.a.buildNarrative('User request'));assert.equal(again.sent.length,1);assert.equal(again.alerts.length,0);assert.ok(again.a.modelHold(OPUS));
  await again.a.buildNarrative('User request');assert.equal(again.a.modelHold(OPUS),null);assert.deepEqual(again.a.getState().modelHolds,[]);assert.equal(again.logs.filter(l=>l.title==='AI model answers again').length,1);
});

test('M3: a held trading model: automatic reviews wait with their events, yours goes out, stall alerts stay quiet; another model or Start ends the hold',async()=>{
  const {a,db,ops,alerts}=world({request:()=>Promise.reject(retention())});dryRun(db,OPUS);a.configure({openaiModel:OPUS,claudeTradingConfirmed:true});a.setClaudeFirstReview({state:'done'});
  await assert.rejects(a.provider.request('decision',{context:{},options:a.agentModel('trading')}));assert.equal(alerts.length,1);const before=ops.length;
  for(const t of ['Scheduled review','Emergency loss response'])await assert.rejects(a.review(t),/REVIEW_PROVIDER_WAIT/,t);assert.equal(ops.length,before);
  assert.match(alerts[0][1],/No automatic review runs until this is cleared, emergency loss reviews included\. Armed stops still work while auto trading runs\. Your loss-limit response is "Review more often", so reaching the daily loss limit does nothing meanwhile\. .*\(or run a review yourself\)\.$/);
  for(const [action,words] of [['block-buys',/The daily loss limit still blocks new AI buys\./],['stop',/The daily loss limit still stops auto trading\./]]){a.config.lossAction=action;assert.match(a.modelHoldWords(OPUS),words);assert.doesNotMatch(a.modelHoldWords(OPUS),/does nothing/);}a.config.lossAction='review';
  // Home's "Daily loss limit reached" line does not promise emergency reviews while the trading model is held.
  assert.equal(a.emergencyDetail(),'No emergency review can run: the trading model is held (see its line here).');
  a.sessionOpen=()=>true;a.lastErrorAt=Date.now()-60*60000;a.lastError='AI_DATA_RETENTION';a.checkAiAlerts();assert.equal(alerts.length,1,'the one alert covers the reviews it stops');
  assert.match(a.providerWaitText(OPUS,Date.now()),/^Claude Opus 5\.6 is held:/);
  a.configure({eventTolerancePct:4});assert.ok(a.modelHold(OPUS),'an unrelated setting changes nothing');
  a.configure({enabled:true,autoSubmit:true});assert.equal(a.modelHold(OPUS),null,'Start tries once more');
  await assert.rejects(a.provider.request('decision',{context:{},options:a.agentModel('trading')}));assert.ok(a.modelHold(OPUS));assert.equal(alerts.length,2,'refused again after you acted: said again');
  a.configure({openaiModel:'gpt-6-sol'});assert.equal(a.modelHold(OPUS),null);assert.deepEqual(a.modelHoldState(),[]);
});

test('M3: compacting alone on a held model: a long review still reaches its decision, with older results by reference and nothing sent to that model',async()=>{
  const {a,db,ops}=world({request:()=>Promise.reject(retention())});dryRun(db,OLD);a.configure({routineModel:OPUS,routineEffort:'low'});
  await assert.rejects(a.compactResearch('r0',{items:['x']}),/AI_DATA_RETENTION/);assert.equal(ops.length,1);assert.equal(a.providerWaitFor('gpt-6-sol'),0,'the trading model does not wait');assert.match(a.modelHoldWords(OPUS),/Held: context compacting\. Reviews still run\./);
  const {researchReview}=require('../electron/research-review.cjs');let round=0;const seen=[];const args=k=>({symbol:k%2?'990060':'005930',sections:['s'+k]});
  const request=async({continuation})=>{round++;const base=continuation??[{role:'user',content:'c'.repeat(60000)}];
    if(round<4)return {toolCalls:[0,1,2,3].map(k=>({name:'get_company_research',callId:`r${round}-${k}`,args:args(k)})),continuation:[...base,...[0,1,2,3].map(k=>({type:'function_call',call_id:`r${round}-${k}`,name:'get_company_research',arguments:JSON.stringify(args(k))}))],usage:{}};return {decision:{action:'Hold'},usage:{}};};
  const r=await researchReview({context:{universe:[{symbol:'005930'},{symbol:'990060'}],discovery:{enabled:true}},evidence:{get:async()=>({})},request,log:()=>{},compact:p=>{return a.compactResearch('rev',p).catch(e=>{seen.push(e.message);throw e;});},discovery:{get_company_research:async x=>({notes:'n'.repeat(14000),asked:x})}});
  assert.equal(r.decision.action,'Hold');assert.ok(seen.length>0&&seen.every(m=>m==='PROVIDER_WAIT'),String(seen));assert.equal(ops.length,1,'nothing more was sent');
});

test('M3: a dry run refused on a model no agent uses says its own failure: no alert, nothing on Home; other failures hold nothing',async()=>{
  const {a,alerts}=world({request:()=>Promise.reject(retention())});await assert.rejects(a.provider.request('decision',{context:{},options:{openaiModel:OPUS}}));
  assert.ok(a.modelHold(OPUS));assert.deepEqual(alerts,[]);assert.deepEqual(a.modelHoldState(),[]);assert.equal(a.providerWaitFor('gpt-6-sol'),0);
  const b=world({request:()=>Promise.reject(new Error('AI_BAD_REQUEST'))}).a;await assert.rejects(b.provider.request('decision',{context:{},options:{openaiModel:OPUS}}));assert.equal(b.modelHold(OPUS),null);
  const main=fs.readFileSync(path.join(__dirname,'../electron/main.cjs'),'utf8'),dash=fs.readFileSync(path.join(__dirname,'../src/Dashboard.tsx'),'utf8');
  assert.ok(main.includes("id:'model-hold-'+h.model")&&main.includes('if(selectProvider)automation.clearModelHolds();')&&dash.includes('...holds.map(h=>h.summary)'),'Home reads it; a key you import ends it');
});
