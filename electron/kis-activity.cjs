const {exchangeTimestamp}=require('./kis-stream.cjs');
const SEOUL_DATE=new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Seoul',year:'numeric',month:'2-digit',day:'2-digit'});
function seoulDate(now=Date.now()) {
  const parts=SEOUL_DATE.formatToParts(new Date(now));
  const value=type=>parts.find(part=>part.type===type).value;
  return `${value('year')}-${value('month')}-${value('day')}`;
}
function validateRange(start,end,now=Date.now()) {
  const parse=value=>{
    if(typeof value!=='string' || !/^\d{4}-\d{2}-\d{2}$/.test(value))throw new Error('INVALID_DATE_RANGE');
    const timestamp=Date.parse(value+'T00:00:00+09:00');
    if(!Number.isFinite(timestamp) || seoulDate(timestamp)!==value)throw new Error('INVALID_DATE_RANGE');
    return timestamp;
  };
  const a=parse(start),b=parse(end),today=parse(seoulDate(now));
  if(a>b || b>today || a<today-60*86400000)throw new Error('INVALID_DATE_RANGE');
  return {start:start.replaceAll('-',''),end:end.replaceAll('-','')};
}
function number(value) {
  if(!['string','number'].includes(typeof value) || !/^-?\d+(\.\d+)?$/.test(String(value)))throw new Error('INVALID_RESPONSE');
  const result=Number(value);if(!Number.isFinite(result) || Math.abs(result)>Number.MAX_SAFE_INTEGER)throw new Error('INVALID_RESPONSE');return result;
}
function optionalNumber(value){return value===undefined || value===null || value===''?null:number(value);}
// The live order inquiry leaves cncl_yn blank for an order that was never canceled (seen 2026-10-23); blank means N.
function normalizeOrders(rows,start,end) {
  const records=new Map();
  for(const row of rows) {
    if(!/^[A-Z0-9]{6}$/.test(row.pdno) || typeof row.prdt_name!=='string' || typeof row.odno!=='string' || !/^\d{1,20}$/.test(row.odno) || !['01','02'].includes(row.sll_buy_dvsn_cd) || !['Y','N',''].includes(row.cncl_yn))throw new Error('INVALID_RESPONSE');
    let timestamp;try{timestamp=exchangeTimestamp(row.ord_dt,row.ord_tmd);}catch{throw new Error('INVALID_RESPONSE');}
    if(row.ord_dt<start || row.ord_dt>end)throw new Error('INVALID_RESPONSE');
    const quantity=number(row.ord_qty),filled=number(row.tot_ccld_qty),remaining=number(row.rmn_qty),rejected=number(row.rjct_qty),executionAmount=number(row.tot_ccld_amt),averagePrice=number(row.avg_prvs),orderPrice=number(row.ord_unpr);
    if([quantity,filled,remaining,rejected].some(n=>!Number.isSafeInteger(n)||n<0) || filled>quantity || remaining>quantity || rejected>quantity || [executionAmount,averagePrice,orderPrice].some(n=>n<0) || filled===0 && executionAmount!==0)throw new Error('INVALID_RESPONSE');
    const originalOrderId=row.orgn_odno===undefined || /^0*$/.test(row.orgn_odno)?null:row.orgn_odno;
    if(originalOrderId!==null && !/^\d{1,20}$/.test(originalOrderId))throw new Error('INVALID_RESPONSE');
    const status=row.cncl_yn==='Y'?(filled?'Partially filled / canceled':'Canceled'):rejected?(filled?'Partially filled / rejected':'Rejected'):filled===quantity && quantity>0?'Filled':filled?'Partially filled':remaining?'Pending':'Unfilled';
    const branch=row.ord_gno_brno??'';
    if(typeof branch!=='string' || !/^[A-Z0-9]{0,10}$/.test(branch))throw new Error('INVALID_RESPONSE');
    // KIS's name for the order's kind (현금매도, 현금매수, 유대신규 a short sale, 유대상환 its cover, …) and the loan date of a
    // credit order, kept as KIS gives them (found in live use: without them a short and its cover read as a plain sale and
    // purchase). Absent from a row, they are left out.
    const creditName=typeof row.sll_buy_dvsn_cd_name==='string'&&row.sll_buy_dvsn_cd_name.trim()?row.sll_buy_dvsn_cd_name.trim().slice(0,20):null;
    const loanDate=/^\d{8}$/.test(String(row.loan_dt??''))?`${row.loan_dt.slice(0,4)}-${row.loan_dt.slice(4,6)}-${row.loan_dt.slice(6,8)}`:null;
    const record={id:`${row.ord_dt}:${branch}:${row.odno}`,orderId:row.odno,originalOrderId,symbol:row.pdno,name:row.prdt_name.slice(0,120),timestamp,side:row.sll_buy_dvsn_cd==='01'?'Sell':'Buy',quantity,filled,remaining,rejected,executionAmount,averagePrice,orderPrice,status,...(creditName?{creditName}:{}),...(loanDate?{loanDate}:{})};
    const previous=records.get(record.id);
    if(previous && JSON.stringify(previous)!==JSON.stringify(record))throw new Error('INCOMPLETE_HISTORY');
    records.set(record.id,record);
  }
  return [...records.values()].sort((a,b)=>b.timestamp-a.timestamp || b.orderId.localeCompare(a.orderId));
}
function normalizeProfit(rows,summary,start,end) {
  if(!summary)throw new Error('INVALID_RESPONSE');
  const records=rows.map(row=>{
    let timestamp;try{timestamp=exchangeTimestamp(row.trad_dt,'000000');}catch{throw new Error('INVALID_RESPONSE');}
    if(row.trad_dt<start || row.trad_dt>end || !/^[A-Z0-9]{6}$/.test(row.pdno) || typeof row.prdt_name!=='string')throw new Error('INVALID_RESPONSE');
    return {timestamp,symbol:row.pdno,name:row.prdt_name.slice(0,120),realized:number(row.rlzt_pfls),fee:optionalNumber(row.fee),tax:optionalNumber(row.tl_tax)};
  });
  return {records,summary:{realized:number(summary.tot_rlzt_pfls),fee:optionalNumber(summary.tot_fee),tax:optionalNumber(summary.tot_tltx),returnPct:optionalNumber(summary.tot_pftrt)}};
}
// U.S. realized P/L (item 1, from KIS's overseas period profit report, TTTS3039R, asked in dollars). Found in live use:
// trad_day is the U.S. trade date; the P/L is after sell costs (stck_sll_tlex); the per-row exrt and the summary's exrt
// and bass_dt are empty; frst_bltn_exrt is the won rate KIS first posted on the row's day, and KIS's own won answer is
// exactly the dollar figure times it. A row's won figure is therefore realized × rate, null without a rate. Rows are
// KIS's (one per stock per U.S. trade day). A row with no readable date or P/L is dropped and counted (unreadable); the
// dollar total is KIS's. The won total sums the rows' won figures, and is null with a reason when a row with a P/L has no
// rate or any row was unreadable: never a partial sum.
const US_DATE=/^(\d{4})(\d{2})(\d{2})$/;
function finite(value){if(!['string','number'].includes(typeof value)||!/^-?\d+(\.\d+)?$/.test(String(value).trim()))return null;const n=Number(value);return Number.isFinite(n)?n:null;}
function normalizeUsProfit(rows,summary) {
  if(!Array.isArray(rows))throw new Error('INVALID_RESPONSE');
  let unreadable=0;const records=[];
  for(const row of rows){
    const m=US_DATE.exec(String(row?.trad_day??''));const realized=finite(row?.ovrs_rlzt_pfls_amt);
    const date=m?`${m[1]}-${m[2]}-${m[3]}`:null;
    if(!date||!Number.isFinite(Date.parse(date+'T00:00:00Z'))||new Date(date+'T00:00:00Z').toISOString().slice(0,10)!==date||realized===null){unreadable++;continue;}
    const symbol=typeof row.ovrs_pdno==='string'&&/^[A-Z0-9.\-]{1,16}$/.test(row.ovrs_pdno.trim())?row.ovrs_pdno.trim():null;
    const rawRate=finite(row.frst_bltn_exrt);const rate=rawRate!==null&&rawRate>0?rawRate:null;
    records.push({tradeDate:date,dateBasis:'us-trade-date',timestamp:Date.parse(date+'T00:00:00Z'),symbol,name:typeof row.ovrs_item_name==='string'?row.ovrs_item_name.slice(0,120):'',
      exchange:typeof row.ovrs_excg_cd==='string'?row.ovrs_excg_cd.slice(0,8):null,quantity:finite(row.slcl_qty),buyAmount:finite(row.frcr_pchs_amt1),sellAmount:finite(row.frcr_sll_amt_smtl1),
      sellCost:finite(row.stck_sll_tlex),realized,returnPct:finite(row.pftrt),rate,realizedKRW:rate===null?null:Math.round(realized*rate*100)/100});
  }
  records.sort((a,b)=>b.timestamp-a.timestamp||String(a.symbol).localeCompare(String(b.symbol)));
  const sum=Array.isArray(summary)?summary[0]:summary;
  let realized=sum&&typeof sum==='object'?finite(sum.ovrs_rlzt_pfls_tot_amt):null;
  // An empty period (KIS: "no data to show") may come without a summary: its total is 0.
  if(realized===null){if(records.length||unreadable)throw new Error('INVALID_RESPONSE');realized=0;}
  const missingRate=records.some(r=>r.rate===null&&r.realized!==0);
  const wonReason=unreadable?'UNREADABLE_ROWS':missingRate?'RATE_MISSING':null;
  const realizedKRW=wonReason?null:Math.round(records.reduce((n,r)=>n+(r.realizedKRW??0),0));
  return {currency:'USD',dateBasis:'us-trade-date',records,unreadable,
    summary:{realized,sellCost:sum&&typeof sum==='object'?finite(sum.smtl_fee1):null,returnPct:sum&&typeof sum==='object'?finite(sum.tot_pftrt):null,realizedKRW,...(wonReason?{wonReason}:{})}};
}
// The combined won total of a profit report: Korea's total plus the U.S. rows in won (each at KIS's first posted rate of
// its sale's day). Null with the reason when either side is unread or the U.S. won total is null.
function combinedProfit(kr,us) {
  if(!kr||!Number.isFinite(kr?.summary?.realized))return {realizedKRW:null,reason:'KR_UNREAD'};
  if(!us||!us.summary)return {realizedKRW:null,reason:'US_UNREAD'};
  if(!Number.isFinite(us.summary.realizedKRW))return {realizedKRW:null,reason:us.summary.wonReason??'RATE_MISSING'};
  return {realizedKRW:Math.round(kr.summary.realized+us.summary.realizedKRW),reason:null,basis:"U.S. sales converted at KIS's first posted rate of each sale's day"};
}
module.exports={seoulDate,validateRange,normalizeOrders,normalizeProfit,normalizeUsProfit,combinedProfit};
