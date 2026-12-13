// The Home line while armed conditional orders are not watched (found in live use: they were taken to stay at KIS). Only
// when conditional orders are on, the account is not the paper one, and they are not watched (auto trading stopped or
// not started); the word follows what they are: "stops" only when every one is a stop loss.
// With "Keep them working while auto trading is stopped" on, whileStoppedLines says it instead, unless another account is
// connected (the setting is then void for it).
export function unwatchedLine(state){const desk=state?.desk,config=state?.config;if(!desk||desk.monitoringActive!==false||!config?.conditionalOrders||config.scope==='paper'||desk.whileStopped?.on&&!(desk.whileStopped.connected&&desk.whileStopped.matches===false))return null;
  const orders=Array.isArray(desk.orders)?desk.orders:[];const n=orders.length;if(!n)return null;const stops=orders.every(o=>o.purpose==='stop_loss');
  const what=stops?(n===1?'stop is':'stops are'):(n===1?'armed conditional order is':'armed conditional orders are');
  return `${n} ${what} not watched until auto trading is started.`;}
// Orders while stopped, B-1: armed orders watched, but their quote older than 2 minutes while their session is open
// (electron/armed-quotes.cjs staleArmed); never nothing.
// Each stock by its own cause (desk.staleWhy): KIS's request limit (with its time), no price from KIS for it, more stocks
// than can be priced (named by the orders left unwatched), or no fresh prices. One sentence per cause present.
const some=(list,n=4)=>`${list.slice(0,n).join(', ')}${list.length>n?` and ${list.length-n} more`:''}`;
export function stalePricesLine(state){const s=state?.desk?.stalePrices;if(!Array.isArray(s)||!s.length)return null;const why=state.desk.staleWhy??{gap:s};const out=[];
  if(why.limit?.stocks?.length){const at=Number.isFinite(why.limit.until)?new Date(why.limit.until).toLocaleTimeString('en-GB',{timeZone:'Asia/Seoul',hour:'2-digit',minute:'2-digit'}):null;out.push(`Orders not watched: prices wait for KIS's request limit${at?` until ${at} KST`:''} (${some(why.limit.stocks)}).`);}
  if(why.failed?.length)out.push(`No price from KIS for ${some(why.failed)}: orders that need it are not watched.`);
  if(why.capacity?.orders?.length)out.push(`Too many stocks to price (${why.capacity.watched}): these orders are not watched: ${some(why.capacity.orders)}.`);
  if(why.gap?.length)out.push(`Orders not watched: no fresh prices (${some(why.gap)}).`);
  return out.length?out.join(' '):null;}
// Orders while stopped, B-4: Home's lines with the setting on. block: what holds orders back (the red status line);
// info: what is watched while auto trading is stopped, sent by themselves or only proposed.
export function whileStoppedLines(state){const w=state?.desk?.whileStopped,config=state?.config;if(!w?.on||!config?.conditionalOrders||config.scope==='paper')return {block:null,info:null};
  const armed=Array.isArray(state.desk.orders)?state.desk.orders.length:0;
  if(w.everythingStopped)return {block:'Everything stopped: no order is watched.',info:null};
  if(!w.connected)return {block:(w.orders??armed)?'Orders not watched: KIS is not connected.':null,info:null};
  if(!w.watching||w.running)return {block:null,info:null};
  const later=w.takesEffectAtStart?' "Submit them automatically" takes effect at the next Start.':'';
  if(w.lossLimit)return {block:`Daily loss limit reached: auto trading stopped. ${w.lossLimit.closing} closing ${w.lossLimit.closing===1?'order is':'orders are'} still watched${w.lossLimit.covers?` (${w.lossLimit.covers} ${w.lossLimit.covers===1?'cover':'covers'})`:''}; ${w.lossLimit.buysWait} ${w.lossLimit.buysWait===1?'buy waits':'buys wait'}.`,info:null};
  if(!w.orders)return {block:null,info:'Auto trading is stopped. Armed orders will be watched while it is stopped.'};
  return {block:null,info:`Auto trading is stopped. ${w.said??''}${later}`.trim()};}
