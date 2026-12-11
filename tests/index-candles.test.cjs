'use strict';
// Index candles for Discover (2026-12-12): the read-only worker op and the main-process cache. Invented index levels;
// field names as KIS returned them live (artifacts/reviews/2026-12-12-index-charts/live-fields.md).
const test=require('node:test');const assert=require('node:assert/strict');
const {indexCandles,candles,PLAN}=require('../electron/kis-index.cjs');const {IndexCandleCache,freshUntil}=require('../electron/index-candles-cache.cjs');
const ymd=t=>new Date(t).toISOString().slice(0,10).replaceAll('-','');const DAY=86400000;
// A fake KIS: `rows(period)` newest first; each call returns `per` rows at or before FID_INPUT_DATE_2.
function fakeClient({per,days,domestic,period='D',volume=true}){const calls=[];const end0=Date.parse('2026-12-11T00:00:00Z');
  const all=Array.from({length:days},(_,i)=>{const c=1000+i;const d=ymd(end0-(days-1-i)*(period==='D'?DAY:period==='W'?7*DAY:30*DAY));
    return domestic?{stck_bsop_date:d,bstp_nmix_oprc:String(c-2),bstp_nmix_hgpr:String(c+5),bstp_nmix_lwpr:String(c-6),bstp_nmix_prpr:String(c),acml_vol:volume?String(100+i):'0',mod_yn:'N'}
      :{stck_bsop_date:d,ovrs_nmix_oprc:String(c-2),ovrs_nmix_hgpr:String(c+5),ovrs_nmix_lwpr:String(c-6),ovrs_nmix_prpr:String(c),acml_vol:'0',mod_yn:'N'};}).reverse();
  const page=p=>{calls.push(p);return all.filter(r=>r.stck_bsop_date<=p.FID_INPUT_DATE_2&&r.stck_bsop_date>=p.FID_INPUT_DATE_1).slice(0,per);};
  return {calls,quotation:async(endpoint,tr,p)=>{assert.equal(endpoint,'inquire-daily-indexchartprice');assert.equal(tr,'FHKUP03500100');assert.equal(p.FID_COND_MRKT_DIV_CODE,'U');return {output2:page(p)};},
    overseasRequest:async(path,tr,p)=>{assert.equal(tr,'FHKST03030100');assert.equal(p.FID_COND_MRKT_DIV_CODE,'N');return {body:{output2:page(p)}};}};}

test('domestic Day: pages back 50 rows a call, at most 4 calls, keeps the last 120, oldest first, with volume, and 59 earlier closes for the averages',async()=>{
  const c=fakeClient({per:50,days:300,domestic:true});const r=await indexCandles(c,{index:'KOSPI',period:'D',today:'2026-12-11'});
  assert.equal(c.calls.length,4);assert.equal(r.earlier.length,59);assert.equal(r.earlier.at(-1),r.rows[0].close-1);assert.ok(c.calls.every(p=>p.FID_PERIOD_DIV_CODE==='D'&&p.FID_INPUT_ISCD==='0001'));assert.equal(r.rows.length,120);
  assert.ok(r.rows.every((x,i)=>!i||x.day>r.rows[i-1].day));assert.equal(r.rows.at(-1).day,'2026-12-11');assert.ok(r.rows.every(x=>x.volume>0));assert.equal(r.dropped,0);});
test('overseas Day: 100 rows a call, at most 2 calls; zero volume reads as none',async()=>{
  const c=fakeClient({per:100,days:300,domestic:false});const r=await indexCandles(c,{index:'DJI',period:'D',today:'2026-12-11'});
  assert.equal(c.calls.length,2);assert.equal(r.earlier.length,59);assert.equal(c.calls[0].FID_INPUT_ISCD,'.DJI');assert.equal(r.rows.length,120);assert.ok(r.rows.every(x=>x.volume===null));});
test('call caps by period: never more than 4; stops when KIS runs out',async()=>{
  for(const [period,domestic,want] of [['W',true,PLAN.W.domestic],['W',false,PLAN.W.overseas],['M',true,PLAN.M.domestic],['M',false,PLAN.M.overseas]]){
    const c=fakeClient({per:domestic?50:100,days:1000,domestic,period});await indexCandles(c,{index:domestic?'KOSDAQ':'SPX',period,today:'2026-12-11'});assert.equal(c.calls.length,want,`${period} ${domestic}`);assert.ok(want<=4);}
  const short=fakeClient({per:50,days:30,domestic:true});const r=await indexCandles(short,{index:'KOSPI',period:'D',today:'2026-12-11'});assert.equal(short.calls.length,1);assert.deepEqual(r.earlier,[],'no history before the kept candles: none');});
