// Pagination (planner 2026-12-10, artifacts/reviews/2026-12-10-pagination): on a made-up KIS account (fixture replies
// only; nothing reaches a real service) Deposits & withdrawals has 25 records, two of them detected: 10 a page, the
// detected ones on top of page 1, Next and Previous, a Remove on the last page clamps it, and Record goes back to page 1;
// the form is shown wide and narrow. Activity has 52 orders: 20 a page, the search goes back to page 1, the counts stay
// full. Screenshots go to PORTFOLIO_REPORT_DIR.
const {app,dialog}=require('electron');const fs=require('node:fs');const path=require('node:path');const assert=require('node:assert/strict');
if(!process.env.PORTFOLIO_SMOKE_DATA)throw new Error('Isolated UI data directory required');
app.setPath('userData',process.env.PORTFOLIO_SMOKE_DATA);
const ACCOUNT='page-fixture';
const seedDay=offset=>new Date(Date.now()+9*3600000-offset*86400000).toISOString().slice(0,10);
process.env.PORTFOLIO_PERFORMANCE_SEED=JSON.stringify({account:ACCOUNT,history:[[40,10000000],[3,10000000],[2,10000000],[1,10000000]].map(([offset,value])=>({day:seedDay(offset),at:0,KRW:{equity:value,cash:value},USD:null,fx:null,equityKRW:value})),reviews:[]});
const output=process.env.PORTFOLIO_REPORT_DIR??path.resolve('artifacts/pagination-desktop');fs.mkdirSync(output,{recursive:true});
const domestic={accountKey:ACCOUNT,environment:'mock',source:'kis',cash:10000000,reportedTotal:10000000,holdings:[]};
const overseas={accountKey:ACCOUNT+':US',environment:'mock',source:'kis-us',currency:'USD',cash:0,reportedTotal:0,holdings:[]};
dialog.showOpenDialog=async()=>({canceled:false,filePaths:[path.join(process.env.PORTFOLIO_SMOKE_DATA,'fake-file-never-read.json')]});
const now=Date.now();
const orders=Array.from({length:52},(_,i)=>({id:`fixture-${i}`,orderId:String(70000+i),symbol:i%2?'990101':'990202',name:i%2?'Fixture Alpha':'Fixture Beta',side:i%3?'Buy':'Sell',status:'Filled',quantity:10,filled:10,remaining:0,averagePrice:1000+i,executionAmount:(1000+i)*10,timestamp:now-i*600000}));
require('../electron/kis-service.cjs').KisService.prototype.request=async function(operation,payload){
  if(operation==='import')return this.workerScript==='provider-worker.cjs'?{aiConnected:false,dartConnected:false,pushConnected:false}:{...domestic,timestamp:new Date().toISOString()};
  if(operation==='refresh')return {...domestic,timestamp:new Date().toISOString()};
  if(operation==='live-context')return {balance:{...domestic,timestamp:new Date().toISOString()},quotes:[],marketSession:{open:false,status:'closed'}};
  if(operation==='us-context')return {balance:{...overseas,timestamp:new Date().toISOString()},quotes:[],warnings:[],marketSession:{open:false,status:'closed'}};
  if(operation==='orders')return {orders,environment:'mock',retrievedAt:new Date().toISOString()};if(operation==='us-orders'||operation==='us-order-history')return [];
  if(operation==='quotes')return (payload?.symbols??[]).map(symbol=>({symbol,price:1000,retrievedAt:Date.now()}));
  if(operation==='index-history')return Array.from({length:4},(_,i)=>({day:seedDay(3-i),close:5000+i*20}));if(operation==='news')return [];
  throw new Error('FEATURE_UNAVAILABLE');};
