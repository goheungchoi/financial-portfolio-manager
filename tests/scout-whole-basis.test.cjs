// Item F (scout 2026-12-03): the scout's target weights and cash target are shares of the whole account (every market in
// the plan, in won at the context's rate). Each target the scout writes from this version on is marked weightBasis
// 'whole'; a stored older plan's weights stay of their own market and are marked so wherever they are compared; a target
// carried from an older plan loses its weight, so one plan never mixes the two bases. Made-up figures and stocks.
const test=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs');const path=require('node:path');
const S=require('../electron/scout.cjs');const {planGap}=require('../electron/plan-gap.cjs');const RI=require('../electron/review-instructions.cjs');
const F=require('./fixtures/scout-item-f.cjs');

test('the sentence: both scout cores say whole account, word for word; only the scout\'s version moves; the review\'s versions stay',()=>{
  assert.equal(RI.SCOUT_INSTRUCTIONS_VERSION,'scout 2026-12-03');
  assert.equal(RI.SCOUT_CORE.split(F.NEW).length,2,'the current core');assert.doesNotMatch(RI.SCOUT_CORE,/native market/);
  const proposed=fs.readFileSync(path.join(__dirname,'../electron/review-instructions.cjs'),'utf8');assert.ok(proposed.includes('- '+F.NEW),'the proposed scout text');
  assert.equal(RI.INSTRUCTIONS_VERSION,'review 2026-11-25.5');
});

test('wholeBasis: the run\'s own targets are whole; a carried whole target keeps its weight; a carried older weight is dropped',()=>{
  const plan={targets:[{symbol:'990001',role:'add',targetWeightPct:10},{symbol:'990002',role:'hold',targetWeightPct:8,carriedFrom:'2099-01-01T00:00:00.000Z',weightBasis:'whole'},
    {symbol:'NASD:ZZZA',role:'hold',targetWeightPct:40,carriedFrom:'2099-01-01T00:00:00.000Z'},{symbol:'NASD:ZZZB',role:'candidate',targetWeightPct:null,carriedFrom:'2099-01-01T00:00:00.000Z'}]};
  const out=S.wholeBasis(plan).targets;
  assert.deepEqual(out.map(t=>[t.symbol,t.targetWeightPct,t.weightBasis??null,t.weightDropped??false]),[['990001',10,'whole',false],['990002',8,'whole',false],['NASD:ZZZA',null,null,true],['NASD:ZZZB',null,null,false]]);
  assert.equal(plan.targets[0].weightBasis,undefined,'the input is not changed');assert.equal(S.wholeBasis(plan).weightBasis,'whole','the plan itself is marked');
});

test('targets and cash over 100 of the whole are marked after the carry (carried whole weights count), never refused; the review sees the mark',()=>{
  const base={summary:'s',cashTargetPct:30,focus:'f',briefAnswers:[],retrospective:'',substitutions:[]};
  const t=(symbol,w)=>({symbol,name:symbol,role:'add',targetWeightPct:w,thesis:'t',risks:'',horizonDays:null,horizonGroup:null});
  const over=S.wholeBasis(S.validatePlan({...base,targets:[t('990001',40),t('NASD:ZZZA',35)]}));assert.equal(over.targetsOver100,true);assert.equal(over.targets.length,2);
  assert.equal(S.wholeBasis(S.validatePlan({...base,targets:[t('990001',40),t('NASD:ZZZA',30)]})).targetsOver100,undefined,'100 exactly: not marked');
  const carried=S.wholeBasis({...S.validatePlan({...base,targets:[t('990001',40)]}),targets:[t('990001',40),{...t('NASD:ZZZA',35),carriedFrom:'2099-01-01T00:00:00.000Z',weightBasis:'whole'}]});assert.equal(carried.targetsOver100,true,'a carried whole weight counts');
  const now=Date.parse('2099-01-02T00:00:00Z');assert.equal(S.reviewContext({timestamp:now-1000,plan:over},now).targetsOver100,true);
});

test('reviewContext: the basis travels with each target',()=>{
  const now=Date.parse('2099-01-02T00:00:00Z');const rec={timestamp:now-3600000,plan:{summary:'s',cashTargetPct:20,focus:'f',targets:[{symbol:'990001',name:'A',role:'add',targetWeightPct:10,weightBasis:'whole',thesis:'t'},{symbol:'990002',name:'B',role:'hold',targetWeightPct:5,thesis:'t'}]}};
  const v=S.reviewContext(rec,now);assert.equal(v.targets[0].weightBasis,'whole');assert.equal('weightBasis' in v.targets[1],false);
});

// Two markets: Korea 9,000,000 won equity, the U.S. $1,000 at 1,000 won a dollar, so the whole is 10,000,000 won.
const two=targets=>({markets:[{market:'KR',equity:9000000,cash:4000000},{market:'US',currency:'USD',equity:1000,cash:200}],equity:10000000,currency:'MULTI',fx:{usdKRW:1000},
  positions:{'990001':{quantity:10},'NASD:ZZZA':{quantity:4}},quotes:[{symbol:'990001',price:200000},{symbol:'NASD:ZZZA',price:200}],scoutPlan:{asOf:'2099-01-01T00:00:00Z',cashTargetPct:40,targets}});
