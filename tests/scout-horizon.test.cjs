// Item 8 stage (a) (the user, 2026-12-01: "no let the scout agent decide them. The app takes its output and process it."):
// the scout states its own holding period per target (horizonDays) and its own groups (horizonGroups, horizonGroup); the
// app checks them field by field and never fails a run on them; its own text cuts are noted; the instruction text says
// what each field is and each field's length; only the scout's version changes. Made-up stocks and texts; no network.
const test=require('node:test'),assert=require('node:assert/strict');
const S=require('../electron/scout.cjs'),A=require('../electron/anthropic-client.cjs'),RI=require('../electron/review-instructions.cjs');
const t=(symbol,extra={})=>({symbol,name:'F'+symbol,role:'hold',targetWeightPct:5,thesis:'T.',risks:'R.',horizonDays:60,horizonGroup:'Core',...extra});
const full=(extra={})=>({summary:'S.',cashTargetPct:30,focus:'F.',targets:[t('990001'),t('NASD:FXTA',{horizonDays:10,horizonGroup:'Swing'})],horizonGroups:[{name:'Core',plannedPct:40},{name:'Swing',plannedPct:20}],briefAnswers:[],retrospective:'',substitutions:[],...extra});

test('the schema: every object lists all its properties as required with no others (OpenAI strict); the bounds are not in it',()=>{
  const walk=(node,where)=>{if(!node||typeof node!=='object')return;if(node.type==='object'){assert.deepEqual([...node.required].sort(),Object.keys(node.properties).sort(),where);assert.equal(node.additionalProperties,false,where);for(const [k,v] of Object.entries(node.properties))walk(v,`${where}.${k}`);}
    if(node.type==='array')walk(node.items,`${where}[]`);};walk(S.SCHEMA,'plan');
  const s=JSON.stringify(S.SCHEMA);for(const k of ['minimum','maximum','maxLength','maxItems'])assert.ok(!s.includes(`"${k}"`),k);
  assert.deepEqual(S.SCHEMA.properties.targets.items.properties.horizonDays,{type:['integer','null']});assert.deepEqual(S.SCHEMA.properties.horizonGroups.items.required,['name','plannedPct']);
});

test('validatePlan keeps the stated fields, and turns a missing, wrong-typed, out-of-range or unlisted one into null with a note; it never throws on them',()=>{
  const ok=[];const p=S.validatePlan(full(),ok);assert.deepEqual(p.targets.map(x=>[x.horizonDays,x.horizonGroup]),[[60,'Core'],[10,'Swing']]);assert.deepEqual(p.horizonGroups,[{name:'Core',plannedPct:40},{name:'Swing',plannedPct:20}]);assert.deepEqual(ok,[]);
  // Missing altogether (an older form, or the text form leaving them out): the plan is stored, the rest intact.
  const k=[];const bare=S.validatePlan({summary:'S.',cashTargetPct:30,focus:'F.',targets:[{symbol:'990001',name:'F',role:'hold',targetWeightPct:5,thesis:'T.',risks:'R.'}]},k);
  assert.deepEqual([bare.targets[0].horizonDays,bare.targets[0].horizonGroup,'horizonGroups' in bare],[null,null,false]);assert.equal(bare.targets[0].thesis,'T.');
  assert.deepEqual(k.map(x=>[x.kind,x.reason]),[['horizon','horizonGroups not stated'],['horizon','horizonDays not stated'],['horizon','horizonGroup not stated']]);
  // Wrong types and out of range.
  const w=[];const bad=S.validatePlan(full({horizonGroups:[{name:'Core',plannedPct:'40'},{name:'core',plannedPct:10},{name:'X'.repeat(25),plannedPct:5},{name:'A',plannedPct:1},{name:'B',plannedPct:1},{name:'C',plannedPct:1},{name:'D',plannedPct:1},{name:'E',plannedPct:1},{name:'F',plannedPct:1}],
    targets:[t('990001',{horizonDays:'60'}),t('990002',{horizonDays:0,horizonGroup:'Nowhere'}),t('990003',{horizonDays:1.5,horizonGroup:7}),t('990004',{horizonDays:3651})]}),w);
  assert.deepEqual(bad.horizonGroups.map(g=>[g.name,g.plannedPct]),[['Core',null],['A',1],['B',1],['C',1],['D',1],['E',1]],'at most 6, names unique case aside and up to 24 characters');
  assert.ok(bad.targets.every(x=>x.horizonDays===null));assert.deepEqual(bad.targets.map(x=>x.horizonGroup),['Core',null,null,'Core']);
  const reasons=w.map(x=>x.reason);for(const r of ['horizon group "Core" plannedPct not a percent','horizon group "core" listed twice','a horizon group without a usable name','over 6 horizon groups','horizonDays out of range','group not in horizonGroups'])assert.ok(reasons.includes(r),r);
  assert.ok(w.every(x=>x.kind),'notes, not targets left out');assert.equal(S.skippedLine(w),null);
  // Shares adding past 100 with cash: kept as written, marked, never rescaled.
  const over=S.validatePlan(full({horizonGroups:[{name:'Core',plannedPct:60},{name:'Swing',plannedPct:20}]}));assert.equal(over.sharesOver100,true);assert.deepEqual(over.horizonGroups.map(g=>g.plannedPct),[60,20]);
});

