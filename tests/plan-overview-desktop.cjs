// Item 8 stage (c), the desktop hook: two scout runs (the older one with Core 90 days, the newer with Core 180 days and a
// Swing group) are written into this run's own data folder before the app starts. Discover's scout card shows the Plan
// overview (the groups line, the by-stock table with the period and when it was stated, More with "How it changed"), and
// Home shows the "Plan by time" line. Both themes are captured. Made-up 99xxxx stocks and texts only; no KIS account.
const {app}=require('electron');const fs=require('node:fs');const path=require('node:path');const assert=require('node:assert/strict');
if(!process.env.PORTFOLIO_SMOKE_DATA)throw new Error('Isolated UI data directory required');
app.setPath('userData',process.env.PORTFOLIO_SMOKE_DATA);
const output=process.env.PORTFOLIO_REPORT_DIR??path.resolve('artifacts/plan-overview-desktop');fs.mkdirSync(output,{recursive:true});
const olderAt=Date.now()-26*3600000,newerAt=Date.now()-2*3600000;
const kst=ms=>{const k=new Date(ms+9*3600000).toISOString();return `${k.slice(5,10)} ${k.slice(11,16)}`;};
{const {DatabaseSync}=require('node:sqlite');const S=require('../electron/scout.cjs');const db=new DatabaseSync(path.join(process.env.PORTFOLIO_SMOKE_DATA,'portfolio.sqlite'));const store=new S.ScoutStore(db);
  const t=(symbol,role,extra)=>({symbol,name:'Fixture '+symbol,role,targetWeightPct:10,thesis:'Fixture target.',risks:'',horizonDays:null,horizonGroup:null,...extra});
  const put=(at,answer)=>{const plan=S.wholeBasis(S.validatePlan({summary:'Fixture plan by time.',cashTargetPct:30,focus:'Fixture focus.',briefAnswers:[],retrospective:'',...answer}));const saved=store.save('paper',plan,{runId:'fixture-'+at,trigger:'Scheduled',focus:['KR'],model:'claude-opus-5-5'});db.prepare('UPDATE scout_plans SET timestamp=?,payload=? WHERE id=?').run(at,JSON.stringify({...saved,timestamp:at}),saved.id);};
  put(olderAt,{horizonGroups:[{name:'Core',plannedPct:40}],targets:[t('990001','hold',{horizonDays:90,horizonGroup:'Core'}),t('990003','candidate',{horizonDays:30})]});
  put(newerAt,{horizonGroups:[{name:'Core',plannedPct:40},{name:'Swing',plannedPct:20}],targets:[t('990001','hold',{horizonDays:180,horizonGroup:'Core'}),t('990002','add',{horizonDays:20,horizonGroup:'Swing'})]});
  db.close();}
const timer=setTimeout(()=>{console.error('Plan-overview desktop timed out');app.exit(1);},120000);
app.once('browser-window-created',(_event,win)=>{win.webContents.setBackgroundThrottling(false);win.hide();win.webContents.once('did-finish-load',async()=>{try{
  const run=code=>win.webContents.executeJavaScript(code).catch(error=>{throw new Error(`${error.message} (in: ${code.slice(0,200)})`);});
  const until=async(code,what,ms=20000)=>{const t=Date.now();while(Date.now()-t<ms){if(await run(code))return;await new Promise(r=>setTimeout(r,200));}throw new Error('Timed out waiting for '+what);};
  const capture=async name=>{await run('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))');await new Promise(r=>setTimeout(r,300));
    for(let attempt=0;attempt<3;attempt++){try{fs.writeFileSync(path.join(output,name+'.png'),(await win.webContents.capturePage(undefined,{stayHidden:true,stayAwake:true})).toPNG());return;}catch(error){if(attempt===2)throw error;await new Promise(r=>setTimeout(r,250));}}};
  const theme=async v=>{await run(`document.documentElement.dataset.theme=${JSON.stringify(v)};true`);};
  // Home: the one line.
  await until(`Boolean(document.querySelector('[aria-label="Plan by time"]'))`,'Home\'s Plan by time line');
  const home=await run(`document.querySelector('[aria-label="Plan by time"]').textContent`);
  // No account connected: nothing is known to be held, so every held share is a dash, never 0%.
  assert.equal(home,'Plan by time: Core — of 40% · Swing — of 20% · Cash — of 30%.','Home: '+home);
  await run(`document.querySelector('[aria-label="Plan by time"]').scrollIntoView({block:'center'})`);await theme('light');await capture('home-line-light');await theme('dark');await capture('home-line-dark');
  // Discover: the overview.
  await run(`Array.from(document.querySelectorAll('.nav')).find(b=>b.dataset.tab==='Discover').click()`);await until(`Boolean(document.querySelector('[aria-label="Plan overview"]'))`,'the Plan overview');
  const box=`document.querySelector('[aria-label="Plan overview"]')`;
  const line=await run(`${box}.querySelector('[aria-label="Plan by time"]').textContent`);assert.equal(line,'Core — of 40% · Swing — of 20% · Cash — of 30% · Not in a group —','by time: '+line);
  const rows=await run(`Array.from(${box}.querySelectorAll('[aria-label="Plan by stock"] tbody tr')).map(r=>r.innerText.replace(/\\s+/g,' ').trim())`);
  assert.equal(rows.length,2,'two targets: '+JSON.stringify(rows));
  assert.ok(rows[0].includes(`180 days · stated ${kst(newerAt)} · Core`),'990001 period: '+rows[0]);
  const held=await run(`Array.from(${box}.querySelectorAll('[aria-label="Plan by stock"] tbody tr')).map(r=>r.cells[3].textContent)`);assert.deepEqual(held,['—','—'],'Held with no account: '+JSON.stringify(held));
  const planned=await run(`Array.from(${box}.querySelectorAll('[aria-label="Plan by stock"] tbody tr')).map(r=>r.cells[2].textContent)`);assert.deepEqual(planned,['10%','10%'],'item F: whole-account weights, no own-market mark: '+JSON.stringify(planned));assert.ok(rows[1].includes('20 days')&&rows[1].includes('Swing'),'990002 period: '+rows[1]);
  await run(`${box}.querySelector('details').open=true;true`);
  const changes=await run(`Array.from(${box}.querySelectorAll('[aria-label="How the plan changed"] li')).map(li=>li.textContent.replace(/\\s+/g,' ').trim())`);
  assert.equal(changes.length,2,'two runs: '+JSON.stringify(changes));
  for(const want of ['added 990002','dropped 990003','990001 period 90 days → 180 days'])assert.ok(changes[0].includes(want),`newest run says "${want}": ${changes[0]}`);
  assert.ok(changes[1].startsWith(kst(olderAt)+': Core 40%'),'oldest run: '+changes[1]);
  await run(`${box}.scrollIntoView({block:'start'})`);await theme('light');await capture('plan-overview-light');await theme('dark');await capture('plan-overview-dark');
  console.log('Plan-overview desktop passed: '+home+' | '+changes[0]);clearTimeout(timer);app.exit(0);
}catch(error){console.error(error);clearTimeout(timer);app.exit(1);}});});
require('../electron/main.cjs');
