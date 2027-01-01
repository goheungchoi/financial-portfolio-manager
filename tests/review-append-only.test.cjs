// Review-size design 2 (2026-12-29): on Claude, a review's follow-up requests keep every earlier item byte for byte, so its
// reasoning is not dropped and the cache holds the conversation. OpenAI models keep the 140,000-byte rules.
const test=require('node:test'),assert=require('node:assert/strict');
const {researchReview,claudeRoom}=require('../electron/research-review.cjs');const cf=require('../electron/context-fit.cjs'),M=require('../electron/ai-models.cjs');
const CLAUDE={openaiModel:'claude-opus-5-6',reasoningEffort:'medium'},SOL={openaiModel:'gpt-6-sol',reasoningEffort:'medium'},LIMIT=208000;
const bytes=n=>'x'.repeat(Math.max(0,n));
// Results of several shapes: long text, many short quoted fields (quoting makes the item much larger), Korean, small.
const sections=(n,part)=>({status:'ok',...Object.fromEntries(Array.from({length:n},(_,i)=>['part'+i,part(i)]))});
const SHAPES=[()=>sections(60,i=>({note:'evidence '.repeat(30)+i})),()=>sections(60,i=>Object.fromEntries(Array.from({length:12},(_,k)=>['f'+k,'"'+i+'"']))),()=>sections(60,i=>({name:'삼성전자 실적 요약 '.repeat(8),value:i*1.5})),()=>({status:'ok',value:1})];
async function run({model=CLAUDE,rounds=3,calls=4,first=96000,turn=2000,shape=null,drop=0,final=null}){
  const sent=[],logs=[],compacted=[],names=['005930','000660','035420','005380','051910','006400','035720','000270','068270','105560','055550','012330'];let k=0;
  const start=[{role:'user',content:[{type:'text',text:bytes(first-90)}]}];
  const request=async o=>{const input=o.continuation??start;sent.push(JSON.parse(JSON.stringify(input)));const n=sent.length,usage={inputTokens:1,outputTokens:1,cachedTokens:0};
    if(n<=rounds&&!o.final){const c=Array.from({length:calls},(_,i)=>({name:'get_company_research',callId:`t_${n}_${i}`,args:{symbol:names[i],sections:['s'+n]}}));
      return {toolCalls:c,usage,droppedThinking:0,continuation:[...input,{type:'anthropic_turn',content:[{type:'thinking',thinking:'',signature:bytes(turn)},...c.map(x=>({type:'tool_use',id:x.callId,name:x.name,input:x.args}))]}]};}
    return {decision:{action:'Hold'},usage,droppedThinking:drop,continuation:[...input,{type:'anthropic_turn',content:[]}],...final};};
  const r=await researchReview({context:{universe:[]},model,evidence:{get:async()=>({})},request,log:(kind,title,body)=>logs.push([title,body]),compact:async({results})=>{compacted.push(results.length);return {summaries:results.map(x=>({callId:x.callId,summary:'short'}))};},
    discovery:{get_company_research:async()=>(shape??SHAPES[k++%SHAPES.length])()}});
  return {r,sent,logs,compacted};
}
const unchanged=sent=>{for(let i=1;i<sent.length;i++)assert.equal(JSON.stringify(sent[i].slice(0,sent[i-1].length)),JSON.stringify(sent[i-1]),`request ${i+1} starts with request ${i} as it was sent`);};
test('no earlier item changes and no request is over the limit: 1-3 research rounds, 1-12 calls, first request 40,000-96,000 bytes',async()=>{
  for(const rounds of [1,2,3])for(const calls of [1,2,3,4,5,8,12])for(const first of [40000,80000,96000])for(const shape of [null,SHAPES[1]]){
    const {r,sent,logs,compacted}=await run({rounds,calls,first,turn:5333-900*Math.min(calls,4)/4-60*calls,shape}),at=`${rounds}/${calls}/${first}`;
    assert.equal(sent.length,rounds+1,at);unchanged(sent);for(const s of sent)assert.ok(cf.size(s)<=LIMIT,at+' '+cf.size(s));
    assert.equal(compacted.length,0,at+': no paid condensing');assert.ok(!logs.some(([t])=>t==='Research context condensed'),at);assert.equal(r.metrics.contextRewrites,0);assert.equal(r.metrics.droppedThinking,0);}
});
test('each large result keeps at least 8,000 bytes in the fullest review, and more, up to 16,000, when there is room; the room is split evenly over the calls still possible',async()=>{
  const sizes=s=>s.at(-1).filter(i=>i.type==='function_call_output').map(i=>cf.size(i));
  const full=sizes((await run({shape:SHAPES[0],turn:4500})).sent);assert.equal(full.length,12);for(const n of full)assert.ok(n>7000&&n<=16000,String(n));assert.ok(full.reduce((a,b)=>a+b,0)>=12*7400,String(full));
  const one=sizes((await run({calls:1,shape:SHAPES[0]})).sent);assert.ok(one[0]>8500&&one.at(-1)>15000,String(one));for(const n of one)assert.ok(n<=16000,String(n));
  assert.equal(claudeRoom(96000+5333,{limit:LIMIT,round:0,calls:4}),8000);assert.equal(claudeRoom(LIMIT-5000,{limit:LIMIT,round:2,calls:4}),null);assert.equal(claudeRoom(LIMIT-8000,{limit:LIMIT,round:2,calls:4}),2000);
  assert.equal(claudeRoom(65000,{limit:LIMIT,round:0,calls:4,turnBytes:25000}),7750,'later turns are kept at the size seen');
});
test('larger model turns make the later results shorter, not the earlier ones; past the limit the old steps are the last resort',async()=>{
  const {sent,logs}=await run({turn:12000,shape:SHAPES[0]});unchanged(sent);assert.ok(!logs.some(([t])=>t==='Research context condensed'));
  const over=await run({turn:33000,shape:SHAPES[0],drop:2});for(const s of over.sent)assert.ok(cf.size(s)<=LIMIT);assert.ok(over.r.metrics.contextRewrites>=1);assert.equal(over.r.metrics.droppedThinking,2);
  const line=over.logs.filter(([t])=>t==='Review size · reasoning dropped');assert.equal(line.length,1);assert.match(line[0][1],/^Claude dropped 2 of its earlier reasoning blocks in this review, after earlier results were shortened to fit 208,000 bytes \(\d times?\)\.$/);
  const quiet=await run({drop:0});assert.ok(!quiet.logs.some(([t])=>t.startsWith('Review size')));
  const odd=await run({rounds:1,drop:1});assert.match(odd.logs.find(([t])=>t.startsWith('Review size'))[1],/dropped 1 of its earlier reasoning block in this review, although no earlier result was shortened\.$/);
});
// 2027-01-01: the first request may be up to 120,000 bytes; its extra bytes are added to the follow-up limit, no more.
test('the follow-up limit of a review: 208,000 up to a first request of 96,000 bytes, then a byte for a byte up to 232,000; OpenAI 140,000',async()=>{
  for(const [first,limit] of [[undefined,LIMIT],[40000,LIMIT],[96000,LIMIT],[96001,LIMIT+1],[108000,220000],[120000,232000],[150000,232000]])assert.equal(M.researchFollowUpLimit(CLAUDE,first),limit,String(first));
  for(const m of [SOL,null,undefined])assert.equal(M.researchFollowUpLimit(m,120000),140000);
  const {firstRequestBytes}=require('../electron/research-review.cjs'),RC=require('../electron/review-context.cjs'),context={note:'"한글" '+bytes(500)},text=JSON.stringify(context);
  assert.equal(firstRequestBytes([{role:'user',content:[{type:'text',text,cache_control:{type:'ephemeral'}}]},{role:'assistant',content:'x'}]),RC.wire(context),'the cache mark is not counted');assert.equal(firstRequestBytes([{role:'user',content:text}]),RC.wire(context));
  for(const calls of [1,4,12])for(const shape of [null,SHAPES[1]]){const {sent,logs,compacted,r}=await run({first:120000,calls,turn:5333-900*Math.min(calls,4)/4-60*calls,shape});
    assert.equal(sent.length,4);unchanged(sent);for(const s of sent)assert.ok(cf.size(s)<=232000,String(cf.size(s)));assert.equal(compacted.length,0);assert.equal(r.metrics.contextRewrites,0);assert.ok(!logs.some(([t])=>t==='Research context condensed'));}
  const big=await run({first:120000,turn:33000,shape:SHAPES[0],drop:1});for(const s of big.sent)assert.ok(cf.size(s)<=232000);assert.match(big.logs.find(([t])=>t==='Review size · reasoning dropped')[1],/to fit 23\d,\d{3} bytes/);
});
test('OpenAI models keep the 140,000-byte rules and their metrics',async()=>{
  assert.equal(M.reviewByteLimit({continuation:[]},SOL),140000);assert.equal(M.reviewByteLimit({continuation:[]}),140000);assert.equal(M.reviewRefusalLimit({continuation:[]},SOL),140000);assert.equal(M.reviewByteLimit({continuation:[]},CLAUDE),232000);assert.equal(M.reviewRefusalLimit({continuation:[]},CLAUDE),232000);
  const none=await run({model:null,first:70000,shape:SHAPES[0]}),sol=await run({model:SOL,first:70000,shape:SHAPES[0]});assert.deepEqual(sol.sent,none.sent);for(const s of sol.sent)assert.ok(cf.size(s)<=140000);assert.ok(sol.logs.some(([t])=>t==='Research context condensed'));
});
// Review round 1 of design 2 (2026-12-29).
test('a result with many top-level parts is within its room, its left-out names included, on Claude only; it is quick',()=>{
  const RC=require('../electron/review-context.cjs'),size=v=>Buffer.byteLength(JSON.stringify(JSON.stringify(v)));
  const many=(n,len)=>Object.fromEntries(Array.from({length:n},(_,i)=>['a rather long part name '+i,{note:bytes(len)}]));
  for(const v of [many(400,2800),many(4000,20),{status:'ok',...many(60, 300)},bytes(50000),Array.from({length:900},(_,i)=>i+'"')])for(const room of [800,1500,2000,8000,16000]){
    const b=RC.bound(v,room,{ref:'result-1',strict:true});assert.ok(size(b)<=room,room+': '+size(b));if(size(v)>room)assert.equal(b.fullResult.section,'result-1');}
  const b=RC.bound(many(400,2800),2000,{ref:'result-1',strict:true});assert.ok(b.omittedNotListed>0);assert.equal((b.omittedParts?.length??0)+b.omittedNotListed+Object.keys(b).filter(k=>k.startsWith('a rather')).length,400);
  assert.ok(size(RC.bound(many(400,2800),2000,{ref:'result-1'}))>2000,'without strict (OpenAI, the scout): as before');
  const start=performance.now();RC.bound(many(4000,20),16000,{ref:'result-1',strict:true});assert.ok(performance.now()-start<3000);
});
test('results of many parts, large model turns and tiny answers near the limit do not touch earlier results',async()=>{
  const parts=()=>Object.fromEntries(Array.from({length:400},(_,i)=>['part number '+i,{note:bytes(2800)}]));
  const outputs=s=>s.at(-1).filter(i=>i.type==='function_call_output').map(i=>cf.size(i));const calm=x=>{unchanged(x.sent);assert.equal(x.r.metrics.contextRewrites,0);assert.equal(x.compacted.length,0);for(const s of x.sent)assert.ok(cf.size(s)<=LIMIT);};
  const wide=await run({shape:parts});calm(wide);for(const n of outputs(wide.sent))assert.ok(n<=16000,String(n));
  const turns=await run({first:40000,turn:25000,shape:SHAPES[0]});calm(turns);for(const n of outputs(turns.sent))assert.ok(n>6500,String(outputs(turns.sent)));
  // Under 1,500 bytes a call left, but the answers are tiny: nothing is shortened.
  let k=0;const tiny=await run({first:96000,turn:35200,calls:4,shape:()=>k++<4?{status:'ok',value:1}:{status:'ok',value:2}});calm(tiny);assert.ok(cf.size(tiny.sent.at(-1))>LIMIT-6000,'near the limit: '+cf.size(tiny.sent.at(-1)));
});
test('a call id answered "not run" and used again keeps the pointer to its own full result',()=>{
  const RC=require('../electron/review-context.cjs'),store=RC.resultStore(null,{strict:true});store.keep('a',{x:1},8000);store.none('b');store.keep('b',{status:'ok',...SHAPES[0]()},8000);
  assert.deepEqual(store.refs().get('b'),[null,'result-2']);assert.equal(store.again('b',2000,0),null);assert.equal(store.again('b',2000,1).fullResult.section,'result-2');
});
test('a plan correction after a full review keeps the conversation as sent when the first request leaves room',async()=>{
  let asked=0;const context={universe:[]};const sent=[],logs=[];const start=[{role:'user',content:[{type:'text',text:bytes(70000)}]}];
  const request=async o=>{const input=o.continuation??start;sent.push(JSON.parse(JSON.stringify(input)));const n=sent.length,usage={inputTokens:1,outputTokens:1,cachedTokens:0};
    if(n<=3){const c=Array.from({length:4},(_,i)=>({name:'get_company_research',callId:`t_${n}_${i}`,args:{symbol:'S'+i,sections:['s'+n]}}));return {toolCalls:c,usage,droppedThinking:0,continuation:[...input,{type:'anthropic_turn',content:[{type:'thinking',thinking:'',signature:bytes(4000)}]}]};}
    if(n===5)asked++;return {decision:n===4?{action:'Hold',withheld:{quantity:1,symbol:'005930',reason:'the plan has no stop'}}:{action:'Buy',symbol:'005930',quantity:1},usage,droppedThinking:0,continuation:[...input,{type:'anthropic_turn',content:[{type:'text',text:bytes(11000)}]}]};};
  const r=await researchReview({context,model:CLAUDE,evidence:{get:async()=>({})},request,log:(k,title)=>logs.push(title),compact:async()=>{throw new Error('no condensing');},discovery:{get_company_research:async()=>SHAPES[0]()}});
  assert.equal(asked,1);assert.ok(r.decision.planCorrected);unchanged(sent);assert.ok(!logs.includes('Research context condensed'));
});
