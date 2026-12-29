// Korean financial statements from OpenDART's key accounts of one company (fnlttSinglAcnt.json). KIS ended its own
// financial-statement service on 2026-11-11 16:00, so these are read from the periodic reports themselves.
// The reports are the latest annual one (a reply carries three years) and the newest interim one after it, both chosen
// from the company's filing list, never by trying report codes. At most four reads at a time: the key accounts of both,
// then the annual report's full statements (fnlttSinglAcntAll.json) and its share count (stockTotqySttus.json). What was
// read is kept until a newer report is filed, so later reads fetch only the share counts of the two older years.
const READS=4;
// How each figure the app works out itself is made. Only filed figures of one report go in, with that year's filed count.
const DEFINITIONS={operatingMarginPct:'operating profit / revenue',netMarginPct:'net income / revenue',grossMarginPct:'gross profit / revenue',debtRatioPct:'total liabilities / equity',currentRatioPct:'current assets / current liabilities',
  quickRatioPct:'(current assets - inventories) / current liabilities',roePct:'net income / year-end equity',roaPct:'net income / year-end assets',
  revenueGrowthPct:'against the same months a year earlier, same report',operatingProfitGrowthPct:'against the same months a year earlier, same report',netIncomeGrowthPct:'against the same months a year earlier, same report',
  equityGrowthPct:'against the year end before, same report',assetGrowthPct:'against the year end before, same report',
  bps:"equity of the parent's owners / shares outstanding (all classes, without treasury shares) in that year's report; not adjusted for later splits",
  sps:"revenue / shares outstanding (all classes, without treasury shares) in that year's report; not adjusted for later splits",
  ebitdaKRW:"operating profit + the depreciation line + the amortisation line (or the one line for both) of the cash-flow statement; vendors' EBITDA can differ"};
// Figures of the full statements and the share count, and the words used when they are not there.
const FURTHER=[['grossProfitKRW','gross profit'],['quickRatioPct','quick ratio'],['ebitdaKRW','EBITDA'],['bps','BPS'],['sps','SPS']];
const CODES={annual:'11011',half:'11012',q1:'11013',q3:'11014'};
// field, statement, the account's name as OpenDART gives it, the words used when a report does not have it. Only these
// names are read: a bank's or insurer's own lines (net interest income and so on) are never taken for them.
const ACCOUNTS=[['revenueKRW','IS','매출액','revenue'],['operatingProfitKRW','IS','영업이익','operating profit'],['netIncomeKRW','IS','당기순이익','net income'],
  ['totalAssetsKRW','BS','자산총계','total assets'],['totalLiabilitiesKRW','BS','부채총계','total liabilities'],['equityKRW','BS','자본총계','equity'],
  ['currentAssetsKRW','BS','유동자산','current assets'],['currentLiabilitiesKRW','BS','유동부채','current liabilities']];
