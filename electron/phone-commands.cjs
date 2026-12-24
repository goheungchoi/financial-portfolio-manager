// Phone control (1.6.0), stage P3: what Status, Stop and Stop everything do from the phone (artifacts/reviews/
// 2026-11-25-phone-control). Stop calls auto-launch.cjs stop(automation) and Stop everything automation.stopEverything(),
// the functions the desktop's buttons call (main.cjs runtime:stop and runtime:stop-everything), and the reply is their own
// sentence, which already says what happens to the armed orders. Status is built from the app's own state, in fixed
// sentences; amounts follow "Show amounts in snapshots" (config.phoneAmounts). Start (P4) shows what would start, holds
// the desktop's launch token (auto-launch.cjs launchState) and, after the button and the PIN, calls auto-launch.cjs
// start(automation, token): the function the desktop's Start calls (main.cjs runtime:start), with every refusal in its own
// words. The lost-order commands (P5): /orders lists the orders whose KIS reply was lost; /link and /nottaken, after the
// PIN, run the desktop's linkUncertain and markNotTaken on one of them.
const L=require('./auto-launch.cjs');const {PROVISIONAL_NOTE}=require('./phone-snapshot.cjs');
const MODEL_NAMES=require('./ai-models.cjs').modelNames();
const CHANGED='Settings or account changed. Check the updated account label and try again.';
const START_CONFIRM='Confirm below, then enter your PIN. This request ends in 2 minutes.';
const NOT_YET='Phone control is being built: this command is not active yet.';
const at=t=>Number.isFinite(t)&&t>0?new Date(t).toLocaleTimeString('en-GB',{hour:'2-digit',minute:'2-digit',timeZone:'Asia/Seoul'})+' KST':null;
const SCOPE={kis:'Korea',us:'U.S.',both:'Korea and U.S.',paper:'Paper'};
const won=n=>'₩'+Math.round(n).toLocaleString('en-US');
const plural=(n,one,many)=>`${n} ${n===1?one:many}`;
// automation: the app's Automation. equity(): the account value in KRW, or null (for Status with amounts shown);
// provisional(): whether that value is built on a reading KIS is still settling (phone-snapshot.cjs isProvisional).
// Each line is read on its own: a getter that throws or gives an odd shape drops that line, never the reply (P3 review, 6).
// A value that could not be read says so ("not known"), never a guess; with nothing read the reply is the last-resort
// sentence (P3 follow-up B).
function statusText(automation,{equity=()=>null,provisional=()=>false}={}){if(!automation||typeof automation!=='object')return 'Status could not be read.';
  const a=automation;let c={};try{c=a.config&&typeof a.config==='object'?a.config:{};}catch{c={};}const lines=[];let known=0;
  const line=fn=>{try{const v=fn();if(typeof v==='string'&&v){lines.push(v);return true;}}catch{}return false;};
  const fact=fn=>{if(line(fn))known++;};
  let running=null;try{if(typeof a.autoTradingRuns==='function')running=Boolean(a.autoTradingRuns());}catch{running=null;}
  if(running===null)line(()=>'Auto trading: not known.');
  else fact(()=>{let env=null;try{env=a.live?.getConnection?.()?.snapshot?.environment??null;}catch{}const kind=env==='live'?' (live account)':env==='mock'?' (mock account)':'';
    return `Auto trading: ${running?'running':'stopped'} · ${SCOPE[c.scope]??'—'}${kind}.`;});
  if(c.phoneAmounts)fact(()=>{const v=equity();if(!Number.isFinite(v))return null;let p=false;try{p=provisional()===true;}catch{}
    return `Account value: ${won(v)}.${p?' '+PROVISIONAL_NOTE:''}`;});
  if(running!==null)fact(()=>{let next=null;try{next=Number(a.nextReviewAt?.())||null;}catch{next=null;}const nextText=next?at(next):running?'none scheduled':'not while stopped';
    return `Last review: ${at(Number(a.lastRun))??'none yet'}. Next review: ${nextText}.`;});
  // Armed orders and whether they are watched now, in the words Home and Stop use.
  let armed=null;try{if(a.config&&typeof a.config==='object'){const v=c.conditionalOrders?a.desk.orders(a.watchScope()):[];armed=Array.isArray(v)?v:null;}}catch{armed=null;}
  if(armed===null)line(()=>'Armed orders: not known.');
  else fact(()=>{if(!armed.length)return 'No armed orders.';const many=plural(armed.length,'armed order is','armed orders are');
    if(running===null)return `${plural(armed.length,'armed order','armed orders')}; whether watched is not known.`;if(running)return `${many} watched.`;
    let w=null;try{w=a.watchingWhileStopped?.()?a.whileStoppedState():null;}catch{w=null;}
    if(w&&typeof w==='object'){try{const t=L.watchedWords(w);if(typeof t==='string'&&t)return t;}catch{}}return `${many} not watched until you start auto trading.`;});
  let orders=null;try{if(typeof a.live?.orders==='function')orders=[...(a.live?.orders?.()??[]),...(a.usLive?.orders?.()??[])].filter(o=>o&&typeof o==='object');}catch{orders=null;}
  // Waiting for approval: a proposal still inside its approval time, as Home counts it (main.cjs attentionState). An expired
  // one stays Ready in the record but can no longer be sent (found in live use: Status counted expired proposals as waiting for approval).
  const nowMs=Date.now();if(orders){known++;const n=orders.filter(o=>o.status==='Ready'&&o.expiresAt>nowMs).length,u=orders.filter(o=>o.status==='Uncertain').length;
    if(n)line(()=>`${plural(n,'order waits','orders wait')} for your approval on the PC.`);
    if(u)line(()=>`${plural(u,'order has','orders have')} a lost KIS reply (/orders lists them).`);}
  let waits=[];try{waits=a.providerWaitState?.()??[];}catch{waits=[];}
  for(const w of Array.isArray(waits)?waits:[])fact(()=>w&&typeof w.name==='string'&&typeof w.nextTry==='string'?`${w.name}: waiting, next try ${w.nextTry} KST.`:null);
  let holds=[];try{holds=a.modelHoldState?.()??[];}catch{holds=[];}
  for(const h of Array.isArray(holds)?holds:[])fact(()=>h&&typeof h.name==='string'?`${h.name}: requests held until your Anthropic account allows data retention or you choose another model.`:null);
  // Many provider waits could pass the reply's limit: as many whole lines as fit, then how many more (P5 review, 2).
  return known&&lines.length?fitReply([lines[0]],lines.slice(1).map(l=>[l]),[]):'Status could not be read.';}
