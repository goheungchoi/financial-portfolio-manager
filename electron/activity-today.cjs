// The Activity tab's Today strip (artifacts/reviews/2026-11-18-activity-tab, step 3): today's orders by what happened
// to them, and the latest five, from the app's own records only (live_intents of both markets, its reviews and its
// conditional orders), so it shows before KIS answers and costs no KIS request. Orders made outside the app are not
// in these records; they appear in the period list once KIS is read.
const {originOf}=require('./order-origin.cjs');
const OPEN=['Submitting','Uncertain','Accepted','Partially filled','Cancellation uncertain'];
// Why an order did not reach KIS, in words.
const NOT_SENT={'ticket-expired':'the check with KIS expired before it was sent','token-expired':'KIS had ended the app\'s sign-in; it was renewed',TOKEN_EXPIRED:'KIS had ended the app\'s sign-in; it was renewed','rate-limit':'the KIS request limit was reached',SESSION_CLOSED:'the market was closed',
  CREDIT_PATH_UNVERIFIED:'its credit path is not verified',INTEGRATED_MARGIN_AUTOMATION_BLOCKED:'automatic U.S. purchases were off then (integrated margin not verified)',APPROVAL_REQUIRED:'it needed your approval',SUPERSEDED:'a newer order replaced it',EXPIRED:'it expired unapproved',
  // A(b) 1, 2026-11-19: the order codes a refused send can carry (order-outcomes.cjs ORDER), in words.
  PRODUCT_APPROVAL_REQUIRED:'this product needs your approval',EXTENDED_APPROVAL_REQUIRED:'an extended-session order needs your approval',EXTENDED_SIZE_LIMIT:'it is above the extended-session size limit',
  BROKER_ORDER_MISMATCH:'KIS reported a different order',BROKER_REJECTED:'KIS rejected it',CONCENTRATION_LIMIT:'it would go over the per-company limit',DAILY_TURNOVER_LIMIT:'the day\'s turnover limit is reached',
  DAILY_LOSS_RESTRICTED:'the daily loss limit restricts new purchases',EXCEEDS_LOT:'it is more than the shares free in its lot',NO_SUCH_LOT:'its lot was not found',FEATURE_UNAVAILABLE:'this account does not offer it',
  INSTRUMENT_NOT_ALLOWED:'this stock is not allowed for automatic orders',INSUFFICIENT_CAPACITY:'there was not enough buying power',INVALID_INSTRUMENT:'the stock code was not valid',INVALID_ORDER:'the order was not valid',PRICE_BOUND_REQUIRED:'following the market needs a price limit',PRICE_FIXED:'the order is at a fixed price, so its price is not changed',
  KIS_ORDER_BUSY:'another order was being sent',LEVERAGED_EXPOSURE_LIMIT:'it would go over the leveraged-product limit',LEVERAGED_NOT_ENABLED:'leveraged and inverse products are off',SINGLE_STOCK_LEVERAGED:'single-stock leveraged or inverse products are turned off in Short & leverage',LIMIT_CHANGED:'its limits changed while it was being sent',
  MARGIN_LIMIT:'it would go over the margin limit',MARGIN_NOT_ENABLED:'margin trading is off',SHORT_LIMIT:'it would go over the short-selling limit',SHORT_NOT_ENABLED:'short selling is off',
  // Short selling B3d-1.
  SHORT_CAP_UNKNOWN:'an open short\'s value or the account value cannot be read, so no new short is sent',SHORT_SESSION_CLOSED:'short sales are sent in the regular session or the opening auction only',
  SHORT_BELOW_UPTICK:'its price was not above the last trade (the uptick rule)',SHORT_ETF_NOT_ENABLED:'ETF short sales are not yet enabled',SHORT_INSTRUMENT_UNKNOWN:'whether it is a stock or an ETF is not known',
  SHORT_MARKET_UNSUPPORTED:'short sales are for KOSPI and KOSDAQ stocks only',SHORT_NOT_LENDABLE:'KIS is not lending this stock now',SHORT_BORROW_SHORT:'KIS is lending fewer shares of it than the order',
  SHORT_BORROW_STALE:'KIS\'s lending list could not be read fresh',SHORT_BORROW_UNKNOWN:'KIS\'s lending list could not be read',SHORT_BORROW_OTHER_STOCK:'KIS\'s lending list answered for another stock',
  SHORT_BORROW_OTHER_MARKET:'KIS\'s lending list answered for another market',SHORT_SHORTFALL_UNKNOWN:'a short is open and what buying it back costs beyond its proceeds could not be read, so buys wait',SHORT_OPEN_CASH_UNKNOWN:'a short is open and KIS\'s orderable cash could not be read, so buys wait',SHORT_AUCTION_NO_CLOSE:'in the opening auction the previous close is not known, so the short waits for the regular session',
  OPEN_BROKER_ORDERS:'another order for it is open at KIS',ORDER_NOT_SENT:'it could not be sent',TICKET_EXPIRED:'the check with KIS expired before it was sent',RATE_LIMITED:'the KIS request limit was reached',
  BUYBACK_UNKNOWN:'the app has not yet read the orders you made outside the app, so its own buys wait',
  BUYBACK_BLOCKED:'you sold this stock outside the app, so app buys of it are blocked for 30 days or until you remove it in Activity',
  ORDER_SIZE_LIMIT:'it is above the order size limit',ORDER_UNCERTAIN:'KIS\'s reply was unclear, so it is not confirmed',PRICE_MOVED:'the price moved past its limit',RECONCILIATION_REQUIRED:'open orders must be confirmed with KIS first',
  FX_STALE:'the exchange rate was too old',FUNDING_BALANCE_STALE:'the cash check could not use KIS\'s balance',
  // Order-rule audit item 13, 2026-11-19: the STOP codes (order-outcomes.cjs STOP), in words. They stop the rest of a
  // batch; these say why for the Console, Home, Activity and the review failure line.
  STALE_DECISION:'the account or saved settings changed during the review',AUTO_TRADING_STOPPED:'automatic trading was stopped',
  SEVERAL_OPEN_OFF:'several open orders was turned off',BATCH_LIMIT:'the batch limit (5 minutes from the decision) passed',
  ACCOUNT_CHANGED:'another KIS account was connected',ACTIVATION_REQUIRED:'trading for this market is not switched on',AUTH_FAILED:'KIS sign-in failed',
  AUTO_KIS_DISABLED:'automatic orders are off for this market',BROKER_UNAVAILABLE:'the KIS connection stopped',
  DAILY_SESSION_SETUP_REQUIRED:'today\'s trading session is not set up yet (switch the market\'s trading on again)',
  DISABLED_OR_EXPIRED:'trading was switched off or the order expired (2 minutes after it was made)',
  FUNDING_OVERCOMMITTED:'KIS reported more shares filled than the app held funds for, so new buys stop until that is reviewed',
  INCOMPLETE_BALANCE:'KIS returned an incomplete balance',US_BALANCE_INVALID_RESPONSE:'KIS returned a U.S. balance the app cannot read',
  INVALID_RESPONSE:'KIS returned a reply the app cannot read',REQUEST_FAILED:'a KIS request failed',INVALID_CREDENTIAL_FILE:'the KIS key file could not be read',
  INVALID_LIMITS:'the saved limits are not valid',INVALID_SETTINGS:'the saved settings are not valid',KIS_NOT_CONNECTED:'KIS is not connected',
  KIS_TRADING_DISABLED:'trading for this market is switched off',NO_FUNDED_BALANCE:'the account has no cash or holdings',
  RISK_DATA_UNAVAILABLE:'the risk data could not be read',INCOMPLETE_HISTORY:'KIS returned an incomplete order history',
  INVALID_DATE_RANGE:'the date range is not valid',INVALID_RELEASE:'a funding release was not valid',INVALID_REQUEST:'the request was not valid',
  ORDER_NOT_OPEN:'the order is no longer open',ORDER_TAKEN_OVER:'the order was changed outside the app',TRACKING_STOPPED:'its tracking was stopped',
  UNKNOWN_ORDER:'the order was not found',UNKNOWN_PROPOSAL:'the proposal was not found',TOKEN_NOT_HELD:'the app was not signed in to KIS for that read'};
