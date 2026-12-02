// Dividends D2: Performance → Deposits & withdrawals: "Dividend" on a detected Korean deposit that a KIS rights record matches
// opens a form with KIS's own figures (stock, gross, tax; the reading said), the user edits and records it; the detected
// deposit becomes an income record with the stock, gross and tax. Nothing is recorded before the click. Made-up data in this
// run's own folder; no credential file is read; no KIS call is made (the stub answers). Both themes are captured.
const {app,dialog}=require('electron');const assert=require('node:assert/strict');const fs=require('node:fs');const path=require('node:path');
if(!process.env.PORTFOLIO_SMOKE_DATA)throw new Error('Isolated UI data directory required');
app.setPath('userData',process.env.PORTFOLIO_SMOKE_DATA);
const output=process.env.PORTFOLIO_REPORT_DIR??path.resolve('artifacts/dividend-desktop');fs.mkdirSync(output,{recursive:true});
const ACCOUNT='d2-fixture',dbFile=path.join(process.env.PORTFOLIO_SMOKE_DATA,'portfolio.sqlite');
const today=new Date(Date.now()+9*3600000).toISOString().slice(0,10),compact=today.replaceAll('-','');
const setup=(async()=>{const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(dbFile);
  const {KisRights}=require('../electron/kis-rights.cjs');const R=new KisRights(db);
  await R.readAll({account:ACCOUNT,page:async p=>p.kind==='03'?{rows:[{pdno:'990081',prdt_name:'Fixture Dividend',rght_type_cd:'03',rght_cblc_type_cd:'01',bass_dt:'20991231',cash_dfrm_dt:compact,last_alct_amt:'1500',tax_amt:'231',cblc_qty:'10'}],more:false}:{rows:[],more:false},wait:async()=>{},gapMs:0});
  const {PerformanceHistory}=require('../electron/performance.cjs');new PerformanceHistory(db).addFlow(ACCOUNT,{day:today,market:'KR',amount:1269,detected:true,note:'Detected: fixture'});db.close();})();
const {KisService}=require('../electron/kis-service.cjs');
const snapshot={source:'kis',environment:'live',accountKey:ACCOUNT,timestamp:new Date().toISOString(),cash:200000,reportedTotal:300000,holdings:[{symbol:'990081',name:'Fixture Dividend',quantity:10,cost:5000,price:5000,marketValue:50000,unrealized:0}]};
dialog.showOpenDialog=async()=>({canceled:false,filePaths:[path.join(process.env.PORTFOLIO_SMOKE_DATA,'fixture-only-no-file-read.json')]});
KisService.prototype.request=async function(operation){
  if(operation==='quotes')return snapshot.holdings.map(h=>({symbol:h.symbol,price:h.price,retrievedAt:Date.now()}));
  if(operation==='orders')return {source:'kis',environment:'live',startDate:'',endDate:'',retrievedAt:new Date().toISOString(),orders:[]};
  if(operation==='profit')return {source:'kis',environment:'live',startDate:'',endDate:'',retrievedAt:new Date().toISOString(),records:[],summary:{realized:0,fee:0,tax:0,returnPct:0}};
  if(['rights-page','lend-list-page','history','company-chart','chart-bars','chart-stream'].includes(operation))throw new Error('not in this fixture');
  return snapshot;};
const timer=setTimeout(()=>{console.error('Dividend desktop timed out');app.exit(1);},90000);
app.once('browser-window-created',(_event,win)=>{win.webContents.setBackgroundThrottling(false);win.hide();win.setSize(1280,900);win.webContents.once('did-finish-load',async()=>{try{
  const run=code=>win.webContents.executeJavaScript(code).catch(error=>{throw new Error(`${error.message} (in: ${code.slice(0,200)})`);});
  const until=async(code,what,ms=20000)=>{const t=Date.now();while(Date.now()-t<ms){if(await run(code))return;await new Promise(r=>setTimeout(r,200));}throw new Error('Timed out waiting for '+what);};
  const capture=async name=>{await run('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))');await new Promise(r=>setTimeout(r,300));
    for(let attempt=0;attempt<3;attempt++){try{fs.writeFileSync(path.join(output,name+'.png'),(await win.webContents.capturePage(undefined,{stayHidden:true,stayAwake:true})).toPNG());return;}catch(error){if(attempt===2)throw error;await new Promise(r=>setTimeout(r,250));}}};
  const navigate=async tab=>{await run(`Array.from(document.querySelectorAll('.nav')).find(b=>b.dataset.tab===${JSON.stringify(tab)}).click()`);await until(`document.querySelector('h1')?.textContent===${JSON.stringify(tab)}`,'navigation to '+tab);};
  const incomes=()=>{const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync(dbFile,{readOnly:true});try{return d.prepare('SELECT payload FROM income_events').all().map(r=>JSON.parse(r.payload));}finally{d.close();}};
  await run('window.portfolio.importKis()');await navigate('Performance');
  const btn=`Array.from(document.querySelectorAll('button')).find(b=>(b.getAttribute('aria-label')||'').startsWith('Flow ${today} 1269 is income'))`;
  await until(`Boolean(${btn})`,'the Dividend button');await run(`${btn}.click();true`);
  const form=`document.querySelector('[aria-label="Record as income"]')`;await until(`Boolean(${form})`,'the form');
  assert.match(await run(`${form}.textContent`),/KIS shows a rights record that may be this payment\..*its amount less its tax equals this deposit/);
  assert.deepEqual(await run(`['Income stock','Income gross','Income tax'].map(l=>document.querySelector('[aria-label="'+l+'"]').value)`),['990081','1500','231'],'KIS\'s figures, editable');
  assert.equal(incomes().length,0,'nothing recorded before the click');
  for(const theme of ['dark','light']){if(await run('document.documentElement.dataset.theme')!==theme){await run(`document.querySelector('[aria-label="Dark mode"]').click()`);await until(`document.documentElement.dataset.theme===${JSON.stringify(theme)}`,'the theme switch');}
    await run(`${form}.scrollIntoView({block:'center'})`);await capture(`dividend-${theme}`);}
  await run(`Array.from(${form}.querySelectorAll('button')).find(b=>b.textContent==='Record as income').click();true`);
  await until(`!document.querySelector('[aria-label="Record as income"]')`,'the form closed');
  const list=incomes();assert.equal(list.length,1);const e=list[0];
  assert.deepEqual([e.symbol,e.gross,e.krNational,e.krLocal,e.foreignWithholding,e.net,e.source,e.payDate,e.rightsKey],['990081',1500,211,20,0,1269,'detected-flow',today,'990081|20991231|03|01']);
  assert.equal(await run(`Boolean(${btn})`),false,'the detected deposit is gone');
  console.log('Dividend desktop passed: '+JSON.stringify([e.symbol,e.gross,e.krNational+e.krLocal,e.net]));clearTimeout(timer);app.exit(0);
}catch(error){console.error(error);clearTimeout(timer);app.exit(1);}});});
setup.then(()=>require('../electron/main.cjs'),error=>{console.error(error);app.exit(1);});
