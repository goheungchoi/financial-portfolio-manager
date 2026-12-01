// Item 7c, stage L1: KIS's whole lending list read once each Korean trading day (electron/lend-list.cjs), each page its
// own queued request; stored only, never read by the order path. A stand-in KIS; made-up 99xxxx stocks and figures.
const test=require('node:test'),assert=require('node:assert/strict');const {DatabaseSync}=require('node:sqlite');const fs=require('node:fs'),path=require('node:path');
const {LendList}=require('../electron/lend-list.cjs');const R=require('../electron/short-rules.cjs');
const row=(code,tradable,extra={})=>({pdno:code,prdt_name:'Fixture '+code,psbl_yn:'Y',trad_psbl_qty2:String(tradable),lmt_qty1:String(tradable),use_qty1:'0',bass_dt:'20991231',...extra});
// A stand-in for kisService.request('lend-list-page', …): pages[i] = {rows, more, fk, nk}; records what each call sent.
function kis(pages,{failAt=null}={}){const sent=[];return {sent,page:async p=>{sent.push(p);const i=sent.length-1;if(i===failAt)throw new Error('BROKER_UNAVAILABLE');const pg=pages[Math.min(i,pages.length-1)];
  return {rows:pg.rows,output2:[{tot_stup_lmt_qty:'90',brch_lmt_qty:'10',rqst_psbl_qty:'80'}],more:pg.more,keyNames:['ctx_area_fk200','ctx_area_nk100'],fk:pg.fk??null,nk:pg.nk??null};}};}
const fast={wait:async()=>{},gapMs:0};
const setup=(now=Date.parse('2099-03-02T03:00:00Z'))=>{const db=new DatabaseSync(':memory:');const c={now};const L=new LendList(db,{clock:()=>c.now});return {db,L,c};};

test('three pages through KIS\'s continuation keys: stored whole, a repeated row counted (last wins), a row that does not parse skipped, the key names logged once',async()=>{
  const {L}=setup();const logs=[];
  const k=kis([{rows:[row('990001',100),row('990002',0)],more:true,fk:'F1',nk:'N1'},{rows:[row('990002',5),{pdno:'bad'},row('990003',7)],more:true,fk:'F2',nk:'N2'},{rows:[row('990004',9,{bass_dt:''})],more:false}]);
  const r=await L.readWhole({page:k.page,log:(t,b)=>logs.push(b),...fast});
  assert.deepEqual({complete:r.complete,pages:r.pages,rows:r.rows,repeats:r.repeats,skipped:r.skipped},{complete:true,pages:3,rows:4,repeats:1,skipped:1});
  assert.deepEqual(k.sent,[{fk:'',nk:'',continuation:''},{fk:'F1',nk:'N1',continuation:'N'},{fk:'F2',nk:'N2',continuation:'N'}],'the keys sent back, continuation N after the first page');
  assert.equal(logs.filter(b=>/continuation keys/.test(b)).length,1);assert.match(logs[0],/ctx_area_fk200, ctx_area_nk100/);assert.ok(!logs.some(b=>/F1|N1/.test(b)),'never the key values');
  const rows=L.rows();assert.deepEqual(rows.map(x=>[x.symbol,x.tradable]),[['990001',100],['990002',5],['990003',7],['990004',9]],'the repeated 990002: the last page\'s figure');
  assert.equal(rows[0].baseDate,'20991231');assert.equal(rows[3].baseDate,null,'a blank bass_dt kept blank');
  const read=L.reads(1)[0];assert.equal(read.state,'complete');assert.deepEqual(read.output2,[{tot_stup_lmt_qty:'90',brch_lmt_qty:'10',rqst_psbl_qty:'80'}],'output2 as KIS gave it');
});

test('a complete read replaces the whole list; a partial one updates only its own rows',async()=>{
  const {L}=setup();await L.readWhole({page:kis([{rows:[row('990001',1),row('990009',1)],more:false}]).page,...fast});
  await L.readWhole({page:kis([{rows:[row('990001',2)],more:false}]).page,...fast});assert.deepEqual(L.rows().map(x=>x.symbol),['990001'],'990009 gone: not on the new whole list');
  const r=await L.readWhole({page:kis([{rows:[row('990005',3)],more:true,fk:'F',nk:'N'},{rows:[row('990006',4)],more:true}],{failAt:1}).page,...fast});
  assert.equal(r.complete,false);assert.equal(r.reason,'page failed');assert.equal(r.error,'BROKER_UNAVAILABLE');
  assert.deepEqual(L.rows().map(x=>[x.symbol,x.tradable]),[['990001',2],['990005',3]],'partial: its own rows added, nothing removed');assert.equal(L.reads(1)[0].state,'partial');
});

test('it stops partial when KIS says more with no keys, when the keys do not change, or at the page cap; never loops',async()=>{
  let {L}=setup();let r=await L.readWhole({page:kis([{rows:[row('990001',1)],more:true}]).page,...fast});assert.deepEqual([r.complete,r.reason,r.pages],[false,'more without keys',1]);
  ({L}=setup());r=await L.readWhole({page:kis([{rows:[row('990001',1)],more:true,fk:'F',nk:'N'}]).page,...fast});assert.deepEqual([r.complete,r.reason,r.pages],[false,'keys repeated',2]);
  ({L}=setup());let i=0;r=await L.readWhole({page:async()=>({rows:[row('9900'+String(10+(i%80)),1)],more:true,fk:'F'+(++i),nk:'N'+i}),pageCap:7,...fast});assert.deepEqual([r.complete,r.reason,r.pages],[false,'page cap',7]);
  // The time cap.
  const s=setup();let t=0;r=await s.L.readWhole({page:async()=>{s.c.now+=200000;return {rows:[row('99000'+(++t%9),1)],more:true,fk:'F'+t,nk:'N'+t};},...fast});assert.equal(r.reason,'time cap');
});

test('a read the app\'s close cut short is marked partial (interrupted) at the next start, with nothing of it stored',()=>{
  const db=new DatabaseSync(':memory:');new LendList(db);db.prepare('INSERT INTO lend_list_reads(day,startedAt,payload) VALUES(?,?,?)').run('2099-03-02',1,JSON.stringify({day:'2099-03-02',startedAt:1,state:'running',complete:false}));
  const L=new LendList(db);const r=L.reads(1)[0];assert.deepEqual([r.state,r.complete,r.reason],['partial',false,'interrupted']);assert.deepEqual(L.rows(),[]);
});