// The executor the phone service calls (phone-service.cjs). Every outcome is the desktop function's own sentence or a
// fixed one; an error answers with its public text, never a stack or a value from Discord.
// The markets Start would enable, by scope (auto-launch.cjs engines).
const marketsOf=a=>{const s=a.config?.scope;return s==='both'?[['KR',a.live],['US',a.usLive]]:s==='kis'?[['KR',a.live]]:s==='us'?[['US',a.usLive]]:[];};
// What the phone holds beside the desktop token (P4 review, 2): what the user set, never a running value (P4 second
// review, 1). From each market's saved trading policy the limit fields (live-engine.cjs LIMIT_FIELDS: symbols, the caps,
// lossLimit, anyStock, which start() applies again), but maxDailyLossKRW only when it is an amount the user typed: in
// percent mode it is figured from the day's baseline at each save, as day, baseline, valuation and dayPeakEquity move with
// the account. From the exposure policy each section's user-set keys (exposure.cjs DEFAULT_POLICY: short selling, margin,
// leveraged products). Taken with the summary and compared just before start(); a value that cannot be read throws, so
// nothing starts on it.
const userLimits=p=>{if(!p)return null;const {LIMIT_FIELDS}=require('./live-engine.cjs');const out={};for(const k of [...LIMIT_FIELDS].sort())if(p[k]!==undefined)out[k]=p[k];
  if(p.lossLimit?.mode==='percent')delete out.maxDailyLossKRW;return out;};
const userExposure=p=>{if(!p)return null;const {DEFAULT_POLICY}=require('./exposure.cjs');
  return Object.fromEntries(Object.keys(DEFAULT_POLICY).map(s=>[s,Object.fromEntries(Object.keys(DEFAULT_POLICY[s]).map(k=>[k,p[s]?.[k]??null]))]));};
function phoneFingerprint(a){const out={};for(const [m,e] of marketsOf(a)){if(!e)throw new Error('NO_ENGINE');
    out[m]={policy:userLimits(e.policy?.()??null),exposure:e.exposure?userExposure(e.exposure.policy(e.identity())):null};}
  return require('node:crypto').createHash('sha256').update(JSON.stringify(out)).digest('hex');}
// Margin buying and leveraged products when on, in the Short and leverage card's words ("automatic" / "propose only").
const exposureLines=(p,market)=>{const out=[];const how=s=>s.auto?'automatic':'propose only';
  if(market==='KR'&&p?.margin?.enabled)out.push(`Margin buying: on, ${how(p.margin)}; loans up to ${p.margin.maxLoanPctOfEquity}% of net assets.`);
  if(p?.leveragedEtps?.enabled)out.push(`Leveraged & inverse ETFs${market==='US'?' (U.S.)':' (Korea)'}: on, ${how(p.leveragedEtps)}; up to ${p.leveragedEtps.maxPctOfEquity}% of the account.`);return out;};
