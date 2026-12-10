import {BuybackSection} from './BuybackBlocks';
import {useDraftState} from './useDraftState';
import {useEffect,useRef,useState} from 'react';
import {executionSummary,seoulDate,sideLabel,sideKind} from './activity.mjs';
import {subscribeRuntime} from './runtimeFeed';
import {Pager,usePage} from './Pager';
import {sideOf,unreadText,combinedReason,reportMeta,usRows,realizedDays,bestWorst} from './realized-report.mjs';
import {RealizedChart,shortDay} from './PerfCharts';
export type OrderRecord={id:string;orderId:string;originalOrderId:string|null;symbol:string;name:string;timestamp:number;side:string;quantity:number;filled:number;remaining:number;rejected:number;executionAmount:number;averagePrice:number;orderPrice:number;status:string;market?:'KR'|'US';currency?:'KRW'|'USD';channel?:string|null;chainOverfill?:boolean;chainId?:string;origin?:string;originDetail?:string;notSent?:boolean;reason?:string};
export type ProfitRecord={timestamp:number;symbol:string;name:string;realized:number;fee:number|null;tax:number|null};
export type UsProfitRecord={tradeDate:string;symbol:string|null;name:string;realized:number;sellCost:number|null;rate:number|null;realizedKRW:number|null};
// The U.S. realized report (item 1): dollars, each row's won figure at KIS's first posted rate of its U.S. trade day.
export type UsProfit={startDate:string;endDate:string;retrievedAt:string;environment?:string;records:UsProfitRecord[];unreadable:number;summary:{realized:number;sellCost:number|null;returnPct:number|null;realizedKRW:number|null;wonReason?:string}};
type Stale<T>={data:T;savedAt:number};
export type ReportData={source:string;environment:string;startDate:string;endDate:string;retrievedAt:string;usError?:string;orders?:OrderRecord[];records?:ProfitRecord[];summary?:{realized:number;fee:number|null;tax:number|null;returnPct:number|null};
  krError?:string;krStale?:Stale<ReportData>;us?:UsProfit;usStale?:Stale<UsProfit>;usBrokerMessage?:string;combined?:{realizedKRW:number|null;reason:string|null;basis?:string}};
