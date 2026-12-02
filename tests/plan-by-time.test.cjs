// Item 8 stage (b): the plan by time as facts for the trading review and the scout (planByTime; no instruction text). Per
// holding atPurchase (from the app's filled purchases and their trade plans) and scoutNow (from the plan in force); per
// group, planned beside held, in won. Made-up stocks, dates and quantities; no network.
const test=require('node:test'),assert=require('node:assert/strict');const P=require('../electron/plan-by-time.cjs');
const DAY=86400000,T0=Date.parse('2026-11-20T01:00:00Z');// 10:00 KST
const buy=(symbol,qty,at,horizonDays=null)=>({symbol,effect:'OPEN_LONG',quantity:qty,timestamp:at,...(horizonDays?{decision:{plan:{horizonDays}}}:{})});
const sell=(symbol,qty,at)=>({symbol,effect:'CLOSE_LONG',quantity:qty,timestamp:at});

test('atPurchase: the most recent filled purchase with a trade plan; held from the first fill since the holding was last at zero; days left from that purchase',()=>{
  const now=T0+11*DAY;
  // Bought with a 60-day plan, then more with none: planned 60, left counted from the first purchase.
  assert.deepEqual(P.atPurchase([buy('990001',2,T0,60),buy('990001',1,T0+5*DAY)],now),{plannedDays:60,heldDays:11,daysLeft:49});
  // A later purchase with its own plan: its period and its fill.
  assert.deepEqual(P.atPurchase([buy('990001',2,T0,60),buy('990001',1,T0+5*DAY,20)],now),{plannedDays:20,heldDays:11,daysLeft:14});
  // Sold to zero, then bought again: held from the new first fill; the old plan no longer counts.
  assert.deepEqual(P.atPurchase([buy('990001',2,T0,60),sell('990001',2,T0+3*DAY),buy('990001',1,T0+6*DAY)],now),{plannedDays:'not set',heldDays:5,daysLeft:'not set'});
  // Bought only outside the app: nothing the app knows.
  assert.deepEqual(P.atPurchase([],now),{plannedDays:'not set',heldDays:'not set',daysLeft:'not set'});
  // Past its period: a negative number, not a warning.
  assert.equal(P.atPurchase([buy('990001',1,T0,5)],now).daysLeft,-6);
});

test('scoutNow: as the scout stated it, from the run that stated it (a carried one from where it was carried); a group the plan does not list is not stated',()=>{
  const plan={horizonGroups:[{name:'Core',plannedPct:40}]},planAt=T0+9*DAY,now=T0+11*DAY;
  assert.deepEqual(P.scoutNow({symbol:'990001',horizonDays:365,horizonGroup:'Core'},plan,planAt,now),{horizonDays:365,statedAt:new Date(planAt).toISOString(),daysLeft:363,group:'Core'});
  const carried=P.scoutNow({symbol:'990002',horizonDays:30,horizonGroup:'Gone',carriedFrom:new Date(T0).toISOString()},plan,planAt,now);
  assert.deepEqual(carried,{horizonDays:30,statedAt:new Date(T0).toISOString(),daysLeft:19,group:'not stated'});
  assert.deepEqual(P.scoutNow(null,plan,planAt,now),{horizonDays:'not set',statedAt:'not set',daysLeft:'not set',group:'not set'});
  assert.equal(P.scoutNow({symbol:'990003',horizonDays:null},plan,planAt,now).horizonDays,'not set');
});

test('the block: both periods per holding, side by side, never one picked; groups planned beside held in won; cash and what no group claims apart',()=>{
  const now=T0+11*DAY,planAt=T0+11*DAY-4*3600000;
  const record={timestamp:planAt,plan:{cashTargetPct:30,horizonGroups:[{name:'Core',plannedPct:40},{name:'Swing',plannedPct:20}],
    targets:[{symbol:'990001',role:'hold',horizonDays:365,horizonGroup:'Core'},{symbol:'NASD:FXTA',role:'hold',horizonDays:10,horizonGroup:'Swing',carriedFrom:new Date(now-3*DAY).toISOString()}]}};
  const out=P.build({holdings:[{symbol:'990001',quantity:10,price:35000,market:'KR'},{symbol:'990002',quantity:5,price:34000,market:'KR'},{symbol:'NASD:FXTA',quantity:2,price:100,market:'US'}],
    markets:[{market:'KR',equity:900000,cash:400000},{market:'US',equity:200,cash:0}],usdKRW:1300,record,fills:[buy('990001',10,T0,60)],now});
  const h=Object.fromEntries(out.holdings.map(x=>[x.symbol,x]));
  assert.deepEqual(h['990001'],{symbol:'990001',atPurchase:{plannedDays:60,heldDays:11,daysLeft:49},scoutNow:{horizonDays:365,statedAt:new Date(planAt).toISOString(),daysLeft:365,group:'Core'}},'60 at purchase, 365 from the scout now: both, no conflict');
  assert.deepEqual(h['990002'].scoutNow,{horizonDays:'not set',statedAt:'not set',daysLeft:'not set',group:'not set'});assert.deepEqual(h['990002'].atPurchase.plannedDays,'not set');
  assert.equal(h['NASD:FXTA'].scoutNow.daysLeft,7,'counted from where it was carried');
  // Equity 900,000 + 200 × 1,300 = 1,160,000 won.
  assert.deepEqual(out.groups,[{name:'Core',plannedPct:40,actualPct:30.2},{name:'Swing',plannedPct:20,actualPct:22.4}]);
  // Cash is equity less the holdings (found in live use; KIS's deposit may still hold the day's purchases): 380,000 won of 1,160,000.
  assert.deepEqual(out.cash,{plannedPct:30,actualPct:32.8});assert.ok(Math.abs(out.groups.reduce((n,g)=>n+g.actualPct,0)+out.notInAGroup.actualPct+out.cash.actualPct-100)<=0.2,'adds to 100');assert.deepEqual(out.notInAGroup,{actualPct:14.7});
  assert.match(out.basis,/whole account the plan covers, in won/);assert.doesNotMatch(out.basis,/native market/,'item F: one basis, the whole account');
  // No exchange rate: U.S. values not known, said, never guessed.
  const nofx=P.build({holdings:[{symbol:'NASD:FXTA',quantity:2,price:100,market:'US'}],markets:[{market:'US',equity:200,cash:0}],usdKRW:null,record,fills:[],now});assert.equal(nofx.cash.actualPct,'not known');
  // An older plan without groups: not stated. No plan: the holdings' purchase periods only.
  const old=P.build({holdings:[{symbol:'990001',quantity:1,price:1}],markets:[{market:'KR',equity:10,cash:9}],record:{timestamp:planAt,plan:{cashTargetPct:10,targets:[]}},fills:[],now});assert.equal(old.groups,'not stated');
  const none=P.build({holdings:[{symbol:'990001',quantity:1,price:1}],markets:[{market:'KR',equity:10,cash:9}],record:null,fills:[],now});assert.equal(none.groups,'not stated');assert.equal(none.holdings[0].scoutNow.horizonDays,'not set');
  // Planned shares past 100: marked, as the scout wrote them.
  const over=P.build({holdings:[],markets:[{market:'KR',equity:10,cash:10}],record:{timestamp:planAt,plan:{cashTargetPct:50,sharesOver100:true,horizonGroups:[{name:'Core',plannedPct:70}],targets:[]}},fills:[],now});assert.equal(over.plannedOver100,true);
});

