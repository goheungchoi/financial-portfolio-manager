'use strict';
// D4 (artifacts/reviews/2026-11-12-risk-figures/design.md and its review): a KIS Korean balance reading taken while KIS
// is moving last night's settlement. Just after midnight one reading showed yesterday's buy as a previous-day buy
// while the projected settled cash (D+1 and D+2) still equalled the deposit, so the total (D+2 cash + stocks) was
// too high by the buy's amount; a reading under an hour later was right. That reading set the day's peak, the record's
// high and a short spike in the account graph.
//
// The rule that acts is the narrow state seen (the review's choice): a previous-day buy or sell, no trade today, and
// D+1 and D+2 cash both equal to the deposit. A general relation (D+2 cash = deposit - buys + sells - fees, previous
// day and today) held in 358 of 359 stored readings and failed only on that one; it runs in observe mode: when it
// disagrees and the narrow state does not, one log line with the amount and the fields, nothing else changes.
//
// While a reading is in the narrow state the app holds the last consistent reading of the same account for the account
// value (display, the day's record, reviews, the loss check) and takes no baseline, peak, high, low or graph point from
// it. A reading with a trade today ends the hold at once. With no earlier reading, or after 3 hours, the reading is
// used, marked provisional and valued from KIS's own parts where they give a figure (B1, estimateKr), but still never for
// the baseline, peak, high, low or graph. An order is prepared from a fresh
// balance and KIS's orderable quantity (kis-client.cjs prepareOrder), its limits measured on limitReading (below); the funding check read the held value until item A
// (it refused every buy as stale) and now reads the fresh reading with the smallest cash figure (holdCash, below).

const FIELDS=['dnca_tot_amt','nxdy_excc_amt','prvs_rcdl_excc_amt','bfdy_buy_amt','thdt_buy_amt','bfdy_sll_amt','thdt_sll_amt','bfdy_tlex_amt','thdt_tlex_amt','scts_evlu_amt','tot_evlu_amt'];
const CORE=['dnca_tot_amt','nxdy_excc_amt','prvs_rcdl_excc_amt','bfdy_buy_amt','thdt_buy_amt','bfdy_sll_amt','thdt_sll_amt'];
const num=v=>typeof v==='number'&&Number.isFinite(v);
const BOUND_MS=3*3600000;

/**
 * The settlement check of a KIS Korean balance's raw summary fields, or null when the reading is consistent (or the
 * fields needed are missing: then nothing is concluded). overnight: the narrow state (acts). relationOff: the general
 * relation disagrees by more than ₩1 (observed only).
 */
function krCheck(raw){
  if(!raw||typeof raw!=='object'||CORE.some(k=>!num(raw[k])))return null;
  const v=k=>num(raw[k])?raw[k]:0;const deposit=v('dnca_tot_amt');
  const tradeToday=v('thdt_buy_amt')>0||v('thdt_sll_amt')>0,previousTrade=v('bfdy_buy_amt')>0||v('bfdy_sll_amt')>0;
  const overnight=previousTrade&&!tradeToday&&v('nxdy_excc_amt')===deposit&&v('prvs_rcdl_excc_amt')===deposit;
  const expected=deposit-v('bfdy_buy_amt')-v('thdt_buy_amt')+v('bfdy_sll_amt')+v('thdt_sll_amt')-v('bfdy_tlex_amt')-v('thdt_tlex_amt');
  const offBy=Math.round(v('prvs_rcdl_excc_amt')-expected);const relationOff=Math.abs(offBy)>1;
  if(!overnight&&!relationOff)return null;
  return {overnight,relationOff,offBy,fields:Object.fromEntries(FIELDS.filter(k=>num(raw[k])).map(k=>[k,raw[k]]))};
}
const won=n=>'₩'+Math.round(Math.abs(n)).toLocaleString('en-US');

