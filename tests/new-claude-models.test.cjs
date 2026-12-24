'use strict';
// New Claude models, stages M1 and M2 (artifacts/reviews/2026-12-24-new-claude-models/plan.md): the rows of Claude Opus 5.6
// and Claude Sonnet 5.6 (priced and named, not offered yet), and the requests and answers of the 5.6 models. No network:
// every transport is a fake. No real call.
const test=require('node:test');const assert=require('node:assert/strict');
const A=require('../electron/anthropic-client.cjs');const M=require('../electron/ai-models.cjs');const C=require('../electron/ai-client.cjs');const AG=require('../electron/agent-models.cjs');
const E=require('../electron/ai-errors.cjs');
const KEY='sk-ant-fixture-key-0000';const NEW=['claude-opus-5-6','claude-sonnet-5-6'];
const CTX={universe:[{symbol:'990001'}],quotes:[{symbol:'990001',price:1000}]};
const reply=(content=[],extra={})=>({id:'msg',type:'message',role:'assistant',model:'claude-opus-5-6',content,stop_reason:'end_turn',stop_details:null,usage:{input_tokens:1000,output_tokens:400,service_tier:'standard'},...extra});
const transport=(...replies)=>{const sent=[];const fn=async(_url,init)=>{sent.push(JSON.parse(init.body));const r=replies.length>1?replies.shift():replies[0];
  return new Response(JSON.stringify(r.status?{type:'error',error:{type:r.type,message:r.message}}:r),{status:r.status??200,headers:{'content-type':'application/json'}});};fn.sent=sent;return fn;};
const offered=async run=>{M.offerAllForTests(true);try{return await run();}finally{M.offerAllForTests(false);}};
const opts=(model,extra={})=>({openaiModel:model,reasoningEffort:'medium',...extra});
const AGENT_CALLS={decide:(c,o)=>c.decide(CTX,o),scout:(c,o)=>c.scout({},o),narrative:(c,o)=>c.narrative({},o),compact:(c,o)=>c.compact({},o),reflect:(c,o)=>c.reflect({},o),classify:(c,o)=>c.classify({},o)};

test('M1: the new rows carry the published rates and the day they were read; a dated or unknown Claude id is still refused',()=>{
  const usage={inputTokens:1000000,outputTokens:100000,cachedTokens:500000,cacheWriteTokens:200000,cacheWrite1hTokens:100000,serviceTier:'standard'};
  const opus=M.costDetails('claude-opus-5-6',usage);assert.equal(opus.micro,300000*4+500000*0.2+100000*5+100000*8+100000*20);assert.equal(opus.pricingDate,'2026-12-24');assert.equal('longContext' in opus,false);
  assert.equal(opus.micro,M.costDetails('claude-opus-5-5',usage).micro,'the same rates as Opus 5.5');
  assert.equal(M.costDetails('claude-sonnet-5-6',usage).micro,300000*2+500000*0.1+100000*2.5+100000*4+100000*10);
  assert.equal(M.costDetails('claude-opus-5-5',usage).pricingDate,'2026-11-10');assert.equal(M.costDetails('claude-haiku-5-5',usage).pricingDate,'2026-11-15');assert.equal(M.costDetails('gpt-6-sol',{inputTokens:1,outputTokens:1}).pricingDate,'2026-10-16');
  for(const id of ['claude-opus-5-6-20261221','claude-opus-5-7','claude-sonnet-5-5']){assert.throws(()=>M.vendorOf(id),/INVALID_MODEL_SETTINGS/,id);assert.equal(M.costDetails(id,usage),null,id);}
  assert.deepEqual({...M.WORST_ANSWER},{'gpt-6-sol':7380,'claude-opus-5-5':4353},'no invented figure for a model that has not answered a review');
});

test('M1: neither new model can be chosen yet: not for trading, not for another agent, no reservation, no request',async()=>{
  const base={openaiModel:'gpt-6-luna',reasoningEffort:'low',routineModel:'gpt-6-luna',routineEffort:'low',...AG.AGENT_DEFAULTS};AG.validate(base);
  for(const id of NEW){
    assert.throws(()=>M.settings(opts(id)),/INVALID_MODEL_SETTINGS/);assert.throws(()=>M.assertTradingModel(id),/CLAUDE_MODEL_NOT_FOR_TRADING/);assert.throws(()=>M.reservationAt(opts(id),1000),/INVALID_MODEL_SETTINGS/);
    for(const key of ['scoutModel','narrativeModel','routineModel','reflectionModel'])assert.throws(()=>AG.validate({...base,[key]:id},{claudeAllowed:true}),/INVALID_MODEL_SETTINGS/,`${id} ${key}`);
    const t=transport(reply());const c=new A.AnthropicClient(KEY,t);for(const [kind,call] of Object.entries(AGENT_CALLS))await assert.rejects(call(c,opts(id)),e=>e.message==='INVALID_MODEL_SETTINGS',kind);assert.equal(t.sent.length,0,'nothing was sent');}
  assert.equal(M.mayServe('claude-sonnet-5-6','trading'),false);assert.equal(M.mayServe('claude-sonnet-5-6','scout'),true);assert.equal(M.mayServe('claude-opus-5-6','trading'),true);
  assert.equal(M.mayServe('claude-haiku-5-5','scout'),false);assert.equal(M.mayServe('claude-haiku-5-5','compacting'),true);assert.equal(M.mayServe('gpt-6-sol-2026-10-01','trading'),true);
});

