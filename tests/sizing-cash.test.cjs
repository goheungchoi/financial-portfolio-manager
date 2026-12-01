// Item A3 (the planner's ruling, 2026-12-01): the Korean cash a trading review sizes buys from is the figure the cash check
// applies, when that figure is missing or lower than the engine's cash; otherwise the context is left byte for byte as it
// was. Wealth and risk figures stay as they are, and the engine's own context (armed orders, the scout) is never touched.
// Made-up figures and 99xxxx codes only.
const test=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs');const path=require('node:path');
const RC=require('../electron/review-context.cjs');const {combinedContext}=require('../electron/combined-context.cjs');
const {planGap,addMinimumPositions}=require('../electron/plan-gap.cjs');const PBT=require('../electron/plan-by-time.cjs');const RG=require('../electron/review-gate.cjs');
const SC=require('../electron/settlement-check.cjs');
const clone=v=>JSON.parse(JSON.stringify(v));
const plan={asOf:'2099-01-01T00:00:00Z',cashTargetPct:30,targets:[{symbol:'990001',name:'Fixture A',role:'candidate',targetWeightPct:20},{symbol:'990002',name:'Fixture B',role:'add',targetWeightPct:20},{symbol:'NASD:FXTR',name:'Fixture US',role:'candidate',targetWeightPct:10}]};
// A Korean engine context as live-engine.context() gives it (the fields every consumer reads), with or without the pair.
const kr=(bp)=>({...(bp?{buyingPower:bp}:{}),environment:'kis',executionEnabled:true,automaticExecutionEnabled:true,market:'KR',currency:'KRW',marketSession:{open:true,status:'open'},
  equity:10000000,cash:4000000,depositCash:4100000,positions:{'990002':{quantity:100,costTotal:5000000}},
  universe:[{symbol:'990002',name:'Fixture B',price:60000},{symbol:'990001',name:'Fixture A',price:50000}],
  quotes:[{symbol:'990002',price:60000,timestamp:1,stale:false},{symbol:'990001',price:50000,timestamp:1,stale:false}],orders:[],
  risk:{symbols:[],anyStock:true,maxOrderKRW:3000000,maxDailyTurnoverKRW:null,maxCompanyPct:40,baseline:10000000,dayPeakEquity:10200000,lossLimit:{mode:'amount',value:500000}}});
const us=()=>({buyingPower:{usd:1000,wonRule:{rule:'fixture',roomUSD:900}},unsettledKRW:300000,environment:'kis',executionEnabled:true,automaticExecutionEnabled:true,market:'US',currency:'USD',
  marketSession:{open:false,status:'closed'},equity:5000,cash:1000,depositCash:1000,positions:{},universe:[{symbol:'NASD:FXTR',name:'Fixture US',price:100}],
  quotes:[{symbol:'NASD:FXTR',price:100,timestamp:1,stale:true}],orders:[],risk:{symbols:[],anyStock:true,maxOrderKRW:null,lossLimit:{mode:'off',value:0}}});
const both=(bp)=>combinedContext(kr(bp),us(),{usdKRW:1400},{});
const lowered={fundingCashKRW:2500000,cashBasis:SC.LOWER_BASIS},missing={fundingCashKRW:null,cashBasis:SC.MISSING_BASIS};
const downstream=c=>{const x=clone(c);x.scoutPlan=plan;const gap=planGap(x);if(gap)x.planGap=gap;addMinimumPositions(x);
  return {gap:x.planGap,byTime:PBT.fromReviewContext(x,{record:{timestamp:Date.parse(plan.asOf),plan},fills:[],now:Date.parse('2099-01-02T00:00:00Z')}),cashOf:RC.cashOf(x),gate:RG.decisionState(x)};};

