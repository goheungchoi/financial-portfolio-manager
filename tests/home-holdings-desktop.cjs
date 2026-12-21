// The Home Holdings and Allocation cards (artifacts/reviews/2026-12-22-home-cards; before: 2026-11-18-home-all-holdings): a
// stubbed KIS account with --count made-up holdings (10 and 25). Every holding and every allocation group is listed with no
// inner scroll, the chart controls are behind More, and both themes are captured at the default and the narrow width. Made-up data only; no credential file is read.
const {app,dialog}=require('electron');const assert=require('node:assert/strict');const fs=require('node:fs');const path=require('node:path');
if(!process.env.PORTFOLIO_SMOKE_DATA)throw new Error('Isolated UI data directory required');
app.setPath('userData',process.env.PORTFOLIO_SMOKE_DATA);
const count=Number(process.argv[process.argv.indexOf('--count')+1]);if(!(count>0))throw new Error('--count N required');
const output=process.env.PORTFOLIO_REPORT_DIR??path.resolve('artifacts/home-holdings-desktop');fs.mkdirSync(output,{recursive:true});
const {KisService}=require('../electron/kis-service.cjs');
const holdings=Array.from({length:count},(_,i)=>{const quantity=count-i,price=10000+i*500;return {symbol:String(100100+i*10),name:`Fixture holding ${String.fromCharCode(65+i)}`,quantity,cost:Math.round(price*(i%3===0?.9:i%3===1?1.1:1)),price,marketValue:quantity*price,unrealized:0};});
const snapshot={source:'kis',environment:'mock',timestamp:new Date().toISOString(),cash:200000,reportedTotal:200000+holdings.reduce((s,h)=>s+h.marketValue,0),holdings};
dialog.showOpenDialog=async()=>({canceled:false,filePaths:[path.join(process.env.PORTFOLIO_SMOKE_DATA,'fixture-only-no-file-read.json')]});
KisService.prototype.request=async function(operation){
  if(operation==='quotes')return holdings.map(h=>({symbol:h.symbol,price:h.price,retrievedAt:Date.now()}));
  if(operation==='orders')return {source:'kis',environment:'mock',startDate:'',endDate:'',retrievedAt:new Date().toISOString(),orders:[]};
  if(operation==='profit')return {source:'kis',environment:'mock',startDate:'',endDate:'',retrievedAt:new Date().toISOString(),records:[],summary:{realized:0,fee:0,tax:0,returnPct:0}};
  if(['history','company-chart','chart-bars','chart-stream'].includes(operation))throw new Error('not in this fixture');
  return snapshot;};