// B-1's capacity: more armed stocks outside the app's own price lists than the reader keeps priced at once (capacity, 40
// per market). Item 3b: says how many are not being checked right now, and that stops on stocks you hold are not affected.
export function capacityLine(state){const d=state?.desk,o=d?.outsidePolls;if(!d||d.monitoringActive!==true||!o)return null;const cap=Number(o.capacity)>0?Number(o.capacity):40;
  const over=[['Korea',o.KR],['U.S.',o.US]].filter(([,n])=>Number(n)>cap);if(!over.length)return null;
  return over.map(([m,n])=>`${m}: about ${n-cap} of ${n} armed-order stocks are not being checked right now: the app keeps at most ${cap} priced among stocks outside its price lists.`).join(' ')+' Stops on stocks you hold are not affected unless their condition reads such a stock.';}
// Review of item 3, point 6: stops that have not been sendable for 5 minutes because KIS's sign-in expired (tried each
// minute still). Red status line.
export function signInStopsLine(state){const s=(state?.desk?.signInStops??[]).filter(x=>typeof x==='string');if(!s.length)return null;
  return `The stop${s.length>1?'s':''} for ${s.slice(0,3).join(', ')}${s.length>3?` and ${s.length-3} more`:''} cannot be sent: the KIS sign-in has expired. Tried again each minute.`;}
// Review of item 9 (N3): hit stops that have been waiting 5 minutes on end, with the reason of that moment. Red status line.
export function hitWaitsLine(state){const s=(state?.desk?.hitWaits??[]).filter(x=>typeof x?.symbol==='string');if(!s.length)return null;
  const one=x=>`The stop for ${x.symbol} was hit and is waiting: ${String(x.why??'').slice(0,160)}.`;return s.length===1?one(s[0]):`${one(s[0])} (+${s.length-1} more)`;}
// S1: a market whose trading day is not opened because KIS is still settling: the app can send no order there, whatever the
// loss limit. The market's own panel always says it; Home says it in red while the market is open or an armed order there
// waits (unopenedNow). Only stops and sales are promised to wait: a Korean buy with a loss limit set is rejected.
export const dayUnopenedText=market=>`The app can't send ${market==='US'?'U.S.':'Korean'} orders yet, stops included: KIS ${market==='US'?'is still settling a U.S. trade':'has not finished updating last night\'s trades'}. Stops and sales that are hit stay armed and wait. Stopping and starting auto trading opens the day now; armed orders may not be watched while it is stopped.`;
export function dayUnopenedLine(state){const m=(state?.unopenedNow??[]).filter(x=>x==='KR'||x==='US');return m.length?m.map(dayUnopenedText).join(' '):null;}
export const buysWaitForKis=state=>(state?.emergency?.waitingMarkets??[]).some(m=>!(state?.unopenedMarkets??[]).includes(m));
// Item 8 stage (c): Home's one line, the scout's groups held of planned, then cash, in the scout's order ("Plan by time: Core
// 35% of 40% · Swing 6% of 20% · Cash 41% of 30%."). Absent when the plan states no groups.
export function planByTimeLine(state){const b=state?.scout?.planOverview?.block;if(!b||!Array.isArray(b.groups)||!b.groups.length)return null;
  const p=v=>typeof v==='number'?`${Math.round(v)}%`:'—';
  return `Plan by time: ${[...b.groups.map(g=>`${g.name} ${p(g.actualPct)} of ${p(g.plannedPct)}`),...(b.cash?[`Cash ${p(b.cash.actualPct)} of ${p(b.cash.plannedPct)}`]:[])].join(' · ')}.`;}
