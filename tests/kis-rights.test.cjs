// Dividends D1 (artifacts/reviews/2026-12-02-agent-review/dividends-design.md): KIS's account rights record (CTRGA011R) read
// once each Korean trading day from 16:00 KST on the live account, every page its own request with the lending list's
// discipline, stored as KIS returned it, shown in Fees & taxes; nothing converted into income. Made-up 99xxxx stocks and
// figures; a made-up account.
const test=require('node:test');const assert=require('node:assert/strict');const {DatabaseSync}=require('node:sqlite');const fs=require('node:fs');const path=require('node:path');
const {KisRights,KINDS}=require('../electron/kis-rights.cjs');
const K=s=>Date.parse(s+'+09:00');const fast={wait:async()=>{},gapMs:0};
const setup=(at=K('2026-11-11T16:30:00'))=>{const db=new DatabaseSync(':memory:');const c={now:at};return {db,c,R:new KisRights(db,{clock:()=>c.now})};};
const row=(code,o={})=>({pdno:code,prdt_name:'Fixture '+code,rght_type_cd:'03',rght_cblc_type_cd:'01',bass_dt:'20991231',cash_dfrm_dt:'20990415',last_alct_amt:'1500',tax_amt:'231',cblc_qty:'10',...o});
// pages[kind] = [{rows, more, fk, nk}, ...]; throwAt: {kind, n, error}
const kis=(pages,{throwAt=null}={})=>{const seen=[];return {seen,page:async p=>{seen.push(p);const list=pages[p.kind]??[{rows:[],more:false}];const n=seen.filter(x=>x.kind===p.kind).length-1;
  if(throwAt&&throwAt.kind===p.kind&&throwAt.n===n)throw new Error(throwAt.error);return list[n]??{rows:[],more:false};}};};

