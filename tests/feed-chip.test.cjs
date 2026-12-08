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
test('the panel says per market: "Korea: closed, last quote HH:MM KST." or "Korea: in session."; no U.S. line without a U.S. reading',()=>{
  const evening=chip(at('2026-12-02','21:00'),{age:5.5*3600000});assert.equal(evening.line,'Korea: closed, last quote 15:30 KST.');
  assert.equal(chip(at('2026-12-02','10:00')).line,'Korea: in session.');
  assert.equal(shell.usLine(evening.m),null);assert.equal(shell.chipLabel(evening.m,false),'Closed','no U.S. part: Korea alone, as before');
});
// The U.S. part (the user, 2026-12-03: the chip read "Closed" at 23:52 KST while the U.S. regular session was open).
const {usFeed,usSessionAt,US_FRESH_MS}=require('../electron/kis-market.cjs');
const both=(now,{refreshAge=30000,error=null,errorSince=null,stream='streaming',krError=false,environment='mock',enabled={}}={})=>{const m={...buildKisMarket(krError?{...state,status:'error'}:state,new Map([['990001',{price:1,retrievedAt:now-5000,source:'rest'}],['990002',{price:1,retrievedAt:now-5000,source:'rest'}]]),now,{krSession:krSessionAt(now)}),
  us:usFeed({session:usSessionAt(now,{environment,enabled}),refreshedAt:refreshAge==null?null:now-refreshAge,error,errorSince},now),stream:{status:stream,subscribed:2}};
  const stale=m.quotes.some(x=>x.stale);return {label:shell.chipLabel(m,stale),tone:shell.chipTone(m,stale),line:shell.usLine(m),m};};
