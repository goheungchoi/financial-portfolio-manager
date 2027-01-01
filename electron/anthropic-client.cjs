// Claude (Anthropic Messages API) beside OpenAI: Anthropic provider design, artifacts/reviews/2026-11-10-anthropic-provider.
// Step A3: the portfolio decision only; scout, condensing, summary and reflection come in stage B.
// Same instructions, tools, decision schema, validation and return shape as AiClient.decide (ai-client.cjs); the
// loops keep their item list and this client translates it to and from Claude messages at the wire (design 5.3).
// Official SDK (@anthropic-ai/sdk, pinned in package.json): no SDK retries (decisionWithRetry owns retries, so the
// accounting stays one call per attempt), an explicit timeout, and the app's transport as the SDK's fetch.
// Decisions taken by the user (design 10): no refusal fallback (no `fallbacks`, no server-side-fallback beta; a refusal
// is AI_REFUSED: a failed review, no order), medium effort for decisions.
const C=require('./ai-client.cjs');const M=require('./ai-models.cjs');
const BETA='thinking-binding-controls-2026-08-01';
const TIMEOUT_MS=require('./ai-router.cjs').CLAUDE_TIMEOUT_MS;const KEEP_ALIVE_TEXT='Keep-alive. No answer is needed.';
// B2: 32,000, because thinking counts toward max_tokens on Claude Opus 5.5 (model-migration.md, Breaking change 1); the
// reservation follows it (ai-models.cjs maxOutput).
const MAX_TOKENS=32000;
const SDK=()=>{const m=require('@anthropic-ai/sdk');return m.default??m.Anthropic??m;};
// Every SDK 1.3.0 client input that otherwise comes from the environment or disk, set explicitly. With an apiKey given
// in code the SDK reads no other credential (ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN, profiles under
// ANTHROPIC_CONFIG_DIR / ANTHROPIC_PROFILE / APPDATA / HOME, workload identity ANTHROPIC_FEDERATION_RULE_ID and the
// rest); authToken:null keeps ANTHROPIC_AUTH_TOKEN unread as well. baseURL replaces ANTHROPIC_BASE_URL, webhookKey
// ANTHROPIC_WEBHOOK_SIGNING_KEY, logLevel and logger ANTHROPIC_LOG, openTelemetry ANTHROPIC_OPEN_TELEMETRY*. The SDK
// still reads ANTHROPIC_CUSTOM_HEADERS: the fetch wrapper drops any header not on its allowlist. The list is in
// artifacts/reviews/2026-11-10-anthropic-provider/report.md (A3b).
const QUIET={debug(){},info(){},warn(){},error(){}};
const LOCKED=Object.freeze({baseURL:'https://api.anthropic.com',authToken:null,webhookKey:null,logLevel:'off',logger:QUIET,openTelemetry:{propagation:false,traces:false},defaultHeaders:{}});
const ENDPOINT=url=>{try{const u=new URL(String(url));return u.origin==='https://api.anthropic.com'&&u.pathname==='/v1/messages'&&['','?beta=true'].includes(u.search)&&!u.username&&!u.password&&!u.hash;}catch{return false;}};
const HEADER_ALLOWED=name=>['accept','content-type','anthropic-version','anthropic-beta','authorization','user-agent','idempotency-key','x-stainless-timeout','x-stainless-retry-count'].includes(name)||/^x-stainless-(arch|lang|os|package-version|runtime|runtime-version|helper-method)$/.test(name);
const fail=(rule,extra={})=>Object.assign(new Error('INVALID_AI_RESPONSE'),{detail:{rule,...extra}});

// JSON Schema keywords Claude's structured outputs do not accept (numeric, string and array constraints). The app's own
// validators (validateDecision, the tool-argument checks) enforce them after the reply, so nothing is loosened. A union
// type (type: ['number','null']) becomes anyOf, which the structured-output docs list; the other keywords of that node
// stay on its non-null branch. Walks schema positions only: a property NAMED like a keyword is left alone.
const UNSUPPORTED=['minimum','maximum','exclusiveMinimum','exclusiveMaximum','multipleOf','minLength','maxLength','pattern','minItems','maxItems','uniqueItems','minProperties','maxProperties'];
function toAnthropicSchema(schema){
  const node=s=>{
    if(!s||typeof s!=='object'||Array.isArray(s))return s;
    const out={};
    for(const [k,v] of Object.entries(s)){
      if(UNSUPPORTED.includes(k))continue;
      if(k==='properties'||k==='$defs'||k==='definitions')out[k]=Object.fromEntries(Object.entries(v??{}).map(([name,sub])=>[name,node(sub)]));
      else if(k==='items'||k==='additionalProperties'&&typeof v==='object'||k==='not')out[k]=node(v);
      else if(['anyOf','allOf','oneOf'].includes(k))out[k]=(v??[]).map(node);
      else out[k]=v;
    }
    if(Array.isArray(out.type)){const {type,description,...rest}=out;const branch=t=>t==='null'?{type:'null'}:{type:t,...rest};
      return {...(description!==undefined?{description}:{}),anyOf:type.map(branch)};}
    return out;
  };
  return node(JSON.parse(JSON.stringify(schema)));
}
// OpenAI function tools → Claude tools, in the same order every call (the order is part of the cached prefix).
const toTools=tools=>tools.map(t=>({name:t.name,description:t.description,input_schema:toAnthropicSchema(t.parameters)}));