test('when due: the live account connected, a Korean trading day, from 16:00 KST, never in the quiet minutes; 3 tries a day, 10 minutes apart; none after a complete read or a request-limit refusal',async()=>{
  const {R,c}=setup();const on={connected:true,tradingDay:true};
  assert.equal(R.due({...on,now:K('2026-11-11T15:59:00')}),false,'before 16:00');assert.equal(R.due({...on,now:K('2026-11-11T16:00:00')}),true);
  assert.equal(R.due({...on,connected:false,now:K('2026-11-11T16:30:00')}),false);assert.equal(R.due({...on,tradingDay:false,now:K('2026-11-11T16:30:00')}),false);
  // A failed try, then 10 minutes, then two more; then none.
  for(let i=0;i<3;i++){c.now=K('2026-11-11T16:30:00')+i*600000;assert.equal(R.due({...on,now:c.now}),true,'try '+(i+1));await R.readAll({account:'A',page:kis({},{throwAt:{kind:'01',n:0,error:'REQUEST_TIMEOUT'}}).page,...fast});
    assert.equal(R.due({...on,now:c.now+60000}),false,'10 minutes apart');}
  assert.equal(R.due({...on,now:K('2026-11-11T18:00:00')}),false,'3 tries a day');assert.equal(R.due({...on,now:K('2026-11-12T16:00:00')}),true,'the next day');
  const r=setup();await r.R.readAll({account:'A',page:kis({}).page,...fast});assert.equal(r.R.due({...on,now:K('2026-11-11T17:00:00')}),false,'complete today');
  const q=setup();await q.R.readAll({account:'A',page:kis({},{throwAt:{kind:'02',n:0,error:'RATE_LIMITED'}}).page,...fast});assert.equal(q.R.due({...on,now:K('2026-11-11T17:00:00')}),false,'request limit: none more today');
});
test('a read: kinds 01, 02 and 03 only (never 04), a rolling year to today, every page with its keys and N after the first; a right seen under two kinds is one record; stored as KIS returned it',async()=>{
  const {R}=setup();const k=kis({'01':[{rows:[row('990001')],more:true,fk:'F1',nk:'N1'},{rows:[row('990002',{rght_type_cd:'01'})],more:false}],'03':[{rows:[row('990001'),row('990003',{cash_dfrm_dt:'',last_alct_amt:''})],more:false}]});
  const r=await R.readAll({account:'A',page:k.page,...fast});assert.deepEqual([r.complete,r.pages,r.rows,r.added],[true,4,3,3]);
  assert.deepEqual(KINDS,['01','02','03']);assert.deepEqual([...new Set(k.seen.map(p=>p.kind))],['01','02','03']);
  assert.deepEqual(k.seen.map(p=>[p.kind,p.start,p.end,p.fk,p.nk,p.continuation]),[['01','20251112','20261111','','',''],['01','20251112','20261111','F1','N1','N'],['02','20251112','20261111','','',''],['03','20251112','20261111','','','']]);
  const rows=R.rows('A');assert.equal(rows.length,3);const one=rows.find(x=>x.pdno==='990001');assert.deepEqual(one.kinds,['01','03'],'one record, both kinds');assert.equal(one.last_alct_amt,'1500','KIS\'s field as returned');
  const again=await R.readAll({account:'A',page:kis({'01':[{rows:[row('990001')],more:false}]}).page,...fast});assert.equal(again.added,0,'read again: not duplicated');assert.equal(R.rows('A').length,3);
  assert.equal(R.rows('B').length,0,'another account sees nothing');
});
test('a try that ends early keeps what it read: a failed page, a request-limit refusal, repeated keys, the quiet minutes, another account; one System line',async()=>{
  for(const [label,go,reason] of [
    ['failed page',{throwAt:{kind:'02',n:0,error:'REQUEST_TIMEOUT'}},'page failed'],['request limit',{throwAt:{kind:'02',n:0,error:'RATE_LIMITED'}},'page failed'],
  ]){const {R}=setup();const logs=[];const r=await R.readAll({account:'A',page:kis({'01':[{rows:[row('990001')],more:false}]},go).page,log:(t,b)=>logs.push(b),...fast});
    assert.deepEqual([r.complete,r.reason,r.rows],[false,reason,1],label);assert.equal(R.rows('A').length,1,label+': kept');assert.ok(logs.some(b=>/Read partly/.test(b)),label);}
  // The first page refused (found in live use: a period KIS would not take): nothing read, so the line says the read failed.
  {const {R}=setup();const logs=[];const r=await R.readAll({account:'A',page:kis({},{throwAt:{kind:'01',n:0,error:'BROKER_REJECTED'}}).page,log:(t,b)=>logs.push(b),...fast});
    assert.deepEqual([r.complete,r.pages,r.rows],[false,0,0]);assert.deepEqual(logs,['Read failed: page failed (BROKER_REJECTED); 0 records kept.']);}
  // Stopped before any page (disconnected): the line says it stopped, not failed.
  {const {R}=setup();const logs=[];const r=await R.readAll({account:'A',page:kis({}).page,stillOk:()=>'KIS disconnected',log:(t,b)=>logs.push(b),...fast});
    assert.deepEqual([r.complete,r.pages],[false,0]);assert.deepEqual(logs,['Read stopped: KIS disconnected; 0 records kept.']);}
  {const {R}=setup();const r=await R.readAll({account:'A',page:kis({'01':[{rows:[row('990001')],more:true,fk:'F',nk:'N'},{rows:[row('990002')],more:true,fk:'F',nk:'N'}]}).page,...fast});assert.deepEqual([r.complete,r.reason],[false,'keys repeated']);}
  {const {R}=setup(K('2026-11-11T08:56:00'));const r=await R.readAll({account:'A',page:kis({}).page,...fast});assert.deepEqual([r.complete,r.reason,r.pages],[false,'quiet time',0]);}
  {const {R}=setup();let n=0;const r=await R.readAll({account:'A',page:kis({}).page,stillOk:()=>++n>1?'another account':null,...fast});assert.deepEqual([r.complete,r.reason],[false,'another account']);}
});
test('new records say so once in the Console, "nothing is recorded as income yet"; none when nothing is new',async()=>{
  const {R}=setup();const logs=[];await R.readAll({account:'A',page:kis({'03':[{rows:[row('990001'),row('990002')],more:false}]}).page,log:(t,b)=>logs.push(t+' | '+b),...fast});
  assert.deepEqual(logs,['KIS rights records | KIS shows 2 new rights records (dividends or other rights); see Fees & taxes. Nothing is recorded as income yet.']);
  logs.length=0;await R.readAll({account:'A',page:kis({'03':[{rows:[row('990001')],more:false}]}).page,log:(t,b)=>logs.push(b),...fast});assert.deepEqual(logs,[]);
});
test('what Fees & taxes shows: newest pay date first, KIS\'s figures as numbers, blanks as unknown, the last read; empty with none',async()=>{
  const {R}=setup();assert.deepEqual(R.view('A'),{rows:[],lastRead:null});
  await R.readAll({account:'A',page:kis({'03':[{rows:[row('990001',{cash_dfrm_dt:'20990110'}),row('990002',{cash_dfrm_dt:'20990415'}),row('990003',{cash_dfrm_dt:'',last_alct_amt:'',tax_amt:''})],more:false}]}).page,...fast});
  const v=R.view('A');assert.deepEqual(v.rows.map(r=>r.symbol),['990002','990001','990003']);const r=v.rows[0];
  assert.deepEqual([r.name,r.type,r.balanceType,r.recordDate,r.payDate,r.amount,r.tax,r.quantity,r.kinds],['Fixture 990002','03','01','20991231','20990415',1500,231,10,['03']]);
  assert.deepEqual([v.rows[2].amount,v.rows[2].tax,v.rows[2].payDate],[null,null,null]);assert.equal(v.lastRead.complete,true);
});
test('only scalar fields are kept, at most 60, short; a row without a stock code is skipped; a read left running is marked interrupted at the next start',async()=>{
  const {R,db}=setup();await R.readAll({account:'A',page:kis({'03':[{rows:[{...row('990001'),nested:{a:1},'Bad Key':'x',long:'y'.repeat(200)},{prdt_name:'no code'}],more:false}]}).page,...fast});
  const one=R.rows('A')[0];assert.equal('nested' in one,false);assert.equal('Bad Key' in one,false);assert.equal(one.long.length,80);assert.equal(R.rows('A').length,1);
  db.prepare('INSERT INTO kis_rights_reads(day,startedAt,payload) VALUES(?,?,?)').run('2026-11-11',1,JSON.stringify({day:'2026-11-11',startedAt:1,state:'running'}));
  const again=new KisRights(db);assert.equal(again.reads(1)[0].reason,'interrupted');
});
test('the client\'s page: live only, kinds 01 to 03, the dates as 8 digits, never signing in (no token: at once), the keys and N, its own 5 s bound and no retry',async()=>{
  const {KisReadOnlyClient}=require('../electron/kis-client.cjs');const calls=[];let n=0;
  const mk=env=>new KisReadOnlyClient({environment:env,appKey:'fixture-key',appSecret:'fixture-secret',accountNumber:'12345678',accountProductCode:'01'},async(url,options)=>{calls.push({url,options});
    if(url.endsWith('/oauth2/tokenP'))return new Response(JSON.stringify({access_token:'t',expires_in:3600}),{headers:{tr_cont:''}});n++;
    return new Response(JSON.stringify({rt_cd:'0',msg_cd:'KIER2620',output:n===1?[row('990001')]:[],ctx_area_fk100:n===1?'F1':'',ctx_area_nk100:n===1?'N1':''}),{headers:{tr_cont:n===1?'M':'D'}});},async()=>{});
  await assert.rejects(mk('mock').rightsPage({kind:'03',start:'20260101',end:'20261111'}),e=>e.code==='FEATURE_UNAVAILABLE'||/FEATURE_UNAVAILABLE/.test(e.message));
  const c=mk('live');await assert.rejects(c.rightsPage({kind:'03',start:'20260101',end:'20261111'}),/TOKEN_NOT_HELD/);assert.equal(calls.length,0,'no sign-in from a page');
  await c.authenticate();await assert.rejects(c.rightsPage({kind:'04',start:'20260101',end:'20261111'}),/INVALID_REQUEST/);
  const p1=await c.rightsPage({kind:'03',start:'20260101',end:'20261111'});assert.deepEqual([p1.rows.length,p1.more,p1.fk,p1.nk],[1,true,'F1','N1']);
  const p2=await c.rightsPage({kind:'03',start:'20260101',end:'20261111',fk:p1.fk,nk:p1.nk,continuation:'N'});assert.equal(p2.more,false);
  const reqs=calls.filter(x=>x.url.includes('period-rights'));const q=i=>new URL(reqs[i].url).searchParams;
  assert.deepEqual([q(0).get('INQR_DVSN'),q(0).get('INQR_STRT_DT'),q(0).get('INQR_END_DT'),q(0).get('CTX_AREA_FK100'),reqs[0].options.headers.tr_id,reqs[0].options.headers.tr_cont],['03','20260101','20261111','','CTRGA011R','']);
  assert.deepEqual([q(1).get('CTX_AREA_FK100'),q(1).get('CTX_AREA_NK100'),reqs[1].options.headers.tr_cont],['F1','N1','N']);
  assert.match(fs.readFileSync(path.join(__dirname,'../electron/kis-client.cjs'),'utf8'),/async rightsPage\(\{kind='03',start,end,fk='',nk='',continuation='',timeoutMs=5000\}=\{\}\)[\s\S]{0,1200}timeoutMs,noRetry:true\}\)/);
});
test('wiring: the worker\'s page operation, the daily read through the queued line with the live and trading-day gates, another account ends it, the screen\'s read; nothing converts income',()=>{
  const main=fs.readFileSync(path.join(__dirname,'../electron/main.cjs'),'utf8'),worker=fs.readFileSync(path.join(__dirname,'../electron/kis-worker.cjs'),'utf8');
  assert.ok(worker.includes("if(operation==='rights-page') {"));assert.ok(main.includes("const r=await kisService.request('rights-page',p);"));
  assert.ok(main.includes("if(kisRights.due({now:g.now,connected:g.connected,tradingDay:g.tradingDay,limited:g.limited}))startRightsRead();"));assert.ok(main.includes("throw new Error('ACCOUNT_CHANGED')"));
  assert.ok(main.includes("ipcMain.handle('rights:get',event=>{authorize(event);"));
  const src=fs.readFileSync(path.join(__dirname,'../electron/kis-rights.cjs'),'utf8');assert.equal(/addIncome|income_events|removeFlow|addFlow|cash_flows/.test(src),false,'no income, flow or deposit is written');
  const ui=fs.readFileSync(path.join(__dirname,'../src/RightsSection.tsx'),'utf8');assert.ok(ui.includes('if(!view||!view.rows.length)return null;'),'nothing shown with no record');
  assert.ok(fs.readFileSync(path.join(__dirname,'../src/main.tsx'),'utf8').includes("<TradingCosts/><TaxLedger/><RightsSection/>"));
});