export type ActivityReply={ok:boolean;error?:string;data?:ReportData};
const money=(value:number|null|undefined,currency='KRW')=>value==null?'Unavailable':new Intl.NumberFormat(currency==='USD'?'en-US':'ko-KR',{style:'currency',currency,maximumFractionDigits:currency==='USD'?2:0}).format(value);
// Totals stay in each currency: KRW and USD are never added together.
const both=(krw:number|null,usd:number|null,hasUS:boolean)=>hasUS?`${money(krw)} · ${money(usd,'USD')}`:money(krw);
// A period total per currency (activity.mjs executionSummary): a side with an amount KIS did not report says so.
type Totals=ReturnType<typeof executionSummary>;
const missingOf=(s:Totals,key:'buy'|'sell'|'grossFlow')=>key==='grossFlow'?s.missing.buy+s.missing.sell:s.missing[key];
const total=(s:Totals,key:'buy'|'sell'|'grossFlow',currency:string)=>s[key]==null?`Not reported for ${missingOf(s,key)} ${missingOf(s,key)===1?'order':'orders'}`:money(s[key],currency);
const pair=(kr:Totals,us:Totals,key:'buy'|'sell'|'grossFlow',hasUS:boolean)=>hasUS?`${total(kr,key,'KRW')} · ${total(us,key,'USD')}`:total(kr,key,'KRW');
const plural=(n:number,one:string)=>`${n} ${one}${n===1?'':'s'}`;
const time=(value:number|string)=>new Date(value).toLocaleString('en-GB',{timeZone:'Asia/Seoul'});
const errors:Record<string,string>={NOT_CONNECTED:'Connect your KIS account first.',BUSY:'An account request is running. Try again shortly.',INVALID_DATE_RANGE:'Choose valid dates within the last 60 days, ending today or earlier.',FEATURE_UNAVAILABLE:'This version supports realized-P&L reports for live accounts only.',INCOMPLETE_HISTORY:'The complete report could not be retrieved. Narrow the date range and retry; no partial report is shown.',BROKER_REJECTED:'KIS rejected the report request. Check account permissions.',RATE_LIMITED:'KIS rate limit reached. Wait before retrying.',AUTH_FAILED:'KIS authentication failed. Reconnect your account.',CONNECTION_CHANGED:'Your connection changed. Load the report again.',INVALID_RESPONSE:'KIS returned an unexpected report format.'};
// Why an automatic refresh did not run (electron/activity-cache.cjs skipReason), in plain words.
const SKIPPED:Record<string,string>={order:'an order is being sent',review:'an AI review is running',account:'another account request is running'};
// A report is fresh for five minutes; an older one, or one of another period, is refreshed on opening.
const FRESH_MS=5*60000;
const hhmm=(iso:string)=>new Date(iso).toLocaleTimeString('en-GB',{timeZone:'Asia/Seoul',hour:'2-digit',minute:'2-digit'});
// Activity step 3: today's app orders from its own records (electron/activity-today.cjs), shown before KIS answers. It
// is read again on the shared runtime feed, at most every 10 seconds; it never asks KIS.
export type TodayRow={id:string;at:number|null;market:string;symbol:string;side:string;quantity:number;filled:number;state:string;label:string;reason?:string;origin:string};
export type TodayData={day:string;counts:{orders:number;sent:number;filled:number;partly:number;open:number;notSent:number;rejected:number;waiting:number;canceled:number};latest:TodayRow[]};
const clock=(t:number|null)=>t==null?'':new Date(t).toLocaleTimeString('en-GB',{timeZone:'Asia/Seoul',hour:'2-digit',minute:'2-digit'});
export function TodayStrip(){
  const [today,setToday]=useState<TodayData|null>(null);const last=useRef(0);
  useEffect(()=>{let live=true;const read=async()=>{last.current=Date.now();try{const r=await window.portfolio?.getActivityToday?.();if(live&&r?.ok&&r.data)setToday(r.data);}catch{}};void read();
    const stop=subscribeRuntime(()=>{if(Date.now()-last.current>=10000)void read();});return ()=>{live=false;stop();};},[]);
  // A reply missing its counts or list (an older build, a stub) shows nothing rather than throwing.
  if(!today?.counts)return null;const c=today.counts;const latest=Array.isArray(today.latest)?today.latest:[];
  const parts=[[c.filled,'filled'],[c.partly,'partly filled'],[c.open,'open'],[c.waiting,'waiting for you'],[c.notSent,'not sent'],[c.rejected,'rejected'],[c.canceled,'canceled']].filter(([n])=>Number(n)>0).map(([n,t])=>`${n} ${t}`);
  return <section className="activity-today" aria-label="Today"><div className="section-head"><h2>Today</h2><small className="muted">The app's orders · from its records</small></div>
    <p aria-label="Today counts">{c.orders?`${c.orders} ${c.orders===1?'order':'orders'}${parts.length?': '+parts.join(', '):''}.`:'No orders from the app today.'}</p>
    {latest.length>0&&<ul className="compact-rows" aria-label="Latest orders">{latest.map(r=><li key={r.id} className={r.state==='notSent'?'muted':''}><span className="num muted">{clock(r.at)}</span><span className="row-text">{r.side} {r.quantity} {r.symbol}</span><span className="row-text" title={r.reason}>{r.label}{r.reason?` · ${r.reason}`:''}</span><span className="muted">{r.origin}</span></li>)}</ul>}
  </section>;}
