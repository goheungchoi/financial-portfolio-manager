// Journal redesign (1.5.50, artifacts/reviews/2026-11-11-next-update/journal-plan.md): the tab model and the decision
// summary, kept apart from the components so they can be tested on their own.
import type {DeskState} from './RuntimeSettings';
// J1: one row of six tabs, Decisions first.
export const JOURNAL_TABS=['Decisions','Orders and triggers','Trades','Lessons','Scoreboard','Replay'] as const;
// A saved tab that no longer exists opens Decisions; the earlier "Reviewed lessons" is now Lessons.
export const journalTab=(saved:string|null|undefined):string=>saved==='Reviewed lessons'?'Lessons':(JOURNAL_TABS as readonly string[]).includes(String(saved))?String(saved):'Decisions';
// Badges: armed conditional orders, and lessons awaiting review (as before). unmonitored: orders are armed but not
// checked, because auto trading is paused.
export function journalBadges(state:{desk?:DeskState|null;lessons:{lifecycle?:{status:string}|null}[]}):{'Orders and triggers':number;Lessons:number;unmonitored:boolean}{
  const armed=state.desk?.orders?.length??0,pending=state.lessons.filter(l=>!l.lifecycle||['pending','needs-review'].includes(l.lifecycle.status)).length;
  return {'Orders and triggers':armed,Lessons:pending,unmonitored:armed>0&&state.desk?.monitoringActive===false};
}
// J2: the first sentences of an explanation, and whether there is more.
export function firstSentences(text:string,n=3):{short:string;more:boolean}{
  const parts=String(text??'').match(/[^.!?]+(?:[.!?]+["”’)]*|$)\s*/g)?.filter(s=>s.trim())??[];
  return {short:parts.slice(0,n).join('').trim(),more:parts.length>n};
}
// What became of the review's order, for the Journal's pill and its Order fact. An order the engine saved is not
// necessarily sent: one refused before it left the app (KIS's request limit, an expired check, its session closed, an
// unconfirmed credit path) is recorded with an id. Until 2026-11-17 the pill said "Order submitted" for every order with
// an id. orderOutcome is the engine's status and reason, recorded from that date; an older record falls back on its note.
// outcome: a further order's recorded result (electron/automation.cjs placeBatch): PROPOSED when it waits for your approval,
// NOT_PROPOSED when the engine made no proposal, otherwise the code that stopped it before an order existed (a refusal,
// a stop, BLOCKED).
type OrderRecord={proposalId?:string|null;orderId?:string|null;executionNote?:string|null;orderOutcome?:{status?:string|null;reason?:string|null}|null;outcome?:{class?:string|null;code?:string|null}|null};
const NOT_SENT=['ORDER_NOT_SENT','SESSION_CLOSED','CREDIT_PATH_UNVERIFIED'];
export function orderPill(review:OrderRecord):string{
  // No order: the recorded outcome decides (F3: a proposal refused for capacity read "Proposal created"); the first order
  // and older records have none, and the note's start ("Not sent: ...") is the fallback.
  if(!review.orderId){const code=review.outcome?.code;if(code)return code==='PROPOSED'?'Proposal created':code==='NOT_PROPOSED'?'No order':'Not sent';
    if(/^Not sent/.test(review.executionNote??''))return 'Not sent';return review.proposalId?'Proposal created':'No order';}
  const o=review.orderOutcome;
  if(!o)return /^Not sent/.test(review.executionNote??'')?'Not sent':'Order sent';
  if(o.status==='Rejected')return NOT_SENT.includes(o.reason??'')?'Not sent':'Rejected by KIS';
  if(o.status==='Uncertain'||o.status==='Submitting')return 'Unclear: check KIS';
  return 'Order sent';}
// M-6 part 3: a review that placed several orders (allOrders, from electron/review-orders.cjs, given only then).
export type ReviewOrder={item:number;action:string;symbol:string;quantity:number}&OrderRecord;
export const ordersOf=(review:{allOrders?:ReviewOrder[]|null}):ReviewOrder[]|null=>Array.isArray(review.allOrders)&&review.allOrders.length?review.allOrders:null;
// The title of a review with several orders: "{n} orders", with "first held back" only when the app held the first order
// back (decision.withheld); a Hold the AI chose as its first is not held back (the planner's F1, scenario p06).
export function batchTitle(review:{allOrders?:ReviewOrder[]|null;decision:{action:string;withheld?:unknown}}):string|null{const all=ordersOf(review);if(!all)return null;
  const n=all.length;return `${n} order${n===1?'':'s'}${review.decision.withheld?', first held back':''}`;}
// F4: what a review with several orders did, counted by action ("2 buys, 1 sale"), with "first held back" as in
// batchTitle; and the one action they share, or "Mixed". A single action tag would name only the first order.
const WORDS:Record<string,[string,string]>={Buy:['buy','buys'],Sell:['sale','sales']};
export function batchCounts(review:{allOrders?:ReviewOrder[]|null;decision:{action:string;withheld?:unknown}}):string|null{const all=ordersOf(review);if(!all)return null;
  const n=new Map<string,number>();for(const o of all)n.set(o.action,(n.get(o.action)??0)+1);
  return [...n].map(([a,k])=>{const [one,many]=WORDS[a]??[a.toLowerCase(),a.toLowerCase()+'s'];return `${k} ${k===1?one:many}`;}).join(', ')+(review.decision.withheld?', first held back':'');}
export function batchAction(review:{allOrders?:ReviewOrder[]|null}):string|null{const all=ordersOf(review);if(!all)return null;return new Set(all.map(o=>o.action)).size===1?all[0].action:'Mixed';}
// Whether a review matches the Buy/Sell/Hold filter: any of its orders for a batch, its decision otherwise.
export function matchesAction(review:{allOrders?:ReviewOrder[]|null;decision:{action:string}},action:string):boolean{
  if(action==='All')return true;const all=ordersOf(review);return all?all.some(o=>o.action===action):review.decision.action===action;}
// J2: up to three facts the decision already records. A fact that is not recorded is left out: no placeholder, no guess.
export function decisionFacts(review:OrderRecord&{decision:{plan?:{thesis?:string}|null}},usage?:{calls:number;micro:number}|null):{label:string;value:string}[]{
  const all=ordersOf(review as {allOrders?:ReviewOrder[]});
  const facts=[{label:all?'Orders':'Order',value:all?`${all.filter(o=>orderPill(o)==='Order sent').length} of ${all.length} sent`:orderPill(review)}];
  const thesis=typeof review.decision.plan?.thesis==='string'?review.decision.plan.thesis.trim():'';if(thesis)facts.push({label:'Plan',value:firstSentences(thesis,1).short});
  if(usage&&Number.isFinite(usage.calls)&&usage.calls>0)facts.push({label:'AI',value:`${usage.calls} AI call${usage.calls>1?'s':''}${Number.isFinite(usage.micro)&&usage.micro>0?usage.micro<5000?' · < $0.01':` · $${(usage.micro/1e6).toFixed(2)}`:''}`});
  return facts;
}
// Design 2026-12-21-open-review, item 4: orders kept for a closed market (decided again at its open) say so on Home:
// "waiting for the open" when every order of the review was kept, "1 waiting for the open" when some were.
export function waitingNote(r:{orders?:{waiting?:boolean}[];waiting?:boolean}):string|null{
  if(Array.isArray(r.orders)&&r.orders.length){const k=r.orders.filter(o=>o?.waiting).length;return !k?null:k===r.orders.length?'waiting for the open':`${k} waiting for the open`;}
  return r?.waiting?'Waiting for the open':null;}
// A decision card's head (design 2026-12-21-open-review, item 4): every order of the decision, up to three, then "+n more
// orders"; a further order with another action names it. "1 share", not "1 shares".
type HeadOrder={action?:string;symbol?:string;quantity?:number};
export function decisionHead(d:HeadOrder&{credit?:string;moreOrders?:HeadOrder[]}):string{
  const shares=(q?:number)=>`${q} share${q===1?'':'s'}`;const more=(Array.isArray(d.moreOrders)?d.moreOrders:[]).filter(o=>o&&o.action&&o.action!=='Hold'&&o.symbol);
  const first=`${d.symbol} · ${shares(d.quantity)}${d.credit&&d.credit!=='none'?` (${d.credit})`:''}`;
  const shown=more.slice(0,2).map(o=>`${o.action!==d.action?o.action+' ':''}${o.symbol} · ${shares(o.quantity)}`),rest=more.length-shown.length;
  return [first,...shown].join(', ')+(rest>0?`, +${rest} more order${rest===1?'':'s'}`:'');}
