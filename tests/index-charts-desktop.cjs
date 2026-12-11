// Index candles in Discover (planner 2026-12-12, artifacts/reviews/2026-12-12-index-charts): on a made-up KIS account
// (fixture replies only; nothing reaches a real service) the Indices section shows a tile per index and the chosen
// index's Day / Week / Month candles. Checked: not connected, the Korean tiles and chart with volume, the hover readout,
// the period switch, the U.S. tiles with one index unavailable, no volume strip for U.S. indices, both themes, wide and
// narrow. Screenshots go to PORTFOLIO_REPORT_DIR.
const {app,dialog}=require('electron');const fs=require('node:fs');const path=require('node:path');const assert=require('node:assert/strict');
if(!process.env.PORTFOLIO_SMOKE_DATA)throw new Error('Isolated UI data directory required');
app.setPath('userData',process.env.PORTFOLIO_SMOKE_DATA);
const ACCOUNT='index-fixture';
const output=process.env.PORTFOLIO_REPORT_DIR??path.resolve('artifacts/index-charts-desktop');fs.mkdirSync(output,{recursive:true});
const domestic={accountKey:ACCOUNT,environment:'mock',source:'kis',cash:10000000,reportedTotal:10000000,holdings:[]};
const overseas={accountKey:ACCOUNT+':US',environment:'mock',source:'kis-us',currency:'USD',cash:0,reportedTotal:0,holdings:[]};
dialog.showOpenDialog=async()=>({canceled:false,filePaths:[path.join(process.env.PORTFOLIO_SMOKE_DATA,'fake-file-never-read.json')]});
const BASE={KOSPI:2600,KOSDAQ:850,KOSPI200:350,SPX:5200,COMP:16500,DJI:39000,NDX:18200,SOX:4800,VIX:16};
const iso=t=>new Date(t).toISOString().slice(0,10);const DAY=86400000;
// Invented candles: a gentle wave, oldest first, keyed by their period as the worker gives them.
function fixture(index,period){const n=(period==='D'?120:period==='W'?104:120)+59,base=BASE[index],kr=['KOSPI','KOSDAQ','KOSPI200'].includes(index);const end=Date.parse('2026-12-11T00:00:00Z');
  return Array.from({length:n},(_,i)=>{const t=period==='D'?end-(n-1-i)*DAY:period==='W'?end-(n-1-i)*7*DAY:Date.UTC(2026,11-(n-1-i),1);const c=base*(1+0.08*Math.sin(i/9)+i*0.0006),o=c*(1+0.006*Math.cos(i*1.7));
    let day=iso(t);if(period==='W'){const d=new Date(t),wd=(d.getUTCDay()+6)%7;day=iso(t-wd*DAY);}
    return {day,open:+o.toFixed(2),high:+(Math.max(o,c)*1.007).toFixed(2),low:+(Math.min(o,c)*0.993).toFixed(2),close:+c.toFixed(2),volume:kr?Math.round(400000+150000*Math.sin(i)):null};});}
const asked=[];
require('../electron/kis-service.cjs').KisService.prototype.request=async function(operation,payload){
  if(operation==='import')return this.workerScript==='provider-worker.cjs'?{aiConnected:false,dartConnected:false,pushConnected:false}:{...domestic,timestamp:new Date().toISOString()};
  if(operation==='refresh')return {...domestic,timestamp:new Date().toISOString()};
  if(operation==='live-context')return {balance:{...domestic,timestamp:new Date().toISOString()},quotes:[],marketSession:{open:false,status:'closed'}};
  if(operation==='us-context')return {balance:{...overseas,timestamp:new Date().toISOString()},quotes:[],warnings:[],marketSession:{open:false,status:'closed'}};
  if(operation==='orders')return {orders:[],environment:'mock',retrievedAt:new Date().toISOString()};if(operation==='us-orders'||operation==='us-order-history')return [];
  if(operation==='quotes')return [];if(operation==='index-history')return [];if(operation==='news')return [];
  if(operation==='index-candles'){const {index,period}=payload.request;asked.push(`${index}:${period}`);if(index==='NDX')throw new Error('FEATURE_UNAVAILABLE');
    const all=fixture(index,period),keep=period==='W'?104:120;return {index,period,rows:all.slice(-keep),earlier:all.slice(0,-keep).map(r=>r.close),dropped:index==='KOSDAQ'?1:0,calls:1};}
  throw new Error('FEATURE_UNAVAILABLE');};
