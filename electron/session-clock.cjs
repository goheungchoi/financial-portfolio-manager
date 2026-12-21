// The market clock for one calculation of Home's next review (automation.nextReviewAt, review interval Part B): the same
// answers as automation.marketHours and sessionKey, read from each market's session rows once (sessionsOn per market and local
// day), so the time a review will start can be found by asking only at session boundaries. automation.marketHours costs
// several milliseconds a call (about 70 with every extended session on) and runs in the process that watches the stops.
// Checked against marketHours and sessionKey at random moments and at every boundary (tests/session-clock.test.cjs).
const mh=require('./market-hours.cjs'),ms=require('./market-sessions.cjs');
const tzOf=m=>m==='KR'?'Asia/Seoul':'America/New_York';
const hhmm=minutes=>`${String(Math.floor(minutes/60)).padStart(2,'0')}:${String(minutes%60).padStart(2,'0')}`;
const WEEK=7*86400000;
// A day's rows depend only on the market, the day, the environment, the session options and the closed days: kept across
// calculations (the most recent 96), so a calculation reads a day once at most and usually not at all.
const SHARED=new Map();const shared=(k,make)=>{if(SHARED.has(k)){const v=SHARED.get(k);SHARED.delete(k);SHARED.set(k,v);return v;}const v=make();SHARED.set(k,v);if(SHARED.size>96)SHARED.delete(SHARED.keys().next().value);return v;};

function sessionClock({scope,closedDays=new Set(),enabled={},environment='mock'}){
  const markets=mh.marketsFor(scope),anyEnabled=Object.values(enabled).some(Boolean);
  const opts=m=>({environment,enabled,...(m==='KR'?{closedDays}:{})});
  const rows=new Map(),days=new Map(),edges=new Map();
  const dayOf=(m,t)=>{const k=m+Math.floor(t/60000);if(!days.has(k))days.set(k,ms.localDay(t,tzOf(m)));return days.get(k);};
  const settings=JSON.stringify([environment,enabled,[...closedDays].sort()]);
  const rowsOn=(m,day)=>{const k=m+day;if(!rows.has(k))rows.set(k,shared(m+day+settings,()=>{fresh++;return ms.sessionsOn(m,day,opts(m));}));return rows.get(k);};let fresh=0;
  // Every moment a market's state can change on a local day: each row's start, end, app end and end less five minutes (the
  // extended sessions' last order), and Korea's order window from kr-hours (krOpen's own rule).
  const edgesOn=(m,day)=>{const k=m+day;if(edges.has(k))return edges.get(k);const out=shared('e'+m+day+settings,()=>{const out=[];
    for(const x of rowsOn(m,day))out.push(x.startAt,x.endAt,x.endAt-5*60000,...(x.appEndAt?[x.appEndAt]:[]));
    if(m==='KR'){const w=require('./kr-hours.cjs').krWindow(day);out.push(ms.zoned(day,hhmm(w.open),'Asia/Seoul'),ms.zoned(day,hhmm(w.appEnd),'Asia/Seoul'));}
    return out;});edges.set(k,out);return out;};
  const regularOpen=(m,t)=>mh.regularOpen(m,t,closedDays);
  // The boundaries in (from, to], in order, a day at a time (each day's rows read once, only as far as asked).
  function* boundaries(from,to,only=markets){for(let w=from;w<to;w+=86400000){const end=Math.min(to,w+86400000),set=new Set();
      for(const m of only)for(let d=ms.addDays(dayOf(m,w),-1),last=ms.addDays(dayOf(m,end),1),i=0;i<5;d=ms.addDays(d,1),i++){for(const e of edgesOn(m,d))if(e>w&&e<=end)set.add(e);if(d===last)break;}
      yield* [...set].sort((a,b)=>a-b);}}
  // market-hours nextOpen: the first open minute from the next whole minute, within a week.
  function nextOpen(m,now){const t=Math.ceil(now/60000)*60000;if(regularOpen(m,t))return t;
    for(const b of boundaries(t,t+WEEK,[m]))if(b%60000===0&&regularOpen(m,b))return b;return null;}
  // tradableNow from the rows already read.
  const tradable=(m,t)=>{const d=dayOf(m,t);return ms.liveIn([-1,0,1].flatMap(i=>rowsOn(m,ms.addDays(d,i))),t);};
  // automation.marketHours(t).
  function hours(t){
    const list=markets.map(market=>{const open=regularOpen(market,t);return {market,open,nextOpen:open?null:nextOpen(market,t)};});
    const first=list.filter(x=>x.nextOpen).sort((a,b)=>a.nextOpen-b.nextOpen)[0]??null;
    const preOf=next=>next&&next.at-t<=mh.PRE_OPEN_MS?{market:next.market,at:next.at-mh.PRE_OPEN_MS,key:`${next.market}:${next.at}`}:null;
    const base={open:!markets.length||list.some(x=>x.open),markets:list,preOpen:preOf(first?{market:first.market,at:first.nextOpen}:null),next:first?{market:first.market,at:first.nextOpen}:null};
    if(!anyEnabled)return base;
    if(markets.some(m=>{const s=tradable(m,t);return s&&!s.regular;}))return {...base,open:true,preOpen:null};
    let next=base.next;for(const m of markets){
      // marketStatus(m,t).sessions: the rows of the first local day (from yesterday, ten days on) with a row not yet over.
      // Days are read up to the first one with such a row and one more (a row may start the evening before its day).
      const today=dayOf(m,t);let day=today;for(let i=-1;i<=10;i++){if(rowsOn(m,ms.addDays(today,i)).some(x=>x.endAt>t)){const all=[];for(let j=-1;j<=Math.min(10,i+1);j++)all.push(...rowsOn(m,ms.addDays(today,j)));all.sort((a,b)=>a.startAt-b.startAt);day=all.find(x=>x.endAt>t)?.day??today;break;}}
      const start=[...rowsOn(m,day),...rowsOn(m,dayOf(m,t+86400000))].filter(x=>x.tradable==='app'&&x.startAt>t).sort((a,b)=>a.startAt-b.startAt)[0];
      if(start&&(!next||start.startAt<next.at))next={market:m,at:start.startAt};}
    return {...base,next,preOpen:preOf(next)};}
  // hours(t).open alone, without the next open (cheap: asked at many boundaries).
  const open=t=>!markets.length||markets.some(m=>regularOpen(m,t))||anyEnabled&&markets.some(m=>{const s=tradable(m,t);return s&&!s.regular;});
  // automation.sessionKey(t).
  const sessionKey=t=>markets.map(m=>`${m}:${regularOpen(m,t)?'open':'closed'}`).join(',');
  // The first boundary in (from, to] where pred holds; null when none.
  const first=(from,to,pred)=>{for(const b of boundaries(from,to))if(pred(b))return b;return null;};
  // The session of a market the order path would use at t (market-sessions tradableNow), or null.
  const session=(m,t)=>tradable(m,t);
  return {hours,open,session,sessionKey,boundaries,first,reads:()=>rows.size,fresh:()=>fresh};}
module.exports={sessionClock};
