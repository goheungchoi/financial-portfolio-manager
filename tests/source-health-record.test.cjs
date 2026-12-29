// Which data sources answer (design 3b): the counting, when a source is down, the alerts, the card and what the trading
// review is given. Invented stocks, hosts and codes throughout.
const test=require('node:test');const assert=require('node:assert/strict');const {DatabaseSync}=require('node:sqlite');
const {SourceHealth,plainName}=require('../electron/source-health.cjs');const {ResearchService}=require('../electron/research-service.cjs');
const DAY=86400000,HOUR=3600000,NOW=Date.parse('2026-12-01T03:00:00Z');// noon in Korea
function health({db=new DatabaseSync(':memory:'),ready=()=>true,fomcEnd=()=>'2028-01-26'}={}){const state={now:NOW};const make=()=>new SourceHealth(db,{clock:()=>state.now,ready,fomcEnd});
  const sent=[];return {h:make(),again:make,state,db,sent,check:h=>h.check((id,message)=>sent.push(message))};}
const row=(h,s,x)=>{const r=h.row(s,x);return r&&[r.failures,r.symbols,r.lastCode];};

test('down: 3 Korean calendar days of failures only, from 3 stocks or 10 failures; a single-request source from 3 failures',()=>{
  // [source, failures as [hours from the start, stock], down]
  const at=(...h)=>h.map((x,i)=>[x,'99000'+i]);
  for(const [name,source,fails,down] of [
    ['3 stocks over 3 days','KIS',at(0,30,72),true],['3 stocks over 2 days','KIS',at(0,24,48),false],
    ['2 stocks, 3 failures','KIS',[[0,'990001'],[30,'990002'],[72,'990001']],false],
    ['1 stock, 9 failures','KIS',Array.from({length:9},(_,i)=>[i*9,'990001']),false],['1 stock, 10 failures','KIS',Array.from({length:10},(_,i)=>[i*8,'990001']),true],
    ['Friday failures and one on Monday: 2 days','KIS',[[0,'990001'],[0,'990002'],[0,'990003'],[72,'990001']],false],
    ['calendar days, not 72 hours: 23:00 to 01:00','KIS',[[11,'990001'],[20,'990002'],[61,'990003']],true],
    ['a single-request source, 3','FRED',[[0],[30],[72]],true],['a single-request source, 2','FRED',[[0],[72]],false],
  ]){const {h,state}=health();for(const [hours,symbol] of fails){state.now=NOW+hours*HOUR;h.fail(source,source==='KIS'?'daily':'calendar','REQUEST_FAILED',symbol);}
    assert.equal(h.down().length>0,down,name);}
});
test('a success clears the failures; causes on this side, a confirmed none and the app\'s own wait are not counted',()=>{
  const {h,state}=health();h.fail('KIS','daily','INVALID_RESPONSE','990001');h.fail('KIS','daily',new Error('EMPTY_REPLY'),'990002');h.fail('KIS','daily','EMPTY_REPLY','990002');
  assert.deepEqual(row(h,'KIS','daily'),[3,2,'EMPTY_REPLY']);
  for(const code of ['KIS_NOT_CONNECTED','BROKER_UNAVAILABLE','DART_KEY_MISSING','SEC_CONTACT_MISSING','NOT_IN_DART','NO_FINANCIAL_REPORT','NOT_AN_ETF','INSUFFICIENT_HISTORY','NETWORK_UNAVAILABLE','WORKER_EXITED','DART_KEY_INVALID','DART_LIMIT','DART_RATE_LIMITED'])h.fail('KIS','daily',code,'990003');
  h.fail('KIS','daily',Object.assign(new Error('RATE_LIMITED'),{notSent:true}),'990003');assert.deepEqual(row(h,'KIS','daily'),[3,2,'EMPTY_REPLY']);
  h.fail('KIS','daily',new Error('RATE_LIMITED'),'990003');assert.deepEqual(row(h,'KIS','daily'),[4,3,'RATE_LIMITED'],'refused by the source itself');
  state.now+=HOUR;h.ok('KIS','daily');const r=h.row('KIS','daily');assert.deepEqual([r.firstFailAt,r.lastFailAt,r.failures,r.symbols,r.lastCode,r.seen,r.lastOkAt],[null,null,0,0,null,null,NOW+HOUR]);
});
test('one alert per source and down period, one line when it answers again, none at the first run; a restart repeats nothing',()=>{
  const x=health();x.check(x.h);assert.deepEqual(x.sent,[]);
  for(const [i,hours] of [0,30,72].entries()){x.state.now=NOW+hours*HOUR;for(const s of ['analysts','estimates'])x.h.fail('KIS',s,'INVALID_RESPONSE','99000'+i);x.check(x.h);}
  assert.deepEqual(x.sent,['Data unavailable: KIS analyst reports, earnings estimates since 1 Dec. Reviews run without it.']);
  const h=x.again();x.check(h);h.fail('KIS','analysts','INVALID_RESPONSE','990009');x.check(h);assert.equal(x.sent.length,1);
  h.ok('KIS','analysts');x.check(h);x.check(x.again());assert.deepEqual(x.sent.slice(1),['KIS analyst reports is answering again.']);
  // Down again later: a new period, a new alert.
  for(const [i,hours] of [80,120,160].entries()){x.state.now=NOW+hours*HOUR;h.fail('KIS','analysts','INVALID_RESPONSE','99000'+i);}x.check(h);assert.equal(x.sent.length,3);
  assert.match(x.sent[2],/^Data unavailable: KIS analyst reports since 4 Dec\./);
  // Failures that never became an alert end without a line.
  const y=health();y.h.fail('SEC','sec','SEC_UNAVAILABLE','990001');y.h.ok('SEC','sec');y.check(y.h);assert.deepEqual(y.sent,[]);
});
test('a source that is not set up, or not asked for 3 days, is not reported as down',()=>{
  let on=true;const {h,state}=health({ready:()=>on});for(const t of [0,30,72]){state.now=NOW+t*HOUR;h.fail('FRED','calendar','REQUEST_FAILED');}
  assert.equal(h.down().length,1);on=false;assert.equal(h.down().length,0);assert.equal(h.view().sources.find(s=>s.id==='FRED').setUp,false);
  on=true;state.now+=3*DAY+1;assert.equal(h.down().length,0);
});
test('news: one row per host, the per-stock headlines as one; a host no longer read is dropped; nothing private is stored',()=>{
  const {h,db}=health();h.news([{section:'feed.example',ok:false,error:new Error('https://feed.example/private?key=abc failed')},{section:'tickers',ok:false,error:new Error('x')},{section:'tickers',ok:true}],['feed.example']);
  h.fail('KIS','daily','EMPTY_REPLY','990001');
  const text=JSON.stringify(db.prepare('SELECT * FROM source_health').all());assert.ok(!/https?:|\?|key=|private|990001/.test(text),text);
  assert.deepEqual(row(h,'NEWS','feed.example'),[1,0,'REQUEST_FAILED']);assert.equal(h.row('NEWS','tickers').failures,0,'one feed answered');
  h.news([],[]);assert.equal(h.row('NEWS','feed.example'),null);
});
test('for the review: null while all answer, at most 5 rows, oldest first, with plain names; the Federal Reserve list from 45 days before its end',()=>{
  const {h,state}=health();assert.equal(h.context(),null);
  const sections=['overview','daily','flows','analysts','market','estimates','dividends'];
  for(const [i,s] of sections.entries())for(const [n,t] of [0,30,72].entries()){state.now=NOW+(t+i)*HOUR;h.fail('KIS',s,'INVALID_RESPONSE','99000'+n);}
  const rows=h.context();assert.equal(rows.length,5);assert.deepEqual(Object.keys(rows[0]),['what','since','note']);assert.deepEqual(rows.slice(0,2).map(r=>[r.what,r.since]),[['KIS stock overviews','2026-12-01'],['KIS daily prices','2026-12-01']]);
  assert.match(rows[4].note,/2 more sources are not listed\.$/);assert.ok(!/INVALID_RESPONSE|990/.test(JSON.stringify(rows)));
  const f=health({fomcEnd:()=>'2027-01-27'});f.state.now=Date.parse('2026-12-13T14:59:00Z');assert.equal(f.h.context(),null,'45 days');assert.equal(f.h.view().fomcEnd,null);
  f.state.now=Date.parse('2026-12-13T15:00:00Z');assert.deepEqual(f.h.context().map(r=>[r.what,r.since]),[['Federal Reserve decision days','2026-12-14']]);assert.equal(f.h.view().fomcEnd,'2027-01-27');
  const sent=[];f.h.check((id,m)=>sent.push(m));assert.deepEqual(sent,[],'no alert for it');
  assert.equal(plainName('INDEX',['SPX']),'KIS index prices: S&P 500');
});