// What Start would start (P4): everything Start newly allows, since on the phone the screen cannot be seen. The account
// label as the desktop shows it (launchState label), the trading model, how orders go out, orders per review above 1,
// short selling (Korea: always on or off), conditional orders, each market's saved limits (the U.S. in the Start
// message's words, auto-launch.cjs usLine), and the armed orders. Money follows "Show amounts in snapshots": with it off
// a limit says only "set" or "not set". A line that cannot be read says "not known", never a default (P4 review, 3).
function startSummary(a){const c=a.config??{},amounts=c.phoneAmounts===true;const lines=['Start auto trading?'];const state=L.launchState(a);
  const add=(fn,unknown)=>{let v=null;try{v=fn();}catch{v=unknown;}if(typeof v==='string'&&v)lines.push(v);};
  add(()=>`Account: ${state.label}${String(state.label).endsWith('.')?'':'.'}`,'Account: not known.');
  add(()=>{const maker=require('./ai-models.cjs').decisionMaker(c);return `Trading model: ${maker==='ai'?MODEL_NAMES[c.openaiModel]??String(c.openaiModel):maker==='rules'?'Local rules':'none chosen'}.`;},'Trading model: not known.');
  add(()=>c.scope==='paper'?'Orders: paper practice; nothing is sent to KIS.':'Orders: buys and sales are sent to KIS automatically.','Orders: not known.');
  add(()=>{if(typeof a.ordersFor!=='function')return null;const n=a.ordersFor(a.agentModel('trading'));return Number.isInteger(n)&&n>1?`Up to ${n} orders per review.`:null;},'Orders per review: not known.');
  const markets=marketsOf(a);
  if(markets.some(([m])=>m==='KR'))add(()=>{const p=a.live.exposure.policy(a.live.identity()).short;if(!p?.enabled)return 'Short selling: off.';
    return `Short selling: on, ${p.auto?'automatic: a short the AI decides is sent by itself':'propose only: each short the AI decides waits for your approval'}; short positions up to ${p.maxGrossPctOfEquity}% of net assets.`;},'Short selling: not known.');
  // Margin and leveraged products: a line only when on (P4 second review, 3).
  for(const [m,e] of markets){let p=null;try{p=e?.exposure?e.exposure.policy(e.identity()):null;}catch{lines.push(`${m==='KR'?'Korea':'U.S.'} margin and leveraged products: not known.`);continue;}lines.push(...exposureLines(p,m));}
  if(c.conditionalOrders)add(()=>c.conditionalAutoSubmit?'Conditional orders: a hit armed order is submitted automatically when the conditions are met and every check passes.':'Conditional orders: when the conditions are met a hit armed order becomes a proposal that waits for approval.','Conditional orders: not known.');
  const money=(v,fmt)=>Number.isFinite(v)?(amounts?fmt(v):'set'):'not set';const usd=v=>`$${Number(v).toLocaleString('en-US')}`;
  const limits=(e,fmt)=>{if(!e||typeof e.policy!=='function')throw new Error('NO_ENGINE');const p=e.policy();const loss=p?.lossLimit?.mode==='percent'?`${p.lossLimit.value}%`:p?.lossLimit?.mode==='amount'?money(p.lossLimit.value,fmt):'off';
    return `maximum order ${money(p?.maxOrderKRW,fmt)}, daily turnover ${money(p?.maxDailyTurnoverKRW,fmt)}, per company ${Number.isFinite(p?.maxCompanyPct)?p.maxCompanyPct+'%':'not set'}, daily loss ${loss}.`;};
  for(const [m,e] of markets){if(m==='KR')add(()=>`Korea limits: ${limits(e,won)}`,'Korea: limits not known.');
    else add(()=>`U.S.: buys and sales are sent automatically, each counted against your won cash; limits: ${limits(e,usd)}`,'U.S.: buys and sales are sent automatically, each counted against your won cash; limits not known.');}
  add(()=>{const armed=c.conditionalOrders?a.desk.orders(a.watchScope()):[];if(!Array.isArray(armed))throw 0;return armed.length?`${plural(armed.length,'armed order becomes','armed orders become')} watched.`:'No armed orders.';},'Armed orders: not known.');
  let fingerprint=null;try{fingerprint=phoneFingerprint(a);}catch{fingerprint=null;}
  return {text:fitReply([lines[0]],lines.slice(1).map(l=>[l]),[START_CONFIRM]),token:state.token,fingerprint,state};}
// ---- P5: lost order replies. An order whose KIS reply was lost is in status Uncertain (live-engine.cjs). /orders lists
// them with what is needed to find each in KIS's own app; /link and /nottaken run the desktop's own functions on one.
// The words after "KIS never took it" and the evidence before it are src/not-taken.mjs's (the renderer's), copied here
// for the main process; tests/phone-lost-orders.test.cjs checks both copies give the same text.
const NT_STATUS={Filled:'filled','Partially filled':'partly filled',Canceled:'cancelled',Cancelled:'cancelled',Pending:'open',Open:'open',Accepted:'open',Rejected:'rejected'};
const ntTime=(t,market)=>Number.isFinite(t)?new Date(t).toLocaleTimeString('en-GB',{hour:'2-digit',minute:'2-digit',timeZone:market==='US'?'America/New_York':'Asia/Seoul'})+(market==='US'?' New York':''):null;
const ntRow=(r,market)=>{const what=[r.side,Number.isFinite(r.quantity)?r.quantity:null,r.symbol].filter(x=>x!=null&&x!=='').join(' ');
  const status=r.status!=null&&r.status!==''?(NT_STATUS[r.status]??String(r.status).toLowerCase()):null;
  return [what||(r.orderId?`order ${r.orderId}`:null),status,ntTime(r.timestamp,market)].filter(Boolean).join(', ');};