// The item list → Claude messages (design 5.3). A user item is a user message; an anthropic_turn is the assistant
// message with its blocks exactly as Claude returned them (thinking included); the synthetic function_call items
// beside a turn are skipped (they are inside the turn); consecutive function_call_output items become ONE user
// message of tool_result blocks, in call order. Items from OpenAI (reasoning, message, function_call) are refused.
function toMessages(items){
  const messages=[];let results=null;
  const flush=()=>{if(results){messages.push({role:'user',content:results});results=null;}};
  for(const item of items){
    if(C.fromOpenAI(item))throw fail('a conversation from another provider');
    if(item?.type==='function_call_output'){(results??=[]).push({type:'tool_result',tool_use_id:String(item.call_id),content:String(item.output??'')});continue;}
    // A user text right after tool results (the scout's retry, 2026-11-18) joins that user turn after its results, so the
    // turns still alternate and every earlier block is sent byte for byte.
    if(results&&item?.role==='user'&&typeof item.content==='string'){results.push({type:'text',text:item.content});flush();continue;}
    flush();
    if(item?.type==='anthropic_turn'){if(!Array.isArray(item.content))throw fail('a malformed assistant turn');messages.push({role:'assistant',content:item.content});}
    else if(item?.type==='function_call'&&item.vendor==='anthropic')continue;
    else if(item?.role==='user'&&(typeof item.content==='string'||Array.isArray(item.content)))messages.push({role:'user',content:item.content});
    else throw fail('an item the Claude client cannot send');
  }
  flush();return messages;
}
// Anthropic status and error type → the app's codes (design 5.4). Only a fixed code leaves this function: never the
// provider's message, which can quote the request.
function mapError(error){
  const S=SDK();if(error?.name==='AbortError'||error?.name==='TimeoutError'||error instanceof S.APIConnectionTimeoutError)return 'AI_TIMEOUT';
  if(error instanceof S.APIConnectionError)return 'AI_REQUEST_FAILED';
  if(!(error instanceof S.APIError))return null;
  const status=error.status,type=error.type??error.error?.error?.type??null,text=String(error.error?.error?.message??'');
  const credit=/credit balance is too low/i.test(text);
  if(status===401||type==='authentication_error')return 'AI_AUTH_FAILED';
  if(status===402||type==='billing_error'||credit&&[400,403].includes(status))return 'AI_QUOTA_EXHAUSTED';
  if(status===403||status===404||type==='permission_error'||type==='not_found_error')return 'AI_MODEL_UNAVAILABLE';
  if(status===429||type==='rate_limit_error')return 'AI_RATE_LIMITED';
  if(status===413||type==='request_too_large')return 'CONTEXT_TOO_LARGE';
  if(status===400&&/prompt is too long/i.test(text))return 'AI_CONTEXT_LIMIT';
  // New Claude models M2: Claude Opus 5.6 needs 30-day data retention on the account (api-and-data-retention: a 400
  // invalid_request_error, "... must have data retention enabled."). A setting of the account, so never retried.
  // The documented sentence, not any 400 that mentions retention (M1/M2 review, point 1).
  if(status===400&&/in order to access this model, your organization or workspace must have data retention enabled/i.test(text))return 'AI_DATA_RETENTION';
  if(status===400||type==='invalid_request_error')return 'AI_BAD_REQUEST';
  if(status>=500||type==='api_error'||type==='overloaded_error')return 'AI_REQUEST_FAILED';
  // Any other 4xx is a request the API will refuse again: not retried (A3 review, finding 3).
  if(status>=400&&status<500)return 'AI_BAD_REQUEST';
  return null;
}
// What an API error keeps for looking it up later in the Console (A3 review, finding 2): the response's request id and
// the error type, each pattern-checked. Nothing else from the body: the provider message can quote the request.
function errorDetail(error){
  const S=SDK();if(!(error instanceof S.APIError))return null;
  const id=String(error.requestID??error.headers?.get?.('request-id')??''),type=String(error.type??error.error?.error?.type??'');
  const out={...(/^[A-Za-z0-9_-]{1,64}$/.test(id)?{requestId:id}:{}),...(/^[a-z_]{1,40}$/.test(type)?{errorType:type}:{})};
  return Object.keys(out).length?out:null;
}

// A refused request's local record (artifacts/reviews/2026-11-12-claude-dry-run, design and review): what the provider
// answered, kept on this computer only (the call record, the dry-run record and the Dry-run panel). It never enters the
// error code, `detail`, the log, the phone, the review context or a later request (review C1).
// - status, errorType, requestId: always, for any answer with an HTTP status.
// - message: for every 4xx except 401 and 429 (the provider's error.message, or for a body that is not an Anthropic error
//   object, its text), with the loaded key removed by value and anything shaped like a credential removed, then cut to
//   300 characters (review C2). The shapes are narrow so the diagnosis survives (diff review F1): `sk-` only at the
//   start of a token, and a long run only when it looks like a key (32 or more letters and digits with no - or _
//   separator, mixing both), so a beta name, a model id, a tool or field name stays readable.
// - anthropicError: whether the body was an Anthropic error object ({type:'error', error:{type, message}}); contentType.
// - noCharge: a 4xx with a received body and no usage, which the provider refuses before the model runs (review ruling 2).
const {SECRET_SHAPES,cleanText}=require('./ai-errors.cjs');// shared with the OpenAI refusal record (fix R1)
function refusalRecord(error,call,keys=[]){
  const S=SDK();if(!(error instanceof S.APIError)||!Number.isInteger(error.status))return null;const status=error.status;if(status<400||status>599)return null;
  const lookupKeys=errorDetail(error)??{};let parsed=null;try{parsed=JSON.parse(call?.errorBody??'');}catch{}
  const anthropicError=Boolean(parsed&&parsed.type==='error'&&parsed.error&&typeof parsed.error.type==='string');
  const contentType=String(call?.contentType??'').toLowerCase().replace(/[^a-z0-9\/+.;= -]/g,'').slice(0,60);
  const refused=status>=400&&status<500,withMessage=refused&&status!==401&&status!==429;
  const message=withMessage?cleanText(anthropicError?parsed.error.message:(call?.errorBody??error.message),keys):'';
  // Claude trading D-1: Anthropic's retry-after (whole seconds) sets the earliest retry, as OpenAI's does (ai-errors.cjs).
  let retryAfter=null;try{retryAfter=error.headers?.get?.('retry-after')??error.headers?.['retry-after']??null;}catch{}
  return {status,...lookupKeys,anthropicError,...(contentType?{contentType}:{}),...(message?{message}:{}),...(retryAfter!=null&&/^\d{1,5}$/.test(String(retryAfter))?{retryAfterSec:Number(retryAfter)}:{}),noCharge:refused&&call?.errorBody!=null};
}

// Claude decision and scout without a grammar (artifacts/reviews/2026-11-12-claude-dry-run/design-grammar.md, option A;
// review G1 to G6). Anthropic refused the decision's structured-output grammar as too large (1.5.55 dry run), so these
// two requests carry no output_config.format. The shape is stated in a Claude-only system block: the app's own schema,
// with its real limits, and one sentence, format only (G4). It is the same text for every round of a review and sits
// inside the cached system prefix. The answer is parsed strictly (G1): the whole text is one JSON object, or exactly one
// ```json fence around one object with only whitespace outside; no searching, no repair. The app's validators then
// check every field as before (checkDecision rejects unknown top-level keys and any coercion; validatePlan fails closed).
const SHAPE_SENTENCE='Answer with only one JSON object that matches this JSON Schema, with no text before or after it.';
// C1 review R8: Claude wrote its explanation with Markdown, which the Journal, the console and the phone show as plain text.
const PLAIN_TEXT='Text fields are plain text, without Markdown.';
const shapeText=schema=>`${SHAPE_SENTENCE} ${PLAIN_TEXT}\n${JSON.stringify(schema)}`;
// G4: the decision shape the model reads carries the bounds the app refuses on (checkDecision, the execution checks) or
// caps at (the list limits), which the grammar could not hold. A copy: the schema the OpenAI request sends is unchanged.
function decisionShape(schema){const s=JSON.parse(JSON.stringify(schema));const p=s.properties??{};const obj=n=>n?.anyOf?.find(b=>b?.type==='object')??(n?.type==='object'?n:null);
  if(p.explanation)p.explanation.maxLength=1500;if(p.quantity)Object.assign(p.quantity,{minimum:0,maximum:1000});if(p.loanDate)p.loanDate.maxLength=10;
  const hd=obj(p.plan)?.properties?.horizonDays;if(hd)Object.assign(hd,{minimum:1,maximum:3650});
  const ex=obj(p.execution)?.properties;if(ex?.cancelAfter)ex.cancelAfter.maxLength=40;if(ex?.cancelIf){ex.cancelIf.maxItems=5;if(ex.cancelIf.items?.properties?.expr)ex.cancelIf.items.properties.expr.maxLength=200;}
  if(p.strategyCheck)p.strategyCheck.maxItems=8;if(p.planVerdicts)p.planVerdicts.maxItems=12;return s;}