test('the FRED calendar: listing none of the tracked releases yet is an answer; without a key nothing is counted; a bad reading never throws',()=>{
  const {h}=health();const told=(code,access='key')=>h.calendar({calendarAccess:access,errors:code?[{id:'CALENDAR',source:'FRED',code}]:[]});
  told('REQUEST_FAILED','none');assert.equal(h.row('FRED','calendar'),null);told('REQUEST_FAILED');assert.equal(h.row('FRED','calendar').failures,1);
  told('NO_TRACKED_RELEASES');assert.equal(h.row('FRED','calendar').failures,0);told('REQUEST_FAILED');told(null);assert.equal(h.row('FRED','calendar').failures,0);h.calendar(null);h.calendar({calendarAccess:'key'});
});

function research(replies,{provider=async()=>({}),type='stock'}={}){const x=health(),calls=[],bad=[];const state={replies,calls,bad,health:x};
  state.s=new ResearchService({db:x.db,health:x.h,badReply:r=>bad.push([r.section,r.code]),master:{get:()=>({name:'Test',market:'KOSPI',type}),status:()=>({total:0})},dartReady:()=>true,secReady:()=>true,clock:()=>x.state.now,provider,
    kis:async(op,{section})=>{calls.push(section);const r=state.replies[section];if(r instanceof Error)throw r;return r;}});return state;}
