// Daily index closes from KIS: KOSPI, KOSDAQ and KOSPI 200, and the S&P 500, Nasdaq, Nasdaq 100, Dow, Philadelphia semiconductor index and VIX. Read-only; runs in the broker worker.
const DOMESTIC={KOSPI:'0001',KOSDAQ:'1001',KOSPI200:'2001'},OVERSEAS={SPX:'SPX',COMP:'COMP',NDX:'NDX',DJI:'.DJI',SOX:'SOX',VIX:'VIX'};
const compact=day=>day.replaceAll('-',''),dashed=day=>day.slice(0,4)+'-'+day.slice(4,6)+'-'+day.slice(6,8);
const before=day=>new Date(Date.parse(dashed(day)+'T00:00:00Z')-86400000).toISOString().slice(0,10).replaceAll('-','');
// An absent list of rows is a bad reply, not a period without trading.
const rowsIn=v=>{if(!Array.isArray(v))throw new Error('INVALID_RESPONSE');return v;};
async function page(client,index,start,end){
  if(DOMESTIC[index]){const body=await client.quotation('inquire-daily-indexchartprice','FHKUP03500100',{FID_COND_MRKT_DIV_CODE:'U',FID_INPUT_ISCD:DOMESTIC[index],FID_INPUT_DATE_1:start,FID_INPUT_DATE_2:end,FID_PERIOD_DIV_CODE:'D'});return rowsIn(body?.output2).map(r=>({day:r.stck_bsop_date,close:Number(r.bstp_nmix_prpr)}));}
  const {body}=await client.overseasRequest('/uapi/overseas-price/v1/quotations/inquire-daily-chartprice','FHKST03030100',{FID_COND_MRKT_DIV_CODE:'N',FID_INPUT_ISCD:OVERSEAS[index],FID_INPUT_DATE_1:start,FID_INPUT_DATE_2:end,FID_PERIOD_DIV_CODE:'D'});
  return rowsIn(body?.output2).map(r=>({day:r.stck_bsop_date,close:Number(r.ovrs_nmix_prpr)}));
}
// KIS returns a limited number of rows per request, newest first; page backwards until the start date.
async function indexHistory(client,request){
  if(!request||!(DOMESTIC[request.index]||OVERSEAS[request.index])||!/^\d{4}-\d{2}-\d{2}$/.test(request.start)||!/^\d{4}-\d{2}-\d{2}$/.test(request.end)||request.start>request.end)throw new Error('INVALID_REQUEST');
  const start=compact(request.start),rows=new Map();let end=compact(request.end);
  for(let i=0;i<8;i++){
    const batch=(await page(client,request.index,start,end)).filter(r=>/^\d{8}$/.test(r.day)&&Number.isFinite(r.close)&&r.close>0&&r.day>=start&&r.day<=end);
    for(const r of batch)rows.set(r.day,r.close);
    // Every request starts on or before a trading day, so an empty newest page is a failure, not "nothing new".
    if(!batch.length){if(!i)throw new Error('EMPTY_REPLY');break;}
    const earliest=batch.map(r=>r.day).sort()[0];if(earliest<=start)break;end=before(earliest);
  }
  return [...rows].map(([day,close])=>({day:dashed(day),close})).sort((a,b)=>a.day.localeCompare(b.day));
}
// Index candles for Discover (2026-12-12, artifacts/reviews/2026-12-12-index-charts): Day, Week or Month candles of one
// index, read-only, separate from indexHistory (the benchmark closes are unchanged). Fields confirmed by a read-only live read:
// domestic bstp_nmix_oprc/hgpr/lwpr/prpr and acml_vol, 50 rows a call; overseas ovrs_nmix_oprc/hgpr/lwpr/prpr, 100 rows a
// call, acml_vol always "0" (no volume). Rows come newest first; the earlier ones are read by moving the end date back.
// KIS dates a Week row by its Monday and a Month row by the 1st (overseas) or the month's last trading day (domestic, the
// current month by today): each candle is keyed by its period instead (the week's Monday, the month's 1st).
const PERIODS=['D','W','M'];
// Calls per load (at most 4) and how far back the first request reaches: Day about 120 sessions, Week about 2 years,
// Month about 10 years shown (keep), plus up to LEAD earlier candles read for the moving averages, so the 60 average
// starts at the chart's left edge where KIS gives that history (Day 4 / 2 calls reach about 180 sessions; Week and Month
// as far as the calls go).
// Rows KIS gives a call (seen live): a shorter page means there is nothing earlier, so no further call is made.
const PAGE={domestic:50,overseas:100};
const PLAN={D:{domestic:4,overseas:2,days:270,keep:120},W:{domestic:4,overseas:2,days:4*366,keep:104},M:{domestic:4,overseas:2,days:16*366,keep:120}},LEAD=59;
const num=v=>{const n=Number(v);return typeof v==='string'&&v.trim()!==''&&Number.isFinite(n)?n:NaN;};
const monday=day=>{const t=Date.parse(day+'T00:00:00Z'),wd=(new Date(t).getUTCDay()+6)%7;return new Date(t-wd*86400000).toISOString().slice(0,10);};
const periodDay=(day,period)=>period==='W'?monday(day):period==='M'?day.slice(0,8)+'01':day;
// Raw KIS rows to candles: a row without a positive open, high, low and close is dropped, as is one whose high is under its
// open or close or whose low is over them (counted in dropped); one candle per period (the newest row wins), oldest first.
// Volume is kept only when KIS gives a positive figure somewhere in the series (overseas indices give zeros: none).
function candles(raw,{domestic,period}){
  const f=domestic?{o:'bstp_nmix_oprc',h:'bstp_nmix_hgpr',l:'bstp_nmix_lwpr',c:'bstp_nmix_prpr'}:{o:'ovrs_nmix_oprc',h:'ovrs_nmix_hgpr',l:'ovrs_nmix_lwpr',c:'ovrs_nmix_prpr'};
  const byDay=new Map();let dropped=0;
  for(const r of raw){if(!/^\d{8}$/.test(String(r?.stck_bsop_date??'')))continue;const day=periodDay(dashed(r.stck_bsop_date),period);
    const open=num(r[f.o]),high=num(r[f.h]),low=num(r[f.l]),close=num(r[f.c]),vol=num(r.acml_vol);
    if(![open,high,low,close].every(v=>v>0)||high<Math.max(open,close)||low>Math.min(open,close)){dropped++;continue;}
    const was=byDay.get(day);if(!was||r.stck_bsop_date>was.raw)byDay.set(day,{raw:r.stck_bsop_date,row:{day,open,high,low,close,volume:Number.isFinite(vol)&&vol>=0?vol:null}});}
  const rows=[...byDay.values()].map(x=>x.row).sort((a,b)=>a.day.localeCompare(b.day));
  if(!rows.some(r=>r.volume>0))for(const r of rows)r.volume=null;
  return {rows,dropped};}
