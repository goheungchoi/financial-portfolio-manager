// R2: a day stored with an open U.S. funding route is an estimate only while a group open on it is still open in the
// recorder (performance.fundingRoutes, funding-transfers.cjs routes); an unmatched group keeps its days marked with its own
// reason, from its report to its end, with or without a stored count; no recorder or an unreadable one keeps the stored
// mark. Invented figures.
const test=require('node:test');const assert=require('node:assert/strict');const {DatabaseSync}=require('node:sqlite');
const {PerformanceHistory,wholeAccountPerformance,returnReliability}=require('../electron/performance.cjs');const {FundingTransfers}=require('../electron/funding-transfers.cjs');
const at=d=>Date.parse(d+'T06:00:00Z'),DAYS=['2026-03-02','2026-03-03','2026-03-04','2026-03-05','2026-03-06'];
// Day 1 plain; days 2-5 stored with an open route (the most open routes seen that day).
function world(routes,{open=[0,1,1,2,1]}={}){const db=new DatabaseSync(':memory:'),perf=new PerformanceHistory(db);
  DAYS.forEach((day,i)=>{const kr=1e7+i*1000,us=1000+i;db.prepare('INSERT INTO nav_history VALUES(?,?,?)').run('a',day,JSON.stringify({day,at:at(day),fx:1300,
    KRW:{equity:kr,cash:kr,open:kr,high:kr,low:kr,positions:[]},USD:{equity:us,cash:us,open:us,high:us,low:us,positions:[]},equityKRW:kr+us*1300,equityKRWHigh:kr+us*1300,equityKRWLow:kr+us*1300,...(open[i]?{fundingRoute:{open:open[i]}}:{})}));});
  if(routes!==undefined)perf.fundingRoutes=typeof routes==='function'?routes:()=>routes;return perf;}
const marked=(perf,kind='USD')=>perf.series('a',kind).filter(p=>p.settlement?.includes('pending')).map(p=>p.day.slice(5));
const unknown=(perf,kind='USD')=>perf.series('a',kind).filter(p=>p.settlement?.includes('routeUnknown')).map(p=>p.day.slice(5));
const none={open:[],unmatched:[]};

test('open now: the days it covers stay marked; settled: no day is marked and the returns are reliable',()=>{
  assert.deepEqual(marked(world(undefined)),['03-03','03-04','03-05','03-06'],'no recorder: the stored mark, as before');
  assert.deepEqual(marked(world({...none,open:[{key:'g',reportedAt:at('2026-03-03')-3600e3}]})),['03-03','03-04','03-05','03-06']);
  for(const kind of ['USD','KRW'])assert.deepEqual(marked(world(none),kind),[],kind);
  const s=world(none).summary('a','USD',null);assert.equal(s.analytics.All.settlementAffected,undefined);assert.ok(s.periods.every(p=>!p.settlementAffected));
  assert.deepEqual(returnReliability({settlement:s.analytics.All.settlementAffected??null}),{reliable:true});
});

test('two buys, one still open: only the days at or after its report',()=>{
  const p=world({...none,open:[{key:'late',reportedAt:at('2026-03-05')}]});
  assert.deepEqual(marked(p),['03-05','03-06'],'the earlier buy settled; the open one was reported at the 03-05 reading');
  assert.equal(p.series('a','USD').find(d=>d.day==='2026-03-04').fundingRouteOpen,undefined);
});

test('unmatched: every day from its report to its end is marked with its own reason, not "until it settles"',()=>{
  const p=world({...none,unmatched:[{key:'u',reportedAt:at('2026-03-03')-60000,endedAt:at('2026-03-05')}]});
  assert.deepEqual(marked(p),[]);assert.deepEqual(unknown(p),['03-03','03-04','03-05'],'from its report to the day it ended');
  const a=p.summary('a','USD',null).analytics.All.settlementAffected;assert.equal(a.routeUnknown,3);assert.equal(a.pending,0);
  const r=returnReliability({settlement:a});assert.equal(r.reliable,false);assert.match(r.reasons.join(' '),/3 days have a U.S. buy whose payment KIS never fully showed: those returns stay estimates/);
  assert.doesNotMatch(r.reasons.join(' '),/until it settles/);
  // Without a stored count (an all-won group, or the end day, where the value moves with no flow): still marked.
  const plain=world({...none,unmatched:[{key:'u',reportedAt:at('2026-03-03')-60000,endedAt:at('2026-03-05')}]},{open:[0,0,0,0,0]});
  assert.deepEqual(unknown(plain),['03-03','03-04','03-05']);assert.deepEqual(marked(plain),[]);
  const end=world({...none,unmatched:[{key:'u',reportedAt:at('2026-03-03')-60000,endedAt:at('2026-03-06')}]},{open:[0,1,1,0,0]});
  assert.deepEqual(unknown(end),['03-03','03-04','03-05','03-06'],'the end day too, with no count stored');
  assert.deepEqual(unknown(world({...none,unmatched:[{key:'u',reportedAt:at('2026-03-02')-60000,endedAt:at('2026-03-03')}]})),['03-03'],'the first day has no previous day, so no return to mark');
});

test('the recorder throws or returns nothing usable: the stored mark',()=>{
  assert.deepEqual(marked(world(()=>{throw new Error('locked');})),['03-03','03-04','03-05','03-06']);
  assert.deepEqual(marked(world(null)),['03-03','03-04','03-05','03-06']);assert.deepEqual(marked(world({open:'x'})),['03-03','03-04','03-05','03-06']);
});

test('the whole-account series is the same, every field, with and without the recorder',()=>{
  assert.deepEqual(world(none).series('a','COMBINED'),world(undefined).series('a','COMBINED'));
  assert.deepEqual(world(none).summary('a','COMBINED',null),world(undefined).summary('a','COMBINED',null));
});

test('routes(): open groups as current() counts them for the split, plus those settled before their payment was seen; unmatched with their end',()=>{
  const db=new DatabaseSync(':memory:'),f=new FundingTransfers(db);const put=(k,v)=>f.put('a',k,v);
  put('#meta',{provisionalKRW:0});put('us1',{state:'us',orders:['1'],reportedAt:10});put('sp',{state:'krw',usShare:0.5,orders:['2'],reportedAt:20});put('kr',{state:'krw',orders:['3'],reportedAt:30});
  put('fill',{state:'filled',orders:['4']});put('ak',{state:'awaiting-krw',orders:['7'],reportedAt:40});put('ar',{state:'awaiting-reversal',orders:['8'],reportedAt:50});put('akr',{state:'awaiting-kr',orders:['9'],reportedAt:60});put('bk',{state:'booked',via:'usd',orders:['5'],reportedAt:5});put('um',{state:'unmatched',orders:['6'],reportedAt:7,expiredAt:99});
  const r=f.routes('a');assert.deepEqual(r.open.map(g=>g.key).sort(),['ak','ar','sp','us1'],'not awaiting-kr: its route is known');assert.equal(r.open.length,f.current('a').usOrders+2,'the valuation\'s groups plus the two awaiting their payment');
  assert.deepEqual(r.unmatched,[{key:'um',reportedAt:7,endedAt:99}]);assert.equal('provisional' in r,false);
});
