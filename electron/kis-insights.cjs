// Company research from KIS, one section at a time: each section is a few read-only quotation calls, normalized
// for the agents and the Company page. Sections fail independently; missing values stay null, never zero.
const {normalizeOpinion,analystSummary,estimates}=require('./kis-research.cjs');
const num=value=>{if(value===null||value===undefined||String(value).trim()==='')return null;const n=Number(String(value).replaceAll(',',''));return Number.isFinite(n)?n:null;};
const positive=value=>{const n=num(value);return n!=null&&n>0?n:null;};
const round=(value,digits=1)=>value==null||!Number.isFinite(value)?null:Math.round(value*10**digits)/10**digits;
const isoDay=text=>{const t=String(text??'').replace(/[^0-9]/g,'');return /^\d{8}$/.test(t)?`${t.slice(0,4)}-${t.slice(4,6)}-${t.slice(6,8)}`:null;};
const compact=day=>day.replaceAll('-','');
const shift=(today,days)=>new Date(Date.parse(today+'T00:00:00Z')-days*86400000).toISOString().slice(0,10);
const D='/uapi/domestic-stock/v1/';

// Overview: price, valuation, size and 52-week range from the current quote.
function overview(output={}){
  const q=output??{};
  return {price:positive(q.stck_prpr),changePct:num(q.prdy_ctrt),per:positive(q.per),pbr:positive(q.pbr),eps:num(q.eps)||null,bps:num(q.bps)||null,
    marketCapKRW:positive(q.hts_avls)!=null?q.hts_avls*1e8:null,listedShares:positive(q.lstn_stcn),high52Week:positive(q.w52_hgpr),low52Week:positive(q.w52_lwpr),
    foreignOwnershipPct:num(q.hts_frgn_ehrt),volume:num(q.acml_vol),turnoverPct:num(q.vol_tnrt),marginRatePct:num(q.marg_rate),
    sectorName:String(q.bstp_kor_isnm??'').trim()||null,status:String(q.iscd_stat_cls_code??'').trim()||null};
}

// Dividends from the Korea Securities Depository schedule: one row per record date; amounts of 0 are not yet set.
function dividends(rows,symbol,price,today){
  const all=(Array.isArray(rows)?rows:[]).filter(r=>!r.sht_cd||String(r.sht_cd).trim()===symbol).map(r=>{const recordDate=isoDay(r.record_date);const amount=positive(r.per_sto_divi_amt);
    return {recordDate,kind:String(r.divi_kind??'').trim()||null,perShare:amount,payDate:isoDay(r.divi_pay_dt),stockDividendPct:positive(r.stk_divi_rate),pending:amount==null};}).filter(r=>r.recordDate);
  const seen=new Set();const payments=all.sort((a,b)=>b.recordDate.localeCompare(a.recordDate)).filter(r=>{const key=r.recordDate+r.kind;if(seen.has(key))return false;seen.add(key);return true;});
  const yearAgo=shift(today,365);const paid=payments.filter(p=>p.perShare!=null);
  const trailing=paid.filter(p=>p.recordDate>yearAgo&&p.recordDate<=today);const trailing12m=trailing.reduce((s,p)=>s+p.perShare,0);
  const byYear={};for(const p of paid){const y=p.recordDate.slice(0,4);byYear[y]=(byYear[y]??0)+p.perShare;}
  const years=Object.keys(byYear).sort().reverse().slice(0,5).map(year=>({year,perShare:round(byYear[year],0),payments:paid.filter(p=>p.recordDate.startsWith(year)).length}));
  // Frequency counts record dates, including ones whose amount is not set yet.
  // A blank amount long after the record date is a gap in the KSD data, not an announcement still to come.
  const recentPending=p=>p.pending&&p.recordDate>=shift(today,60);
  const count=trailing.length,dates=payments.filter(p=>p.recordDate>yearAgo&&p.recordDate<=today&&(p.perShare!=null||recentPending(p))).length;
  return {payments:payments.slice(0,12),trailing12mPerShare:count?round(trailing12m,0):null,trailingYieldPct:count&&price?round(trailing12m/price*100,2):null,
    frequency:dates>=4?'quarterly':dates>=2?'semiannual':dates===1?'annual':paid.length?'irregular':'none',annualTotals:years,
    upcoming:payments.filter(p=>p.recordDate>=today||recentPending(p)).slice(0,3),
    note:'Per-share cash dividends by record date (KSD schedule). Pending means the amount is not set yet. Calendar-year totals mix fiscal periods.'};
}

// Shareholder meetings: one row per agenda item; grouped by meeting date.
function meetings(rows){
  const groups=new Map();
  for(const r of Array.isArray(rows)?rows:[]){const date=isoDay(r.gen_meet_dt);if(!date)continue;const g=groups.get(date)??{date,type:String(r.gen_meet_type??'').trim()||null,recordDate:isoDay(r.record_date),agenda:[]};const a=String(r.agenda??'').trim();if(a&&!g.agenda.includes(a)&&g.agenda.length<8)g.agenda.push(a);groups.set(date,g);}
  return [...groups.values()].sort((a,b)=>b.date.localeCompare(a.date)).slice(0,4);
}