test('the app\'s cuts are noted with the lengths, and the run logs them on their own lines, apart from the targets left out',async()=>{
  const k=[];const p=S.validatePlan(full({summary:'A sentence. '.repeat(100),focus:'Watch. '.repeat(80),targets:[t('990001',{thesis:'Why. '.repeat(100)})]}),k);
  const cuts=k.filter(x=>x.kind==='cut').map(x=>x.reason);assert.ok(cuts.some(r=>/^summary cut from 1199 to \d+ characters$/.test(r)),cuts.join('|'));assert.ok(cuts.some(r=>/^focus cut from \d+ to \d+ characters$/.test(r)));
  assert.ok(cuts.some(r=>/^990001 thesis cut from 499 to \d+ characters$/.test(r)));assert.ok(p.summary.length<=900);
  const lines=[];await S.acceptPlan({plan:p,skippedTargets:[...k,{symbol:'BAD',reason:'not a symbol'},{symbol:'990009',reason:'horizonDays not stated',kind:'horizon'}]},{log:(kind,title,body)=>lines.push([title,body])});
  assert.deepEqual(lines.map(l=>l[0]),['Scout targets left out','Scout text cut','Scout horizon fields not stated']);assert.match(lines[0][1],/^1 target left out: 1 not a symbol/);assert.match(lines[2][1],/990009 horizonDays not stated/);
});

