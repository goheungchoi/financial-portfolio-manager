// A1 (2026-12-09, artifacts/reviews/2026-12-09-review-size/design.md): the first request has a shaping limit (the size
// the context is shortened toward, Claude 80,000) and a refusal limit above it (Claude 120,000; 96,000 until 2027-01-01). A context still over the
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

test('the limits: Claude shapes toward 80,000 and refuses over 120,000; OpenAI 70,000 for both; follow-ups 232,000 on Claude, 140,000 on OpenAI',()=>{
  assert.equal(M.reviewByteLimit({},CLAUDE),80000);assert.equal(M.reviewRefusalLimit({},CLAUDE),120000);assert.equal(M.reviewRefusalLimit({},'claude-opus-5-5'),120000);
  for(const m of [SOL,{openaiModel:'gpt-6-luna'},undefined]){assert.equal(M.reviewRefusalLimit({},m),70000);assert.equal(M.reviewRefusalLimit({},m),M.reviewByteLimit({},m));}
  for(const m of [SOL,undefined])assert.equal(M.reviewRefusalLimit({continuation:[]},m),140000);assert.equal(M.reviewRefusalLimit({continuation:[]},CLAUDE),232000);
  assert.equal(cf.LIMIT,140000,'the OpenAI follow-up limit is unchanged');
});
test('over the shaping limit after every step but under the refusal limit: sent, with the same steps, and the report says so',()=>{
  const c=sized(90000);const today=RC.shape(c,{limit:80000,keep:M.contextKeep(CLAUDE)}),now=claudeShape(c);
  assert.equal(today.fits,false,'refused before A1');assert.equal(now.fits,true,'sent now');
  assert.deepEqual(now.steps,today.steps);assert.equal(RC.wire(now.context),RC.wire(today.context));assert.deepEqual(now.context,today.context);
  assert.equal(now.report.limitBytes,120000);assert.equal(now.report.shapingLimitBytes,80000);
  assert.equal(now.report.overShaping,'over the shaping size after every step: 90,000 of 80,000 (sent; refusal limit 120,000)');
});
test('exactly at the refusal limit it is sent; one byte over it fails with the refusal limit in the report',()=>{
  assert.equal(claudeShape(sized(120000)).fits,true);
  const over=claudeShape(sized(120001));assert.equal(over.fits,false);assert.equal(over.report.overShaping,undefined,'not sent: no "sent" line');
  const e=RC.sizeFailure(over);assert.equal(e.message,'CONTEXT_MANDATORY_TOO_LARGE','the mandatory part alone is over the refusal limit');assert.equal(e.detail.limitBytes,120000);
  // Mandatory under the refusal limit, the whole over it: CONTEXT_OVER_BUDGET, judged against 120,000.
  const mixed={...sized(119900),news:Array.from({length:60},(_,i)=>({title:'n'.repeat(400)+i,source:'s',symbols:[]}))};const s=claudeShape(mixed);assert.equal(s.fits,false,JSON.stringify(s.report));assert.ok(s.mandatoryBytes>80000&&s.mandatoryBytes<120000,String(s.mandatoryBytes));
  const f=RC.sizeFailure(s);assert.equal(f.message,'CONTEXT_OVER_BUDGET');assert.equal(f.detail.limitBytes,120000);
});
// 2027-01-01: an account with many holdings and armed orders is over the old limit after every shaping step.
test('a made-up account of 20 holdings, 50 stocks and 30 armed orders: over 96,000 bytes after every step, sent now, the same bytes as shaping left',()=>{
  const sym=i=>String(990001+i),txt=(n,i)=>('note '+i+' ').repeat(Math.ceil(n/8)).slice(0,n);
  const c={environment:'kis',market:'KR',currency:'KRW',cash:1000000,equity:5000000,orders:[],universe:Array.from({length:50},(_,i)=>({symbol:sym(i),name:'Stock '+i,note:txt(300,i)})),
    positions:Object.fromEntries(Array.from({length:20},(_,i)=>[sym(i),{quantity:i+1,averagePrice:1000+i,notes:txt(2600,i)}])),
    agentDesk:{conditionalOrders:{allowed:true,armed:Array.from({length:30},(_,i)=>({id:'o'+i,symbol:sym(i),side:'Sell',quantity:1,note:txt(1200,i)}))}},
    news:Array.from({length:40},(_,i)=>({title:txt(300,i),source:'s',symbols:[]}))};
  const old=RC.shape(c,{limit:80000,refuse:96000,keep:M.contextKeep(CLAUDE)}),now=claudeShape(c),n=RC.wire(now.context);
  assert.ok(n>96000&&n<120000,String(n));assert.equal(old.fits,false,'refused before');assert.equal(now.fits,true,'sent now');
  assert.deepEqual(now.steps,old.steps);assert.equal(JSON.stringify(now.context),JSON.stringify(old.context));
  const sol=RC.shape(c,{limit:70000});assert.equal(sol.fits,false,'OpenAI: refused as before');
});
test('a context under the shaping limit: no over-shaping line, and OpenAI shaping has no shaping field at all',()=>{
  const c=sized(60000);const s=claudeShape(c);assert.equal(s.fits,true);assert.equal(s.report.overShaping,undefined);assert.equal(s.report.shapingLimitBytes,80000);
  const g=RC.shape(c);assert.equal(g.report.shapingLimitBytes,undefined);assert.equal(g.report.limitBytes,70000);
});
test('the reservation accepts exactly what shape accepts at the refusal limit',()=>{
  for(const [n,ok] of [[120000,true],[120001,false]]){const c=sized(n);assert.equal(claudeShape(c).fits,ok);
    const run=()=>M.reservation(CLAUDE,c,{maxBytes:M.reviewRefusalLimit({},CLAUDE)});if(ok)assert.doesNotThrow(run);else assert.throws(run,/CONTEXT_TOO_LARGE/);}
});
test('the Claude client check accepts exactly what shape accepts, in a research review too (the cache mark is not counted twice)',async()=>{
  const reply={id:'msg_fixture',type:'message',role:'assistant',model:'claude-opus-5-5',content:[{type:'text',text:'{}'}],stop_reason:'end_turn',stop_details:null,usage:{input_tokens:1,output_tokens:1},input_transformations:[]};
  for(const research of [false,true])for(const [n,ok] of [[120000,true],[120001,false]]){const sent=[];
    const transport=async(url,init)=>{sent.push(init);return new Response(JSON.stringify(reply),{status:200,headers:{'content-type':'application/json'}});};
    const client=new A.AnthropicClient('sk-ant-api03-'+'k'.repeat(40),transport);
    const result=await client.decide(sized(n),{...CLAUDE,research}).then(()=>null,e=>e);
    if(ok){assert.notEqual(result?.message,'CONTEXT_OVER_BUDGET',`${n} research ${research}: not refused by the size check`);assert.equal(sent.length,1,'one request sent');}
    else{assert.equal(result?.message,'CONTEXT_OVER_BUDGET');assert.equal(result.detail.limitBytes,120000);assert.equal(result.detail.wireBytes,n);assert.equal(sent.length,0,'nothing sent');}}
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
// A1b (reviewer findings on A1): today's target before a round can be out of reach (a large first request, or large
// model turns in a late round). Then no condensing call is made (today it was paid for and every older result was
// referenced anyway); nothing is logged as condensed when nothing changed.
test('A1b: a first request near 96,000 through three research rounds: within the limit, no wasted condensing call, no empty log',async()=>{
  const {researchReview}=require('../electron/research-review.cjs');const sent=[],logs=[];let round=0,fetched=0,compacts=0;
  const first=[{role:'user',content:[{type:'text',text:'c'.repeat(95000),cache_control:{type:'ephemeral'}}]}];
  const request=async({continuation})=>{if(continuation)sent.push(cf.size(continuation));round++;const prior=continuation??first;
    if(round<4){const calls=[0,1,2,3].map(k=>({name:'get_company_research',callId:`r${round}${k}`,args:{symbol:'990101',sections:['s'+round+k]}}));
      return {toolCalls:calls,continuation:[...prior,{role:'assistant',content:[{type:'thinking',thinking:'t'.repeat(6000),signature:'s'}]},...calls.map(c=>({type:'function_call',call_id:c.callId,name:c.name,arguments:JSON.stringify(c.args)}))],usage:{}};}
    return {decision:{action:'Hold'},continuation:prior,usage:{}};};
  const r=await researchReview({context:{universe:[{symbol:'990101'}],discovery:{enabled:true}},evidence:{get:async()=>({})},request,log:(kind,title,body)=>logs.push([title,body]),
    compact:async({results})=>{compacts++;return {summaries:results.map(x=>({callId:x.callId,summary:'s'.repeat(600)}))};},
    discovery:{get_company_research:async()=>{fetched++;return {overview:{price:1000+fetched},...Object.fromEntries(Array.from({length:12},(_,k)=>['p'+k,'a'.repeat(900)]))};}}});
  assert.equal(r.decision.action,'Hold');assert.equal(sent.length,3);assert.ok(sent.every(n=>n<=cf.LIMIT),'every follow-up within the limit: '+sent.join(','));
  for(const [title,body] of logs.filter(([t])=>t==='Research context condensed'))assert.notEqual(body,'[]',title);
  assert.equal(compacts,0,'today\'s target is out of reach before rounds 2 and 3: no condensing call');
});
test('A1b: context-fit reports no step when nothing older can be shortened; floor is the least fit can reach, condensed summaries included',async()=>{
  const items=[{role:'user',content:'c'.repeat(130000)},{type:'function_call',call_id:'a',name:'get_company_research',arguments:'{}'}];
  const r=await cf.fit(items,{keepFrom:items.length});assert.deepEqual(r.steps,[],'nothing to shorten: no step');assert.equal(cf.size(r.items),cf.size(items));
  // An older large result, an older condensed summary (fit references those too) and a tiny result (its reference is
  // larger than it).
  const call=id=>({type:'function_call',call_id:id,name:'get_company_research',arguments:'{}'});
  const more=[...items,{type:'function_call_output',call_id:'a',output:JSON.stringify({rows:'r'.repeat(20000)})},call('b'),{type:'function_call_output',call_id:'b',output:JSON.stringify({compacted:true,summary:'s'.repeat(1400)})},call('c'),{type:'function_call_output',call_id:'c',output:'{}'}];
  const low=cf.floor(more);assert.ok(low<cf.size(more));
  const fitted=await cf.fit(more,{targetBytes:low});assert.equal(cf.size(fitted.items),low,'fit aimed at the floor lands exactly on it');
  const refs=fitted.items.filter(i=>i.type==='function_call_output').map(i=>Boolean(JSON.parse(i.output).reference));assert.deepEqual(refs,[true,true,false],'the summary is referenced too; the tiny result is not (its reference would be larger)');
  const below=await cf.fit(more,{targetBytes:low-1});assert.ok(cf.size(below.items)>=low,'nothing below the floor');
  // Guards: not a list, and an output that is not a string.
  assert.equal(cf.floor(null),0);assert.equal(cf.floor(undefined),0);assert.doesNotThrow(()=>cf.floor([...items,{type:'function_call_output',call_id:'a',output:{rows:[1]}}]));
});
// The invariant against today's logic (HEAD: fit toward 126,000 - calls x 8,000 with condensing allowed), over a grid
// that includes tiny results, large late turns and condensing that returns short or long summaries: where today's target
// is reachable, the request is today's exactly; where it is not, no condensing call is made, the room per call for the new
// results is never smaller, and the request differs only where an older result too small to gain from a reference is
// kept as it is (today it was referenced), never larger.
test('A1b: against today\'s logic over a grid: identical where reachable; otherwise no paid call, never less room',async()=>{
  const {preRound}=require('../electron/research-review.cjs');let today=0,other=0,kept=0;
  const call=id=>({type:'function_call',call_id:id,name:'get_company_research',arguments:JSON.stringify({symbol:'990101',sections:[id]})});
  const perCall=(items,calls)=>Math.max(1500,Math.min(16000,Math.floor((cf.LIMIT*cf.TARGET-cf.size(items))/calls)-200));
  for(const first of [40000,74000,80000,88000,96000])for(const rounds of [1,3])for(const resultB of [5,200,4000,16000])for(const turnKB of [2,9,20])for(const calls of [1,4])for(const sumLen of [10,900,1500]){
    const items=[{role:'user',content:'c'.repeat(first)}];for(let r=0;r<rounds;r++){items.push({role:'assistant',content:'t'.repeat(turnKB*1000)});for(let k=0;k<calls;k++){const id=`r${r}c${k}`;items.push(call(id),{type:'function_call_output',call_id:id,output:JSON.stringify({rows:'x'.repeat(resultB)})});}}
    items.push({role:'assistant',content:'t'.repeat(turnKB*1000)});const label=`first ${first} rounds ${rounds} result ${resultB} B turn ${turnKB} KB calls ${calls} summary ${sumLen}`;
    let paid=0;const compact=async({results})=>{paid++;return {summaries:results.map(x=>({callId:x.callId,summary:'s'.repeat(sumLen)}))};};
    const head=await cf.fit(items,{keepFrom:items.length,compact,targetBytes:cf.LIMIT*cf.TARGET-calls*8000});const headPaid=paid;paid=0;
    const p=preRound(items,{calls});const now=await cf.fit(items,{keepFrom:items.length,compact:p.condense?compact:null,targetBytes:p.targetBytes});
    if(p.rule==='today'){today++;assert.deepEqual(now.items,head.items,label);assert.equal(paid,headPaid,label);continue;}
    other++;assert.equal(paid,0,label+': no condensing call');assert.ok(perCall(now.items,calls)>=perCall(head.items,calls),label+': never less room');assert.ok(cf.size(now.items)<=cf.size(head.items),label);
    assert.ok(!head.items.some(i=>i.type==='function_call_output'&&JSON.parse(i.output).compacted),label+': today kept no summary there either');
    now.items.forEach((it,i)=>{if(JSON.stringify(it)===JSON.stringify(head.items[i]))return;kept++;assert.equal(it.output,items[i].output,label+': only an original kept where today referenced it');assert.ok(JSON.parse(head.items[i].output).reference,label);});}
  assert.ok(today>50&&other>50,`both regimes covered: today ${today}, other ${other}`);assert.ok(kept>0,'the tiny-result difference is exercised');
});