/**
 * Decides which Korean reading the app uses. accept(snapshot) returns {balance, held, provisional, reason}:
 * - held: balance is the last consistent reading (the new one is in the overnight state);
 * - provisional: balance is the new reading, in the overnight state, used because there is no earlier one or the hold
 *   reached its bound, with its cash worked out where it can be (estimateKr) and marked settlementProvisional; it must
 *   not set the baseline, the day's peak, high or low, or a graph point.
 * log(title, body) receives one line per state, not one per reading.
 */
class BalanceHold {
  constructor({log=()=>{},clock=Date.now,boundMs=BOUND_MS}={}){this.log=log;this.clock=clock;this.boundMs=boundMs;this.heldSince=null;this.consistent=null;this.logged=new Set();}
  once(key,title,body){if(this.logged.has(key))return;this.logged.add(key);if(this.logged.size>50)this.logged.delete(this.logged.values().next().value);try{this.log(title,body);}catch{}}
  accept(snapshot){
    const check=snapshot?.settlementCheck??null;
    if(check?.relationOff&&!check.overnight)this.once(`relation|${snapshot.accountKey}|${check.offBy}|${JSON.stringify(check.fields)}`,'KIS balance check (observe only)',
      `Projected settled cash (D+2) differs from the deposit less buys and fees plus sales by ${check.offBy>0?'+':'-'}${won(check.offBy)}; the reading is used as before. Fields: ${JSON.stringify(check.fields)}`);
    if(!check?.overnight){if(this.heldSince!=null&&snapshot?.accountKey)this.once(`end|${this.heldSince}`,'KIS balance reading consistent again','The overnight hold ended; the new reading is used.');
      this.heldSince=null;if(snapshot?.accountKey)this.consistent=snapshot;return {balance:snapshot,held:false,provisional:false,reason:null};}
    const now=this.clock();if(this.heldSince==null)this.heldSince=now;
    const reason=`KIS has not yet netted last night's settlement: projected settled cash equals the deposit while a previous-day ${check.fields.bfdy_buy_amt>0?'buy':'sale'} is listed, ${won(check.offBy)} off`;
    const previous=this.consistent?.accountKey===snapshot.accountKey?this.consistent:null;
    if(previous&&now-this.heldSince<this.boundMs){
      this.once(`hold|${this.heldSince}`,'KIS balance reading held',`${reason}. Using the reading of ${previous.timestamp??'earlier'} until KIS updates it.`);
      return {balance:previous,held:true,provisional:false,reason};}
    this.once(`provisional|${this.heldSince}|${previous?'bound':'none'}`,'KIS balance reading used provisionally',`${reason}. ${previous?'Held for 3 hours; the reading is now shown':'No earlier reading to hold; the reading is shown'}, but the day's baseline, peak, high, low and graph do not take it.`);
    return {balance:{...snapshot,...(estimateKr(snapshot)??{}),settlementProvisional:reason},held:false,provisional:true,reason};
  }
}
// B1 (artifacts/reviews/2026-12-14-value-step/design-b.md): a provisional Korean reading is valued from KIS's own parts, so
// every reader of the accepted reading gets one corrected, marked figure. settlementEstimated {low, high} is the settled
// cash once KIS has netted the listed trades; settledCash and reportedTotal (holdings plus that cash) carry the low end.
// - A sale listed: the own-parts figure, low and high alike (found in live use to be the figure KIS then shows).
// - A purchase listed: whether KIS has already taken it from that night's deposit is not known, so a range: low as if it
//   has not, high as if it has (a sale listed beside it is owed either way; the fees are left out of the high).
// Both take the deposit to hold every earlier settlement already, which is not proven for trades on consecutive days, so
// the figure values the account, marked, and never decides the loss check or the day's baseline (live-engine.cjs lossNow).
// Null, so the reading stays as KIS gave it (unestimated): a trade or fee figure missing, not a number or negative, or an
// account with a margin loan or a short, which is valued from KIS's net assets. The raw fields and the deposit are never changed, and KIS's own
// two figures are kept as reported (the Connections page shows them as KIS's).
const ESTIMATE_REASON='KIS has not netted last night\'s settlement yet; Korean cash is worked out from KIS\'s own figures';
const UNESTIMATED_REASON='KIS has not netted last night\'s settlement yet, so Korean cash may be off by a whole trade';
const PARTS=['bfdy_buy_amt','thdt_buy_amt','bfdy_sll_amt','thdt_sll_amt','bfdy_tlex_amt','thdt_tlex_amt'];
function estimateKr(s){
  const low=expectedCash(s?.raw);if(low==null||!Array.isArray(s.holdings))return null;
  if(PARTS.some(k=>!num(s.raw[k])||s.raw[k]<0))return null;
  if(s.loanTotal||s.shortProceeds||s.shorts?.length||s.holdings.some(h=>h.loans?.length))return null;
  const stocks=s.holdings.reduce((n,h)=>n+(num(h.marketValue)?h.marketValue:h.quantity*h.price),0);if(!num(stocks))return null;
  const high=s.raw.bfdy_buy_amt>0?s.raw.dnca_tot_amt+s.raw.bfdy_sll_amt:low;
  return {settledCash:low,reportedTotal:low+stocks,settlementEstimated:{low,high,reported:{settledCash:s.settledCash??null,reportedTotal:s.reportedTotal}}};
}
// B3: the reading an order's limits are measured on (exposure base, short cap, company, product, extended-session and armed
// buy limits), for a Korean reading KIS is still settling; any other reading is returned as it is. Only its money figures
// differ: the raw fields, the deposit and the holdings stay.
// - An order that opens or adds exposure: the smaller of estimateKr's low end and KIS's own figures (the estimate rests on the
//   deposit holding every earlier settlement, not proven, so it may lower a limit and never raise one); without an estimate, KIS's own figures less what its
//   projected cash holds above its own parts, so an un-netted purchase never raises a limit.
// - An order that closes exposure: the high end, never below KIS's own total, so this never refuses a sale or a stop that
//   the reading as read would have let through. A total that is not a number (KIS's client refuses such a reading) stays as
//   this reading has it, so the limit applies or not exactly as it did.
function limitReading(s,{closing=false}={}){
  if(!settling(s))return s;
  const own=s.settlementEstimated?s:(e=>e?{...s,...e}:null)(estimateKr(s));
  if(own){const est=own.settlementEstimated,kis=est.reported,stocks=own.reportedTotal-own.settledCash,pick=closing?Math.max:Math.min;
    const cash=pick(closing?est.high:est.low,num(kis.settledCash)?kis.settledCash:s.raw.prvs_rcdl_excc_amt);
    return {...s,settledCash:cash,reportedTotal:closing&&!num(kis.reportedTotal)?s.reportedTotal:pick(cash+stocks,kis.reportedTotal),settlementEstimated:{...est,low:cash,high:cash}};}
  const over=closing?0:unnettedExcess(s);if(!over)return s;const less=v=>num(v)?v-over:v;
  return {...s,settledCash:less(s.settledCash),reportedTotal:less(s.reportedTotal),...(num(s.netAssets)?{netAssets:less(s.netAssets)}:{}),...(num(s.grossTotal)?{grossTotal:less(s.grossTotal)}:{})};
}
// Why a buy is refused as RISK_DATA_UNAVAILABLE when that figure is 0 or less (the code's other use: the valuation unreadable).
const LIMIT_BASE_REASON='KIS is still updating last night\'s trades, and the account value the limits use is zero or less for now, so a buy cannot be checked against them';
// How far a settling reading's projected cash is above what its own parts give (an un-netted purchase), never below 0.
function unnettedExcess(s){if(!settling(s))return 0;const expected=expectedCash(s.raw),shown=num(s.settledCash)?s.settledCash:s.raw?.prvs_rcdl_excc_amt;return num(expected)&&num(shown)?Math.max(0,shown-expected):0;}
// Whether KIS is still settling a Korean reading (held, provisional or as read): B2, no baseline and no loss check on it.
const settling=s=>Boolean(s?.settlementProvisional||s?.settlementCheck?.overnight);
// Item A (the user, 2026-12-01: "Allow on the smallest figure." and "Buys are held to the smallest cash figure.";
// artifacts/reviews/2026-12-01-phone-and-live-issues/itemA-design.md): while a Korean reading is in the overnight state
// (held, or used provisionally after the bound or with none earlier), the funding check uses the smallest of the fresh
// reading's deposit, the D+2 cash expected from its own parts (deposit − previous-day and today's buys + sales − fees,
// the relation krCheck computes; a missing fee field counts as 0) and, when there is one, the last consistent reading's
// own Korean cash (min of its cash and settled cash). Never the un-netted D+2 or D+1 figure. Null when a figure is
// missing or not a number, or the earlier reading is of another account: the check then refuses as before.
const HOLD_BASIS='KIS is netting last night\'s settlement: the smallest of the deposit, the cash expected once KIS has netted it, and the last reading before';
// The D+2 cash a Korean reading's own parts give (deposit − previous-day and today's buys + sales − fees; a missing fee
// field counts as 0), or null when a CORE field is missing or not a number.
function expectedCash(raw){if(!raw||typeof raw!=='object'||CORE.some(k=>!num(raw[k])))return null;const v=k=>num(raw[k])?raw[k]:0;
  const e=raw.dnca_tot_amt-v('bfdy_buy_amt')-v('thdt_buy_amt')+v('bfdy_sll_amt')+v('thdt_sll_amt')-v('bfdy_tlex_amt')-v('thdt_tlex_amt');return num(e)?e:null;}
