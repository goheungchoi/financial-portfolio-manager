// A1 (2026-12-09, artifacts/reviews/2026-12-09-review-size/design.md): the first request has a shaping limit (the size
// the context is shortened toward, Claude 80,000) and a refusal limit above it (Claude 96,000). A context still over the
// shaping limit after every step is sent when it is at or under the refusal limit; shape, the size failure, the
// reservation and the client check agree on that number. Invented data only.
const test=require('node:test');const assert=require('node:assert/strict');
const M=require('../electron/ai-models.cjs');const RC=require('../electron/review-context.cjs');const {fitRequest}=require('../electron/research-review.cjs');const cf=require('../electron/context-fit.cjs');
const A=require('../electron/anthropic-client.cjs');
const CLAUDE={openaiModel:'claude-opus-5-5',reasoningEffort:'medium'},SOL={openaiModel:'gpt-6-sol',reasoningEffort:'medium'};
const claudeShape=c=>RC.shape(c,{limit:M.reviewByteLimit({},CLAUDE),refuse:M.reviewRefusalLimit({},CLAUDE),keep:M.contextKeep(CLAUDE)});
// A context whose size cannot come down: everything is in the mandatory snapshot (positions), padded to exactly `total`
// wire bytes.
function sized(total){const base={environment:'kis',market:'KR',currency:'KRW',cash:1000000,equity:5000000,orders:[],universe:[{symbol:'990001'}],positions:{'990001':{quantity:1,notes:''}}};
  const pad=total-RC.wire(base);assert.ok(pad>0);const c={...base,positions:{'990001':{quantity:1,notes:'x'.repeat(pad)}}};assert.equal(RC.wire(c),total);return c;}

