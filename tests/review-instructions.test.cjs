// The built-in instructions in a core and parts (instruction rewrite, artifacts/reviews/2026-11-13-instruction-rewrite,
// design.md sections 2 and 9). Step 1: the machinery with today's text, so every part set gives today's text unchanged.
const test=require('node:test'),assert=require('node:assert/strict');const crypto=require('node:crypto');
const RI=require('../electron/review-instructions.cjs');const C=require('../electron/ai-client.cjs');const A=require('../electron/anthropic-client.cjs');
const sha=t=>crypto.createHash('sha256').update(t).digest('hex').slice(0,16);
const ids=RI.REVIEW_PARTS.map(p=>p.id);
const subsets=list=>list.reduce((all,id)=>all.flatMap(s=>[s,[...s,id]]),[[]]);

test('step 1: today\'s texts, whatever parts apply',()=>{
  assert.deepEqual(ids,['two-markets','extended','leveraged','credit','discovery','scout-plan','scout-brief','interval','conditional','desk']);
  // Step 2: the 1.5.57 text (31,533 characters, b0afae298315cefb) without its complexity sentence (530 characters).
  // A ('review 2026-11-21'): the leveraged sentence changed; with the earlier text put back, the core is the step-2 text.
  // S4 ('review 2026-11-24'): the compute sentence became the run_screen sentences; put back first, the same check holds.
  // Risk-off text ('review 2026-11-25' / 'scout 2026-11-25b', the user's "Yes, both with dry run"): the risk_off preference
  // sentences removed; with them put back, each core is its earlier text exactly (31,563 fe872efd61e04606; 9,754 edef24348a4575f5).
  const RISK_REVIEW=['marketRegime is a rule-based gauge from VIX, credit spreads, breadth and trends.','marketRegime is a rule-based gauge from VIX, credit spreads, breadth and trends; in risk_off prefer smaller positions and require stronger evidence for new buys.'];
  const RISK_SCOUT=['for its own sake. Write retrospective','for its own sake. Keep more cash in risk_off. Write retrospective'];
  // 'review 2026-11-25.2' (the user's "Remove all four"): the four other preference sentences; put back (fixtures/risk-off-text.cjs), the
  // core is the 2026-11-25 text exactly, 31,482 characters, 6411a5c8791b0cd4.
  // 'review 2026-11-25.3' (the user's "Remove the sentences which are the same kind as the ones I found"): three more; put
  // back, the core is the '.2' text exactly, 31,057 characters, 60cebc4a8956dc41.
  // 'review 2026-11-25.4' (the user's "Remove the first two"): two more; put back, the core is the '.3' text exactly, 30,788
  // characters, 1ab7ffb56122145b.
  // 'review 2026-11-25.5' (the user's "Yes, remove it"): the far-from-the-plan sentence; put back, the core is the '.4' text
  // exactly, 30,586 characters, 39b2838b4d39b6ac.
  {const core254=require('./fixtures/risk-off-text.cjs').beforeOne(RI.REVIEW_CORE);assert.equal(core254.length,30586);assert.equal(sha(core254),'39b2838b4d39b6ac');}
  {const core253=require('./fixtures/risk-off-text.cjs').beforeTwo(RI.REVIEW_CORE);assert.equal(core253.length,30788);assert.equal(sha(core253),'1ab7ffb56122145b');}
  {const core252=require('./fixtures/risk-off-text.cjs').beforeThree(RI.REVIEW_CORE);assert.equal(core252.length,31057);assert.equal(sha(core252),'60cebc4a8956dc41');}
  const core2025=require('./fixtures/risk-off-text.cjs').beforeFour(RI.REVIEW_CORE);assert.equal(core2025.length,31482);assert.equal(sha(core2025),'6411a5c8791b0cd4');
  assert.equal(core2025.split(RISK_REVIEW[0]).length,2);const reviewBefore=core2025.replace(RISK_REVIEW[0],RISK_REVIEW[1]);assert.equal(reviewBefore.length,31563);assert.equal(sha(reviewBefore),'fe872efd61e04606');
  const scout8=require('./fixtures/scout-item8.cjs').beforeItem8(require('./fixtures/scout-item-f.cjs').beforeF(RI.SCOUT_CORE));assert.equal(scout8.length,9726,'the core before item 8 stage (a)');assert.equal(scout8.split(RISK_SCOUT[0]).length,2);const scoutBefore=scout8.replace(RISK_SCOUT[0],RISK_SCOUT[1]);assert.equal(scoutBefore.length,9754);assert.equal(sha(scoutBefore),'edef24348a4575f5');
  assert.doesNotMatch(RI.REVIEW_CORE,/risk_off|smaller positions and require stronger evidence/);assert.doesNotMatch(RI.SCOUT_CORE,/risk_off|more cash/);
  {const {PIECES}=require('./fixtures/leveraged-text-a.cjs');const S4=require('./fixtures/s4-text.cjs');assert.ok(S4.coreHasNewSentence());let core=reviewBefore.replace(S4.NEW_SENTENCE,S4.OLD_SENTENCE);for(const [before,after] of PIECES){assert.equal(core.split(after).length,2);core=core.split(after).join(before);}
    assert.equal(core.length,31003);assert.equal(sha(core),'137131132eea8ab3');}
  assert.equal(RI.REVIEW_CORE.length,30348);assert.equal(sha(RI.REVIEW_CORE),'0dde85b9cc3e110d');
  assert.doesNotMatch(RI.REVIEW_CORE,/Prioritize justified loss-reduction|lack of candidates is not a reason|Keeping cash idle|Prefer Hold when expected edge|Never chase recovery|keep the order small|prefer protecting or trimming|not a reason to Hold|prefer Hold when the effect is unclear|Closing the gap is never a goal|Being far from the plan/);assert.doesNotMatch(RI.REVIEW_CORE,/complexity/);
  // A: the scout core's leveraged sentence (a defined view held up to maxHoldingDays, or a hedge) and the single-stock
  // clause; with both put back, the earlier core is ed636750c54c3942.
  // Carried scout targets ('scout 2026-11-25'): the carried-targets sentences; with the earlier sentence put back, the
  // core is the earlier 9,499 characters, 7d1654b0af466ec4, so nothing else in it changed.
  let beforeCarried;{const NEW=' the app carries forward the targets of the previous plan for those markets, dated and with their facts (priceWhenSet, priceNow, movePct, sessionsSince), until a run that focuses on them. A carried target can be restated in this plan when its facts show the condition it rests on has passed; it then replaces that target only. No new target can be added for those markets.';
    assert.equal(scoutBefore.split(NEW).length,2);const back=scoutBefore.replace(NEW,' the app carries forward the targets of the previous plan for those markets, dated, until a run that focuses on them.');
    assert.equal(back.length,9499);assert.equal(sha(back),'7d1654b0af466ec4');beforeCarried=back;}
  // Item 8 stage (a) (scout 2026-12-01): today's text; with its edits undone it is exactly the text before (9,726, 033461…).
  // Item F (scout 2026-12-03): today's text is the text before (10,613, 539a12…) with the one sentence changed (10,808, 94f345…).
  assert.equal(RI.SCOUT_CORE.length,10808);assert.equal(sha(RI.SCOUT_CORE),'94f345dc7b410efe');{const b=require('./fixtures/scout-item-f.cjs').beforeF(RI.SCOUT_CORE);assert.equal(b.length,10613);assert.equal(sha(b),'539a123ef255be46');}assert.equal(sha(scout8),'033461c41d96ab11');
  {const {SCOUT_PIECE:[before,after]}=require('./fixtures/leveraged-text-a.cjs');assert.equal(RI.SCOUT_CORE.split(after).length,2);
    assert.equal(sha(beforeCarried.replace(' Single-stock ones only when products.leveragedOrInverseEtps.singleStockAllowed is true.','').replace(after,before)),'ed636750c54c3942');}
  for(const s of subsets(ids))assert.equal(RI.reviewText(s),RI.REVIEW_CORE);
  for(const s of subsets(RI.SCOUT_PARTS.map(p=>p.id)))assert.equal(RI.scoutText(s),RI.SCOUT_CORE);
  assert.equal(C.REVIEW_INSTRUCTIONS,RI.REVIEW_CORE);assert.equal(require('../electron/scout.cjs').INSTRUCTIONS,RI.SCOUT_CORE);
});
test('an unknown or repeated part is refused',()=>{
  assert.throws(()=>RI.reviewText(['nope']),/INVALID_INSTRUCTION_PARTS/);assert.throws(()=>RI.reviewText(['credit','credit']),/INVALID_INSTRUCTION_PARTS/);
  assert.throws(()=>RI.scoutText(['credit']),/INVALID_INSTRUCTION_PARTS/);
});
test('each part follows its setting or account fact, read from the context',()=>{
  const base={environment:'kis',extendedSessions:[]};
  assert.deepEqual(RI.partsFor(base),[]);
  assert.deepEqual(RI.partsFor({...base,environment:'kis-combined'}),['two-markets']);
  assert.deepEqual(RI.partsFor({...base,extendedSessions:['U.S. pre-market']}),['extended']);
  assert.deepEqual(RI.partsFor({environment:'kis'}),['extended'],'a context saved before the fact existed keeps the description');
  assert.deepEqual(RI.partsFor({...base,productRisk:{leveragedEtps:{allowed:true}}}),['leveraged']);
  assert.deepEqual(RI.partsFor({...base,productRisk:{leveragedEtps:{allowed:false},products:[{symbol:'122630',factor:2}]}}),[],'a held product alone does not add the trading part');
  assert.deepEqual(RI.partsFor({...base,environment:'kis-combined',markets:[{market:'KR',productRisk:{leveragedEtps:{allowed:true},credit:{margin:{allowed:false},short:{allowed:false},loans:[{}]}}},{market:'US'}]}),['two-markets','leveraged','credit'],'per market in a combined review; a held loan adds credit');
  assert.deepEqual(RI.partsFor({...base,discovery:{enabled:true}}),['discovery']);assert.deepEqual(RI.partsFor({...base,discovery:{enabled:false}}),[]);
  assert.deepEqual(RI.partsFor({...base,scoutPlan:{targets:[{symbol:'005930'}]}}),['scout-plan']);assert.deepEqual(RI.partsFor({...base,scoutPlan:{targets:[]}}),[]);
  assert.deepEqual(RI.partsFor({...base,scoutBrief:{runAllowed:false}}),['scout-brief']);
  assert.deepEqual(RI.partsFor({...base,reviewInterval:{auto:true,minutes:10}}),['interval']);assert.deepEqual(RI.partsFor({...base,reviewInterval:{auto:false}}),[]);
  assert.deepEqual(RI.partsFor({...base,agentDesk:{conditionalOrders:{allowed:true}}}),['conditional','desk']);assert.deepEqual(RI.partsFor({...base,agentDesk:{}}),['desk']);
  assert.deepEqual(RI.scoutPartsFor({products:{leveragedOrInverseEtps:{allowed:true}}}),['leveraged']);assert.deepEqual(RI.scoutPartsFor({}),[]);
  // The part conditions that already move the request: the same flags as the answer schema and the review tools.
  for(const c of [{scoutBrief:{}},{scoutPlan:{targets:[{}]}},{discovery:{enabled:true}},{reviewInterval:{auto:true}},{agentDesk:{conditionalOrders:{allowed:true}}}])assert.ok(RI.partsFor({...base,...c}).length);
});
test('the text stays the same from review to review: prices, news, quotes, trigger and scope do not move it',()=>{
  const ctx=extra=>({environment:'kis-combined',extendedSessions:[],discovery:{enabled:true},reviewInterval:{auto:true},agentDesk:{conditionalOrders:{allowed:true}},scoutPlan:{targets:[{symbol:'005930'}]},scoutBrief:{runAllowed:true},...extra});
  const a=RI.partsFor(ctx({quotes:[{symbol:'005930',price:217000}],news:[{title:'a'}],triggerEvidence:{kind:'news'},reviewScope:{kind:'routine'}}));
  const b=RI.partsFor(ctx({quotes:[{symbol:'005930',price:199000}],news:[{title:'b'}],triggerEvidence:{kind:'watchlist'},reviewScope:{kind:'broad'},marketSession:{open:false}}));
  assert.deepEqual(a,b);assert.equal(RI.reviewText(a),RI.reviewText(b));
});
test('every round of one review sends the same instructions, on both providers',async()=>{
  const ctx={environment:'kis',extendedSessions:[],universe:[{symbol:'005930'}],positions:{},discovery:{enabled:true,watchlist:[]},agentDesk:{conditionalOrders:{allowed:true}},reviewInterval:{auto:true}};
  const sent=[];const openai=new C.AiClient('k'.repeat(20),async(url,init)=>{sent.push(JSON.parse(init.body));return {ok:false,status:400,text:async()=>'{}',json:async()=>({}),headers:new Map()};});
  const continuation=[{role:'user',content:JSON.stringify(ctx)},{type:'function_call',name:'get_context_detail',call_id:'c1',arguments:'{}'},{type:'function_call_output',call_id:'c1',output:'{}'}];
  for(const options of [{research:true},{research:true,continuation},{research:true,final:true,continuation}])try{await openai.decide(ctx,options);}catch{}
  assert.equal(sent.length,3);for(const b of sent)assert.equal(b.instructions,RI.reviewText(RI.partsFor(ctx)));
  const bodies=[];const fetch=async(url,init)=>{bodies.push(JSON.parse(init.body));return new Response(JSON.stringify({type:'error',error:{type:'invalid_request_error',message:'x'}}),{status:400,headers:{'content-type':'application/json'}});};
  const claude=new A.AnthropicClient('sk-ant-api03-'+'k'.repeat(40),fetch);
  for(const options of [{research:true},{research:true,final:true}])try{await claude.decide(ctx,{openaiModel:'claude-opus-5-5',reasoningEffort:'medium',...options});}catch{}
  assert.ok(bodies.length>=2);for(const b of bodies)assert.equal(b.system[0].text,RI.reviewText(RI.partsFor(ctx))+'\n\n'+RI.TABLES_TEXT,'Claude: the same text and how to read tables, always');
});
test('the scout sends its text for its context, and the size bound counts every part',async()=>{
  const sent=[];const openai=new C.AiClient('k'.repeat(20),async(url,init)=>{sent.push(JSON.parse(init.body));return {ok:false,status:400,text:async()=>'{}',json:async()=>({}),headers:new Map()};});
  try{await openai.scout({products:{leveragedOrInverseEtps:{allowed:true}}},{});}catch{}
  assert.equal(sent[0].instructions,RI.scoutText(['leveraged']));
  assert.ok(C.scoutOverheadBytes()>=Buffer.byteLength(JSON.stringify(RI.SCOUT_ALL)),'the overhead bound uses the longest scout text');
});
test('a live review context always carries the extended sessions the user switched on (R5: the absent-field fallback never applies live)',async()=>{
  const {DatabaseSync}=require('node:sqlite');const {Automation}=require('../electron/automation.cjs');const {PaperEngine}=require('../electron/paper-engine.cjs');
  const db=new DatabaseSync(':memory:');const a=new Automation(db,new PaperEngine(db,[{symbol:'005930',price:1,name:'F'}],()=>[]),{request:async()=>({})},()=>{});
  const ctx=(market,equity)=>({environment:'kis',market,currency:market==='US'?'USD':'KRW',equity,cash:market==='US'?100:500000,universe:[],positions:{},quotes:[],orders:[],marketSession:{open:true},risk:{},executionEnabled:true,automaticExecutionEnabled:true});
  const wire=()=>{a.live={...a.live,market:'KR',identity:()=>'acct',context:async()=>ctx('KR',700000),orders:()=>[],getState:()=>({})};a.usLive={market:'US',identity:()=>'acct:US',context:async()=>ctx('US',500),orders:()=>[],getState:()=>({})};a.refreshUS=async()=>null;a.fx=()=>({usdKRW:1300});};
  a.configure({scope:'both'});wire();
  let {context}=await a.assembleReviewContext({watchScope:a.watchScope(),trigger:'User request'});
  assert.deepEqual(context.extendedSessions,[]);assert.ok(!RI.partsFor(context).includes('extended'));
  // What the provider receives is the compacted context (automation: saver.compact): the empty list survives it.
  const sent=require('../electron/token-saver.cjs').compact(context);assert.deepEqual(sent.extendedSessions,[]);assert.ok(!RI.partsFor(sent).includes('extended'),'no extended part when none is on');
  a.configure({scope:'both',sessionKrNxt:true,sessionUsPre:true});wire();({context}=await a.assembleReviewContext({watchScope:a.watchScope(),trigger:'User request'}));
  assert.deepEqual(context.extendedSessions,['Nextrade pre- and after-market','U.S. pre-market']);assert.ok(RI.partsFor(context).includes('extended'));assert.ok(RI.partsFor(require('../electron/token-saver.cjs').compact(context)).includes('extended'));
  a.configure({scope:'us',sessionKrNxt:true,sessionUsPre:false});assert.deepEqual(a.extendedSessions(),[],'a Korean switch does not count for a U.S. account');
  assert.equal(require('../electron/review-context.cjs').classOf('extendedSessions'),'mandatory','never condensed away');
});
