// Replies that look like answers but are not (source health, 3a): an absent list, an empty reply over a saved one, a
// part of a section that could not be read, and the calendars. Invented figures and codes throughout.
const test=require('node:test');const assert=require('node:assert/strict');const {DatabaseSync}=require('node:sqlite');
const insights=require('../electron/kis-insights.cjs');const {ResearchService,digest}=require('../electron/research-service.cjs');
const DAY=86400000,HOUR=3600000,NOW=Date.parse('2026-12-29T03:00:00Z'),SYMBOL='990001';
const closes=n=>Array.from({length:n},(_,i)=>({date:new Date(NOW-(n-i)*DAY).toISOString().slice(0,10),close:100+i%3,value:1e6}));
function service({replies={},provider=async()=>({version:3,filings:[],preliminary:null,earnings:null,dividends:null}),type='stock',db=new DatabaseSync(':memory:'),now=NOW}={}){
  const calls=[],state={now,replies};
  const make=()=>new ResearchService({db,master:{get:()=>({name:'Test',market:'KOSPI',type}),status:()=>({total:0})},dartReady:()=>true,clock:()=>state.now,provider,
    kis:async(op,{section})=>{calls.push(section);const r=state.replies[section];if(r instanceof Error)throw r;return r;}});
  return {s:make(),again:make,state,calls,db};}
const GOOD={overview:{price:100},analysts:{brokerages:3},estimates:{years:['2025']},dividends:{payments:[{recordDate:'2026-06-30'}]},holdings:{holdings:[{symbol:'990002',weightPct:5}]},daily:{closes:closes(30)},'index-daily':{closes:closes(30)},meetings:{meetings:[{date:'2026-03-20',agenda:[]}]},valuation:{version:3,yearEnds:[],monthly:[{month:'2026-11',close:9}]}};
const BARE={overview:{price:null},analysts:{brokerages:0},estimates:{years:[]},dividends:{payments:[]},holdings:{holdings:[]},daily:{closes:[]},'index-daily':{closes:[]},meetings:{meetings:[]},valuation:{version:3,yearEnds:[],monthly:[]}};