test('no basis: the assembled context is byte-identical with and without the step, single and combined',()=>{
  for(const make of [()=>kr(),()=>both()]){const a=make(),b=RC.sizingCash(make());assert.equal(JSON.stringify(b),JSON.stringify(a));assert.deepEqual(downstream(b),downstream(a));}
});
test('a basis with the same figure (a mock reading without the parts) or a higher one: left exactly as today',()=>{
  const mock={fundingCashKRW:4000000,cashBasis:SC.MOCK_BASIS},higher={fundingCashKRW:4800000,cashBasis:SC.LOWER_BASIS},withinWon={fundingCashKRW:3999999,cashBasis:SC.LOWER_BASIS};
  for(const bp of [mock,higher,withinWon]){assert.equal(JSON.stringify(RC.sizingCash(kr(bp))),JSON.stringify(kr(bp)));
    // Combined: 4,000,000 − 300,000 committed is the context's cash; the pair gives the same figure before that deduction.
    assert.equal(JSON.stringify(RC.sizingCash(both(bp))),JSON.stringify(both(bp)));}
  assert.equal(JSON.stringify(RC.sizingCash({environment:'local-paper',market:'KR',currency:'KRW',cash:5})),JSON.stringify({environment:'local-paper',market:'KR',currency:'KRW',cash:5}));
});
test('lowered, single market: cash is the check\'s figure, reportedCash and cashBasis beside it, the pair dropped, nothing else changed',()=>{
  const before=kr(lowered),c=RC.sizingCash(kr(lowered));
  assert.equal(c.cash,2500000);assert.equal(c.reportedCash,4000000);assert.equal(c.cashBasis,SC.LOWER_BASIS);assert.equal('buyingPower' in c,false);
  const keys=Object.keys(c);assert.deepEqual(keys.slice(keys.indexOf('cash'),keys.indexOf('cash')+3),['cash','reportedCash','cashBasis']);
  for(const k of Object.keys(before))if(!['cash','buyingPower'].includes(k))assert.deepEqual(c[k],before[k],k);
  assert.equal(RC.classOf('reportedCash'),'mandatory');assert.equal(RC.classOf('cashBasis'),'mandatory');
});
test('lowered, combined: the U.S. commitment deducted once, cash.KRW follows, the U.S. row untouched',()=>{
  const before=both(lowered),c=RC.sizingCash(both(lowered));const k=c.markets.find(m=>m.market==='KR'),u=c.markets.find(m=>m.market==='US');
  assert.equal(k.cash,2200000);assert.equal(c.cash.KRW,2200000);assert.equal(k.reportedCash,3700000);assert.equal(k.cashBasis,SC.LOWER_BASIS);assert.equal('buyingPower' in k,false);
  assert.deepEqual(u,before.markets.find(m=>m.market==='US'));assert.equal(c.cash.USD,before.cash.USD);
});
test('missing: cash null with the reason; sizing cannot propose a buy, the plan\'s cash share is null, the minimum position infeasible',()=>{
  const c=RC.sizingCash(kr(missing));assert.equal(c.cash,null);assert.equal(c.reportedCash,4000000);assert.match(c.cashBasis,/buys wait for a complete reading/);
  const d=downstream(c);const row=d.gap.markets.find(m=>m.market==='KR');assert.equal(row.cashPct,null);assert.equal(row.investedPct,60);assert.equal(row.cashBasis,SC.MISSING_BASIS);
  const t=d.gap.targets.find(x=>x.symbol==='990001');assert.equal(t.minimumPosition.checks.cash,null);assert.equal(t.minimumPosition.feasible,false);
  const m=RC.sizingCash(both(missing));assert.equal(m.cash.KRW,null);assert.equal(m.markets.find(x=>x.market==='KR').cash,null);
});
test('planGap: the cash share from the check\'s figure, the invested share from the cash KIS reports',()=>{
  const row=downstream(RC.sizingCash(kr(lowered))).gap.markets.find(m=>m.market==='KR');assert.equal(row.cashPct,25);assert.equal(row.investedPct,60);assert.equal(row.cashBasis,SC.LOWER_BASIS);
  const plain=downstream(kr()).gap.markets.find(m=>m.market==='KR');assert.equal(plain.cashPct,40);assert.equal(plain.investedPct,60);assert.equal('cashBasis' in plain,false);
});
test('positionSizing: a lowered cash caps the shares; an unknown cash gives 0 with "cash unknown"',()=>{
  const pr=require('../electron/portfolio-risk.cjs');const base={symbol:'990001',price:50000,atr:500,fx:1};
  const s=pr.sizing({equityKRW:10000000,riskPct:5,atrMultiple:2,rows:[{...base,cashKRW:2500000},{...base,symbol:'990003',cashUnknown:true},{...base,symbol:'990004'}]});
  assert.equal(s.rows[0].maxShares,50);assert.equal(s.rows[0].limitedBy,'cash');assert.equal(s.rows[1].maxShares,0);assert.equal(s.rows[1].limitedBy,'cash unknown');assert.equal(s.rows[2].maxShares,500);
});
// The review's riskContext on a stubbed engine: the sizing rows read the review's cash; the exposure (wealth) does not.
const riskOf=c=>{const {Automation}=require('../electron/automation.cjs');const closes=Array.from({length:40},(_,i)=>({close:50000+(i%3)*400,high:50300+(i%3)*400,low:49700+(i%3)*400}));
  const self={indexCloses:()=>({}),series:{closes:()=>closes},portfolioHoldings:()=>({equityKRW:10000000,cashKRW:4000000,holdings:[{symbol:'990002',name:'Fixture B',valueKRW:6000000}]}),fx:()=>({usdKRW:1400}),
    config:{sizingRiskPct:5,sizingAtrMultiple:2},sectorOf:()=>null,regimeState:()=>null};return Automation.prototype.riskContext.call(self,c);};
