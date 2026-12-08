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