function notTakenEvidence(order,market='KR',outlook='running'){const list=order?.kisCandidates;
  const rows=Array.isArray(list)?list.filter(x=>x&&typeof x==='object'):null;const read=Array.isArray(list)&&rows.length===list.length;
  const lines=[!read?'The app has not checked KIS for this order. Look in KIS before you confirm.':rows.length?`KIS shows: ${rows.slice(0,3).map(r=>ntRow(r,market)).join('; ')}`:'KIS showed no order like it.'];
  const who=market==='US'?'U.S.':'Korean';
  if(outlook==='halted')lines.push(`${who} auto trading is stopped: a stop armed again sends nothing until you press Start.`);
  else if(outlook!=='running')lines.push(`${who} auto trading is stopped, but orders are watched while stopped: a stop armed again may be sent right away.`);
  return lines;}
function notTakenDone(data){const r=Array.isArray(data?.rearmed)?data.rearmed:[];if(!r.length)return 'Counted as not sent.';
  const what=r.map(o=>`${o.purpose==='stop_loss'?'the stop':'the order'} for ${o.symbol}`).join(', ');
  return `Counted as not sent; ${what} armed again.${data?.halted?` Nothing is sent until you press Start: ${data.market==='US'?'U.S.':'Korean'} auto trading is stopped.`:data?.watched?' It is watched while auto trading is stopped, so it may be sent before you press Start.':''}`;}
// The id typed on the phone: the app's order id (a UUID), as its first 8 characters (what /orders shows) or in full,
// matched exactly, case aside. Never a prefix of another length, never the closest one.
const SHORT=8;const shortId=id=>String(id).slice(0,SHORT).toLowerCase();
const MARKET_NAME={KR:'Korea',US:'U.S.'};
// Every order of both engines, each market apart; a market whose orders cannot be read is reported, not skipped.
function ordersByMarket(a){const out=[];for(const [m,e] of [['KR',a.live],['US',a.usLive]]){if(!e)continue;let rows=null;try{rows=e.orders();if(!Array.isArray(rows))rows=null;}catch{rows=null;}out.push({market:m,engine:e,rows});}return out;}
const orderLine=(o,m)=>{const price=Number.isFinite(o.limitPrice)?(m==='US'?`$${o.limitPrice.toFixed(2)}`:won(o.limitPrice)):'price not known';
  return `${shortId(o.id)} · ${MARKET_NAME[m]} · ${o.side} ${o.quantity} ${o.symbol}${typeof o.name==='string'&&o.name?` (${o.name})`:''} at ${price}${ntTime(o.createdAt,m)?` · sent ${ntTime(o.createdAt,m)}${m==='US'?'':' KST'}`:''}`;};
const outlookOf=e=>{try{const s=e.getState?.();return s?.enabled?'running':s?.notTakenOutlook??'unknown';}catch{return 'unknown';}};
// A reply that can grow is built to fit the worker's limit (phone-worker.cjs TEXT_MAX, 1,900 characters) and is never
// cut silently (P5 review, 2): the head and tail lines stay, then as many whole blocks as fit, then "and N more; see
// the PC." when some do not.
const REPLY_MAX=1900;
function fitReply(head,blocks,tail,more=n=>`and ${n} more; see the PC.`){const join=l=>l.join('\n');
  for(let i=blocks.length;i>=0;i--){const lines=[...head,...blocks.slice(0,i).flat(),...(i<blocks.length?[more(blocks.length-i)]:[]),...tail];const text=join(lines);if(text.length<=REPLY_MAX||i===0)return text.length<=REPLY_MAX?text:join([...head,more(blocks.length),...tail]).slice(0,REPLY_MAX);}}
// /orders: quantities and prices are shown whatever "Show amounts in snapshots" says: they are what identifies the order
// in KIS (P5 note, 1).
function lostOrdersText(a){const blocks=[];let any=false;
  for(const {market,engine,rows} of ordersByMarket(a)){if(rows===null){blocks.push([`${MARKET_NAME[market]}: orders could not be read.`]);continue;}
    const lost=rows.filter(o=>o&&o.status==='Uncertain');const dup=new Set(lost.map(o=>shortId(o.id)).filter((s,i,all)=>all.indexOf(s)!==i));
    for(const o of lost){any=true;blocks.push([orderLine(o,market)+(dup.has(shortId(o.id))?` (full id ${o.id})`:''),...notTakenEvidence(o,market,outlookOf(engine)).map(l=>'  '+l)]);}}
  if(!any&&!blocks.length)return 'No orders have a lost KIS reply.';
  if(!any)return fitReply(['No orders have a lost KIS reply in what could be read.'],blocks,[]);
  return fitReply([],blocks,['Match each in KIS by stock, side, quantity, price and time. Then /link order:<id> number:<KIS order number>, or /nottaken order:<id> if KIS has no such order.'],n=>`and ${n} more; see the PC.`);}