test('the limits: Claude shapes toward 80,000 and refuses over 96,000; OpenAI 70,000 for both; follow-ups 140,000',()=>{
  assert.equal(M.reviewByteLimit({},CLAUDE),80000);assert.equal(M.reviewRefusalLimit({},CLAUDE),96000);assert.equal(M.reviewRefusalLimit({},'claude-opus-5-5'),96000);
  for(const m of [SOL,{openaiModel:'gpt-6-luna'},undefined]){assert.equal(M.reviewRefusalLimit({},m),70000);assert.equal(M.reviewRefusalLimit({},m),M.reviewByteLimit({},m));}
  for(const m of [CLAUDE,SOL,undefined])assert.equal(M.reviewRefusalLimit({continuation:[]},m),140000);
  assert.equal(cf.LIMIT,140000,'the follow-up limit is unchanged');
});
test('over the shaping limit after every step but under the refusal limit: sent, with the same steps, and the report says so',()=>{
  const c=sized(90000);const today=RC.shape(c,{limit:80000,keep:M.contextKeep(CLAUDE)}),now=claudeShape(c);
  assert.equal(today.fits,false,'refused before A1');assert.equal(now.fits,true,'sent now');
  assert.deepEqual(now.steps,today.steps);assert.equal(RC.wire(now.context),RC.wire(today.context));assert.deepEqual(now.context,today.context);
  assert.equal(now.report.limitBytes,96000);assert.equal(now.report.shapingLimitBytes,80000);
  assert.equal(now.report.overShaping,'over the shaping size after every step: 90,000 of 80,000 (sent; refusal limit 96,000)');
});
test('exactly at the refusal limit it is sent; one byte over it fails with the refusal limit in the report',()=>{
  assert.equal(claudeShape(sized(96000)).fits,true);
  const over=claudeShape(sized(96001));assert.equal(over.fits,false);assert.equal(over.report.overShaping,undefined,'not sent: no "sent" line');
  const e=RC.sizeFailure(over);assert.equal(e.message,'CONTEXT_MANDATORY_TOO_LARGE','the mandatory part alone is over the refusal limit');assert.equal(e.detail.limitBytes,96000);
  // Mandatory under the refusal limit, the whole over it: CONTEXT_OVER_BUDGET, judged against 96,000.
  const mixed={...sized(95900),news:Array.from({length:60},(_,i)=>({title:'n'.repeat(400)+i,source:'s',symbols:[]}))};const s=claudeShape(mixed);assert.equal(s.fits,false,JSON.stringify(s.report));assert.ok(s.mandatoryBytes>80000&&s.mandatoryBytes<96000,String(s.mandatoryBytes));
  const f=RC.sizeFailure(s);assert.equal(f.message,'CONTEXT_OVER_BUDGET');assert.equal(f.detail.limitBytes,96000);
});
test('a context under the shaping limit: no over-shaping line, and OpenAI shaping has no shaping field at all',()=>{
  const c=sized(60000);const s=claudeShape(c);assert.equal(s.fits,true);assert.equal(s.report.overShaping,undefined);assert.equal(s.report.shapingLimitBytes,80000);
  const g=RC.shape(c);assert.equal(g.report.shapingLimitBytes,undefined);assert.equal(g.report.limitBytes,70000);
});
test('the reservation accepts exactly what shape accepts at the refusal limit',()=>{
  for(const [n,ok] of [[96000,true],[96001,false]]){const c=sized(n);assert.equal(claudeShape(c).fits,ok);
    const run=()=>M.reservation(CLAUDE,c,{maxBytes:M.reviewRefusalLimit({},CLAUDE)});if(ok)assert.doesNotThrow(run);else assert.throws(run,/CONTEXT_TOO_LARGE/);}
});
test('the Claude client check accepts exactly what shape accepts, in a research review too (the cache mark is not counted twice)',async()=>{
  const reply={id:'msg_fixture',type:'message',role:'assistant',model:'claude-opus-5-5',content:[{type:'text',text:'{}'}],stop_reason:'end_turn',stop_details:null,usage:{input_tokens:1,output_tokens:1},input_transformations:[]};
  for(const research of [false,true])for(const [n,ok] of [[96000,true],[96001,false]]){const sent=[];
    const transport=async(url,init)=>{sent.push(init);return new Response(JSON.stringify(reply),{status:200,headers:{'content-type':'application/json'}});};
    const client=new A.AnthropicClient('sk-ant-api03-'+'k'.repeat(40),transport);
    const result=await client.decide(sized(n),{...CLAUDE,research}).then(()=>null,e=>e);
    if(ok)assert.notEqual(result?.message,'CONTEXT_OVER_BUDGET',`${n} research ${research}: not refused by the size check`);
    else{assert.equal(result?.message,'CONTEXT_OVER_BUDGET');assert.equal(result.detail.limitBytes,96000);assert.equal(result.detail.wireBytes,n);assert.equal(sent.length,0,'nothing sent');}}
});
test('follow-up room: a 96,000-byte first request, three research turns and their results fit under 140,000 after fitting',async()=>{
  // Measured on the record (private note): a Claude reply that asks for tools is at most about 2,300 output tokens; 9,000
  // bytes per turn here, three turns, and four 16,000-byte results per round (the per-call ceiling).
  const items=[{role:'user',content:[{type:'text',text:'c'.repeat(96000-60),cache_control:{type:'ephemeral'}}]}];let keepFrom=0;
  for(let round=0;round<3;round++){keepFrom=items.length;items.push({role:'assistant',content:[{type:'thinking',thinking:'t'.repeat(9000),signature:'s'}]});
    for(let k=0;k<4;k++){const id=`call_${round}_${k}`;items.push({type:'function_call',call_id:id,name:'get_company_research',arguments:'{}'},{type:'function_call_output',call_id:id,output:JSON.stringify({rows:'r'.repeat(16000)})});}}
  assert.ok(cf.size(items)>cf.LIMIT,'over the follow-up limit before fitting');
  const fitted=await fitRequest(items,{keepFrom,compact:null,log:()=>{}});assert.ok(cf.size(fitted)<=cf.LIMIT,`after fitting: ${cf.size(fitted)}`);
});
