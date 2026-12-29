// The provider worker's reply for a failed operation (moved out of provider-worker.cjs so it can be tested). AI operations
// keep their public error code, usage, model and response size; everything else is reduced to a generic code. Details are
// bounded summaries: rules, counts, tool names and sizes, never arguments, keys or portfolio data.
// compact joined the AI operations after the 2026-11-10 incident, where a failed condensing step showed only
// PROVIDER_REQUEST_FAILED and was charged at its full reservation.
const AI_USAGE=['decision','reflection','scout','narrative','compact','classify'],AI_CODES=['decision','scout','narrative','compact','classify'];
// A provider error's lookup keys (Anthropic A3b): the request id and error type, pattern-checked again here.
// Research reads whose own failure code (DART_…, SEC_…) reaches the app.
const RESEARCH=['dart-company','dart-about','dart-financials','sec-company','sec-filings','sec-earnings','sec-about'];
const lookup=d=>({...(typeof d.requestId==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(d.requestId)?{requestId:d.requestId}:{}),...(typeof d.errorType==='string'&&/^[a-z_]{1,40}$/.test(d.errorType)?{errorType:d.errorType}:{})});
function decisionDetail(error){
  if(!error.detail||typeof error.detail!=='object')return null;
  if(typeof error.detail.rule!=='string'&&!('wireBytes' in error.detail)&&!('limit' in error.detail)){const keys=lookup(error.detail);return Object.keys(keys).length?keys:null;}
  if(typeof error.detail.rule==='string')return {rule:error.detail.rule.slice(0,120),...(Number.isInteger(error.detail.toolCount)?{toolCount:error.detail.toolCount}:{}),...(Array.isArray(error.detail.tools)?{tools:error.detail.tools.slice(0,8).map(x=>String(x).slice(0,40))}:{}),...(Number.isInteger(error.detail.round)?{round:error.detail.round}:{}),...(error.detail.status?{status:String(error.detail.status).slice(0,30)}:{}),...(error.detail.decision&&typeof error.detail.decision==='object'?{decision:Object.fromEntries(['action','symbol','quantity','credit'].map(k=>[k,typeof error.detail.decision[k]==='number'?error.detail.decision[k]:String(error.detail.decision[k]??'').slice(0,24)]))}:{})};
  return {limit:String(error.detail.limit??'').slice(0,40),wireBytes:Number(error.detail.wireBytes)||null,limitBytes:typeof error.detail.limitBytes==='number'?error.detail.limitBytes:String(error.detail.limitBytes??'').slice(0,20),largest:(Array.isArray(error.detail.largest)?error.detail.largest:[]).slice(0,6).map(x=>String(x).slice(0,60))};
}
// A refused request's local record (anthropic-client.cjs refusalRecord), checked field by field again here. The message
// is run through `redact` (every loaded key removed by value, in the worker) and stays a separate field: it never joins
// `code` or `detail` (Claude refused-request review C1, C2).
function providerError(p,redact){
  if(!p||typeof p!=='object'||!Number.isInteger(p.status)||p.status<400||p.status>599)return null;
  const keys=lookup(p);const message=typeof p.message==='string'?String(redact?redact(p.message):p.message).slice(0,300):'';
  const contentType=typeof p.contentType==='string'&&/^[a-z0-9\/+.;= -]{1,60}$/.test(p.contentType)?p.contentType:null;
  // OpenAI refusal fix R1: the vendor, the error code, Retry-After and the rate-limit headers, each checked again.
  const vendor=['openai','anthropic'].includes(p.vendor)?p.vendor:null,errorCode=typeof p.errorCode==='string'&&/^[a-z0-9_]{1,60}$/.test(p.errorCode)?p.errorCode:null;
  const retryAfterSec=Number.isInteger(p.retryAfterSec)&&p.retryAfterSec>=0&&p.retryAfterSec<=86400?p.retryAfterSec:null;
  const n=v=>Number.isSafeInteger(v)&&v>=0?v:null,r=v=>typeof v==='string'&&/^[0-9hms.]{1,12}$/.test(v)?v:null;
  const limits=p.limits&&typeof p.limits==='object'?Object.fromEntries(['requests','tokens','projectTokens'].map(k=>[k,p.limits[k]]).filter(([,v])=>v&&typeof v==='object').map(([k,v])=>[k,{limit:n(v.limit),remaining:n(v.remaining),reset:r(v.reset)}])):{};
  return {status:p.status,...(vendor?{vendor}:{}),...keys,...(errorCode?{errorCode}:{}),anthropicError:p.anthropicError===true,...(contentType?{contentType}:{}),...(message?{message}:{}),...(retryAfterSec!=null?{retryAfterSec}:{}),...(Object.keys(limits).length?{limits}:{}),noCharge:p.noCharge===true&&p.status<500};
}
const sizes=v=>v&&typeof v==='object'?Object.fromEntries(Object.entries(v).filter(([k,n])=>/^[a-zA-Z]{1,30}$/.test(k)&&Number.isInteger(n)).slice(0,8)):null;
// Hourly cache, stage C: a failed keep-alive's HTTP status and Anthropic error type, nothing else.
function keepAliveDetail(error){const d=error?.detail;if(!d||typeof d!=='object')return null;const status=Number.isInteger(d.status)&&d.status>=100&&d.status<=599?d.status:null,type=typeof d.type==='string'&&/^[a-z_]{1,40}$/.test(d.type)?d.type:null;
  return status||type?{status,type}:null;}
function errorReply(operation,error,{redact=null}={}){
  const ai=AI_USAGE.includes(operation);const refused=ai?providerError(error?.providerError,redact):null;
  return {ok:false,usage:ai?error?.usage??null:null,model:ai?error?.model??null:null,
    responseChars:ai&&Number.isInteger(error?.responseChars)&&error.responseChars>=0?error.responseChars:null,
    ...(refused?{providerError:refused}:{}),...(ai&&error?.formFallback===true?{formFallback:true}:{}),...(ai&&['enforced','text'].includes(error?.answerForm)?{answerForm:error.answerForm}:{}),...(ai&&sizes(error?.requestSizes)?{requestSizes:sizes(error.requestSizes)}:{}),...(ai&&typeof error?.stopReason==='string'?{stopReason:error.stopReason.replace(/[^a-z_]/g,'').slice(0,30)}:{}),
    detail:operation==='scout'&&typeof error?.detail==='string'?error.detail.slice(0,200):operation==='decision'&&error?decisionDetail(error):operation==='keep-alive'?keepAliveDetail(error):null,
    code:AI_CODES.includes(operation)?(require('./ai-errors.cjs').publicCode(error)??'PROVIDER_REQUEST_FAILED'):RESEARCH.includes(operation)&&/^(DART|SEC)_[A-Z_]{3,30}$/.test(error?.message??'')?error.message:'PROVIDER_REQUEST_FAILED'};
}
module.exports={errorReply,providerError,AI_USAGE,AI_CODES};