const INCOME=ACCOUNTS.filter(a=>a[1]==='IS').map(a=>a[0]);
const MONTHS=['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
// An amount as filed: commas, and a loss as -1,234, (1,234) or △1,234. Blank or '-' is no figure; other text is not a number.
const blank=text=>{const t=String(text??'').trim();return !t||t==='-';};
const amount=text=>{if(blank(text))return null;let t=String(text).replace(/[,\s]/g,'');const minus=/^\(.*\)$/.test(t)||/^[△▲]/.test(t);if(minus)t=t.replace(/[()△▲]/g,'');if(!/^-?\d+(\.\d+)?$/.test(t)||(minus&&t.startsWith('-')))return null;return minus?-Number(t)||0:Number(t);};
const garbled=text=>!blank(text)&&amount(text)==null;
const round=value=>value==null||!Number.isFinite(value)?null:Math.round(value*10)/10;
// '분기보고서 (2026.09)' → its kind and the month its period ends. Notices about a report carry no period in brackets.
function reportOf(title){const m=/(사업|반기|분기)보고서\s*\((\d{4})\.(\d{2})\)/.exec(String(title??''));if(!m||+m[3]<1||+m[3]>12)return null;return {kind:{'사업':'annual','반기':'half','분기':'quarter'}[m[1]],end:`${m[2]}-${m[3]}`};}
// The periodic reports of a filing list, newest first, as the app keeps them: date and title.
const periodicReports=filings=>(Array.isArray(filings)?filings:[]).filter(f=>reportOf(f?.title)).slice(0,12).map(({date,title})=>({date,title}));
// Which two reports to read. yearEnd is null when no annual or half-year report shows it. An interim report's code follows from how far its month is past the fiscal year's end.
function chooseReports(periodic){
  const all=(Array.isArray(periodic)?periodic:[]).map(f=>{const r=reportOf(f?.title);return r&&{...r,filed:String(f.date??'')};}).filter(Boolean).sort((a,b)=>b.end.localeCompare(a.end)||b.filed.localeCompare(a.filed));
  const annual=all.find(r=>r.kind==='annual')??null,interim=all.find(r=>r.kind!=='annual'&&(!annual||r.end>annual.end))??null;
  const month=r=>Number(r.end.slice(5));const half=all.find(r=>r.kind==='half');const yearEnd=annual?month(annual):half?(month(half)+5)%12+1:12,known=annual||half?yearEnd:null;
  const code=interim&&({3:CODES.q1,6:CODES.half,9:CODES.q3})[(month(interim)-yearEnd+12)%12];
  return {annual:annual&&{end:annual.end,code:CODES.annual,filed:annual.filed,yearEnd:known},interim:interim&&{end:interim.end,code:code??null,filed:interim.filed,yearEnd:known}};
}
// '2026.01.01 ~ 2026.09.30' or '2026.09.30 현재' → its first and last month (from is null for a single date).
function span(text){const d=[...String(text??'').matchAll(/(\d{4})\D{1,3}(\d{1,2})\D{1,3}\d{1,2}/g)].map(m=>`${m[1]}-${m[2].padStart(2,'0')}`);return d.length?{from:d.length>1?d[0]:null,to:d.at(-1)}:null;}
const index=month=>Number(month.slice(0,4))*12+Number(month.slice(5));
const back=(month,years)=>`${Number(month.slice(0,4))-years}${month.slice(4)}`;
// The name of a period: 'FY2025', '2026 to Sep' (year to date), or its months when the fiscal year is not the calendar year.
// An interim period is named from the kind of report, never from the dates in the reply: some give the last three months
// there while the figures are the year to date.
const SPAN={[CODES.q1]:3,[CODES.half]:6,[CODES.q3]:9};
function label(end,code,months){const calendar=end.endsWith('-12');
  if(code===CODES.annual)return `FY${end.slice(0,4)}`+(calendar?'':` (to ${end})`)+(months!=null&&months!==12?` (${months} months)`:'');
  const start=index(end)-SPAN[code],from=`${Math.floor(start/12)}-${String(start%12+1).padStart(2,'0')}`;return !from.endsWith('-01')?`${from} to ${end}`:`${end.slice(0,4)} to ${MONTHS[Number(end.slice(5))-1]}`;}
// One reply → its periods, newest first. Consolidated rows (CFS) win; separate ones (OFS) are used when there are none.
function keyAccounts(list,{code,end,yearEnd=12}){
  const krw=list.filter(r=>!r?.currency||r.currency==='KRW');if(!krw.length)return {code:list.length?'NOT_REPORTED_IN_KRW':'NO_FINANCIAL_REPORT'};
  const name=text=>String(text??'').replace(/\s+/g,'').replace(/\(손실\)$/,'');
  // Two lines of one statement under the same name with different amounts: neither is taken, and the figure is named.
  const figures=r=>['thstrm','frmtrm','bfefrmtrm'].flatMap(c=>[r[c+'_amount'],r[c+'_add_amount']]);let unclear=new Set();
  const rowsOf=fs=>{unclear=new Set();return Object.fromEntries(ACCOUNTS.map(([field,sj,account,word])=>{const same=krw.filter(r=>r.fs_div===fs&&(r.sj_div===sj||(sj==='IS'&&r.sj_div==='CIS'))&&name(r.account_nm)===account),rows=same.filter(r=>r.sj_div===same[0].sj_div);
    if(rows.some(r=>JSON.stringify(figures(r).map(amount))!==JSON.stringify(figures(rows[0]).map(amount)))||(rows[0]&&figures(rows[0]).some(garbled))){unclear.add(word);if(rows.length>1)return [field,null];}
    return [field,rows[0]??null];}));};
  const any=rows=>Object.values(rows).some(r=>r&&amount(r.thstrm_amount)!=null);
  let basis='consolidated',rows=rowsOf('CFS');if(!any(rows)){basis='separate';rows=rowsOf('OFS');if(!any(rows))return {code:'NO_FINANCIAL_REPORT'};}
  const annual=code===CODES.annual,first=code===CODES.q1;const income=INCOME.map(f=>rows[f]).find(Boolean),balance=ACCOUNTS.filter(a=>a[1]==='BS').map(a=>rows[a[0]]).find(Boolean);
  const said=span(income?.thstrm_dt)??span(balance?.thstrm_dt);if(said?said.to!==end:yearEnd!==12)return {code:'DART_WRONG_PERIOD'};
  // Annual: this year, last year and the year before. Interim: only this year's balance and year to date (the reply's
  // earlier balance is the last year end, not a year earlier).
  const columns=annual?['thstrm','frmtrm','bfefrmtrm']:['thstrm'];
  // An interim income line has the three months alone (thstrm_amount) and the year to date (thstrm_add_amount). In a
  // first quarter they are the same. A missing year to date stays missing: three months are never shown as one.
  const flow=(row,column)=>row?annual?amount(row[column+'_amount']):amount(row[column+'_add_amount'])??(first?amount(row[column+'_amount']):null):null;
  const periods=columns.map((column,i)=>{
    const dates=span(income?.[column+'_dt']),to=dates?.to??back(end,i),values={};
    for(const [field,sj] of ACCOUNTS){const v=sj==='IS'?flow(rows[field],column):amount(rows[field]?.[column+'_amount']);if(v!=null)values[field]=v;}
    return {to,from:dates?.from??null,months:dates?.from?index(dates.to)-index(dates.from)+1:null,values};});
  const out=periods.filter(p=>Object.keys(p.values).length).map(p=>{
    const v=p.values,row={period:label(p.to,code,p.months),end:p.to,yearEnd:annual,...v},ratio=(a,b)=>a!=null&&b>0?round(a/b*100):null;
    const put=(key,value)=>{if(value!=null)row[key]=value;};
    put('operatingMarginPct',ratio(v.operatingProfitKRW,v.revenueKRW));put('netMarginPct',ratio(v.netIncomeKRW,v.revenueKRW));
    put('debtRatioPct',ratio(v.totalLiabilitiesKRW,v.equityKRW));put('currentRatioPct',ratio(v.currentAssetsKRW,v.currentLiabilitiesKRW));
    // Returns only for a full year of twelve months, on the year-end balance.
    if(annual&&(p.months==null||p.months===12)){put('roePct',ratio(v.netIncomeKRW,v.equityKRW));put('roaPct',ratio(v.netIncomeKRW,v.totalAssetsKRW));}
    // Growth against the same months a year earlier, from the same report; none from a loss or zero.
    const prior=annual?periods[periods.indexOf(p)+1]:{to:span(income?.frmtrm_dt)?.to??back(end,1),months:(s=>s?.from?index(s.to)-index(s.from)+1:null)(span(income?.frmtrm_dt)),values:Object.fromEntries(INCOME.map(f=>[f,flow(rows[f],'frmtrm')]))};
    if(prior&&prior.to===back(p.to,1)&&prior.months===p.months)for(const [field,key] of [['revenueKRW','revenueGrowthPct'],['operatingProfitKRW','operatingProfitGrowthPct'],['netIncomeKRW','netIncomeGrowthPct']])if(v[field]!=null&&prior.values[field]>0)put(key,round((v[field]/prior.values[field]-1)*100));
    if(annual&&prior&&prior.to===back(p.to,1))for(const [field,key] of [['equityKRW','equityGrowthPct'],['totalAssetsKRW','assetGrowthPct']])if(v[field]!=null&&prior.values[field]>0)put(key,round((v[field]/prior.values[field]-1)*100));
    if(!annual&&!first){const quarter=Object.fromEntries(INCOME.map(f=>[f,amount(rows[f]?.thstrm_amount)]).filter(([,x])=>x!=null));if(Object.keys(quarter).length)row.quarter=quarter;}
    return row;});
  if(!out.length)return {code:'NO_FINANCIAL_REPORT'};
  const receipt=/^(\d{4})(\d{2})(\d{2})\d{6}$/.exec(String((income??balance).rcept_no??''));
  return {basis,...(unclear.size?{unreadable:[...unclear]}:{}),periods:out,report:{period:out[0].period,filedDate:receipt?`${receipt[1]}-${receipt[2]}-${receipt[3]}`:null,basis}};
}
const CONFIRMED=new Set(['NO_FINANCIAL_REPORT','NOT_REPORTED_IN_KRW']);
const plain=text=>String(text??'').replace(/\s+/g,'');
// The full statements of the annual report → its three years' further figures, newest first. The reply has no dates, so its
// total assets must be the key accounts' own. A line is read by its standard account id; nothing is taken for another.
function fullAccounts(list,base){
  const rows=list.filter(r=>!r?.currency||r.currency==='KRW').map(r=>({...r,id:String(r.account_id??'').replace(/^ifrs_/,'ifrs-full_')}));if(!rows.length)return {code:list.length?'NOT_REPORTED_IN_KRW':'NO_FINANCIAL_REPORT'};
  const at=(row,i)=>amount(row?.[['thstrm','frmtrm','bfefrmtrm'][i]+'_amount']),unclear=new Set(),IS=['IS','CIS'],BS=['BS'];
  // Two lines under one id with different amounts, or an amount that is not a number: not taken, and the figure is named.
  const three=r=>[0,1,2].map(i=>at(r,i)),odd=r=>['thstrm','frmtrm','bfefrmtrm'].some(c=>garbled(r[c+'_amount']));
  const one=(same,word)=>{if(same.some(r=>odd(r)||String(three(r))!==String(three(same[0])))){unclear.add(word);if(same.length>1)return null;}return same[0]??null;};
  const all=(sj,id)=>{const same=rows.filter(r=>sj.includes(r.sj_div)&&r.id===id);return same.filter(r=>r.sj_div===same[0].sj_div);},find=(sj,id,word)=>one(all(sj,id),word);
  const assets=at(find(BS,'ifrs-full_Assets','total assets'),0);if(assets==null||base.totalAssetsKRW==null)return {code:'DART_INVALID_RESPONSE'};
  // Within 0.01%: the two replies may round differently; another year's total is not that close.
  if(Math.abs(assets-base.totalAssetsKRW)>Math.abs(base.totalAssetsKRW)*1e-4)return {code:'DART_WRONG_PERIOD'};
  const EQUITY='ifrs-full_EquityAttributableToOwnersOfParent',owners=find(BS,EQUITY,'BPS'),split=all(BS,EQUITY).length+all(BS,'ifrs-full_NoncontrollingInterests').length>0,gross=find(IS,'ifrs-full_GrossProfit','gross profit'),stock=find(BS,'ifrs-full_Inventories','quick ratio');
  const basic=one(all(IS,'ifrs-full_BasicEarningsLossPerShare').filter(r=>!plain(r.account_nm).includes('우선주')),'EPS');
  // Depreciation and amortisation: their own lines under the standard ids, or one line for both. One of the two alone is
  // not enough. A further line without a standard id (right-of-use assets, say) may be on top of them or already in them:
  // not guessed, no figure.
  const cash=rows.filter(r=>r.sj_div==='CF'),ids=name=>cash.filter(r=>['ifrs-full_','dart_'].some(p=>r.id===p+name));
  const dep=ids('AdjustmentsForDepreciationExpense'),amo=ids('AdjustmentsForAmortisationExpense'),both=ids('AdjustmentsForDepreciationAndAmortisationExpense');
  const further=cash.some(r=>!/^(ifrs-full|dart)_/.test(r.id)&&/감가상각|(사용권자산|투자부동산|유형자산|무형자산|리스자산)의?상각/.test(plain(r.account_nm)));
  // The same id twice may be one line given twice or two parts of a sum: not guessed.
  const lines=further||[dep,amo,both].some(g=>g.length>1)?[]:dep.length&&amo.length?[...dep,...amo]:both.length&&!dep.length&&!amo.length?both:[];
  const years=[0,1,2].map(i=>{const out={},put=(k,v)=>{if(v!=null)out[k]=v;};put('ownersEquityKRW',at(owners,i));if(!split)out.ownersAll=true;put('grossProfitKRW',at(gross,i));put('inventoriesKRW',at(stock,i));put('eps',at(basic,i));
    const v=lines.map(r=>at(r,i));if(v.length&&!lines.some(odd)&&[dep,amo,both].every(g=>!g.length||g.some(r=>at(r,i)!=null))&&v.every(x=>x==null||x>=0))put('depreciationAmortisationKRW',v.reduce((a,b)=>a+(b??0),0));return out;});
  return {years,...(unclear.size?{unreadable:[...unclear]}:{})};
}
// Shares outstanding at the report date: issued without treasury shares, all classes (the total row, or the classes' sum).
function shareCount(list,end){
  const rows=list.filter(r=>r&&!/비고/.test(plain(r.se)));if(rows.some(r=>span(r.stlm_dt)?.to!==end))return {code:'DART_WRONG_PERIOD'};
  const of=r=>{const issued=amount(r.istc_totqy),out=amount(r.distb_stock_co);if(!(issued>0))return null;const net=issued-(amount(r.tesstk_co)??0);return out==null||out===net?net:NaN;};
  const total=rows.find(r=>/^(합계|총계|계)$/.test(plain(r.se))),each=total?[of(total)]:rows.map(of).filter(v=>v!=null),shares=each.reduce((a,b)=>a+(b??NaN),0);
  return each.length&&shares>0?{shares}:{code:each.length?'DART_INVALID_RESPONSE':'NO_FINANCIAL_REPORT'};
}
// One reply's rows, or the code that says why there are none.
async function rowsOf(call,path,params){
  let body;try{body=await (await call(path,params)).json();}catch{return {code:'DART_UNAVAILABLE'};}
  if(body?.status==='013')return {code:'NO_FINANCIAL_REPORT'};if(body?.status!=='000')return {code:body?.status==='020'?'DART_RATE_LIMITED':'DART_UNAVAILABLE'};
  return Array.isArray(body.list)?{list:body.list}:{code:'DART_INVALID_RESPONSE'};
}
// The statements of one company: {periods, basis, reports, definitions, notAvailable?, missing?, pending?, parts},
// {status:'unavailable', reason} when its filings hold none, or a thrown code when OpenDART could not be read. Never an
// answer without a period. previous is the app's kept answer: its parts are used again while their report is the newest.
async function financialStatements(call,corp,periodic,previous=null){
  const chosen=chooseReports(periodic),kept=previous?.version===2?previous.parts??{}:{},parts={shares:{}},missing=[];let reads=0;
  // OpenDART's business year is the calendar year the report's period ends in, for interim reports too (seen for a year
  // that ends in March); the reply's own dates are checked against it.
  const ask=(path,report,more={})=>{reads++;return rowsOf(call,path,{corp_code:corp,bsns_year:report.end.slice(0,4),reprt_code:report.code,...more});};
  const id=r=>[r.end,r.code,r.filed].join('|'),fail=(part,code)=>missing.push({part,code});
  for(const part of ['interim','annual']){const r=chosen[part];if(!r)continue;if(kept[part]?.id===id(r)){parts[part]=kept[part];continue;}
    if(!r.code){fail(part,'DART_WRONG_PERIOD');continue;}
    const got=await ask('fnlttSinglAcnt.json',r),found=got.list?keyAccounts(got.list,r):got;
    // Only seen for one company whose year does not end in December, so nothing there is not proof that there is none;
    // nor is it when the year's end is not known.
    const read=r.yearEnd!==12&&found.code==='NO_FINANCIAL_REPORT'?{code:'DART_NO_REPORT_FOUND'}:found;if(read.code)fail(part,read.code);else parts[part]={id:id(r),...read};}
  if(!parts.interim&&!parts.annual){const failed=missing.find(m=>!CONFIRMED.has(m.code));if(failed?.code==='DART_NO_REPORT_FOUND'&&missing.every(m=>m.code===failed.code||CONFIRMED.has(m.code)))return {status:'unavailable',reason:failed.code};if(failed)throw new Error(failed.code);return {status:'unavailable',reason:missing[0]?.code??'NO_FINANCIAL_REPORT'};}
  const absent=new Map(),pending=[];let years=[];
  if(parts.annual){const a=parts.annual,r=chosen.annual;years=a.periods.map(p=>({...p}));
    if(kept.full?.id===a.id)parts.full=kept.full;
    else{const got=await ask('fnlttSinglAcntAll.json',r,{fs_div:a.basis==='consolidated'?'CFS':'OFS'}),read=got.list?fullAccounts(got.list,a.periods.find(p=>p.end===r.end)??{}):got;if(!read.code)parts.full={id:a.id,...read};else if(!CONFIRMED.has(read.code))fail('full statements',read.code);}
    // The newest year's count first, then the older years' as the reads allow; an old year's count does not change.
    for(const p of years){const old=kept.shares?.[p.end],latest=p.end===r.end;if(old&&(!latest||old.id===a.id)){parts.shares[p.end]=old;continue;}
      if(reads>=READS){pending.push(p.period);continue;}
      const got=await ask('stockTotqySttus.json',{end:p.end,code:CODES.annual}),read=got.list?shareCount(got.list,p.end):got;
      if(!read.code)parts.shares[p.end]={id:a.id,shares:read.shares};else if(!CONFIRMED.has(read.code))fail('share count '+p.period,read.code);else if(!latest)parts.shares[p.end]={id:a.id,shares:null};}
    for(const p of years){const x=parts.full?.years[Number(r.end.slice(0,4))-Number(p.end.slice(0,4))]??{},shares=parts.shares[p.end]?.shares,put=(k,v)=>{if(v!=null&&Number.isFinite(v))p[k]=v;},pct=(a,b)=>a!=null&&b>0?round(a/b*100):null;
      put('eps',x.eps);put('grossProfitKRW',x.grossProfitKRW);put('grossMarginPct',pct(x.grossProfitKRW,p.revenueKRW));
      if(x.inventoriesKRW!=null&&p.currentAssetsKRW!=null)put('quickRatioPct',pct(p.currentAssetsKRW-x.inventoriesKRW,p.currentLiabilitiesKRW));
      // A bank or insurer has no revenue line; its operating profit plus depreciation is not an EBITDA.
      if(x.depreciationAmortisationKRW!=null&&p.operatingProfitKRW!=null&&p.revenueKRW!=null)put('ebitdaKRW',p.operatingProfitKRW+x.depreciationAmortisationKRW);
      const owners=x.ownersEquityKRW??(x.ownersAll||a.basis==='separate'?p.equityKRW:null);
      if(shares>0){if(owners>0)put('bps',Math.round(owners/shares));else if(owners!=null)p.bpsNote='negative equity';if(p.revenueKRW!=null)put('sps',Math.round(p.revenueKRW/shares));}}
    for(const [field,name] of FURTHER)if(!years.some(p=>p[field]!=null||p[field+'Note']))absent.set(name,field);}
  const unreadable=[...new Set([parts.interim,parts.annual,parts.full].flatMap(x=>x?.unreadable??[]))];for(const w of unreadable)absent.delete(w);
  const read=['interim','annual'].filter(k=>parts[k]).map(k=>({part:k,...parts[k]})),periods=[...(parts.interim?.periods??[]).map(p=>({...p})),...years];
  for(const [field,,,name] of ACCOUNTS)if(!periods.some(p=>p[field]!=null)&&!unreadable.includes(name))absent.set(name,field);
  if(!parts.annual)for(const [field,name] of FURTHER)absent.set(name,field);
  const definitions=Object.fromEntries(Object.entries(DEFINITIONS).filter(([k])=>periods.some(p=>p[k]!=null)));
  if(definitions.bps&&!parts.full?.years.some(y=>y.ownersEquityKRW!=null))definitions.bps=definitions.bps.replace("equity of the parent's owners",parts.annual.basis==='separate'?'total equity (separate statements)':'total equity (no minority interest filed)');
  return {version:2,source:'OpenDART periodic reports',basis:read.every(r=>r.basis===read[0].basis)?read[0].basis:read.map(r=>`${r.part} ${r.basis}`).join(', '),periods,reports:read.map(r=>r.report),definitions,
    ...(missing.length?{missing}:{}),...(unreadable.length?{unreadable}:{}),...(pending.length?{pending:`Share counts of ${pending.join(', ')} are read at the next refresh; BPS and SPS of those years follow.`}:{}),
    ...(absent.size?{notAvailable:{fields:[...absent.keys()],note:missing.length?'Not filed as separate lines by this company, or in a part that could not be read (see missing).':'Not filed as separate lines by this company.',...(absent.has('EBITDA')?{ebitda:"Needs one depreciation and one amortisation line (or one for both) in the cash-flow statement and no further such line; the vendor's EBITDA is in section estimates."}:{})}}:{}),
    units:'KRW amounts; ratios in %. Figures named in definitions are computed by the app, the others are as filed. Interim income is year to date; quarter is the last three months alone. Net income and equity include minority interests when consolidated.',parts};
}
module.exports={financialStatements,keyAccounts,fullAccounts,shareCount,chooseReports,periodicReports,reportOf,READS,DEFINITIONS,CONFIRMED};