// Item 3c: holdings whose stops together cover fewer shares than are held. Information, not a fault (stops may be split):
// one line naming the first, "(+N more)" for the rest, which Home's More names with each one's Dismiss.
export function uncoveredLine(state){const u=(state?.desk?.unprotected??[]).filter(x=>x?.uncovered);if(!u.length)return null;const one=x=>x.coverUnknown||x.coveredQuantity==null?`${x.symbol} (cover of ${x.heldQuantity} not known)`:`${x.symbol} (${x.coveredQuantity} of ${x.heldQuantity})`;
  return {line:`Stops cover fewer shares than you hold: ${one(u[0])}${u.length>1?` (+${u.length-1} more)`:''}.`,rows:u.map(x=>({symbol:x.symbol,text:`${one(x)}.`}))};}
// A stop that was hit and is held by the one-open rule (B-4 review): the holding has no working stop until that order is
// done. Running or stopped.
export function heldStopsLine(state){const u=(state?.desk?.unprotected??[]).filter(x=>x?.held);if(!u.length)return null;
  return u.map(x=>`${x.symbol}${x.short?' short':''} has no working stop loss: its stop was hit and is waiting (${x.waiting}).`).join(' ');}
// Short selling B3d-1: a conditional buy waits because a short is open and KIS's orderable cash could not be read.
export function shortCashWaitLine(state){const n=(state?.desk?.orders??[]).filter(o=>typeof o?.waiting==='string'&&o.waiting.startsWith('a short is open and KIS\'s orderable cash')).length;return n?`Buys wait: a short is open and KIS's orderable cash could not be read (${n} ${n===1?'order':'orders'}).`:null;}
// Short selling B3d-3: a short in its loan-end window that is not being covered, or whose cover waits for your approval.
// The shortfall held back from the app's buys (the user's answer, 2026-11-24): how much and why, while it applies;
// unreadable while a short is open: the app's buys wait. No short open, or nothing losing: no line.
export function shortfallLine(state){const f=state?.desk?.shortfall;if(!f?.open)return {block:null,info:null};
  if(!f.known)return {block:`Buys wait: a short is open and what buying it back costs beyond its proceeds could not be read (${f.missing.join(', ')}).`,info:null};
  if(!(f.amount>0))return {block:null,info:null};const names=f.rows.map(r=>r.symbol);
  return {block:null,info:`₩${f.amount.toLocaleString('en-US')} of your cash is held back from the app's buys: your ${names.length===1?'short of '+names[0]+' costs':'shorts of '+names.join(', ')+' cost'} more to buy back than ${names.length===1?'its sale':'their sales'} brought in.`};}
// The token fix: KIS has not answered for more than 3 minutes while orders are armed or auto trading runs: nothing is
// watched or sent. The reason in plain words: an ended sign-in (EGW00123 / EGW00121) or a connection error.
// The U.S. feed counts the same (state.kisFeed.us); the earlier of the two failures is named.
export function kisDownLine(state,now=Date.now()){const feeds=[state?.kisFeed,state?.kisFeed?.us].filter(x=>x?.status==='error'&&Number.isFinite(x.since)&&now-x.since>180000).sort((a,b)=>a.since-b.since);const f=feeds[0];if(!f)return null;
  const armed=(state?.desk?.orders??[]).length>0,running=Boolean(state?.config?.enabled&&state?.config?.autoSubmit);if(!armed&&!running)return null;
  const at=new Date(f.since).toLocaleTimeString('en-GB',{timeZone:'Asia/Seoul',hour:'2-digit',minute:'2-digit'});const why=['EGW00123','EGW00121'].includes(f.brokerCode)?'its sign-in expired':'a connection error';
  return `KIS is not answering since ${at} (${why}): armed orders and stops are not watched until it answers.`;}
export function shortLoanLine(state){const a=state?.desk?.shortLoanAlarms??[];if(!a.length)return null;return a.map(x=>x.cause==='approval'?`The short of ${x.symbol} ends its loan on ${x.end}: its cover waits for your approval.`:x.cause==='unwatched'?`${x.symbol} short ends its loan on ${x.end}: its cover is armed but not watched until auto trading is started.`:`The short of ${x.symbol} ends its loan on ${x.end} and is not being covered (${x.words}).`).join(' ');}