function onlyObject(text,{empty,invalid}){const t=String(text??'').trim();if(!t)throw fail(empty,{status:'end_turn'});
  const fence=/^```json[ \t]*\r?\n([\s\S]*)\r?\n```$/.exec(t);if(!fence&&t.startsWith('```'))throw fail(invalid,{status:'end_turn'});
  let value;try{value=JSON.parse(fence?fence[1]:t);}catch{throw fail(invalid,{status:'end_turn'});}
  if(!value||typeof value!=='object'||Array.isArray(value))throw fail(invalid,{status:'end_turn'});return value;}

// The enforced decision form (artifacts/reviews/2026-11-13-enforced-form: design.md, review.md E1 to E10, verified on the
// real API in verify/report.md). Anthropic compiles a structured-output grammar only up to a size measured as properties +
// unions + arrays (at most 62 with callable tools, 69 without; undocumented). The app's nested decision schema counts 115,
// so Claude gets a flat form built from it: nested parts become top-level fields named by their path (plan_stopPrice),
// nullable values become plain ones with a "none" marker, and three list parts that never reach an order are JSON text in
// a string. Largest shape 51 (53 before complexity was removed), under the guard of 54 (tests/claude-enforced.test.cjs). The rebuild turns the flat answer
// back into the nested decision before the unchanged validateDecision; a marker is never read as a value.
const TEXT_PARTS=Object.freeze(['strategyCheck','scoutBrief','planVerdicts']);
const objectOf=n=>n?.anyOf?.find(b=>b?.type==='object')??(n?.type==='object'?n:null);
const plainType=n=>{if(Array.isArray(n.type)){const {type,...rest}=n;return {...rest,type:type.find(t=>t!=='null')};}if(n.anyOf){const b=n.anyOf.find(x=>x.type!=='null');const {anyOf,...rest}=n;return {...rest,...b};}return n;};
function flatten(schema){const props={};
  for(const [k,v] of Object.entries(schema.properties)){
    // M-4: the further orders reach orders, but are JSON text too (the grammar cannot hold a list of orders); the app checks
    // each one as it checks the first (D2).
    if(TEXT_PARTS.includes(k)||k==='moreOrders'){props[k]={type:'string'};continue;}
    const o=objectOf(v);if(!o){props[k]=plainType(v);continue;}
    const walk=(node,prefix)=>{for(const [ck,cv] of Object.entries(node.properties)){const key=`${prefix}_${ck}`;const co=objectOf(cv);
      if(co&&cv.type!=='array'){walk(co,key);continue;}
      let leaf=cv.type==='array'?cv:plainType(cv);if(key==='reversal_basis')leaf={...leaf,enum:[...leaf.enum,'none']};props[key]=leaf;}};
    walk(o,k);}
  return toAnthropicSchema({type:'object',properties:props,required:Object.keys(props),additionalProperties:false});}
const FLAT=new Map();
// trail (trailing stops T2): the plan's trailPct and trailAtrMultiple, only while Engine settings allow trailing stops.
function flatDecisionSchema(brief,targets,trail=false,more=0){const key=`${Boolean(brief)}/${Boolean(targets)}${trail?'/trail':''}${more>0?'/more':''}`;if(!FLAT.has(key))FLAT.set(key,flatten(C.decisionSchema(Boolean(brief),Boolean(targets),Boolean(trail),more>0?more:0)));return FLAT.get(key);}
// The size guard (tests/claude-enforced.test.cjs LIMIT): a form counting more is never sent (M-4, D2): the request goes
// in the text form instead.
const GRAMMAR_LIMIT=54;
// The count Anthropic's grammar limit follows (the probe's rule): properties + unions + arrays.
function grammarCount(x){let n=0;const w=o=>{if(!o||typeof o!=='object')return;if(o.anyOf||Array.isArray(o.type))n++;if(o.type==='array'){n++;w(o.items);}if(o.properties)for(const v of Object.values(o.properties)){n++;w(v);}for(const b of o.anyOf??[])w(b);};w(x);return n;}
// The format text for the enforced form (format only; review E9 adds the sentence on the instructions' null).
const FORMAT_TEXT=(()=>{const shapes=decisionShape(C.decisionSchema(true,true)).properties;return [
  'Answer in the JSON form the request enforces. Text fields are plain text, without Markdown.',
  'A field name with an underscore is a part of one item: plan_stopPrice is the stop price of the plan, execution_cancelIf is the cancel conditions of the execution.',
  'Where there is no value, write 0 for a number, an empty string for text, an empty list for a list, and none where the choices include it. A stop price, target price, number of holding days or execution bound of 0 means none.',
  'No portfolio comparison: plan_portfolioImpact_why is empty. No valuation: plan_valuation_method is empty. No execution instruction: execution_bound 0, execution_cancelAfter empty and execution_cancelIf empty. No reversal: reversal_basis none.',
  'Where the instructions say null, write the marker named here.',
  ...TEXT_PARTS.map(k=>`${k} is JSON written as text in that string, matching this JSON Schema, or an empty string when there is nothing: ${JSON.stringify(shapes[k])}`)].join('\n');})();
// M-4: the format text with further orders: today's text, and one sentence for moreOrders (its JSON Schema, with the count).
// Without further orders it is FORMAT_TEXT itself.
function formatText(more=0){if(!(more>0))return FORMAT_TEXT;const shape=decisionShape(C.decisionSchema(true,true,false,more)).properties.moreOrders;
  return FORMAT_TEXT+'\n'+`moreOrders is JSON written as text in that string: a list of at most ${more} further orders, each a Buy or a Sell of another stock, matching this JSON Schema, or an empty string when there are none: ${JSON.stringify(shape)}`;}
// Exactly 0 is "none"; a negative number is passed on, so the validators refuse or drop it as they do today.
const zeroNone=v=>v===0?null:v;
// A JSON-text part: the whole string is one JSON value of the expected kind; "" is none. No searching, no repair.
function textPart(text,kind){const t=String(text??'').trim();if(!t)return {none:true};let v;try{v=JSON.parse(t);}catch{return {bad:true};}
  if(kind==='array'?!Array.isArray(v):!v||typeof v!=='object'||Array.isArray(v))return {bad:true};return {value:v};}