const timer=setTimeout(()=>{console.error('Index charts desktop timed out');app.exit(1);},180000);
app.once('browser-window-created',(_event,win)=>{win.webContents.setBackgroundThrottling(false);win.hide();win.webContents.on('console-message',(e,level,message)=>{if(level>=2||/error/i.test(message))console.error('[renderer]',String(message).slice(0,600));});win.webContents.once('did-finish-load',async()=>{try{
  const run=code=>win.webContents.executeJavaScript(code).catch(error=>{throw new Error(`${error.message} (in: ${code.slice(0,200)})`);});
  const until=async(code,what,ms=15000)=>{const t=Date.now();while(Date.now()-t<ms){if(await run(code))return;await new Promise(r=>setTimeout(r,150));}throw new Error('Timed out waiting for '+what);};
  const capture=async name=>{await run('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))');await new Promise(r=>setTimeout(r,300));
    for(let attempt=0;attempt<3;attempt++){try{fs.writeFileSync(path.join(output,name+'.png'),(await win.webContents.capturePage(undefined,{stayHidden:true,stayAwake:true})).toPNG());return;}catch(error){if(attempt===2)throw error;await new Promise(r=>setTimeout(r,250));}}};
  const navigate=async tab=>{await run(`Array.from(document.querySelectorAll('.nav')).find(b=>b.dataset.tab===${JSON.stringify(tab)}).click()`);await until(`document.querySelector('h1')?.textContent===${JSON.stringify(tab)}`,'navigation to '+tab);};
  const sec=`document.querySelector('[aria-label="Indices"]')`;
  const tiles=()=>run(`Array.from(${sec}.querySelectorAll('.index-tile')).map(b=>b.textContent)`);
  const clickText=(scope,text)=>run(`Array.from(${scope}.querySelectorAll('button')).find(b=>b.textContent.trim()===${JSON.stringify(text)}).click()`);
  const tile=label=>run(`Array.from(${sec}.querySelectorAll('.index-tile')).find(b=>b.querySelector('.index-name').textContent===${JSON.stringify(label)}).click()`);
  const hover=frac=>run(`(()=>{const svg=${sec}.querySelector('.index-chart svg');const b=svg.getBoundingClientRect();svg.dispatchEvent(new PointerEvent('pointermove',{bubbles:true,clientX:b.left+b.width*${frac},clientY:b.top+b.height/2}));return true;})()`);
  const tip=()=>run(`${sec}.querySelector('.perf-tooltip')?.textContent??''`);
  const overflow=()=>run('document.documentElement.scrollWidth-document.documentElement.clientWidth');
  win.setSize(1346,900);
  // Not connected: the section says so and asks KIS nothing.
  await navigate('Discover');await until(`Boolean(${sec})`,'the Indices section');
  assert.match(await run(`${sec}.textContent`),/Connect your KIS account to see index charts\./);assert.equal(asked.length,0);await capture('not-connected');
  await run('window.portfolio.importKis()');await run('window.portfolio.refreshPortfolio()');
  await navigate('Holdings');await navigate('Discover');
  await run(`Array.from(document.querySelectorAll('[aria-label="Discover market"] button')).find(b=>b.textContent==='Korea').click()`);
  await until(`${sec}.querySelectorAll('.index-tile b').length===3`,'three Korean tiles with levels');
  assert.deepEqual((await tiles()).map(t=>t.match(/^(KOSPI 200|KOSPI|KOSDAQ)/)[1]),['KOSPI','KOSDAQ','KOSPI 200']);
  await until(`${sec}.querySelectorAll('.index-chart .candle-up, .index-chart .candle-down').length>=200`,'KOSPI Day candles');
  assert.equal(await run(`${sec}.querySelectorAll('.index-chart svg.index-volume').length`),1,'a volume strip for a Korean index');
  assert.equal(await run(`${sec}.querySelectorAll('.ma-line').length`),3);
  // The averages are computed with the earlier closes: every line starts at the first candle.
  assert.deepEqual(await run(`Array.from(${sec}.querySelectorAll('.ma-line')).map(p=>Math.abs(Math.round(Number(p.getAttribute('d').match(/^M([\\d.]+)/)[1])-Number(${sec}.querySelector('.index-chart g.candle-up line, .index-chart g.candle-down line').getAttribute('x1')))))`),[0,0,0]);
  // Names never overflow their tile.
  assert.equal(await run(`Array.from(${sec}.querySelectorAll('.index-tile')).filter(t=>t.scrollWidth>t.clientWidth+1).length`),0);assert.match(await run(`${sec}.querySelector('.index-legend').textContent`),/5 avg.*20 avg.*60 avg/);
  assert.match(await run(`${sec}.querySelector('.small-print').textContent`),/^Source KIS · as of \d\d:\d\d KST/);
  assert.equal(asked[0],'KOSPI:D','the chosen index first');
  await hover(0.5);await until(`Boolean(${sec}.querySelector('.perf-tooltip'))`,'the readout');const t=await tip();
  assert.match(t,/Open [\d,.]+ · High [\d,.]+Low [\d,.]+ · Close [\d,.]+/);assert.match(t,/vs the previous close/);assert.match(t,/Volume [\d.]+K? \(KIS units\)/);
  await capture('kr-day-1346-dark');
  await clickText(`${sec}.querySelector('[aria-label="Candle period"]')`,'Week');await until(`${sec}.querySelectorAll('.index-chart .candle-up, .index-chart .candle-down').length>=200&&${JSON.stringify('x')}`,'Week candles');
  await until(`Array.from(${sec}.querySelectorAll('.index-chart g.candle-up, .index-chart g.candle-down')).length===104`,'104 week candles');
  await hover(0.5);await until(`/Week of/.test(${sec}.querySelector('.perf-tooltip')?.textContent??'')`,'a week readout');
  await clickText(`${sec}.querySelector('[aria-label="Candle period"]')`,'Month');await until(`Array.from(${sec}.querySelectorAll('.index-chart g.candle-up, .index-chart g.candle-down')).length===120`,'120 month candles');
  await hover(0.98);await until(`/^Dec 2026/.test(${sec}.querySelector('.perf-tooltip')?.textContent??'')`,'the month readout names the month');await capture('kr-month-1346-dark');
  await clickText(`${sec}.querySelector('[aria-label="Candle period"]')`,'Day');
  await tile('KOSDAQ');await until(`/1 incomplete row left out/.test(${sec}.querySelector('.small-print')?.textContent??'')`,'the dropped-row note');
  // U.S.: six tiles, the Nasdaq 100 unavailable, no volume strip.
  await run(`Array.from(document.querySelectorAll('[aria-label="Discover market"] button')).find(b=>b.textContent==='U.S.').click()`);
  await until(`${sec}.querySelectorAll('.index-tile b').length===5&&/Unavailable/.test(${sec}.textContent)`,'five U.S. levels and one unavailable');
  assert.equal(await run(`Array.from(${sec}.querySelectorAll('.index-tile')).filter(t=>t.scrollWidth>t.clientWidth+1).length`),0,'no U.S. tile overflows');
  assert.deepEqual(await run(`Array.from(${sec}.querySelectorAll('.index-tile .index-name')).map(n=>n.textContent)`),['S&P 500','Nasdaq Composite','Dow Jones','Nasdaq 100','Philadelphia Semiconductor','VIX']);
  await until(`${sec}.querySelectorAll('.index-chart g.candle-up, .index-chart g.candle-down').length===120`,'S&P 500 Day candles');
  assert.equal(await run(`${sec}.querySelectorAll('svg.index-volume').length`),0,'no volume strip for a U.S. index');
  await hover(0.5);await until(`Boolean(${sec}.querySelector('.perf-tooltip'))`,'the U.S. readout');assert.doesNotMatch(await tip(),/Volume/);
  await capture('us-day-1346-dark');
  await tile('Nasdaq 100');await until(`/Nasdaq 100: Not available from KIS right now\\./.test(${sec}.textContent)`,'the unavailable chart');await capture('us-unavailable');
  await tile('VIX');await until(`${sec}.querySelectorAll('.index-chart g.candle-up, .index-chart g.candle-down').length===120`,'VIX candles');
  // Light theme and narrow.
  await run("document.querySelector('[aria-label=\"Dark mode\"]').click()");await until(`document.documentElement.dataset.theme==='light'`,'light theme');
  await run('window.scrollTo(0,0)');await capture('us-vix-1346-light');
  await run(`Array.from(document.querySelectorAll('[aria-label="Discover market"] button')).find(b=>b.textContent==='Korea').click()`);await until(`${sec}.querySelectorAll('.index-tile b').length===3`,'Korean tiles again');
  await capture('kr-1346-light');
  win.setSize(820,900);await new Promise(r=>setTimeout(r,500));assert.ok(await overflow()<=0,'no sideways scroll at 820 px');await capture('kr-820-light');
  await run("document.querySelector('[aria-label=\"Dark mode\"]').click()");await until(`document.documentElement.dataset.theme==='dark'`,'dark theme');await capture('kr-820-dark');
  console.log('Index charts desktop passed: not connected, Korean tiles and Day/Week/Month candles with volume and the readout, the dropped-row note, U.S. tiles with one unavailable and no volume, both themes, 1346 and 820 px.');clearTimeout(timer);app.exit(0);
}catch(error){console.error(error);clearTimeout(timer);app.exit(1);}});});
require('../electron/main.cjs');