async function candlePage(client,index,period,start,end){
  if(DOMESTIC[index])return (await client.quotation('inquire-daily-indexchartprice','FHKUP03500100',{FID_COND_MRKT_DIV_CODE:'U',FID_INPUT_ISCD:DOMESTIC[index],FID_INPUT_DATE_1:start,FID_INPUT_DATE_2:end,FID_PERIOD_DIV_CODE:period})).output2??[];
  const {body}=await client.overseasRequest('/uapi/overseas-price/v1/quotations/inquire-daily-chartprice','FHKST03030100',{FID_COND_MRKT_DIV_CODE:'N',FID_INPUT_ISCD:OVERSEAS[index],FID_INPUT_DATE_1:start,FID_INPUT_DATE_2:end,FID_PERIOD_DIV_CODE:period});
  return body.output2??[];}
// request {index, period, today:'YYYY-MM-DD'} -> {index, period, rows, earlier, dropped, calls}: rows the last keep candles,
// earlier the closes of up to LEAD candles before them (for the moving averages only, never drawn).
async function indexCandles(client,request){
  const index=request?.index,period=request?.period,today=request?.today;
  if(!(DOMESTIC[index]||OVERSEAS[index])||!PERIODS.includes(period)||!/^\d{4}-\d{2}-\d{2}$/.test(today??''))throw new Error('INVALID_REQUEST');
  const plan=PLAN[period],domestic=Boolean(DOMESTIC[index]),max=Math.min(4,domestic?plan.domestic:plan.overseas);
  const start=compact(new Date(Date.parse(today+'T00:00:00Z')-plan.days*86400000).toISOString().slice(0,10));let end=compact(today),calls=0;const raw=[];
  while(calls<max){const batch=(await candlePage(client,index,period,start,end)).filter(r=>/^\d{8}$/.test(String(r?.stck_bsop_date??''))&&r.stck_bsop_date<=end);calls++;raw.push(...batch);
    if(batch.length<(domestic?PAGE.domestic:PAGE.overseas))break;const earliest=batch.map(r=>r.stck_bsop_date).sort()[0];if(earliest<=start)break;end=before(earliest);}
  const {rows,dropped}=candles(raw,{domestic,period});
  return {index,period,rows:rows.slice(-plan.keep),earlier:rows.slice(0,-plan.keep).slice(-LEAD).map(r=>r.close),dropped,calls};}
module.exports={indexHistory,indexCandles,candles,PERIODS,PLAN,LEAD,DOMESTIC,OVERSEAS};
