// U.S. realized P/L (item 1, steps 1-2): KIS's overseas period profit report read through a stand-in client, its
// normalizer, and the profit report of both markets. Invented figures and tickers only; no KIS call.
const test=require('node:test');const assert=require('node:assert/strict');
const {OverseasClient}=require('../electron/kis-overseas.cjs');const {rejected}=require('../electron/kis-client.cjs');
const {normalizeUsProfit,combinedProfit}=require('../electron/kis-activity.cjs');const {profitReport,cachedProfit}=require('../electron/activity-cache.cjs');
const NOW=()=>new Date('2026-06-15T03:00:00Z');
const row=(o={})=>({trad_day:'20260610',ovrs_pdno:'ABCD',ovrs_item_name:'Fixture A',slcl_qty:'2',pchs_avg_pric:'10.0000',frcr_pchs_amt1:'20.00000',avg_sll_unpr:'12.50000000',frcr_sll_amt_smtl1:'25.000000',stck_sll_tlex:'0.5000',ovrs_rlzt_pfls_amt:'4.50000',pftrt:'22.50000000',exrt:'0.0000000000',ovrs_excg_cd:'NASD',frst_bltn_exrt:'1000.00000000',...o});
const summary=(o={})=>({stck_sll_amt_smtl:'25.0000',stck_buy_amt_smtl:'20.0000',smtl_fee1:'0.50000000',excc_dfrm_amt:'4.50000',ovrs_rlzt_pfls_tot_amt:'4.50000',tot_pftrt:'22.50000000',bass_dt:'',exrt:'0.0000000000',...o});
function stand(pages,{environment='live'}={}){const calls=[];let i=0;
  return {calls,client:{overseasIdentity:()=>({environment,accountKey:'fixture:US'}),
    overseasRequest:async(endpoint,trId,params,opts)=>{calls.push({endpoint,trId,params,opts});const p=pages[Math.min(i++,pages.length-1)];if(p instanceof Error)throw p;return p;}}};}
const page=(body,continuation='D')=>({body:{rt_cd:'0',msg_cd:'KIOK0000',...body},continuation});

