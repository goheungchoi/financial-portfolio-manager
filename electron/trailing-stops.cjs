// Trailing stops, step T1: the recorder (artifacts/reviews/2026-11-15-trailing-stops: design.md, t0/note.md, review.md).
// A trailing stop is an armed cash Sell (stop_loss or take_profit) with one condition price("SYM") <= value and a `trail`
// object. Its level follows the price up and never comes down:
//   level = max(floor, previous level, high-based level), the high-based level being high × (1 − pct/100) or
//   high − distance (an ATR multiple fixed in price at arming), rounded down to the tick.
// The level is written into conditions[0].value, so the 5 s check, the re-check in fireConditional and every reader of
// the conditions see the current level; trail.floor keeps the value the AI gave.
// The high moves only on regular-session quotes, and only after two consecutive distinct quotes (by timestamp) are at or
// above it: the candidate is the lower of the two, so a single bad tick never raises the level for good.
// The row is written only when the level or the high-based level moves by a tick, when the trail activates, when the
// exchange day changes, or at most every 5 minutes for watchedAt; never on every 5 s check.
const {krTick}=require('./agent-desk.cjs');
const WATCHED_EVERY_MS=300000;
const MAX_AGE_MS={KR:60000,US:90000};// U.S. quotes are refreshed about once a minute (main.cjs).
const marketOf=symbol=>/:/.test(String(symbol??''))?'US':'KR';
const ZONE={KR:'Asia/Seoul',US:'America/New_York'};
// The exchange's own calendar day, YYYY-MM-DD.
const dayOf=(t,market)=>new Intl.DateTimeFormat('en-CA',{timeZone:ZONE[market],year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(t));
const tickOf=(price,market)=>market==='US'?0.01:krTick(price);
// Rounded down to the tick: a sell stop's level is never above its trailing level. etp (R5, 2026-12-16): a Korean ETF, which
// trades in 1-won steps below 2,000 won and 5-won steps above (an ETN too, but the master holds none, so it is unknown); else the stock steps (krTick). The level is the
// app's own trigger, never an order price. The caller says which (security master); unknown: the stock steps.
const etpTick=v=>v<2000?1:5;
function roundDown(v,market,etp=false){if(!Number.isFinite(v)||v<=0)return null;if(market==='US')return Math.floor(v*100+1e-7)/100;const t=etp?etpTick(v):krTick(v);return Math.floor(v/t+1e-9)*t;}
// The high-based level before the floor, or null while the trail is not active.
function rawLevel(trail,high,market,etp=false){if(!trail?.active||!(high>0))return null;return roundDown(trail.kind==='atr'?high-trail.distance:high*(1-trail.pct/100),market,etp);}
const stamp=q=>{const t=q?.timestamp??q?.retrievedAt;return typeof t==='number'?t:Date.parse(t??'');};
// A quote that may move the high: positive, fresh, inside the regular session (regular(t) for the quote's time and for
// now), and for the U.S. from the regular venue and not marked stale.
function usable(quote,{market,now,regular}){if(!(quote?.price>0))return false;const ts=stamp(quote);if(!Number.isFinite(ts)||now-ts>MAX_AGE_MS[market]||ts>now+5000)return false;
  if(market==='US'&&((quote.venue??'regular')!=='regular'||quote.stale===true))return false;return Boolean(regular(now)&&regular(ts));}
// A new trail for an order being armed. spec: {pct|null, atrMultiple|null, activateAt|null}; floor: the condition's
// value; price: the current price; atr: ATR(14) in price units when atrMultiple is given; startHigh: where the high
// starts (the fill price for a plan stop; T3), else the price. Validation is the caller's (T2).
// awaitingFill (T3): a plan stop armed with its purchase does not trail until the purchase fills; its high then starts
// at the fill price (startFromFill). catchUpFrom: the first daily bar a catch-up may use: never the arming (or fill)
// day's bar, which holds prices from before the stop existed (review C1).
const nextDay=day=>new Date(Date.parse(day+'T00:00:00Z')+86400000).toISOString().slice(0,10);
// priceOk (R6, 2026-12-16): false when the price is not a regular-session one (a U.S. quote from another venue or outside
// the session): the high then starts at the first accepted quote (startOnQuote), the level is the floor until then.
function create(spec,{floor,price,atr=null,atrDate=null,now,market,startHigh=null,awaitingFill=false,etp=false,priceOk=true}){
  const later=!awaitingFill&&spec.activateAt==null&&startHigh==null&&!priceOk;
  const kind=spec.atrMultiple!=null?'atr':'pct',active=!awaitingFill&&spec.activateAt==null&&!later,high=active?(startHigh??price):null;
  const distance=kind==='atr'?Math.round(spec.atrMultiple*atr*10000)/10000:null;
  const t={kind,pct:kind==='pct'?spec.pct:null,atrMultiple:kind==='atr'?spec.atrMultiple:null,atr:kind==='atr'?atr:null,atrDate:kind==='atr'?atrDate:null,distance,floor,activateAt:spec.activateAt??null,active,high:active?high:null,highAt:active?now:null,level:floor,watchedDay:dayOf(now,market),watchedAt:now,catchUpFrom:nextDay(dayOf(now,market)),untracked:[],catchUp:null,startedFrom:awaitingFill?'fill':startHigh!=null?'fill':later?'quote':'price',...(awaitingFill?{awaitingFill:true}:{}),...(later?{startOnQuote:true}:{})};
  t.level=Math.max(floor,rawLevel(t,t.high,market,etp)??-Infinity);return t;}
// The linked purchase filled (T3, ruling 4): the trail starts at the fill price, or at the first accepted quote when the
// record has none (high null until then); the fill day's bar never counts in a catch-up.
function startFromFill(order,{fillPrice,now,etp=false}){const t=order.trail,market=marketOf(order.symbol);const high=fillPrice>0?fillPrice:null;
  const next={...t,awaitingFill:false,active:t.activateAt==null&&high!=null,high:t.activateAt==null?high:null,highAt:t.activateAt==null&&high!=null?now:null,watchedDay:dayOf(now,market),watchedAt:now,catchUpFrom:nextDay(dayOf(now,market)),...(high==null&&t.activateAt==null?{startOnQuote:true}:{})};
  next.level=Math.max(t.level,t.floor,rawLevel(next,next.high,market,etp)??-Infinity);const [c0,...rest]=order.conditions;return {trail:next,conditions:[{...c0,value:next.level},...rest]};}
const fmt=(v,market)=>market==='US'?Number(v).toFixed(2):Math.round(v).toLocaleString('en-US');
// R5 review: a level that rose with the high and the activation unchanged was rounded to a new price step (an ETF armed
// before R5); one Journal line, once: the level then equals its rounding, so later checks do not rise again.
const corrected=(order,t,next,market,etp)=>next.level>t.level&&next.high===t.high&&next.active===t.active?[{title:`Trailing stop level corrected · ${order.symbol}`,body:`Stop now ${fmt(next.level,market)}, was ${fmt(t.level,market)}: ${etp?'the ETF price step':'the price step'}; the high ${fmt(next.high,market)} is unchanged.`}]:[];
const distanceText=(t,market)=>t.kind==='pct'?`${t.pct}%`:`${fmt(t.distance,market)} (${t.atrMultiple} × ATR ${fmt(t.atr,market)})`;
// R6: whether a U.S. quote is a regular-session price of the regular venue, by its own time (a review's quote is minutes
// old at arming): regular(t) is the app's session test, which ends 10 minutes before the close, so a quote of those last
// 10 minutes counts too.
function regularPrice(quote,regular,now){if(!(quote?.price>0)||(quote.venue??'regular')!=='regular'||quote.stale===true)return false;const ts=stamp(quote);
  return Number.isFinite(ts)&&ts<=now+5000&&Boolean(regular(ts)||regular(ts-600000));}
// One tracking step for an armed order with a trail. memory: a Map kept by the caller for this run (order id -> the last
// accepted quote). Returns null (nothing to write) or {patch, events}; events are Journal lines {title, body}.
function step(order,quote,{now,regular,memory,etp=false}){
  const t=order?.trail;if(!t||t.awaitingFill)return null;const market=marketOf(order.symbol);
  if(!usable(quote,{market,now,regular}))return null;
  // A plan stop whose fill record had no price: the first accepted quote after the fill starts the high (T3).
  if(t.startOnQuote){const {startOnQuote,...rest}=t;const next={...rest,active:true,high:quote.price,highAt:now,highDay:null,watchedAt:now};next.level=Math.max(t.level,t.floor,rawLevel(next,next.high,market,etp)??-Infinity);
    memory.set(order.id,{price:quote.price,at:stamp(quote),best:next.high,bestAt:now});const [c0,...more]=order.conditions;return {patch:{trail:next,conditions:[{...c0,value:next.level},...more]},events:[]};}
  // memory also keeps the run's highest confirmed high (review F1): a high that moves the level by less than a tick is
  // not written at once, but it is written with the next row write, so the stored high is never below a confirmed one.
  const ts=stamp(quote),prev=memory.get(order.id),kept=prev?.best>(t.high??-Infinity)?{high:prev.best,highAt:prev.bestAt}:{high:t.high,highAt:t.highAt};
  memory.set(order.id,{price:quote.price,at:ts,best:kept.high,bestAt:kept.highAt});
  if(!prev||prev.at===ts)return null;// one quote only seeds the memory; the same quote twice is not two checks
  const candidate=Math.min(prev.price,quote.price);const events=[];
  let active=t.active,high=t.active?kept.high:t.high,highAt=t.active?kept.highAt:t.highAt;
  if(!active){if(t.activateAt!=null&&candidate>=t.activateAt){active=true;high=candidate;highAt=now;}}
  else if(!(high>=candidate)){high=candidate;highAt=now;}
  const next={...t,active,high,highAt,...(high!==t.high?{highDay:null}:{})};const raw=rawLevel(next,high,market,etp),before=rawLevel(t,t.high,market,etp);
  const level=Math.max(t.level,t.floor,raw??-Infinity);next.level=level;
  events.push(...corrected(order,t,next,market,etp));
  if(active&&!t.active)events.push({title:`Trailing stop active · ${order.symbol}`,body:`${fmt(candidate,market)} reached activateAt ${fmt(t.activateAt,market)}; stop now ${fmt(level,market)}.`});
  const day=dayOf(now,market);if(active)memory.set(order.id,{price:quote.price,at:ts,best:high,bestAt:highAt});
  const moved=level!==t.level||active!==t.active||raw!=null&&raw!==before;
  if(!moved&&day===t.watchedDay&&now-(t.watchedAt??0)<WATCHED_EVERY_MS)return null;
  next.watchedDay=day;next.watchedAt=now;
  const [c0,...rest]=order.conditions;return {patch:{trail:next,conditions:[{...c0,value:level},...rest]},events};}
// The text added to a fired trailing stop's Journal outcome.
function firedText(order){const t=order?.trail;if(!t)return '';const market=marketOf(order.symbol);
  if(t.startOnQuote)return ` Trailing: not started (no regular-session price yet); stop ${fmt(t.level,market)}, the floor.`;
  if(!t.active)return ` Trailing: not yet active (activateAt ${fmt(t.activateAt,market)}); stop ${fmt(t.level,market)}, the floor.`;
  return ` Trailing: high ${fmt(t.high,market)} on ${(t.highDay??dayOf(t.highAt,market)).slice(5)}${t.highDay?' (daily high)':''}, trail ${distanceText(t,market)}, stop ${fmt(t.level,market)}.`;}
const ZONE_LABEL={KR:'KST',US:'New York'};
const clock=(t,market)=>`${dayOf(t,market).slice(5)} ${new Intl.DateTimeFormat('en-GB',{timeZone:ZONE[market],hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date(t))}`;
const span=(from,to,market)=>`${clock(from,market)} to ${clock(to,market)} ${ZONE_LABEL[market]}`;
// The Journal line when a trailing stop is armed (T3; review T2 note 2).
function armedText(order){const t=order.trail,market=marketOf(order.symbol),d=distanceText(t,market),f=fmt(t.floor,market),head=`${order.side} ${order.quantity} (${order.purpose}): `;
  if(t.awaitingFill)return `${head}trails ${d} below the high from the fill of its purchase; floor ${f}; stop ${f} until then.`;
  if(t.startOnQuote)return `${head}trails ${d} below the high from the first regular-session price; floor ${f}; stop ${f} until then.`;
  if(!t.active)return `${head}trails ${d} below the high once ${fmt(t.activateAt,market)} is reached; floor ${f}; stop ${f} until then.`;
  return `${head}trails ${d} below the high from ${fmt(t.high,market)}; floor ${f}; stop now ${fmt(t.level,market)}.`;}
// The catch-up after a gap in tracking (decision 3 A; review C1, D). from: when tracking stopped. bars: the symbol's
// daily bars read fresh for the catch-up ({date, high}), or null when they could not be read. blocked: the reason not to
// catch up (a known split, rights issue or other capital change in the gap), or null. price: the current price, for the
// line. Counted: bars dated on or after watchedDay and on or after catchUpFrom (never the arming or fill day), through
// today. Unreadable bars: no catch-up, nothing guessed, watchedDay kept so a retry in 5 minutes covers the same days.
// Returns {patch, events}.
const RETRY_MS=300000,GAP_MS=120000;
// The first day a catch-up counts. While an earlier catch-up is owed (its bars could not be read), its days stay owed
// from catchUp.from, whatever watchedDay has become since through live tracking or a restart (review T3 F1).
// A U.S. day still due (R6) starts it too, never before catchUpFrom unless it was carried from the stop this one replaced
// (that stop was armed on it; review R6 C).
function catchUpStart(t){const own=[t.watchedDay,t.catchUpFrom].filter(Boolean).sort().at(-1)??t.watchedDay;
  let start=t.catchUp?.status==='unavailable'&&typeof t.catchUp.from==='string'?[t.catchUp.from,own].sort()[0]:own;
  const due=t.catchUpDue?.day;if(typeof due==='string'&&due<start)start=t.catchUpDue.carried?due:[due,t.catchUpFrom].filter(Boolean).sort().at(-1);return start;}
// R6: a U.S. daily bar is used only once its day is over (KIS's bar of the current day holds pre-market and after-hours
// prices). The days of gap catch-ups are due, {day: the earliest, last: the latest}: applied at the first check on a later
// day (due), retried every RETRY_MS while the earliest day's bar is missing, that day dropped after DUE_DAYS calendar days.
// A day before catchUpFrom is due only when carried (review R6 E). exchangeDay(day): whether the U.S. market trades that day.
// closeDue {days, cap, retryAt} (review R6 round 2, point 2): a trail armed outside the session from a close, or with no
// start, on U.S. trading days its close did not cover: once such a day is complete, min(cap, that day's CLOSE) may raise
// the high (or start the trail), never that day's high (it was before the arming); each day dropped after DUE_DAYS.
const DUE_DAYS=5,addDays=(day,n)=>new Date(Date.parse(day+'T00:00:00Z')+n*86400000).toISOString().slice(0,10);
const usTradingDay=day=>{try{return Boolean(require('./kis-overseas.cjs').usSession(new Date(Date.parse(day+'T16:00:00Z'))).open);}catch{return true;}};
function due(t,market,now){if(market!=='US')return false;const today=dayOf(now,market),d=t?.catchUpDue,c=t?.closeDue;
  return typeof d?.day==='string'&&today>d.day&&now>=(d.retryAt??0)&&(d.carried===true||!t.catchUpFrom||d.day>=t.catchUpFrom)||Array.isArray(c?.days)&&c.days.some(x=>x<today)&&now>=(c.retryAt??0);}
function catchUp(order,bars,{now,from,price=null,blocked=null,etp=false,exchangeDay=()=>true}){const t=order.trail,market=marketOf(order.symbol),today=dayOf(now,market);
  const untracked=Number.isFinite(from)&&now-from>GAP_MS?[...(t.untracked??[]),{from,to:now}].slice(-3):(t.untracked??[]);
  const start=catchUpStart(t);const level0=fmt(t.level,market),events=[];
  const patch=next=>{const [c0,...rest]=order.conditions;return {patch:{trail:next,conditions:[{...c0,value:next.level},...rest]},events};};
  if(blocked){events.push({title:`Trailing stop not caught up · ${order.symbol}`,body:`${blocked} Daily highs are not applied for this gap; the stop stays at ${level0}.`});
    return patch({...t,untracked,watchedDay:today,watchedAt:now,...(t.catchUpDue?{catchUpDue:null}:{}),catchUp:{status:'skipped',reason:blocked,at:now}});}
  const us=market==='US',gapRun=Number.isFinite(from)||t.catchUp?.status==='unavailable';
  // The day of a gap (or of a retried gap) joins the due range on an exchange day, also when its read fails (point 4).
  const withGap=d=>us&&gapRun&&exchangeDay(today)&&(today>=(t.catchUpFrom??today)||t.catchUpDue?.carried)?(d?{...d,last:today}:{day:today,retryAt:null}):d;
  if(!Array.isArray(bars)){const d=t.catchUpDue?{...t.catchUpDue,retryAt:now+RETRY_MS}:null,g=withGap(d);
    return patch({...t,untracked,...(g?{catchUpDue:g}:{}),...(t.closeDue?{closeDue:{...t.closeDue,retryAt:now+RETRY_MS}}:{}),catchUp:{status:'unavailable',at:now,retryAt:now+RETRY_MS,from:start}});}
  // Days a closeDue covers count by their close only (point 2b).
  const cd=us&&Array.isArray(t.closeDue?.days)&&t.closeDue.days.length?t.closeDue:null,byClose=new Set(cd?.days??[]);let closeDue=cd,fromClose=null;
  if(cd){const left=[];for(const d of cd.days){const b=bars.find(x=>x?.date===d&&x.close>0);if(b&&d<today){const c=Math.min(cd.cap,b.close);if(!fromClose||c>fromClose.value)fromClose={value:c,day:d};}else if(d>=today||today<=addDays(d,DUE_DAYS))left.push(d);}
    closeDue=left.length?{...cd,days:left,retryAt:left.some(d=>d<today)?now+RETRY_MS:null}:null;}
  const use=bars.filter(b=>b&&typeof b.date==='string'&&b.date>=start&&(us?b.date<today:b.date<=today)&&b.high>0&&!byClose.has(b.date));
  // The days still due: with the earliest day's bar here, the days through yesterday are covered and only today stays due;
  // without it, kept and retried, the earliest day dropped after DUE_DAYS (a later day of the range then leads). The day of
  // a gap (or of a retried gap) joins the range on an exchange day; a due run alone does not make its own day due, except
  // the retry of one whose read failed. A later day of the range whose bar is still missing stays due (point 5).
  const old=typeof t.catchUpDue?.day==='string'?t.catchUpDue:null,last=old?(old.last??old.day):null,keepCarried=old?.carried?{carried:true}:{};let catchUpDue=null;
  const has=d=>bars.some(b=>b?.date===d);
  if(old){if(has(old.day)){let miss=null;for(let d=addDays(old.day,1);d<=last&&d<today;d=addDays(d,1))if(exchangeDay(d)&&!has(d)){miss=d;break;}
      if(miss)catchUpDue={day:miss,last,retryAt:now+RETRY_MS,...keepCarried};else if(last>=today)catchUpDue={day:today,retryAt:null,...keepCarried};}
    else if(today===old.day)catchUpDue={...old,retryAt:null};
    else if(today<=addDays(old.day,DUE_DAYS))catchUpDue={...old,retryAt:now+RETRY_MS};
    else if(last>old.day)catchUpDue={day:last,retryAt:last<today?now+RETRY_MS:null,...keepCarried};}
  catchUpDue=withGap(catchUpDue);
  const dueField={...(us||t.catchUpDue?{catchUpDue}:{}),...(t.closeDue?{closeDue}:{})};
  const top=use.reduce((m,b)=>!m||b.high>m.high?b:m,null);let {active,high,highAt,highDay}=t;
  // A trail still waiting for its first regular-session price (startOnQuote) starts from a completed day's high (review R6 B).
  if(top){if(!active&&t.startOnQuote&&t.activateAt==null){active=true;high=top.high;highAt=now;highDay=top.date;}
    else if(!active){if(t.activateAt!=null&&top.high>=t.activateAt){active=true;high=top.high;highAt=now;highDay=top.date;}}else if(!(high>=top.high)){high=top.high;highAt=now;highDay=top.date;}}
  let by=top?'high':null;if(fromClose&&t.activateAt==null&&(active?!(high>=fromClose.value):t.startOnQuote)){active=true;high=fromClose.value;highAt=now;highDay=fromClose.day;by='close';}
  const {startOnQuote:_waiting,...started}=t;const next={...(active&&t.startOnQuote?started:t),active,high,highAt,highDay:highDay??null,untracked,watchedDay:today,watchedAt:now,...dueField,catchUp:{status:'done',from:start,to:today,high:top?.high??null,day:top?.date??null,at:now}};
  next.level=Math.max(t.level,t.floor,rawLevel(next,high,market,etp)??-Infinity);events.push(...corrected(order,t,next,market,etp));
  if(high!==t.high||active!==t.active){const fires=price>0&&price<=next.level,what=by==='close'?`Close ${fmt(high,market)} on ${highDay.slice(5)} (the stop was armed that day outside the session)`:`Daily high ${fmt(high,market)} on ${top.date.slice(5)}`;
    events.push({title:`Trailing stop caught up · ${order.symbol}`,body:`${what} while the app was not tracking${Number.isFinite(from)?` (${span(from,now,market)})`:''}; stop now ${fmt(next.level,market)}${fires?`, at or above the price ${fmt(price,market)}, so it fires at this check`:''}.`});}
  return patch(next);}
// The daily bars of a research 'daily' answer for a catch-up, or null: not ok, or stale (R6 review D).
const freshBars=r=>r?.status==='ok'&&!r.stale&&Array.isArray(r.data?.closes)?r.data.closes:null;
module.exports={addDays,usTradingDay,freshBars,regularPrice,due,DUE_DAYS,stamp,catchUpStart,create,step,usable,rawLevel,roundDown,tickOf,dayOf,nextDay,marketOf,firedText,distanceText,armedText,catchUp,startFromFill,span,WATCHED_EVERY_MS,MAX_AGE_MS,RETRY_MS,GAP_MS};