test('company research: only a request really made is counted; none stays none; a price source that gives nothing did not answer',async()=>{
  const x=research({analysts:new Error('INVALID_RESPONSE'),dividends:{payments:[]},daily:{closes:[]}});const h=x.health.h;
  await x.s.source('990001','analysts');await x.s.source('990001','analysts');assert.deepEqual([x.calls.length,h.row('KIS','analysts').failures],[1,1],'the back-off asks nothing and counts nothing');
  await x.s.source('990001','dividends');assert.equal(h.row('KIS','dividends').failures,0,'an empty list is an answer');
  await x.s.source('990001','daily');assert.deepEqual(row(h,'KIS','daily'),[1,1,'EMPTY_REPLY']);
  x.replies={analysts:{brokerages:3}};x.health.state.now+=DAY;await x.s.source('990001','analysts');assert.equal(h.row('KIS','analysts').failures,0);
});
test('stocks with no dividends and a few time-outs over 10 days: never down; a list left out proves nothing; an app error is not the source\'s',async()=>{
  const x=research({dividends:{payments:[]}});const h=x.health.h;const late={48:'990001',144:'990002',240:'990003'};let down=false;
  for(let i=0;i<24*14;i++){if(late[i]){x.replies={dividends:new Error('REQUEST_TIMEOUT')};await x.s.source(late[i],'dividends',true);x.replies={dividends:{payments:[]}};}for(const s of ['990001','990002','990003'])await x.s.source(s,'dividends');down||=h.down().length>0;x.health.state.now+=HOUR;}
  assert.equal(down,false);assert.equal(h.row('KIS','dividends').failures,0);
  x.replies={meetings:{meetings:[],listAbsent:true},flows:new Error('x is not a function')};await x.s.source('990001','meetings');assert.equal(h.row('KIS','meetings'),null);
  await x.s.source('990001','flows');assert.equal(h.row('KIS','flows'),null);x.replies={flows:new Error('DATA_SOURCE_UNAVAILABLE')};await x.s.source('990002','flows');assert.equal(h.row('KIS','flows').failures,1,'every part of the section failed');
});
test('a saved copy kept after a reply without its list, or an empty one: counted, given to the KIS failure log, and the section says why',async()=>{
  const x=research({analysts:{brokerages:3}});const h=x.health.h;await x.s.source('990001','analysts');
  x.health.state.now+=2*DAY;x.replies={analysts:{brokerages:0,listAbsent:true}};const s=await x.s.section('990001','analysts');
  assert.deepEqual([s.status,s.stale,s.staleReason],['ok',true,'INVALID_RESPONSE']);assert.deepEqual(x.bad,[['analysts','INVALID_RESPONSE']]);
  x.replies={analysts:{brokerages:0}};await x.s.source('990001','analysts',true);assert.deepEqual(x.bad[1],['analysts','EMPTY_REPLY']);assert.deepEqual(row(h,'KIS','analysts'),[2,1,'EMPTY_REPLY']);
});
test('OpenDART: the filing list, the dividend table and the preliminary figures are counted apart; a stock it does not list is not a failure',async()=>{
  let reply={version:3,filings:[],preliminary:null,earnings:null,dividends:null,missing:[{part:'dividend table',code:'DART_UNAVAILABLE'}]};const x=research({},{provider:async()=>reply});const h=x.health.h;
  await x.s.source('990001','dart');assert.deepEqual([h.row('DART','dart').failures,h.row('DART','dividends').failures,h.row('DART','preliminary')],[0,1,null]);
  reply={status:'unavailable',reason:'NOT_IN_DART'};await x.s.source('990002','dart');assert.equal(h.row('DART','dart').failures,0);
  // Statements that could not be read because the list could not: the list's failure, not the statements'.
  const y=research({},{provider:async()=>{throw new Error('DART_UNAVAILABLE');}});await y.s.source('990001','financials');assert.equal(y.health.h.row('DART','financials'),null);assert.equal(y.health.h.row('DART','dart').failures,1);
});
test('the calendars, index prices and nightly history report to the record',async()=>{
  const x=health();const {readIndexes}=require('../electron/benchmark-refresh.cjs');
  await readIndexes({indexes:['SPX','KOSPI'],startOf:()=>'',end:'',bad:new Map(),health:x.h,save(){},request:async({index})=>{if(index==='SPX')throw new Error('EMPTY_REPLY');return [1];}});
  assert.deepEqual([x.h.row('INDEX','SPX').failures,x.h.row('INDEX','KOSPI').failures],[1,0]);
  const {UsCalendar}=require('../electron/us-calendar.cjs');const c=new UsCalendar(x.db,()=>NOW);await c.refresh({fetcher:async()=>{throw new Error('offline');},known:()=>true,today:'2026-12-01',health:x.h,pause:async()=>{}});assert.equal(x.h.row('NASDAQ','calendar').failures,1);
  const H=require('../electron/history-store.cjs');const r=new H.HistoryRefresher({store:new H.HistoryStore(new DatabaseSync(':memory:')),health:x.h,request:async()=>[],allowed:()=>({ok:true}),closedDays:()=>new Set(),clock:()=>NOW});
  r.plan=[{symbol:'990001',kind:'newest',day:'2026-11-30',end:'2026-11-30'}];r.planAt=NOW;await r.tick();await r.reading;assert.deepEqual(row(x.h,'HISTORY','KR'),[1,1,'EMPTY_REPLY']);
});

