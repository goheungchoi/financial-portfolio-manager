// A held stock a focused scout run leaves out keeps its previous target, marked notRestated (the planner's ruling,
// 2026-12-01; found in live use: a run left held stocks out of the plan). Only held stocks; an omitted candidate is dropped; the scout drops a holding by giving it exit. planGap's
// notInPlan, the review's plan, the Scout panel's lines and the phone's mark. Made-up stocks and texts; no network.
const test=require('node:test'),assert=require('node:assert/strict');
const S=require('../electron/scout.cjs'),PG=require('../electron/plan-gap.cjs');
const H=Date.parse('2026-12-01T00:00:00Z'),prevAt=H-12*3600000;
const t=(symbol,role,extra={})=>({symbol,name:'F'+symbol,role,targetWeightPct:5,thesis:'T.',risks:'R.',...extra});
const previous={timestamp:prevAt,plan:{summary:'s',cashTargetPct:10,focus:'f',targets:[t('990001','hold'),t('990002','hold'),t('990003','hold'),t('990009','candidate'),t('NASD:FXTA','hold')]}};

test('one candidate returned, three holdings left out: the three are kept as hold targets marked notRestated',()=>{
  const answer={summary:'s',cashTargetPct:10,focus:'f',targets:[t('990005','candidate')]};
  const plan=S.carryForward(answer,previous,['US'],H,{held:['990001','990002','990003','NASD:FXTA']});
  const kept=plan.targets.filter(x=>x.notRestated);assert.deepEqual(kept.map(x=>[x.symbol,x.role]),[['990001','hold'],['990002','hold'],['990003','hold']]);
  for(const k of kept)assert.equal(k.carriedFrom,new Date(prevAt).toISOString());
  assert.ok(!plan.targets.some(x=>x.symbol==='990009'),'an omitted candidate (not held) is dropped');
  assert.ok(plan.targets.some(x=>x.symbol==='NASD:FXTA'&&!x.notRestated),'a deferred market is carried as before, not marked');
  // The review's plan says which are not restated.
  const ctx=S.reviewContext({timestamp:H,plan},H+60000);assert.deepEqual(ctx.targets.filter(x=>x.notRestated).map(x=>x.symbol),['990001','990002','990003']);
});

test('a holding the answer gives exit is not carried; a holding carried past 72 hours is no longer kept and shows as not in the plan',()=>{
  const exit=S.carryForward({summary:'s',cashTargetPct:10,focus:'f',targets:[t('990001','exit')]},previous,[],H,{held:['990001']});
  assert.deepEqual(exit.targets.map(x=>[x.symbol,x.role,x.notRestated??false]),[['990001','exit',false]]);
  const old=S.carryForward({summary:'s',cashTargetPct:10,focus:'f',targets:[t('990005','candidate')]},previous,[],prevAt+73*3600000,{held:['990001']});
  assert.ok(!old.targets.some(x=>x.symbol==='990001'),'past the window: not carried');
  const gap=PG.planGap({scoutPlan:{asOf:'x',cashTargetPct:10,targets:old.targets},market:'KR',equity:1e7,cash:1e6,positions:{'990001':{quantity:3},'990005':{quantity:0}},quotes:[{symbol:'990001',price:1000}]});
  assert.deepEqual(gap.notInPlan,['990001'],'a held stock with no target: a fact for the review');
  const none=PG.planGap({scoutPlan:{asOf:'x',targets:[t('990001','hold')]},market:'KR',equity:1e7,cash:1e6,positions:{'990001':{quantity:3}},quotes:[]});assert.equal('notInPlan' in none,false);
});

test('the Scout panel\'s lines and the phone\'s mark; both review fingerprints unchanged',async()=>{
  const {Automation}=require('../electron/automation.cjs');const {PaperEngine}=require('../electron/paper-engine.cjs');const {DatabaseSync}=require('node:sqlite');
  const db=new DatabaseSync(':memory:');const a=new Automation(db,new PaperEngine(db,[{symbol:'990001',price:1,name:'F'}],()=>[]),{request:async()=>({})},()=>{});
  const plan=S.carryForward({summary:'s',cashTargetPct:10,focus:'f',targets:[t('990005','candidate')]},previous,[],H,{held:['990001']});
  a.scoutStore.save(a.watchScope(),plan);a.brokerPositions=()=>({'990001':{quantity:3},'990004':{quantity:2}});
  assert.deepEqual(a.scoutState().planHoldings,{notRestated:[{symbol:'990001',carriedFrom:new Date(prevAt).toISOString()}],notInPlan:['990004']});
  const C=require('../electron/phone-commands.cjs');const run=C.scoutText(a,1);
  assert.match(run,/hold · 990001 F990001 \(not restated, carried from 11-30 21:00 KST\)/);
  const RI=require('../electron/review-instructions.cjs');assert.equal(RI.INSTRUCTIONS_VERSION,'review 2026-11-25.5');assert.equal(RI.fingerprint(),'1004c642ceabd60d');assert.equal(RI.fingerprint('proposed'),'4125be8df9bf2e10');
});

test('the scout\'s answer as written is kept in that run\'s research log, once, and nowhere else',async()=>{
  const {Automation}=require('../electron/automation.cjs');const {PaperEngine}=require('../electron/paper-engine.cjs');const {LiveEngine}=require('../electron/live-engine.cjs');const {DatabaseSync}=require('node:sqlite');
  const db=new DatabaseSync(':memory:');const paper=new PaperEngine(db,[{symbol:'990001',price:100,name:'Fixture'}],()=>[]);const snapshot={accountKey:'acct',environment:'mock',reportedTotal:1000000,cash:1000000,holdings:[]};
  const live=new LiveEngine(db,{request:async()=>({balance:snapshot,quotes:[],marketSession:{open:true,status:'open'}})},()=>({status:'connected',snapshot}));
  live.exposure={policy:()=>({leveragedEtps:{enabled:false},margin:{enabled:false},short:{enabled:false}}),context:()=>({products:[],warnings:[],leveragedEtps:{allowed:false}}),creditRisk:()=>null};
  const answer={summary:'As written, before any cut.\u0000',cashTargetPct:10,focus:'f',targets:[t('990001','hold')],briefAnswers:[],retrospective:'',substitutions:[]};const events=[];
  const a=new Automation(db,paper,{request:async()=>({plan:S.validatePlan(answer),answer,usage:{inputTokens:1,outputTokens:1}})},(id,kind,title,body)=>events.push({kind,title,body}));
  a.live=live;a.providerStatus.aiConnected=true;a.discovery={list:()=>[],symbols:()=>[]};
  a.configure({scope:'kis',provider:'openai',shareKisWithOpenAI:true,openaiModel:'gpt-6-sol',reasoningEffort:'low'});await a.scout();
  const kept=events.filter(e=>e.title==='Scout answer (as written)');assert.equal(kept.length,1);assert.deepEqual(JSON.parse(kept[0].body),answer,'the answer exactly as the model wrote it');
  assert.ok(events.findIndex(e=>e.title==='Scout answer (as written)')<events.findIndex(e=>e.title==='Scout plan'),'before the stored plan');
});