test('Claude, the enforced form and the text form the fallback uses: an answer without the fields, with some, or with wrong types is stored, never fails the run',async()=>{
  const KEY='sk-ant-fixture-horizon-key-00000',OPTS={openaiModel:'claude-opus-5-5',reasoningEffort:'medium'};
  const reply=content=>({id:'msg',type:'message',role:'assistant',model:'claude-opus-5-5',content:[{type:'thinking',thinking:'',signature:'sig'},{type:'text',text:content}],stop_reason:'end_turn',stop_details:null,usage:{input_tokens:1000,output_tokens:200,service_tier:'standard'},input_transformations:[]});
  const GRAMMAR={status:400,body:{type:'error',error:{type:'invalid_request_error',message:'The compiled grammar is too large, which would cause performance issues.'},request_id:'req_fixture_grammar'}};
  const transport=(...replies)=>{const fn=async()=>{const r=replies.length>1?replies.shift():replies[0];return new Response(JSON.stringify(r.status?r.body:r),{status:r.status??200,headers:{'content-type':'application/json','request-id':'req_fixture_1'}});};return fn;};
  const answers={none:{summary:'S.',cashTargetPct:30,focus:'F.',targets:[{symbol:'990001',name:'F',role:'hold',targetWeightPct:5,thesis:'T.',risks:'R.'}],briefAnswers:[],retrospective:'',substitutions:[]},
    some:{...full(),targets:[t('990001'),{symbol:'990002',name:'F',role:'hold',targetWeightPct:5,thesis:'T.',risks:'R.'}]},
    wrong:{...full(),horizonGroups:'Core',targets:[t('990001',{horizonDays:'sixty',horizonGroup:{x:1}})]}};
  for(const [name,answer] of Object.entries(answers))for(const form of ['enforced','text']){
    const tr=form==='enforced'?transport(reply(JSON.stringify(answer))):transport(GRAMMAR,reply(JSON.stringify(answer)));
    const r=await new A.AnthropicClient(KEY,tr).scout({brief:'x'},OPTS);assert.ok(r.plan,`${name} ${form}`);assert.equal(r.plan.targets[0].symbol,'990001');assert.equal(r.plan.summary,'S.');
    if(form==='text')assert.equal(r.formFallback,true);assert.ok(r.skippedTargets.some(x=>x.kind==='horizon')||name==='some',`${name} ${form}: noted`);}
});

test('a carried target keeps its group only if the plan in force lists it; its period travels with it',()=>{
  const prevAt=Date.parse('2026-12-01T00:00:00Z');const previous={timestamp:prevAt,plan:{targets:[t('990001',{horizonDays:365,horizonGroup:'Long'}),t('NASD:FXTA',{horizonDays:10,horizonGroup:'Swing'})]}};
  const plan=S.carryForward({...full(),targets:[t('990005',{role:'candidate'})]},previous,['US'],prevAt+3600000,{held:['990001']});
  const byS=Object.fromEntries(plan.targets.map(x=>[x.symbol,x]));assert.deepEqual([byS['990001'].horizonDays,byS['990001'].horizonGroup],[365,null],'"Long" is not in the plan in force: not stated');
  assert.deepEqual([byS['NASD:FXTA'].horizonDays,byS['NASD:FXTA'].horizonGroup],[10,'Swing'],'"Swing" is listed: kept');
});

test('the instruction text says what each field is and its length, in both cores; only the scout\'s version changes',()=>{
  const cur=RI.scoutText([]),prop=RI.SETS.proposed.scoutCore;
  for(const s of ['horizonDays is how many days from now you plan to hold the target, or null when you do not plan a period.',"horizonGroups lists your own groups of targets by holding period, at most six: each has a short name of your choosing (at most 24 characters) and plannedPct, the share of the whole account's total equity that you intend for it (every market in the plan, not only the markets this run studied), or null. Cash is cashTargetPct, not a group.",
    'horizonGroup is the name of the group in horizonGroups that the target belongs to, or null.',"A target's name is at most about 60 characters, its thesis at most about 400 and its risks at most about 300; longer text is cut.",'at most about 900 characters','at most about 400 characters each','at most about 500 characters'])
    {assert.ok(cur.includes(s),'current: '+s.slice(0,40));assert.ok(prop.includes(s),'proposed: '+s.slice(0,40));}
  assert.equal(RI.SCOUT_INSTRUCTIONS_VERSION,'scout 2026-12-01b');assert.equal(RI.INSTRUCTIONS_VERSION,'review 2026-11-25.5');assert.equal(RI.fingerprint(),'1004c642ceabd60d');assert.equal(RI.fingerprint('proposed'),'4125be8df9bf2e10');
  const C=require('../electron/phone-commands.cjs');const a={watchScope:()=>'kis',scoutStore:{recent:()=>[{timestamp:Date.parse('2026-12-01T00:00:00Z'),plan:S.validatePlan(full())}]}};
  assert.match(C.scoutText(a,1),/hold · 990001 F990001 · 60 days · Core/);assert.match(C.scoutText(a,1,'990001'),/\nHolding period: 60 days · Core\.\n/);
});