const timer=setTimeout(()=>{console.error('Pagination desktop timed out');app.exit(1);},180000);
app.once('browser-window-created',(_event,win)=>{win.webContents.setBackgroundThrottling(false);win.hide();win.webContents.once('did-finish-load',async()=>{try{
  const run=code=>win.webContents.executeJavaScript(code).catch(error=>{throw new Error(`${error.message} (in: ${code.slice(0,200)})`);});
  const until=async(code,what,ms=15000)=>{const t=Date.now();while(Date.now()-t<ms){if(await run(code))return;await new Promise(r=>setTimeout(r,150));}throw new Error('Timed out waiting for '+what);};
  const capture=async name=>{await run('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))');await new Promise(r=>setTimeout(r,300));
    for(let attempt=0;attempt<3;attempt++){try{fs.writeFileSync(path.join(output,name+'.png'),(await win.webContents.capturePage(undefined,{stayHidden:true,stayAwake:true})).toPNG());return;}catch(error){if(attempt===2)throw error;await new Promise(r=>setTimeout(r,250));}}};
  const navigate=async tab=>{await run(`Array.from(document.querySelectorAll('.nav')).find(b=>b.dataset.tab===${JSON.stringify(tab)}).click()`);await until(`document.querySelector('h1')?.textContent===${JSON.stringify(tab)}`,'navigation to '+tab);};
  const q=label=>`document.querySelector('[aria-label=${JSON.stringify(label)}]')`;
  const tick=()=>new Promise(r=>setTimeout(r,150));
  const pager=label=>run(`(()=>{const n=${q(label)};return n?n.querySelector('span').textContent:null;})()`);
  const press=(label,which)=>run(`${q(label)}.querySelector('[aria-label=${JSON.stringify(which)}]').click()`);
  const flowRows=()=>run(`Array.from(${q('Recorded flows')}.tBodies[0].rows).map(r=>({day:r.cells[0].textContent,detected:Boolean(r.querySelector('.role-tag')&&r.cells[3].textContent.includes('Detected')),note:r.cells[3].textContent}))`);
  await run('window.portfolio.importKis()');await run('window.portfolio.refreshPortfolio()');
  // 25 records: 23 by hand (one a day, oldest 30 days ago), 2 detected (old ones, days 28 and 26).
  {const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(path.join(process.env.PORTFOLIO_SMOKE_DATA,'portfolio.sqlite'));const {PerformanceHistory}=require('../electron/performance.cjs');const perf=new PerformanceHistory(db);
    for(let i=0;i<25;i++){const offset=30-i;perf.addFlow(ACCOUNT,{day:seedDay(offset),market:'KR',amount:(i+1)*10000,note:`Record ${i+1}`,...(i===2||i===4?{detected:true}:{})});}db.close();}
  win.setSize(1346,900);
  await navigate('Performance');await until(`Boolean(${q('Deposits and withdrawals')})`,'the flows section');
  await run(`(()=>{const d=${q('Deposits and withdrawals')};d.open=true;})()`);await until(`${q('Recorded flows')}?.tBodies[0].rows.length===10`,'10 rows on page 1');
  assert.match(await run(`${q('Deposits and withdrawals')}.querySelector('summary').textContent`),/· 25$/,'the heading keeps the full count');
  let rows=await flowRows();assert.equal(rows.length,10);assert.ok(rows[0].detected&&rows[1].detected,'the two detected rows on top of page 1');assert.ok(rows.slice(2).every(r=>!r.detected));
  assert.equal(rows[0].day,seedDay(26),'detected: newest first among them');assert.equal(rows[2].day,seedDay(6),'then the newest record');
  assert.ok(rows.slice(2).every((r,i,a)=>i===0||a[i-1].day>=r.day),'newest first');assert.equal(await pager('Deposits and withdrawals pages'),'1–10 of 25');
  await run(`${q('Add a record')}.scrollIntoView({block:'start'})`);await capture('flows-page1-1346');
  await press('Deposits and withdrawals pages','Next page');await tick();assert.equal(await pager('Deposits and withdrawals pages'),'11–20 of 25');
  await press('Deposits and withdrawals pages','Next page');await tick();assert.equal(await pager('Deposits and withdrawals pages'),'21–25 of 25');
  assert.equal(await run(`${q('Deposits and withdrawals pages')}.querySelector('[aria-label="Next page"]').disabled`),true,'Next disabled on the last page');
  await run(`${q('Recorded flows')}.scrollIntoView({block:'center'})`);await capture('flows-page3');
  // Remove on the last page, down to 20 records: the page clamps to page 2, never an empty page.
  for(let k=0;k<5;k++){const before=await run(`${q('Recorded flows')}.tBodies[0].rows.length`);await run(`${q('Recorded flows')}.querySelector('[aria-label^="Remove flow"]').click()`);
    await until(`window.portfolio.getPerformance().then(r=>r.state.flows.length===${24-k})`,'a removal');await tick();
    if(before===1){assert.equal(await pager('Deposits and withdrawals pages'),'11–20 of 20','the last row removed: page 2 shown');}}
  assert.equal(await run(`${q('Recorded flows')}.tBodies[0].rows.length`),10);await capture('flows-after-remove');
  await press('Deposits and withdrawals pages','Previous page');await tick();assert.equal(await pager('Deposits and withdrawals pages'),'1–10 of 20');
  await press('Deposits and withdrawals pages','Next page');await tick();
  // Record from page 2: back to page 1, the new record on it.
  await run(`(()=>{const e=${q('Flow amount')};e.focus();document.execCommand('insertText',false,'123456');})()`);await run(`(()=>{const e=${q('Flow note')};Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,'Newest record');e.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  await run(`Array.from(document.querySelectorAll('button')).find(b=>b.textContent.trim()==='Record deposit').click()`);
  await until(`(${q('Recorded flows')}?.textContent??'').includes('Newest record')`,'the new record on page 1');assert.equal(await pager('Deposits and withdrawals pages'),'1–10 of 21');
  // The form: Type and Account as segmented groups, Amount with its quick amounts beside it, the button at the row's end.
  await run(`${q('Flow type')}.querySelector('[data-value="withdrawal"]').click()`);await tick();assert.equal(await run(`${q('Flow type')}.dataset.value`),'withdrawal');
  assert.ok(await run(`Array.from(document.querySelectorAll('button')).some(b=>b.textContent.trim()==='Record withdrawal')`));
  await run(`${q('Flow type')}.querySelector('[data-value="deposit"]').click()`);await tick();
  await run(`(()=>{const e=${q('Flow amount')};e.focus();document.execCommand('insertText',false,'3000000');})()`);await tick();
  const geo=await run(`(()=>{const r=e=>e.getBoundingClientRect();const a=r(${q('Flow amount')}),chips=r(${q('Flow amount: quick amounts')}),note=r(${q('Flow note')}),btn=r(document.querySelector('.flow-form-actions button')),row=r(document.querySelectorAll('.flow-form-row')[1]);return {chipsBeside:chips.left>a.right&&Math.abs(chips.top-a.top)<12,noteLevel:Math.abs(note.top-a.top),btnRight:Math.round(row.right-btn.right),overflow:document.querySelector('main').scrollWidth-document.querySelector('main').clientWidth};})()`);
  assert.ok(geo.chipsBeside,'quick amounts beside the field: '+JSON.stringify(geo));assert.ok(geo.noteLevel<=1,'Note level with Amount');assert.ok(Math.abs(geo.btnRight)<=1,'the button at the right end');assert.ok(geo.overflow<=2,'no horizontal overflow');
  await run(`${q('Add a record')}.scrollIntoView({block:'start'})`);await capture('flow-form-1346');
  win.setSize(820,900);await tick();await tick();
  const narrow=await run(`(()=>{const r=e=>e.getBoundingClientRect();const btn=r(document.querySelector('.flow-form-actions button')),row=r(document.querySelectorAll('.flow-form-row')[1]);return {left:Math.round(btn.left-row.left),right:Math.round(row.right-btn.right),overflow:document.querySelector('main').scrollWidth-document.querySelector('main').clientWidth};})()`);
  assert.ok(Math.abs(narrow.left)<=1&&Math.abs(narrow.right)<=1,'narrow: the button full width under the fields '+JSON.stringify(narrow));assert.ok(narrow.overflow<=2,'narrow: no horizontal overflow');
  await run(`${q('Add a record')}.scrollIntoView({block:'start'})`);await capture('flow-form-820');
  win.setSize(1346,900);
  // Activity: 52 orders, 20 a page; the search goes back to page 1.
  await navigate('Activity');await until(`document.querySelectorAll('table.activity-orders tbody tr').length===20`,'20 orders on page 1',30000);
  assert.ok(await run(`Array.from(document.querySelectorAll('button')).some(b=>b.textContent.trim()==='Orders (52)')`),'the switch keeps the full count');
  assert.equal(await pager('Order pages'),'1–20 of 52');await press('Order pages','Next page');await tick();await press('Order pages','Next page');await tick();assert.equal(await pager('Order pages'),'41–52 of 52');
  assert.equal(await run(`document.querySelectorAll('table.activity-orders tbody tr').length`),12);await run(`${q('Order pages')}.scrollIntoView({block:'center'})`);await capture('orders-page3');
  await run(`(()=>{const e=${q('Search orders')};Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,'Alpha');e.dispatchEvent(new Event('input',{bubbles:true}));})()`);await tick();
  assert.equal(await pager('Order pages'),'1–20 of 26','the search goes back to page 1');
  await run(`Array.from(document.querySelectorAll('button')).find(b=>/^Execution totals/.test(b.textContent.trim())).click()`);await tick();assert.equal(await pager('Order pages'),'1–20 of 26');
  await run(`window.scrollTo(0,0)`);await capture('orders-search');
  // The Agent desk's armed conditional orders (no count limit; "Only if uncapped", 2026-12-10): 23 armed entries, 20 a page.
  {const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(path.join(process.env.PORTFOLIO_SMOKE_DATA,'portfolio.sqlite'));
    const rt=await run('window.portfolio.getRuntime()');const cfg=rt.config?.scope??JSON.parse(db.prepare('SELECT payload FROM automation_settings WHERE id=1').get().payload).scope;const scope=cfg==='paper'?'paper':`${cfg}:${ACCOUNT}`;const t=Date.now();
    for(let i=0;i<23;i++){const r={id:`C-PAGE-${String(i).padStart(2,'0')}`,scope,status:'armed',symbol:'990101',side:'Buy',quantity:1,limitPrice:900,conditions:[{expr:'price("990101")',op:'<=',value:900-i}],symbols:['990101'],combine:'all',purpose:'entry',createdAt:t-60000+i,expiresAt:t+86400000,priceAtCreation:1000,reviewId:'page-fixture',reason:`Fixture entry ${i+1}`};
      db.prepare('INSERT INTO conditional_orders VALUES(?,?,?,?)').run(r.id,r.scope,r.status,JSON.stringify(r));}db.close();}
  await navigate('Journal');const deskTab=`Array.from(document.querySelectorAll('.journal-tabs button')).find(b=>b.textContent.startsWith('Orders and triggers'))`;
  await until(`Boolean(${deskTab})`,'the Orders and triggers tab');await run(`${deskTab}.click()`);await until(`${deskTab}.getAttribute('aria-pressed')==='true'`,'the desk tab open');
  await until(`document.querySelectorAll('[aria-label="Armed conditional orders"] > li').length===20`,'20 armed orders on page 1');
  assert.equal(await pager('Armed conditional order pages'),'1–20 of 23');await press('Armed conditional order pages','Next page');await tick();
  assert.equal(await pager('Armed conditional order pages'),'21–23 of 23');assert.equal(await run(`document.querySelectorAll('[aria-label="Armed conditional orders"] > li').length`),3);
  await run(`${q('Armed conditional order pages')}.scrollIntoView({block:'center'})`);await capture('desk-armed-page2');
  console.log('Pagination desktop passed: armed orders 20 a page; flows 10 a page with detected rows on top, Remove clamps, Record goes to page 1, the form wide and narrow; orders 20 a page, the search resets the page.');clearTimeout(timer);app.exit(0);
}catch(error){console.error(error);clearTimeout(timer);app.exit(1);}});});
require('../electron/main.cjs');
