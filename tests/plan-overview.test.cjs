// Item 8 stage (c): the Scout panel's Plan overview (automation planOverview), Home's "Plan by time" line
// (unwatched-orders planByTimeLine) and the phone's "(was N days)" (phone-commands scoutText). Made-up stocks, balances
// and runs; no network.
const test=require('node:test'),assert=require('node:assert/strict');
const H=Date.parse('2026-12-01T00:00:00Z'),HOUR=3600000;
const t=(symbol,role,extra={})=>({symbol,name:'F'+symbol,role,targetWeightPct:10,thesis:'T.',risks:'R.',...extra});
const plan=(targets,groups)=>({summary:'s',cashTargetPct:30,focus:'f',targets,...(groups?{horizonGroups:groups}:{})});

function rig(){const {Automation}=require('../electron/automation.cjs');const {PaperEngine}=require('../electron/paper-engine.cjs');const {DatabaseSync}=require('node:sqlite');
  const db=new DatabaseSync(':memory:');const a=new Automation(db,new PaperEngine(db,[{symbol:'990001',price:1,name:'F'}],()=>[]),{request:async()=>({})},()=>{});
  // A Korean account of 10,000,000 won: 990001 4,000,000 held, 990002 1,000,000 held, cash 5,000,000.
  a.live={identity:()=>'kis:made-up',riskBalance:{reportedTotal:1e7,cash:5e6,holdings:[{symbol:'990001',quantity:40,price:1e5,marketValue:4e6},{symbol:'990002',quantity:10,price:1e5,marketValue:1e6}]}};
  a.usLive=null;a.fx=()=>null;return a;}

test('planOverview: groups planned beside held, by stock with the scout\'s period and when stated, and how it changed from run to run',()=>{
  const a=rig(),scope=a.watchScope();
  a.scoutStore.save(scope,plan([t('990001','hold',{horizonDays:90,horizonGroup:'Core'}),t('990003','candidate')],[{name:'Core',plannedPct:40}]),{timestamp:H-48*HOUR});
  a.scoutStore.save(scope,plan([t('990001','hold',{horizonDays:180,horizonGroup:'Core'}),t('990002','add',{horizonDays:20,horizonGroup:'Swing'})],[{name:'Core',plannedPct:40},{name:'Swing',plannedPct:20}]),{timestamp:H-24*HOUR});
  const o=a.planOverview(scope);assert.ok(o);
  assert.deepEqual(o.block.groups.map(g=>[g.name,g.plannedPct,g.actualPct]),[['Core',40,40],['Swing',20,10]]);
  assert.deepEqual([o.block.cash.plannedPct,o.block.cash.actualPct],[30,50]);
  const s1=o.byStock.find(s=>s.symbol==='990001');assert.equal(s1.heldPct,40);assert.equal(s1.plannedPct,10);
  assert.equal(s1.scoutNow.horizonDays,180);assert.equal(s1.scoutNow.statedAt,new Date(H-24*HOUR).toISOString());assert.equal(s1.scoutNow.group,'Core');
  assert.ok('atPurchase' in s1,'a held stock carries the period planned at purchase (not set without the app\'s fills)');
  // Newest run first: 990001 period 90 → 180, 990002 added, 990003 dropped; the first run has no run before it.
  assert.equal(o.changes.length,2);const c=o.changes[0];
  assert.deepEqual(c.added,['990002']);assert.deepEqual(c.dropped,['990003']);assert.deepEqual(c.changed,[{symbol:'990001',field:'period',from:90,to:180}]);
  assert.deepEqual(o.changes[1],{at:H-48*HOUR,groups:[{name:'Core',plannedPct:40}],added:[],dropped:[],changed:[]});
  assert.deepEqual(a.scoutState().planOverview.byStock.map(s=>s.symbol),['990001','990002'],'in the Scout panel\'s state');
});

test('no plan: no overview; a plan with no groups: no Home line',async()=>{
  const a=rig(),scope=a.watchScope();assert.equal(a.planOverview(scope),null);
  a.scoutStore.save(scope,plan([t('990001','hold')]),{timestamp:H});const o=a.planOverview(scope);assert.ok(o);assert.equal(o.block.groups,'not stated');
  const {planByTimeLine}=await import('../src/unwatched-orders.mjs');assert.equal(planByTimeLine({scout:{planOverview:o}}),null);assert.equal(planByTimeLine({}),null);
});

test('Home\'s line: the scout\'s groups held of planned, then cash, rounded; a share not set shows a dash',async()=>{
  const {planByTimeLine}=await import('../src/unwatched-orders.mjs');
  const block={groups:[{name:'Core',plannedPct:40,actualPct:35.4},{name:'Swing',plannedPct:'not set',actualPct:6}],cash:{plannedPct:30,actualPct:41.2}};
  assert.equal(planByTimeLine({scout:{planOverview:{block}}}),'Plan by time: Core 35% of 40% · Swing 6% of — · Cash 41% of 30%.');
});

