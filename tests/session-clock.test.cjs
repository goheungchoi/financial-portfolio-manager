// session-clock.cjs (review interval Part B, review 1): the same answers as automation.marketHours and sessionKey, at random
// moments of 2026-2027 and just before, at and after session boundaries, for every scope, session option set and environment.
const test=require('node:test');const assert=require('node:assert/strict');const {DatabaseSync}=require('node:sqlite');
const {Automation}=require('../electron/automation.cjs');const {PaperEngine}=require('../electron/paper-engine.cjs');const {sessionClock}=require('../electron/session-clock.cjs');
test('the session clock answers as marketHours, sessionKey and currentSession do',()=>{
  const db=new DatabaseSync(':memory:');const a=new Automation(db,new PaperEngine(db,[],()=>[]),{request:async()=>({})},()=>{});
  let seed=11;const rnd=()=>(seed=(seed*1103515245+12345)%2147483648)/2147483648;
  const OPTS=[{},{krNxt:true},{usPre:true,usAfter:true},{krNxt:true,usPre:true,usAfter:true,usDaytime:true},{usDaytime:true}];
  const lo=Date.parse('2026-01-01T00:00:00Z'),hi=Date.parse('2027-12-31T00:00:00Z');let n=0;
  for(let k=0;k<6;k++){const scope=['kis','us','both'][k%3],o=OPTS[Math.floor(rnd()*OPTS.length)],env=rnd()<0.5?'mock':'live',closed=new Set(rnd()<0.3?['2026-12-31','2027-01-01','2026-09-24']:[]);
    a.config={...a.config,scope,sessionKrNxt:!!o.krNxt,sessionUsPre:!!o.usPre,sessionUsAfter:!!o.usAfter,sessionUsDaytime:!!o.usDaytime};a.closedDays=closed;a.live={getConnection:()=>({snapshot:{environment:env}})};
    const c=sessionClock({scope,closedDays:closed,enabled:a.sessionOptions(),environment:env});const t0=lo+Math.floor(rnd()*(hi-lo)/60000)*60000+(rnd()<0.3?Math.floor(rnd()*60000):0);
    const ts=[t0];let i=0;for(const b of c.boundaries(t0,t0+2*86400000)){if(i++>3)break;ts.push(b-1,b,b+1,b+59999);}
    for(const t of ts){n++;assert.equal(JSON.stringify([c.hours(t),c.sessionKey(t),c.session('KR',t),c.session('US',t)]),JSON.stringify([a.marketHours(t),a.sessionKey(t),a.currentSession('KR',t),a.currentSession('US',t)]),`${scope} ${JSON.stringify(o)} ${env} ${new Date(t).toISOString()}`);}}
  assert.ok(n>60);
});
