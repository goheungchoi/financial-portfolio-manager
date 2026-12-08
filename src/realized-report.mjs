// Realized P&L of both markets on Performance (item 1, step 3): what each tile says, from the report the main side
// gives (activity-cache.cjs profitReport, or cachedProfit on opening). Korea's report is at the top level, the U.S. one
// is `us`; a side that failed has its code (krError, usError) and may have its last stored read (krStale, usStale, with
// savedAt). A stale side is shown marked with its time and is never in the combined total. Never ₩0 for a side not read.

// Korea's or the U.S. report to show: the fresh one, or the last stored one marked with its time, or none.
export function sideOf(data,market){
  if(!data)return {report:null,staleAt:null,error:null};
  if(market==='KR'){
    if(data.summary&&Number.isFinite(data.summary.realized))return {report:data,staleAt:null,error:null};
    if(data.krStale?.data?.summary)return {report:data.krStale.data,staleAt:data.krStale.savedAt??null,error:data.krError??null};
    return {report:null,staleAt:null,error:data.krError??null};
  }
  if(data.us?.summary&&Number.isFinite(data.us.summary.realized))return {report:data.us,staleAt:null,error:null};
  if(data.usStale?.data?.summary)return {report:data.usStale.data,staleAt:data.usStale.savedAt??null,error:data.usError??null};
  return {report:null,staleAt:null,error:data.usError??null};
}
// Why a side has nothing to show, in a few calm words; KIS's own words go behind More.
const KR_WORDS={FEATURE_UNAVAILABLE:'Live accounts only',RATE_LIMITED:'KIS asked to wait; try again shortly',INCOMPLETE_HISTORY:'Too many rows; choose fewer days',BUSY:'Another account request is running'};
const US_WORDS={FEATURE_UNAVAILABLE:'Live accounts only',BROKER_REJECTED:'KIS gave no U.S. report',RATE_LIMITED:'KIS asked to wait; try again shortly',INCOMPLETE_BALANCE:'Too many rows; choose fewer days'};
export function unreadText(market,error){
  if(!error)return 'Not read yet';
  return (market==='KR'?KR_WORDS:US_WORDS)[error]??'Could not be read';
}
// The combined total's reason, in plain words.
export function combinedReason(reason,unreadable=0){
  return {KR_UNREAD:'Korea was not read',US_UNREAD:'U.S. was not read',RATE_MISSING:'A U.S. sale has no KIS exchange rate',UNREADABLE_ROWS:`${unreadable} U.S. ${unreadable===1?'row':'rows'} could not be read`}[reason]??'Not available';
}
// The report's period and read time: Korea's, or the U.S. one's when Korea was not read.
export function reportMeta(data){
  const s=data?.summary?data:data?.us??data?.krStale?.data??data?.usStale?.data??data??{};
  return {environment:s.environment??data?.environment??null,startDate:s.startDate??null,endDate:s.endDate??null,retrievedAt:s.retrievedAt??null};
}
// The U.S. rows to list: dollars, the won figure at KIS's first posted rate of the day, dated by the U.S. trade date.
export function usRows(report){
  return Array.isArray(report?.records)?report.records.filter(r=>r&&/^\d{4}-\d{2}-\d{2}$/.test(String(r.tradeDate))&&Number.isFinite(r.realized)):[];
}

// The realized chart (2026-12-08, the user: "Can you make the realized graph more responsive and informative like other
// graphs?"). One entry per trade day, oldest first: the day's total, the running total, the day's sales and costs.
// Korea: the Korean trade date of each record (its timestamp, Korean midnight); fees and taxes summed, null when KIS gave
// none for any sale of the day. The U.S.: the U.S. trade date; sell costs summed the same way; the day's won figure,
// null when any sale of the day has no KIS rate.
const SEOUL_DAY=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Seoul',year:'numeric',month:'2-digit',day:'2-digit'});
const known=(values)=>values.some(v=>Number.isFinite(v))?values.reduce((n,v)=>n+(Number.isFinite(v)?v:0),0):null;
export function realizedDays(records,market){
  const groups=new Map();
  for(const r of Array.isArray(records)?records:[]){
    if(!r||!Number.isFinite(r.realized))continue;
    const day=market==='US'?(/^\d{4}-\d{2}-\d{2}$/.test(String(r.tradeDate))?r.tradeDate:null):(Number.isFinite(r.timestamp)?SEOUL_DAY.format(new Date(r.timestamp)):null);
    if(!day)continue;if(!groups.has(day))groups.set(day,[]);groups.get(day).push(r);
  }
  let cumulative=0;
  return [...groups].sort((a,b)=>a[0]<b[0]?-1:a[0]>b[0]?1:0).map(([day,rows])=>{
    const realized=rows.reduce((n,r)=>n+r.realized,0);cumulative+=realized;
    const sales=rows.map(r=>({name:String(r.name||r.symbol||''),symbol:r.symbol??null,realized:r.realized}));
    const base={day,realized,cumulative,sales};
    return market==='US'?{...base,sellCost:known(rows.map(r=>r.sellCost)),realizedKRW:rows.every(r=>Number.isFinite(r.realizedKRW))?rows.reduce((n,r)=>n+r.realizedKRW,0):null}
      :{...base,fee:known(rows.map(r=>r.fee)),tax:known(rows.map(r=>r.tax))};
  });
}
// The day's sales for the readout: largest absolute P&L first, at most `limit`, and how many more.
export function topSales(sales,limit=5){
  const sorted=[...(Array.isArray(sales)?sales:[])].sort((a,b)=>Math.abs(b.realized)-Math.abs(a.realized));
  return {lines:sorted.slice(0,limit),more:Math.max(0,sorted.length-limit)};
}
// The best day (a gain) and the worst day (a loss), as indexes; null when there is none.
export function bestWorst(days){
  let best=null,worst=null;
  days.forEach((d,i)=>{if(d.realized>0&&(best===null||d.realized>days[best].realized))best=i;if(d.realized<0&&(worst===null||d.realized<days[worst].realized))worst=i;});
  return {best,worst};
}
// The running total shares the daily scale unless its range is more than four times the daily one; then it gets its own
// right-hand scale (so the bars stay readable).
export function cumulativeScale(days){
  const range=values=>Math.max(...values,0)-Math.min(...values,0);
  const daily=range(days.map(d=>d.realized)),run=range(days.map(d=>d.cumulative));
  return daily>0&&run>daily*4?'own':'shared';
}
