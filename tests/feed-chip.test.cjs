// The Market feed chip judged by Korea's own hours (found in live use on 1.6.3: "Stale" every weekday evening while the
// feed worked, because any session of any market in scope, U.S. pre-market included, counted as open). The chip shows
// the Korean holdings' quotes; the app expects them to update only in the KRX regular session (09:00 to 15:30 KST).
// Outside it they are "Closed"; inside it an old quote (none, or more than 60 s) is "Stale". Display only.
const test=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs');const path=require('node:path');
const {buildKisMarket,krSessionAt}=require('../electron/kis-market.cjs');
const at=(day,hm)=>Date.parse(`${day}T${hm}:00+09:00`);
const shell=(()=>{const ts=require('typescript');const src=fs.readFileSync(path.join(__dirname,'../src/Shell.tsx'),'utf8');
  const js=ts.transpileModule(src,{compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX,target:ts.ScriptTarget.ES2022,esModuleInterop:true}}).outputText;
  const mod={exports:{}};new Function('require','module','exports',js)(n=>n.startsWith('.')?new Proxy({},{get:(_,k)=>k==='__esModule'?true:()=>null}):require(n),mod,mod.exports);return mod.exports;})();
const state={status:'connected',snapshot:{environment:'live',timestamp:'t',cash:0,reportedTotal:0,holdings:[{symbol:'990001',name:'Fixture A',quantity:1,cost:1,price:1},{symbol:'990002',name:'Fixture B',quantity:1,cost:1,price:1}]}};
// The chip at a moment: the quotes last updated `age` ms ago (by the stream when `stream`), or never (age null).
const chip=(now,{age=5000,stream=false,closedDays=new Set()}={})=>{const q=t=>stream?{price:1,timestamp:t,receivedAt:t,source:'stream'}:{price:1,retrievedAt:t,source:'rest'};
  const quotes=new Map(age==null?[]:[['990001',q(now-age)],['990002',q(now-age)]]);
  const m={...buildKisMarket(state,quotes,now,{krSession:krSessionAt(now,{closedDays})}),stream:{status:'streaming',subscribed:2}};
  return {label:shell.feedLabel(m,m.quotes.some(x=>x.stale)),tone:shell.feedTone(m,m.quotes.some(x=>x.stale)),line:shell.koreaLine(m),m};};

test('a weekday over the day, winter and summer: Closed outside 09:00 to 15:30 KST whatever U.S. session is open; Live or Stale inside',()=>{
  for(const day of ['2026-12-02','2026-07-15']){// a Wednesday in U.S. winter time and one in U.S. summer time
    const table={'07:00':'Closed','08:10':'Closed','08:35':'Closed','09:00':'Live','12:00':'Live','15:29':'Live','15:30':'Closed','15:45':'Closed','18:30':'Closed','21:00':'Closed','22:45':'Closed','23:45':'Closed'};
    for(const [hm,want] of Object.entries(table)){const old=chip(at(day,hm),{age:10*60000});const fresh=chip(at(day,hm));
      assert.equal(fresh.label,want,`${day} ${hm} fresh`);assert.equal(old.label,want==='Live'?'Stale':'Closed',`${day} ${hm} 10 minutes old`);
      if(want==='Closed'){assert.equal(old.tone,'muted');assert.equal(old.m.status,'connected','no stale status outside the session');}}
  }
});
test('the scope no longer matters: the chip reads Korea\'s session only (U.S. pre-market, regular and after-market alike)',()=>{
  const src=fs.readFileSync(path.join(__dirname,'../electron/main.cjs'),'utf8');assert.equal(src.includes('marketsOpenNow'),false);assert.equal(src.includes('marketsOpen:'),false);
  assert.match(src,/function krSessionNow\(\)\{try\{const closedDays=new Set\(\[\.\.\.\(automation\?\.closedDays\?\?\[\]\),\.\.\.\(automation\?\.officialClosedDays\?\.\(\)\?\?\[\]\)\]\);return require\('\.\/kis-market\.cjs'\)\.krSessionAt\(Date\.now\(\),\{closedDays\}\);\}catch\{return null;\}\}/);
});
test('a holiday and a weekend: Closed all day',()=>{
  assert.equal(chip(at('2026-12-03','11:00'),{age:10*60000,closedDays:new Set(['2026-12-03'])}).label,'Closed','a closed day the app knows');
  assert.equal(chip(at('2026-12-05','11:00'),{age:10*60000}).label,'Closed','Saturday');assert.equal(chip(at('2026-12-06','23:45'),{age:10*60000}).label,'Closed','Sunday night (U.S. Monday pre-market)');
});
test('inside the session: the stream down and the poll skipped shows Stale truthfully; no quote at all is Stale; a fresh poll is Live',()=>{
  const noon=at('2026-12-02','12:00');
  assert.equal(chip(noon,{age:61000}).label,'Stale','poll skipped past 60 s');assert.equal(chip(noon,{age:30000}).label,'Live','a 30 s poll');
  assert.equal(chip(noon,{age:61000,stream:true}).label,'Stale','stream silent past 60 s');assert.equal(chip(noon,{age:null}).label,'Stale','never quoted');
  assert.equal(chip(at('2026-12-02','20:00'),{age:null}).label,'Closed','never quoted, outside the session');
});
test('unknown session (krSession null): judged by age as before',()=>{
  const m=buildKisMarket(state,new Map(),1e6,{});assert.equal(m.krSession,null);assert.equal(m.status,'stale');assert.equal(shell.feedLabel(m,true),'Stale');assert.equal(shell.koreaLine(m),null);
});
test('the panel says per market: "Korea: closed, last quote HH:MM KST." or "Korea: in session."; no U.S. line',()=>{
  const evening=chip(at('2026-12-02','21:00'),{age:5.5*3600000});assert.equal(evening.line,'Korea: closed, last quote 15:30 KST.');
  assert.equal(chip(at('2026-12-02','10:00')).line,'Korea: in session.');
  const src=fs.readFileSync(path.join(__dirname,'../src/Shell.tsx'),'utf8');assert.equal(/U\.S\.:/.test(src),false);
});