// A code in words: the sentence above, else the code in lower case (as before).
// Items A and A2: FUNDING_BALANCE_STALE has three causes; with the refusal's own detail (funding-ledger.cjs fail) the
// words name the one that applied, else the plain line above, true for all three.
const FUNDING_WORDS=[[/missing a figure/,'KIS\'s balance was missing a figure the cash check needs'],[/overnight balance/,'KIS was netting last night\'s settlement and its balance could not be checked'],[/within two minutes|cash is unknown/,'the cash reading was too old to check its funding']];
const {LIMIT_BASE_REASON}=require('./settlement-check.cjs');
// Cash reading retry (2026-12-22): a refusal whose detail names the reading's own cause after " — " (funding-ledger.cjs
// readCause) shows that cause: "the Korean cash reading failed twice (KIS: CODE)", "… was 140 seconds old".
function reasonText(code,detail=null){if(code==='FUNDING_BALANCE_STALE'&&typeof detail==='string'){const cause=detail.split(' — ')[1];if(cause)return cause;const hit=FUNDING_WORDS.find(([re])=>re.test(detail));if(hit)return hit[1];}
  if(code==='RISK_DATA_UNAVAILABLE'&&detail===LIMIT_BASE_REASON)return detail;
  return NOT_SENT[code]??String(code??'not sent').toLowerCase().replace(/_/g,' ');}