test('lowered and missing: every wealth and risk figure is the same with and without the step',()=>{
  for(const bp of [lowered,missing])for(const make of [()=>kr(bp),()=>both(bp)]){const a=make(),b=RC.sizingCash(make());
    for(const k of ['equity','equityUncertainty','risk','positions','quotes','universe','orders','marketSession','fx','depositCash','unsettledUSBuysKRW'])assert.deepEqual(b[k],a[k],k);
    if(a.markets)for(const m of a.markets){const n=b.markets.find(x=>x.market===m.market);for(const k of ['equity','marketSession','risk','unsettledUSBuysKRW','tradingCosts'])assert.deepEqual(n[k],m[k],m.market+' '+k);}
    // planByTime (wealth: the cash KIS reports) and the exposure (from the holdings, not the context) are identical.
    assert.deepEqual(downstream(b).byTime,downstream(a).byTime);assert.deepEqual(riskOf(b).portfolioExposure,riskOf(a).portfolioExposure);
    // Sizing differs only by the cash cap: the KR rows' risk figures are the same.
    const ra=riskOf(a).positionSizing,rb=riskOf(b).positionSizing;assert.equal(rb.riskBudgetKRW,ra.riskBudgetKRW);
    for(const r of rb.rows){const o=ra.rows.find(x=>x.symbol===r.symbol);assert.equal(r.stopDistance,o.stopDistance);assert.ok(r.maxShares<=o.maxShares,JSON.stringify([r,o]));}}
  const rm=riskOf(RC.sizingCash(kr(missing))).positionSizing.rows;assert.ok(rm.length>0);for(const r of rm){assert.equal(r.maxShares,0);assert.equal(r.limitedBy,'cash unknown');}
});
test('the step runs once, at the review\'s assembly point only: the engine\'s own context and the armed-order check read the engine\'s figure',()=>{
  const src=fs.readFileSync(path.join(__dirname,'../electron/automation.cjs'),'utf8');const calls=src.split('sizingCash(').length-1;assert.equal(calls,1);
  const at=src.indexOf('sizingCash(context)');assert.ok(at>src.indexOf("context=require('./combined-context.cjs').combinedContext(kr,us"));
  for(const later of ['this.coverStopFacts(context,watchScope)','RG.decisionState(context)','this.riskContext(context)',"require('./plan-gap.cjs').planGap(context)"])assert.ok(src.indexOf(later)>at,later);
  // The armed-order path takes a fresh engine context and checks its cash (no step); live-engine never calls it.
  assert.match(src,/let ctx=await engine\.context\(/);assert.match(src,/if\(!\(ctx\.cash>=notional\*1\.005\)\)/);
  for(const f of ['live-engine.cjs','main.cjs','funding-ledger.cjs','combined-context.cjs'])assert.equal(fs.readFileSync(path.join(__dirname,'../electron',f),'utf8').includes('sizingCash'),false,f);
  // The engine's context object handed to the step is the review's own: a later engine context is built afresh.
  const engineCtx=kr(lowered);const review=RC.sizingCash(clone(engineCtx));assert.equal(engineCtx.cash,4000000);assert.equal(review.cash,2500000);
});
test('context only: the review instruction fingerprints are unchanged',()=>{
  const RI=require('../electron/review-instructions.cjs');assert.equal(RI.fingerprint(),'1004c642ceabd60d');assert.equal(RI.fingerprint('proposed'),'4125be8df9bf2e10');
});