test('when it is due: short selling on, connected, a Korean trading day, from 08:40 KST, no complete read today, at most 3 tries 10 minutes apart',async()=>{
  const at=(hm)=>Date.parse(`2099-03-02T${hm}:00+09:00`);const {L,c}=setup(at('08:41'));const on={shortsOn:true,connected:true,tradingDay:true};
  assert.equal(L.due({...on,now:at('08:39')}),false,'before 08:40');assert.equal(L.due({...on,shortsOn:false,now:at('09:00')}),false,'short selling off: no lending call');
  assert.equal(L.due({...on,tradingDay:false,now:at('09:00')}),false,'a closed day');assert.equal(L.due({...on,connected:false,now:at('09:00')}),false);assert.equal(L.due({...on,now:at('08:41')}),true);
  for(const [hm,want] of [['08:41',true],['08:45',false],['08:52',true],['09:03',false],['09:12',true],['09:30',false]]){c.now=at(hm);const due=L.due({...on,now:c.now});assert.equal(due,want,hm);if(due)await L.readWhole({page:kis([{rows:[]}],{failAt:0}).page,...fast});}
  assert.equal(L.readsOn('2099-03-02').length,3,'3 tries, then left until tomorrow');assert.equal(L.due({...on,now:at('09:20')+86400000}),true,'the next day');
  const d=setup(at('09:20'));await d.L.readWhole({page:kis([{rows:[row('990001',1)],more:false}]).page,...fast});assert.equal(d.L.due({...on,now:at('10:00')}),false,'a complete read today: no more');
});

test('each page is its own queued request: a stop sent mid-read goes before the next page, and an order\'s check-to-placement is never split by a page',async()=>{
  const {KisService}=require('../electron/kis-service.cjs');const sleep=ms=>new Promise(r=>setTimeout(r,ms));const s=new KisService();const starts=[];
  s.send=async(op,p)=>{starts.push(op);await sleep(op==='lend-list-page'?15:5);return op==='lend-list-page'?{rows:[row('9900'+String(10+starts.length).slice(-2),1)],more:starts.filter(x=>x==='lend-list-page').length<4,fk:'F'+starts.length,nk:'N'+starts.length}:{};};
  const {L}=setup();const read=L.readWhole({page:p=>s.request('lend-list-page',p),wait:sleep,gapMs:3});
  await sleep(20);const stop=s.hold(async()=>{await s.request('prepare-order',{});return s.request('place-order',{});},{label:'Stop 990001'});
  await Promise.all([read,stop]);const i=starts.indexOf('prepare-order');
  assert.equal(starts[i+1],'place-order','nothing between the stop\'s check and its placement');assert.ok(i>0&&starts.slice(0,i).includes('lend-list-page')&&starts.slice(i+2).includes('lend-list-page'),`the stop between pages: ${starts.join(',')}`);
  assert.equal(starts.filter(x=>x==='lend-list-page').length,4);
});