// The flat answer -> the app's nested decision. Unknown or missing keys: refused with checkDecision's wording. A text part
// that does not parse is handled as its nested form is today when malformed (the lists keep no entries, the brief is
// dropped) and named in `dropped` (review E1). Returns {decision, dropped}.
function rebuildDecision(flat,schema){
  if(!flat||typeof flat!=='object'||Array.isArray(flat))throw fail('a decision that is not an object');
  const want=Object.keys(schema.properties),have=Object.keys(flat);const missing=want.filter(k=>!have.includes(k)),extra=have.filter(k=>!want.includes(k));
  if(missing.length||extra.length)throw fail(`decision fields${missing.length?` missing ${missing.slice(0,6).join(', ')}`:''}${extra.length?` unexpected ${extra.slice(0,6).map(k=>String(k).slice(0,30)).join(', ')}`:''}`);
  const f=flat,str=v=>typeof v==='string'?v.trim():'',dropped=[];
  const d={action:f.action,symbol:f.symbol,quantity:f.quantity,credit:f.credit,loanDate:f.loanDate,explanation:f.explanation};
  d.plan={horizon:f.plan_horizon,thesis:f.plan_thesis,invalidation:f.plan_invalidation,stopPrice:zeroNone(f.plan_stopPrice),targetPrice:zeroNone(f.plan_targetPrice),horizonDays:zeroNone(f.plan_horizonDays),...('plan_trailPct' in schema.properties?{trailPct:zeroNone(f.plan_trailPct),trailAtrMultiple:zeroNone(f.plan_trailAtrMultiple)}:{}),confidence:f.plan_confidence,
    portfolioImpact:str(f.plan_portfolioImpact_why)?{weightBeforePct:f.plan_portfolioImpact_weightBeforePct,weightAfterPct:f.plan_portfolioImpact_weightAfterPct,related:f.plan_portfolioImpact_related,relatedBeforePct:f.plan_portfolioImpact_relatedBeforePct,relatedAfterPct:f.plan_portfolioImpact_relatedAfterPct,equityReliable:f.plan_portfolioImpact_equityReliable,why:f.plan_portfolioImpact_why}:null,
    evidence:f.plan_evidence,
    valuation:str(f.plan_valuation_method)?{method:f.plan_valuation_method,inputs:f.plan_valuation_inputs,justification:f.plan_valuation_justification}:null,
    uncertainty:str(f.plan_uncertainty_acceptableAtThisSize)||str(f.plan_uncertainty_beforeAddingMore)?{acceptableAtThisSize:f.plan_uncertainty_acceptableAtThisSize,beforeAddingMore:f.plan_uncertainty_beforeAddingMore}:null};
  const part=(k,kind)=>{const r=textPart(f[k],kind);if(r.bad)dropped.push(k);return r;};
  d.strategyCheck=part('strategyCheck','array').value??[];
  const noExecution=f.execution_bound===0&&!str(f.execution_cancelAfter)&&Array.isArray(f.execution_cancelIf)&&!f.execution_cancelIf.length;
  d.execution=noExecution?null:{bound:zeroNone(f.execution_bound),cancelAfter:f.execution_cancelAfter,cancelIf:f.execution_cancelIf};
  d.reversal=f.reversal_basis==='none'?null:{priorDecisionId:f.reversal_priorDecisionId,basis:f.reversal_basis,whatChanged:f.reversal_whatChanged,priorRequirement:f.reversal_priorRequirement,newEvidence:f.reversal_newEvidence,afterCost:f.reversal_afterCost};
  if('scoutBrief' in schema.properties){const r=part('scoutBrief','object');if(r.value)d.scoutBrief=r.value;}
  if('planVerdicts' in schema.properties)d.planVerdicts=part('planVerdicts','array').value??[];
  // M-4 (D2): the further orders as written; a text that is not a JSON list is kept as unparsed, so every further order is
  // held back with that reason (never repaired); empty is none.
  if('moreOrders' in schema.properties){const r=part('moreOrders','array');d.moreOrders=r.bad?{unparsed:true}:r.value??[];}
  return {decision:d,dropped};
}
// The grammar refusal that sends a request once more in the 1.5.56 text form (review E3).
const GRAMMAR_REFUSAL=/compiled grammar is too large|too complex for compilation/i;
const grammarRefused=e=>e?.message==='AI_BAD_REQUEST'&&GRAMMAR_REFUSAL.test(String(e?.providerError?.message??''));
const seoulDay=t=>new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Seoul'}).format(new Date(t));