test('M1: one name table: the engine\'s, sent with the state and used by the screens; an unknown id shows itself',async()=>{
  const S=await import('../src/model-company.mjs');assert.equal(M.displayName('claude-opus-5-6'),'Claude Opus 5.6');assert.equal(M.displayName('nope'),'nope');assert.equal(M.displayName(null),'');
  S.setModelNames(M.modelNames());for(const id of Object.keys(M.MODELS))assert.equal(S.modelName(id),M.MODELS[id].name);assert.equal(S.modelName('nope'),'nope');
  const fs=require('node:fs'),path=require('node:path');const read=f=>fs.readFileSync(path.join(__dirname,'..',f),'utf8');
  for(const f of ['electron/phone-commands.cjs','electron/automation.cjs','src/claudeConfirmLines.mjs','src/EngineSettings.tsx'])assert.doesNotMatch(read(f),/'claude-haiku-5-5':'Claude/,f+' keeps no copy of the names');
  assert.match(read('electron/automation.cjs'),/modelNames:require\('\.\/ai-models\.cjs'\)\.modelNames\(\)/);
});

test('M2: schema_enforcement_failed is its own failure for every agent: nothing read, no tool run, no resend, its cost kept',async()=>{
  for(const [kind,call] of Object.entries(AGENT_CALLS)){
    const t=transport(reply([{type:'text',text:'{"action":"Buy"'},{type:'tool_use',id:'t1',name:'run_screen',input:{}}],{stop_reason:'schema_enforcement_failed'}));
    await offered(()=>assert.rejects(call(new A.AnthropicClient(KEY,t),opts('claude-opus-5-6',{research:true})),e=>e.message==='AI_SCHEMA_FAILED'&&e.stopReason==='schema_enforcement_failed'&&e.usage.outputTokens===400&&e.model==='claude-opus-5-6'&&!e.toolCalls,kind));
    assert.equal(t.sent.length,1,kind+': sent once');}
  assert.ok(E.FORMAT_CODES.includes('AI_SCHEMA_FAILED'),'counted with the other unusable answers (review backoff)');assert.equal(E.publicCode(new Error('AI_SCHEMA_FAILED')),'AI_SCHEMA_FAILED');
  const {errorReply}=require('../electron/provider-error-reply.cjs');const r=errorReply('decision',Object.assign(new Error('AI_SCHEMA_FAILED'),{usage:{inputTokens:1,outputTokens:1},model:'claude-opus-5-6'}));assert.equal(r.code,'AI_SCHEMA_FAILED');assert.equal(r.usage.outputTokens,1);
});

test('M2: the refusal for missing data retention is named, on this computer only; another 400 stays a rejected request',async()=>{
  const refusal=message=>({status:400,type:'invalid_request_error',message});
  const t=transport(refusal('In order to access this model, your organization or workspace must have data retention enabled.'));
  await offered(()=>assert.rejects(new A.AnthropicClient(KEY,t).decide(CTX,opts('claude-opus-5-6')),e=>e.message==='AI_DATA_RETENTION'&&e.providerError.noCharge===true));assert.equal(t.sent.length,1,'not sent again in the text form');
  assert.match(E.messages.AI_DATA_RETENTION,/^Your Anthropic account is set to keep no data, and this model needs 30-day data retention\./);assert.ok(!E.FORMAT_CODES.includes('AI_DATA_RETENTION'));
  await offered(()=>assert.rejects(new A.AnthropicClient(KEY,transport(refusal('messages: field required'))).decide(CTX,opts('claude-opus-5-6')),e=>e.message==='AI_BAD_REQUEST'));
});

// The JSON Schema rules of the 5.6 models (structured-outputs/schema-rules, read 2026-12-24): any other keyword is a 400.
const ALLOWED=new Set(['type','properties','required','additionalProperties','items','enum','const','anyOf','allOf','$ref','$defs','definitions','default','description','title','format','minItems','minLength','maxLength']);
function problems(schema,at='$'){const out=[];const walk=(n,p)=>{if(!n||typeof n!=='object'||Array.isArray(n)){out.push(p+': not a schema');return;}
  for(const k of Object.keys(n))if(!ALLOWED.has(k))out.push(`${p}.${k}`);
  if(n.type==='object'&&n.additionalProperties!==false)out.push(p+': additionalProperties is not false');
  if('minItems' in n&&![0,1].includes(n.minItems))out.push(p+': minItems');
  if(n.anyOf&&Object.keys(n).some(k=>!['anyOf','title','description','default','$defs','definitions'].includes(k)))out.push(p+': anyOf beside other keywords');
  for(const v of [...(n.enum??[]),...('const' in n?[n.const]:[])])if(v!==null&&typeof v==='object')out.push(p+': a complex enum value');
  for(const k of ['properties','$defs','definitions'])for(const [name,sub] of Object.entries(n[k]??{}))walk(sub,`${p}.${name}`);
  if(n.items)walk(n.items,p+'[]');for(const k of ['anyOf','allOf'])(n[k]??[]).forEach((b,i)=>walk(b,`${p}.${k}${i}`));};walk(schema,at);return out;}

test('M2: every form sent to Claude uses only the keywords the 5.6 models accept',async()=>{
  assert.ok(problems({type:'string',nullable:true}).length&&problems({type:'object',properties:{}}).length&&problems({type:'number',minimum:1}).length&&problems({anyOf:[],type:'string'}).length,'the walk finds a bad form');
  let n=0;const check=(name,schema)=>{assert.deepEqual(problems(schema),[],name);n++;};
  for(const brief of [false,true])for(const targets of [false,true])for(const trail of [false,true])for(const more of [0,3]){const name=[brief,targets,trail,more].join('/');
    check('decision '+name,A.flatDecisionSchema(brief,targets,trail,more));}
  // The other agents: the form in the request itself.
  await offered(async()=>{for(const [kind,call] of Object.entries(AGENT_CALLS)){const t=transport(reply([],{stop_reason:'refusal'}));await call(new A.AnthropicClient(KEY,t),opts('claude-opus-5-6',{research:true})).catch(()=>{});
    check(kind+' answer',t.sent[0].output_config.format.schema);}});
  assert.equal(n,22);
});

test('M2: the plain-text form is remembered per model: a refusal on one says nothing about the other',async()=>{
  const tooBig={status:400,type:'invalid_request_error',message:'Schema is too complex for compilation.'},no=reply([],{stop_reason:'refusal'});
  const t=transport(tooBig,no,no,no);const c=new A.AnthropicClient(KEY,t);
  await offered(async()=>{for(const id of ['claude-opus-5-6','claude-opus-5-5','claude-opus-5-6'])await c.decide(CTX,opts(id)).catch(()=>{});});
  assert.deepEqual(t.sent.map(b=>[b.model,Boolean(b.output_config.format)]),[['claude-opus-5-6',true],['claude-opus-5-6',false],['claude-opus-5-5',true],['claude-opus-5-6',false]]);
  assert.equal(c.textFormToday('decide','claude-opus-5-6'),true);assert.equal(c.textFormToday('decide','claude-opus-5-5'),false);assert.equal(c.textFormToday('decide'),true);assert.equal(c.textFormToday('scout'),false);
});

test('M2: a keep-alive is sent only for the model whose instructions were kept',async()=>{
  const t=transport(reply([],{model:'claude-opus-5-5',stop_reason:'end_turn',content:[{type:'text',text:'{}'}]}),reply([],{stop_reason:'max_tokens'}));const c=new A.AnthropicClient(KEY,t);
  await c.decide(CTX,opts('claude-opus-5-5',{cacheHour:true,keepPrefix:true})).catch(()=>{});assert.ok(c.keepAlivePrefix);
  assert.deepEqual(await c.keepAlive({model:'claude-opus-5-6'}),{skipped:'OTHER_MODEL'});assert.equal(t.sent.length,1);
  await c.keepAlive({model:'claude-opus-5-5'});assert.equal(t.sent.length,2);assert.equal(t.sent[1].model,'claude-opus-5-5');
  assert.match(require('node:fs').readFileSync(require('node:path').join(__dirname,'../electron/provider-worker.cjs'),'utf8'),/keepAlive\(\{model:data\.options\?\.openaiModel,/);
});

test('M2: a review on Opus 5.6 sends what one on Opus 5.5 sends, but for the model id: drop_block and its beta included',async()=>{
  const bodies=[];await offered(async()=>{for(const id of ['claude-opus-5-5','claude-opus-5-6']){const t=transport(reply([],{stop_reason:'refusal'}));await new A.AnthropicClient(KEY,t).decide(CTX,opts(id,{research:true,cacheHour:true})).catch(()=>{});bodies.push(t.sent[0]);}});
  const [old,now]=bodies;assert.equal(now.model,'claude-opus-5-6');assert.deepEqual({...now,model:old.model},old);
  assert.deepEqual(now.thinking,{type:'adaptive',block_binding:{prefix_mismatch_behavior:'drop_block'}});assert.equal(now.output_config.effort,'medium','effort is always stated: the default differs by model');
  assert.ok(C.reviewTools(CTX).length>0&&now.tools.length>0);
});
