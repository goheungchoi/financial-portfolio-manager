// Dividends D1: Fees & taxes → "KIS's rights records" on a stubbed live KIS account, with made-up records written into
// this run's own data folder before the app starts: the section's heading and count, the rows newest pay date first, KIS's
// figures, "—" for a record not paid yet, and the line that nothing is recorded as income yet. Both themes are captured.
// Made-up data only; no credential file is read; no KIS call is made (the stub answers).
const {app,dialog}=require('electron');const assert=require('node:assert/strict');const fs=require('node:fs');const path=require('node:path');
if(!process.env.PORTFOLIO_SMOKE_DATA)throw new Error('Isolated UI data directory required');
app.setPath('userData',process.env.PORTFOLIO_SMOKE_DATA);
const output=process.env.PORTFOLIO_REPORT_DIR??path.resolve('artifacts/rights-desktop');fs.mkdirSync(output,{recursive:true});
const ACCOUNT='rights-fixture';
const setup=(async()=>{const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(path.join(process.env.PORTFOLIO_SMOKE_DATA,'portfolio.sqlite'));
  const {KisRights}=require('../electron/kis-rights.cjs');const R=new KisRights(db);
  const row=(code,o)=>({pdno:code,prdt_name:'Fixture '+code,rght_type_cd:'03',rght_cblc_type_cd:'01',bass_dt:'20991231',cash_dfrm_dt:'20990415',last_alct_amt:'1500',tax_amt:'231',cblc_qty:'10',...o});
  await R.readAll({account:ACCOUNT,page:async p=>p.kind==='03'?{rows:[row('990071',{cash_dfrm_dt:'20990110',last_alct_amt:'800',tax_amt:'123'}),row('990072',{}),row('990073',{cash_dfrm_dt:'',last_alct_amt:'',tax_amt:'',rght_type_cd:'01'})],more:false}:{rows:[],more:false},wait:async()=>{},gapMs:0});db.close();})();
const {KisService}=require('../electron/kis-service.cjs');
const snapshot={source:'kis',environment:'live',accountKey:ACCOUNT,timestamp:new Date().toISOString(),cash:200000,reportedTotal:300000,holdings:[{symbol:'990071',name:'Fixture 990071',quantity:10,cost:5000,price:5000,marketValue:50000,unrealized:0}]};
dialog.showOpenDialog=async()=>({canceled:false,filePaths:[path.join(process.env.PORTFOLIO_SMOKE_DATA,'fixture-only-no-file-read.json')]});
KisService.prototype.request=async function(operation){
  if(operation==='quotes')return snapshot.holdings.map(h=>({symbol:h.symbol,price:h.price,retrievedAt:Date.now()}));
  if(operation==='orders')return {source:'kis',environment:'live',startDate:'',endDate:'',retrievedAt:new Date().toISOString(),orders:[]};
  if(operation==='profit')return {source:'kis',environment:'live',startDate:'',endDate:'',retrievedAt:new Date().toISOString(),records:[],summary:{realized:0,fee:0,tax:0,returnPct:0}};
  if(['rights-page','lend-list-page','history','company-chart','chart-bars','chart-stream'].includes(operation))throw new Error('not in this fixture');
  return snapshot;};
const timer=setTimeout(()=>{console.error('Rights desktop timed out');app.exit(1);},90000);
app.once('browser-window-created',(_event,win)=>{win.webContents.setBackgroundThrottling(false);win.hide();win.setSize(1280,900);win.webContents.once('did-finish-load',async()=>{try{
  const run=code=>win.webContents.executeJavaScript(code).catch(error=>{throw new Error(`${error.message} (in: ${code.slice(0,200)})`);});
  const until=async(code,what,ms=20000)=>{const t=Date.now();while(Date.now()-t<ms){if(await run(code))return;await new Promise(r=>setTimeout(r,200));}throw new Error('Timed out waiting for '+what);};
  const capture=async name=>{await run('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))');await new Promise(r=>setTimeout(r,300));
    for(let attempt=0;attempt<3;attempt++){try{fs.writeFileSync(path.join(output,name+'.png'),(await win.webContents.capturePage(undefined,{stayHidden:true,stayAwake:true})).toPNG());return;}catch(error){if(attempt===2)throw error;await new Promise(r=>setTimeout(r,250));}}};
  const navigate=async tab=>{await run(`Array.from(document.querySelectorAll('.nav')).find(b=>b.dataset.tab===${JSON.stringify(tab)}).click()`);await until(`document.querySelector('h1')?.textContent===${JSON.stringify(tab)}`,'navigation to '+tab);};
  await run('window.portfolio.importKis()');await until(`window.portfolio.getRights().then(v=>v.rows.length===3)`,'the records through rights:get');
  await navigate('Fees & taxes');await until(`Boolean(document.querySelector('[aria-label="KIS\\'s rights records"]'))`,'the section');
  const box=`document.querySelector('[aria-label="KIS\\'s rights records"]')`;
  const head=await run(`${box}.querySelector('h2').textContent`);assert.equal(head,"KIS's rights records");
  const sub=await run(`${box}.querySelector('small').textContent`);assert.match(sub,/^KIS's record of dividends and other rights for this account · 3 records · read \d\d\/\d\d \d\d:\d\d KST$/,sub);
  const rows=await run(`Array.from(${box}.querySelectorAll('[aria-label="Rights records"] tbody tr')).map(r=>Array.from(r.cells).map(c=>c.innerText.replace(/\\s+/g,' ').trim()))`);
  assert.deepEqual(rows.map(r=>r[0].split(' ').pop()),['990072','990071','990073'],'newest pay date first; not paid yet last');
  assert.deepEqual(rows[0].slice(1),['03 01','2099-12-31','2099-04-15','₩1,500','₩231']);assert.deepEqual(rows[2].slice(3),['—','—','—']);
  assert.match(await run(`${box}.textContent`),/Not recorded as income yet: the first records are shown to you before the app records any\./);
  for(const theme of ['dark','light']){if(await run('document.documentElement.dataset.theme')!==theme){await run(`document.querySelector('[aria-label="Dark mode"]').click()`);await until(`document.documentElement.dataset.theme===${JSON.stringify(theme)}`,'the theme switch');}
    await run(`${box}.scrollIntoView({block:'start'})`);await capture(`rights-${theme}`);}
  console.log('Rights desktop passed: '+sub+' | '+rows.map(r=>r.join(' / ')).join(' || '));clearTimeout(timer);app.exit(0);
}catch(error){console.error(error);clearTimeout(timer);app.exit(1);}});});
setup.then(()=>require('../electron/main.cjs'),error=>{console.error(error);app.exit(1);});