const hasToolHistory=items=>items.some(i=>i?.type==='function_call_output'||i?.type==='anthropic_turn'&&Array.isArray(i.content)&&i.content.some(b=>b?.type==='tool_use'));
class AnthropicClient {
  #key;
  // timeoutMs: per-call timeouts, overridable for tests only.
  // textDay: the KST day on which a kind (decide, scout) fell back to the text form; later requests that day go straight
  // to it (review E3). clock: tests only.
  #textDay={};
  constructor(key,transport=fetch,{timeoutMs=TIMEOUT_MS,clock=Date.now}={}){if(typeof key!=='string'||!/^[A-Za-z0-9_\-]{10,512}$/.test(key))throw new Error('INVALID_PROVIDER_FILE');this.#key=key;this.transport=transport;this.timeoutMs={...TIMEOUT_MS,...timeoutMs};this.clock=clock;}
  // The enforced form first; on a grammar refusal the same request once more in the text form, inside the same call
  // (one call record; the refusal costs nothing), remembered for the rest of the KST day. Any other error as before.
  // tooLarge (M-4, D2): the enforced form for this request counts over the guard: it is not sent; the text form is, this
  // once (not remembered for the day: the next request may be within the guard).
  // Remembered per kind and model (new Claude models M2): a refusal on one model says nothing about another's limits.
  async withFallback(kind,run,{tooLarge=false,model=''}={}){const day=seoulDay(this.clock()),slot=kind+'/'+model;if(this.#textDay[slot]===day)return run('text');
    if(tooLarge)return {...await run('text'),formFallback:true,formTooLarge:true};
    try{return await run('enforced');}catch(error){if(!grammarRefused(error))throw error;this.#textDay[slot]=day;
      try{return {...await run('text'),formFallback:true};}catch(retry){if(retry&&typeof retry==='object')retry.formFallback=true;throw retry;}}}
  textFormToday(kind,model=null){const day=seoulDay(this.clock());return Object.entries(this.#textDay).some(([slot,at])=>at===day&&(model==null?slot.startsWith(kind+'/'):slot===kind+'/'+model));}
  // One SDK client per call: its fetch measures this call's request parts and response size, keeps redirect:'error',
  // and hands the SDK a plain Response built from the body text (the transport may return a Response-like object).
  // B1: the key Test (key-test.cjs) through the SDK's model list: no tokens, one attempt (maxRetries 0), the same
  // credential and header rules as client(), and only this one address allowed. Only the status is read. The key goes
  // as Authorization: Bearer, as the SDK sends it for API version 2026-10-21 (platform.claude.com/docs/en/manage-claude/
  // authentication.md: "Send it as Authorization: Bearer <key>"); no beta header on the model list.
  // Hourly cache, stage C: the skeleton of the last review call that Anthropic answered: everything but its messages,
  // max_tokens and top-level mark (model, tier, betas, system blocks with their marks, tools, tool_choice, thinking with its
  // binding, output_config with effort and format), kept as the exact bytes sent, in memory only, and only when its system
  // blocks were written with the one-hour lifetime. Only the live review's calls (keepPrefix true) keep or clear it: a
  // five-minute review call clears it; a replay, a dry run or any other caller leaves it as it is.
  notePrefix(body,options){if(options?.keepPrefix!==true)return;if(options?.cacheHour!==true){this.keepAlivePrefix=null;return;}
    const {messages:_m,max_tokens:_x,cache_control:_c,...skeleton}=body;this.keepAlivePrefix={at:this.clock(),skeleton:JSON.stringify(skeleton)};}
  // The keep-alive (stage C): one request that only reads the cached prefix, so its one-hour life is renewed until the next
  // review. The kept skeleton byte for byte, one fixed user message with no account data and no mark, no top-level mark,
  // max_tokens 1 (max_tokens 0 is refused with output_config.format). Its answer is never read as a decision: this is not
  // decide() and none of its handling (form check, size failure, refusal record) applies. Errors are KEEP_ALIVE_FAILED with
  // the HTTP status and the error type only.
  // notBefore: the start of the review that wrote the engine's entry (an older skeleton is not that entry: STALE).
  // deadline: the end of the entry's hour (a keep-alive that waited behind another request past it would write: LATE).
  // model: the engine's trading model; a skeleton of another model is never sent (OTHER_MODEL), as caches are per model.
  async keepAlive({notBefore=null,deadline=null,model=null}={}){const p=this.keepAlivePrefix;if(!p)return {skipped:'NO_PREFIX'};
    if(model!=null&&JSON.parse(p.skeleton).model!==model)return {skipped:'OTHER_MODEL'};
    if(Number.isFinite(notBefore)&&p.at<notBefore)return {skipped:'STALE'};if(Number.isFinite(deadline)&&this.clock()>=deadline)return {skipped:'LATE'};const call={responseChars:null,sizes:null};
    const body={...JSON.parse(p.skeleton),max_tokens:1,messages:[{role:'user',content:KEEP_ALIVE_TEXT}]};
    let reply;try{reply=await this.client(this.timeoutMs.keepAlive,call).beta.messages.create(body);}
    catch(error){throw Object.assign(new Error('KEEP_ALIVE_FAILED'),{detail:{status:Number.isInteger(error?.status)?error.status:null,type:typeof error?.error?.error?.type==='string'&&/^[a-z_]{1,40}$/.test(error.error.error.type)?error.error.error.type:null}});}
    const u=reply?.usage??{},n=v=>Number.isSafeInteger(v)&&v>=0?v:null;
    return {vendor:'anthropic',model:typeof reply?.model==='string'?reply.model:JSON.parse(p.skeleton).model,usage:M.normalizeUsage(reply,'anthropic'),stopReason:typeof reply?.stop_reason==='string'?reply.stop_reason.replace(/[^a-z_]/g,'').slice(0,30):null,
      cache:{read:n(u.cache_read_input_tokens)??0,write:n(u.cache_creation_input_tokens)??0,write5m:n(u.cache_creation?.ephemeral_5m_input_tokens),write1h:n(u.cache_creation?.ephemeral_1h_input_tokens)},prefixAt:p.at};}
  async testKey(timeoutMs=require('./key-test.cjs').TIMEOUT_MS){const K=require('./key-test.cjs');const S=SDK();
    const models=url=>{try{const u=new URL(String(url));return u.origin==='https://api.anthropic.com'&&u.pathname==='/v1/models'&&!u.username&&!u.password&&!u.hash;}catch{return false;}};
    const fetchFn=async(url,init={})=>{if(!models(url))throw new Error('UNEXPECTED_ADDRESS');
      const sent=new Headers();for(const [name,value] of new Headers(init.headers))if(HEADER_ALLOWED(name))sent.set(name,value);sent.set('authorization','Bearer '+this.#key);sent.delete('anthropic-beta');
      const response=await this.transport(url,{...init,headers:sent,redirect:'error'});return new Response('{"data":[],"has_more":false,"first_id":null,"last_id":null}',{status:response.status??(response.ok===false?500:200),headers:{'content-type':'application/json'}});};
    try{await new S({...LOCKED,apiKey:this.#key,maxRetries:0,timeout:timeoutMs,fetch:fetchFn}).models.list({limit:1});return {result:'ok'};}
    catch(error){return {result:Number.isInteger(error?.status)?K.classify(error.status):'unreachable'};}}
  // B3: one Claude request with a structured answer for the agents other than the trading review: the same locked client,
  // headers, recording and stop-reason handling as decide; adaptive thinking (bound with drop_block only where a history
  // with thinking blocks is replayed, the scout); effort explicit; json_schema output; the agent's output cap and timeout.
  async structured({kind,system,input,schema,options,maxBytes,tools=null,final=false,textFormat=false}){
    const selected=M.settings(options);if(M.vendorOf(selected.model)!=='anthropic')throw new Error('INVALID_MODEL_SETTINGS');
    let reportedUsage=null,returnedModel=selected.model;const call={responseChars:null,sizes:null};
    const inputBytes=Buffer.byteLength(JSON.stringify(input));if(inputBytes>maxBytes)throw Object.assign(new Error('CONTEXT_TOO_LARGE'),{detail:{rule:`the ${kind} request is ${inputBytes} bytes, over its ${maxBytes}-byte limit`}});
    try{
      const replayed=Boolean(tools)&&hasToolHistory(input);
      const body={model:selected.model,max_tokens:M.outputCap(options,kind),service_tier:'standard_only',...(tools?{betas:[BETA]}:{}),
        system:textFormat?[{type:'text',text:system},{type:'text',text:shapeText(schema),cache_control:{type:'ephemeral'}}]:[{type:'text',text:system,cache_control:{type:'ephemeral'}}],
        ...(tools?{tools:toTools(tools),tool_choice:final?{type:'none'}:{type:'auto'}}:{}),
        thinking:tools?{type:'adaptive',block_binding:{prefix_mismatch_behavior:'drop_block'}}:{type:'adaptive'},
        output_config:textFormat?{effort:selected.effort}:{effort:selected.effort,format:{type:'json_schema',schema:toAnthropicSchema(schema)}},
        ...(replayed?{cache_control:{type:'ephemeral'}}:{}),
        messages:toMessages(input)};
      let reply;try{reply=await this.client(this.timeoutMs[kind],call).beta.messages.create(body);}catch(error){
        if(call.refused)throw Object.assign(new Error('AI_REQUEST_FAILED'),{detail:{rule:call.refused}});
        const detail=errorDetail(error),providerError=refusalRecord(error,call,[this.#key]);throw Object.assign(new Error(mapError(error)??'AI_REQUEST_FAILED'),detail?{detail}:{},providerError?{providerError}:{});}
      if(call.responseChars>C.RESPONSE_CHAR_LIMIT)throw fail(`a response of ${C.kb(call.responseChars)}, above the ${C.kb(C.RESPONSE_CHAR_LIMIT)} limit`);
      reportedUsage=M.normalizeUsage(reply,'anthropic');returnedModel=typeof reply.model==='string'?reply.model:selected.model;if(typeof reply.stop_reason==='string')call.stopReason=reply.stop_reason.replace(/[^a-z_]/g,'').slice(0,30);
      const blocks=Array.isArray(reply.content)?reply.content:[];
      const base={usage:reportedUsage,provider:'ai',vendor:'anthropic',model:returnedModel,responseChars:call.responseChars,droppedThinking:(reply.input_transformations??[]).filter(t=>t?.type==='thinking_dropped').length,stopReason:typeof reply.stop_reason==='string'?reply.stop_reason.slice(0,30):null,requestSizes:call.sizes};
      if(reply.stop_reason==='refusal'){const category=String(reply.stop_details?.category??'').replace(/[^a-z_]/g,'').slice(0,30);throw Object.assign(new Error('AI_REFUSED'),{stopReason:'refusal',detail:{rule:`a refusal${category?` (${category})`:''}`}});}
      if(reply.stop_reason==='max_tokens')throw Object.assign(new Error('AI_OUTPUT_LIMIT'),{stopReason:'max_tokens'});
      if(reply.stop_reason==='schema_enforcement_failed')throw Object.assign(new Error('AI_SCHEMA_FAILED'),{stopReason:'schema_enforcement_failed'});
      const calls=blocks.filter(b=>b?.type==='tool_use');
      if(calls.length){
        const names=calls.map(c=>String(c.name).slice(0,40)),invalid=rule=>fail(rule,{toolCount:calls.length,tools:[...new Set(names)].slice(0,8),status:'tool_use'});
        if(!tools)throw invalid(`a tool request from the ${kind}, which has no tools`);
        if(calls.length>12)throw invalid(`${calls.length} tool requests at once`);
        // A run_screen request of any size or shape is answered by the tool (scout.screenArgs), never treated as a failed run.
        if(calls.some(c=>typeof c.id!=='string'||c.id.length>200||c.name!=='run_screen'&&(!c.input||typeof c.input!=='object'||Array.isArray(c.input)||JSON.stringify(c.input).length>2000)))throw invalid('a malformed or oversized tool request');
        const offered=tools.map(t=>t.name);
        return {...base,...(final?{finalToolUse:true}:{}),toolCalls:calls.map(c=>({name:offered.includes(c.name)?c.name:'unknown:'+String(c.name).slice(0,40),callId:c.id,args:c.name==='run_screen'?require('./scout.cjs').screenArgs(c.input):c.input})),continuation:[...input,{type:'anthropic_turn',content:blocks},...calls.map(c=>({type:'function_call',call_id:c.id,name:c.name,arguments:JSON.stringify(c.input),vendor:'anthropic'}))]};}
      if(reply.stop_reason!=='end_turn')throw fail(`a response that stopped with ${String(reply.stop_reason??'no reason').replace(/[^a-z_ ]/g,'').slice(0,30)}`,{status:String(reply.stop_reason??'missing').slice(0,30)});
      const output=blocks.filter(b=>b?.type==='text').map(b=>String(b.text??'')).join('');
      let parsed;if(textFormat)parsed=onlyObject(output,{empty:`no ${kind} answer`,invalid:`a ${kind} answer that is not one JSON object`});
      else{try{parsed=JSON.parse(output);}catch{throw fail(output.trim()?`a ${kind} answer that is not valid JSON`:`no ${kind} answer`,{status:'end_turn'});}}
      return {...base,parsed,answerForm:textFormat?'text':'enforced'};
    }catch(error){const safe=new Error(require('./ai-errors.cjs').publicCode(error)??(['TimeoutError','AbortError'].includes(error.name)?'AI_TIMEOUT':'AI_REQUEST_FAILED'));safe.usage=reportedUsage;safe.model=returnedModel;safe.responseChars=call.responseChars;if(error.detail)safe.detail=error.detail;if(typeof error.stopReason==='string')safe.stopReason=error.stopReason;else if(call.stopReason)safe.stopReason=call.stopReason;if(call.sizes)safe.requestSizes=call.sizes;if(error.providerError)safe.providerError=error.providerError;safe.answerForm=textFormat?'text':'enforced';throw safe;}
  }
  async narrative(context,options={}){const n=require('./narrative.cjs');const {parsed,...r}=await this.structured({kind:'narrative',system:n.INSTRUCTIONS,input:[{role:'user',content:JSON.stringify(context)}],schema:n.SCHEMA,options,maxBytes:120000});return {...r,narrative:parsed};}
  // Sectors S2: the sector classification, a structured answer on the helper model (sectors.cjs: what is sent and asked).
  async classify(payload,options={}){const S=require('./sectors.cjs');const {parsed,...r}=await this.structured({kind:'classify',system:S.CLASSIFY_INSTRUCTIONS,input:[{role:'user',content:JSON.stringify(payload)}],schema:S.CLASSIFY_SCHEMA,options,maxBytes:60000});return {...parsed,...r};}
  async compact(payload,options={}){const f=require('./context-fit.cjs');const {parsed,...r}=await this.structured({kind:'compact',system:f.COMPACT_INSTRUCTIONS,input:[{role:'user',content:JSON.stringify(payload)}],schema:f.COMPACT_SCHEMA,options,maxBytes:400000});return {...parsed,...r};}
  async reflect(context,options={}){const {parsed,...r}=await this.structured({kind:'reflect',system:require('./ai-client.cjs').REFLECTION_INSTRUCTIONS,input:[{role:'user',content:JSON.stringify(context)}],schema:require('./reflection.cjs').SCHEMA,options,maxBytes:70000});return {...r,reflection:require('./reflection.cjs').validate(parsed)};}
  async scout(context,options={}){const scout=require('./scout.cjs'),RI=require('./review-instructions.cjs');const input=options.continuation??[{role:'user',content:JSON.stringify(context)}];
    // The scout's own schema counts 28 with its tools: enforced as it is, with the same fallback (enforced-form design 6).
    const r=await this.withFallback('scout',form=>this.structured({kind:'scout',system:RI.scoutText(RI.scoutPartsFor(context)),input,schema:scout.SCHEMA,options,maxBytes:options.maxBytes??scout.SCOUT_REQUEST_BYTES,tools:require('./ai-client.cjs').scoutTools(),final:Boolean(options.final),textFormat:form==='text'}),{model:options.openaiModel});
    if(r.toolCalls)return r;const {parsed,...rest}=r;
    // answer and skippedTargets (2026-11-18): the plan as the model wrote it and the targets the check left out, so a refused
    // plan can be logged (scout.cjs runScout); neither is saved with the plan.
    try{const skippedTargets=[];const plan=scout.validatePlan(parsed,skippedTargets);return {...rest,plan,answer:parsed,skippedTargets};}catch{throw Object.assign(new Error('INVALID_AI_RESPONSE'),{detail:'the plan did not match the required format'});}}
  client(timeout,call){
    const S=SDK();
    const fetchFn=async(url,init={})=>{
      // Only the Messages endpoint is ever called; anything else is refused before the transport sees it.
      if(!ENDPOINT(url)){call.refused='a request to an unexpected address';throw new Error('UNEXPECTED_ADDRESS');}
      // Only known headers leave: a header added through the environment (ANTHROPIC_CUSTOM_HEADERS) or a tracing
      // propagator is dropped, and the credential and the beta are set here, whatever the SDK computed.
      const sent=new Headers();for(const [name,value] of new Headers(init.headers))if(HEADER_ALLOWED(name))sent.set(name,value);
      sent.set('authorization','Bearer '+this.#key);sent.set('anthropic-beta',BETA);sent.set('content-type','application/json');init={...init,headers:sent};
      try{const b=JSON.parse(init.body),n=v=>Buffer.byteLength(JSON.stringify(v??null));call.sizes={totalBytes:Buffer.byteLength(init.body),inputBytes:n(b.messages),instructionsBytes:n(b.system),toolsBytes:n(b.tools)};}catch{}
      const response=await this.transport(url,{...init,redirect:'error'});const text=await response.text();call.responseChars=text.length;
      const headers=new Headers(response.headers instanceof Headers?response.headers:{'content-type':'application/json',...(response.headers??{})});
      // A refused answer's body (bounded) and content type, for the refused request's local record (refusalRecord).
      if((response.status??200)>=400){call.errorBody=text.slice(0,8000);call.contentType=headers.get('content-type')??'';}
      return new Response(text,{status:response.status??(response.ok===false?500:200),headers});
    };
    return new S({...LOCKED,apiKey:this.#key,maxRetries:0,timeout,fetch:fetchFn});
  }
  async decide(context,options={}){const more=C.furtherOrders(options),rows=require('./review-context.cjs').untabled(context);const tooLarge=grammarCount(flatDecisionSchema(Boolean(rows.scoutBrief),Boolean(rows.scoutPlan?.targets?.length),C.trailOn(rows),more))>GRAMMAR_LIMIT;
    return this.withFallback('decide',form=>this.decideAs(context,options,form),{tooLarge,model:options.openaiModel});}
  async decideAs(context,options={},form='enforced') {
    // rowed: the same context with rows in place of tables, for everything read here; the request carries context itself.
    const RI=require('./review-instructions.cjs'),rowed=require('./review-context.cjs').untabled(context);
    const selected=M.settings(options);if(M.vendorOf(selected.model)!=='anthropic')throw new Error('INVALID_MODEL_SETTINGS');
    let reportedUsage=null,returnedModel=selected.model;const call={responseChars:null,sizes:null};
    // Item 12 step 2 (a): in a research review (tools offered) the context is one text block with a cache mark, so a
    // second call reads it instead of paying for it again. It is built here once and travels in the continuation, so
    // every later call of the review sends it byte for byte, mark included (the prefix and the thinking binding never
    // change). Without research no second call is made, and the context stays the plain string it was.
    const input=options.continuation??[{role:'user',content:options.research?[{type:'text',text:JSON.stringify(context),cache_control:{type:'ephemeral'}}]:JSON.stringify(context)}];// The first request is measured as review-context.cjs shape measured it (the plain form, without the cache mark), so
    // the check refuses exactly what shape refuses: the refusal limit (A1, 2026-12-09), not the shaping limit.
    const inputBytes=options.continuation?Buffer.byteLength(JSON.stringify(input)):require('./review-context.cjs').wire(context),limitBytes=M.reviewRefusalLimit(options,options?.openaiModel??require('./ai-models.cjs').CLAUDE_TRADING_MODELS[0]);
    if(inputBytes>limitBytes){const e=new Error(options.continuation?'CONTINUATION_OVER_BUDGET':'CONTEXT_OVER_BUDGET');e.detail={limit:'app bytes',stage:options.continuation?'research continuation (request check)':'first request (request check)',wireBytes:inputBytes,limitBytes,largest:options.continuation?options.continuation.map((it,i)=>[`item ${i} ${it.type??it.role}`,Buffer.byteLength(JSON.stringify(it))]).sort((a,b)=>b[1]-a[1]).slice(0,5).map(([k,b])=>`${k}:${b}`):require('./review-context.cjs').report(context,limitBytes).largest};throw e;}
    try {
      const messages=toMessages(input);
      // Cache (design 5.5): one breakpoint on the system block caches the tools and the instructions; in research rounds
      // the top-level breakpoint caches the conversation so far, so rounds 2 to 4 read it. The messages are not edited
      // for caching, so a replayed thinking block always meets the conversation it was made in.
      // Option A (grammar design): the decision's shape as a Claude-only system block after the instructions; the cache
      // breakpoint on it caches the tools, the instructions and the shape together.
      // The enforced form: the flat schema as output_config.format and the format text as the second system block. The text
      // form (1.5.56, the fallback): no format, the shape block. Either way one form for every round of a review.
      // Instruction rewrite step 3: the core and the parts as separate blocks. The core keeps its own breakpoint when parts
      // follow, so a part change (a setting) still reads the tools and the core from the cache; with no part text the system
      // is the two blocks it was. options.instructionSet is 'proposed' only in the replay.
      const textBlocks=RI.reviewBlocks(RI.partsFor(rowed),options.instructionSet,{tables:true});
      const brief=Boolean(rowed.scoutBrief),targets=Boolean(rowed.scoutPlan?.targets?.length);const trail=C.trailOn(rowed);const enforced=form!=='text';const more=C.furtherOrders(options);const flatSchema=enforced?flatDecisionSchema(brief,targets,trail,more):null;
      // Hourly cache, stage B: the system blocks' marks live one hour when the engine expects the next scheduled review
      // within the hour in an open session (options.cacheHour, set once per review); the context block and the top-level
      // continuation mark stay five minutes, after them, as Anthropic requires (a longer lifetime before a shorter one).
      const systemMark=options.cacheHour===true?{type:'ephemeral',ttl:'1h'}:{type:'ephemeral'};
      const body={model:selected.model,max_tokens:MAX_TOKENS,service_tier:'standard_only',betas:[BETA],
        system:[{type:'text',text:textBlocks.core,...(textBlocks.parts?{cache_control:systemMark}:{})},...(textBlocks.parts?[{type:'text',text:textBlocks.parts}]:[]),{type:'text',text:enforced?formatText(more):shapeText(decisionShape(C.decisionSchema(brief,targets,trail,more))),cache_control:systemMark}],
        // Tools: in research rounds, and also in any request whose conversation already holds tool calls (the plan
        // correction is sent with research off): Claude refuses tool_use or tool_result blocks without tool definitions,
        // and the same tools keep the prefix the thinking blocks are bound to. Only research rounds before the last may
        // call them.
        // Item 12 step 2, 4.4: also when the review's first call had them (its context is the marked block, made only in a
        // research review), so a correction after a one-call review keeps the cached prefix (tools come first in it).
        ...(options.research||hasToolHistory(input)||Array.isArray(input[0]?.content)?{tools:toTools(C.reviewTools(rowed)),tool_choice:options.research&&!options.final?{type:'auto'}:{type:'none'}}:{}),
        // Thinking is always adaptive on Claude Opus 5.5; drop_block keeps a review going when condensing rewrote an older
        // tool result (a thinking block after the change is dropped instead of failing the request).
        thinking:{type:'adaptive',block_binding:{prefix_mismatch_behavior:'drop_block'}},
        output_config:enforced?{effort:selected.effort,format:{type:'json_schema',schema:flatSchema}}:{effort:selected.effort},
        ...(options.continuation?{cache_control:{type:'ephemeral'}}:{}),
        messages};
      let reply;try{reply=await this.client(this.timeoutMs.decide,call).beta.messages.create(body);}catch(error){
        if(call.refused)throw Object.assign(new Error('AI_REQUEST_FAILED'),{detail:{rule:call.refused}});
        const detail=errorDetail(error),providerError=refusalRecord(error,call,[this.#key]);throw Object.assign(new Error(mapError(error)??'AI_REQUEST_FAILED'),detail?{detail}:{},providerError?{providerError}:{});}
      this.lastRequestSizes=call.sizes;this.notePrefix(body,options);
      if(call.responseChars>C.RESPONSE_CHAR_LIMIT)throw fail(`a response of ${C.kb(call.responseChars)}, above the ${C.kb(C.RESPONSE_CHAR_LIMIT)} limit`);
      reportedUsage=M.normalizeUsage(reply,'anthropic');returnedModel=typeof reply.model==='string'?reply.model:selected.model;if(typeof reply.stop_reason==='string')call.stopReason=reply.stop_reason.replace(/[^a-z_]/g,'').slice(0,30);
      const blocks=Array.isArray(reply.content)?reply.content:[];
      const droppedThinking=(reply.input_transformations??[]).filter(t=>t?.type==='thinking_dropped').length;
      // B2: the stop reason and the measured request sizes go with each reply, for the dry run's measurement.
      const base={usage:reportedUsage,provider:'ai',vendor:'anthropic',model:returnedModel,responseChars:call.responseChars,droppedThinking,stopReason:typeof reply.stop_reason==='string'?reply.stop_reason.slice(0,30):null,requestSizes:call.sizes};
      if(reply.stop_reason==='refusal'){const category=String(reply.stop_details?.category??'').replace(/[^a-z_]/g,'').slice(0,30);throw Object.assign(new Error('AI_REFUSED'),{stopReason:'refusal',requestSizes:call.sizes,detail:{rule:`a refusal${category?` (${category})`:''}`}});}
      if(reply.stop_reason==='max_tokens')throw Object.assign(new Error('AI_OUTPUT_LIMIT'),{stopReason:'max_tokens',requestSizes:call.sizes,usage:reportedUsage});
      // New Claude models M2: an answer that did not match the enforced form (HTTP 200, billed). It is discarded before its
      // text or tool calls are read: a failed review, no order, no resend; its cost is recorded.
      if(reply.stop_reason==='schema_enforcement_failed')throw Object.assign(new Error('AI_SCHEMA_FAILED'),{stopReason:'schema_enforcement_failed',requestSizes:call.sizes,usage:reportedUsage});
      const calls=blocks.filter(b=>b?.type==='tool_use');
      if(calls.length){
        // The same bounded tool protocol as AiClient.decide: research on, not the final round, the ceiling, offered
        // tools only, bounded ids and arguments. Each refusal names its rule, the count and the tool names only.
        const names=calls.map(c=>String(c.name).slice(0,40)),invalid=rule=>fail(rule,{toolCount:calls.length,tools:[...new Set(names)].slice(0,8),status:String(reply.stop_reason??'missing').slice(0,30)});
        if(!options.research)throw invalid('a tool request in a review without research');
        if(calls.length>require('./research-review.cjs').HARD_MAX_CALLS)throw invalid(`more tool requests at once than the ceiling of ${require('./research-review.cjs').HARD_MAX_CALLS}`);
        const offered=C.offeredToolNames(context);if(calls.some(c=>!offered.includes(c.name)))throw invalid('a tool that was not offered');
        if(calls.some(c=>typeof c.id!=='string'||c.id.length>200||c.name!=='run_screen'&&(!c.input||typeof c.input!=='object'||Array.isArray(c.input)||JSON.stringify(c.input).length>(c.name==='save_assessment'?6000:2000))))throw invalid('a malformed or oversized tool request');
        const turn={type:'anthropic_turn',content:blocks};
        return {...base,...(options.final?{finalToolUse:true}:{}),toolCalls:calls.map(c=>({name:c.name,callId:c.id,args:c.name==='run_screen'?require('./scout.cjs').screenArgs(c.input):c.input})),continuation:[...input,turn,...calls.map(c=>({type:'function_call',call_id:c.id,name:c.name,arguments:JSON.stringify(c.input),vendor:'anthropic'}))]};
      }
      if(reply.stop_reason!=='end_turn')throw fail(`a response that stopped with ${String(reply.stop_reason??'no reason').replace(/[^a-z_ ]/g,'').slice(0,30)}`,{status:String(reply.stop_reason??'missing').slice(0,30)});
      const output=blocks.filter(b=>b?.type==='text').map(b=>String(b.text??'')).join('');
      if(output.length>C.DECISION_OUTPUT_CHAR_LIMIT)throw fail(`a decision of ${C.kb(output.length)}, above the ${C.kb(C.DECISION_OUTPUT_CHAR_LIMIT)} limit`,{status:'end_turn'});
      // G1: the whole answer is one JSON object (or one json fence around it); G5: a round that ends in prose is a failed
      // review with this rule, never a retry (decisionWithRetry retries request failures only).
      const answer=onlyObject(output,{empty:'no decision and no tool request',invalid:'a decision that is not valid JSON'});
      let raw=answer,dropped=[];if(enforced){({decision:raw,dropped}=rebuildDecision(answer,flatSchema));}
      const memory=C.validationMemory(rowed,options);const decision=C.validateDecision(raw,require('./review-context.cjs').shownSymbols(context),{requirePlan:true,memory,quotes:options.validation?.quotes??rowed.quotes??[],...(Number.isFinite(options.validation?.now)?{now:options.validation.now}:{}),context:rowed,more:C.furtherOrders(options)});
      // A Buy held back for an incomplete plan keeps its conversation, so the review can ask once for the missing field.
      return {...base,decision,answerForm:enforced?'enforced':'text',...(dropped.length?{textPartsDropped:dropped}:{}),...(C.correctable(decision)?{continuation:[...input,{type:'anthropic_turn',content:blocks}]}:{})};
    }catch(error){const safe=new Error(require('./ai-errors.cjs').publicCode(error)??(['TimeoutError','AbortError'].includes(error.name)?'AI_TIMEOUT':'AI_REQUEST_FAILED'));safe.usage=reportedUsage;safe.model=returnedModel;safe.responseChars=call.responseChars;if(error.detail)safe.detail=error.detail;
      // B2: a failure keeps its stop reason and the measured request sizes for the dry run's measurement.
      if(typeof error.stopReason==='string')safe.stopReason=error.stopReason;else if(call.stopReason)safe.stopReason=call.stopReason;if(call.sizes)safe.requestSizes=call.sizes;if(error.providerError)safe.providerError=error.providerError;safe.answerForm=form==='text'?'text':'enforced';throw safe;}
  }
  // The loaded key removed from a text by value (review C2): the provider worker runs a refused request's message through
  // every client it holds before the message leaves the worker. The key itself never leaves this object.
  redact(text){return String(text??'').split(this.#key).join('[redacted]');}
}
module.exports={AnthropicClient,TEXT_PARTS,flatDecisionSchema,grammarCount,GRAMMAR_LIMIT,formatText,FORMAT_TEXT,rebuildDecision,textPart,grammarRefused,onlyObject,shapeText,decisionShape,SHAPE_SENTENCE,PLAIN_TEXT,toAnthropicSchema,toTools,toMessages,mapError,errorDetail,refusalRecord,cleanText,ENDPOINT,HEADER_ALLOWED,LOCKED,BETA,TIMEOUT_MS,MAX_TOKENS,UNSUPPORTED};