test('the phone: "(was N days)" when the run before stated another period for the same stock, in the list and the one-stock view',()=>{
  const a=rig(),scope=a.watchScope();
  a.scoutStore.save(scope,plan([t('990001','hold',{horizonDays:90}),t('990002','add',{horizonDays:20})]),{timestamp:H-24*HOUR});
  a.scoutStore.save(scope,plan([t('990001','hold',{horizonDays:180,horizonGroup:'Core'}),t('990002','add',{horizonDays:20}),t('990005','candidate',{horizonDays:30})]),{timestamp:H});
  const C=require('../electron/phone-commands.cjs');const run=C.scoutText(a,1);
  assert.match(run,/hold · 990001 F990001 · 180 days · Core \(was 90 days\)/);
  assert.match(run,/add · 990002 F990002 · 20 days(?! \(was)/,'same period: no mark');
  assert.match(run,/candidate · 990005 F990005 · 30 days(?! \(was)/,'new in this run: no mark');
  assert.match(C.scoutText(a,1,'990001'),/180 days · Core \(was 90 days\)/);
  // The oldest run has none before it.
  assert.doesNotMatch(C.scoutText(a,2),/\(was /);
});

test('held shares not known show null, never 0: no balance read, or a connected market not read; known and not held is 0',async()=>{
  const {planByTimeLine}=await import('../src/unwatched-orders.mjs');
  const groups=[{name:'Core',plannedPct:40}],targets=[t('990001','hold',{horizonDays:90,horizonGroup:'Core'}),t('NASD:FXTA','candidate',{horizonDays:30})];
  // Connected to Korea, no balance read yet (as before the first balance after a start).
  const a=rig(),scope=a.watchScope();a.live={identity:()=>'kis:made-up',getConnection:()=>({snapshot:{accountKey:'kis:made-up'}})};
  a.scoutStore.save(scope,plan(targets,groups),{timestamp:H});let o=a.planOverview(scope);
  assert.deepEqual(o.block.groups.map(g=>g.actualPct),[null]);assert.equal(o.block.notInAGroup.actualPct,null);assert.equal(o.block.cash.actualPct,null);
  assert.deepEqual(o.byStock.map(s=>s.heldPct),[null,null]);
  assert.equal(planByTimeLine({scout:{planOverview:o}}),'Plan by time: Core — of 40% · Cash — of 30%.');
  // Korea read, the U.S. account connected but not read: by time not known; Korea's own stock known.
  const b=rig();b.usLive={identity:()=>'kis:made-up-us',getConnection:()=>({snapshot:{accountKey:'kis:made-up-us'}})};b.scoutStore.save(b.watchScope(),plan(targets,groups),{timestamp:H});o=b.planOverview(b.watchScope());
  assert.deepEqual(o.block.groups.map(g=>g.actualPct),[null]);assert.deepEqual(o.byStock.map(s=>s.heldPct),[40,null]);
  // Only Korea connected and read: by time known (shares of the connected account); a U.S. target's own market not read: null.
  const c=rig();c.scoutStore.save(c.watchScope(),plan(targets,groups),{timestamp:H});o=c.planOverview(c.watchScope());
  assert.deepEqual(o.block.groups.map(g=>g.actualPct),[40]);assert.equal(o.block.cash.actualPct,50);assert.deepEqual(o.byStock.map(s=>s.heldPct),[40,null]);
  // Known and not held: 0.
  const d=rig();d.scoutStore.save(d.watchScope(),plan([t('990009','candidate')],groups),{timestamp:H});assert.deepEqual(d.planOverview(d.watchScope()).byStock.map(s=>s.heldPct),[0]);
});

// Found in live use: on a day with purchases KIS's deposit still holds their money, which the groups already count; cash is
// now each market's equity less its holdings, so cash, the groups and "not in a group" add to 100 (rounding aside).
test('a purchase day: the overview\'s cash is equity less holdings, and the shares add to 100, not more',()=>{
  const a=rig(),scope=a.watchScope();
  // Bought 990002 today for 1,000,000: KIS's deposit (cash) still shows the 6,000,000 before it; equity 10,000,000.
  a.live.riskBalance={...a.live.riskBalance,cash:6e6};
  a.scoutStore.save(scope,plan([t('990001','hold',{horizonDays:180,horizonGroup:'Core'}),t('990002','add',{horizonDays:20,horizonGroup:'Swing'})],[{name:'Core',plannedPct:40},{name:'Swing',plannedPct:20}]),{timestamp:H-24*HOUR});
  const b=a.planOverview(scope).block;assert.equal(b.cash.actualPct,50,'not the 60 of the deposit');
  const total=b.groups.reduce((n,g)=>n+g.actualPct,0)+b.notInAGroup.actualPct+b.cash.actualPct;assert.ok(Math.abs(total-100)<=0.2,String(total));
});
test('the agents\' planByTime block adds to 100 too: from a review context and from the scout\'s accounts',()=>{
  const P=require('../electron/plan-by-time.cjs');const rec={timestamp:H,plan:{cashTargetPct:30,horizonGroups:[{name:'Core',plannedPct:40}],targets:[{symbol:'990001',role:'hold',horizonDays:180,horizonGroup:'Core'}]}};
  const sum=b=>b.groups.reduce((n,g)=>n+g.actualPct,0)+b.notInAGroup.actualPct+b.cash.actualPct;
  const ctx={market:'KR',equity:1e7,cash:6e6,positions:{'990001':{quantity:40},'990002':{quantity:10}},quotes:[{symbol:'990001',price:1e5},{symbol:'990002',price:1e5}]};
  const r=P.fromReviewContext(ctx,{record:rec,fills:[],now:H+HOUR});assert.equal(r.cash.actualPct,50);assert.ok(Math.abs(sum(r)-100)<=0.2);
  const s=P.fromScoutAccounts([{market:'KR',equity:1e7,cash:6e6,positions:[{symbol:'990001',quantity:40,price:1e5},{symbol:'990002',quantity:10,price:1e5}]}],{usdKRW:null,record:rec,fills:[],now:H+HOUR});
  assert.equal(s.cash.actualPct,50);assert.ok(Math.abs(sum(s)-100)<=0.2);
});