// Item A2 (the user, 2026-12-01: "Yes inside 1.6.2."): the wording of the two other cases where the check's Korean cash
// differs from KIS's figures.
const LOWER_BASIS='KIS\'s settled cash is higher than its own figures add up to (deposit − buys + sales − fees): the smaller amount';
const MISSING_BASIS='KIS\'s live balance is missing a figure the cash check needs: buys wait for a complete reading';
const MOCK_BASIS='KIS\'s mock balance does not give the figures the cash check uses: the smaller of the deposit and settled cash';
function holdCash({raw,held=null,account=null}){
  if(!raw||typeof raw!=='object'||CORE.some(k=>!num(raw[k])))return null;const deposit=raw.dnca_tot_amt;
  const expected=expectedCash(raw);
  let earlier=null;if(held){if(account!=null&&String(held.accountKey??'')!==String(account))return null;earlier=Math.min(held.cash,num(held.settledCash)?held.settledCash:held.cash);if(!num(earlier))return null;}
  if(!num(expected))return null;return {kCash:Math.min(deposit,expected,...(earlier==null?[]:[earlier])),deposit,expected,earlier,basis:HOLD_BASIS};
}
// The Korean reading the funding check and the reviews' buying room use: outside the overnight state the reading in use;
// in it, the fresh KIS reading (its own time) with holdCash attached. snapshot: the reading in use (the held, consistent
// one while held); fresh: the new reading while held (kisState.heldReading); consistent: the last consistent reading of
// the same account (BalanceHold.consistent), for a provisional one.
function fundingReading({snapshot,fresh=null,consistent=null}){
  if(fresh&&fresh.accountKey&&snapshot?.accountKey===fresh.accountKey)return {...fresh,holdCash:holdCash({raw:fresh.raw,held:snapshot,account:fresh.accountKey})};
  if(snapshot&&(snapshot.settlementProvisional||snapshot.settlementCheck?.overnight)){const earlier=consistent&&consistent!==snapshot&&consistent.accountKey===snapshot.accountKey&&!consistent.settlementCheck?.overnight?consistent:null;
    return {...snapshot,holdCash:holdCash({raw:snapshot.raw,held:earlier,account:snapshot.accountKey})};}
  return snapshot??null;
}
// C1d-1 (settlement clean-up, W6): a KIS U.S. reading taken while KIS moves the settlement of a KRW-funded U.S. buy. On
// one morning a reading showed the settlement debit in U.S. cash (a negative balance) with the amount awaiting
// settlement already 0, before KIS credited the KRW exchange; the Korean deposit still held the KRW. That reading set
// a false U.S. low and a false Korean high, and the flow detector then saw a U.S. "deposit" and a Korean
// "withdrawal" the user removed by hand. The state: U.S. cash below 0, while the last consistent reading reported a U.S.
// buy amount awaiting settlement (ustl_buy_amt_smtl) and this one reports less. A real overdraft with nothing awaiting
// settlement before is not this state and is used as is.
// Same-reading netting (multi-order, m1/netting-design.md): when the next trade date is reported in that same reading,
// KIS's total moves by the net and may rise, so any amount reported now holds it too (seed 511: the debit below zero, taken
// as a USD payment, left a credit that lowered later buys).
function usDebit(snapshot,previous){
  const cash=Number(snapshot?.cash),before=Number(previous?.unsettled?.buyKRW)||0,now=Number(snapshot?.unsettled?.buyKRW)||0;
  return Number.isFinite(cash)&&cash<0&&before>0?{cashUSD:cash,unsettledBeforeKRW:before,unsettledNowKRW:now}:null;
}
/**
 * Decides which U.S. reading the app uses, as BalanceHold does for Korean readings. accept(snapshot) returns {balance,
 * held, provisional, reason}: held, the last consistent reading in place of one in the settlement-debit state (used for
 * the account value, the day's record, the graph and the flow detector, never for an order check); provisional, the new
 * reading after 3 hours or with no earlier one, which sets no record, band or graph point. The hold ends at the first
 * reading with U.S. cash at or above 0.
 */