test('the order path never reads the stored list: zeros stored and a short the live read allows is allowed; large numbers stored and one it refuses is refused',async()=>{
  const {L}=setup();await L.readWhole({page:kis([{rows:[row('990001',0)],more:false}]).page,...fast});
  const now=Date.now();const live=R.parseBorrowable(row('990001',50),now,R.lendExchange('KOSPI'));assert.equal(R.borrowable(live,10,now,{symbol:'990001',market:'KOSPI'}).ok,true);
  await L.readWhole({page:kis([{rows:[row('990002',999999)],more:false}]).page,...fast});const none=R.parseBorrowable(row('990002',0),now,R.lendExchange('KOSPI'));assert.equal(R.borrowable(none,10,now,{symbol:'990002',market:'KOSPI'}).ok,false);
  // No order, stop, sizing or credit path refers to the stored list.
  for(const f of ['short-rules.cjs','live-engine.cjs','kis-client.cjs','automation.cjs','funding-ledger.cjs','credit-paths.cjs','agent-desk.cjs'])assert.ok(!/lend_list|lendList\b|LendList/.test(fs.readFileSync(path.join(__dirname,'../electron',f),'utf8').replace(/automation\.lendList=lendList/,'').replace(/^.*lendingFacts\(symbols\)\{.*$/m,'')),f);
  // Stage L3: automation reads the list only to build the review's and the scout's `lending` facts (that one method).
  assert.equal((fs.readFileSync(path.join(__dirname,'../electron/automation.cjs'),'utf8').match(/this\.lendList\b/g)??[]).length,2,'only inside lendingFacts');
  const main=fs.readFileSync(path.join(__dirname,'../electron/main.cjs'),'utf8');assert.ok(main.includes("shortsOn:automation.shortsEnabled?.()===true,connected:kisState.status==='connected'&&Boolean(kisState.snapshot?.accountKey)&&kisState.snapshot?.environment==='live',"),'gated by the short-selling switch, the live account only');
  assert.ok(main.includes("if(!lendList.due(g))return;startLendRead('daily',g.stillOk);")&&main.includes("if(!lendList.refreshDue({...g,needed:true}))return false;startLendRead('refresh',g.stillOk);"),'the daily read and the refresh share the gates');
  assert.ok(main.includes("const r=await kisService.request('lend-list-page',p);"),'each page through the queued KIS line');assert.ok(main.includes("throw new Error('ACCOUNT_CHANGED')"),'another account mid-read ends it');
});

test('the client\'s page read: no stock given, the keys sent back under the request\'s names, tr_cont N after the first page, the body\'s key names returned',async()=>{
  const {KisReadOnlyClient}=require('../electron/kis-client.cjs');const calls=[];let n=0;
  const c=new KisReadOnlyClient({environment:'mock',appKey:'fixture-key',appSecret:'fixture-secret',accountNumber:'12345678',accountProductCode:'01'},async(url,options)=>{calls.push({url,options});
    if(url.endsWith('/oauth2/tokenP'))return new Response(JSON.stringify({access_token:'t',expires_in:3600}),{headers:{tr_cont:''}});n++;
    return new Response(JSON.stringify({rt_cd:'0',output1:[row('99001'+n,n)],output2:[{x:'1'}],ctx_area_fk200:n===1?'K1':'',ctx_area_nk100:n===1?'K2':''}),{headers:{tr_cont:n===1?'M':'D'}});},async()=>{});
  await c.authenticate();const p1=await c.lendListPage();assert.deepEqual([p1.more,p1.fk,p1.nk,p1.keyNames],[true,'K1','K2',['ctx_area_fk200','ctx_area_nk100']]);
  const p2=await c.lendListPage({fk:p1.fk,nk:p1.nk,continuation:'N'});assert.equal(p2.more,false);
  const reqs=calls.filter(x=>x.url.includes('lendable-by-company'));const q=i=>new URL(reqs[i].url).searchParams;
  assert.deepEqual([q(0).get('PDNO'),q(0).get('EXCG_DVSN_CD'),q(0).get('CTX_AREA_FK200'),q(0).get('CTX_AREA_NK100'),reqs[0].options.headers.tr_cont,reqs[0].options.headers.tr_id],['','00','','','','CTSC2702R']);
  assert.deepEqual([q(1).get('CTX_AREA_FK200'),q(1).get('CTX_AREA_NK100'),reqs[1].options.headers.tr_cont],['K1','K2','N']);
});

test('the review of L1: the opening rush is quiet, a request-limit refusal ends the day, a store failure and a start failure leave nothing stuck, skipped rows are said',async()=>{
  const at=hm=>Date.parse(`2099-03-02T${hm}:00+09:00`);const on={shortsOn:true,connected:true,tradingDay:true};
  let {L,c}=setup(at('08:56'));assert.equal(L.due({...on,now:at('08:56')}),false,'08:55-09:10 quiet');assert.equal(L.due({...on,now:at('09:10')}),true);
  // A page refused for KIS's request limit: partial, and no more tries today.
  c.now=at('09:10');const r=await L.readWhole({page:async()=>{throw new Error('RATE_LIMITED');},...fast});assert.deepEqual([r.complete,r.error],[false,'RATE_LIMITED']);
  assert.equal(L.due({...on,now:at('11:00')}),false,'the rest of the day');assert.equal(L.due({...on,now:at('11:00')+86400000}),true,'tomorrow');
  // A start that cannot be recorded leaves no running flag behind.
  ({L}=setup());const orig=L.db.prepare.bind(L.db);L.db.prepare=q=>{if(/INSERT INTO lend_list_reads/.test(q))throw new Error('SQLITE_BUSY');return orig(q);};
  await assert.rejects(L.readWhole({page:kis([{rows:[],more:false}]).page,...fast}),/SQLITE_BUSY/);assert.equal(L.running,false);L.db.prepare=orig;
  // A store that fails: rolled back, and the read recorded partial ("store failed"), not left running.
  ({L}=setup());const p=L.db.prepare.bind(L.db);L.db.prepare=q=>{if(/INSERT INTO lend_list\(symbol/.test(q))throw new Error('SQLITE_FULL');return p(q);};
  await assert.rejects(L.readWhole({page:kis([{rows:[row('990001',1)],more:false}]).page,...fast}),/SQLITE_FULL/);L.db.prepare=p;
  assert.deepEqual([L.reads(1)[0].state,L.reads(1)[0].reason],['partial','store failed']);assert.deepEqual(L.rows(),[]);assert.equal(L.running,false);
  // Rows that do not parse are said once.
  ({L}=setup());const logs=[];await L.readWhole({page:kis([{rows:[row('990001',1),{pdno:'Q500001'}],more:false}]).page,log:(t,b)=>logs.push(b),...fast});assert.ok(logs.some(b=>/1 row of KIS's list could not be read/.test(b)));
});

test('the planner\'s review of L1: an empty read never wipes the list; the quiet time and the switches are checked before each page; cycling keys and empty pages end it; odd quantities are skipped',async()=>{
  // 1. A read with no rows is partial ("empty"), never a replacement, and counts as a try; a complete read says both counts.
  let {L}=setup();const logs=[];await L.readWhole({page:kis([{rows:[row('990001',1),row('990002',2)],more:false}]).page,log:(t,b)=>logs.push(b),...fast});
  let r=await L.readWhole({page:kis([{rows:[],more:false}]).page,log:(t,b)=>logs.push(b),...fast});assert.deepEqual([r.complete,r.reason],[false,'empty']);
  r=await L.readWhole({page:async()=>null,...fast});assert.deepEqual([r.complete,r.reason],[false,'empty'],'a null page reply');
  assert.deepEqual(L.rows().map(x=>x.symbol),['990001','990002'],'the stored list kept');
  await L.readWhole({page:kis([{rows:[row('990003',1)],more:false}]).page,log:(t,b)=>logs.push(b),...fast});assert.ok(logs.some(b=>/^Read: 1 stocks from 1 page; 2 were stored before\./.test(b)),logs.join(' | '));
  // 2. A read that reaches 08:55 stops; one whose switch turns off mid-read stops.
  const at=hm=>Date.parse(`2099-03-02T${hm}+09:00`);const q=setup(at('08:54:58'));let n=0;
  r=await q.L.readWhole({page:async()=>{q.c.now+=1500;n++;return {rows:[row('99001'+n,1)],more:true,fk:'F'+n,nk:'N'+n};},...fast});assert.deepEqual([r.complete,r.reason,r.pages],[false,'quiet time',2]);
  ({L}=setup());let on=true;n=0;r=await L.readWhole({page:async()=>{n++;on=false;return {rows:[row('99002'+n,1)],more:true,fk:'F'+n,nk:'N'+n};},stillOk:()=>on?null:'short selling turned off',...fast});
  assert.deepEqual([r.complete,r.reason,r.pages],[false,'short selling turned off',1]);
  // 4. Keys cycling A, B, A; empty pages that keep saying more.
  ({L}=setup());const ks=[['A','a'],['B','b'],['A','a']];n=0;r=await L.readWhole({page:async()=>{const k=ks[n++];return {rows:[row('99003'+n,1)],more:true,fk:k[0],nk:k[1]};},...fast});assert.deepEqual([r.reason,r.pages],['keys repeated',3]);
  ({L}=setup());n=0;r=await L.readWhole({page:async()=>({rows:[],more:true,fk:'F'+(++n),nk:'N'+n}),...fast});assert.deepEqual([r.reason,r.pages],['empty pages',2]);
  // 5. Odd quantities: a 30-digit one, a negative, a non-number: skipped and counted, never stored.
  ({L}=setup());r=await L.readWhole({page:kis([{rows:[row('990004',5),row('990005','1'.repeat(30)),row('990006',-3),row('990007',1,{lmt_qty1:'abc'})],more:false}]).page,...fast});
  assert.deepEqual([r.rows,r.skipped],[1,3]);assert.deepEqual(L.rows().map(x=>x.symbol),['990004']);
});

test('a list page has its own short bound: 5 s by default, no retry; through the real line a stop behind a hanging page starts as soon as it ends',async()=>{
  const {KisReadOnlyClient}=require('../electron/kis-client.cjs');let calls=0;
  const c=new KisReadOnlyClient({environment:'mock',appKey:'fixture-key',appSecret:'fixture-secret',accountNumber:'12345678',accountProductCode:'01'},async(url,options)=>{
    if(url.endsWith('/oauth2/tokenP'))return new Response(JSON.stringify({access_token:'t',expires_in:3600}),{headers:{tr_cont:''}});calls++;
    return new Promise((_,reject)=>options.signal.addEventListener('abort',()=>reject(options.signal.reason)));},async()=>{});
  await c.authenticate();const t0=Date.now();await assert.rejects(c.lendListPage({timeoutMs:60}));assert.ok(Date.now()-t0<2000,'ended at its own bound');assert.equal(calls,1,'no retry');
  assert.match(require('node:fs').readFileSync(require('node:path').join(__dirname,'../electron/kis-client.cjs'),'utf8'),/async lendListPage\(\{fk='',nk='',continuation='',timeoutMs=5000\}=\{\}\)/);
  const {KisService}=require('../electron/kis-service.cjs');const sleep=ms=>new Promise(r=>setTimeout(r,ms));const s=new KisService();const starts=[];
  s.send=async op=>{starts.push([op,Date.now()]);if(op==='lend-list-page'){await sleep(80);throw new Error('REQUEST_TIMEOUT');}await sleep(2);return {};};
  const {L}=setup();const read=L.readWhole({page:p=>s.request('lend-list-page',p),...fast});await sleep(10);
  const stop=s.hold(async()=>{await s.request('prepare-order',{});return s.request('place-order',{});},{label:'Stop 990001'});const [rr]=await Promise.all([read,stop]);
  const pageAt=starts.find(x=>x[0]==='lend-list-page')[1],stopAt=starts.find(x=>x[0]==='prepare-order')[1];assert.ok(stopAt-pageAt<200,`the stop waited ${stopAt-pageAt} ms`);
  assert.deepEqual([rr.complete,rr.reason,rr.error],[false,'page failed','REQUEST_TIMEOUT']);
});

test('an ended sign-in at a list page: one send, no token request inside the page, the read partial; a quotation\'s renewal is unchanged',async()=>{
  const {KisReadOnlyClient}=require('../electron/kis-client.cjs');const mk=()=>{const log=[];let pageCalls=0;
    const c=new KisReadOnlyClient({environment:'mock',appKey:'fixture-key',appSecret:'fixture-secret',accountNumber:'12345678',accountProductCode:'01'},async(url)=>{
      if(url.endsWith('/oauth2/tokenP')){log.push('token');return new Response(JSON.stringify({access_token:'t'+log.length,expires_in:3600}),{headers:{tr_cont:''}});}
      log.push('page');pageCalls++;if(pageCalls===1)return new Response(JSON.stringify({rt_cd:'1',msg_cd:'EGW00123',msg1:'expired'}),{status:200,headers:{tr_cont:''}});
      return new Response(JSON.stringify({rt_cd:'0',output1:[row('990001',1)],output2:[]}),{headers:{tr_cont:''}});},async()=>{});return {c,log};};
  let {c,log}=mk();await c.authenticate();await assert.rejects(c.lendListPage(),e=>e.brokerCode==='EGW00123');assert.deepEqual(log,['token','page'],'one page send; no token request inside the page');
  const {L}=setup();({c,log}=mk());await c.authenticate();const r=await L.readWhole({page:p=>c.lendListPage(p),...fast});assert.equal(r.complete,false);assert.equal(r.reason,'page failed');
  // Any other caller still renews and resends: a quotation (the per-stock lending read).
  ({c,log}=mk());const read=await c.getLendable('990001','KOSPI');assert.equal(read.symbol,'990001');assert.deepEqual(log,['token','page','token','page'],'renewed and sent again');
});

test('a list page never signs in: no valid token held gives no token request and no page send; a valid token gives the page',async()=>{
  const {KisReadOnlyClient}=require('../electron/kis-client.cjs');const log=[];
  const c=new KisReadOnlyClient({environment:'mock',appKey:'fixture-key',appSecret:'fixture-secret',accountNumber:'12345678',accountProductCode:'01'},async(url)=>{
    if(url.endsWith('/oauth2/tokenP')){log.push('token');return new Response(JSON.stringify({access_token:'t',expires_in:3600}),{headers:{tr_cont:''}});}
    log.push('page');return new Response(JSON.stringify({rt_cd:'0',output1:[row('990001',1)],output2:[]}),{headers:{tr_cont:''}});},async()=>{});
  await assert.rejects(c.lendListPage(),/TOKEN_NOT_HELD/);assert.deepEqual(log,[],'nothing sent, no sign-in');
  const {L}=setup();const r=await L.readWhole({page:p=>c.lendListPage(p),...fast});assert.deepEqual([r.complete,r.reason,r.error],[false,'page failed','TOKEN_NOT_HELD']);assert.deepEqual(log,[]);
  await c.authenticate();const p=await c.lendListPage();assert.equal(p.rows.length,1);assert.deepEqual(log,['token','page']);
});

test('stage L2: a refresh re-reads the whole list when needed, in the session after the quiet time, 10 minutes after the last read of any kind, at most 12 a day, none after a request-limit refusal',async()=>{
  const at=hm=>Date.parse(`2099-03-02T${hm}:00+09:00`);const on={needed:true,shortsOn:true,connected:true,tradingDay:true};const {L,c}=setup(at('09:20'));
  assert.equal(L.refreshDue({...on,now:at('09:05')}),false,'the quiet time');assert.equal(L.refreshDue({...on,now:at('15:30')}),false,'after the close: no short can be sent');
  assert.equal(L.refreshDue({...on,now:at('08:45')}),false,'before the session: the daily read covers the scout\'s pre-open run');
  for(const k of ['needed','shortsOn','connected','tradingDay'])assert.equal(L.refreshDue({...on,[k]:false,now:at('09:20')}),false,k+' off: no call');
  // The 10-minute rule at its edges, against the last read of any kind, whatever its outcome.
  c.now=at('09:20');await L.readWhole({page:kis([{rows:[]}],{failAt:0}).page,kind:'daily',...fast});
  assert.equal(L.refreshDue({...on,now:at('09:20')+599999}),false,'9:59.999 after');assert.equal(L.refreshDue({...on,now:at('09:30')}),true,'10:00 after');
  // Refreshes do not count against the daily read's 3 tries, and have their own bound.
  for(let i=0;i<12;i++){c.now=at('09:30')+i*600000;assert.equal(L.refreshDue({...on,now:c.now}),true,'refresh '+(i+1));await L.readWhole({page:kis([{rows:[row('990001',i)],more:false}]).page,kind:'refresh',...fast});}
  assert.equal(L.refreshDue({...on,now:at('15:20')}),false,'12 refreshes: no more today');assert.equal(L.readsOn('2099-03-02').filter(r=>r.kind==='daily').length,1);
  // A request-limit refusal ends refreshes for the day.
  const r=setup(at('10:00'));await r.L.readWhole({page:async()=>{throw new Error('RATE_LIMITED');},kind:'refresh',...fast});assert.equal(r.L.refreshDue({...on,now:at('11:00')}),false);
});

test('stage L2: two contexts asking at once start one read; a context is never delayed (the build returns before the read ends)',async()=>{
  const at=hm=>Date.parse(`2099-03-02T${hm}:00+09:00`);const {L}=setup(at('10:00'));let pages=0,release;const gate=new Promise(r=>{release=r;});
  const page=async()=>{pages++;await gate;return {rows:[row('990001',3)],more:false};};
  const want=()=>L.refreshDue({needed:true,shortsOn:true,connected:true,tradingDay:true,now:at('10:00')});
  // As main's lendRefresh does: check, then start without awaiting.
  const ask=()=>{if(!want())return false;void L.readWhole({page,kind:'refresh',...fast});return true;};
  const t0=Date.now();const a=ask(),b=ask();assert.ok(Date.now()-t0<50,'returned at once');assert.deepEqual([a,b],[true,false],'one read for two asks');
  await new Promise(r=>setTimeout(r,5));assert.equal(pages,1);assert.deepEqual(L.rows(),[],'the context uses the stored figures meanwhile');release();await new Promise(r=>setTimeout(r,5));
  assert.deepEqual(L.rows().map(x=>x.tradable),[3],'the next context gets the fresh ones');
});

test('stage L2: the exact per-stock read of a prepared short writes that stock\'s row; the engine never waits on the refresh; the ticket asks for one',()=>{
  const {L}=setup();assert.equal(L.putOne('990001',{tradable:40,limit:40,used:0},12345),true);assert.deepEqual(L.rows().map(x=>[x.symbol,x.tradable,x.readAt,x.from]),[['990001',40,12345,'order check']]);
  assert.equal(L.putOne('990001',{tradable:-1}),false,'an odd figure is not written');assert.equal(L.putOne('bad',{tradable:1}),false);
  const {LiveEngine}=require('../electron/live-engine.cjs');const e=new LiveEngine(new DatabaseSync(':memory:'),{request:async()=>({})},()=>({status:'connected',snapshot:{accountKey:'acct',environment:'live',cash:0,holdings:[]}}));
  const seen=[];e.onLendRead=(s,f)=>seen.push([s,f]);e.noteLend({symbol:'990002',credit:{kind:'short'}},{capacity:{tr:'CTSC2702R',fields:{trad_psbl_qty2:25,lmt_qty1:30,use_qty1:5}}},null);
  e.noteLend({symbol:'990003',credit:{kind:'short'}},null,new Error('SHORT_NOT_LENDABLE'));e.noteLend({symbol:'990004',credit:{kind:'cash'}},{capacity:{tr:'CTSC2702R',fields:{trad_psbl_qty2:1}}},null);
  assert.deepEqual(seen,[['990002',{tradable:25,limit:30,used:5}]],'only a prepared short\'s exact read; a refusal carries no figures');
  const main=fs.readFileSync(path.join(__dirname,'../electron/main.cjs'),'utf8');assert.ok(main.includes("automation.lendRefresh=()=>{lendRefresh();};")&&main.includes("live.onLendRead=(symbol,figures)=>{try{lendList.putOne(symbol,figures);}catch{}};")&&main.includes("ipcMain.handle('lending:refresh',event=>{authorize(event);return {started:lendRefresh()};});"));
  assert.ok(fs.readFileSync(path.join(__dirname,'../src/LiveTrading.tsx'),'utf8').includes("if(kind==='short')void window.portfolio?.lendingRefresh?.().catch(()=>{});"),'the ticket asks when Short sell is chosen');
});

test('the review of L2: only a review with short candidates asks; a fired order\'s context never does; a daily try waits 10 minutes after a refresh; a running read blocks a refresh; putOne needs a whole figure and keeps the name',async()=>{
  const {Automation}=require('../electron/automation.cjs');let asked=0;const a=Object.create(Automation.prototype);a.lendRefresh=()=>{asked++;};
  a.askLendRefresh({productRisk:{credit:{short:{candidates:[{symbol:'990001'}]}}}});a.askLendRefresh({productRisk:{credit:{short:{candidates:[]}}}});a.askLendRefresh({});a.askLendRefresh(null);
  assert.equal(asked,1,'only with candidates');
  const le=fs.readFileSync(path.join(__dirname,'../electron/live-engine.cjs'),'utf8');assert.ok(!/onShortCandidates/.test(le),'the engine\'s context (also built for a fired armed order) never asks');
  const au=fs.readFileSync(path.join(__dirname,'../electron/automation.cjs'),'utf8');const calls=au.split('this.askLendRefresh(').length-1;assert.equal(calls,2,'asked only in the review\'s context build (one scope or both)');
  // A daily try is also 10 minutes after the last read of any kind.
  const at=hm=>Date.parse(`2099-03-02T${hm}:00+09:00`);const {L,c}=setup(at('09:12'));const on={shortsOn:true,connected:true,tradingDay:true};
  c.now=at('09:12');await L.readWhole({page:kis([{rows:[]}],{failAt:0}).page,kind:'refresh',...fast});assert.equal(L.due({...on,now:at('09:13')}),false,'one minute after a refresh');assert.equal(L.due({...on,now:at('09:22')}),true);
  // A running read blocks a refresh, and an order check's write waits for it.
  let release;const gate=new Promise(r=>{release=r;});const run=L.readWhole({page:async()=>{await gate;return {rows:[row('990001',1)],more:false};},...fast});
  assert.equal(L.refreshDue({...on,needed:true,now:at('10:00')}),false,'a read is running');assert.equal(L.putOne('990001',{tradable:5}),false,'not while a whole read runs');release();await run;
  // putOne: a whole tradable required; the name kept; the list's base date not carried over.
  assert.equal(L.putOne('990001',{}),false,'no tradable');assert.equal(L.putOne('990001',{tradable:1.5}),false);
  assert.equal(L.putOne('990001',{tradable:7,limit:9,used:2},42),true);const r1=L.rows()[0];assert.deepEqual([r1.name,r1.tradable,r1.baseDate,r1.readAt],['Fixture 990001',7,null,42]);
});

test('stage L3: the review\'s and the scout\'s lending facts: compact, KIS\'s own industry groups by size, tradable only for the context\'s stocks, notOnList, orderCheck apart, the age said',async()=>{
  const LL=require('../electron/lend-list.cjs');const {L,c}=setup();const ind={'990001':'Fixture Chemicals','990002':'Fixture Chemicals','990003':'Fixture Electronics','990004':'ETF/ETN'};
  let f=LL.lendingFacts(L,{symbols:['990001'],industryOf:s=>ind[s]??null,now:c.now});assert.equal(f.note,'no lending list stored yet');assert.equal(f.listReadAt,null);assert.equal(f.complete,false);
  await L.readWhole({page:kis([{rows:[row('990001',10),row('990002',0),row('990003',5),row('990004',2),row('990005',1)],more:false}]).page,...fast});
  L.putOne('990006',{tradable:7,limit:7,used:0},c.now);
  f=LL.lendingFacts(L,{symbols:['990001','990002','990006','990009','NASD:FXTA'],industryOf:s=>ind[s]??null,now:c.now+60000});
  assert.equal(f.stocks,5);assert.equal(f.withShares,4);assert.equal(f.note,undefined);assert.ok(f.basis.includes('not a promise')&&f.basis.includes('not the app\'s sectors'));
  assert.deepEqual(f.byKisIndustry,[['Fixture Chemicals',2,1],['ETF/ETN',1,1],['Fixture Electronics',1,1],['Unclassified',1,1]],'KIS\'s own groups, most stocks first; ETFs apart; no code: Unclassified');
  assert.deepEqual(f.tradable,{'990001':10,'990002':0});assert.deepEqual(f.notOnList,['990009'],'a Korean stock of the context not on the list (U.S. ones are not counted)');
  assert.deepEqual(f.orderCheck,{'990006':[7,new Date(c.now).toISOString()]},'a short\'s own exact read, apart, with its own time');
  f=LL.lendingFacts(L,{symbols:[],now:c.now+3*86400000});assert.equal(f.note,'the last complete read was 3 days ago');assert.equal(LL.lendingFacts(L,{symbols:[],now:c.now+86400000+60000}).note,'the last complete read was 1 day ago');
  const wire=o=>Buffer.byteLength(JSON.stringify(JSON.stringify(o)));assert.ok(wire(LL.lendingFacts(L,{symbols:['990001'],now:c.now}))<1500,'compact');
});

test('stage L3: shaping keeps the header and tradable and drops the KIS-industry rows first; the key is registered; both review fingerprints and the review\'s screen tool are unchanged; the scout\'s version names the new text',()=>{
  const RC=require('../electron/review-context.cjs');const src=fs.readFileSync(path.join(__dirname,'../electron/review-context.cjs'),'utf8');
  assert.ok(src.includes("lending:'object',"),'registered');assert.ok(src.includes("const REFERENCE_ORDER=['sectorLeads','lending',"),'referenced early');
  const m=src.match(/\['lending',l=>[^\n]*\],/);assert.ok(m,'compressed early');const fn=eval(m[0].slice(m[0].indexOf(',')+1,-2));
  const full={basis:'b',listReadAt:'t',complete:true,stocks:2,withShares:1,byKisIndustry:[['G',2,1]],tradable:{'990001':3},notOnList:['990002'],orderCheck:{'990003':[1,'t']}};
  assert.deepEqual(fn(full),{basis:'b',listReadAt:'t',complete:true,stocks:2,withShares:1,tradable:{'990001':3}});
  const RI=require('../electron/review-instructions.cjs');assert.equal(RI.fingerprint(),'1004c642ceabd60d');assert.equal(RI.fingerprint('proposed'),'4125be8df9bf2e10');assert.equal(RI.INSTRUCTIONS_VERSION,'review 2026-11-25.5');
  const scout=require('../electron/scout.cjs');assert.ok(scout.SCREEN_TOOL.description.includes('In a scout run lendable(S) is KIS\'s tradable shares'));assert.ok(!scout.REVIEW_SCREEN_TOOL.description.includes('lendable'),'the review\'s screen tool untouched');
  assert.equal(RI.SCOUT_INSTRUCTIONS_VERSION,'scout 2026-12-01b');assert.ok(RC);
});

test('stage L3: lendable(S) in a scout screen script: the shares, unknown when not on the list or none stored (said once), never a failure; not available in a review\'s run',async()=>{
  const FS=require('../electron/formula-script.cjs');const ctx={lendable:{'990001':12}};
  let r=FS.run('a = lendable("990001")\nprint(a)\nb = lendable("990002")\nprint(b)',ctx);assert.equal(r.stopped,undefined,JSON.stringify(r.stopped));assert.match(r.lines[0],/12/);assert.match(r.lines[1],/^\?/,'no list stored: unknown, printed as the scripts print one');
  r=FS.run('b = lendable("990002")\nprint(b)',{lendable:{'990001':12},lendableStored:true});assert.match(r.lines[0],/^0/,'a stored list without the stock: 0');
  r=FS.run('a = lendable("990001")\nprint(a)',{lendable:{},lendableNote:'lendable: no lending list stored'});assert.equal(r.stopped,undefined);assert.match(r.lines[0],/no lending list stored/);
  r=FS.run('a = lendable("990001")\nprint(a)',{});assert.ok(r.stopped&&r.stopped.code==='UNKNOWN_FUNCTION','a review\'s run has no lendable()');
  // The worker gives it to the scout's runs only: main sets env.lendable without a review's allowed list.
  const main=fs.readFileSync(path.join(__dirname,'../electron/main.cjs'),'utf8');assert.ok(main.includes("...(review?{allowed:review.allowed}:{lendable:true,...(automation.shortsEnabled?.()===true?{}:{lendableOff:true})})"),'every scout run gets it; never a review\'s');
  const {DatabaseSync:D}=require('node:sqlite');const db=new D(':memory:');new LendList(db);const LL=require('../electron/lend-list.cjs');assert.deepEqual(LL.screenLendable(db),{map:{},stored:false,note:'lendable: no lending list stored'});assert.deepEqual(LL.screenLendable(db,Date.now(),{shortsOff:true}),{map:{},stored:false,note:'lendable: short selling is off'});
});

test('the narrow review of L3: a referenced lending section keeps its time, note, counts and tradable; partial rows only are said; an array is not compressed into an object',async()=>{
  const src=fs.readFileSync(path.join(__dirname,'../electron/review-context.cjs'),'utf8');assert.ok(src.includes("lending:l=>({listReadAt:l.listReadAt??null,"),'the reference keeps them');
  const LL=require('../electron/lend-list.cjs');const {L,c}=setup();await L.readWhole({page:kis([{rows:[row('990001',4)],more:true,fk:'F',nk:'N'},{rows:[],more:true}],{failAt:1}).page,...fast});
  const f=LL.lendingFacts(L,{symbols:['990001'],now:c.now});assert.equal(f.complete,false);assert.match(f.note,/^no complete read yet; the stored rows were read up to /);assert.deepEqual(f.tradable,{'990001':4});
  const m=src.match(/\['lending',l=>[^\n]*\],/);const fn=eval(m[0].slice(m[0].indexOf(',')+1,-2));assert.deepEqual(fn(['x']),['x']);assert.equal(fn(null),null);
});

test('L3 planner\'s point: 0 and notOnList only once KIS\'s whole list is known (a complete read); with partial rows only, a stock not among them is unknown and simply absent; a later partial read keeps them valid',async()=>{
  const LL=require('../electron/lend-list.cjs'),FS=require('../electron/formula-script.cjs');
  // Partial rows only.
  let {L,c}=setup();await L.readWhole({page:kis([{rows:[row('990001',4)],more:true,fk:'F',nk:'N'},{rows:[],more:true}],{failAt:1}).page,...fast});
  let f=LL.lendingFacts(L,{symbols:['990001','990002'],now:c.now});assert.deepEqual(f.tradable,{'990001':4});assert.equal(f.notOnList,undefined,'not said without a complete read');assert.match(f.note,/^no complete read yet/);
  let sl=LL.screenLendable(L.db,c.now);assert.deepEqual([sl.stored,sl.note],[false,'lendable: the lending list was read only in part']);
  let r=FS.run('b = lendable("990002")\nprint(b)',{lendable:sl.map,lendableStored:sl.stored,lendableNote:sl.note});assert.match(r.lines[0],/^\?.*read only in part/,'unknown, said once');
  // A complete read, then a later partial one: still the whole list with some newer figures.
  ({L,c}=setup());await L.readWhole({page:kis([{rows:[row('990001',4),row('990003',1)],more:false}]).page,...fast});c.now+=11*60000;
  await L.readWhole({page:kis([{rows:[row('990001',9)],more:true,fk:'F',nk:'N'},{rows:[],more:true}],{failAt:1}).page,...fast});
  f=LL.lendingFacts(L,{symbols:['990001','990002'],now:c.now});assert.deepEqual(f.tradable,{'990001':9});assert.deepEqual(f.notOnList,['990002']);
  sl=LL.screenLendable(L.db,c.now);assert.equal(sl.stored,true);r=FS.run('b = lendable("990002")\nprint(b)',{lendable:sl.map,lendableStored:sl.stored});assert.match(r.lines[0],/^0/);
});

test('stage L4: why Read now does not start, in plain words; Read now at any time (the user: "Yes, any time")',async()=>{
  const LL=require('../electron/lend-list.cjs');assert.equal(LL.READ_NOW_ANY_TIME,true);
  const at=hm=>Date.parse(`2099-03-02T${hm}:00+09:00`);const on={shortsOn:true,connected:true,tradingDay:true};const {L,c}=setup(at('10:00'));
  assert.equal(L.refreshWhy({...on,shortsOn:false,now:at('10:00')}),'short selling is off');assert.equal(L.refreshWhy({...on,connected:false,now:at('10:00')}),'not connected');
  assert.equal(L.refreshWhy({...on,now:at('09:00')}),'the market is opening (08:55 to 09:10)');assert.equal(L.refreshWhy({...on,now:at('19:00')}),'outside 09:10 to 15:30 on a trading day');
  assert.equal(L.refreshWhy({...on,now:at('19:00'),anyTime:true}),null,'with the constant on: allowed in the evening');assert.equal(L.refreshWhy({...on,tradingDay:false,now:at('12:00')}),'outside 09:10 to 15:30 on a trading day');
  assert.equal(L.refreshWhy({...on,tradingDay:false,now:at('12:00'),anyTime:true}),null,'Read now on a closed day');assert.equal(L.refreshWhy({...on,now:at('09:00'),anyTime:true}),'the market is opening (08:55 to 09:10)','never in the quiet time');
  assert.equal(L.refreshWhy({...on,shortsOn:false,now:at('19:00'),anyTime:true}),'short selling is off');assert.equal(L.refreshWhy({...on,connected:false,now:at('19:00'),anyTime:true}),'not connected');
  assert.equal(L.refreshWhy({...on,now:at('10:00')}),null);c.now=at('10:00');await L.readWhole({page:kis([{rows:[row('990001',1)],more:false}]).page,kind:'refresh',...fast});
  assert.equal(L.refreshWhy({...on,now:at('10:05')}),'read less than 10 minutes ago');assert.equal(L.refreshWhy({...on,now:at('10:05'),anyTime:true}),'read less than 10 minutes ago','still 10 minutes apart');
  for(let i=1;i<12;i++){c.now=at('10:00')+i*600000;await L.readWhole({page:kis([{rows:[row('990001',1)],more:false}]).page,kind:'refresh',...fast});}
  assert.equal(L.refreshWhy({...on,now:at('12:10')}),'the day\'s limit is reached');assert.equal(L.refreshWhy({...on,now:at('21:00'),anyTime:true}),'the day\'s limit is reached','Read now shares the day\'s 12');
  assert.equal(L.refreshWhy({...on,now:at('10:00')+86400000,anyTime:true}),null,'the next Seoul date starts a new count');
  const r=setup(at('10:00'));await r.L.readWhole({page:async()=>{throw new Error('RATE_LIMITED');},kind:'refresh',...fast});assert.equal(r.L.refreshWhy({...on,now:at('11:00')}),'KIS\'s request limit was reached today');
});

test('stage L4: the screen view: states, KIS industry groups with their stocks (most shares first), a short\'s own check apart; the summary line',async()=>{
  const {lendingSummary}=await import('../src/lending-summary.mjs');const at=hm=>Date.parse(`2099-03-02T${hm}:00+09:00`);let {L,c}=setup(at('10:00'));
  const ind={'990001':'Fixture Chemicals','990002':'Fixture Chemicals','990003':'ETF/ETN'};const opt={industryOf:s=>ind[s]??null,nameOf:s=>'Fixture '+s};
  let v=L.screenView({...opt,now:c.now});assert.equal(v.state,'none');assert.equal(lendingSummary(v),'Stocks KIS lends · not read yet');
  assert.equal(lendingSummary(L.screenView({...opt,shortsOn:false})),'Stocks KIS lends · short selling is off');
  await L.readWhole({page:kis([{rows:[row('990001',3),row('990002',30),row('990003',0),row('990004',1)],more:false}]).page,...fast});L.putOne('990005',{tradable:9},at('10:30'));
  v=L.screenView({...opt,now:at('11:00')});assert.equal(v.state,'today');assert.deepEqual([v.stocks,v.withShares],[4,3]);
  assert.deepEqual(v.groups.map(g=>[g.name,g.stocks,g.withShares]),[['Fixture Chemicals',2,2],['ETF/ETN',1,0],['Unclassified',1,1]]);assert.deepEqual(v.groups[0].items.map(i=>[i.symbol,i.tradable]),[['990002',30],['990001',3]]);
  assert.deepEqual(v.orderCheck.map(i=>[i.symbol,i.tradable,i.readAt]),[['990005',9,at('10:30')]]);
  assert.equal(lendingSummary(v),'Stocks KIS lends · 3 with shares, read 03-02 10:00');
  assert.equal(lendingSummary(L.screenView({...opt,now:at('11:00')+86400000})),'Stocks KIS lends · 3 with shares, not read today (last 03-02 10:00)');
  ({L,c}=setup(at('10:00')));await L.readWhole({page:kis([{rows:[row('990001',4)],more:true,fk:'F',nk:'N'},{rows:[],more:true}],{failAt:1}).page,...fast});
  assert.equal(lendingSummary(L.screenView({...opt,now:at('10:05')})),'Stocks KIS lends · 1 with shares, read only in part');
});

test('stage L4: Read now goes through the same limits and says why; the section is mounted under Korea → Short selling only; nothing on Home or the phone',()=>{
  const main=fs.readFileSync(path.join(__dirname,'../electron/main.cjs'),'utf8');
  assert.ok(main.includes("ipcMain.handle('lending:read-now',event=>{authorize(event);const g=lendGates(),L=require('./lend-list.cjs');const why=lendList.refreshWhy({...g,anyTime:L.READ_NOW_ANY_TIME});"));
  assert.ok(main.includes("if(why)return {started:false,why,view:lendView()};startLendRead('refresh',L.READ_NOW_ANY_TIME?g.stillOkAnyDay:g.stillOk);"));
  // Read now at any time keeps every stop except the trading-day one; the automatic refresh and the daily read keep g.stillOk.
  assert.ok(main.includes("stillOkAnyDay:()=>automation.shortsEnabled?.()!==true?'short selling turned off':kisState.status!=='connected'||kisState.snapshot?.environment!=='live'?'KIS disconnected':null,"));
  assert.ok(main.includes("startLendRead('daily',g.stillOk)"));assert.ok(main.includes("if(!lendList.refreshDue({...g,needed:true}))return false;startLendRead('refresh',g.stillOk);"));assert.ok(main.includes("ipcMain.handle('lending:get',event=>{authorize(event);return lendView();});"));
  const sl=fs.readFileSync(path.join(__dirname,'../src/ShortLeverage.tsx'),'utf8');assert.ok(sl.includes("{market==='KR'&&x.key==='short'&&<LendingSection/>}"));
  for(const f of ['Dashboard.tsx','PhoneSettings.tsx'])if(fs.existsSync(path.join(__dirname,'../src',f)))assert.ok(!fs.readFileSync(path.join(__dirname,'../src',f),'utf8').includes('LendingSection'),f);
  assert.ok(!/lend/i.test(fs.readFileSync(path.join(__dirname,'../electron/phone-commands.cjs'),'utf8').replace(/lendable/g,'')),'nothing on the phone');
});