// The review of D1 (the planner's reviewer): points 1 to 6.
test('one right is one record when KIS fills in its pay date later (the key has no pay date); the latest fields kept, every kind seen kept',async()=>{
  const {R}=setup();await R.readAll({account:'A',page:kis({'01':[{rows:[row('990001',{cash_dfrm_dt:'',last_alct_amt:''})],more:false}],'02':[{rows:[row('990001',{cash_dfrm_dt:'',last_alct_amt:''})],more:false}],'03':[{rows:[row('990001',{cash_dfrm_dt:'',last_alct_amt:''})],more:false}]}).page,...fast});
  assert.equal(R.rows('A').length,1);
  const r=await R.readAll({account:'A',page:kis({'01':[{rows:[row('990001',{cash_dfrm_dt:'20990415'})],more:false}]}).page,...fast});
  assert.equal(r.added,0,'not a new record');const rows=R.rows('A');assert.equal(rows.length,1,'one right, one record');
  assert.deepEqual([rows[0].cash_dfrm_dt,rows[0].last_alct_amt,rows[0].kinds],['20990415','1500',['01','02','03']],'the latest fields; the kinds seen before kept');
});
test('the period is at most a year (KIS refuses a longer one, found in live use), so a year-end right paid in spring is inside it; the page cap is per kind within the time bound',async()=>{
  const {periodStart,PAGE_CAP}=require('../electron/kis-rights.cjs');
  assert.deepEqual([periodStart('2026-04-15'),periodStart('2027-03-31'),periodStart('2026-01-15'),periodStart('2026-12-03'),periodStart('2028-02-29'),periodStart('2027-01-01')],['20250416','20260401','20250116','20251204','20270302','20260102']);
  // Both ends counted, always 365 days, a period that holds 29 February included.
  for(const day of ['2026-04-15','2027-03-31','2028-02-29','2028-03-01','2026-12-31','2027-01-01']){const s=periodStart(day);const from=Date.UTC(+s.slice(0,4),+s.slice(4,6)-1,+s.slice(6,8)),to=Date.parse(day+'T00:00:00Z');const n=(to-from)/86400000+1;assert.equal(n,365,day);}
  const {R,c}=setup(K('2027-04-15T16:30:00'));const k=kis({'03':[{rows:[row('990001',{bass_dt:'20261231',cash_dfrm_dt:'20270410'})],more:false}]});await R.readAll({account:'A',page:k.page,...fast});
  assert.equal(k.seen[0].start,'20260416');assert.equal(R.rows('A').length,1);
  // Ten pages of one kind end the read partial at that kind; what was read is kept.
  const many=Array.from({length:12},(_,i)=>({rows:[row('9901'+String(i).padStart(2,'0'))],more:true,fk:'F'+i,nk:'N'+i}));const big=setup();const r=await big.R.readAll({account:'A',page:kis({'01':many}).page,...fast});
  assert.deepEqual([r.complete,r.reason,r.pages,r.rows],[false,'page cap',PAGE_CAP,PAGE_CAP]);
});
test('a null or malformed page reply is a failed page, never an empty last page; "no data" pages from every kind make a complete read',async()=>{
  for(const bad of [null,{},{rows:'x'}]){const {R}=setup();const r=await R.readAll({account:'A',page:async()=>bad,...fast});assert.deepEqual([r.complete,r.reason,r.error],[false,'page failed','INVALID_RESPONSE'],JSON.stringify(bad));}
  const {R}=setup();const r=await R.readAll({account:'A',page:async()=>({rows:[],more:false}),...fast});assert.deepEqual([r.complete,r.rows],[true,0]);
});
test('the real client: an ended sign-in at a rights page is not renewed and resent inside the page; one send, the read partial',async()=>{
  const {KisReadOnlyClient}=require('../electron/kis-client.cjs');const log=[];
  const c=new KisReadOnlyClient({environment:'live',appKey:'fixture-key',appSecret:'fixture-secret',accountNumber:'12345678',accountProductCode:'01'},async(url)=>{
    if(url.endsWith('/oauth2/tokenP')){log.push('token');return new Response(JSON.stringify({access_token:'t'+log.length,expires_in:3600}),{headers:{tr_cont:''}});}
    log.push('page');return new Response(JSON.stringify({rt_cd:'1',msg_cd:'EGW00123',msg1:'expired'}),{status:200,headers:{tr_cont:''}});},async()=>{});
  await c.authenticate();await assert.rejects(c.rightsPage({kind:'03',start:'20251112',end:'20261111'}),e=>e.brokerCode==='EGW00123');assert.deepEqual(log,['token','page'],'one page send; no token request inside it');
  const {R}=setup();const r=await R.readAll({account:'A',page:p=>c.rightsPage(p),...fast});assert.deepEqual([r.complete,r.reason],[false,'page failed']);assert.deepEqual(log.filter(x=>x==='token'),['token'],'still no sign-in');
});
test('one request-limit mark for both daily reads: a refusal in the lending list ends the rights read for the day, and the other way round',async()=>{
  const {LendList}=require('../electron/lend-list.cjs');const db=new DatabaseSync(':memory:');const at=K('2026-11-11T16:30:00');const R=new KisRights(db,{clock:()=>at}),L=new LendList(db,{clock:()=>at});
  const on={connected:true,tradingDay:true,shortsOn:true,now:at};const day='2026-11-11';
  assert.equal(R.due(on),true);assert.equal(R.due({...on,limited:true}),false,'the shared mark stops the rights read');
  await L.readWhole({page:async()=>{throw new Error('RATE_LIMITED');},wait:async()=>{},gapMs:0});assert.equal(L.rateLimitedOn(day),true);
  assert.equal(R.due({...on,limited:R.rateLimitedOn(day)||L.rateLimitedOn(day)}),false,'lending list refused: no rights read today');
  const db2=new DatabaseSync(':memory:');const R2=new KisRights(db2,{clock:()=>at}),L2=new LendList(db2,{clock:()=>K('2026-11-11T12:00:00')});
  await R2.readAll({account:'A',page:kis({},{throwAt:{kind:'01',n:0,error:'RATE_LIMITED'}}).page,...fast});assert.equal(R2.rateLimitedOn(day),true);
  const g={...on,now:K('2026-11-11T12:00:00'),limited:R2.rateLimitedOn(day)||L2.rateLimitedOn(day)};
  assert.equal(L2.due({...g,now:K('2026-11-11T08:45:00')}),false,'rights refused: no lending read today');assert.equal(L2.refreshWhy(g),"KIS's request limit was reached today");
  const main=fs.readFileSync(path.join(__dirname,'../electron/main.cjs'),'utf8');assert.ok(main.includes('limited:kisRights.rateLimitedOn(L.kstDay(now))||lendList.rateLimitedOn(L.kstDay(now)),'),'both gates carry the shared mark');
  assert.ok(main.indexOf('const kisRights=')<main.indexOf('const lendGates='),'made before the gates');
});