test('U.S. part: the U.S. regular session by its own hours, winter and summer',()=>{
  const w=both(at('2026-12-03','23:52'));assert.equal(w.label,'Korea closed · U.S. live');assert.equal(w.tone,'success');assert.equal(w.line,'U.S.: in session, last refresh 23:51 KST.');
  assert.equal(both(at('2026-12-03','23:00')).label,'Korea closed · U.S. closed','U.S. winter pre-market is not the regular session');assert.equal(both(at('2026-12-03','23:00')).tone,'muted');
  assert.equal(both(at('2026-07-15','22:45')).label,'Korea closed · U.S. live','summer: regular from 22:30 KST');
  assert.equal(both(at('2026-12-03','10:00')).label,'Korea live · U.S. closed');assert.equal(both(at('2026-12-03','10:00')).line,'U.S.: closed, last refresh 09:59 KST.');
  assert.equal(both(at('2026-12-05','12:00')).label,'Korea closed · U.S. closed','Saturday');
});
test('U.S. part: stale after 3 minutes without a refresh in session, never when closed; a failing refresh says Failed with its code',()=>{
  const night=at('2026-12-03','23:52');
  assert.equal(both(night,{refreshAge:US_FRESH_MS-1000}).label,'Korea closed · U.S. live');
  const old=both(night,{refreshAge:US_FRESH_MS+1000});assert.equal(old.label,'Korea closed · U.S. stale');assert.equal(old.tone,'warning');assert.match(old.line,/^U\.S\.: in session, last refresh 23:48 KST \(over 3 minutes ago\)\.$/);
  assert.equal(both(night,{refreshAge:null}).line,'U.S.: in session, no refresh yet.');
  assert.equal(both(at('2026-12-03','12:00'),{refreshAge:6*3600000}).label,'Korea live · U.S. closed','closed: old is not stale');
  const f=both(night,{error:'US_RATE_LIMITED',errorSince:night-120000});assert.equal(f.label,'Korea closed · U.S. failed');assert.equal(f.tone,'warning');assert.equal(f.line,'U.S.: the price refresh is failing (US_RATE_LIMITED) since 23:50 KST.');
  assert.equal(both(night,{krError:true}).label,'Korea failed · U.S. live');assert.equal(both(night,{krError:true}).tone,'warning');
});
test('U.S. part: a whole-feed state stands alone; main adds the U.S. part only once the U.S. side is read, its time set on a successful refresh',()=>{
  const r=both(at('2026-12-03','23:52'),{stream:'reconnecting'});assert.equal(r.label,'Reconnecting');assert.equal(r.tone,'warning');
  const src=fs.readFileSync(path.join(__dirname,'../electron/main.cjs'),'utf8');
  assert.ok(src.includes("usSnapshot?.accountKey===kisState.snapshot.accountKey+':US'?{us:m.usFeed({session:m.usSessionAt(Date.now(),{environment:kisState.snapshot.environment??'mock',enabled:automation?.sessionOptions?.()??{}}),refreshedAt:usRefreshedAt,error:usLive?.refreshError??null,errorSince:usLive?.refreshErrorSince??null})}:{}"),"the user's switches and the account's environment decide which sessions count");
  assert.ok(src.includes('...usFeedNow(),connectionId:kisGeneration'));assert.ok(src.includes('automation.acceptUSQuotes(value);usRefreshedAt=Date.now();'));
  const shellSrc=fs.readFileSync(path.join(__dirname,'../src/Shell.tsx'),'utf8');assert.ok(shellSrc.includes('{usLine(market)&&<p aria-label="U.S. feed">{usLine(market)}</p>}'));
  assert.ok(shellSrc.includes('{quote?.timestamp&&!market?.us?<small>'),'no time after a two-market label');
});
// The planner's ruling (2026-12-08): the U.S. part follows the sessions the app may trade under the user's switches.
// In a switched-on extended session it says "open" (which prices KIS's quote calls return there is not confirmed, so
// freshness is not judged); an extended session the app does not trade is closed; a refresh failing while every
// session the app trades is closed is no warning.
test('U.S. part: switched-on extended sessions read "open"; switched-off or mock ones "closed"; a failing refresh while closed is no warning',()=>{
  const live=(t,enabled,o={})=>both(t,{environment:'live',enabled,...o});
  const day=at('2026-12-08','12:00');// the KIS daytime session, 10:00 to 18:00 KST in winter
  const d=live(day,{usDaytime:true},{refreshAge:20*60000});assert.equal(d.label,'Korea live · U.S. open');assert.equal(d.tone,'success');
  assert.equal(d.line,'U.S.: KIS daytime session (the app may trade it), last refresh 11:40 KST.','old quotes are not called stale there');
  assert.equal(live(day,{}).label,'Korea live · U.S. closed','switched off: closed');assert.equal(both(day,{enabled:{usDaytime:true}}).label,'Korea live · U.S. closed','a mock account trades no extended session');
  assert.equal(live(at('2026-12-08','19:00'),{usPre:true}).label,'Korea closed · U.S. open','pre-market switched on');
  assert.equal(live(at('2026-12-09','08:30'),{usAfter:true}).label,'Korea closed · U.S. open','after-market switched on, before 09:00 KST');
  assert.equal(live(at('2026-12-09','09:10'),{usAfter:true}).label,'Korea live · U.S. closed',"KIS's after-market ends 09:00 KST in winter");
  const quiet=both(at('2026-12-08','12:00'),{error:'US_RATE_LIMITED',errorSince:at('2026-12-08','11:50')});
  assert.equal(quiet.label,'Korea live · U.S. closed');assert.equal(quiet.tone,'success','Korea live; the U.S. failure while closed does not warn');
  assert.equal(quiet.line,'U.S.: closed, the price refresh is failing (US_RATE_LIMITED) since 11:50 KST.');
  const bothClosed=both(at('2026-12-05','12:00'),{error:'US_RATE_LIMITED'});assert.equal(bothClosed.tone,'muted','Saturday: both closed, a failing refresh is no warning');
  const failingOpen=live(day,{usDaytime:true},{error:'US_RATE_LIMITED',errorSince:at('2026-12-08','11:50')});assert.equal(failingOpen.label,'Korea live · U.S. failed');assert.equal(failingOpen.tone,'warning');
});
test("the Home Markets caption says what the app trades by the switches; the daytime row carries KIS's routing line",()=>{
  const ms=(()=>{const ts=require('typescript');const src=fs.readFileSync(path.join(__dirname,'../src/MarketStatus.tsx'),'utf8');
    const js=ts.transpileModule(src,{compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX,target:ts.ScriptTarget.ES2022,esModuleInterop:true}}).outputText;
    const mod={exports:{}};new Function('require','module','exports',js)(n=>n==='react'?{useEffect(){},useState:v=>[v,()=>{}]}:require(n),mod,mod.exports);return mod.exports;})();
  const {marketStatus}=require('../electron/market-sessions.cjs');const st=(environment,enabled)=>({KR:marketStatus('KR',at('2026-12-08','12:00'),{environment,enabled}),US:marketStatus('US',at('2026-12-08','12:00'),{environment,enabled})});
  assert.equal(ms.tradesLine(st('mock',{usDaytime:true})),'the app trades regular sessions');
  assert.equal(ms.tradesLine(st('live',{})),'the app trades regular sessions');
  assert.equal(ms.tradesLine(st('live',{usDaytime:true,usPre:true})),'the app trades regular sessions and U.S. KIS daytime session, U.S. pre-market');
  assert.equal(ms.tradesLine(st('live',{krNxt:true})),'the app trades regular sessions and NXT pre-market, NXT after-market');
  const row=st('live',{}).US.sessions.find(x=>x.id==='us-daytime');assert.equal(row.note,'KIS routes daytime orders to Nasdaq’s overnight session or Blue Ocean.');
});