test('Week and Month candles are keyed by their period, whatever date KIS gives the row',()=>{
  // Domestic Month rows are dated the month's last trading day (the current month by today); overseas by the 1st.
  const dom=candles([{stck_bsop_date:'20261211',bstp_nmix_oprc:'10',bstp_nmix_hgpr:'12',bstp_nmix_lwpr:'9',bstp_nmix_prpr:'11',acml_vol:'5'},{stck_bsop_date:'20261130',bstp_nmix_oprc:'9',bstp_nmix_hgpr:'11',bstp_nmix_lwpr:'8',bstp_nmix_prpr:'10',acml_vol:'5'}],{domestic:true,period:'M'});
  assert.deepEqual(dom.rows.map(r=>r.day),['2026-11-01','2026-12-01']);
  const ovs=candles([{stck_bsop_date:'20261201',ovrs_nmix_oprc:'10',ovrs_nmix_hgpr:'12',ovrs_nmix_lwpr:'9',ovrs_nmix_prpr:'11',acml_vol:'0'}],{domestic:false,period:'M'});assert.equal(ovs.rows[0].day,'2026-12-01');
  // Weeks by their Monday: a Monday stays, a Wednesday moves back to its Monday.
  const wk=candles([{stck_bsop_date:'20261207',ovrs_nmix_oprc:'10',ovrs_nmix_hgpr:'12',ovrs_nmix_lwpr:'9',ovrs_nmix_prpr:'11'},{stck_bsop_date:'20261202',ovrs_nmix_oprc:'10',ovrs_nmix_hgpr:'12',ovrs_nmix_lwpr:'9',ovrs_nmix_prpr:'11'}],{domestic:false,period:'W'});
  assert.deepEqual(wk.rows.map(r=>r.day),['2026-11-30','2026-12-07']);});
test('bad rows are dropped and counted, never drawn flat; duplicates keep the newest row',()=>{
  const row=(d,o,h,l,c)=>({stck_bsop_date:d,ovrs_nmix_oprc:o,ovrs_nmix_hgpr:h,ovrs_nmix_lwpr:l,ovrs_nmix_prpr:c});
  const r=candles([row('20261211','10','12','9','11'),row('20261210','0','12','9','11'),row('20261209','10','','9','11'),row('20261208','10','10.5','9','11'),row('20261207','10','12','10.5','11'),row('2026120','10','12','9','11')],{domestic:false,period:'D'});
  assert.deepEqual(r.rows.map(x=>x.day),['2026-12-11']);assert.equal(r.dropped,4);
  const dup=candles([row('20261211','10','12','9','11'),row('20261210','10','13','9','12')],{domestic:false,period:'W'});assert.equal(dup.rows.length,1);assert.equal(dup.rows[0].close,11);});
test('invalid requests are refused before any call',async()=>{const c=fakeClient({per:50,days:10,domestic:true});
  for(const req of [{index:'XYZ',period:'D',today:'2026-12-11'},{index:'KOSPI',period:'Y',today:'2026-12-11'},{index:'KOSPI',period:'D',today:'12/11'},null])await assert.rejects(indexCandles(c,req),/INVALID_REQUEST/);
  assert.equal(c.calls.length,0);});

test('cache: 60 s while the market is open, until the next open when closed (at most a day); refresh bypasses; one load at a time',async()=>{
  let now=Date.parse('2026-12-11T15:00:00Z'),open=true,loads=0;const clock={open:()=>open,nextOpen:(m,t)=>t+5*3600000};
  const cache=new IndexCandleCache(async(index,period)=>{loads++;return {index,period,rows:[],dropped:0,calls:1};},clock,()=>now);
  const [a,b]=await Promise.all([cache.get('SPX','D'),cache.get('SPX','D')]);assert.equal(loads,1);assert.equal(a.market,'US');assert.equal(a.open,true);assert.equal(b.cached,false);
  now+=59000;assert.equal((await cache.get('SPX','D')).cached,true);now+=2000;await cache.get('SPX','D');assert.equal(loads,2);
  await cache.get('SPX','D',{refresh:true});assert.equal(loads,3);
  open=false;now+=61000;await cache.get('SPX','D');assert.equal(loads,4);now+=4*3600000;assert.equal((await cache.get('SPX','D')).cached,true);now+=3600001;await cache.get('SPX','D');assert.equal(loads,5);
  assert.equal(cache.entries.size,1);await cache.get('KOSPI','W');assert.equal((await cache.get('KOSPI','W')).market,'KR');});
test('freshUntil: closed with no next open in sight keeps it at most a day',()=>{
  assert.equal(freshUntil('VIX',1000,{open:()=>false,nextOpen:()=>null}),1000+60000);assert.equal(freshUntil('VIX',0,{open:()=>false,nextOpen:()=>9*86400000}),86400000);});
test('a failed load is not cached',async()=>{let fail=true,loads=0;const cache=new IndexCandleCache(async()=>{loads++;if(fail)throw new Error('KIS_NOT_CONNECTED');return {index:'SPX',period:'D',rows:[],dropped:0,calls:1};},{open:()=>true,nextOpen:()=>null},()=>0);
  await assert.rejects(cache.get('SPX','D'),/KIS_NOT_CONNECTED/);fail=false;await cache.get('SPX','D');assert.equal(loads,2);});