test('planGap, two markets, a new plan: target, held and gap of the whole account in won; the combined cash beside the target; the basis said',()=>{
  const g=planGap(two([{symbol:'990001',role:'hold',targetWeightPct:25,weightBasis:'whole'},{symbol:'NASD:ZZZA',role:'hold',targetWeightPct:10,weightBasis:'whole'}]));
  // 990001: 2,000,000 won of 10,000,000 = 20%; ZZZA: $800 = 800,000 won = 8%.
  assert.deepEqual(g.targets.map(t=>[t.symbol,t.targetPct,t.heldPct,t.gapPct,t.basis??null]),[['990001',25,20,5,null],['NASD:ZZZA',10,8,2,null]]);
  assert.equal(g.cashPct,72,'equity less holdings: 10,000,000 less 2,000,000 and 800,000 won, as planByTime counts it');assert.equal(g.planCashTargetPct,40);assert.match(g.basis,/^Target, held and planned invested shares are of the whole account/);
  assert.deepEqual(g.markets.map(m=>[m.market,m.cashPct,m.plannedInvestedPct]),[['KR',44.4,25],['US',20,10]],'each market\'s cash stays of that market');
});
test('planGap, two markets, an older plan: each weight of its own market as before, marked; a dropped weight marked',()=>{
  const g=planGap(two([{symbol:'990001',role:'hold',targetWeightPct:25},{symbol:'NASD:ZZZA',role:'hold',targetWeightPct:null,weightDropped:true}]));
  assert.deepEqual(g.targets.map(t=>[t.symbol,t.targetPct,t.heldPct,t.basis??null,t.weightDropped??false]),[['990001',25,22.2,'own market (older plan)',false],['NASD:ZZZA',null,80,'own market (older plan)',true]]);
  assert.match(g.basis,/own market \(older plan\)/);
});
test('planGap, no rate: a U.S. held share of the whole is not known (null), never a guess',()=>{
  const c=two([{symbol:'NASD:ZZZA',role:'hold',targetWeightPct:10,weightBasis:'whole'}]);delete c.fx;delete c.equity;
  const g=planGap(c);assert.equal(g.targets[0].heldPct,null);assert.equal(g.targets[0].gapPct,null);assert.equal(g.cashPct,null);
  // The review's finding: a Korean target is not measured against Korea alone when the rate is missing.
  const k=two([{symbol:'990001',role:'hold',targetWeightPct:20,weightBasis:'whole'}]);delete k.fx;k.equity=null;const gk=planGap(k);assert.deepEqual([gk.targets[0].heldPct,gk.targets[0].gapPct],[null,null]);
});
test('the plan\'s own basis: a new plan whose every weight was dropped is still of the whole account',()=>{
  const c=two([{symbol:'NASD:ZZZA',role:'hold',targetWeightPct:null,weightDropped:true}]);c.scoutPlan.weightBasis='whole';const g=planGap(c);
  assert.deepEqual([g.targets[0].heldPct,g.targets[0].basis??null,g.targets[0].weightDropped],[8,null,true]);assert.match(g.basis,/^Target, held/);
});
test('planGap, one market (Korea only, U.S. only, paper): whole and own market are the same; nothing else changes',()=>{
  for(const [market,symbol,price,ccy,quantity] of [['KR','990001',200000,'KRW',10],['US','NASD:ZZZA',200,'USD',5]]){
    const c={market,currency:ccy,equity:market==='KR'?8000000:4000,cash:market==='KR'?6000000:3200,positions:{[symbol]:{quantity}},quotes:[{symbol,price}],scoutPlan:{asOf:'x',cashTargetPct:70,targets:[{symbol,role:'hold',targetWeightPct:30,weightBasis:'whole'}]}};
    const g=planGap(c),old=planGap({...c,scoutPlan:{...c.scoutPlan,targets:[{symbol,role:'hold',targetWeightPct:30}]}});
    assert.equal(g.targets[0].heldPct,old.targets[0].heldPct,market);assert.equal(g.targets[0].heldPct,25,market);assert.equal('cashPct' in g,false,'no combined figure in one market');assert.deepEqual(g.markets,old.markets);}
});

test('wiring: the run marks its targets; the Plan overview, Scout panel and phone say the basis',()=>{
  const auto=fs.readFileSync(path.join(__dirname,'../electron/automation.cjs'),'utf8');
  assert.ok(auto.includes("heldPct:rec.plan.weightBasis==='whole'||t.weightBasis==='whole'?whole(t.symbol):native(t.symbol)"));assert.ok(auto.includes('const whole=s=>{if(!allKnown)return null;if(markets.length<=1)return native(s);'),'a market not read yet: not known, never one market\'s share');
  const rc=fs.readFileSync(path.join(__dirname,'../electron/review-context.cjs'),'utf8');assert.ok(rc.includes('...(s.weightBasis?{weightBasis:s.weightBasis}:{}),targets:'),'compression keeps the basis');
  const po=fs.readFileSync(path.join(__dirname,'../src/PlanOverview.tsx'),'utf8');assert.ok(po.includes("s.basis==='market'&&s.plannedPct!=null?<small> own market</small>"));assert.doesNotMatch(po,/A stock's planned and held shares are of its own market\./);
  const panel=fs.readFileSync(path.join(__dirname,'../src/ScoutPanel.tsx'),'utf8');assert.ok(panel.includes("'Targets and the cash target are shares of the whole account, in won.'"));
  const phone=fs.readFileSync(path.join(__dirname,'../electron/phone-commands.cjs'),'utf8');assert.ok(phone.includes("of the whole account':'of its own market'"));
});
