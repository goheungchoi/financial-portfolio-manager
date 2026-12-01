// Item 7c, stage L4: Short & leverage → Korea → Short selling, "Stocks KIS lends", on a stubbed KIS account with short
// selling on and a made-up lending list written into this run's own data folder before the app starts: the summary line,
// the groups by KIS industry (from made-up master rows), a group opened to its stocks, the rows from a short's own check
// apart with their time, and Read now disabled with its reason outside 09:10 to 15:30. Both themes are captured.
// Made-up data only; no credential file is read; no KIS call is made (the stub answers).
const {app,dialog}=require('electron');const assert=require('node:assert/strict');const fs=require('node:fs');const path=require('node:path');
if(!process.env.PORTFOLIO_SMOKE_DATA)throw new Error('Isolated UI data directory required');
app.setPath('userData',process.env.PORTFOLIO_SMOKE_DATA);
const output=process.env.PORTFOLIO_REPORT_DIR??path.resolve('artifacts/lending-desktop');fs.mkdirSync(output,{recursive:true});
const now=Date.now();
const setup=(async()=>{const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(path.join(process.env.PORTFOLIO_SMOKE_DATA,'portfolio.sqlite'));
  const {SecurityMaster}=require('../electron/security-master.cjs');new SecurityMaster(db,async()=>({ok:false}));const {LendList}=require('../electron/lend-list.cjs');const L=new LendList(db,{clock:()=>now-11*60000});// 11 minutes ago: Read now is not held by the 10 minutes
  const cols=db.prepare('PRAGMA table_info(securities)').all().map(c=>c.name);
  const sec=(s,n,type,code)=>db.prepare(`INSERT OR REPLACE INTO securities(symbol,name,englishName,market,type,isin,industry${cols.includes('sector')?',sector':''}) VALUES(?,?,?,?,?,?,?${cols.includes('sector')?',?':''})`).run(...[s,n,'',type==='etf'?'KOSPI':'KOSPI',type,'',null,...(cols.includes('sector')?[code]:[])]);
  db.prepare('INSERT OR REPLACE INTO index_codes(code,div,name,updatedAt) VALUES(?,?,?,?)').run('9901','0','Fixture Chemicals',now);db.prepare('INSERT OR REPLACE INTO index_codes(code,div,name,updatedAt) VALUES(?,?,?,?)').run('9902','0','Fixture Electronics',now);
  sec('990041','Fixture Chem A','stock','9901');sec('990042','Fixture Chem B','stock','9901');sec('990043','Fixture Elec A','stock','9902');sec('990044','Fixture ETF','etf',null);sec('990045','Fixture No Code','stock',null);
  const rows=[['990041',1200],['990042',0],['990043',350],['990044',80],['990045',15]].map(([s,t])=>({pdno:s,prdt_name:'Fixture '+s,psbl_yn:'Y',trad_psbl_qty2:String(t),lmt_qty1:String(t),use_qty1:'0',bass_dt:'20991231'}));
  await L.readWhole({page:async()=>({rows,more:false}),wait:async()=>{},gapMs:0});
  // Then a short's own check for a stock not on the list.
  L.putOne('990046',{tradable:40,limit:40,used:0},now-30000);db.close();})();
const {KisService}=require('../electron/kis-service.cjs');
const snapshot={source:'kis',environment:'live',accountKey:'lending-fixture',timestamp:new Date().toISOString(),cash:200000,reportedTotal:300000,holdings:[{symbol:'990041',name:'Fixture Chem A',quantity:20,cost:5000,price:5000,marketValue:100000,unrealized:0}]};
dialog.showOpenDialog=async()=>({canceled:false,filePaths:[path.join(process.env.PORTFOLIO_SMOKE_DATA,'fixture-only-no-file-read.json')]});
KisService.prototype.request=async function(operation){
  if(operation==='quotes')return snapshot.holdings.map(h=>({symbol:h.symbol,price:h.price,retrievedAt:Date.now()}));
  if(operation==='orders')return {source:'kis',environment:'live',startDate:'',endDate:'',retrievedAt:new Date().toISOString(),orders:[]};
  if(operation==='profit')return {source:'kis',environment:'live',startDate:'',endDate:'',retrievedAt:new Date().toISOString(),records:[],summary:{realized:0,fee:0,tax:0,returnPct:0}};
  if(operation==='lend-list-page')throw new Error('not in this fixture');
  if(['history','company-chart','chart-bars','chart-stream'].includes(operation))throw new Error('not in this fixture');
  return snapshot;};