// Investor flows: net buying by foreigners, institutions and individuals (amounts reported in million KRW).
const sum=(rows,key,n,scale=1)=>{const part=rows.slice(0,n).map(r=>num(r[key])).filter(v=>v!=null);return part.length?part.reduce((a,b)=>a+b,0)*scale:null;};
function investorFlows(rows){
  const days=(Array.isArray(rows)?rows:[]).filter(r=>isoDay(r.stck_bsop_date)&&num(r.frgn_ntby_tr_pbmn)!=null).sort((a,b)=>String(b.stck_bsop_date).localeCompare(String(a.stck_bsop_date)));
  if(!days.length)return null;
  const streak=key=>{const sign=Math.sign(num(days[0][key])??0);if(!sign)return 0;let n=0;for(const r of days){if(Math.sign(num(r[key])??0)!==sign)break;n++;}return sign*n;};
  const net=n=>({foreignKRW:sum(days,'frgn_ntby_tr_pbmn',n,1e6),institutionKRW:sum(days,'orgn_ntby_tr_pbmn',n,1e6),individualKRW:sum(days,'prsn_ntby_tr_pbmn',n,1e6)});
  return {asOf:isoDay(days[0].stck_bsop_date),net5d:net(5),net20d:net(20),foreignStreakDays:streak('frgn_ntby_tr_pbmn'),institutionStreakDays:streak('orgn_ntby_tr_pbmn'),
    daily:days.slice(0,10).map(r=>({date:isoDay(r.stck_bsop_date),close:num(r.stck_clpr),foreignKRW:num(r.frgn_ntby_tr_pbmn)*1e6,institutionKRW:num(r.orgn_ntby_tr_pbmn)*1e6,individualKRW:num(r.prsn_ntby_tr_pbmn)*1e6}))};
}
// Short selling: share of daily volume sold short.
function shortSelling(rows){
  const days=(Array.isArray(rows)?rows:[]).filter(r=>isoDay(r.stck_bsop_date)&&num(r.ssts_vol_rlim)!=null).sort((a,b)=>String(b.stck_bsop_date).localeCompare(String(a.stck_bsop_date)));if(!days.length)return null;
  const avg=n=>{const v=days.slice(0,n).map(r=>num(r.ssts_vol_rlim));return round(v.reduce((a,b)=>a+b,0)/v.length,2);};
  return {asOf:isoDay(days[0].stck_bsop_date),latestSharePct:num(days[0].ssts_vol_rlim),avg5dSharePct:avg(5),avg20dSharePct:avg(20),latestValueKRW:num(days[0].ssts_tr_pbmn)};
}
// Margin (credit) loans outstanding as a share of listed shares.
function creditBalance(rows){
  const days=(Array.isArray(rows)?rows:[]).filter(r=>isoDay(r.deal_date)&&num(r.whol_loan_rmnd_rate)!=null).sort((a,b)=>String(b.deal_date).localeCompare(String(a.deal_date)));if(!days.length)return null;
  const then=days[Math.min(days.length-1,19)];const now=num(days[0].whol_loan_rmnd_stcn),before=num(then.whol_loan_rmnd_stcn);
  return {asOf:isoDay(days[0].deal_date),balanceRatePct:num(days[0].whol_loan_rmnd_rate),balanceShares:now,changeSharesPct:now!=null&&before?round((now/before-1)*100):null,changeSince:isoDay(then.deal_date)};
}
// Program trading (index arbitrage and baskets): net buying in KRW.
function programTrading(rows){
  const days=(Array.isArray(rows)?rows:[]).filter(r=>isoDay(r.stck_bsop_date)&&num(r.whol_smtn_ntby_tr_pbmn)!=null).sort((a,b)=>String(b.stck_bsop_date).localeCompare(String(a.stck_bsop_date)));if(!days.length)return null;
  return {asOf:isoDay(days[0].stck_bsop_date),net1dKRW:num(days[0].whol_smtn_ntby_tr_pbmn),net5dKRW:sum(days,'whol_smtn_ntby_tr_pbmn',5),net20dKRW:sum(days,'whol_smtn_ntby_tr_pbmn',20)};
}
// Daily closes, oldest first.
function closes(rows,key='stck_clpr',value='acml_tr_pbmn'){
  // Daily candles: open, high and low when present (index rows use their own field names), close, volume and traded value.
  const k=key==='bstp_nmix_prpr'?['bstp_nmix_oprc','bstp_nmix_hgpr','bstp_nmix_lwpr']:['stck_oprc','stck_hgpr','stck_lwpr'];
  const seen=new Set();return (Array.isArray(rows)?rows:[]).map(r=>({date:isoDay(r.stck_bsop_date),open:positive(r[k[0]]),high:positive(r[k[1]]),low:positive(r[k[2]]),close:positive(r[key]),volume:num(r.acml_vol),value:num(r[value])})).filter(r=>r.date&&r.close&&!seen.has(r.date)&&seen.add(r.date)).sort((a,b)=>a.date.localeCompare(b.date));
}
const logReturns=series=>series.slice(1).map((r,i)=>({date:r.date,ret:Math.log(r.close/series[i].close)}));
const stdev=v=>{if(v.length<2)return null;const m=v.reduce((a,b)=>a+b,0)/v.length;return Math.sqrt(v.reduce((a,b)=>a+(b-m)**2,0)/(v.length-1));};
const change=(series,days)=>series.length>days?round((series.at(-1).close/series.at(-1-days).close-1)*100):null;
// Risk and relative strength from daily closes against the market and sector indices.
function riskMetrics(stock,market=[],sector=[]){
  if(stock.length<21)return null;const r=logReturns(stock);const vol=stdev(r.map(x=>x.ret));
  const beta=index=>{const map=new Map(logReturns(index).map(x=>[x.date,x.ret]));const pairs=r.filter(x=>map.has(x.date)).map(x=>[x.ret,map.get(x.date)]);if(pairs.length<20)return null;
    const ma=pairs.reduce((a,p)=>a+p[1],0)/pairs.length,ms=pairs.reduce((a,p)=>a+p[0],0)/pairs.length;let cov=0,varM=0,varS=0;for(const [s,m] of pairs){cov+=(s-ms)*(m-ma);varM+=(m-ma)**2;varS+=(s-ms)**2;}
    return {beta:round(cov/varM,2),correlation:round(cov/Math.sqrt(varM*varS),2),days:pairs.length};};
  let peak=0,maxDd=0;for(const p of stock){peak=Math.max(peak,p.close);maxDd=Math.min(maxDd,p.close/peak-1);}
  const high=Math.max(...stock.map(p=>p.close)),last=stock.at(-1);const sma=n=>stock.length>=n?stock.slice(-n).reduce((a,p)=>a+p.close,0)/n:null;
  const rel=(index,days)=>{const a=change(stock,days),b=change(index,days);return a!=null&&b!=null?round(a-b):null;};
  const traded=stock.slice(-20).map(p=>p.value).filter(v=>v!=null);
  return {asOf:last.date,days:stock.length,annualizedVolatilityPct:vol!=null?round(vol*Math.sqrt(252)*100):null,market:beta(market),
    return1mPct:change(stock,21),return3mPct:change(stock,63),vsMarket1mPct:rel(market,21),vsMarket3mPct:market.length>63?rel(market,63):null,vsSector1mPct:rel(sector,21),
    maxDrawdownPct:round(maxDd*100),fromHighPct:round((last.close/high-1)*100),priceVsSma20Pct:sma(20)?round((last.close/sma(20)-1)*100):null,priceVsSma60Pct:sma(60)?round((last.close/sma(60)-1)*100):null,
    avgDailyValue20dKRW:traded.length?Math.round(traded.reduce((a,b)=>a+b,0)/traded.length):null,
    note:`Computed from ${stock.length} daily closes; drawdown and high cover that window only. Beta and correlation use overlapping days with the market index.`};
}
// Prices for the valuation history: each December's close, returns and the last 60 month-ends, from monthly closes.
// traded: the same months as they were traded, without the later adjustment for splits and rights issues.
function priceHistory(monthly,traded=null){
  const closes=new Map((Array.isArray(monthly)?monthly:[]).map(r=>[String(r.stck_bsop_date??'').slice(0,6),positive(r.stck_clpr)]).filter(([k,v])=>/^\d{6}$/.test(k)&&v));
  const series=[...closes.entries()].sort((a,b)=>a[0].localeCompare(b[0]));const ret=months=>series.length>months?round((series.at(-1)[1]/series.at(-1-months)[1]-1)*100):null;
  const raw=new Map((Array.isArray(traded)?traded:[]).map(r=>[String(r.stck_bsop_date??'').slice(0,6),positive(r.stck_clpr)]));
  return {version:3,yearEnds:series.filter(([m])=>m.endsWith('12')).map(([m,close])=>({year:m.slice(0,4),close,...(raw.get(m)?{traded:raw.get(m)}:{})})).reverse().slice(0,6),return1yPct:ret(12),return3yPct:ret(36),return5yPct:ret(60),monthly:series.slice(-60).map(([m,close])=>({month:`${m.slice(0,4)}-${m.slice(4)}`,close}))};
}
// Valuation history: a year's PER is its December close over that year's EPS. EPS comes from the annual reports
// (OpenDART) first, then the past years of KIS's estimates. Both give a year and differ by more than a quarter: a share
// split or another basis stands between them and the price, so that year is left out and named. So is a year whose close
// was adjusted since (by more than 2%): a later report may have restated its EPS, and nothing says which basis it is on.
// Without the traded price a split cannot be ruled out, whatever the EPS sources say, so the year is left out too.
// PBR is the close as it was traded over the BPS made with that year's own share count: both are of that day.
function valuationHistory(prices,reported=[],estimated=[],books=[]){
  const of=list=>new Map(list.filter(r=>r?.eps).map(r=>[String(r.year),r.eps]));const a=of(reported),b=of(estimated),left=[],moved=[],unchecked=[],book=new Map(books.filter(r=>r?.bps>0).map(r=>[String(r.year),r.bps]));
  const years=(prices?.yearEnds??[]).map(({year,close,traded})=>{const changed=traded>0&&Math.abs(close/traded-1)>.02,bps=book.get(year)??null;let eps=a.get(year)??b.get(year)??null;const x=a.get(year),y=b.get(year);
    if(x!=null&&y!=null&&(x>0)===(y>0)&&x&&y&&Math.max(x/y,y/x)>1.25){left.push(year);eps=null;}
    if(eps!=null&&changed){moved.push(year);eps=null;}else if(eps!=null&&!(traded>0)){unchecked.push(year);eps=null;}
    return {year,close,eps,epsFrom:eps==null?null:x!=null?'annual report':'estimates',per:eps>0?round(close/eps,1):null,...(changed?{closeAsTraded:traded}:{}),bps,pbr:traded>0&&bps?round(traded/bps,2):null};});
  const range=key=>{const v=years.map(y=>y[key]).filter(x=>x!=null).sort((x,y)=>x-y);return v.length?{min:v[0],median:v[Math.floor((v.length-1)/2)],max:v.at(-1),years:v.length}:null;};
  const per=range('per'),pbr=range('pbr'),n=per?.years??0,k=pbr?.years??0;
  const {yearEnds,version,tries,triedFor,...rest}=prices??{};
  return {years,perRange:per,...(n<3?{thin:true,perNote:n?`PER range rests on ${n} year${n===1?'':'s'}.`:'No PER range: no past year has both a December close and a positive EPS.'}:{}),
    ...(left.length?{epsLeftOut:left,epsNote:'Left out: the annual report and the estimates give very different EPS for the year (a share split, for example).'}:{}),
    ...(moved.length?{sharesChanged:moved,sharesNote:'PER left out: the price was adjusted since (a split or rights issue), and the EPS may be on another share count.'}:{}),
    ...(unchecked.length?{epsUnchecked:unchecked,uncheckedNote:'PER left out: the price as traded could not be read, so a split since could not be ruled out.'}:{}),
    ...(per||pbr?{definitions:{...(per?{per:"December close / that fiscal year's EPS; a year is kept when its adjusted and traded closes differ by 2% or less, and its PER can be off by up to that much"}:{}),...(pbr?{pbr:"December close as traded / BPS of that year (owners' equity / outstanding shares of that report, all classes, treasury excluded)"}:{})}}:{}),pbrRange:pbr,...(k<3?{pbrNote:k?`PBR range rests on ${k} year${k===1?'':'s'}.`:'No PBR range: no past year has both a December close as traded and a book value per share.'}:{}),...rest};
}
// U.S. overview from the KIS overseas price detail (USD).
function usOverview(o={}){
  const last=positive(o.last),base=positive(o.base);
  return {currency:'USD',price:last,changePct:last&&base?round((last/base-1)*100,2):null,per:positive(o.perx),pbr:positive(o.pbrx),eps:num(o.epsx),bps:num(o.bpsx),marketCapUSD:positive(o.tomv),listedShares:positive(o.shar),
    high52Week:positive(o.h52p),low52Week:positive(o.l52p),volume:num(o.tvol),sectorName:String(o.e_icod??'').trim()||null};
}
// Market overview: KOSPI breadth and sector moves, KOSDAQ breadth, and the stocks foreigners and institutions buy most today.
function breadth(o={},label){const up=num(o.ascn_issu_cnt),down=num(o.down_issu_cnt),flat=num(o.stnr_issu_cnt);return {index:label,level:positive(o.bstp_nmix_prpr),changePct:num(o.bstp_nmix_prdy_ctrt),advancers:up,decliners:down,unchanged:flat,limitUp:num(o.uplm_issu_cnt),limitDown:num(o.lslm_issu_cnt),advanceRatioPct:up!=null&&down!=null&&up+down>0?round(up/(up+down)*100):null,tradedValueKRW:num(o.acml_tr_pbmn)!=null?num(o.acml_tr_pbmn)*1e6:null,yearHigh:positive(o.dryy_bstp_nmix_hgpr),yearLow:positive(o.dryy_bstp_nmix_lwpr)};}
const SIZE_INDICES=new Set(['0001','0002','0003','0004']);
function sectors(rows){return (Array.isArray(rows)?rows:[]).filter(r=>/^\d{4}$/.test(String(r.bstp_cls_code))&&!SIZE_INDICES.has(String(r.bstp_cls_code))).map(r=>({code:String(r.bstp_cls_code),name:String(r.hts_kor_isnm??'').trim(),changePct:num(r.bstp_nmix_prdy_ctrt),valueSharePct:num(r.acml_vol_rlim)})).filter(r=>r.name&&r.changePct!=null).sort((a,b)=>b.changePct-a.changePct);}
function topBuyers(rows,key){return (Array.isArray(rows)?rows:[]).map(r=>({symbol:String(r.mksc_shrn_iscd??''),name:String(r.hts_kor_isnm??'').trim(),netBuyKRW:num(r[key])!=null?num(r[key])*1e6:null,changePct:num(r.prdy_ctrt)})).filter(r=>/^\d{6}$/.test(r.symbol)&&r.netBuyKRW!=null).slice(0,10);}
// Sub-reads of one section: a failed one gives null and is kept with its part's name and codes, so a partial answer says
// what is missing and a section where everything failed carries the reasons.
const CODE=/^[A-Z][A-Z0-9_]{2,63}$/;
// The part of a reply that holds the answer. Absent is a bad reply, never "nothing found"; an empty list or object is
// an answer (what an empty answer may replace is decided in research-service.cjs, EMPTY).
const rowsIn=v=>{if(!Array.isArray(v))throw new Error('INVALID_RESPONSE');return v;};
const objectIn=v=>{if(!v||typeof v!=='object'||Array.isArray(v))throw new Error('INVALID_RESPONSE');return v;};
function attempts(){const failed=[];return {failed,async read(part,task){try{return await task();}catch(error){const code=[error?.code,error?.message].find(c=>CODE.test(c??''))??'REQUEST_FAILED';failed.push({part,code,...(/^[A-Z0-9_-]{1,24}$/.test(error?.brokerCode??'')?{brokerCode:error.brokerCode}:{})});return null;}},
  missing(){return failed.length?{missing:failed}:{};},none(){return Object.assign(new Error('DATA_SOURCE_UNAVAILABLE'),{parts:failed,...(failed[0]?.brokerCode?{brokerCode:failed[0].brokerCode}:{})});}};}