test('both contexts get the full block; the review\'s texts and fingerprints are unchanged; the key is registered; a request over the limit still fails',async()=>{
  const src=require('node:fs').readFileSync(require.resolve('../electron/automation.cjs'),'utf8');
  assert.match(src,/fromReviewContext\(context,\{record:plan\?latestPlan:null,fills:this\.planFills\(\),now:Date\.now\(\)\}\);if\(f\)context\.planByTime=f;/,'the review');
  assert.match(src,/fromScoutAccounts\(accounts,\{usdKRW:this\.fx\?\.\(\)\?\.usdKRW\?\?null,record:previous,fills:this\.planFills\(\),now:Date\.now\(\)\}\);if\(f\)context\.planByTime=f;/,'the scout');
  const rc=require('node:fs').readFileSync(require.resolve('../electron/review-context.cjs'),'utf8');assert.match(rc,/planByTime:'object'/);
  const RI=require('../electron/review-instructions.cjs');assert.equal(RI.INSTRUCTIONS_VERSION,'review 2026-11-25.5');assert.equal(RI.fingerprint(),'1004c642ceabd60d');assert.equal(RI.fingerprint('proposed'),'4125be8df9bf2e10');assert.equal(RI.SCOUT_INSTRUCTIONS_VERSION,'scout 2026-12-03');
  assert.doesNotMatch(require('node:fs').readFileSync(require.resolve('../electron/review-instructions.cjs'),'utf8'),/planByTime/);
  // The scout's input is checked against SCOUT_REQUEST_BYTES (180,000) before anything is sent; over it, the run fails as today.
  const A=require('../electron/anthropic-client.cjs'),S=require('../electron/scout.cjs');let sent=0;const transport=async()=>{sent++;throw new Error('not reached');};
  const big={planByTime:{holdings:[]},filler:'x'.repeat(S.SCOUT_REQUEST_BYTES)};
  await assert.rejects(new A.AnthropicClient('sk-ant-fixture-limit-key-0000000',transport).scout(big,{openaiModel:'claude-opus-5-5',reasoningEffort:'medium'}),e=>e.message==='CONTEXT_TOO_LARGE');assert.equal(sent,0);
});

test('a group\'s held share is "not known", never 0, when the equity it is a share of is not known above 0; read and nothing held in it: 0',()=>{
  const record={timestamp:Date.parse('2026-12-01T00:00:00Z'),plan:{cashTargetPct:30,horizonGroups:[{name:'Core',plannedPct:40},{name:'Swing',plannedPct:20}],targets:[{symbol:'990001',role:'hold',horizonGroup:'Core'}]}};
  for(const markets of [[],[{market:'KR',equity:undefined,cash:null}],[{market:'KR',equity:0,cash:0}]]){const b=P.build({holdings:[],markets,record});
    assert.deepEqual(b.groups.map(g=>g.actualPct),['not known','not known'],JSON.stringify(markets));assert.equal(b.cash.actualPct,'not known');assert.equal(b.notInAGroup.actualPct,'not known');}
  // The scout with every account unavailable, and a review context with no equity.
  assert.deepEqual(P.fromScoutAccounts([{market:'KR',status:'unavailable'}],{usdKRW:null,record}).groups.map(g=>g.actualPct),['not known','not known']);
  assert.deepEqual(P.fromReviewContext({market:'KR',positions:{}},{record}).groups.map(g=>g.actualPct),['not known','not known']);
  // Read, with a holding outside the groups: Core and Swing 0, not in a group 10.
  const b=P.build({holdings:[{symbol:'990002',quantity:10,price:1e5,market:'KR'}],markets:[{market:'KR',equity:1e7,cash:9e6}],record});
  assert.deepEqual(b.groups.map(g=>g.actualPct),[0,0]);assert.equal(b.notInAGroup.actualPct,10);assert.equal(b.cash.actualPct,90);
});