export function ActivityReport({mode,connected,loadReport,loadCached}:{mode:'orders'|'profit';connected:boolean;loadReport(kind:'orders'|'profit',start:string,end:string,options?:{automatic?:boolean}):Promise<ActivityReply>;loadCached?(kind:'orders'|'profit'):Promise<ActivityReply>}) {
  const [start,setStart]=useDraftState('report:'+mode+':start',seoulDate(Date.now()-29*86400000));
  const [end,setEnd]=useDraftState('report:'+mode+':end',seoulDate());
  const [data,setData]=useState<ReportData|null>(null);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  // One line about the rows on screen when a refresh did not replace them: why, and when they were read.
  const [note,setNote]=useState('');
  const [query,setQuery]=useDraftState('report:'+mode+':query','');
  const [side,setSide]=useDraftState('report:'+mode+':side','All');
  const [status,setStatus]=useDraftState('report:'+mode+':status','All');
  const [executionsOnly,setExecutionsOnly]=useState(false);
  const sequence=useRef(0);
  const shown=useRef<ReportData|null>(null);shown.current=data;
  // Activity step 2: a refresh keeps the rows on screen until new ones arrive; a skipped or failed one keeps them and
  // says why in one line. With nothing on screen, a failure is shown as before.
  async function load(range={start,end},automatic=false) {
    const request=++sequence.current;setBusy(true);setError('');setNote('');
    const keep=(why:string)=>{const d=shown.current;if(d){const at=reportMeta(d).retrievedAt;setNote(`Not refreshed: ${why}.${at?` Showing the list read at ${hhmm(at)}.`:''}`);}else setError(why.charAt(0).toUpperCase()+why.slice(1)+'.');};
    try {
      const result=await loadReport(mode,range.start,range.end,automatic?{automatic:true}:undefined);
      if(request!==sequence.current)return;
      if(result.ok&&result.data)setData(result.data);
      else if(result.error==='SKIPPED'){const why=SKIPPED[(result as {skipped?:string}).skipped??'']??'the account is busy';if(shown.current)keep(why);else setNote(`Not loaded yet: ${why}. Use Refresh in a moment.`);}
      else{const text=errors[result.error??'']??'The report request failed. Retry or reconnect.';if(shown.current)keep(text.replace(/\.$/,'').replace(/^[A-Z](?=[a-z])/,c=>c.toLowerCase()));else setError(text);}
    }catch{if(request===sequence.current){if(shown.current)keep('the request failed');else setError('The report request failed. Retry or reconnect.');}}
    finally{if(request===sequence.current)setBusy(false);}
  }
  // On opening: the last report at once, then a refresh by itself when it is older than five minutes or of another period.
  useEffect(()=>{if(!connected)return;let live=true;(async()=>{let cached:ReportData|null=null;
      try{const r=await loadCached?.(mode);if(r?.ok&&r.data)cached=r.data;}catch{}
      if(!live)return;if(cached){shown.current=cached;setData(cached);}
      const meta=cached?reportMeta(cached):null;const stale=!cached||!meta?.retrievedAt||Date.now()-Date.parse(meta.retrievedAt)>FRESH_MS||meta.startDate!==start||meta.endDate!==end;
      if(stale)void load({start,end},true);})();
    return ()=>{live=false;sequence.current++;};
  // Once per opening: the screen is mounted per tab and connection.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  },[]);
  // A new period is read at once, as an automatic read (the same skips as on opening); the rows on screen stay, marked as
  // another period, until it arrives. Only the Refresh button is a manual read.
  function changeDate(value:string,isStart:boolean) {
    const range=isStart?{start:value,end}:{start,end:value};if(isStart)setStart(value);else setEnd(value);if(value&&range.start<=range.end)void load(range,true);
  }
  // A cached or loaded report whose rows are missing or not a list shows no rows rather than throwing.
  const orders=Array.isArray(data?.orders)?data.orders:[];
  // Orders the app did not send are listed (step 4) but are never in the totals.
  const counted=orders.filter(o=>!o.notSent);
  const summary=executionSummary(counted);const kr=executionSummary(counted.filter(o=>o.currency!=='USD')),us=executionSummary(counted.filter(o=>o.currency==='USD')),hasUS=orders.some(o=>o.currency==='USD');
  const visible=orders.filter(order=>(side==='All'||sideKind(order)===side)&&(status==='All'||order.status===status)&&(!executionsOnly||order.filled>0)&&`${order.name} ${order.symbol} ${order.orderId}`.toLowerCase().includes(query.toLowerCase()));
  // Orders and Execution totals: 20 a page (planner 2026-12-10); the search, the two selects, the switch and the period go
  // back to page 1. The tiles and counts above keep counting every order.
  const orderPage=usePage(visible.length,20,[query,side,status,executionsOnly,start,end]);
  return <><section><div className="section-head"><h2>{mode==='orders'?'Orders and execution summaries':'Realized performance'}</h2><span className="badge">READ ONLY</span></div><div className="report-toolbar"><label>From<input aria-label="Report start date" type="date" min={seoulDate(Date.now()-60*86400000)} max={end} value={start} disabled={busy} onChange={e=>changeDate(e.target.value,true)}/></label><label>Through<input aria-label="Report end date" type="date" min={start} max={seoulDate()} value={end} disabled={busy} onChange={e=>changeDate(e.target.value,false)}/></label><button className="primary" disabled={busy||!connected||!start||!end} onClick={()=>void load()}>{busy?'Refreshing…':'Refresh'}</button></div>{!connected&&<p>Connect KIS to see order history.</p>}{error&&<div role="alert" className="notice error">{error}</div>}{note&&<p className="muted small-line" role="status" aria-label="Refresh status">{note}</p>}{data&&(()=>{const m=reportMeta(data);return <p className="muted" aria-label="Report period">{/* A report without its environment or read time (a stub, an older cache) still shows (1.5.69 check, case 9). */}KIS{m.environment?` ${String(m.environment).toUpperCase()}`:''} · {m.startDate} through {m.endDate}{m.retrievedAt?` · Updated ${time(m.retrievedAt)} KST`:''}{(m.startDate!==start||m.endDate!==end)?' · another period than the dates above':''}</p>;})()}{/* Step 5: one line, the rest behind More (the approved settings style). */}
    <p className="muted small-line" aria-label="About this report">{mode==='orders'?'Orders in both markets, newest first. Totals are what KIS reports.':'Realized profit in Korea and the U.S., as KIS reports it. Not total return.'}</p>
    <details className="inline-help" aria-label="About this report: more"><summary>More</summary>{mode==='orders'?<>
      <p>Each row is one order with its total filled quantity and amount; KIS does not give the time of each fill. A corrected order has its own row and its own fills, so the totals add every row; an order the app knows that KIS reports as more than fully filled is left out and counted.</p>
      <p>From: AI review (sent automatically or approved by you, for orders made with 1.5.69 or later), Stop or Take profit, You in the app (your order ticket), Changed outside the app (an app order revised elsewhere), Outside the app (no app record), or The app (an older app order with no record of how it was made).</p>
      <p>Not sent: orders the app decided but that never reached KIS, with the reason. They are greyed and never in the totals. Today lists the app's own orders from its records, before KIS answers.</p>
      <p>The list opens with the last history read and refreshes by itself when it is older than five minutes, but not while an order is being sent, an AI review runs or another account request is running. The app stores the last order history it read.</p></>:<>
      <p>Broker-reported realized profit and loss in both markets, not total portfolio return. Deposits, withdrawals, dividends and unrealized changes are not in this report.</p>
      <p>Korea: in won, by Korean trade date; fees and taxes are shown separately and not subtracted again.</p>
      <p>U.S.: in dollars, by U.S. trade date, after sell costs (KIS takes them out of the profit). Each sale's won figure uses KIS's first posted exchange rate of that sale's day, not today's rate.</p>
      <p>Combined: Korea plus the U.S. sales in won. It is shown only when both markets were read and every U.S. sale has a KIS rate.</p>
      <p>The charts show realized profit by trade day, with the running total for the period. Full portfolio returns require equity and external cash-flow history.</p>
      <p>It opens with the last report read and refreshes by itself when it is older than five minutes.</p></>}</details></section>
  {mode==='orders'&&connected&&<BuybackSection/>}  {mode==='orders'&&connected&&<TodayStrip/>}{data&&mode==='orders'&&<><div className="metrics"><section><small>Gross purchases</small><strong className={hasUS?'small-metric':''}>{pair(kr,us,'buy',hasUS)}</strong><span>Reported execution amounts</span></section><section><small>Gross sales</small><strong className={hasUS?'small-metric':''}>{pair(kr,us,'sell',hasUS)}</strong><span>Reported execution amounts</span></section><section><small>Sales minus purchases</small><strong className={hasUS?'small-metric':''}>{pair(kr,us,'grossFlow',hasUS)}</strong><span>Gross trading cash flow · not profit</span></section></div>{(summary.corrected>0||summary.excluded>0)&&<p className="muted small-line" aria-label="Corrected orders">{[summary.corrected>0?`Includes ${plural(summary.corrected,'corrected order')}.`:'',summary.excluded>0?`${plural(summary.excluded,'corrected order')} not included: KIS reports more filled shares than the order had.`:''].filter(Boolean).join(' ')}</p>}<section><div className="report-toolbar"><button aria-pressed={!executionsOnly} onClick={()=>setExecutionsOnly(false)}>Orders ({orders.length})</button><button aria-pressed={executionsOnly} onClick={()=>setExecutionsOnly(true)}>Execution totals ({summary.executedOrders})</button><input aria-label="Search orders" placeholder="Company, symbol, or order number" value={query} onChange={e=>setQuery(e.target.value)}/><select aria-label="Order side" value={side} onChange={e=>setSide(e.target.value)}>{['All','Buy','Sell','Short','Cover'].map(value=><option key={value}>{value}</option>)}</select><select aria-label="Order status" value={status} onChange={e=>setStatus(e.target.value)}>{['All',...new Set(orders.map(order=>order.status))].map(value=><option key={value}>{value}</option>)}</select></div><div className="table-scroll"><table className="activity-orders"><thead><tr>{['Order / company','Order time (KST)','Side / status','From','Ordered / executed','Remaining','Average execution','Executed amount'].map(label=><th key={label}>{label}</th>)}</tr></thead><tbody>{visible.slice(orderPage.start,orderPage.end).map(order=><tr key={order.id} className={order.notSent?'muted not-sent':''}><td><b>{order.name}</b><small>{order.market==='US'?'U.S. · ':''}{order.symbol}{order.orderId?` · #${order.orderId}`:''}{order.originalOrderId?` · Original #${order.originalOrderId}`:''}</small></td><td>{time(order.timestamp)}</td><td>{sideLabel(order)}<small>{order.status}{order.reason?` · ${order.reason}`:''}</small></td><td title={order.originDetail}>{order.origin??'—'}{order.originDetail&&<small>{order.originDetail}</small>}</td><td>{order.quantity} / {order.filled}</td><td>{order.remaining}</td><td>{order.filled?money(order.averagePrice,order.currency):'—'}</td><td>{money(order.executionAmount,order.currency)}</td></tr>)}</tbody></table></div><Pager slice={orderPage} label="Order pages"/>{!visible.length&&<p>No matching order records in this period.</p>}{data.usError&&<p className="notice">U.S. orders could not be loaded ({data.usError}); Korean orders are shown.</p>}</section></>}
  {data&&mode==='profit'&&<ProfitView data={data}/>}
  </>;
}
// The line under a realized chart: days with sales, the best and the worst day.
function daysLine(days:{day:string;realized:number}[],fmt:(v:number)=>string){const {best,worst}=bestWorst(days);const signed=(v:number)=>(v>0?'+':v<0?'−':'')+fmt(Math.abs(v));
  return [`${days.length} ${days.length===1?'day':'days'} with sales`,best!=null?`best ${signed(days[best].realized)} on ${shortDay(days[best].day)}`:'',worst!=null?`worst ${signed(days[worst].realized)} on ${shortDay(days[worst].day)}`:''].filter(Boolean).join(' · ');}
// Item 1, step 3: realized P&L of both markets. Three tiles (Korea ₩, U.S. $, Combined ₩); a side not read says so
// (never ₩0), a side shown from its last stored read is marked with its time and is not in Combined.
function ProfitView({data}:{data:ReportData}) {
  const kr=sideOf(data,'KR') as {report:ReportData|null;staleAt:number|null;error:string|null},us=sideOf(data,'US') as {report:UsProfit|null;staleAt:number|null;error:string|null};
  const records=Array.isArray(kr.report?.records)?kr.report!.records!:[];const days=realizedDays(records,'KR');
  const rows=usRows(us.report) as UsProfitRecord[];const usDays=realizedDays(rows,'US');const unreadable=Number(us.report?.unreadable)||0;
  const staleLine=(at:number|null)=>at?`Read ${time(at)} KST · not refreshed`:'';
  const combined=data.combined;const combinedValue=combined&&Number.isFinite(combined.realizedKRW)?combined.realizedKRW:null;
  return <><div className="metrics" aria-label="Realized P&L by market">
    <section aria-label="Korea realized P&L"><small>Korea ₩</small><strong>{kr.report?money(kr.report.summary?.realized):unreadText('KR',kr.error)}</strong>
      <span>{kr.report?(kr.staleAt?staleLine(kr.staleAt):`Fees ${money(kr.report.summary?.fee)} · taxes ${money(kr.report.summary?.tax)} · not deducted again`):kr.error?(errors[kr.error]??'The Korean report could not be read.'):'Refresh to read it.'}</span></section>
    <section aria-label="U.S. realized P&L"><small>U.S. $</small><strong>{us.report?money(us.report.summary?.realized,'USD'):unreadText('US',us.error)}</strong>
      <span>{us.report?(us.staleAt?staleLine(us.staleAt):`After sell costs · ${us.report.summary?.realizedKRW==null?'won figure not available':`${money(us.report.summary.realizedKRW)} at KIS rates`}`):us.error?'Refresh to try again.':'Refresh to read it.'}</span>
      {!us.report&&data.usBrokerMessage&&<details className="inline-help"><summary>More</summary><p>KIS said: “{data.usBrokerMessage}”</p></details>}</section>
    <section aria-label="Combined realized P&L"><small>Combined ₩</small><strong>{combinedValue==null?'Not available':money(combinedValue)}</strong>
      <span>{combinedValue==null?combinedReason(combined?.reason,unreadable):"U.S. sales at KIS's rate of each sale's day"}</span></section></div>
  {kr.report&&<section><h2>Korea · daily reported realized P&L{kr.staleAt?` (read ${time(kr.staleAt)} KST)`:''}</h2>{days.length?<><RealizedChart days={days} currency="KRW" market="KR" fmt={v=>money(v)} krw={v=>money(v)}/><p className="muted small-line realized-summary" aria-label="Korea realized summary">{daysLine(days,v=>money(v))}</p></>:<p>No realized-P&L records in this period.</p>}<p className="muted">Bars sum returned report rows by trading date. Days without records are omitted.</p><div className="table-scroll"><table><thead><tr>{['Trade date (KST)','Company','Realized P&L','Fees','Taxes'].map(label=><th key={label}>{label}</th>)}</tr></thead><tbody>{records.map((record,index)=><tr key={`${record.timestamp}:${record.symbol}:${index}`}><td>{seoulDate(record.timestamp)}</td><td>{record.name}<small>{record.symbol}</small></td><td>{money(record.realized)}</td><td>{money(record.fee)}</td><td>{money(record.tax)}</td></tr>)}</tbody></table></div></section>}
  {us.report&&<section aria-label="U.S. sales"><h2>U.S. sales{us.staleAt?` (read ${time(us.staleAt)} KST)`:''}</h2>{usDays.length>0&&<><RealizedChart days={usDays} currency="USD" market="US" fmt={v=>money(v,'USD')} krw={v=>money(v)}/><p className="muted small-line realized-summary" aria-label="U.S. realized summary">{daysLine(usDays,v=>money(v,'USD'))} · by U.S. trade date</p></>}{rows.length?<div className="table-scroll"><table className="us-realized"><thead><tr>{['U.S. trade date','Company','Realized P&L','In won (KIS rate)','Sell costs'].map(label=><th key={label}>{label}</th>)}</tr></thead><tbody>{rows.map((row,index)=><tr key={`${row.tradeDate}:${row.symbol}:${index}`}><td>{row.tradeDate}</td><td>{row.name}<small>{row.symbol??''}</small></td><td>{money(row.realized,'USD')}</td><td>{row.realizedKRW==null?'No KIS rate':money(row.realizedKRW)}</td><td>{money(row.sellCost,'USD')}</td></tr>)}</tbody></table></div>:<p>No U.S. sales in this period.</p>}{unreadable>0&&<p className="notice" aria-label="Unreadable U.S. rows">{unreadable} U.S. {unreadable===1?'row':'rows'} could not be read and {unreadable===1?'is':'are'} not listed; the dollar total is KIS's.</p>}</section>}</>;
}