// What /link and /nottaken show before the button (P5 review, 1): the order's line and the renderer's evidence and
// outlook lines, as the desktop's "KIS never took it" dialog shows them. The same lines are read again at the run;
// any difference refuses.
const shownLines=(order,market,engine)=>[orderLine(order,market),...notTakenEvidence(order,market,outlookOf(engine))];
const SHOWN_CHANGED='This order changed since it was shown. Send the command again.';
const NOT_TAKEN_WARNING='Only if you checked in KIS that it has no such order. The app then counts it as not sent and may send it again.';
function lostSummary(a,act){const r=resolveLost(a,act.options?.order);if(!r.order)return {ok:false,text:r.text};const {market,engine,order}=r;const shown=shownLines(order,market,engine);
  const text=act.command==='nottaken'?fitReply(['Count this order as not sent?'],[shown],[NOT_TAKEN_WARNING,START_CONFIRM]):
    fitReply([`Link this order to KIS order ${act.options?.number}?`],[shown],[`The app reads KIS's orders of ${order.day} and links only if KIS order ${act.options?.number} has the same stock, side, quantity and price.`,START_CONFIRM]);
  return {ok:true,text,held:{orderId:order.id,market,shown:shown.join('\n')}};}
// One order from the typed id: {market, engine, order} or {text} saying why not.
function resolveLost(a,typed){const t=String(typed??'').toLowerCase();const found=[];let unreadable=false;
  for(const {market,engine,rows} of ordersByMarket(a)){if(rows===null){unreadable=true;continue;}for(const o of rows)if(o&&typeof o.id==='string'&&(o.id.toLowerCase()===t||t.length===SHORT&&shortId(o.id)===t))found.push({market,engine,order:o});}
  if(found.length>1){const lost=found.filter(f=>f.order.status==='Uncertain');return {text:`More than one order has that short id. Type the full id: ${(lost.length?lost:found).map(f=>f.order.id).join(', ')}.`};}
  if(!found.length)return {text:unreadable?'That order was not found, and the orders of one market could not be read. Try again, or check on the PC.':'No order has that id. /orders lists the orders with a lost KIS reply.'};
  if(found[0].order.status!=='Uncertain')return {text:'That order is not waiting on a lost KIS reply any more. Nothing was changed.'};
  return found[0];}
// The engines' refusal codes in plain words (the desktop's order tab shows these codes as they are).
// BROKER_ORDER_MISMATCH covers both a number KIS does not list and one whose order differs, so the sentence says both
// (P5 review, 3).
const LOST_REFUSALS={BROKER_ORDER_MISMATCH:'KIS lists no order with that number that matches this one (the stock, side, quantity or price differ, or the number is not KIS\'s). Nothing was changed.',
  UNKNOWN_ORDER:'That order is not waiting on a lost KIS reply any more. Nothing was changed.',KIS_ORDER_BUSY:'An order is being processed. Try again after it completes.',
  KIS_NOT_CONNECTED:'Connect your KIS account first.',APPROVAL_REQUIRED:'The app could not confirm this. Nothing was changed.'};
