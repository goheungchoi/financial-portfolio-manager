'use strict';
// The code a broker-worker failure carries back to the app (kis-worker.cjs). Kept apart so tests can check the codes
// as the app receives them, after this relabelling (2026-11-19 order-rule audit, item 3: U.S. order refusals were
// relabelled US_REQUEST_FAILED here, and a test that read the throw sites alone could not see it).
const KR_ALLOWED=['TOKEN_EXPIRED','INVALID_CREDENTIAL_FILE','CREDIT_ACCOUNT_REQUIRED','INVALID_RESPONSE','AUTH_FAILED','RATE_LIMITED','REQUEST_FAILED','BROKER_REJECTED','INCOMPLETE_BALANCE','INCOMPLETE_HISTORY','INVALID_DATE_RANGE','FEATURE_UNAVAILABLE','INVALID_ORDER','SESSION_CLOSED','PRICE_MOVED','INSUFFICIENT_CAPACITY','OPEN_BROKER_ORDERS','ORDER_UNCERTAIN','ORDER_NOT_SENT','TICKET_EXPIRED',
  // Item 3, both markets: the credit-path backstop in placeCreditOrder (before any request) keeps its code, so the
  // engine records the order as not placed (live-engine send) instead of Uncertain from REQUEST_FAILED.
  'CREDIT_PATH_UNVERIFIED',
  // Short selling B3c: the borrowable check at preparation (short-rules.cjs).
  'SHORT_NOT_LENDABLE','SHORT_BORROW_SHORT','SHORT_BORROW_STALE','SHORT_BORROW_UNKNOWN','SHORT_BORROW_OTHER_STOCK','SHORT_BORROW_OTHER_MARKET','SHORT_MARKET_UNSUPPORTED',
  // B3d-1.
  'SHORT_BELOW_UPTICK','SHORT_OPEN_CASH_UNKNOWN'];
// F4 (2026-12-29): a research read keeps its own reason instead of REQUEST_FAILED.
// EMPTY_REPLY: KIS answered with nothing where there is always something (a price history).
const RESEARCH_CODES=['DATA_SOURCE_UNAVAILABLE','EMPTY_REPLY','NOT_AN_ETF','INSUFFICIENT_HISTORY','INVALID_INSTRUMENT','KOREAN_LISTINGS_ONLY','UNKNOWN_SECTION'];
const researchCode=code=>RESEARCH_CODES.includes(code)||/^DART_[A-Z_]{3,30}$/.test(code??'');
// The failed parts of a section read in several requests: names and codes only, each checked again on both sides.
const failedParts=list=>Array.isArray(list)?list.filter(p=>p&&/^[a-zA-Z0-9 &:-]{1,40}$/.test(p.part??'')&&!/\d{4}/.test(p.part)&&/^[A-Z][A-Z0-9_]{2,63}$/.test(p.code??'')).slice(0,20).map(p=>({part:p.part,code:p.code,...(/^[A-Z0-9_-]{1,24}$/.test(p.brokerCode??'')?{brokerCode:p.brokerCode}:{})})):[];
const SENDS=['place-order','us-place-order','revise-order','us-revise-order'];
// M-1a: an order request refused before it left the app (the request-limit window, including the sign-in that may
// precede it) is not at KIS. An expired or missing ticket (M-1c) keeps its own code: also not sent, for another reason
// than the request limit. M-1.5a: revisions and cancellations too (a sign-in refused before the request included).
function relayCode(operation,error){
  const code=SENDS.includes(operation)&&error?.notSent===true&&!['TICKET_EXPIRED','TOKEN_EXPIRED'].includes(error.code)?'ORDER_NOT_SENT':error?.code??error?.message;
  if(String(operation).startsWith('us-')){const U=require('./us-errors.cjs');return U.publicUSCode(code,{order:U.ORDER_OPERATIONS.includes(operation)});}
  if(operation==='research-section'&&researchCode(code))return code;
  if(operation==='index-history'&&code==='EMPTY_REPLY')return code;
  return KR_ALLOWED.includes(code)?code:'REQUEST_FAILED';}
// The worker's reply for a failed operation: only checked fields cross (stage 1b: the loan-date record too).
function errorReply(id,operation,error){const parts=operation==='research-section'?failedParts(error?.parts):[];const tried=require('./short-loan-date.cjs').tried(error?.loanDateTried);
  return {id,ok:false,retryAt:Number.isFinite(error?.retryAt)?error.retryAt:null,httpStatus:Number.isInteger(error?.httpStatus)&&error.httpStatus>=100&&error.httpStatus<=599?error.httpStatus:null,brokerCode:/^[A-Z0-9_-]{1,24}$/.test(error?.brokerCode??'')?error.brokerCode:null,brokerMessage:typeof error?.brokerMessage==='string'?error.brokerMessage.slice(0,120):null,...(Number.isFinite(error?.ticketAgeMs)?{ticketAgeMs:error.ticketAgeMs}:{}),...(tried?{loanDateTried:tried}:{}),...(parts.length?{parts}:{}),code:relayCode(operation,error)};}
// The service's side: the KIS fields of that reply put back on the error the engine sees, checked again.
function kisErrorFields(error,message){if(Number.isFinite(message?.retryAt))error.retryAt=message.retryAt;if(Number.isFinite(message?.ticketAgeMs))error.ticketAgeMs=message.ticketAgeMs;if(Number.isInteger(message?.httpStatus)&&message.httpStatus>=100&&message.httpStatus<=599)error.httpStatus=message.httpStatus;
  if(/^[A-Z0-9_-]{1,24}$/.test(message?.brokerCode??''))error.brokerCode=message.brokerCode;if(typeof message?.brokerMessage==='string'&&message.brokerMessage)error.brokerMessage=message.brokerMessage.slice(0,120);
  const t=require('./short-loan-date.cjs').tried(message?.loanDateTried);if(t)error.loanDateTried=t;const parts=failedParts(message?.parts);if(parts.length)error.parts=parts;return error;}
module.exports={failedParts,relayCode,KR_ALLOWED,errorReply,kisErrorFields};