const seoulDay=t=>Number.isFinite(t)?new Date(t+9*3600000).toISOString().slice(0,10):null;
// What happened to one order: {kind, label, reason?}. kind: filled | partly | open | notSent | rejected | waiting | canceled.
function stateOf(o,now=Date.now()){
  const filled=Number(o.filled)||0,qty=Number(o.quantity)||0;
  if(o.status==='Filled'||qty>0&&filled>=qty)return {kind:'filled',label:'Filled'};
  if(o.status==='Rejected'){if(o.reason==='BROKER_REJECTED')return {kind:'rejected',label:'Rejected by KIS'};
    const why=o.reason==='ORDER_NOT_SENT'?NOT_SENT[o.notSentCause]??'it could not be sent':NOT_SENT[o.reason]??String(o.reason??'not sent').toLowerCase().replace(/_/g,' ');return {kind:'notSent',label:'Not sent',reason:why};}
  if(filled>0&&!OPEN.includes(o.status))return {kind:'partly',label:`Partly filled (${filled} of ${qty})`};
  if(OPEN.includes(o.status))return filled>0?{kind:'partly',label:`Partly filled (${filled} of ${qty}), open`}:{kind:'open',label:o.status==='Accepted'?'Open':o.status};
  if(o.status==='Ready'){const expired=Number.isFinite(o.expiresAt)&&o.expiresAt<=now;return expired?{kind:'notSent',label:'Not sent',reason:NOT_SENT[o.reason]??NOT_SENT.EXPIRED}:{kind:'waiting',label:'Waiting for your approval'};}
  if(o.status==='Canceled')return {kind:'canceled',label:'Canceled'};
  return {kind:'open',label:String(o.status??'Unknown')};}
// intents: both markets' live_intents rows; reviews, conditionals: payloads. Returns {day, counts, latest}.
function today({intents=[],reviews=[],conditionals=[],now=Date.now()}={}){
  const day=seoulDay(now);const mine=intents.filter(o=>seoulDay(o.createdAt)===day).sort((a,b)=>(b.createdAt??0)-(a.createdAt??0));
  const counts={orders:mine.length,sent:0,filled:0,partly:0,open:0,notSent:0,rejected:0,waiting:0,canceled:0};
  const rows=mine.map(o=>{const s=stateOf(o,now);counts[s.kind]++;if(o.brokerOrderId)counts.sent++;return {o,s};});
  const latest=rows.slice(0,5).map(({o,s})=>({id:o.id,at:o.createdAt??null,market:o.market??'KR',symbol:o.symbol,side:o.side,quantity:o.quantity,filled:Number(o.filled)||0,
    state:s.kind,label:s.label,...(s.reason?{reason:s.reason}:{}),origin:originOf(o,{reviews,conditionals}).label}));
  return {day,counts,latest};}
module.exports={today,stateOf,NOT_SENT,seoulDay,reasonText};