const lostRefusal=error=>{const code=typeof error?.message==='string'&&/^[A-Z_]{3,40}$/.test(error.message)?error.message:null;return LOST_REFUSALS[code]??`Not done${code?` (${code})`:''}. Check the order on the PC.`;};
// ---- Read-only views of the AI's work (the user, 2026-12-01: "A command that shows any trading agent's decision." and
// "A command that shows any scout run result."; no PIN). The texts are the AI's own stored words: they show quantities,
// prices and its reasoning whatever "Show amounts in snapshots" says (told to the user, not objected). Reviews of the
// connected account as the Journal lists them (automation.reviewHistory); scout plans of the watched scope as the Scout
// panel reads them (scoutStore). A long text is cut at whole sentences with "…continued on the PC." (fitReply).
const kstAt=t=>{if(!Number.isFinite(t))return 'time not known';const d=new Date(t);return `${d.toLocaleDateString('en-CA',{timeZone:'Asia/Seoul'}).slice(5)} ${d.toLocaleTimeString('en-GB',{timeZone:'Asia/Seoul',hour:'2-digit',minute:'2-digit',hour12:false})} KST`;};
// Control characters other than tab and newline removed (as scout.cjs cut does), then whitespace collapsed.
const CONTROL=/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const sentences=text=>String(text??'').replace(CONTROL,'').replace(/\s+/g,' ').trim().split(/(?<=[.!?])\s+(?=[A-Z0-9"'(₩$])/).filter(Boolean).map(s=>[s]);
const CONTINUED=()=>'…continued on the PC.';
// A stored field shown only when it is a string, spaces collapsed and cut to a sane length; an action only when it is one
// of the app's own (review of item 2: an object printed "[object Object]").
const str=(v,n)=>{if(typeof v!=='string')return null;const s=v.replace(CONTROL,'').replace(/\s+/g,' ').trim();return s?s.slice(0,n):null;};
const ACTIONS=new Set(['Buy','Sell','Hold']);const actionOf=d=>ACTIONS.has(d?.action)?d.action:'?';
// A text cut to about max characters at whole sentences, then "…" (a first sentence longer than max is cut inside it).
const upTo=(text,max)=>{const all=sentences(text).map(s=>s[0]);let out='';for(const s of all){const next=out?`${out} ${s}`:s;if(next.length>max)break;out=next;}
  if(!out&&all.length)return all[0].slice(0,max-1)+'…';return out.length<all.join(' ').length?`${out} …`:out;};
const pick=(list,n,max)=>{const i=n==null?1:n;if(!Number.isInteger(i)||i<1||i>max)return {text:`Choose a number from 1 to ${max}: 1 is the latest.`};const row=list[i-1];return row?{row}:{text:`There are only ${list.length} to choose from.`};};
const reviewsOf=a=>{try{const r=a.reviewHistory?.(50);return Array.isArray(r)?r.filter(x=>x&&typeof x==='object'):[];}catch{return null;}};
function decisionLine(r){const d=r.decision&&typeof r.decision==='object'?r.decision:{};const action=actionOf(d);const act=d.withheld?`${action} held back (${str(d.withheld.kind,30)??'held'})`:action;
  const what=action==='Buy'||action==='Sell'?` ${str(d.symbol,24)??''}${Number.isFinite(d.quantity)?` × ${d.quantity}`:''}`:'';const more=Array.isArray(r.orders)&&r.orders.length?` (+${r.orders.length} more)`:'';
  return `${kstAt(r.timestamp)} · ${str(r.trigger,40)??'review'} · ${act}${what}${more}`;}
function decisionsText(a){const list=reviewsOf(a);if(list===null)return 'The decisions could not be read. Check the Journal on the PC.';if(!list.length)return 'No trading decisions yet.';
  return fitReply(['The last decisions, newest first (/decision n for one in full):'],list.slice(0,10).map((r,i)=>[`${i+1}. ${decisionLine(r)}`]),[]);}
function decisionText(a,n){const list=reviewsOf(a);if(list===null)return 'The decisions could not be read. Check the Journal on the PC.';if(!list.length)return 'No trading decisions yet.';
  const p=pick(list,n,50);if(p.text)return p.text;const r=p.row,d=r.decision&&typeof r.decision==='object'?r.decision:{};const head=[decisionLine(r),`Model: ${str(r.model,60)??'not recorded'}.`];
  // The price is the order's (the decision carries none): the review's order or proposal, from the engines' records.
  const action=actionOf(d),symbol=str(d.symbol,24)??'';
  if(action==='Buy'||action==='Sell'){let ord=null;try{ord=[a.live,a.usLive].flatMap(e=>{try{return e?.orders?.()??[];}catch{return [];}}).find(o=>o&&(o.id===r.orderId||o.id===r.proposalId))??null;}catch{ord=null;}
    const at=Number.isFinite(ord?.limitPrice)?` at ${/:/.test(symbol)?'$'+ord.limitPrice:won(ord.limitPrice)}`:'';head.push(`${action} ${Number.isFinite(d.quantity)?d.quantity:'?'} ${symbol}${at}.`);}
  const status=str(r.orderOutcome?.status,40),reason=str(r.orderOutcome?.reason,200),note=str(r.executionNote,300),held=str(d.withheld?.reason,300);
  if(status)head.push(`Order: ${status.toLowerCase()}${reason?` (${reason})`:''}.`);else if(note)head.push(note);
  if(held)head.push(`Held back: ${held}`);
  return fitReply(head,sentences(typeof d.explanation==='string'?d.explanation:''),[],CONTINUED);}
const plansOf=a=>{try{const r=a.scoutStore?.recent?.(a.watchScope(),30);return Array.isArray(r)?r:[];}catch{return null;}};
const planLine=p=>`${kstAt(p.timestamp)} · ${str(p.plan?.focus,80)??'no focus'} · ${plural(Array.isArray(p.plan?.targets)?p.plan.targets.length:0,'target','targets')}`;
function scoutsText(a){const list=plansOf(a);if(list===null)return 'The scout runs could not be read. Check the Scout panel on the PC.';if(!list.length)return 'No scout runs yet.';
  return fitReply(['The last scout runs, newest first (/scout n for one in full):'],list.slice(0,5).map((p,i)=>[`${i+1}. ${planLine(p)}`]),[]);}
function scoutText(a,n,stock){const list=plansOf(a);if(list===null)return 'The scout runs could not be read. Check the Scout panel on the PC.';if(!list.length)return 'No scout runs yet.';
  const p=pick(list,n,30);if(p.text)return p.text;const plan=p.row.plan??{},targets=Array.isArray(plan.targets)?plan.targets.filter(t=>t&&typeof t==='object'):[];
  const before=list[list.indexOf(p.row)+1]?.plan?.targets;const prev=Array.isArray(before)?before:null;
  if(stock!=null){const t=targets.find(x=>typeof x.symbol==='string'&&x.symbol.toUpperCase()===String(stock).toUpperCase());if(!t)return 'That run has no target with that stock code. /scout n lists its targets.';
    // The thesis at most about 1,000 characters, so the risks keep room; the risks then fill what is left, at whole
    // sentences (review of item 2).
    const thesis=typeof t.thesis==='string'?upTo(t.thesis,1000):'';const risks=sentences(typeof t.risks==='string'?t.risks:'');if(risks.length)risks[0]=[`Risks: ${risks[0][0]}`];
    return fitReply([targetLine(t,prev)+(Number.isFinite(t.targetWeightPct)?` · weight ${t.targetWeightPct}% ${t.weightBasis==='whole'||plan.weightBasis==='whole'?'of the whole account':'of its own market'}`:''),`From the run of ${kstAt(p.row.timestamp)}.`,`Holding period: ${periodOf(t)??'not stated'}.`,...(thesis?[thesis]:[])],risks,[],CONTINUED);}
  // The summary at most about 600 characters, then every target line that fits (the targets are the point of the
  // command; review of item 2), then "and N more; see the PC." for any left.
  const summary=typeof plan.summary==='string'?upTo(plan.summary,600):'';
  const head=[planLine(p.row),...(Number.isFinite(plan.cashTargetPct)?[`Cash target: ${plan.cashTargetPct}%${plan.weightBasis==='whole'||targets.some(t=>t?.weightBasis==='whole')?' of the whole account':''}.`]:[]),...(summary?[summary]:[])];
  return fitReply(head,targets.map(t=>[targetLine(t,prev)]),['/scout n stock for one target in full.']);}
// A carried target is marked with when it was set: one of a market the run deferred ("carried"), or a held stock the run
// did not restate ("not restated, carried"; the planner's ruling, 2026-12-01).
const carriedMark=t=>{const at=Date.parse(typeof t.carriedFrom==='string'?t.carriedFrom:'');if(!Number.isFinite(at))return '';return ` (${t.notRestated===true?'not restated, carried':'carried'} from ${kstAt(at)})`;};
// Item 8 stage (a): the scout's holding period and group ("Holding period: 60 days · Core"), when stated.
const periodOf=t=>Number.isInteger(t?.horizonDays)&&t.horizonDays>0?`${t.horizonDays} days${str(t.horizonGroup,24)?' · '+str(t.horizonGroup,24):''}`:null;
// Item 8 stage (c): "(was N days)" when the run before stated another period for the same stock (prev: that run's targets).
const wasMark=(t,prev)=>{const o=(prev??[]).find(x=>x&&x.symbol===t.symbol);return o&&Number.isInteger(o.horizonDays)&&o.horizonDays>0&&o.horizonDays!==t.horizonDays?` (was ${o.horizonDays} days)`:'';};
const targetLine=(t,prev=null)=>`${str(t.role,20)??'target'} · ${str(t.symbol,24)??'?'} ${str(t.name,60)??''}`.trim()+(periodOf(t)?` · ${periodOf(t)}${wasMark(t,prev)}`:'')+carriedMark(t);
function createExecutor({automation,equity=()=>null,provisional=()=>false,launch=L}){
  const handling=new Set();// orders a /link or /nottaken is working on now: a second one waits its turn by refusing
  return {
    // The first step of a PIN command. /link and /nottaken: the order and what KIS showed, held by its id with the lines
    // shown (a mistyped id, or one not lost, is said here and asks no PIN). Start: the summary and the launch token,
    // taken now and held unchanged until the PIN (P4); already running or starting: said, and nothing held.
    async summary(act){if(act?.command==='link'||act?.command==='nottaken'){try{return lostSummary(automation,act);}catch{return {ok:false,text:'The orders could not be read. Try again, or check on the PC.'};}}
      if(act?.command!=='start')return {ok:false,text:NOT_YET};
      try{const s=startSummary(automation);if(s.state.running||s.state.starting)return {ok:false,text:'Auto trading is already running.'};return {ok:true,text:s.text,held:{token:s.token,fingerprint:s.fingerprint}};}
      catch{return {ok:false,text:'What Start would start could not be read. Try again from the PC.'};}},
    async run(act){
      if(act.command==='status')return statusText(automation,{equity,provisional});
      if(act.command==='orders'){try{return lostOrdersText(automation);}catch{return 'The orders could not be read. Try again, or check on the PC.';}}
      // Read-only: nothing changes, no alert.
      try{if(act.command==='decisions')return decisionsText(automation);if(act.command==='decision')return decisionText(automation,act.options?.n);
        if(act.command==='scouts')return scoutsText(automation);if(act.command==='scout')return scoutText(automation,act.options?.n,act.options?.stock);}
      catch{return 'That could not be read. Check on the PC.';}
      // /link and /nottaken: the desktop's handlers, line by line (main.cjs live:link and live:not-taken, and us:link and
      // us:not-taken): the engine's linkUncertain, or automation.markNotTaken, with the desktop's confirmation phrase; on
      // Korea liveAction then refreshes the watch record (the U.S. twins do not). Only an order still Uncertain (the
      // desktop's link also takes a Submitting one; the phone does not).
      // The order is the one held at the summary (its full id, its market), read again now: still Uncertain, and the
      // lines shown then are the lines it gives now, or nothing is done (P5 review, 1).
      if(act.command==='link'||act.command==='nottaken'){const h=act.held;if(!h||typeof h.orderId!=='string'||!['KR','US'].includes(h.market))return {text:SHOWN_CHANGED,changed:false};
        const engine=h.market==='US'?automation.usLive:automation.live;let order=null;try{order=engine?.orders().find(o=>o&&o.id===h.orderId)??null;}catch{order=null;}
        if(!order||order.status!=='Uncertain')return {text:LOST_REFUSALS.UNKNOWN_ORDER,changed:false};
        const market=h.market;if(shownLines(order,market,engine).join('\n')!==h.shown)return {text:SHOWN_CHANGED,changed:false};if(handling.has(order.id))return {text:'That order is being handled already. Nothing more was done.',changed:false};handling.add(order.id);
        try{if(act.command==='nottaken'){const data=automation.markNotTaken(market,order.id,'KIS NEVER TOOK IT');if(market==='KR')try{automation.refreshWatchRecord?.();}catch{}return {text:notTakenDone(data),changed:true};}
          const number=String(act.options?.number??'');
          try{await engine.linkUncertain(order.id,number,'LINK BROKER ORDER');}
          catch(error){// linkUncertain saves the link, then reconciles: a failure after the save leaves it linked.
            let now=null;try{now=engine.orders().find(o=>o.id===order.id);}catch{}
            if(now?.brokerOrderId===number&&now.status!=='Uncertain'){if(market==='KR')try{automation.refreshWatchRecord?.();}catch{}return {text:`Linked to KIS order ${number}. The app could not refresh from KIS just now; it does on its next check.`,changed:true};}
            return {text:lostRefusal(error),changed:false};}
          if(market==='KR')try{automation.refreshWatchRecord?.();}catch{}
          return {text:`Linked to KIS order ${number}. The app follows it from here.`,changed:true};}
        catch(error){return {text:lostRefusal(error),changed:false};}finally{handling.delete(order.id);}}
      // Start: auto-launch.cjs start with the token held at the summary, as runtime:start does; every refusal (a review
      // running, settings or the account changed, the loss-limit guardrail, no model, no key, no consent, the budget, no
      // funded balance, an order in process, a launch cancelled) is start()'s own sentence.
      // The phone's own fingerprint is compared just before start(), with no await between (P4 review, 2): one that could
      // not be read then or at the summary, or that differs, refuses in the desktop's sentence.
      if(act.command==='start'){const token=act.held?.token;if(typeof token!=='string'||!token)return {text:CHANGED,changed:false};
        let now=null;try{now=phoneFingerprint(automation);}catch{now=null;}if(!now||typeof act.held.fingerprint!=='string'||now!==act.held.fingerprint)return {text:CHANGED,changed:false};
        try{return {text:String(await launch.start(automation,token)),changed:true};}catch(error){return {text:String(error?.text??error?.message??'Could not start.'),changed:false};}}
      // {text, changed}: changed only when the desktop function returned, so the alert follows a real stop (P3 follow-up C).
      if(act.command==='stop'){try{return {text:String(launch.stop(automation)),changed:true};}catch(error){return {text:`Not stopped: ${error?.text??error?.message??'error'}.`,changed:false};}}
      if(act.command==='stopall'){try{return {text:String(automation.stopEverything()),changed:true};}catch(error){return {text:`Not stopped: ${error?.text??error?.message??'error'}.`,changed:false};}}
      return NOT_YET;}};}
module.exports={decisionsText,decisionText,scoutsText,scoutText,createExecutor,statusText,startSummary,phoneFingerprint,lostOrdersText,resolveLost,notTakenEvidence,notTakenDone,shortId,LOST_REFUSALS,NOT_YET,START_CONFIRM,MODEL_NAMES,CHANGED};