const timer=setTimeout(()=>{console.error('Home holdings desktop timed out');app.exit(1);},90000);
app.once('browser-window-created',(_event,win)=>{win.webContents.setBackgroundThrottling(false);win.hide();win.setSize(1280,900);win.webContents.once('did-finish-load',async()=>{try{
  const run=code=>win.webContents.executeJavaScript(code).catch(error=>{throw new Error(`${error.message} (in: ${code.slice(0,200)})`);});
  const until=async(code,what,ms=20000)=>{const t=Date.now();while(Date.now()-t<ms){if(await run(code))return;await new Promise(r=>setTimeout(r,200));}throw new Error('Timed out waiting for '+what);};
  const capture=async name=>{await run('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))');await new Promise(r=>setTimeout(r,300));
    for(let attempt=0;attempt<3;attempt++){try{fs.writeFileSync(path.join(output,name+'.png'),(await win.webContents.capturePage(undefined,{stayHidden:true,stayAwake:true})).toPNG());return;}catch(error){if(attempt===2)throw error;await new Promise(r=>setTimeout(r,250));}}};
  await run('window.portfolio.importKis()');
  await until(`document.querySelectorAll('[aria-label="Holdings"] .home-holdings-list>li').length===${count}`,`${count} rows on the Home card`);
  const names=await run(`Array.from(document.querySelectorAll('[aria-label="Holdings"] .company-link')).map(b=>b.textContent)`);
  assert.deepEqual(names,[...holdings].sort((x,y)=>y.marketValue-x.marketValue).map(h=>h.name),'every holding, largest value first');
  assert.ok((await run(`document.querySelector('[aria-label="Holdings"] .section-head').innerText`)).includes(`All ${count} →`));
  // Home cards (2026-12-22): no element in either card scrolls on its own; every holding and every allocation group is listed,
  // each group on one line; the chart controls are behind More (closed by default) and work from the keyboard; a focused row
  // shows the tooltip it is described by.
  const scrollers=`Array.from(document.querySelectorAll('[aria-label="Holdings"] *, [aria-label="Allocation"] *')).filter(e=>{const o=getComputedStyle(e).overflowY;return (o==='auto'||o==='scroll')&&e.scrollHeight>e.clientHeight+1;}).map(e=>e.className||e.tagName)`;
  assert.deepEqual(await run(scrollers),[],'no inner scroll in either card');
  const lines=await run(`Array.from(document.querySelectorAll('[aria-label="Allocation"] .allocation-line')).map(b=>({h:Math.round(b.getBoundingClientRect().height),t:b.innerText.replace(/\\s+/g,' ')}))`);
  assert.equal(lines.length,count+1,'every group (each holding by company) and cash');assert.ok(lines.every(l=>l.h<=32),'one line each: '+JSON.stringify(lines.map(l=>l.h)));
  assert.equal(await run(`document.querySelector('[aria-label="Allocation"] .allocation-more').open`),false,'More closed by default');
  assert.equal(await run(`document.querySelector('[aria-label="Allocation"] [aria-label="Allocation chart style"]').checkVisibility()`),false,'the controls are behind More');
  assert.ok(await run(`document.querySelector('[aria-label="Allocation"] .allocation-insights').innerText.includes('Largest group')`),'the insights stay visible');
  await run(`document.querySelector('[aria-label="Allocation"] .allocation-line').focus()`);
  assert.equal(await run(`(()=>{const b=document.activeElement,id=b.getAttribute('aria-describedby');return id&&document.getElementById(id)?.getAttribute('role');})()`),'tooltip','a focused row is described by the tooltip');
  await run(`document.activeElement.blur();document.querySelector('[aria-label="Allocation"] .allocation-more>summary').focus()`);
  // A summary is keyboard-operable by itself (Enter and Space); the hidden test window takes no key input, so it is focused and
  // then activated.
  assert.equal(await run('document.activeElement.tagName'),'SUMMARY','More takes the focus');await run('document.activeElement.click()');
  await until(`document.querySelector('[aria-label="Allocation"] .allocation-more').open`,'More opened from the keyboard');
  assert.ok(await run(`document.querySelector('[aria-label="Allocation"] [aria-label="Allocation chart style"]').checkVisibility()`),'the controls show under More');
  await run(`document.querySelector('[aria-label="Allocation"] .allocation-more>summary').click();document.activeElement.blur()`);
  for(const [width,label] of [[1280,'default'],[1000,'narrow']]){win.setSize(width,900);await new Promise(r=>setTimeout(r,300));
    assert.deepEqual(await run(scrollers),[],`no inner scroll at ${label}`);
    for(const theme of ['dark','light']){
      if(await run('document.documentElement.dataset.theme')!==theme){await run(`document.querySelector('[aria-label="Dark mode"]').click()`);await until(`document.documentElement.dataset.theme===${JSON.stringify(theme)}`,'the theme switch');}
      await run(`{const s=document.querySelector('.home-bottom');s.style.scrollMarginTop='70px';s.scrollIntoView({block:'start'});}`);await capture(`home-cards-${count}-${label}-${theme}`);
      if(label==='narrow'){await run(`{const s=document.querySelector('[aria-label="Allocation"]');s.style.scrollMarginTop='70px';s.scrollIntoView({block:'start'});}`);await capture(`home-cards-${count}-${label}-${theme}-allocation`);}}}
  const m=await run(`(()=>{const h=document.querySelector('[aria-label="Holdings"]').getBoundingClientRect(),a=document.querySelector('[aria-label="Allocation"]').getBoundingClientRect();return {holdings:Math.round(h.height),allocation:Math.round(a.height)};})()`);
  console.log(`Home cards desktop passed: ${count} rows and ${count+1} groups, Holdings ${m.holdings}px, Allocation ${m.allocation}px, no inner scroll`);clearTimeout(timer);app.exit(0);
}catch(error){console.error(error);clearTimeout(timer);app.exit(1);}});});
require('../electron/main.cjs');
