// Korean financial statements from OpenDART (KIS ended its own service on 2026-11-11), the figures the app computes from
// them, the valuation history, and what a section that could not be read says. Every figure here is invented.
const test=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs');const path=require('node:path');const {DatabaseSync}=require('node:sqlite');
const F=require('../electron/dart-financials.cjs');const dart=require('../electron/dart.cjs');const insights=require('../electron/kis-insights.cjs');
const {ResearchService}=require('../electron/research-service.cjs');const W=require('../electron/worker-codes.cjs');const ER=require('../electron/provider-error-reply.cjs');
const T=n=>n==null?'-':(n*1e8).toLocaleString('en-US');
// Rows as OpenDART gives them (field names from its guide; names, sign and commas from published replies).
const row=(fs_div,sj_div,account_nm,over)=>({rcept_no:'20260316000001',bsns_year:'2025',stock_code:'005930',reprt_code:'11011',account_nm,fs_div,sj_div,currency:'KRW',...over});
const annualRows=(fs='CFS',{receipt='20260316000001',bank=false,currency='KRW',end='2025',month='12',from='01'}={})=>{const y=Number(end),start=n=>from==='01'?y-n:y-n-1,last=month==='12'?'31':'30';
  const bs=(name,a,b,c)=>row(fs,'BS',name,{rcept_no:receipt,currency,thstrm_dt:`${y}.${month}.${last} 현재`,thstrm_amount:T(a),frmtrm_dt:`${y-1}.${month}.${last} 현재`,frmtrm_amount:T(b),bfefrmtrm_dt:`${y-2}.${month}.${last} 현재`,bfefrmtrm_amount:T(c)});
  const is=(name,a,b,c)=>({...bs(name,a,b,c),sj_div:'IS',thstrm_dt:`${start(0)}.${from}.01 ~ ${y}.${month}.${last}`,frmtrm_dt:`${start(1)}.${from}.01 ~ ${y-1}.${month}.${last}`,bfefrmtrm_dt:`${start(2)}.${from}.01 ~ ${y-2}.${month}.${last}`});
  return [...(bank?[]:[bs('유동자산',300,280,260)]),bs('자산총계',1000,900,800),...(bank?[]:[bs('유동부채',150,140,130)]),bs('부채총계',400,380,360),bs('자본금',50,50,50),bs('자본총계',600,520,440),
    ...(bank?[is('순이자손익',77,70,60)]:[is('매출액',2000,1600,1700)]),is(bank?'영업이익(손실)':'영업이익',200,-40,100),is('법인세차감전 순이익',190,-30,90),is('당기순이익(손실)',120,-24,60),is('총포괄손익',125,-20,61)];};
const q3Rows=(fs='CFS',{first=false,ytd=true}={})=>{const to=first?'2026.03.31':'2026.09.30',was=first?'2025.03.31':'2025.09.30',base={rcept_no:'20261116000002',bsns_year:'2026',reprt_code:first?'11013':'11014'};
  const bs=(name,a,b)=>row(fs,'BS',name,{...base,thstrm_dt:`${to} 현재`,thstrm_amount:T(a),frmtrm_dt:'2025.12.31 현재',frmtrm_amount:T(b)});
  const is=(name,q,y,pq,py)=>row(fs,'IS',name,{...base,thstrm_dt:`2026.01.01 ~ ${to}`,thstrm_amount:T(q),thstrm_add_amount:ytd?T(y):'',frmtrm_dt:`2025.01.01 ~ ${was}`,frmtrm_amount:T(pq),frmtrm_add_amount:ytd?T(py):''});
  return [bs('유동자산',330,300),bs('자산총계',1100,1000),bs('유동부채',165,150),bs('부채총계',440,400),bs('자본총계',660,600),is('매출액',600,first?600:1800,500,first?500:1500),is('영업이익',75,first?75:216,60,first?60:180),is('당기순이익(손실)',-5,first?-5:90,40,first?40:100)];};
const periodic=[{date:'2026-11-16',title:'분기보고서 (2026.09)'},{date:'2026-08-14',title:'반기보고서 (2026.06)'},{date:'2026-05-15',title:'분기보고서 (2026.03)'},{date:'2026-04-02',title:'[기재정정]사업보고서 (2025.12)'},{date:'2026-03-16',title:'사업보고서 (2025.12)'}];
// full: the annual report's full statements; shares: outstanding shares by year (or a whole reply). Neither: no data (013).
const caller=(answers,{full,shares}={})=>{const asked=[];const call=async(path,params)=>{asked.push([path,params.bsns_year,params.reprt_code,...(params.fs_div?[params.fs_div]:[])]);const a=path==='fnlttSinglAcntAll.json'?full??{status:'013'}:path==='stockTotqySttus.json'?(x=>x==null?{status:'013'}:typeof x==='number'?shareRows(params.bsns_year,x):x)(shares?.[params.bsns_year]):answers[params.reprt_code];if(a instanceof Error)throw a;return {json:async()=>a};};return {call,asked};};
const N=n=>n==null?'-':n.toLocaleString('en-US');
const shareRows=(year,out,{treasury=0,preferred=null,total=true,end=`${year}-12-31`}={})=>{const one=(se,n,t)=>({se,stlm_dt:end,istc_totqy:N(n==null?null:n+t),tesstk_co:N(t||null),distb_stock_co:N(n)});return {status:'000',list:[one('보통주',out-(preferred??0),treasury),one('우선주',preferred,0),...(total?[one('합계',out,treasury)]:[]),{se:'비고',istc_totqy:'-',stlm_dt:end}]};};
// The full statements of the same annual report: ids and names as published replies have them, figures invented.
const fullRows=({drop=[],assets=[1000,900,800],extra=[]}={})=>({status:'000',list:[['BS','ifrs-full_Assets','자산총계',assets],['BS','ifrs-full_Inventories','재고자산',[60,56,52]],['BS','ifrs-full_EquityAttributableToOwnersOfParent','지배기업의 소유주에게 귀속되는 자본',[540,480,420]],['BS','ifrs-full_NoncontrollingInterests','비지배지분',[60,40,20]],
  ['IS','ifrs-full_GrossProfit','매출총이익',[500,300,400]],['CF','ifrs-full_AdjustmentsForDepreciationExpense','감가상각비',[30,28,26]],['CF','dart_AdjustmentsForAmortisationExpense','무형자산상각비',[10,8,6]],['CF','dart_AdjustmentsForBadDebtExpenses','대손상각비',[7,7,7]],...extra]
  .filter(r=>!drop.includes(r[1])).map(([sj_div,account_id,account_nm,v])=>({sj_div,account_id,account_nm,currency:'KRW',thstrm_amount:T(v[0]),frmtrm_amount:T(v[1]),bfefrmtrm_amount:T(v[2])})).concat([['ifrs-full_BasicEarningsLossPerShare','기본우선주당이익',9999],['ifrs-full_BasicEarningsLossPerShare','기본주당이익(손실)',2100]].map(([account_id,account_nm,v])=>({sj_div:'IS',account_id,account_nm,currency:'KRW',thstrm_amount:N(v),frmtrm_amount:'-400',bfefrmtrm_amount:'1,000'})))});
