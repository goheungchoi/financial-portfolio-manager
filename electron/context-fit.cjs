// Keeps a research review's follow-up request under the size limit without cutting evidence by row position.
// Each tool response is already bounded when it is appended (review-context.cjs bound). When the conversation still
// grows past the budget, older results (never the latest round) are first condensed by the cheap model, which keeps
// every figure, date and refusal; if that is not possible or not enough, the largest older results become references.
// A condensed or referenced result points at the stored section that holds it in full when there is one (refs), so it
// is read again with get_context_detail; otherwise it names its request so the agent can ask again.
const LIMIT=require('./ai-models.cjs').reviewByteLimit({continuation:true}),TARGET=0.9;
const size=value=>Buffer.byteLength(JSON.stringify(value));
const outputs=(items,keepFrom)=>items.map((item,i)=>({item,i})).filter(({item,i})=>i<keepFrom&&item?.type==='function_call_output');
const settled=item=>{try{const v=JSON.parse(item.output);return Boolean(v?.compacted||v?.reference);}catch{return false;}};
// items: the continuation; keepFrom: index of the first item from the latest round (kept in full).
// compact({results:[{callId,tool,output}]}) → {summaries:[{callId,summary}]}; returns {items,steps}.
// targetBytes: the size to reach (default: the limit's fitting point); before a round it leaves room for its results.
// refs: call id → the get_context_detail section holding that result in full (review-context.cjs resultStore); a result
// condensed or referenced here then points there, so reading it again needs no new tool request.
// refs: call id → section, or call id → sections in the order of that id's outputs (a repeated id keeps each its own).
function refPlaces(items,refs){const refAt=new Map(),seen=new Map();items.forEach((item,i)=>{if(item?.type!=='function_call_output')return;const k=seen.get(item.call_id)??0;seen.set(item.call_id,k+1);
    const r=refs?.get(item.call_id);const ref=Array.isArray(r)?r[k]:r;if(ref)refAt.set(i,ref);});return refAt;}
const callsOf=items=>new Map(items.filter(i=>i?.type==='function_call').map(i=>[i.call_id,{name:i.name,args:i.arguments}]));
// The output an older result is replaced with when it becomes a reference.
const referenceOutput=(calls,refAt,item,i)=>JSON.stringify({reference:true,request:calls.get(item.call_id)??null,...(refAt.has(i)?{fullResult:{section:refAt.get(i)}}:{}),note:refAt.has(i)?'Read earlier in this run; read it again in full with get_context_detail (section fullResult.section, from 0).':'Read earlier in this review; call the same tool with the same arguments to read it again in full.'});
// A1b (2026-12-09). floor: the smallest size fit's reference step can reach. fit references older results (before
// keepFrom) largest first, condensed summaries included, and stops at its target; this walks the same order and returns
// the smallest size along it (a reference can be larger than a small result, so "all referenced" is not always the
// least). The first request, the model's turns and the latest round are never shortened here. A target below it cannot
// be reached.
const textOf=output=>typeof output==='string'?output:JSON.stringify(output??null);
const isReference=item=>{try{return Boolean(JSON.parse(textOf(item.output))?.reference);}catch{return false;}};
function floor(items,{keepFrom,refs=null}={}){if(!Array.isArray(items))return 0;const from=keepFrom??items.length;const refAt=refPlaces(items,refs),calls=callsOf(items);
  const older=items.map((item,i)=>({item,i})).filter(({item,i})=>i<from&&item?.type==='function_call_output');
  const next=items.slice();let least=size(next);
  for(const {item,i} of older.filter(({item})=>!isReference(item)).sort((a,b)=>textOf(b.item.output).length-textOf(a.item.output).length)){next[i]={...item,output:referenceOutput(calls,refAt,item,i)};least=Math.min(least,size(next));}
  return least;}
async function fit(items,{keepFrom=items.length,limit=LIMIT,compact=null,targetBytes=limit*TARGET,refs=null}={}){
  const refAt=Array.isArray(items)?refPlaces(items,refs):new Map();
  const full=i=>refAt.has(i)?{fullResult:{section:refAt.get(i)}}:{};
  if(!Array.isArray(items)||size(items)<=targetBytes)return {items,steps:[]};
  const next=items.map(item=>({...item}));const steps=[];const calls=callsOf(next);
  const older=()=>outputs(next,keepFrom).filter(({item})=>!settled(item)).sort((a,b)=>b.item.output.length-a.item.output.length);
  if(compact&&older().length){
    const batch=older();let result;
    try{result=await compact({results:batch.map(({item})=>({callId:item.call_id,tool:calls.get(item.call_id)?.name??'tool',output:item.output}))});}
    catch(error){if(error?.message==='STALE_DECISION')throw error;steps.push({step:'compact',error:/^[A-Z_]{3,40}$/.test(error?.message)?error.message:'COMPACT_FAILED'});}
    if(result){const byId=new Map((result.summaries??[]).filter(s=>s&&typeof s.callId==='string'&&typeof s.summary==='string').map(s=>[s.callId,s.summary.slice(0,1500)]));
      for(const {item,i} of batch)if(byId.has(item.call_id))item.output=JSON.stringify({compacted:true,summary:byId.get(item.call_id),request:calls.get(item.call_id)??null,...full(i)});
      steps.push({step:'compact',bytes:size(next),usage:result.usage??null});}
  }
  let referenced=0;for(const {item,i} of outputs(next,keepFrom).sort((a,b)=>b.item.output.length-a.item.output.length)){
    if(size(next)<=targetBytes)break;if(JSON.parse(item.output)?.reference)continue;
    item.output=referenceOutput(calls,refAt,item,i);referenced++;}
  // A step is reported only when something changed (A1b: with no older result there is nothing to shorten, and the
  // review logged "Research context condensed" with nothing condensed).
  if(referenced&&(steps.at(-1)?.step!=='compact'||size(next)!==steps.at(-1).bytes))steps.push({step:'reference',bytes:size(next)});
  return {items:next,steps};
}
const COMPACT_SCHEMA={type:'object',properties:{summaries:{type:'array',items:{type:'object',properties:{callId:{type:'string'},summary:{type:'string'}},required:['callId','summary'],additionalProperties:false}}},required:['summaries'],additionalProperties:false};
const COMPACT_INSTRUCTIONS='You condense research results that a trading agent requested earlier in its review, so it can keep working within its context limit. For each result, write one summary of at most 900 characters for the same callId. Keep every figure the agent could use to decide: prices, changes, valuation multiples, targets and upside, estimates, ratings and counts, flows, dates and earnings timing, risk and technical readings, holdings weights, and any status or refusal reason. Keep tickers and company names. Drop repetition and formatting. Do not add opinions, recommendations or facts that are not in the result. Return one entry per callId given.';
module.exports={fit,floor,size,LIMIT,TARGET,COMPACT_SCHEMA,COMPACT_INSTRUCTIONS};