test('sourcesDown is left out first when a request would be refused for size, and is never the reason',()=>{
  const rc=require('../electron/review-context.cjs');const base={environment:'kis',positions:{'990001':{quantity:1,note:'w'.repeat(3000)}},universe:[{symbol:'990001'}]},down=[{what:'KIS daily prices',since:'2026-12-01',note:'n'.repeat(90)}];
  const size=rc.wire(base);const with_=o=>rc.shape({...base,sourcesDown:down},o);
  const tight=with_({limit:size,refuse:size});assert.equal(tight.fits,true);assert.ok(!('sourcesDown' in tight.context));assert.deepEqual(tight.steps.at(-1).section,'sourcesDown');
  const roomy=with_({limit:size+500,refuse:size+500});assert.deepEqual(roomy.context.sourcesDown,down);
  const never=with_({limit:size-1,refuse:size-1});assert.equal(never.fits,false);assert.equal(never.fits,rc.shape(base,{limit:size-1,refuse:size-1}).fits);
});
test('sourcesDown: protected and kept whole; it starts no review, is no change to the unchanged-review skip, and is absent while nothing is down',async()=>{
  const rc=require('../electron/review-context.cjs'),G=require('../electron/review-gate.cjs'),T=require('../electron/token-saver.cjs');const down=[{what:'KIS daily prices',since:'2026-12-01',note:'n'}];
  assert.equal(rc.classOf('sourcesDown'),'protective');
  const base={environment:'kis',universe:[{symbol:'990001'}],positions:{},quotes:[{symbol:'990001',price:100}],orders:[]},more={...base,sourcesDown:down};
  assert.deepEqual(G.decisionState(more),G.decisionState(base));assert.deepEqual(T.fingerprint(T.decisionView(more)),T.fingerprint(T.decisionView(base)));
  const {Automation}=require('../electron/automation.cjs');const {PaperEngine}=require('../electron/paper-engine.cjs');
  const run=async source=>{const db=new DatabaseSync(':memory:');let sent=null;const make=(market,symbol)=>({market,enabled:true,getState:()=>({loss:null}),context:async()=>({environment:'kis',market,currency:market==='US'?'USD':'KRW',equity:1000,cash:500,positions:{},universe:[{symbol,price:100}],quotes:[{symbol,price:100,stale:false}],orders:[],risk:{baseline:1000,lossLimit:{mode:'off',value:0}},marketSession:{open:true,status:'open'}}),autoEnabled:true,identity:()=>'acct'+market});
    const a=new Automation(db,new PaperEngine(db,[{symbol:'005930',name:'Fixture',price:100}],()=>[]),{request:async(op,p)=>{sent??=p.context;return {provider:'openai',decision:{action:'Hold',symbol:'',quantity:0,credit:'none',loanDate:'',explanation:'x'}};}},()=>{});
    a.live=make('KR','990001');a.usLive=make('US','NASD:ZZZZ');a.refreshUS=async()=>{};a.fx=()=>({usdKRW:1400,source:'fixture'});a.providerStatus.aiConnected=true;if(source)a.sourceHealth=source;
    a.configure({scope:'both',provider:'openai',shareKisWithOpenAI:true});await a.review();db.close();return sent;};
  const without=await run(null),quiet=await run({context:()=>null}),told=await run({context:()=>down}),broken=await run({context(){throw new Error('x');}});
  assert.ok(without);assert.deepEqual(told.sourcesDown,down);for(const c of [without,quiet,broken])assert.ok(!('sourcesDown' in c));
  assert.deepEqual(Object.keys(told).filter(k=>k!=='sourcesDown'),Object.keys(quiet));
});