test('one page: the request asks every U.S. exchange in dollars for the period; rows keep the U.S. trade date, the won figure is P/L x the first posted rate',async()=>{
  const {client,calls}=stand([page({output1:[row(),row({trad_day:'20260612',ovrs_pdno:'WXYZ',ovrs_rlzt_pfls_amt:'-1.25000',frst_bltn_exrt:'1100.00000000'})],output2:summary({ovrs_rlzt_pfls_tot_amt:'3.25000'})})]);
  const r=await new OverseasClient(client,NOW).profit('2026-06-01','2026-06-15');
  assert.equal(calls.length,1);const c=calls[0];assert.equal(c.endpoint,'/uapi/overseas-stock/v1/trading/inquire-period-profit');assert.equal(c.trId,'TTTS3039R');
  assert.deepEqual({...c.params},{OVRS_EXCG_CD:'NASD',NATN_CD:'',CRCY_CD:'USD',PDNO:'',INQR_STRT_DT:'20260601',INQR_END_DT:'20260615',WCRC_FRCR_DVSN_CD:'01',CTX_AREA_FK200:'',CTX_AREA_NK200:''});assert.equal(c.opts.continuation,'');
  assert.equal(r.currency,'USD');assert.equal(r.dateBasis,'us-trade-date');assert.equal(r.unreadable,0);assert.equal(r.records.length,2);
  assert.deepEqual(r.records.map(x=>[x.tradeDate,x.symbol,x.realized,x.rate,x.realizedKRW]),[['2026-06-12','WXYZ',-1.25,1100,-1375],['2026-06-10','ABCD',4.5,1000,4500]]);
  assert.equal(r.records[1].sellCost,0.5);assert.equal(r.summary.realized,3.25);assert.equal(r.summary.realizedKRW,3125);assert.equal(r.summary.wonReason,undefined);assert.equal(r.summary.sellCost,0.5);
});
test('an empty period (KIS: no data to show) is an empty report, with or without a summary',async()=>{
  for(const body of [{msg_cd:'KIOK0560',output1:[]},{msg_cd:'KIOK0560',output1:[],output2:summary({ovrs_rlzt_pfls_tot_amt:'0.00000'})},{msg_cd:'KIOK0560'}]){
    const {client}=stand([page(body)]);const r=await new OverseasClient(client,NOW).profit('2026-06-01','2026-06-15');
    assert.deepEqual(r.records,[]);assert.equal(r.summary.realized,0);assert.equal(r.summary.realizedKRW,0);}
});
test('two pages: the second asks with tr_cont N and the first page\'s keys; rows of both are kept, the summary from the first',async()=>{
  const {client,calls}=stand([page({output1:[row()],output2:summary({ovrs_rlzt_pfls_tot_amt:'9.00000'}),ctx_area_fk200:'FK1',ctx_area_nk200:'NK1'},'M'),page({output1:[row({ovrs_pdno:'EFGH'})],output2:summary({ovrs_rlzt_pfls_tot_amt:'1.00000'})})]);
  const r=await new OverseasClient(client,NOW).profit('2026-06-01','2026-06-15');
  assert.equal(calls.length,2);assert.equal(calls[1].opts.continuation,'N');assert.equal(calls[1].params.CTX_AREA_FK200,'FK1');assert.equal(calls[1].params.CTX_AREA_NK200,'NK1');
  assert.equal(r.records.length,2);assert.equal(r.summary.realized,9);assert.equal(r.summary.realizedKRW,9000);
});
test('paging that repeats its keys, or runs past 10 pages, is an incomplete history',async()=>{
  const again=page({output1:[row()],output2:summary(),ctx_area_fk200:'FK1',ctx_area_nk200:'NK1'},'M');
  await assert.rejects(new OverseasClient(stand([again,again]).client,NOW).profit('2026-06-01','2026-06-15'),{message:'INCOMPLETE_BALANCE'});
  let n=0;const {client}=stand([]);client.overseasRequest=async()=>page({output1:[],output2:summary(),ctx_area_fk200:'FK'+(++n),ctx_area_nk200:'NK'},'F');
  await assert.rejects(new OverseasClient(client,NOW).profit('2026-06-01','2026-06-15'),{message:'INCOMPLETE_BALANCE'});assert.equal(n,10);
});
test('the summary may come as an object or as an array of one',async()=>{
  for(const output2 of [summary(),[summary()]]){const {client}=stand([page({output1:[row()],output2})]);assert.equal((await new OverseasClient(client,NOW).profit('2026-06-01','2026-06-15')).summary.realized,4.5);}
  const {client}=stand([page({output1:[row()]})]);await assert.rejects(new OverseasClient(client,NOW).profit('2026-06-01','2026-06-15'),{message:'INVALID_RESPONSE'});
});
test('a malformed row is dropped and counted; the dollar total stays KIS\'s and the won total is withheld',()=>{
  const r=normalizeUsProfit([row(),row({trad_day:''}),row({ovrs_rlzt_pfls_amt:'n/a'}),row({trad_day:'20260231'})],summary());
  assert.equal(r.records.length,1);assert.equal(r.unreadable,3);assert.equal(r.summary.realized,4.5);assert.equal(r.summary.realizedKRW,null);assert.equal(r.summary.wonReason,'UNREADABLE_ROWS');
});
test('a row with a P/L but no rate has no won figure, and the won total is withheld, never a partial sum; a zero P/L without a rate does not',()=>{
  for(const rate of ['','0.00000000',undefined,'-1']){const r=normalizeUsProfit([row(),row({ovrs_pdno:'WXYZ',frst_bltn_exrt:rate})],summary());
    assert.equal(r.records.find(x=>x.symbol==='WXYZ').realizedKRW,null);assert.equal(r.summary.realizedKRW,null);assert.equal(r.summary.wonReason,'RATE_MISSING');}
  const zero=normalizeUsProfit([row(),row({ovrs_pdno:'WXYZ',ovrs_rlzt_pfls_amt:'0.00000',frst_bltn_exrt:''})],summary());assert.equal(zero.summary.realizedKRW,4500);assert.equal(zero.summary.wonReason,undefined);
});
test('a refusal by KIS keeps its code and its own words; a mock account is refused before any request',async()=>{
  const {client}=stand([rejected({rt_cd:'1',msg_cd:'FIXTURE1',msg1:'fixture refusal'})]);
  await assert.rejects(new OverseasClient(client,NOW).profit('2026-06-01','2026-06-15'),e=>e.message==='BROKER_REJECTED'&&e.brokerCode==='FIXTURE1'&&e.brokerMessage==='fixture refusal');
  const mock=stand([page({output1:[]})],{environment:'mock'});await assert.rejects(new OverseasClient(mock.client,NOW).profit('2026-06-01','2026-06-15'),{message:'FEATURE_UNAVAILABLE'});assert.equal(mock.calls.length,0);
  await assert.rejects(new OverseasClient(stand([]).client,NOW).profit('2026-06-15','2026-06-01'),{message:'INVALID_DATE_RANGE'});
});
test('the combined won total: Korea plus the U.S. rows in won; null with the reason when a side is unread or the U.S. won total is withheld',()=>{
  const kr={summary:{realized:10000}},us=normalizeUsProfit([row()],summary());
  assert.deepEqual(combinedProfit(kr,us),{realizedKRW:14500,reason:null,basis:"U.S. sales converted at KIS's first posted rate of each sale's day"});
  assert.equal(combinedProfit(null,us).reason,'KR_UNREAD');assert.equal(combinedProfit(kr,null).reason,'US_UNREAD');
  assert.deepEqual(combinedProfit(kr,normalizeUsProfit([row({frst_bltn_exrt:''})],summary())),{realizedKRW:null,reason:'RATE_MISSING'});
});
test('the profit report: each market succeeds or fails alone; a failed side gives its code and its last stored read, never in the total',async()=>{
  const kr={source:'kis',records:[],summary:{realized:10000,fee:null,tax:null,returnPct:null}},us=normalizeUsProfit([row()],summary());
  const errorCode=e=>e.message,P={startDate:'2026-06-01',endDate:'2026-06-15'},stored={profit:{data:{...P,summary:{realized:1}},savedAt:111},'us-profit':{data:{...P,summary:{realized:2,realizedKRW:2000}},savedAt:222}};const cached=k=>stored[k]??null;
  const both=await profitReport({readKr:async()=>kr,readUs:async()=>us,errorCode,cached,...P});
  assert.equal(both.ok,true);assert.equal(both.data.summary.realized,10000);assert.equal(both.data.us.summary.realized,4.5);assert.equal(both.data.combined.realizedKRW,14500);assert.deepEqual(Object.keys(both.store),['profit','us-profit']);
  const usFails=await profitReport({readKr:async()=>kr,readUs:async()=>{throw rejected({rt_cd:'1',msg_cd:'FIXTURE2',msg1:'fixture period refused'});},errorCode,cached,...P,brokerText:e=>e.brokerMessage});
  assert.equal(usFails.ok,true);assert.equal(usFails.data.usError,'BROKER_REJECTED');assert.equal(usFails.data.usBrokerMessage,'fixture period refused');assert.deepEqual(usFails.data.usStale,{data:stored['us-profit'].data,savedAt:222});
  assert.equal(usFails.data.us,undefined);assert.deepEqual(usFails.data.combined,{realizedKRW:null,reason:'US_UNREAD'});assert.deepEqual(Object.keys(usFails.store),['profit']);
  const krFails=await profitReport({readKr:async()=>{throw new Error('INCOMPLETE_HISTORY');},readUs:async()=>us,errorCode,cached,...P});
  assert.equal(krFails.ok,true);assert.equal(krFails.data.krError,'INCOMPLETE_HISTORY');assert.deepEqual(krFails.data.krStale,{data:stored.profit.data,savedAt:111});assert.equal(krFails.data.summary,undefined);assert.equal(krFails.data.combined.reason,'KR_UNREAD');assert.deepEqual(Object.keys(krFails.store),['us-profit']);
  const none=await profitReport({readKr:async()=>{throw new Error('FEATURE_UNAVAILABLE');},readUs:async()=>{throw new Error('FEATURE_UNAVAILABLE');},errorCode,cached,...P});assert.deepEqual(none,{ok:false,error:'FEATURE_UNAVAILABLE'});
  const garbled=await profitReport({readKr:async()=>kr,readUs:async()=>({}),errorCode});assert.equal(garbled.data.usError,'INVALID_RESPONSE');assert.equal(garbled.data.usStale,undefined);
});
test('on opening, the last stored reads are shown each with its time; the combined total only when both are kept',()=>{
  const kr={data:{summary:{realized:10000}},savedAt:111},us={data:normalizeUsProfit([row()],summary()),savedAt:222};
  const both=cachedProfit(kr,us);assert.equal(both.summary.realized,10000);assert.equal(both.us.summary.realized,4.5);assert.equal(both.krSavedAt,111);assert.equal(both.usSavedAt,222);assert.equal(both.combined.realizedKRW,14500);
  assert.equal(cachedProfit(kr,null).combined.reason,'US_UNREAD');assert.equal(cachedProfit(null,us).combined.reason,'KR_UNREAD');assert.equal(cachedProfit(null,null),null);
});
test('the U.S. profit read\'s codes cross the worker as they are, with KIS\'s own words for a refusal',()=>{
  const {relayCode,errorReply}=require('../electron/worker-codes.cjs');
  for(const code of ['BROKER_REJECTED','FEATURE_UNAVAILABLE','INCOMPLETE_BALANCE','INVALID_RESPONSE'])assert.equal(relayCode('us-profit',new Error(code)),code);
  const reply=errorReply(1,'us-profit',rejected({rt_cd:'1',msg_cd:'FIXTURE3',msg1:'fixture words'}));assert.equal(reply.code,'BROKER_REJECTED');assert.equal(reply.brokerMessage,'fixture words');
});
test('a stored read of another period is never offered beside a fresh side; kept reads of two periods are never added up',async()=>{
  const kr={startDate:'2026-06-01',endDate:'2026-06-15',summary:{realized:10000}},us={...normalizeUsProfit([row()],summary()),startDate:'2026-06-01',endDate:'2026-06-15'};
  const old={profit:{data:{startDate:'2026-05-01',endDate:'2026-05-31',summary:{realized:1}},savedAt:111},'us-profit':{data:{startDate:'2026-05-01',endDate:'2026-05-31',summary:{realized:2,realizedKRW:2000}},savedAt:222}};
  const P={startDate:'2026-06-01',endDate:'2026-06-15'},errorCode=e=>e.message,cached=k=>old[k]??null;
  const usFails=await profitReport({readKr:async()=>kr,readUs:async()=>{throw new Error('REQUEST_FAILED');},errorCode,cached,...P});assert.equal(usFails.data.usError,'REQUEST_FAILED');assert.equal(usFails.data.usStale,undefined);
  const krFails=await profitReport({readKr:async()=>{throw new Error('REQUEST_FAILED');},readUs:async()=>us,errorCode,cached,...P});assert.equal(krFails.data.krError,'REQUEST_FAILED');assert.equal(krFails.data.krStale,undefined);
  // On opening: the newer read is shown, the other reads as not read, Combined null.
  const krNew={data:kr,savedAt:500},usOld={data:{...us,startDate:'2026-05-01',endDate:'2026-05-31'},savedAt:400};
  const a=cachedProfit(krNew,usOld);assert.equal(a.summary.realized,10000);assert.equal(a.us,undefined);assert.equal(a.usSavedAt,undefined);assert.deepEqual(a.combined,{realizedKRW:null,reason:'US_UNREAD'});
  const b=cachedProfit({data:{...kr,startDate:'2026-05-01'},savedAt:300},{data:us,savedAt:400});assert.equal(b.summary,undefined);assert.equal(b.krSavedAt,undefined);assert.equal(b.us.summary.realized,4.5);assert.deepEqual(b.combined,{realizedKRW:null,reason:'KR_UNREAD'});
  const same=cachedProfit({data:kr,savedAt:300},{data:us,savedAt:400});assert.equal(same.combined.realizedKRW,14500);
});
