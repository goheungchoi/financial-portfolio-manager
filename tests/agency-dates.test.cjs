// The agencies' own 2027 release dates, used per release only while FRED lists no date ahead for it (macro.cjs AGENCY).
const test=require('node:test');const assert=require('node:assert/strict');const {DatabaseSync}=require('node:sqlite');
const {fetchMacro,MacroStore,AGENCY,AGENCY_END,RELEASES}=require('../electron/macro.cjs');const {SourceHealth}=require('../electron/source-health.cjs');
const at=day=>Date.parse(day+'T03:00:00Z'),KEY='a'.repeat(32);
function setup(day){const state={now:at(day),rows:[],status:200};const store=new MacroStore(new DatabaseSync(':memory:'),()=>state.now);
  const fetch=async url=>new URL(url).pathname==='/fred/releases/dates'?{ok:state.status===200,status:state.status,json:async()=>({release_dates:state.rows})}:{ok:false,status:500};
  return {state,store,read:async(fredKey=KEY)=>store.save(await fetchMacro(fetch,{now:state.now,fredKey}))};}
const rows=s=>s.calendar.map(e=>[e.date,e.event,e.source].join('|')),failed=s=>s.errors.find(e=>e.id==='CALENDAR')?.code??null;
test('the table holds the tracked releases, in order, on working days of 2027',()=>{
  assert.deepEqual(Object.keys(AGENCY).sort(),RELEASES.map(r=>r[1]).sort());assert.equal(AGENCY_END,'2027-12-22');
  for(const [event,[source,days]] of Object.entries(AGENCY)){assert.match(source,/^(BLS|BEA|Census Bureau) schedule$/);assert.equal(days.length,12,event);
    assert.ok(days.every((d,i)=>/^2027-/.test(d)&&new Date(d+'T00:00:00Z').toISOString().startsWith(d)&&(!i||d>days[i-1])&&![0,6].includes(new Date(d+'T00:00:00Z').getUTCDay())),event);}
});
test('FRED lists none: every date of the next 45 days comes from the agencies, named as such, and it is no error',async()=>{
  const x=setup('2026-12-30');x.state.rows=[{release_name:'Some Regional Survey',date:'2026-12-31'}];const s=await x.read();
  assert.deepEqual(rows(s),['2027-01-05|U.S. job openings (JOLTS)|BLS schedule','2027-01-08|U.S. jobs report|BLS schedule','2027-01-13|U.S. CPI|BLS schedule','2027-01-14|U.S. PPI|BLS schedule','2027-01-15|U.S. retail sales|Census Bureau schedule','2027-01-27|FOMC decision|Federal Reserve schedule','2027-01-28|U.S. GDP|BEA schedule','2027-01-28|U.S. PCE inflation|BEA schedule','2027-02-02|U.S. job openings (JOLTS)|BLS schedule','2027-02-05|U.S. jobs report|BLS schedule','2027-02-11|U.S. CPI|BLS schedule','2027-02-12|U.S. PPI|BLS schedule']);
  assert.ok(s.calendar.every(e=>Object.keys(e).sort().join()==='date,event,market,source'),'the same row, with no time');
  assert.deepEqual([failed(s),s.agencyDates,s.calendarReadAt],[null,'all',x.state.now]);
  assert.equal(x.store.context().note,"Change is versus the previous observation. FRED does not list these dates yet; shown from the agencies' published schedules.");
  assert.deepEqual(x.store.context().upcoming.map(e=>e.date),['2027-01-05','2027-01-08','2027-01-13']);
});
test('a release FRED has a date for shows only FRED dates; the others keep the agencies until FRED lists them',async()=>{
  const x=setup('2026-12-30');await x.read();x.state.rows=[{release_name:'Consumer Price Index',date:'2027-01-20'}];let s=await x.read();
  assert.deepEqual(rows(s).filter(r=>r.includes('CPI')),['2027-01-20|U.S. CPI|FRED release calendar']);assert.equal(s.agencyDates,'some');assert.ok(rows(s).some(r=>r==='2027-01-08|U.S. jobs report|BLS schedule'));
  x.state.rows=RELEASES.map(([release_name])=>({release_name,date:'2027-01-20'}));s=await x.read();
  assert.ok(!rows(s).some(r=>/(BLS|BEA|Bureau) schedule/.test(r)));assert.equal(s.agencyDates,null);assert.match(x.store.context().note,/Release dates come from the FRED calendar\.$/);
});
test('a failed read stays a failure: the saved FRED dates win, the agencies fill in the rest',async()=>{
  const x=setup('2026-12-30');x.state.rows=[{release_name:'Consumer Price Index',date:'2027-01-20'}];await x.read();const read=x.state.now;
  x.state.now+=86400000;x.state.status=500;const s=await x.read();assert.deepEqual([failed(s),s.calendarReadAt,s.agencyDates],['REQUEST_FAILED',read,'some']);
  assert.deepEqual(rows(s).filter(r=>r.includes('CPI')),['2027-01-20|U.S. CPI|FRED release calendar']);assert.match(x.store.context().note,/could not be read \(last read 2026-12-30\), so U\.S\. release dates it did not give come from the agencies' published schedules\.$/);
  const y=setup('2026-12-30');y.state.status=500;const f=await y.read();assert.deepEqual([failed(f),f.calendarReadAt,f.agencyDates],['REQUEST_FAILED',null,'all']);
});
test('neither FRED nor the table has a date: a failure, said as it is; without a FRED key nothing is added',async()=>{
  const x=setup('2027-12-23');const s=await x.read();assert.deepEqual([failed(s),s.agencyDates],['NO_TRACKED_RELEASES',null]);assert.match(x.store.context().note,/FRED does not list the dates of the tracked U\.S\. releases yet, so they may be missing from upcoming\.$/);
  const y=setup('2026-12-30');const k=await y.read(null);assert.deepEqual(rows(k),['2027-01-27|FOMC decision|Federal Reserve schedule']);assert.equal(k.agencyDates,null);
});
test('the card says when the table ends within 45 days, only with a FRED key; reviews and alerts do not',()=>{
  const make=(day,ready=()=>true)=>new SourceHealth(new DatabaseSync(':memory:'),{clock:()=>at(day),ready});
  assert.equal(make('2027-11-07').view().agencyEnd,null);const h=make('2027-11-08');assert.equal(h.view().agencyEnd,'2027-12-22');assert.equal(h.view().fomcEnd,null);assert.equal(h.context(),null);
  const told=[];h.check((...a)=>told.push(a));assert.deepEqual(told,[]);assert.equal(make('2027-11-08',()=>false).view().agencyEnd,null);
});
test('the dates change neither the review gate state nor the token saver fingerprint',()=>{
  const macro=(agency)=>({asOf:'2026-12-30',indicators:[],upcoming:agency?[{date:'2027-01-05',event:'U.S. job openings (JOLTS)'}]:[],note:agency?'a':'b'});
  const ctx=agency=>({quotes:[{symbol:'990001',price:1000}],positions:{},cash:{KRW:1},macro:macro(agency),eventCalendar:agency?[{date:'2027-01-05',kind:'macro',market:'US',title:'U.S. job openings (JOLTS)'}]:[]});
  const G=require('../electron/review-gate.cjs'),T=require('../electron/token-saver.cjs');assert.deepEqual(G.decisionState(ctx(true)),G.decisionState(ctx(false)));assert.deepEqual(T.fingerprint(ctx(true)),T.fingerprint(ctx(false)));
});
