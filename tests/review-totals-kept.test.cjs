// R1: a shortened review context keeps the whole-account totals of planGap, planByTime and portfolioExposure (they have
// no symbol, so the focus rows alone dropped them), and the cash share in performance says it is cash alone. Invented figures.
const test=require('node:test');const assert=require('node:assert/strict');
const rc=require('../electron/review-context.cjs');const {WHOLE_ACCOUNT_BASIS}=require('../electron/performance.cjs');
const planGap={planAsOf:'2026-01-02',basis:'Shares of the whole account.',planCashTargetPct:40,cashPct:50.5,
  markets:[{market:'KR',cashPct:50.5,investedPct:49.5,plannedInvestedPct:45},{market:'US',cashPct:20,investedPct:80,plannedInvestedPct:10}],
  targets:[{symbol:'000001',name:'A',role:'hold',targetPct:5,heldPct:5,gapPct:0},{symbol:'000002',name:'B',role:'hold',targetPct:3,heldPct:2,gapPct:1}],notInPlan:['000009']};
const planByTime={asOf:'2026-01-02T00:00:00.000Z',planFrom:'2026-01-01',basis:'Shares of the whole account.',
  holdings:[{symbol:'000001',atPurchase:{plannedDays:100,heldDays:2,daysLeft:98}},{symbol:'000002',atPurchase:{plannedDays:30,heldDays:1,daysLeft:29}}],
  groups:[{name:'Short',plannedPct:20,actualPct:18},{name:'Long',plannedPct:30,actualPct:25}],notInAGroup:{actualPct:1},plannedOver100:false,cash:{plannedPct:40,actualPct:50.5}};
const portfolioExposure={holdings:9,investedPct:49.5,cashPct:50.5,largest:{symbol:'000001',name:'A',weightPct:20},top3WeightPct:35,effectiveHoldings:6.2,
  sectors:Array.from({length:8},(_,i)=>({name:'S'+i,weightPct:8-i})),markets:[{market:'KR',weightPct:40},{market:'US',weightPct:9.5}],portfolioBeta:0.8,betaCoveragePct:90,
  movesTogether:Array.from({length:6},(_,i)=>({symbols:['00000'+i,'10000'+i],names:['x','y'],weightPct:10-i})),note:'A long note that is not kept.'};
const focus=new Set(['000001']);

test('a reference keeps the totals with the same values; targets and holdings stay focus rows as before',()=>{
  const g=rc.reference('planGap',planGap,focus);
  for(const k of ['planCashTargetPct','cashPct','markets','basis','notInPlan'])assert.deepEqual(g[k],planGap[k],k);
  assert.deepEqual(g.focusRows,{targets:[planGap.targets[0]]},'markets is kept whole, not also a focus row');
  const t=rc.reference('planByTime',planByTime,focus);
  for(const k of ['groups','notInAGroup','cash','plannedOver100','basis'])assert.deepEqual(t[k],planByTime[k],k);
  assert.deepEqual(t.focusRows,{holdings:[planByTime.holdings[0]]});assert.equal(t.asOf,planByTime.asOf);
  const e=rc.reference('portfolioExposure',portfolioExposure,new Set(['000002']));
  for(const k of ['investedPct','cashPct','largest','top3WeightPct','effectiveHoldings','markets','portfolioBeta','betaCoveragePct'])assert.deepEqual(e[k],portfolioExposure[k],k);
  assert.deepEqual(e.sectors,portfolioExposure.sectors.slice(0,6));assert.deepEqual(e.movesTogether,portfolioExposure.movesTogether.slice(0,4).map(({symbols,weightPct})=>({symbols,weightPct})));
  assert.equal(e.note,undefined);assert.equal(e.focusRows,undefined,'movesTogether is kept, not also a focus row');assert.equal(e.incomplete,true);
  // The last step (in brief) keeps the same totals.
  assert.deepEqual(rc.reference('planGap',planGap,focus,{short:true}).cashPct,50.5);assert.deepEqual(rc.reference('portfolioExposure',portfolioExposure,focus,{short:true}).markets,portfolioExposure.markets);
});

test('a missing total is left out, and an exposure with no holdings or none at all does not throw',()=>{
  const {notInPlan,...g}=planGap;assert.equal('notInPlan' in rc.reference('planGap',g,focus),false);
  const e=rc.reference('portfolioExposure',{holdings:0,note:'No holdings.'},focus);assert.equal(e.incomplete,true);assert.equal('sectors' in e,false);
  assert.doesNotThrow(()=>rc.shape({environment:'kis',portfolioExposure:null,planGap:null},{limit:100}));
});

const filler=n=>Array.from({length:n},(_,i)=>({symbol:'N'+i,title:'headline '.repeat(30),importance:'low'}));
test('over the target: the totals reach the request; under it: the context is sent as it was',()=>{
  const ctx={environment:'kis',planGap,planByTime,portfolioExposure,news:filler(200),topStories:filler(100)};
  const s=rc.shape(ctx,{limit:2000});assert.equal(s.fits,false,"still over after every step, as in the reviews seen");
  for(const k of ['planGap','planByTime','portfolioExposure'])assert.equal(s.context[k].incomplete,true,k+' shortened');
  assert.equal(s.context.planGap.cashPct,50.5);assert.deepEqual(s.context.planByTime.cash,planByTime.cash);assert.equal(s.context.portfolioExposure.cashPct,50.5);
  const small={environment:'kis',planGap,planByTime,portfolioExposure},u=rc.shape(small,{limit:70000});
  assert.deepEqual(u.steps,[]);assert.equal(JSON.stringify(u.context),JSON.stringify(small),'byte for byte');
});

test('the whole-account basis says the cash share is cash alone',()=>{
  assert.match(WHOLE_ACCOUNT_BASIS,/cashSharePct is cash alone: a fund held to park cash is a holding and is not in it/);
});

test('movesTogether: the first 4 groups and a later one about a focus symbol, which was a focus row before',()=>{
  // Groups ranked 1-6 by weight; the focus symbol is in the 6th.
  const e=rc.reference('portfolioExposure',portfolioExposure,new Set(['100005']));
  assert.deepEqual(e.movesTogether.map(g=>g.symbols[1]),['100000','100001','100002','100003','100005']);
  assert.deepEqual(e.movesTogether.at(-1),{symbols:['000005','100005'],weightPct:5});
  assert.equal(rc.reference('portfolioExposure',portfolioExposure,new Set(['999999'])).movesTogether.length,4,'no focus group: the first 4');
});