async function marketOverview(client){
  const q=(endpoint,tr,params)=>client.quotation(endpoint,tr,params);const tries=attempts(),attempt=tries.read;
  const kospi=await attempt('KOSPI',async()=>{const body=await q('inquire-index-category-price','FHPUP02140000',{FID_COND_MRKT_DIV_CODE:'U',FID_INPUT_ISCD:'0001',FID_COND_SCR_DIV_CODE:'20214',FID_MRKT_CLS_CODE:'K',FID_BLNG_CLS_CODE:'0'});objectIn(body?.output1);return body;});
  const sectorRows=kospi?await attempt('KOSPI sectors',async()=>rowsIn(kospi.output2)):null;
  const kosdaq=await attempt('KOSDAQ',async()=>objectIn((await q('inquire-index-price','FHPUP02100000',{FID_COND_MRKT_DIV_CODE:'U',FID_INPUT_ISCD:'1001'}))?.output));
  const flows=(part,etc)=>attempt(part,async()=>rowsIn((await q('foreign-institution-total','FHPTJ04400000',{FID_COND_MRKT_DIV_CODE:'V',FID_COND_SCR_DIV_CODE:'16449',FID_INPUT_ISCD:'0000',FID_DIV_CLS_CODE:'1',FID_RANK_SORT_CLS_CODE:'0',FID_ETC_CLS_CODE:etc}))?.output));
  const foreign=await flows('foreign buying','1'),institution=await flows('institution buying','2');
  if(!kospi&&!kosdaq)throw tries.none();
  return {breadth:[...(kospi?[breadth(kospi.output1,'KOSPI')]:[]),...(kosdaq?[breadth(kosdaq,'KOSDAQ')]:[])],kospiSectors:sectors(sectorRows),
    foreignTopBuys:topBuyers(foreign,'frgn_ntby_tr_pbmn'),institutionTopBuys:topBuyers(institution,'orgn_ntby_tr_pbmn'),
    note:'Sector moves are today versus the previous close. Foreign and institutional buying are preliminary intraday tallies by value.',...tries.missing()};
}
// U.S. market today. KIS offers no U.S. breadth or investor-flow data like Korea's, so widely traded ETFs stand in for
// the indices and the eleven S&P sectors; each row names the ETF it is. Change is against the previous close.
const US_INDEX_ETFS=[['AMEX:SPY','S&P 500'],['NASD:QQQ','Nasdaq-100'],['AMEX:DIA','Dow Jones Industrial'],['AMEX:IWM','Russell 2000']];
const US_SECTOR_ETFS=[['AMEX:XLK','Technology'],['AMEX:XLC','Communication services'],['AMEX:XLY','Consumer discretionary'],['AMEX:XLP','Consumer staples'],['AMEX:XLE','Energy'],['AMEX:XLF','Financials'],['AMEX:XLV','Health care'],['AMEX:XLI','Industrials'],['AMEX:XLB','Materials'],['AMEX:XLRE','Real estate'],['AMEX:XLU','Utilities']];
async function usMarketOverview(client){
  const EXCD={NASD:'NAS',NYSE:'NYS',AMEX:'AMS'};
  const tries=attempts();const quote=([symbol,label])=>tries.read(symbol.split(':')[1],async()=>{const [ex,ticker]=symbol.split(':');const {body}=await client.overseasRequest('/uapi/overseas-price/v1/quotations/price','HHDFS00000300',{AUTH:'',EXCD:EXCD[ex],SYMB:ticker});
    const o=objectIn(body?.output),last=positive(o.last),base=positive(o.base);return last?{symbol,label,price:last,changePct:base?round((last/base-1)*100,2):num(o.rate),tradedValueUSD:num(o.tamt)}:null;});
  const indices=[],sectors=[];for(const row of US_INDEX_ETFS){const q=await quote(row);if(q)indices.push(q);}for(const row of US_SECTOR_ETFS){const q=await quote(row);if(q)sectors.push(q);}
  if(!indices.length&&!sectors.length)throw tries.none();
  return {indices,sectors:sectors.filter(s=>s.changePct!=null).sort((a,b)=>b.changePct-a.changePct),note:'ETF prices from KIS stand in for the indices and sectors; change is against the previous close.',...tries.missing()};
}
// ETFs and ETNs: fund facts, NAV and premium/discount, tracking, leverage factor and holdings with weights.
function etfFund(o={},navRows=[]){
  const factor=num(o.etf_trc_ert_mltp);const nav=positive(o.nav),price=positive(o.stck_prpr);
  const premiums=(Array.isArray(navRows)?navRows:[]).map(r=>({date:isoDay(r.stck_bsop_date),close:positive(r.stck_clpr),nav:positive(r.nav),premiumPct:num(r.dprt)})).filter(r=>r.date&&r.premiumPct!=null).sort((a,b)=>b.date.localeCompare(a.date));
  const abs=premiums.map(r=>Math.abs(r.premiumPct));
  return {issuer:String(o.mbcr_name??'').replace(/\(ETF\)$/,'').trim()||null,underlyingIndex:String(o.etf_rprs_bstp_kor_isnm??'').trim()||null,structure:String(o.etf_div_name??'').trim()||null,
    leverageFactor:factor,kind:factor==null?null:factor<0?'inverse':Math.abs(factor)>1?'leveraged':'standard',price,nav,premiumPct:num(o.dprt),trackingErrorPct:num(o.trc_errt),
    netAssetsKRW:positive(o.etf_ntas_ttam)!=null?positive(o.etf_ntas_ttam)*1e8:null,unitsOutstanding:positive(o.etf_crcl_stcn),constituents:positive(o.etf_cnfg_issu_cnt),creationUnit:positive(o.etf_cu_unit_scrt_cnt),
    listedOn:isoDay(o.stck_lstn_date),maturity:isoDay(o.mtrt_date),distributionCycleMonths:positive(o.etf_dvdn_cycl),lpHoldingPct:num(o.lp_hldn_rate),yearHigh:positive(o.stck_dryy_hgpr),yearLow:positive(o.stck_dryy_lwpr),
    premiumHistory:premiums.slice(0,25),avgAbsPremium20dPct:abs.length?round(abs.slice(0,20).reduce((a,b)=>a+b,0)/Math.min(20,abs.length),2):null,maxAbsPremium20dPct:abs.length?Math.max(...abs.slice(0,20)):null};
}
function etfHoldings(summary={},rows=[]){
  const list=(Array.isArray(rows)?rows:[]).map(r=>({symbol:String(r.stck_shrn_iscd??'').trim(),name:String(r.hts_kor_isnm??'').trim(),weightPct:num(r.etf_cnfg_issu_rlim),changePct:num(r.prdy_ctrt),units:num(r.etf_cu_unit_scrt_cnt)})).filter(r=>r.name&&r.weightPct!=null).sort((a,b)=>b.weightPct-a.weightPct);
  const top=n=>round(list.slice(0,n).reduce((s,r)=>s+r.weightPct,0));
  return {constituents:positive(summary.etf_cnfg_issu_cnt),listed:list.length,holdings:list.slice(0,40),top5WeightPct:list.length?top(5):null,top10WeightPct:list.length?top(10):null,
    herfindahl:list.length?round(list.reduce((s,r)=>s+(r.weightPct/100)**2,0),3):null,
    note:list.length?`Weights are shares of the basket by value${positive(summary.etf_cnfg_issu_cnt)>list.length?`; KIS lists the largest ${list.length} of ${positive(summary.etf_cnfg_issu_cnt)} holdings, so sector shares cover those`:''}.`:'KIS lists no constituents for this fund (common for funds holding foreign assets, futures or swaps).'};
}
const US=/^(NASD|NYSE|AMEX):([A-Z][A-Z0-9.-]{0,14})$/;
// Dividends, meetings, analyst notes and fund holdings: a stock may have none, and KIS may then leave the list out. The
// answer says so (listAbsent) and research-service.cjs decides: nothing saved, there are none; something saved, a bad reply.
const maybeNone=(rows,value)=>Array.isArray(rows)?value:{...value,listAbsent:true};
const readEstimates=body=>estimates(body)??(Array.isArray(body?.output4)?{years:[]}:null);
// One section of research for one Korean listing. `client` is the read-only KIS client.
async function fetchSection(client,symbol,section,today){
  const q=(endpoint,tr,params)=>client.quotation(endpoint,tr,params);
  if(section==='market')return marketOverview(client);
  if(section==='us-market')return usMarketOverview(client);
  const us=US.exec(symbol);
  if(us){
    if(section==='overview'){const {body}=await client.overseasRequest('/uapi/overseas-price/v1/quotations/price-detail','HHDFS76200200',{AUTH:'',EXCD:{NASD:'NAS',NYSE:'NYS',AMEX:'AMS'}[us[1]],SYMB:us[2]});return usOverview(objectIn(body?.output));}
    if(section==='daily'){const e=await require('./kis-evidence.cjs').fetchEvidence(client,{symbol,dataset:'daily_technicals'},true);return {closes:(e.candles??[]).map(c=>({date:c.date??new Date(c.timestamp).toISOString().slice(0,10),open:c.open,high:c.high,low:c.low,close:c.close,volume:Number.isFinite(c.volume)?c.volume:null,value:Number.isFinite(c.volume)?c.close*c.volume:null})).filter(c=>c.close>0)};}
    throw new Error('KOREAN_LISTINGS_ONLY');
  }
  if(section==='index-daily'&&symbol==='SPX')return {closes:(await require('./kis-index.cjs').indexHistory(client,{index:'SPX',start:shift(today,160),end:today})).map(r=>({date:r.day,close:r.close})).filter(r=>r.close>0)};
  // Index history in two windows (KIS returns at most 50 days per call), keyed by a 4-digit index code.
  if(section==='index-daily'){if(!/^\d{4}$/.test(symbol))throw new Error('INVALID_INSTRUMENT');const rows=[];
    for(const [from,to] of [[150,72],[72,0]]){const body=await q('inquire-daily-indexchartprice','FHKUP03500100',{FID_COND_MRKT_DIV_CODE:'U',FID_INPUT_ISCD:symbol,FID_INPUT_DATE_1:compact(shift(today,from)),FID_INPUT_DATE_2:compact(shift(today,to)),FID_PERIOD_DIV_CODE:'D'});rows.push(...rowsIn(body?.output2));}
    return {closes:closes(rows,'bstp_nmix_prpr').map(({date,close,high,low})=>({date,close,high,low}))};}
  if(!/^\d{6}$/.test(symbol))throw new Error('INVALID_INSTRUMENT');
  if(section==='daily'){const body=await q('inquire-daily-itemchartprice','FHKST03010100',{FID_COND_MRKT_DIV_CODE:'J',FID_INPUT_ISCD:symbol,FID_INPUT_DATE_1:compact(shift(today,160)),FID_INPUT_DATE_2:compact(today),FID_PERIOD_DIV_CODE:'D',FID_ORG_ADJ_PRC:'0'});return {closes:closes(rowsIn(body?.output2))};}
  if(section==='flows'){
    const tries=attempts(),attempt=tries.read;
    const investor=await attempt('investors',async()=>investorFlows(rowsIn((await q('inquire-investor','FHKST01010900',{FID_COND_MRKT_DIV_CODE:'J',FID_INPUT_ISCD:symbol}))?.output)));
    const short=await attempt('shortSelling',async()=>shortSelling(rowsIn((await q('daily-short-sale','FHPST04830000',{FID_COND_MRKT_DIV_CODE:'J',FID_INPUT_ISCD:symbol,FID_INPUT_DATE_1:compact(shift(today,45)),FID_INPUT_DATE_2:compact(today)}))?.output2)));
    const credit=await attempt('margin',async()=>creditBalance(rowsIn((await q('daily-credit-balance','FHPST04760000',{fid_cond_mrkt_div_code:'J',fid_cond_scr_div_code:'20476',fid_input_iscd:symbol,fid_input_date_1:compact(today)}))?.output)));
    const program=await attempt('program',async()=>programTrading(rowsIn((await q('program-trade-by-stock-daily','FHPPG04650201',{FID_COND_MRKT_DIV_CODE:'J',FID_INPUT_ISCD:symbol,FID_INPUT_DATE_1:compact(today)}))?.output)));
    if(!investor&&!short&&!credit&&!program)throw tries.none();
    return {investors:investor,shortSelling:short,margin:credit,program,...tries.missing()};
  }
  const quote=async()=>objectIn((await q('inquire-price','FHKST01010100',{FID_COND_MRKT_DIV_CODE:'J',FID_INPUT_ISCD:symbol}))?.output);
  if(section==='overview')return overview(await quote());
  if(section==='analysts'){
    const price=positive((await quote())?.stck_prpr);
    const body=await q('invest-opinion','FHKST663300C0',{FID_COND_MRKT_DIV_CODE:'J',FID_COND_SCR_DIV_CODE:'16633',FID_INPUT_ISCD:symbol,FID_INPUT_DATE_1:compact(shift(today,180)),FID_INPUT_DATE_2:compact(today)});
    const rows=objectIn(body).output;return maybeNone(rows,{price,...analystSummary(rows,price,today),...(revisions(rows,today)??{})});
  }
  // null when KIS leaves the years out (no brokerage covers most stocks); {years:[]} when it sends an empty list.
  if(section==='estimates')return readEstimates(await q('estimate-perform','HHKST668300C0',{SHT_CD:symbol}));
  if(section==='fund'){
    const E='/uapi/etfetn/v1/quotations/';const price=await q(E+'inquire-price','FHPST02400000',{fid_cond_mrkt_div_code:'J',fid_input_iscd:symbol});
    const tries=attempts();const nav=(await tries.read('NAV history',async()=>rowsIn((await q(E+'nav-comparison-daily-trend','FHPST02440200',{fid_cond_mrkt_div_code:'J',fid_input_iscd:symbol,fid_input_date_1:compact(shift(today,40)),fid_input_date_2:compact(today)}))?.output)))??[];
    if(!Object.keys(objectIn(price?.output)).length)throw new Error('DATA_SOURCE_UNAVAILABLE');if(num(price.output.nav)==null)throw new Error('NOT_AN_ETF');return {...etfFund(price.output,nav),...tries.missing()};
  }
  if(section==='holdings'){const body=await q('/uapi/etfetn/v1/quotations/inquire-component-stock-price','FHKST121600C0',{FID_COND_MRKT_DIV_CODE:'J',FID_INPUT_ISCD:symbol,FID_COND_SCR_DIV_CODE:'11216'});const rows=objectIn(body).output2;return maybeNone(rows,etfHoldings(body.output1??{},rows));}
  if(section==='valuation'){
    // KIS: 0 = adjusted prices, 1 = as traded (seen on a stock that split; inquire-daily-price documents the two the other way round).
    const months=kind=>q('inquire-daily-itemchartprice','FHKST03010100',{FID_COND_MRKT_DIV_CODE:'J',FID_INPUT_ISCD:symbol,FID_INPUT_DATE_1:compact(shift(today,2200)),FID_INPUT_DATE_2:compact(today),FID_PERIOD_DIV_CODE:'M',FID_ORG_ADJ_PRC:kind});
    const monthly=await months('0'),tries=attempts();const traded=await tries.read('prices as traded',async()=>rowsIn((await months('1'))?.output2));
    return {...priceHistory(rowsIn(monthly?.output2),traded),...tries.missing()};
  }
  if(section==='dividends'){
    const price=positive((await quote())?.stck_prpr);
    const body=await q(D+'ksdinfo/dividend','HHKDB669102C0',{CTS:'',GB1:'0',F_DT:compact(shift(today,1500)),T_DT:compact(shift(today,-180)),SHT_CD:symbol,HIGH_GB:''});
    const rows=objectIn(body).output1;return maybeNone(rows,dividends(rows,symbol,price,today));
  }
  if(section==='meetings'){const body=await q(D+'ksdinfo/sharehld-meet','HHKDB669111C0',{CTS:'',F_DT:compact(shift(today,500)),T_DT:compact(shift(today,-180)),SHT_CD:symbol});const rows=objectIn(body).output1;return maybeNone(rows,{meetings:meetings(rows)});}
  throw new Error('UNKNOWN_SECTION');
}
// Analyst target revisions: for firms with two or more notes in the window, did the latest note raise or cut the target?
function revisions(rows,today,days=90){
  const cutoff=shift(today,days);const byFirm=new Map();
  for(const r of Array.isArray(rows)?rows:[]){const date=isoDay(r.stck_bsop_date),firm=String(r.mbcr_name??'').trim(),target=positive(r.hts_goal_prc);if(!date||!firm||target==null)continue;(byFirm.get(firm)??byFirm.set(firm,[]).get(firm)).push({date,target,opinion:normalizeOpinion(r.invt_opnn)});}
  let raised=0,cut=0,unchanged=0;const changes=[];
  for(const [firm,notes] of byFirm){notes.sort((a,b)=>b.date.localeCompare(a.date));const [latest,previous]=notes;if(!previous||latest.date<cutoff)continue;const pct=(latest.target/previous.target-1)*100;
    if(Math.abs(pct)<0.5)unchanged++;else if(pct>0)raised++;else cut++;changes.push({firm,date:latest.date,from:previous.target,to:latest.target,changePct:round(pct)});}
  if(!changes.length)return null;
  return {targetRevisions:{windowDays:days,raised,cut,unchanged,recent:changes.sort((a,b)=>b.date.localeCompare(a.date)).slice(0,6)}};
}
// Financial statements are not read here: KIS ended its seven statement and ratio services on 2026-11-11 (its notice of
// 2026-10-27). They come from OpenDART (dart-financials.cjs).
// One page of daily closes for the screening history store (note 6, S2): the days up to `end` (YYYY-MM-DD; the store
// also refuses any row after its market's readable day). Korea: FHKST03010100 over 135 calendar days, at most about 97
// sessions, so the whole window fits under KIS's 100 rows whichever end it keeps; the U.S.: HHDFS76240000 from BYMD.
// Rows {date, high, low, close, volume, value}, oldest first, adjusted for splits as KIS gives them. Public quotations.
async function historyPage(client,symbol,end,today){
  if(end!=null&&!/^\d{4}-\d{2}-\d{2}$/.test(end))throw new Error('INVALID_REQUEST');
  const us=US.exec(symbol);
  if(us){const {body}=await client.overseasRequest('/uapi/overseas-price/v1/quotations/dailyprice','HHDFS76240000',{AUTH:'',EXCD:{NASD:'NAS',NYSE:'NYS',AMEX:'AMS'}[us[1]],SYMB:us[2],GUBN:'0',BYMD:end?compact(end):'',MODP:'1'});
    if(!Array.isArray(body?.output2))throw new Error('INVALID_RESPONSE');const seen=new Set();
    return body.output2.slice(0,120).map(r=>{const date=isoDay(r?.xymd),close=positive(r?.clos),volume=num(r?.tvol);return {date,high:positive(r?.high),low:positive(r?.low),close,volume,value:close!=null&&volume!=null?close*volume:null};})
      .filter(r=>r.date&&r.close&&(!end||r.date<=end)&&!seen.has(r.date)&&seen.add(r.date)).sort((a,b)=>a.date.localeCompare(b.date));}
  if(!/^\d{6}$/.test(symbol))throw new Error('INVALID_INSTRUMENT');const last=end??today;
  const body=await client.quotation('inquire-daily-itemchartprice','FHKST03010100',{FID_COND_MRKT_DIV_CODE:'J',FID_INPUT_ISCD:symbol,FID_INPUT_DATE_1:compact(shift(last,135)),FID_INPUT_DATE_2:compact(last),FID_PERIOD_DIV_CODE:'D',FID_ORG_ADJ_PRC:'0'});
  return closes(rowsIn(body?.output2)).map(({date,high,low,close,volume,value})=>({date,high,low,close,volume,value}));
}
// Live quotes for up to 30 Korean stocks in one request (intstock-multprice, FHKST11300006; verified on a live account
// 2026-11-23): {symbol, price, volume, treatment, readAt} per stock, readAt being the read time (the reply has no trade
// time). Public quotations only.
async function multiQuote(client,symbols){const params={};symbols.forEach((s,i)=>{params[`FID_COND_MRKT_DIV_CODE_${i+1}`]='J';params[`FID_INPUT_ISCD_${i+1}`]=s;});
  const body=await client.quotation('intstock-multprice','FHKST11300006',params);const readAt=Date.now();const rows=Array.isArray(body?.output)?body.output:[];
  return rows.map(r=>({symbol:String(r?.inter_shrn_iscd??'').trim(),price:positive(r?.inter2_prpr),volume:num(r?.acml_vol),treatment:String(r?.mrkt_trtm_cls_name??'').trim().slice(0,40),readAt})).filter(r=>symbols.includes(r.symbol));}
module.exports={multiQuote,historyPage,usMarketOverview,US_INDEX_ETFS,US_SECTOR_ETFS,overview,dividends,meetings,revisions,investorFlows,shortSelling,creditBalance,programTrading,closes,riskMetrics,priceHistory,valuationHistory,etfFund,etfHoldings,usOverview,breadth,sectors,topBuyers,marketOverview,fetchSection,num,round,isoDay,shift};