const timer=setTimeout(()=>{console.error('Lending desktop timed out');app.exit(1);},90000);
app.once('browser-window-created',(_event,win)=>{win.webContents.setBackgroundThrottling(false);win.hide();win.setSize(1280,900);win.webContents.once('did-finish-load',async()=>{try{
  const run=code=>win.webContents.executeJavaScript(code).catch(error=>{throw new Error(`${error.message} (in: ${code.slice(0,200)})`);});
  const until=async(code,what,ms=20000)=>{const t=Date.now();while(Date.now()-t<ms){if(await run(code))return;await new Promise(r=>setTimeout(r,200));}throw new Error('Timed out waiting for '+what);};
  const capture=async name=>{await run('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))');await new Promise(r=>setTimeout(r,300));
    for(let attempt=0;attempt<3;attempt++){try{fs.writeFileSync(path.join(output,name+'.png'),(await win.webContents.capturePage(undefined,{stayHidden:true,stayAwake:true})).toPNG());return;}catch(error){if(attempt===2)throw error;await new Promise(r=>setTimeout(r,250));}}};
  const navigate=async tab=>{await run(`Array.from(document.querySelectorAll('.nav')).find(b=>b.dataset.tab===${JSON.stringify(tab)}).click()`);await until(`document.querySelector('h1')?.textContent===${JSON.stringify(tab)}`,'navigation to '+tab);};
  await run('window.portfolio.importKis()');await until(`window.portfolio.getExposure().then(r=>r.state?.markets?.KR?.account===true)`,'the Korean account connected');
  // Short selling on (saved), as the section shows the list only then.
  await run(`window.portfolio.getExposure().then(r=>window.portfolio.saveExposurePolicy('KR',{short:{...r.state.markets.KR.policy.short,enabled:true}}))`);
  await until(`window.portfolio.getLending().then(v=>v.state!=='off')`,'short selling on');
  await navigate('Short & leverage');await until(`Boolean(document.querySelector('[aria-label="Stocks KIS lends"]'))`,'the lending section');
  const box=`document.querySelector('[aria-label="Stocks KIS lends"]')`;
  const summary=await run(`${box}.querySelector('summary').textContent`);assert.match(summary,/^Stocks KIS lends · 4 with shares, read \d\d-\d\d \d\d:\d\d$/,summary);
  await run(`${box}.open=true;true`);await until(`Boolean(${box}.querySelector('[aria-label="Lending list by KIS industry"]'))`,'the groups');
  const groups=await run(`Array.from(${box}.querySelectorAll('[aria-label="Lending list by KIS industry"] > li > details > summary')).map(s=>s.textContent)`);
  assert.deepEqual(groups,['Fixture Chemicals · 1 with shares of 2','ETF/ETN · 1 with shares of 1','Fixture Electronics · 1 with shares of 1','Unclassified · 1 with shares of 1'],JSON.stringify(groups));
  assert.match(await run(`${box}.textContent`),/By KIS industry · KIS's own groups, not the app's sectors\./);
  await run(`${box}.querySelector('[aria-label="Lending list by KIS industry"] > li > details').open=true;true`);
  const rows=await run(`Array.from(${box}.querySelectorAll('[aria-label="Stocks KIS lends in Fixture Chemicals"] tbody tr')).map(r=>r.innerText.replace(/\\s+/g,' ').trim())`);
  assert.equal(rows.length,2);assert.match(rows[0],/990041.*1,200/);assert.match(rows[1],/990042.*0/);
  const oc=await run(`Array.from(${box}.querySelectorAll('[aria-label="From a short\\'s own check"] tbody tr')).map(r=>r.innerText.replace(/\\s+/g,' ').trim())`);assert.equal(oc.length,1);assert.match(oc[0],/990046.*40.*\d\d-\d\d \d\d:\d\d/);
  // Read now at any time (the user: "Yes, any time"): run outside Korean hours, the button is enabled; a read (the stand-in
  // KIS refuses the page, so it ends partial) then holds it for 10 minutes, said on screen.
  const button=`Array.from(${box}.querySelectorAll('button')).find(b=>b.textContent==='Read now'||b.textContent==='Reading…')`;const whyOf=`${box}.querySelector('[aria-label="Why Read now is not available"]')?.textContent??''`;
  const kstMin=(()=>{const d=new Date(Date.now()+9*3600000);return d.getUTCHours()*60+d.getUTCMinutes();})();let why='';
  assert.ok(kstMin<8*60+55||kstMin>=15*60+30,'this case runs outside Korean hours');
  assert.equal(await run(`${button}.disabled`),false,'Read now enabled outside 09:10 to 15:30');assert.equal(await run(whyOf),'');
  await run(`${button}.click();true`);await until(`(${whyOf})==='Not now: read less than 10 minutes ago.'`,'the 10-minute reason after a read');
  assert.equal(await run(`${button}.disabled`),true);why=await run(whyOf);assert.equal(await run(`Boolean(${box}.querySelector('[role="status"]'))`),false,'no status line left after the read');
  for(const theme of ['dark','light']){if(await run('document.documentElement.dataset.theme')!==theme){await run(`document.querySelector('[aria-label="Dark mode"]').click()`);await until(`document.documentElement.dataset.theme===${JSON.stringify(theme)}`,'the theme switch');}
    await run(`${box}.scrollIntoView({block:'start'})`);await capture(`lending-${theme}`);}
  console.log('Lending desktop passed: '+summary+' | '+groups.join(' / ')+' | '+why);clearTimeout(timer);app.exit(0);
}catch(error){console.error(error);clearTimeout(timer);app.exit(1);}});});
setup.then(()=>require('../electron/main.cjs'),error=>{console.error(error);app.exit(1);});
