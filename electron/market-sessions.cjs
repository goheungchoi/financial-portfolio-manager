// Every session of each market on a given day, for display and for the agents: what is open now, what comes next,
// and whether this app can trade it. Times are the published hours in their own time zone (the U.S. extended sessions
// as KIS offers them). The app trades regular sessions, and the extended sessions you switch on (live accounts only).
const {usSession}=require('./kis-overseas.cjs');
// One formatter per time zone (building one costs far more than using it; the same parts as before).
const FORMATS=new Map();const format=tz=>{if(!FORMATS.has(tz))FORMATS.set(tz,new Intl.DateTimeFormat('en-GB',{timeZone:tz,year:'numeric',month:'2-digit',day:'2-digit',weekday:'short',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'}));return FORMATS.get(tz);};
const parts=(t,tz)=>Object.fromEntries(format(tz).formatToParts(new Date(t)).map(r=>[r.type,r.value]));
const localDay=(t,tz)=>{const p=parts(t,tz);return `${p.year}-${p.month}-${p.day}`;};
// Epoch ms for a local wall time on a local date in a time zone (two passes settle daylight-saving offsets).
function zoned(day,hhmm,tz){const [y,m,d]=day.split('-').map(Number),[hh,mm]=hhmm.split(':').map(Number);let t=Date.UTC(y,m-1,d,hh,mm);
  for(let i=0;i<2;i++){const p=parts(t,tz);const shown=Date.UTC(Number(p.year),Number(p.month)-1,Number(p.day),Number(p.hour),Number(p.minute));t+=Date.UTC(y,m-1,d,hh,mm)-shown;}return t;}
const addDays=(day,n)=>new Date(Date.parse(day+'T00:00:00Z')+n*86400000).toISOString().slice(0,10);
const weekday=day=>new Date(day+'T00:00:00Z').getUTCDay();
// Korean trading days: weekdays not closed by the official KIS calendar (or learned closures).
const krTradingDay=(day,closedDays)=>![0,6].includes(weekday(day))&&!closedDays.has(day);
// U.S. trading days and early closes follow the NYSE rules built into usSession (checked against nyse.com for 2026–2027).
const usTradingDay=day=>usSession(new Date(zoned(day,'12:00','America/New_York'))).open;
const usEarlyClose=day=>usTradingDay(day)&&!usSession(new Date(zoned(day,'13:30','America/New_York'))).open;
// tradable: 'app' when the app places orders in it; otherwise the reason it does not.
// Each row is dated (fact check 2026-11-11, X6): it applies from `from` and until the day before `to` (null: open-ended),
// and `source` names the entry in docs/EXTERNAL-FACTS.md where its times were checked. A session that ends gets a `to`
// date and moves to ENDED_SESSIONS, instead of staying in the code unnoticed.
const active=(s,day)=>(!s.from||day>=s.from)&&(!s.to||day<s.to);
const KR_SESSIONS=[
  {id:'nxt-pre',label:'NXT pre-market',venue:'Nextrade',start:'08:00',end:'08:50',from:'2025-03-04',to:null,source:'F-NXT-HOURS'},
  {id:'krx-pre',label:'KRX pre-open (previous close)',venue:'KRX',start:'08:30',end:'08:40',from:null,to:null,source:'F-KRX-CLOSING-PRICE'},
  {id:'krx-regular',label:'KRX regular session',venue:'KRX',start:'09:00',end:'15:30',regular:true,appEnd:'15:20',from:null,to:null,source:'F-KRX-REGULAR'},
  {id:'krx-post',label:'KRX after close (closing price)',venue:'KRX',start:'15:40',end:'16:00',from:null,to:null,source:'F-KRX-CLOSING-PRICE'},
  {id:'nxt-after',label:'NXT after-market',venue:'Nextrade',start:'15:30',end:'20:00',from:'2025-03-04',to:null,source:'F-NXT-HOURS'}];
// Sessions that no longer exist: never listed, never tradable; kept so screens can say when they ended.
const ENDED_SESSIONS=[
  {id:'krx-single',label:'KRX after-hours single price',venue:'KRX',market:'KR',start:'16:00',end:'18:00',from:null,to:'2026-09-14',source:'F-KRX-SINGLE-ENDED'}];
// Whether New York keeps summer time (EDT) on a day: noon there is 16:00 UTC.
const usSummer=day=>zoned(day,'12:00','America/New_York')===Date.parse(day+'T16:00:00Z');
// KIS's U.S. hours through the Open API (KIS Developers notice of 2026-12-02, "12.07(월) 미국주식 세션 확대 관련 API 이용
// 안내", F-KIS-US-HOURS-2026-12): the daytime session 10:00–18:00 KST (20:00–04:00 New York) in U.S. standard time and
// 10:00–17:00 KST (21:00–04:00) in summer time, its orders routed by KIS's order routing to Nasdaq's overnight session
// (from 2026-12-07) or Blue Ocean; the after-market to 09:00 KST, so 19:00 New York in standard time and 20:00 in
// summer time. The daytime row that ends on 2026-12-07 keeps the earlier 20:00 start in both seasons (its source row);
// the evening a daytime session starts decides its season.
const US_SESSIONS=day=>{const early=usEarlyClose(day),before=addDays(day,-1);return [
  {id:'us-daytime',label:'KIS daytime session',venue:'KIS (Blue Ocean)',startDay:before,start:'20:00',end:'04:00',from:null,to:'2026-12-07',source:'F-KIS-US-DAYTIME'},
  {id:'us-daytime',label:'KIS daytime session',venue:'KIS daytime (Nasdaq or Blue Ocean, routed by KIS)',note:'KIS routes daytime orders to Nasdaq’s overnight session or Blue Ocean.',startDay:before,start:usSummer(before)?'21:00':'20:00',end:'04:00',from:'2026-12-07',to:null,source:'F-KIS-US-HOURS-2026-12'},
  {id:'us-pre',label:'Pre-market',venue:'U.S. exchanges',start:'04:00',end:'09:30',from:null,to:null,source:'F-US-EXTENDED'},
  {id:'us-regular',label:'Regular session',venue:'NYSE / Nasdaq',start:'09:30',end:early?'13:00':'16:00',regular:true,appEndMinutesBefore:10,early,from:null,to:null,source:'F-US-REGULAR'},
  {id:'us-after',label:'After-market',venue:'U.S. exchanges',start:early?'13:00':'16:00',end:early?'17:00':usSummer(day)?'20:00':'19:00',from:null,to:null,source:'F-KIS-US-HOURS-2026-12'}];};
// Extended sessions the app can trade when you switch them on (live accounts only), and how each order is routed.
// KRX closing-price windows (pre-open and after close) are shown but not traded. The KRX after-hours single-price
// auction ended on 2026-09-14 (ENDED_SESSIONS); a saved switch for it is ignored.
const TOGGLES={'nxt-pre':'krNxt','nxt-after':'krNxt','us-pre':'usPre','us-after':'usAfter','us-daytime':'usDaytime'};
const ROUTES={'krx-regular':{exchange:'KRX',ordDvsn:'00',quote:'J'},'nxt-pre':{exchange:'NXT',ordDvsn:'00',quote:'NX'},'nxt-after':{exchange:'NXT',ordDvsn:'00',quote:'NX'},
  'us-regular':{endpoint:'order'},'us-pre':{endpoint:'order',approval:true},'us-after':{endpoint:'order',approval:true},'us-daytime':{endpoint:'daytime'}};
function tradability(id,regular,environment,enabled){if(regular)return 'app';const toggle=TOGGLES[id];if(!toggle)return 'Not supported by the app yet';if(environment!=='live')return 'Not offered on mock accounts';return enabled?.[toggle]?'app':'Off in settings';}
function sessionsOn(market,day,{closedDays=new Set(),environment='mock',enabled={}}={}){
  const tz=market==='KR'?'Asia/Seoul':'America/New_York';
  if(market==='KR'?!krTradingDay(day,closedDays):!usTradingDay(day))return [];
  // Korean days with other hours (kr-hours.cjs): each row as that day has it; a session not held is left out.
  const rows=market==='KR'?KR_SESSIONS.map(s=>require('./kr-hours.cjs').sessionOn(day,s)).filter(Boolean):US_SESSIONS(day);
  return rows.filter(s=>active(s,day)).map(s=>{const startAt=zoned(s.startDay??day,s.start,tz),endAt=zoned(day,s.end,tz);
    const appEndAt=s.appEnd?zoned(day,s.appEnd,tz):s.appEndMinutesBefore?endAt-s.appEndMinutesBefore*60000:endAt;
    return {id:s.id,label:s.label,venue:s.venue,...(s.note?{note:s.note}:{}),day,startAt,endAt,regular:Boolean(s.regular),...(s.early?{earlyClose:true}:{}),
      tradable:tradability(s.id,s.regular,environment,enabled),...(s.regular?{appEndAt}:{})};});
}
// Status per market: the sessions of the current trading day (the first day with a session not yet over), what is open
// now, and the next session to start, looking ahead across days and holidays.
function marketStatus(market,now=Date.now(),opts={}){
  const tz=market==='KR'?'Asia/Seoul':'America/New_York';const today=localDay(now,tz);
  const all=[];for(let i=-1;i<=10;i++)all.push(...sessionsOn(market,addDays(today,i),opts));all.sort((x,y)=>x.startAt-y.startAt);
  const current=all.find(x=>x.endAt>now);const day=current?.day??today;const sessions=all.filter(x=>x.day===day);
  const open=all.filter(x=>x.startAt<=now&&now<x.endAt).map(x=>x.id);const regular=sessions.find(x=>x.regular);const next=all.find(x=>x.startAt>now)??null;const nextRegular=all.find(x=>x.regular&&x.startAt>now)??null;
  const appTrading=Boolean(regular&&regular.startAt<=now&&now<regular.appEndAt);
  return {market,timeZone:tz,day,sessions,open,appTrading,
    regular:regular?{startAt:regular.startAt,endAt:regular.endAt,appEndAt:regular.appEndAt,earlyClose:Boolean(regular.earlyClose)}:null,next:next?{id:next.id,label:next.label,at:next.startAt}:null,nextRegular:nextRegular?{at:nextRegular.startAt}:null};
}
// The session an order may use right now: the regular session (until the app's cutoff) or an extended session you
// switched on, with its route. Extended orders stop 5 minutes before their session ends. Null when nothing is tradable.
// Preference when several are open: regular, then continuous Nextrade trading, then the rest.
const rank=x=>x.regular?0:x.id.startsWith('nxt')?1:2;
function tradableNow(market,now=Date.now(),opts={}){
  const tz=market==='KR'?'Asia/Seoul':'America/New_York';const today=localDay(now,tz);const all=[];for(let i=-1;i<=1;i++)all.push(...sessionsOn(market,addDays(today,i),opts));
  return liveIn(all,now);}
// The session tradableNow answers with, from rows already read (the yesterday to tomorrow rows of sessionsOn); session-clock.cjs
// reads each market and day once and asks this at many moments.
function liveIn(all,now){
  const live=all.filter(x=>x.tradable==='app'&&x.startAt<=now&&now<(x.regular?x.appEndAt:x.endAt-5*60000)).sort((a,b)=>rank(a)-rank(b));
  // appEndAt (the regular session only): when the app stops tracking and revising orders today (15:20 in Korea, 10 minutes
  // before the U.S. close), the value the order tracker uses.
  const s=live[0];return s?{id:s.id,label:s.label,regular:s.regular,startAt:s.startAt,endAt:s.endAt,...(s.regular?{appEndAt:s.appEndAt}:{}),route:ROUTES[s.id],approval:Boolean(ROUTES[s.id]?.approval)}:null;
}
// The KIS daytime session a moment falls in (or, between sessions, the next one to start within a day), as
// {day, startAt, endAt}: day is the U.S. trading day it belongs to (the evening before that day to its 04:00). KIS cancels
// a daytime order not filled by the session's end, before pre-market starts (F-KIS-US-HOURS-2026-12), so an order sent
// in it can fill until endAt and no later. Null when no daytime session is near.
function usDaytimeSession(t){const today=localDay(t,'America/New_York');const rows=[];for(let i=-1;i<=2;i++)rows.push(...sessionsOn('US',addDays(today,i)).filter(x=>x.id==='us-daytime'));
  const s=rows.sort((a,b)=>a.startAt-b.startAt).find(x=>t<x.endAt&&x.startAt-86400000<=t);return s?{day:s.day,startAt:s.startAt,endAt:s.endAt}:null;}
// How long after a daytime session's end its orders are still treated as open: KIS's history may show a fill made just
// before the end a little later, and a PC clock may run a little fast (planner review M2).
const DAYTIME_GRACE_MS=10*60000;
// The dated session table, for the facts list and the settings screen.
const sessionTable=()=>({KR:KR_SESSIONS.map(({regular,appEnd,...s})=>s),US:US_SESSIONS('2026-01-05').map(({regular,appEndMinutesBefore,early,startDay,...s})=>s),ended:ENDED_SESSIONS});
module.exports={tradableNow,liveIn,addDays,TOGGLES,ROUTES,ENDED_SESSIONS,sessionTable,marketStatus,sessionsOn,zoned,localDay,krTradingDay,usTradingDay,usEarlyClose,usSummer,usDaytimeSession,DAYTIME_GRACE_MS};
