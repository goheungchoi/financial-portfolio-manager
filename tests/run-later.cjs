// Runs the whole npm test list as if it were later: 60 days, 400 days and 800 days from today. A fixture whose fixed date
// the real clock passes (a reversal window, a lesson's expiry, a loan's end, a tax year) fails here long before it fails
// in npm test (found 2026-12-01: a fixture's exit aged past the 30-day reversal window and npm test failed on its own).
// A file with such fixtures starts its clock on the day it was written (tests/helpers/start-clock.cjs). Part of the
// pre-release check: npm run test:later.
const path=require('node:path');const {spawnSync}=require('node:child_process');
const root=path.resolve(__dirname,'..');const files=require('./test-list.cjs').testFiles();
let failed=0;
for(const days of [60,400,800]){const at=new Date(Date.now()+days*86400000).toISOString();
  const r=spawnSync(process.execPath,['--require',path.join(__dirname,'helpers','shift-clock.cjs'),'--test',...files],{cwd:root,encoding:'utf8',maxBuffer:64*1024*1024,env:{...process.env,PORTFOLIO_FAKE_NOW:at}});
  const out=(r.stdout??'')+(r.stderr??'');const pass=/ℹ pass (\d+)/.exec(out)?.[1],fail=/ℹ fail (\d+)/.exec(out)?.[1];
  console.log(`+${days} days (${at.slice(0,10)}): pass ${pass??'?'}, fail ${fail??'?'}`);
  if(r.status!==0){failed++;const names=[...out.matchAll(/^✖ (.+)$/gm)].map(m=>m[1]).filter(n=>n!=='failing tests:');console.log([...new Set(names)].slice(0,20).map(n=>'  ✖ '+n).join('\n'));}}
process.exit(failed?1:0);