class UsBalanceHold {
  constructor({log=()=>{},clock=Date.now,boundMs=BOUND_MS}={}){this.log=log;this.clock=clock;this.boundMs=boundMs;this.heldSince=null;this.consistent=null;this.logged=new Set();}
  once(key,title,body){if(this.logged.has(key))return;this.logged.add(key);if(this.logged.size>50)this.logged.delete(this.logged.values().next().value);try{this.log(title,body);}catch{}}
  accept(snapshot){
    const previous=this.consistent?.accountKey===snapshot?.accountKey?this.consistent:null;
    const debit=this.heldSince!=null?(Number(snapshot?.cash)<0?{cashUSD:Number(snapshot.cash)}:null):usDebit(snapshot,previous);
    if(!debit){if(this.heldSince!=null&&snapshot?.accountKey)this.once(`end|${this.heldSince}`,'KIS U.S. balance reading consistent again','The settlement hold ended; the new U.S. reading is used.');
      this.heldSince=null;if(snapshot?.accountKey)this.consistent=snapshot;return {balance:snapshot,held:false,provisional:false,reason:null};}
    const now=this.clock();if(this.heldSince==null)this.heldSince=now;
    const reason=`KIS is moving a U.S. settlement: U.S. cash is $${debit.cashUSD.toFixed(2)} while the KRW for the buy has not yet been exchanged`;
    if(previous&&now-this.heldSince<this.boundMs){this.once(`hold|${this.heldSince}`,'KIS U.S. balance reading held',`${reason}. Using the reading of ${previous.timestamp??'earlier'} until KIS completes it.`);return {balance:previous,held:true,provisional:false,reason};}
    this.once(`provisional|${this.heldSince}|${previous?'bound':'none'}`,'KIS U.S. balance reading used provisionally',`${reason}. ${previous?'Held for 3 hours; the reading is now shown':'No earlier reading to hold; the reading is shown'}, but the day's record, high, low and graph do not take it.`);
    return {balance:snapshot,held:false,provisional:true,reason};
  }
}
module.exports={estimateKr,settling,limitReading,unnettedExcess,LIMIT_BASE_REASON,ESTIMATE_REASON,UNESTIMATED_REASON,krCheck,BalanceHold,BOUND_MS,CORE,FIELDS,HOLD_BASIS,LOWER_BASIS,MOCK_BASIS,MISSING_BASIS,expectedCash,holdCash,fundingReading,usDebit,UsBalanceHold};