test('an empty reply never replaces a saved answer that was not empty: kept and marked for one period, replaced by a second one on a later day',async()=>{
  for(const source of Object.keys(GOOD)){const x=service({replies:{[source]:GOOD[source]}});
    assert.deepEqual((await x.s.source(SYMBOL,source)).data,GOOD[source]);
    x.state.now=Date.parse('2026-12-30T14:50:00Z');x.state.replies={[source]:BARE[source]};// 23:50 in Korea
    const first=await x.s.source(SYMBOL,source);assert.deepEqual([first.data,first.stale,first.staleReason,first.retrievedAt],[GOOD[source],true,'EMPTY_REPLY',NOW],source);
    await x.s.source(SYMBOL,source);assert.equal(x.calls.length,2,source+': not asked again within its period');
    const same=await x.s.source(SYMBOL,source,true);assert.deepEqual([same.data,same.stale],[GOOD[source],true],source+': a second empty reply the same day changes nothing');
    assert.deepEqual(x.s.cached(SYMBOL,source).value,GOOD[source],source+': the mark is not part of the answer');
    x.state.now+=16*60000;assert.equal((await x.s.source(SYMBOL,source,true)).stale,true,source+': 00:06, a later day but 16 minutes on');
    // A restart in between: the time of the first empty reply is kept with the row.
    x.state.now+=12*HOUR;const later=await x.again().source(SYMBOL,source);assert.deepEqual([later.data,later.stale],[BARE[source],undefined],source);
    assert.equal(x.s.cached(SYMBOL,source).emptyReplyAt,undefined);}
});
test('a good reply in between starts the count again; an empty reply with nothing better saved is an answer',async()=>{
  const x=service({replies:{meetings:GOOD.meetings}});await x.s.source(SYMBOL,'meetings');
  for(const [reply,stale] of [[BARE.meetings,true],[GOOD.meetings,undefined],[BARE.meetings,true]]){x.state.now+=2*DAY;x.state.replies={meetings:reply};assert.equal((await x.s.source(SYMBOL,'meetings')).stale,stale);}
  assert.deepEqual(x.s.cached(SYMBOL,'meetings').value,GOOD.meetings);
  const y=service({replies:{meetings:BARE.meetings}});const r=await y.s.source(SYMBOL,'meetings');assert.deepEqual([r.status,r.stale,r.data],['ok',undefined,{meetings:[]}]);
});
test('estimates left out of the reply: no coverage when none were saved, a bad reply when there were, however many days',async()=>{
  const none=service({replies:{estimates:null}});assert.deepEqual([(await none.s.source(SYMBOL,'estimates')).status,none.s.cached(SYMBOL,'estimates').value],['ok',null]);
  const x=service({replies:{estimates:GOOD.estimates}});await x.s.source(SYMBOL,'estimates');x.state.replies={estimates:null};
  for(let i=0;i<3;i++){x.state.now+=DAY;const r=await x.s.source(SYMBOL,'estimates');assert.deepEqual([r.data,r.stale,r.staleReason],[GOOD.estimates,true,'INVALID_RESPONSE']);}
  const read=body=>insights.fetchSection({quotation:async()=>body},SYMBOL,'estimates','2026-12-29');assert.equal(await read({}),null);assert.deepEqual(await read({output4:[]}),{years:[]});
});
test('dividends, meetings, analysts and holdings left out of the reply: none when nothing was saved, a bad reply when something was',async()=>{
  const read=section=>insights.fetchSection({quotation:async(e,tr)=>tr==='FHKST01010100'?{output:{stck_prpr:'100'}}:{}},SYMBOL,section,'2026-12-29');
  for(const [section,field] of [['dividends','payments'],['meetings','meetings'],['analysts','latest'],['holdings','holdings']]){
    const reply=await read(section);assert.equal(reply.listAbsent,true);assert.deepEqual(reply[field],[]);
    const none=service({replies:{[section]:reply}});let r=await none.s.source(SYMBOL,section);assert.deepEqual([r.status,r.stale,r.data[field],'listAbsent' in r.data,'listAbsent' in none.s.cached(SYMBOL,section).value],['ok',undefined,[],false,false],section);
    await none.s.source(SYMBOL,section);assert.equal(none.calls.length,1,section+': not asked again within its period');
    const x=service({replies:{[section]:GOOD[section]}});await x.s.source(SYMBOL,section);x.state.replies={[section]:reply};
    for(let i=0;i<3;i++){x.state.now+=2*DAY;r=await x.s.source(SYMBOL,section);assert.deepEqual([r.data,r.staleReason],[GOOD[section],'INVALID_RESPONSE'],section);}}
  await assert.rejects(insights.fetchSection({quotation:async()=>null},SYMBOL,'meetings','2026-12-29'),/INVALID_RESPONSE/,'no reply at all');
});
test('KIS: an absent container is a bad reply where there is always an answer, an empty list is not',async()=>{
  const full={output:{stck_prpr:'100'},output1:[],output2:[]};
  const run=(section,body,symbol=SYMBOL)=>insights.fetchSection({quotation:async(e,tr)=>tr==='FHKST01010100'&&section!=='overview'?{output:{stck_prpr:'100'}}:body},symbol,section,'2026-12-29');
  for(const [section,symbol] of [['overview'],['daily'],['valuation'],['fund'],['index-daily','0013']])await assert.rejects(run(section,{},symbol),/^Error: INVALID_RESPONSE$/,section);
  assert.deepEqual((await run('daily',full)).closes,[]);assert.deepEqual((await run('meetings',full)).meetings,[]);assert.deepEqual((await run('dividends',full)).payments,[]);assert.equal((await run('analysts',{output:[]})).brokerages,0);
  assert.deepEqual((await run('holdings',{output1:{},output2:[]})).holdings,[]);assert.deepEqual((await run('valuation',full)).monthly,[]);
  await assert.rejects(insights.fetchSection({overseasRequest:async()=>({body:{}})},'NASD:ZZZZ','overview','2026-12-29'),/INVALID_RESPONSE/);
  // One part of a section without its list is named, the rest is used.
  const flows=await insights.fetchSection({quotation:async(e,tr)=>tr==='FHKST01010900'?{output:[{stck_bsop_date:'20261228',frgn_ntby_tr_pbmn:'1',orgn_ntby_tr_pbmn:'1',prsn_ntby_tr_pbmn:'1'}]}:tr==='FHPST04830000'?{}:{output:[]}},SYMBOL,'flows','2026-12-29');
  assert.ok(flows.investors);assert.deepEqual(flows.missing,[{part:'shortSelling',code:'INVALID_RESPONSE'}]);
  const market=await insights.fetchSection({quotation:async(e,tr)=>tr==='FHPUP02140000'?{output1:{bstp_nmix_prpr:'3000'}}:tr==='FHPUP02100000'?{output:{bstp_nmix_prpr:'900'}}:{output:[]}},'MARKET','market','2026-12-29');
  assert.equal(market.breadth.length,2);assert.deepEqual(market.missing,[{part:'KOSPI sectors',code:'INVALID_RESPONSE'}]);
});
test('benchmark closes and the nightly history: no list is a bad reply, an empty newest page a failure',async()=>{
  const {indexHistory}=require('../electron/kis-index.cjs');const ask={index:'KOSPI',start:'2026-12-01',end:'2026-12-29'};
  await assert.rejects(indexHistory({quotation:async()=>({})},ask),/INVALID_RESPONSE/);await assert.rejects(indexHistory({quotation:async()=>({output2:[]})},ask),/EMPTY_REPLY/);await assert.rejects(indexHistory({overseasRequest:async()=>({body:{}})},{...ask,index:'SPX'}),/INVALID_RESPONSE/);
  let n=0;assert.equal((await indexHistory({quotation:async()=>({output2:n++?[]:[{stck_bsop_date:'20261228',bstp_nmix_prpr:'3000'}]})},ask)).length,1,'an empty earlier page ends the reading');
  await assert.rejects(insights.historyPage({quotation:async()=>({})},SYMBOL,'2026-12-28','2026-12-29'),/INVALID_RESPONSE/);
  const {HistoryStore}=require('../electron/history-store.cjs');const store=new HistoryStore(new DatabaseSync(':memory:'));store.put(SYMBOL,closes(30),{day:'2026-12-28'});const before=store.progress(SYMBOL);
  assert.equal(store.put(SYMBOL,[],{day:'2026-12-29'}).failed,'EMPTY_PAGE');assert.deepEqual(store.progress(SYMBOL),before);
  const W=require('../electron/worker-codes.cjs');assert.equal(W.relayCode('index-history',new Error('EMPTY_REPLY')),'EMPTY_REPLY');assert.equal(W.relayCode('research-section',new Error('EMPTY_REPLY')),'EMPTY_REPLY');assert.equal(W.relayCode('place-order',new Error('EMPTY_REPLY')),'REQUEST_FAILED');
});
test('a bad reply is asked for again after an hour while saved data is shown, and for a price history; otherwise after ten minutes',async()=>{
  const bad=()=>Object.assign(new Error('INVALID_RESPONSE'),{code:'INVALID_RESPONSE'}),slow=Object.assign(new Error('RATE_LIMITED'),{code:'RATE_LIMITED'});
  const asked=async(source,reply,saved)=>{const x=service({replies:{[source]:GOOD[source]}});if(saved){await x.s.source(SYMBOL,source);x.state.now+=2*DAY;}x.state.replies={[source]:reply};x.calls.length=0;const end=x.state.now+DAY;for(;x.state.now<end;x.state.now+=5*60000)await x.s.source(SYMBOL,source);return x.calls.length;};
  for(const source of ['overview','estimates','meetings','daily','valuation'])assert.equal(await asked(source,source==='estimates'?null:bad(),true),24,source);
  assert.equal(await asked('overview',BARE.overview,true),12+48,'an empty reply too: hourly until a second one replaces it after 12 hours, then the usual 15 minutes');
  assert.deepEqual([await asked('daily',bad(),false),await asked('valuation',bad(),false),await asked('overview',bad(),false),await asked('daily',slow,true)],[24,24,144,144]);
});
test('benchmarks: a bad index is read again alone after an hour, the others every six hours; a connection failure ends the round',async()=>{
  const {dueIndexes,readIndexes}=require('../electron/benchmark-refresh.cjs');const indexes=['A','B','C'],bad=new Map(),saved=[],asked=[];let now=NOW,answer=i=>i==='B'?new Error('EMPTY_REPLY'):[1];
  const round=(list,more={})=>readIndexes({indexes:list,startOf:i=>'from '+i,end:'2026-12-29',bad,clock:()=>now,save:i=>saved.push(i),request:async r=>{asked.push(r);const v=answer(r.index);if(v instanceof Error)throw v;return v;},...more});
  await round(indexes);assert.deepEqual([saved,[...bad.keys()]],[['A','C'],['B']]);assert.deepEqual(asked[1],{index:'B',start:'from B',end:'2026-12-29'});
  const due=(at,closed=false)=>dueIndexes({indexes,at,bad,now,closedSince:()=>closed});const at=now;
  now+=59*60000;assert.deepEqual(due(at),[]);now+=60000;assert.deepEqual(due(at),['B']);assert.deepEqual(due(at,true),indexes,'after a close, all');
  await round(due(at));assert.deepEqual(due(at),[],'bad again: another hour');now+=HOUR;answer=()=>[1];await round(due(at));assert.equal(bad.size,0);now+=4*HOUR+60000;assert.deepEqual(due(at),indexes);
  saved.length=0;answer=i=>i==='B'?new Error('RATE_LIMITED'):[1];await assert.rejects(round(indexes),/RATE_LIMITED/);assert.deepEqual([saved,bad.size],[['A'],0]);
  await assert.rejects(round(['A'],{current:()=>false}),/ACCOUNT_CHANGED/);assert.deepEqual(saved,['A'],'nothing saved for another account');
});
test('the KIS failure log takes one bad or empty reply an hour per stock and section, and never names the stock',t=>{
  t.mock.timers.enable({apis:['Date'],now:NOW});const {KisService}=require('../electron/kis-service.cjs');const k=Object.create(KisService.prototype);k.workerScript='kis-worker.cjs';const rows=[];k.onFailure=r=>rows.push(r);
  const note=(code,symbol,section='estimates')=>k.noteFailure('research-section',new Error(code),{enqueuedAt:NOW,startedAt:NOW,section,symbol});
  note('INVALID_RESPONSE',SYMBOL);note('INVALID_RESPONSE',SYMBOL);note('EMPTY_REPLY',SYMBOL);assert.equal(rows.length,1);note('INVALID_RESPONSE','990002');note('INVALID_RESPONSE',SYMBOL,'daily');assert.equal(rows.length,3);
  note('RATE_LIMITED',SYMBOL);note('RATE_LIMITED',SYMBOL);assert.equal(rows.length,5,'other codes as before');t.mock.timers.tick(HOUR);note('INVALID_RESPONSE',SYMBOL);assert.equal(rows.length,6);assert.ok(!JSON.stringify(rows).includes('99000'));
});
test('the nightly history: stocks without rows do not pause the reading, other failures in a row still do',async()=>{
  const H=require('../electron/history-store.cjs');const run=async reply=>{const store=new H.HistoryStore(new DatabaseSync(':memory:'));let now=NOW;
    const r=new H.HistoryRefresher({store,request:async()=>{if(reply instanceof Error)throw reply;return reply;},allowed:()=>({ok:true}),closedDays:()=>new Set(),clock:()=>now});
    r.plan=['990001','990002','990003','990004'].map(symbol=>({symbol,kind:'newest',day:'2026-12-28',end:'2026-12-28'}));r.planAt=now;r.progressed=false;
    const task=r.plan.slice();for(const one of task){if(r.pauseUntil>now)break;r.plan=[one];r.planAt=now;await r.tick();await r.reading;now+=60000;}return [r.status.failed,Boolean(r.pauseUntil>now),store.progress('990001').failures];};
  assert.deepEqual(await run([]),[4,false,1]);assert.deepEqual(await run(new Error('INVALID_RESPONSE')),[3,true,1]);
});
test('no prices at all is temporary and asked for again within the hour; a short history is confirmed',async()=>{
  const {kindOf}=require('../electron/waits.cjs');const risk=async n=>{const x=service({replies:{daily:{closes:closes(n)},'index-daily':GOOD['index-daily']}});return {x,r:await x.s.section(SYMBOL,'risk')};};
  const empty=await risk(0),short=await risk(10);assert.equal(empty.r.reason,'EMPTY_REPLY');assert.equal(kindOf('EMPTY_REPLY'),'temporary');assert.equal(short.r.reason,'INSUFFICIENT_HISTORY');assert.equal(kindOf('INSUFFICIENT_HISTORY'),'not-published');
  const asked=x=>x.calls.filter(c=>c==='daily').length;for(const {x} of [empty,short]){x.state.now+=61*60000;await x.s.section(SYMBOL,'risk');}assert.deepEqual([asked(empty.x),asked(short.x)],[2,1]);
});
test('a fund without a NAV: confirmed for an ETN, a bad reply for an ETF',async()=>{
  for(const [type,reason] of [['etn','NOT_AN_ETF'],['etf','INVALID_RESPONSE']]){const x=service({type,replies:{fund:new Error('NOT_AN_ETF'),daily:GOOD.daily}});assert.equal((await x.s.section(SYMBOL,'fund')).reason,reason);}
});
test('events and dividends name the source that could not be read, for the agents too',async()=>{
  const down=Object.assign(new Error('RATE_LIMITED'),{code:'RATE_LIMITED'});const x=service({replies:{meetings:down,dividends:down}});
  const e=await x.s.section(SYMBOL,'events');assert.deepEqual([e.data.meetingsUnavailable,e.data.dividendsUnavailable,e.data.filingsUnavailable],['RATE_LIMITED','RATE_LIMITED',undefined]);
  const d=digest('events',e.data);assert.deepEqual([d.meetingsUnavailable,d.dividendsUnavailable],['RATE_LIMITED','RATE_LIMITED']);
  const fine=await service({replies:{meetings:BARE.meetings,dividends:BARE.dividends}}).s.section(SYMBOL,'events');assert.ok(!('meetingsUnavailable' in fine.data)&&!('dividendsUnavailable' in fine.data));
});
test('OpenDART: a dividend table or preliminary figures that could not be read are named, and the filings still answer',async()=>{
  const {companyFilings}=require('../electron/dart.cjs');const corps={corps:new Map([[SYMBOL,'00990001']]),corpsAt:Date.now()};
  const run=(table,list=[],document=null)=>companyFilings(async url=>{const u=new URL(url),p=u.pathname.split('/').pop();
    if(p==='list.json')return {ok:true,json:async()=>u.searchParams.get('pblntf_ty')==='I'&&list.length?{status:'000',list}:{status:'013'}};
    if(p==='alotMatter.json')return {ok:true,json:async()=>table};return {ok:true,arrayBuffer:async()=>Buffer.from(document)};},'k'.repeat(40),SYMBOL,'2026-12-29',corps);
  assert.equal((await run({status:'013'})).missing,undefined,'no table filed is not a failure');
  for(const [table,code] of [[{status:'020'},'DART_RATE_LIMITED'],[{status:'900'},'DART_UNAVAILABLE'],[{status:'000'},'DART_INVALID_RESPONSE']]){const r=await run(table);assert.deepEqual([r.dividends,r.missing],[null,[{part:'dividend table',code}]]);assert.deepEqual(r.filings,[]);}
  const filing=[{rcept_dt:'20261008',report_nm:'영업(잠정)실적(공정공시)',rcept_no:'20261008000001',flr_nm:'Test'}];
  assert.deepEqual((await run({status:'013'},filing,'<status>020</status>')).missing,[{part:'preliminary earnings',code:'DART_RATE_LIMITED'}]);assert.equal((await run({status:'013'},filing,'<status>014</status>')).missing,undefined,'a document that does not exist is confirmed');
});
test('a partial OpenDART answer keeps the saved table and the figures of the same filing, and is read again after an hour',async()=>{
  const figures=(rceptNo,more)=>({source:{rceptNo},...more});let reply={version:3,filings:[],earnings:null,dividends:{years:[{year:'2025'}]},preliminary:figures('1',{metrics:{}})},n=0;
  const x=service({provider:async()=>{n++;return reply;}});await x.s.source(SYMBOL,'dart');x.state.now+=13*HOUR;
  const lost=no=>({version:3,filings:[{date:'2026-12-29'}],earnings:null,dividends:null,preliminary:figures(no,{unavailable:'DART_UNAVAILABLE'}),missing:[{part:'dividend table',code:'DART_UNAVAILABLE'},{part:'preliminary earnings',code:'DART_UNAVAILABLE'}]});
  reply=lost('1');let r=await x.s.source(SYMBOL,'dart');assert.deepEqual([r.data.dividends,r.data.preliminary,r.data.filings.length],[{years:[{year:'2025'}]},figures('1',{metrics:{}}),1]);
  x.state.now+=59*60000;await x.s.source(SYMBOL,'dart');assert.equal(n,2);x.state.now+=2*60000;reply=lost('2');r=await x.s.source(SYMBOL,'dart');assert.equal(n,3);assert.equal(r.data.preliminary.unavailable,'DART_UNAVAILABLE','another filing: its figures are not the old ones');
  const y=service({provider:async()=>lost('1'),replies:{dividends:BARE.dividends}});assert.equal((await y.s.section(SYMBOL,'dividends')).data.annualReportUnavailable,'DART_UNAVAILABLE');
});
test('the U.S. earnings calendar: a day without its list keeps its dates and counts as a failure only when it had some; success is half the days',async()=>{
  const {UsCalendar}=require('../electron/us-calendar.cjs');const db=new DatabaseSync(':memory:');const c=new UsCalendar(db,()=>NOW);
  const run=(of,cal=c)=>{let i=0;return cal.refresh({fetcher:async url=>{if(url.includes('screener'))return {ok:true,text:async()=>JSON.stringify({data:{rows:[]}})};const v=of(i++,/date=(.*)$/.exec(url)[1]);return v==='down'?{ok:false}:{ok:true,text:async()=>JSON.stringify({data:{rows:v}})};},known:()=>true,today:'2026-12-29',days:9,pause:async()=>{}});};
  assert.deepEqual(await run(()=>null),{read:8,failed:0});assert.equal(c.status().refreshedAt,null,'no day held a list: the refresh failed');assert.ok(c.status().error);
  assert.deepEqual(await run(i=>i===1?[{symbol:'ZZZZ'}]:null),{read:8,failed:0});assert.equal(c.status().refreshedAt,NOW);assert.equal(c.status().error,null);const saved=c.status().companies;assert.equal(saved,1);
  c.setMeta('refreshedAt',1);assert.deepEqual(await run(()=>null),{read:7,failed:1});assert.equal(c.status().companies,1,'the stored day stays');assert.equal(c.status().refreshedAt,1);
  await run(i=>i<5?'down':[]);assert.equal(c.status().refreshedAt,1,'3 of 8 days');await run(i=>i<4?'down':[]);assert.equal(c.status().refreshedAt,NOW,'4 of 8 days');
});
test('the release calendar: none of the tracked releases in 45 days: FRED dates still ahead stay, with their age, and the agencies give the rest',async()=>{
  const {fetchMacro,MacroStore,FOMC}=require('../electron/macro.cjs');const db=new DatabaseSync(':memory:');let now=Date.parse('2026-12-20T03:00:00Z');const store=new MacroStore(db,()=>now);
  const read=async rows=>store.save(await fetchMacro(async url=>new URL(url).pathname==='/fred/releases/dates'?{ok:true,json:async()=>({release_dates:rows})}:{ok:false,status:500},{now,fredKey:'a'.repeat(32)}));
  const good=await read([{release_name:'Consumer Price Index',date:'2026-12-22'},{release_name:'Employment Situation',date:'2027-01-08'}]);assert.equal(good.calendarReadAt,now);assert.ok(!good.errors.some(e=>e.id==='CALENDAR'));
  const last=now;now=NOW;for(let i=0;i<2;i++){const bad=await read([{release_name:'Some Regional Survey',date:'2026-12-30'}]);
    assert.ok(!bad.errors.some(e=>e.id==='CALENDAR'));assert.deepEqual(bad.calendar.filter(e=>/FRED|Federal/.test(e.source)).map(e=>e.date+' '+e.event),['2027-01-08 U.S. jobs report','2027-01-27 FOMC decision'],'no agency row for the jobs report: FRED has a date');assert.equal(bad.agencyDates,'some');assert.equal(bad.calendarReadAt,last);}
  assert.match(store.context().note,/those it does not list yet are shown from the agencies' published schedules\.$/);assert.deepEqual(store.context().upcoming,[{date:'2027-01-05',event:'U.S. job openings (JOLTS)'},{date:'2027-01-08',event:'U.S. jobs report'}]);
  assert.equal(FOMC.filter(d=>d.startsWith('2027')).length,8);assert.ok(FOMC.every((d,i)=>!i||d>FOMC[i-1])&&FOMC.every(d=>new Date(d+'T00:00:00Z').getUTCDay()===3),'Wednesdays, in order');
});