const ok=list=>({status:'000',message:'정상',list}),read=(answers,list=periodic,more={},previous=null)=>{const c=caller(answers,more);return F.financialStatements(c.call,'00126380',list,previous).then(r=>({r,asked:c.asked}),e=>({e,asked:c.asked}));};

test('the annual report and the newest interim report: two reads, periods newest first, derived only from the same report',async()=>{
  const {r,asked}=await read({11011:ok(annualRows()),11014:ok(q3Rows())});
  assert.deepEqual(asked,[['fnlttSinglAcnt.json','2026','11014'],['fnlttSinglAcnt.json','2025','11011'],['fnlttSinglAcntAll.json','2025','11011','CFS'],['stockTotqySttus.json','2025','11011']],'four reads, chosen from the filing list');
  assert.deepEqual(r.periods.map(p=>[p.period,p.yearEnd]),[['2026 to Sep',false],['FY2025',true],['FY2024',true],['FY2023',true]]);
  const [q,y,y1,y2]=r.periods;
  assert.equal(q.revenueKRW,1800e8,'year to date');assert.deepEqual(q.quarter,{revenueKRW:600e8,operatingProfitKRW:75e8,netIncomeKRW:-5e8},'the three months alone');
  assert.equal(q.revenueGrowthPct,20);assert.equal(q.operatingProfitGrowthPct,20);assert.equal(q.netIncomeGrowthPct,-10);assert.equal(q.operatingMarginPct,12);assert.equal(q.roePct,undefined,'no ROE for part of a year');assert.equal(q.debtRatioPct,66.7);assert.equal(q.currentRatioPct,200);
  assert.equal(y.operatingMarginPct,10);assert.equal(y.netMarginPct,6);assert.equal(y.roePct,20);assert.equal(y.roaPct,12);assert.equal(y.debtRatioPct,66.7);assert.equal(y.revenueGrowthPct,25);
  assert.equal(y.operatingProfitGrowthPct,undefined,'no growth from a loss');assert.equal(y1.operatingProfitKRW,-40e8,'a loss keeps its sign');assert.equal(y1.operatingProfitGrowthPct,-140);assert.equal(y2.revenueGrowthPct,undefined,'nothing earlier in the report');
  assert.equal(r.basis,'consolidated');assert.deepEqual(r.reports,[{period:'2026 to Sep',filedDate:'2026-11-16',basis:'consolidated'},{period:'FY2025',filedDate:'2026-03-16',basis:'consolidated'}]);
  assert.equal(r.missing,undefined);assert.deepEqual(r.notAvailable.fields,['gross profit','quick ratio','EBITDA','BPS','SPS'],'neither the full statements nor the share count: named, never made up');
  for(const p of r.periods)for(const gone of ['bps','sps','evToEbitda','ebitdaKRW'])assert.equal(p[gone],undefined);assert.equal(y.equityGrowthPct,15.4);assert.equal(y.assetGrowthPct,11.1);
});
test('annual only, separate statements only, and a first quarter',async()=>{
  const a=await read({11011:ok(annualRows())},periodic.slice(3));assert.deepEqual(a.asked.map(x=>x[0]+x[1]),['fnlttSinglAcnt.json2025','fnlttSinglAcntAll.json2025','stockTotqySttus.json2025','stockTotqySttus.json2024'],'no interim report filed since');assert.equal(a.r.periods[0].period,'FY2025');
  const o=await read({11011:ok(annualRows('OFS')),11014:ok(q3Rows())});assert.equal(o.r.basis,'interim consolidated, annual separate','a mix is said');assert.equal((await read({11011:ok(annualRows('OFS'))},periodic.slice(3))).r.basis,'separate');
  const both=await read({11011:ok([...annualRows('OFS').map(r=>({...r,thstrm_amount:'1'})),...annualRows('CFS')])},periodic.slice(3));assert.equal(both.r.basis,'consolidated');assert.equal(both.r.periods[0].revenueKRW,2000e8,'consolidated rows win');
  const q1=await read({11013:ok(q3Rows('CFS',{first:true,ytd:false}))},periodic.slice(2,3));assert.equal(q1.r.periods[0].period,'2026 to Mar');assert.equal(q1.r.periods[0].revenueKRW,600e8,'in a first quarter the three months are the year to date');assert.equal(q1.r.periods[0].quarter,undefined);
});
test('three months are never shown as the year to date',async()=>{
  const {r}=await read({11014:ok(q3Rows('CFS',{ytd:false}))},periodic.slice(0,1));const q=r.periods[0];assert.equal(q.revenueKRW,undefined);assert.equal(q.operatingMarginPct,undefined);assert.equal(q.quarter.revenueKRW,600e8);assert.equal(q.equityKRW,660e8);assert.ok(['revenue','operating profit','net income'].every(x=>r.notAvailable.fields.includes(x)));
});
test('a bank: lines it does not report are absent and named; its own lines are not taken for them',async()=>{
  const {r}=await read({11011:ok(annualRows('CFS',{bank:true}))},periodic.slice(3),{full:fullRows({drop:['ifrs-full_GrossProfit','ifrs-full_Inventories']}),shares:{2025:27e5}});const y=r.periods[0];
  assert.equal(y.revenueKRW,undefined);assert.equal(y.currentRatioPct,undefined);assert.equal(y.operatingMarginPct,undefined);assert.equal(y.operatingProfitKRW,200e8,'영업이익(손실) is operating profit');assert.equal(y.roePct,20);
  assert.deepEqual(r.notAvailable.fields,['gross profit','quick ratio','EBITDA','SPS','revenue','current assets','current liabilities']);assert.equal(y.bps,20000,'book value is there for a bank too');assert.equal(r.definitions.sps,undefined);
});
test('another fiscal year end, another currency, and a reply for another period',async()=>{
  const march=[{date:'2026-11-13',title:'반기보고서 (2026.09)'},{date:'2026-06-20',title:'사업보고서 (2026.03)'}];const c=F.chooseReports(march);assert.deepEqual(c,{annual:{end:'2026-03',code:'11011',yearEnd:3,filed:'2026-06-20'},interim:{end:'2026-09',code:'11012',yearEnd:3,filed:'2026-11-13'}});
  assert.equal(F.chooseReports([{title:'분기보고서 (2026.12)'},{title:'사업보고서 (2026.03)'}]).interim.code,'11014','the third quarter of a year ending in March');
  const m=await read({11011:ok(annualRows('CFS',{end:'2026',month:'03',from:'04'}))},march.slice(1));assert.equal(m.r.periods[0].period,'FY2026 (to 2026-03)');assert.equal(m.r.periods[0].roePct,20);assert.equal(m.asked[0][1],'2026','the year the period ends in');
  assert.deepEqual((await read({11011:ok(annualRows('CFS',{currency:'USD'}))},periodic.slice(3))).r,{status:'unavailable',reason:'NOT_REPORTED_IN_KRW'},'dollars are never labelled won');
  assert.equal((await read({11011:ok(annualRows('CFS',{end:'2024'}))},periodic.slice(3))).e.message,'DART_WRONG_PERIOD');
  assert.equal(F.reportOf('사업보고서제출기한연장신고서 (2025.12)'),null);assert.deepEqual(F.chooseReports([]),{annual:null,interim:null});
});
test('an interim period is named from the kind of report, whatever dates the reply gives',async()=>{
  const threeMonths=q3Rows().map(r=>r.sj_div==='IS'?{...r,thstrm_dt:'2026.07.01 ~ 2026.09.30',frmtrm_dt:'2025.07.01 ~ 2025.09.30'}:r);const q=(await read({11011:ok(annualRows()),11014:ok(threeMonths)})).r.periods[0];
  assert.equal(q.period,'2026 to Sep');assert.equal(q.revenueKRW,1800e8);assert.equal(q.quarter.revenueKRW,600e8);assert.equal(q.revenueGrowthPct,20);
  const march=[{date:'2027-02-12',title:'분기보고서 (2026.12)'},{date:'2026-06-20',title:'사업보고서 (2026.03)'}],rows=q3Rows().map(r=>({...r,thstrm_dt:r.thstrm_dt.replace('2026.09.30','2026.12.31').replace('2026.01.01','2026.10.01')}));
  const m=(await read({11011:ok(annualRows('CFS',{end:'2026',month:'03',from:'04'})),11014:ok(rows)},march)).r;assert.deepEqual(m.periods.slice(0,2).map(p=>p.period),['2026-04 to 2026-12','FY2026 (to 2026-03)']);
  const short=annualRows().map(r=>r.sj_div==='IS'?{...r,thstrm_dt:'2025.04.01 ~ 2025.12.31'}:r);const s=(await read({11011:ok(short)},periodic.slice(3))).r.periods[0];assert.equal(s.period,'FY2025 (9 months)');assert.equal(s.roePct,undefined);assert.equal(s.revenueGrowthPct,undefined,'nine months are not compared with twelve');
});
test('a fiscal year not ending in December: asked under the year the period ends in; finding nothing is not proof',async()=>{
  const list=[{date:'2026-11-13',title:'반기보고서 (2026.09)'},{date:'2026-06-20',title:'사업보고서 (2026.03)'}],rows=annualRows('CFS',{end:'2026',month:'03',from:'04'}),half=q3Rows().map(r=>({...r,thstrm_dt:'2026.09.30 현재'}));
  const a=await read({11011:ok(rows),11012:ok(half)},list);assert.deepEqual(a.asked.slice(0,2),[['fnlttSinglAcnt.json','2026','11012'],['fnlttSinglAcnt.json','2026','11011']]);assert.deepEqual(a.r.periods.slice(0,2).map(p=>p.period),['2026-04 to 2026-09','FY2026 (to 2026-03)']);
  const none=await read({11011:{status:'013'},11012:{status:'013'}},list);assert.deepEqual(none.r,{status:'unavailable',reason:'DART_NO_REPORT_FOUND'});assert.equal(none.asked.length,2);assert.ok(!require('../electron/waits.cjs').CONFIRMED.has('DART_NO_REPORT_FOUND'));
  assert.equal((await read({11011:{status:'013'}},periodic.slice(3))).r.reason,'NO_FINANCIAL_REPORT','a December year is a confirmed absence');
  const undated=await read({11011:ok(rows.map(({thstrm_dt,...r})=>r))},list.slice(1));assert.equal(undated.e.message,'DART_WRONG_PERIOD','no date to check: not taken');
});
test('accounting negatives are read; an unclear line is left out and named, never picked',async()=>{
  const change=(name,over)=>annualRows().map(r=>r.account_nm===name?{...r,...over}:r),one=async list=>(await read({11011:ok(list)},periodic.slice(3))).r;
  for(const text of ['(4,000,000,000)','-4,000,000,000','△4,000,000,000','( 4,000,000,000 )'])assert.equal((await one(change('영업이익',{thstrm_amount:text}))).periods[0].operatingProfitKRW,-40e8,text);
  const bad=await one(change('영업이익',{thstrm_amount:'해당없음'}));assert.equal(bad.periods[0].operatingProfitKRW,undefined);assert.equal(bad.periods[1].operatingProfitKRW,-40e8,'the other years are clear');assert.deepEqual(bad.unreadable,['operating profit']);
  const two=await one([...annualRows(),row('CFS','IS','당기순이익',{thstrm_dt:'2025.01.01 ~ 2025.12.31',thstrm_amount:T(80)})]);assert.equal(two.periods[0].netIncomeKRW,undefined);assert.equal(two.periods[0].roePct,undefined);assert.deepEqual(two.unreadable,['net income']);
  const same=await one([...annualRows(),...annualRows()]);assert.equal(same.periods[0].netIncomeKRW,120e8,'the same line twice is one line');assert.equal(same.unreadable,undefined);
});
test('refusals: no data is said as such, a limit or outage keeps its code, and one failed report never hides the other',async()=>{
  const only=periodic.slice(3);
  assert.deepEqual((await read({11011:{status:'013'}},only)).r,{status:'unavailable',reason:'NO_FINANCIAL_REPORT'});assert.deepEqual((await read({},[])).r,{status:'unavailable',reason:'NO_FINANCIAL_REPORT'});
  for(const [answer,code] of [[{status:'020'},'DART_RATE_LIMITED'],[{status:'800'},'DART_UNAVAILABLE'],[{status:'000'},'DART_INVALID_RESPONSE'],[new Error('DART_UNAVAILABLE'),'DART_UNAVAILABLE'],[new TypeError('fetch failed'),'DART_UNAVAILABLE']])assert.equal((await read({11011:answer},only)).e.message,code);
  assert.deepEqual((await read({11011:ok([])},only)).r,{status:'unavailable',reason:'NO_FINANCIAL_REPORT'},'never an answer without periods');
  const a=await read({11011:ok(annualRows()),11014:{status:'020'}});assert.equal(a.r.periods.length,3);assert.deepEqual(a.r.missing,[{part:'interim',code:'DART_RATE_LIMITED'}]);
  const b=await read({11011:new Error('x'),11014:ok(q3Rows())});assert.equal(b.r.periods.length,1);assert.deepEqual(b.r.missing,[{part:'annual',code:'DART_UNAVAILABLE'}]);
  assert.equal((await read({11011:{status:'013'},11014:{status:'020'}})).e.message,'DART_RATE_LIMITED','a temporary failure is not a confirmed absence');
});
test('the filing list keeps the periodic reports even when 40 newer filings push them out, and EPS without a dividend',async()=>{
  const list=(type,n)=>Array.from({length:n},(_,i)=>({rcept_no:`202611${String(10+i%18)}${String(i).padStart(6,'0')}`,rcept_dt:`202611${10+i%18}`,report_nm:'단일판매ㆍ공급계약체결'}));const asked=[];
  const fetcher=async url=>{const u=new URL(url),p=u.pathname.split('/').at(-1),q=u.searchParams;asked.push(p+':'+(q.get('pblntf_ty')??''));if(p==='list.json'&&q.get('pblntf_ty')==='A')assert.equal(q.get('bgn_de'),'20250627');
    const body=p==='list.json'?{status:'000',list:q.get('pblntf_ty')==='A'?[{rcept_no:'20260316000001',rcept_dt:'20260316',report_nm:'사업보고서 (2025.12)'},{rcept_no:'20250814000001',rcept_dt:'20250814',report_nm:'반기보고서 (2025.06)'}]:q.get('pblntf_ty')==='I'?list('I',60):[]}
      :{status:'000',list:[{se:'(연결)주당순이익(원)',stlm_dt:'2025-12-31',thstrm:'1,250',frmtrm:'-310',lwfr:'900'}]};return {ok:true,json:async()=>body};};
  const r=await dart.companyFilings(fetcher,'k'.repeat(12),'005930','2026-12-29',{corps:new Map([['005930','00126380']]),corpsAt:Date.now()});
  assert.equal(r.version,3);assert.equal(r.filings.length,40);assert.ok(!r.filings.some(f=>f.kind==='periodic'));assert.deepEqual(r.periodic.map(p=>p.title),['사업보고서 (2025.12)','반기보고서 (2025.06)']);
  assert.deepEqual(r.dividends.years,[]);assert.deepEqual(r.dividends.epsYears,[{year:'2025',eps:1250},{year:'2024',eps:-310},{year:'2023',eps:900}]);
});
let traded=null;const monthly=[...Array.from({length:12},(_,i)=>({stck_bsop_date:`2026${String(12-i).padStart(2,'0')}28`,stck_clpr:'24000'})),{stck_bsop_date:'20251230',stck_clpr:'20000'},{stck_bsop_date:'20241230',stck_clpr:'15000'},{stck_bsop_date:'20231228',stck_clpr:'9000'},{stck_bsop_date:'20221229',stck_clpr:'8000'}];
const DART={version:3,preliminary:null,filings:[],periodic,earnings:null,dividends:{fiscalYearEnd:'2025-12-31',years:[],epsYears:[{year:'2025',eps:2000},{year:'2024',eps:1000},{year:'2023',eps:-500}]}};
traded=monthly;
const STATEMENTS=async()=>(await read({11011:ok(annualRows()),11014:ok(q3Rows())})).r;
function service({dartAnswer=DART,statements=STATEMENTS,dartReady=true,estimates={years:['2022-12','2025-12','2026-12E'],eps:[800,2050,2500]},type='stock',kis={}}={}){
  let now=Date.parse('2026-12-29T03:00:00Z');const calls=[];const s=new ResearchService({db:new DatabaseSync(':memory:'),master:{get:symbol=>({name:symbol,market:symbol.includes(':')?'NASD':'KOSPI',type,sector:'0013'}),status:()=>({total:1}),peers:()=>[]},
    kis:async(op,{section})=>{calls.push(section);if(section in kis){if(kis[section] instanceof Error)throw kis[section];return kis[section];}if(section==='overview')return {price:24000,per:12,pbr:1.5,bps:16000};if(section==='estimates')return estimates;if(section==='valuation')return insights.fetchSection({quotation:async(_p,_t,q)=>({output2:q.FID_ORG_ADJ_PRC==='1'?traded:monthly})},'005930','valuation','2026-12-29');if(section==='analysts')return {medianTarget:30000,brokerages:4};throw new Error('REQUEST_FAILED');},
    provider:async(op,payload)=>{calls.push(op);if(op==='dart-financials'){calls.payload=payload;return statements(payload);}if(dartAnswer instanceof Error)throw dartAnswer;return dartAnswer;},dartReady:()=>dartReady,clock:()=>now});
  return {s,calls,advance:ms=>{now+=ms;}};
}
test('the financials section: chosen from the filing list, EPS from the dividend table, kept a day or an hour, old KIS rows dropped',async()=>{
  const {s,calls,advance}=service();s.db.prepare('INSERT INTO research_cache VALUES(?,?,?,?)').run('005930','financials',Date.parse('2026-12-29T02:59:00Z'),JSON.stringify({periods:[{period:'FY2025',bps:1}],annualRatios:[]}));
  const f=await s.section('005930','financials');assert.equal(f.status,'ok');assert.deepEqual([...calls],['dart-company','dart-financials','estimates']);assert.equal(f.data.parts,undefined,'the kept parts stay in the cache');assert.deepEqual(calls.payload.periodic,periodic);
  assert.deepEqual(f.data.periods.map(p=>p.eps),[undefined,2000,1000,-500]);await s.section('005930','financials');assert.equal(calls.length,3,'kept');
  const agent=await s.agent({symbol:'005930',sections:['financials']});assert.equal(agent.financials.periods.length,4);assert.equal(agent.financials.periods[0].quarter.revenueKRW,600e8);assert.equal(agent.financials.source,'OpenDART periodic reports');assert.equal(agent.financials.basis,'consolidated');assert.ok(agent.financials.notAvailable.note);assert.equal(agent.financials.definitions.roePct,'net income / year-end equity');assert.equal(agent.financials.alternatives,undefined);assert.match(agent.provenance.financials.from,/OpenDART/);
  advance(23*3600000);await s.section('005930','financials');assert.equal(calls.filter(c=>c==='dart-financials').length,1);advance(2*3600000);await s.section('005930','financials');assert.equal(calls.filter(c=>c==='dart-financials').length,2);
  const part=service({statements:async()=>(await read({11011:ok(annualRows()),11014:{status:'020'}})).r});const p=await part.s.agent({symbol:'005930',sections:['financials']});assert.match(p.financials.alternatives,/^financials partly unavailable \(interim: DART_RATE_LIMITED\)\. The same figures may be in: release/);
  await part.s.section('005930','financials');assert.equal(part.calls.filter(c=>c==='dart-financials').length,1);part.advance(3601000);await part.s.section('005930','financials');assert.equal(part.calls.filter(c=>c==='dart-financials').length,2,'a partial answer is read again after an hour');
  const none=service({statements:async()=>({status:'unavailable',reason:'NO_FINANCIAL_REPORT'})});for(let i=0;i<3;i++)assert.equal((await none.s.section('005930','financials')).reason,'NO_FINANCIAL_REPORT');assert.equal(none.calls.filter(c=>c==='dart-financials').length,1);
  assert.equal((await service({statements:async()=>({version:2,periods:[]})}).s.section('005930','financials')).reason,'DART_INVALID_RESPONSE','never ok without periods');
  assert.equal((await service({dartReady:false}).s.section('005930','financials')).reason,'DART_KEY_MISSING');assert.equal((await service({dartAnswer:new Error('DART_RATE_LIMITED')}).s.section('005930','financials')).reason,'DART_RATE_LIMITED');
});
test('valuation: EPS from the annual reports, then the estimates, or none; no book-value range; a thin range says so',async()=>{
  const v=(await service().s.section('005930','valuation')).data;assert.deepEqual(v.years.map(y=>[y.year,y.close,y.eps,y.per]),[['2026',24000,null,null],['2025',20000,2000,10],['2024',15000,1000,15],['2023',9000,-500,null],['2022',8000,800,10]]);
  assert.deepEqual(v.perRange,{min:10,median:10,max:15,years:3});assert.equal(v.thin,undefined);assert.equal(v.pbrRange,null);assert.match(v.pbrNote,/^No PBR range/);assert.equal(v.perVsMedianPct,20);assert.equal(v.years[1].epsFrom,'annual report');assert.equal(v.years[4].epsFrom,'estimates');
  const e=(await service({dartReady:false}).s.section('005930','valuation')).data;assert.deepEqual(e.perRange,{min:9.8,median:9.8,max:10,years:2});assert.equal(e.thin,true);assert.equal(e.perNote,'PER range rests on 2 years.');
  const n=(await service({dartReady:false,estimates:null}).s.section('005930','valuation')).data;assert.equal(n.perRange,null);assert.equal(n.thin,true);assert.match(n.perNote,/^No PER range/);assert.equal(n.return1yPct,20);
  const split=(await service({estimates:{years:['2025-12'],eps:[400]}}).s.section('005930','valuation')).data;assert.deepEqual(split.epsLeftOut,['2025']);assert.equal(split.years[1].per,null,'EPS on another share count is not used');
  const march=(await service({dartAnswer:{...DART,dividends:{...DART.dividends,fiscalYearEnd:'2026-03-31'}},estimates:null}).s.section('005930','valuation')).data;assert.equal(march.perRange,null,'a December close is never paired with a March year');
});
test('fair value names the methods it used and the ones it could not',async()=>{
  const f=(await service().s.section('005930','fairvalue')).data;assert.deepEqual(f.methods.map(m=>m.method),['Analyst median target','Own median PER × next-year EPS']);assert.equal(f.methods[1].value,25000);assert.match(f.methods[1].basis,/over 3 years/);
  assert.equal(f.methodsUsed,'2 of 5');assert.deepEqual(f.methodsLeftOut,['Peer median PER × next-year EPS','Peer median PBR × book value','Own median PBR × book value']);
});
test('a report that fails does not take away what was stored from it; a stored value outlives an absence',async()=>{
  let answers={11011:ok(annualRows()),11014:ok(q3Rows())};const {s,advance}=service({statements:async()=>{const {r,e}=await read(answers);if(e)throw e;return r;}});await s.section('005930','financials');
  advance(25*3600000);answers={11011:{status:'020'},11014:ok(q3Rows())};const f=(await s.section('005930','financials')).data;assert.deepEqual(f.periods.map(p=>[p.period,p.retrievedAt]),[['2026 to Sep',undefined],['FY2025','2026-12-29'],['FY2024','2026-12-29'],['FY2023','2026-12-29']]);assert.deepEqual(f.missing.map(m=>m.part),['annual']);
  advance(2*3600000);await s.section('005930','financials');assert.equal((await s.agent({symbol:'005930',sections:['financials']})).financials.periods[1].retrievedAt,'2026-12-29','the first read\'s date, not the last');
  advance(2*3600000);answers={11011:ok(annualRows()),11014:ok(q3Rows())};assert.ok((await s.section('005930','financials')).data.periods.every(p=>!p.retrievedAt));
  advance(25*3600000);answers={11011:{status:'013'},11014:{status:'013'}};const g=await s.section('005930','financials');assert.equal(g.stale,true);assert.equal(g.data.periods.length,4);
});
test('periods kept from an earlier read keep their computed figures and the formulas',async()=>{
  let answers={11011:ok(annualRows()),11014:ok(q3Rows())},list=periodic;const {s,advance}=service({statements:async p=>{const {r,e}=await read(answers,list,FULL,p?.previous??null);if(e)throw e;return r;}});await s.section('005930','financials');
  advance(25*3600000);list=[{date:'2026-12-20',title:'[기재정정]사업보고서 (2025.12)'},...periodic];answers={11011:{status:'020'},11014:ok(q3Rows())};const f=(await s.section('005930','financials')).data;
  assert.equal(f.periods[1].bps,20000);assert.equal(f.periods[1].retrievedAt,'2026-12-29');assert.match(f.definitions.bps,/without treasury shares/);assert.ok(!f.notAvailable?.fields.includes('BPS'),'not said to be missing beside its own figure');
});
test('a split between the years: PER left out and named, with or without the estimates',async()=>{
  const jump={...DART,dividends:{...DART.dividends,epsYears:[{year:'2025',eps:2000},{year:'2024',eps:200},{year:'2023',eps:0}]}},get=async over=>(await service({dartAnswer:jump,estimates:null,...over}).s.section('005930','valuation')).data;
  assert.equal((await get({})).years[2].per,75,'the traded price is the adjusted one: no split, the EPS stands');
  try{traded=monthly.map(r=>r.stck_bsop_date<'2025'?{...r,stck_clpr:String(5*r.stck_clpr)}:r);const v=await get({});assert.deepEqual(v.sharesChanged,['2024']);assert.equal(v.years[2].per,null);assert.equal(v.years[2].closeAsTraded,75000);assert.equal(v.years[1].per,10);
    traded=null;const w=await get({});assert.deepEqual(w.epsUnchecked,['2025','2024']);assert.equal(w.perRange,null);assert.match(w.uncheckedNote,/could not be ruled out/);
    const e=await get({estimates:{years:['2025-12','2023-12'],eps:[2050,900]}});assert.deepEqual(e.epsUnchecked,['2025','2024','2023'],'two EPS that agree say nothing of a split');}finally{traded=monthly;}
});
const FULL={full:fullRows(),shares:{2025:27e5,2024:24e5,2023:21e5}},BOTH=()=>({11011:ok(annualRows()),11014:ok(q3Rows())});
test('figures the app computes: only from filed figures and that year\'s share count, each with its formula',async()=>{
  const {r}=await read({11011:ok(annualRows())},periodic.slice(3),FULL);const [y,y1]=r.periods;
  assert.equal(y.bps,20000,'owners\' equity 540, not the 600 with minority interests');assert.equal(y1.bps,20000);assert.equal(y.sps,74074);assert.equal(y.grossProfitKRW,500e8);assert.equal(y.grossMarginPct,25);assert.equal(y.quickRatioPct,160);
  assert.equal(y.ebitdaKRW,240e8,'200 + 30 + 10; bad debt is not depreciation');assert.equal(y1.ebitdaKRW,-4e8,'-40 + 28 + 8');assert.equal(y.eps,2100,'the common share\'s line');assert.equal(y1.eps,-400);
  const computed=['operatingMarginPct','netMarginPct','grossMarginPct','debtRatioPct','currentRatioPct','quickRatioPct','roePct','roaPct','revenueGrowthPct','operatingProfitGrowthPct','netIncomeGrowthPct','equityGrowthPct','assetGrowthPct','bps','sps','ebitdaKRW'];
  const filed=['period','end','yearEnd','revenueKRW','operatingProfitKRW','netIncomeKRW','totalAssetsKRW','totalLiabilitiesKRW','equityKRW','currentAssetsKRW','currentLiabilitiesKRW','grossProfitKRW','eps'];
  for(const p of r.periods)for(const k of Object.keys(p))assert.ok(filed.includes(k)!==(k in r.definitions),k+' is filed, or computed with a definition');assert.ok(computed.filter(k=>k in y).every(k=>r.definitions[k]));assert.equal(r.notAvailable,undefined);
});
test('a missing input: the figure is absent and named, never made from the rest',async()=>{
  const one=async(more,list=periodic.slice(3))=>(await read({11011:ok(annualRows())},list,{...FULL,...more})).r;
  const noAmo=await one({full:fullRows({drop:['dart_AdjustmentsForAmortisationExpense']})});assert.equal(noAmo.periods[0].ebitdaKRW,undefined,'depreciation alone is not enough');assert.deepEqual(noAmo.notAvailable.fields,['EBITDA']);assert.match(noAmo.notAvailable.ebitda,/section estimates/);assert.equal(noAmo.definitions.ebitdaKRW,undefined);
  const combined=await one({full:fullRows({drop:['dart_AdjustmentsForAmortisationExpense','ifrs-full_AdjustmentsForDepreciationExpense'],extra:[['CF','ifrs-full_AdjustmentsForDepreciationAndAmortisationExpense','감가상각비 조정',[41,1,1]]]})});assert.equal(combined.periods[0].ebitdaKRW,241e8,'one line for both');
  const service=await one({full:fullRows({drop:['ifrs-full_GrossProfit','ifrs-full_Inventories']})});assert.deepEqual(service.notAvailable.fields,['gross profit','quick ratio']);
  const noOwners=await one({full:fullRows({drop:['ifrs-full_EquityAttributableToOwnersOfParent']})});assert.equal(noOwners.periods[0].bps,undefined,'minority interests are filed, the owners\' share is not');
  const whole=await one({full:fullRows({drop:['ifrs-full_EquityAttributableToOwnersOfParent','ifrs-full_NoncontrollingInterests']})});assert.equal(whole.periods[0].bps,22222,'no minority interests filed: the equity is the owners\'');
  const other=await one({full:fullRows({assets:[999,900,800]})});assert.deepEqual(other.missing,[{part:'full statements',code:'DART_WRONG_PERIOD'}]);assert.equal(other.periods[0].bps,undefined);assert.equal(other.periods[0].roePct,20,'the key accounts stand');
  const limited=await one({full:{status:'020'},shares:{2025:{status:'020'}}});assert.deepEqual(limited.missing,[{part:'full statements',code:'DART_RATE_LIMITED'},{part:'share count FY2025',code:'DART_RATE_LIMITED'}]);assert.equal(limited.periods.length,3);
});
test('a line given twice: the same is one line, another amount is left out and named; depreciation is not summed by guess',async()=>{
  const one=async extra=>(await read({11011:ok(annualRows())},periodic.slice(3),{...FULL,full:fullRows({extra})})).r;
  const same=await one([['BS','ifrs-full_Inventories','재고자산',[60,56,52]]]);assert.equal(same.periods[0].quickRatioPct,160);assert.equal(same.unreadable,undefined);
  const two=await one([['BS','ifrs-full_Inventories','재고자산',[61,56,52]],['IS','ifrs-full_GrossProfit','매출총이익',[501,300,400]],['BS','ifrs-full_EquityAttributableToOwnersOfParent','지배지분',[541,480,420]]]);
  assert.deepEqual(two.unreadable,['BPS','gross profit','quick ratio']);for(const k of ['bps','grossProfitKRW','quickRatioPct'])assert.equal(two.periods[0][k],undefined,k+' is not the total equity or the first line');assert.equal(two.notAvailable,undefined,'named once');
  const dep=await one([['CF','ifrs-full_AdjustmentsForDepreciationExpense','감가상각비',[30,28,26]]]);assert.equal(dep.periods[0].ebitdaKRW,undefined);assert.deepEqual(dep.notAvailable.fields,['EBITDA']);
});
test('BPS says which equity it used',async()=>{
  const def=async(rows,full)=>(await read({11011:ok(rows)},periodic.slice(3),{...FULL,full})).r.definitions.bps;
  assert.match(await def(annualRows(),fullRows()),/^equity of the parent's owners \//);assert.match(await def(annualRows(),fullRows({drop:['ifrs-full_EquityAttributableToOwnersOfParent','ifrs-full_NoncontrollingInterests']})),/^total equity \(no minority interest filed\) \//);
  assert.match(await def(annualRows('OFS'),fullRows({drop:['ifrs-full_EquityAttributableToOwnersOfParent','ifrs-full_NoncontrollingInterests']})),/^total equity \(separate statements\) \//);
});
test('EBITDA is not made when a further depreciation line may already be in the standard one',async()=>{
  const one=async(name,drop=[])=>(await read({11011:ok(annualRows())},periodic.slice(3),{...FULL,full:fullRows({drop,extra:[['CF','-표준계정코드 미사용-',name,[50,1,1]]]})})).r;
  for(const name of ['유형자산감가상각비','사용권자산상각비','투자부동산 감가상각비','무형자산의 상각']){const r=await one(name);assert.equal(r.periods[0].ebitdaKRW,undefined,name);assert.deepEqual(r.notAvailable.fields,['EBITDA']);assert.match(r.notAvailable.ebitda,/no further such line/);}
  for(const name of ['대손상각비','상각후원가금융자산의 취득','사채할인발행차금상각'])assert.equal((await one(name)).periods[0].ebitdaKRW,240e8,name+' is another matter');
  assert.equal((await one('사용권자산감가상각비',['ifrs-full_AdjustmentsForDepreciationExpense'])).periods[0].ebitdaKRW,undefined,'a part never stands for the whole');
});
test('rounding between the two replies is allowed; SPS needs only revenue and shares; negative equity gives no BPS and says so',async()=>{
  const one=async(more,rows=annualRows())=>(await read({11011:ok(rows)},periodic.slice(3),{...FULL,...more})).r;
  assert.equal((await one({full:fullRows({assets:[1000.05,900,800]})})).periods[0].bps,20000);assert.equal((await one({full:fullRows({assets:[1000.2,900,800]})})).missing[0].code,'DART_WRONG_PERIOD');
  const noProfit=await one({},annualRows().filter(r=>r.account_nm!=='당기순이익(손실)'));assert.equal(noProfit.periods[0].roePct,undefined);assert.equal(noProfit.periods[0].sps,74074);
  const owned=v=>{const full=fullRows();full.list=full.list.map(x=>x.account_id==='ifrs-full_EquityAttributableToOwnersOfParent'?{...x,thstrm_amount:T(v[0]),frmtrm_amount:T(v[1]),bfefrmtrm_amount:T(v[2])}:x);return {full};};const minus=await one(owned([-10,480,420]));assert.equal(minus.periods[0].bps,undefined);assert.equal(minus.periods[0].bpsNote,'negative equity');assert.equal(minus.periods[1].bps,20000);assert.equal(minus.notAvailable,undefined);
  const all=await one(owned([-10,-9,-8]));assert.equal(all.notAvailable,undefined,'the note is the reason, not the filing');
});
test('an unknown fiscal year end: an empty interim answer is not proof',async()=>{
  const list=[{date:'2026-11-16',title:'분기보고서 (2026.09)'}];assert.equal(F.chooseReports(list).interim.yearEnd,null);assert.equal((await read({11014:{status:'013'}},list)).r.reason,'DART_NO_REPORT_FOUND');
});
test('a lasting failure is asked for three more times an hour apart, then daily, until a new report is filed',async()=>{
  let answers={11011:ok(annualRows()),11014:{status:'020'}};const dart={...DART},{s,calls,advance}=service({dartAnswer:dart,statements:async()=>(await read(answers,periodic,FULL)).r});const n=()=>calls.filter(c=>c==='dart-financials').length;const get=()=>s.section('005930','financials');
  const first=await get();assert.equal(first.data.tries,undefined);assert.equal(first.data.triedFor,undefined);for(let h=0;h<30;h++){advance(3601000);await get();}
  assert.equal(n(),5,'at 0, 1, 2 and 3 hours, then a day later');const gone=service({statements:async()=>({status:'unavailable',reason:'DART_NO_REPORT_FOUND'})});for(let h=0;h<30;h++){await gone.s.section('005930','financials');gone.advance(3601000);}
  assert.equal(gone.calls.filter(c=>c==='dart-financials').length,5);
  dart.periodic=[{date:'2027-01-05',title:'[기재정정]분기보고서 (2026.09)'},...periodic];
  advance(24*3601000);await get();const c=n();advance(3601000);await get();assert.equal(n(),c+1,'a corrected report starts the hourly tries again');
});
test('share counts: treasury shares out, all classes in, the report\'s own date',()=>{
  assert.deepEqual(F.shareCount(shareRows('2025',900,{treasury:100}).list,'2025-12'),{shares:900});assert.deepEqual(F.shareCount(shareRows('2025',900,{treasury:100,preferred:200,total:false}).list,'2025-12'),{shares:900},'no total row: the classes added');
  assert.equal(F.shareCount(shareRows('2025',900,{end:'2024-12-31'}).list,'2025-12').code,'DART_WRONG_PERIOD');assert.equal(F.shareCount([{se:'합계',stlm_dt:'2025-12-31',istc_totqy:'1,000',tesstk_co:'100',distb_stock_co:'950'}],'2025-12').code,'DART_INVALID_RESPONSE','counts that do not add up are refused');assert.equal(F.shareCount([{se:'합계',istc_totqy:'1,000'}],'2025-12').code,'DART_WRONG_PERIOD','no date, no count');assert.equal(F.shareCount([{se:'합계',stlm_dt:'2025-12-31',istc_totqy:'-'}],'2025-12').code,'DART_INVALID_RESPONSE');assert.equal(F.shareCount([],'2025-12').code,'NO_FINANCIAL_REPORT');
});
test('at most four reads at a time; what was read is kept until a newer report is filed',async()=>{
  const a=await read(BOTH(),periodic,FULL);assert.equal(a.asked.length,4);assert.match(a.r.pending,/FY2024, FY2023/);assert.deepEqual(a.r.periods.map(p=>p.bps),[undefined,20000,undefined,undefined]);
  const b=await read(BOTH(),periodic,FULL,a.r);assert.deepEqual(b.asked,[['stockTotqySttus.json','2024','11011'],['stockTotqySttus.json','2023','11011']]);assert.deepEqual(b.r.periods.map(p=>p.bps),[undefined,20000,20000,20000]);assert.equal(b.r.pending,undefined);
  const c=await read(BOTH(),periodic,FULL,b.r);assert.deepEqual(c.asked,[],'nothing new filed: no read');assert.deepEqual(c.r,b.r);
  const corrected=[{date:'2026-12-20',title:'[기재정정]사업보고서 (2025.12)'},...periodic];const d=await read(BOTH(),corrected,FULL,b.r);assert.deepEqual(d.asked.map(x=>x[0]+x[1]),['fnlttSinglAcnt.json2025','fnlttSinglAcntAll.json2025','stockTotqySttus.json2025'],'a corrected annual report is read again, the rest kept');
  const e=await read({11011:ok(annualRows()),11014:{status:'020'}},periodic,FULL);const f=await read(BOTH(),periodic,FULL,e.r);assert.deepEqual(f.asked[0],['fnlttSinglAcnt.json','2026','11014'],'only what failed');assert.equal(f.r.missing,undefined);assert.ok(f.asked.length<=4);
});
test('the PBR range: the close as traded over that year\'s own book value, 1 to 3 years, through a split',async()=>{
  const statements=shares=>async()=>{const a=(await read(BOTH(),periodic,{...FULL,shares})).r;return (await read(BOTH(),periodic,{...FULL,shares},a)).r;};const get=async shares=>(await service({statements:statements(shares),estimates:null}).s.section('005930','valuation')).data;
  const one=await get({2025:27e5});assert.deepEqual(one.pbrRange,{min:1,median:1,max:1,years:1});assert.equal(one.pbrNote,'PBR range rests on 1 year.');assert.equal(one.pbrVsMedianPct,50);
  assert.equal((await get({2025:27e5,2024:24e5})).pbrRange.years,2);const three=await get(FULL.shares);assert.deepEqual(three.pbrRange,{min:.45,median:.75,max:1,years:3});assert.equal(three.pbrNote,undefined);assert.equal(three.years[1].per,9.5,'EPS of the income statement');
  // A 5-for-1 split during 2025: older closes are adjusted to a fifth, that year's report still has the old count.
  try{traded=monthly.map(r=>r.stck_bsop_date<'2025'?{...r,stck_clpr:String(5*r.stck_clpr)}:r);const v=await get({2025:27e5,2024:48e4,2023:42e4});
    assert.deepEqual(v.years.slice(1,4).map(y=>[y.year,y.close,y.closeAsTraded,y.bps,y.pbr]),[['2025',20000,undefined,20000,1],['2024',15000,75000,100000,.75],['2023',9000,45000,100000,.45]],'the same PBR on either side of the split');
    assert.deepEqual(v.sharesChanged,['2024','2023']);assert.equal(v.years[2].per,null);assert.match(v.sharesNote,/split or rights issue/);
    traded=null;const w=await get(FULL.shares);assert.equal(w.pbrRange,null,'no price as traded, no PBR');assert.equal(w.years[1].per,null);assert.ok(w.epsUnchecked.includes('2025'),'and no PER from one unchecked EPS');}finally{traded=monthly;}
});
test('the vendor\'s EV/EBITDA and the filed payout ratio join the full years; fair value uses the own PBR again',async()=>{
  const statements=async()=>(await read(BOTH(),periodic,FULL)).r;const dartAnswer={...DART,dividends:{...DART.dividends,years:[{year:'2025',perShare:500,payoutRatioPct:25}]}};
  const {s}=service({statements,dartAnswer,estimates:{years:['2025-12','2026-12E'],eps:[2050,2500],evToEbitda:[6.5,5]}});const f=(await s.section('005930','financials')).data;assert.equal(f.periods[1].evToEbitda,6.5);assert.equal(f.periods[1].payoutRatioPct,25);assert.equal(f.periods[0].evToEbitda,undefined);assert.match(f.vendorFigures.evToEbitda,/KIS estimates/);
  const v=(await s.section('005930','fairvalue')).data;assert.deepEqual(v.methods.map(m=>m.method),['Analyst median target','Own median PER × next-year EPS','Own median PBR × book value']);assert.equal(v.methods[2].value,16000);
  const none=service({statements,kis:{estimates:new Error('RATE_LIMITED')}});const g=await none.s.section('005930','financials');assert.equal(g.status,'ok','the vendor failing takes nothing else away');assert.equal(g.data.vendorFigures,undefined);
});
test('an unavailable section names where else the figures may be: only valid sections, none that failed for the same cause',async()=>{
  const outage=async()=>{throw new Error('DART_UNAVAILABLE');};
  const a=await service({statements:outage}).s.agent({symbol:'005930',sections:['financials']});assert.equal(a.financials.unavailable,'DART_UNAVAILABLE');
  assert.equal(a.financials.alternatives,'financials unavailable (DART_UNAVAILABLE). The same figures may be in: release (latest quarter as filed), estimates (past years and consensus), events (the latest earnings filing).');
  for(const o of [{dartReady:false},{dartAnswer:new Error('DART_UNAVAILABLE')}])assert.match((await service(o).s.agent({symbol:'005930',sections:['financials']})).financials.alternatives,/may be in: estimates \(past years and consensus\)\.$/,'nothing from the filings when those are the failure');
  const b=await service({statements:outage,kis:{estimates:new Error('RATE_LIMITED')}}).s.agent({symbol:'005930',sections:['financials','estimates']});assert.ok(!/estimates \(/.test(b.financials.alternatives),'not one this reply shows as unavailable');assert.match(b.estimates.alternatives,/analysts/);assert.ok(!/financials \(/.test(b.estimates.alternatives));
  const f=await service({type:'etf',kis:{flows:new Error('RATE_LIMITED')}}).s.agent({symbol:'360750',sections:['financials','flows']});assert.equal(f.financials.unavailable,'NOT_FOR_FUNDS');assert.equal(f.financials.alternatives,undefined);assert.equal(f.flows.alternatives,undefined);
  const us=await service().s.agent({symbol:'NASD:AAPL',sections:['valuation','estimates','financials']});assert.match(us.valuation.alternatives,/may be in: overview \(current PER, PBR\)\.$/);assert.equal(us.estimates.alternatives,undefined);assert.equal(us.financials.unavailable,'SEC_CONTACT_MISSING');assert.equal(us.financials.alternatives,undefined,'every other place is SEC too');
  const sec=service();sec.s.secReady=()=>true;sec.s.provider=async op=>{if(op==='sec-earnings')throw new Error('SEC_RATE_LIMITED');return {annual:[{fiscalYearEnd:'2025-12-31',revenueUSD:5e9}],dividends:{years:[]},earnings:null,filings:[]};};const r=await sec.s.agent({symbol:'NASD:AAPL',sections:['release']});assert.equal(r.release.unavailable,'SEC_RATE_LIMITED');assert.equal(r.release.alternatives,undefined,'SEC is the failure');
  const no=service();no.s.secReady=()=>true;no.s.provider=async()=>({status:'unavailable',reason:'NO_EARNINGS_RELEASE'});const q=await no.s.agent({symbol:'NASD:AAPL',sections:['release']});assert.match(q.release.alternatives,/may be in: events \(the latest earnings filing\), financials \(reported periods\)\.$/);
});
test('a research read keeps its reason, the section and the failed parts; nothing else does',async()=>{
  for(const code of ['DATA_SOURCE_UNAVAILABLE','NOT_AN_ETF','INSUFFICIENT_HISTORY','INVALID_INSTRUMENT','DART_RATE_LIMITED','RATE_LIMITED'])assert.equal(W.relayCode('research-section',new Error(code)),code);
  assert.equal(W.relayCode('research-section',new Error('some text')),'REQUEST_FAILED');assert.equal(W.relayCode('prepare-order',new Error('DATA_SOURCE_UNAVAILABLE')),'REQUEST_FAILED','orders unchanged');
  for(const op of ['dart-financials','dart-about','sec-earnings'])assert.equal(ER.errorReply(op,new Error('DART_RATE_LIMITED')).code,'DART_RATE_LIMITED');assert.equal(ER.errorReply('dart-financials',new Error('fetch https://x?crtfc_key=abc')).code,'PROVIDER_REQUEST_FAILED');
  const refuse=async()=>{throw Object.assign(new Error('BROKER_REJECTED'),{brokerCode:'OPSQ0001'});};const error=await insights.fetchSection({quotation:refuse},'005930','flows','2026-12-29').catch(e=>e);assert.equal(error.message,'DATA_SOURCE_UNAVAILABLE');assert.equal(error.parts.length,4);
  const reply=W.errorReply(7,'research-section',error);assert.deepEqual(reply.parts[0],{part:'investors',code:'BROKER_REJECTED',brokerCode:'OPSQ0001'});assert.equal(reply.brokerCode,'OPSQ0001');const back=W.kisErrorFields(new Error(reply.code),reply);assert.equal(back.parts.length,4);
  assert.deepEqual(W.failedParts([{part:'005930',code:'RATE_LIMITED'},{part:'<b>',code:'X'},{part:'ok',code:'free text'},null]),[]);assert.equal(W.errorReply(7,'refresh',error).parts,undefined);
  const {KisService}=require('../electron/kis-service.cjs');const k=new KisService();k.send=async()=>{throw back;};await assert.rejects(k.request('research-section',{symbol:'005930',section:'flows'}));const rec=k.failures.at(-1);assert.equal(rec.section,'flows');assert.equal(rec.parts.length,4);assert.ok(!JSON.stringify(rec).includes('005930'),'never the stock');
  await assert.rejects(k.request('refresh',{section:'flows'}));assert.equal(k.failures.at(-1).section,undefined);
  const some=await insights.fetchSection({quotation:async(e,tr)=>tr==='FHKST01010900'?{output:[{stck_bsop_date:'20261228',stck_clpr:'1',frgn_ntby_tr_pbmn:'5',orgn_ntby_tr_pbmn:'1',prsn_ntby_tr_pbmn:'1'}]}:refuse()},'005930','flows','2026-12-29');assert.ok(some.investors);assert.deepEqual(some.missing.map(m=>m.part),['shortSelling','margin','program']);
});
test('market evidence points to the research sections and passes the real failure on',async()=>{
  const {company,MarketEvidence}=require('../electron/market-evidence.cjs');assert.match(company({}).unavailable.join(' '),/ROE: .*section financials.*consensusTarget: .*section analysts/);assert.match(company({},true).unavailable[1],/no U\.S\. analyst source/);assert.ok(!/no .*connected/.test(company({}).unavailable.join(' ')));
  const get=e=>new MarketEvidence(async()=>{throw e;}).get({symbol:'005930',dataset:'company'},{universe:[{symbol:'005930'}]});assert.equal((await get(new Error('RATE_LIMITED'))).reason,'RATE_LIMITED');assert.equal((await get(new Error('some text'))).reason,'DATA_SOURCE_UNAVAILABLE');
});
test('nothing asks for the ended KIS services',()=>{
  const dir=path.join(__dirname,'..','electron');for(const f of fs.readdirSync(dir).filter(f=>f.endsWith('.cjs'))){const t=fs.readFileSync(path.join(dir,f),'utf8');assert.ok(!/v1\/finance\/|['"`]finance\/|FHKST66430[1-8]00/.test(t),f);}
  return assert.rejects(insights.fetchSection({quotation:async()=>assert.fail('no request')},'005930','financials','2026-12-29'),/UNKNOWN_SECTION/);
});
