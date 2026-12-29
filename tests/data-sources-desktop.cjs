// The Data sources card on Connections (design 3b): one source not answering, one working, one not set up, the counts
// behind More, and Home's line. The record is made up; no request is sent.
const {app}=require('electron');const assert=require('node:assert/strict');const fs=require('node:fs');const path=require('node:path');const {DatabaseSync}=require('node:sqlite');
if(!process.env.PORTFOLIO_SMOKE_DATA)throw new Error('Isolated UI data directory required');
app.setPath('userData',process.env.PORTFOLIO_SMOKE_DATA);
const output=process.env.PORTFOLIO_REPORT_DIR??path.resolve('artifacts/data-sources-desktop');fs.mkdirSync(output,{recursive:true});
{const {SourceHealth}=require('../electron/source-health.cjs');const db=new DatabaseSync(path.join(process.env.PORTFOLIO_SMOKE_DATA,'portfolio.sqlite'));let now=0;const h=new SourceHealth(db,{clock:()=>now});
  for(const hours of [80,40,1]){now=Date.now()-hours*3600000;h.fail('NASDAQ','calendar','NASDAQ_UNAVAILABLE');}now=Date.now()-60000;h.ok('NEWS','feed.example');h.fail('KIS','daily','INVALID_RESPONSE','990001');db.close();}
const {KisService}=require('../electron/kis-service.cjs');
KisService.prototype.request=async function(operation){throw new Error('No KIS or AI request in this fixture: '+operation);};
global.fetch=async()=>{throw new Error('No network in this fixture');};
const timer=setTimeout(()=>{console.error('Data sources desktop timed out');app.exit(1);},90000);
app.once('browser-window-created',(_event,win)=>{win.webContents.setBackgroundThrottling(false);win.hide();win.setSize(1280,900);win.webContents.once('did-finish-load',async()=>{try{
  const run=code=>win.webContents.executeJavaScript(code);
  const until=async(code,what)=>{const t=Date.now();while(Date.now()-t<20000){if(await run(code))return;await new Promise(r=>setTimeout(r,200));}throw new Error('Timed out waiting for '+what+'. Page: '+String(await run('document.body.innerText')).slice(0,1500));};
  const capture=async name=>{await new Promise(r=>setTimeout(r,400));fs.writeFileSync(path.join(output,'data-sources-'+name+'.png'),(await win.webContents.capturePage(undefined,{stayHidden:true,stayAwake:true})).toPNG());};
  await until(`Array.from(document.querySelectorAll('.attention-list li')).some(li=>li.innerText.includes('Data unavailable: Nasdaq U.S. earnings calendar since '))`,"Home's line");await capture('home');
  await run(`Array.from(document.querySelectorAll('.nav')).find(b=>b.dataset.tab==='Connections').click()`);
  const card=`Array.from(document.querySelectorAll('section,.card')).filter(c=>c.querySelector('h2,h3')?.textContent==='Data sources').at(-1)`;
  await until(`Boolean(${card})`,'the Data sources card');await run(card+'.scrollIntoView({block:"start"})');
  const text=await run(card+'.innerText');assert.match(text,/U\.S\. earnings calendar[\s\S]*Not answering since \d+ \w+/);assert.match(text,/News feeds[\s\S]*Working/);assert.match(text,/KIS company research[\s\S]*Not set up/);assert.ok(!/Federal Reserve dates end/.test(text));
  assert.ok(!text.includes('NASDAQ_UNAVAILABLE'),'codes only behind More');
  await run(card+`.querySelector('details').open=true`);assert.match(await run(card+'.innerText'),/NASDAQ_UNAVAILABLE/);for(const theme of ['dark','light']){if(await run('document.documentElement.dataset.theme')!==theme){await run(`document.querySelector('[aria-label="Dark mode"]').click()`);await until(`document.documentElement.dataset.theme==='${theme}'`,theme);}await capture(theme);}
  win.setSize(760,900);await new Promise(r=>setTimeout(r,400));await run(card+'.scrollIntoView({block:"start"})');await capture('narrow');assert.ok(await run('document.documentElement.scrollWidth<=document.documentElement.clientWidth+1'),'no sideways scroll');
  console.log('Data sources desktop passed');clearTimeout(timer);app.exit(0);
}catch(error){console.error(error);clearTimeout(timer);app.exit(1);}});});require('../electron/main.cjs');
