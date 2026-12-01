// Phone control: read-only views of the AI's work (the user, 2026-12-01: "A command that shows any trading agent's
// decision." and "A command that shows any scout run result."; no PIN). /decisions, /decision [n], /scouts and
// /scout [n] [stock]: the allowed user only, ephemeral, nothing changes, no alert. Made-up stocks and texts; no network.
const test=require('node:test'),assert=require('node:assert/strict');const {DatabaseSync}=require('node:sqlite');
const C=require('../electron/phone-commands.cjs');const {PhoneService}=require('../electron/phone-service.cjs');const {PhoneCore}=require('../electron/phone-core.cjs');
const W=require('../electron/phone-worker.cjs');
const allow={application:'100000000000000004',server:'100000000000000002',channel:'100000000000000003',user:'100000000000000001'};
const T0=Date.parse('2026-11-30T05:00:00Z');// 14:00 KST

function app(){const {Automation}=require('../electron/automation.cjs');const {PaperEngine}=require('../electron/paper-engine.cjs');
  const db=new DatabaseSync(':memory:');const a=new Automation(db,new PaperEngine(db,[{symbol:'990001',price:1,name:'F'}],()=>[]),{request:async()=>({})},()=>{});
  const orders=[];a.live={orders:()=>orders,identity:()=>'acct',getState:()=>({})};
  const review=(i,extra={})=>db.prepare('INSERT INTO reviews VALUES(?,?)').run('R'+i,JSON.stringify({id:'R'+i,timestamp:T0+i*60000,trigger:'Scheduled review',model:'claude-opus-5-5',account:a.accountTag(),decision:{action:'Hold',symbol:'',quantity:0,explanation:'Nothing to do.'},...extra}));
  return {a,db,orders,review};}

test('/decisions: the last 10, newest first, one line each: time, trigger, action, stock, quantity; further orders counted',()=>{
  const w=app();for(let i=1;i<=12;i++)w.review(i);
  w.review(13,{trigger:'Price move',decision:{action:'Buy',symbol:'990002',quantity:3,explanation:'x'},orders:[{symbol:'990003'}]});
  w.review(14,{decision:{action:'Buy',symbol:'990004',quantity:1,explanation:'x',withheld:{kind:'reversal',reason:'Re-entry within 30 days.'}}});
  const t=C.decisionsText(w.a);const lines=t.split('\n');
  assert.equal(lines[0],'The last decisions, newest first (/decision n for one in full):');assert.equal(lines.length,11,'ten decisions');
  assert.equal(lines[1],'1. 11-30 14:14 KST · Scheduled review · Buy held back (reversal) 990004 × 1');
  assert.equal(lines[2],'2. 11-30 14:13 KST · Price move · Buy 990002 × 3 (+1 more)');
  assert.equal(lines[3],'3. 11-30 14:12 KST · Scheduled review · Hold');
  assert.equal(C.decisionsText(app().a),'No trading decisions yet.');
});

test('/decision n: one in full: model, the order and its price, the outcome, the explanation cut at whole sentences',()=>{
  const w=app();w.orders.push({id:'O1',limitPrice:12000,status:'Filled'});
  const long=Array.from({length:120},(_,i)=>`Reason number ${i} holds for this fixture.`).join(' ');
  w.review(1,{decision:{action:'Buy',symbol:'990002',quantity:3,explanation:long},orderId:'O1',orderOutcome:{status:'Filled',reason:null}});w.review(2);
  const one=C.decisionText(w.a,undefined);assert.match(one,/^11-30 14:02 KST · Scheduled review · Hold\nModel: claude-opus-5-5\.\nNothing to do\.$/,'default: the latest');
  const two=C.decisionText(w.a,2);assert.ok(two.length<=1900,String(two.length));
  assert.match(two,/^11-30 14:01 KST · Scheduled review · Buy 990002 × 3\nModel: claude-opus-5-5\.\nBuy 3 990002 at ₩12,000\.\nOrder: filled\.\nReason number 0 holds for this fixture\./);
  assert.match(two,/\n…continued on the PC\.$/,'never a silent cut');assert.ok(!/fixture\.\s*Reason number \d+ holds for this fix$/.test(two),'whole sentences');
  for(const n of [0,51,-1,1.5])assert.equal(C.decisionText(w.a,n),'Choose a number from 1 to 50: 1 is the latest.');
  assert.equal(C.decisionText(w.a,5),'There are only 2 to choose from.');
});

test('/scouts and /scout n [stock]: the runs, one run with its targets, one target in full; a stock not in the run is said',()=>{
  const w=app();const scope=w.a.watchScope();
  const plan=(focus,targets)=>({summary:'Breadth improved. Semiconductors led.',cashTargetPct:20,focus,targets,briefAnswers:[],retrospective:'',substitutions:[]});
  w.a.scoutStore.save(scope,plan('Korea',[{symbol:'990011',name:'Fixture Chips',role:'core',targetWeightPct:10,thesis:'Orders recover. Margins widen.',risks:'Memory prices fall.'},{symbol:'NASD:FXTR',name:'Fixture US',role:'tactical',targetWeightPct:null,thesis:'A setup.',risks:'Gap risk.'}]));
  const list=C.scoutsText(w.a).split('\n');assert.equal(list[0],'The last scout runs, newest first (/scout n for one in full):');assert.match(list[1],/^1\. \d\d-\d\d \d\d:\d\d KST · Korea · 2 targets$/);
  const run=C.scoutText(w.a,1);assert.match(run,/· Korea · 2 targets\nCash target: 20%\.\nBreadth improved\. Semiconductors led\.\ncore · 990011 Fixture Chips\ntactical · NASD:FXTR Fixture US\n\/scout n stock for one target in full\.$/);
  const one=C.scoutText(w.a,1,'nasd:fxtr');assert.match(one,/^tactical · NASD:FXTR Fixture US\nFrom the run of .+\.\nHolding period: not stated\.\nA setup\.\nRisks: Gap risk\.$/,'exact code, case aside');
  assert.equal(C.scoutText(w.a,1,'990099'),'That run has no target with that stock code. /scout n lists its targets.');
  assert.equal(C.scoutText(w.a,31),'Choose a number from 1 to 30: 1 is the latest.');assert.equal(C.scoutsText(app().a),'No scout runs yet.');
});

test('review of item 2: a long summary leaves room for the targets; a long thesis for the risks; fields that are not text are not printed',()=>{
  const w=app();const scope=w.a.watchScope();const long=n=>Array.from({length:n},(_,i)=>`Sentence ${i} of the fixture text.`).join(' ');
  const targets=Array.from({length:90},(_,i)=>({symbol:`9900${String(i).padStart(2,'0')}`,name:'Fixture',role:'core',targetWeightPct:2,thesis:long(80),risks:long(30)}));
  w.a.scoutStore.save(scope,{summary:long(100),cashTargetPct:10,focus:'Korea',targets,briefAnswers:[],retrospective:'',substitutions:[]});
  const run=C.scoutText(w.a,1);const lines=run.split('\n');assert.ok(run.length<=1900,String(run.length));
  assert.ok(lines[2].length<=605&&/fixture text\. …$/.test(lines[2]),'the summary: about 600 characters, whole sentences, then …');
  assert.equal(lines[3],'core · 990000 Fixture','the targets follow the summary');assert.match(run,/\nand \d+ more; see the PC\.\n\/scout n stock for one target in full\.$/);
  const one=C.scoutText(w.a,1,'990001');assert.ok(one.length<=1900);const thesis=one.split('\n')[3];assert.ok(thesis.length<=1005&&/ …$/.test(thesis),'the thesis: about 1,000 characters');
  assert.match(one,/\nRisks: Sentence 0 of the fixture text\./,'the risks keep room');assert.match(one,/\n…continued on the PC\.$/);
  // Not text: not printed. An action not the app's own: "?".
  w.review(1,{trigger:{x:1},model:['m'],decision:{action:{kind:'Buy'},symbol:{},quantity:'3',explanation:{a:1},withheld:{kind:{},reason:{}}},orderOutcome:{status:{}},executionNote:{}});
  w.scoutStore=w.a.scoutStore;w.a.scoutStore.save(scope,{summary:{},focus:{f:1},targets:[{symbol:{},role:{},name:[]},{symbol:'990050',role:'core',name:'Fixture'}],briefAnswers:[],retrospective:'',substitutions:[]});
  for(const t of [C.decisionsText(w.a),C.decisionText(w.a,1),C.scoutsText(w.a),C.scoutText(w.a,1)])assert.ok(!/\[object |undefined|null/.test(t),t);
  assert.match(C.decisionText(w.a,1),/· review · \? held back \(held\)\nModel: not recorded\./);assert.match(C.scoutText(w.a,1),/· no focus · 2 targets[\s\S]*\ntarget · \? \ncore · 990050 Fixture|· no focus · 2 targets[\s\S]*\ntarget · \?\ncore · 990050 Fixture/);
  for(const a of ['Buy','Sell','Hold'])assert.ok(C.decisionsText({reviewHistory:()=>[{timestamp:T0,decision:{action:a,symbol:'990002',quantity:1}}]}).includes(a));
});

test('the worker registers the four commands with whole-number options in range; the core checks the options again',()=>{
  const byName=Object.fromEntries(W.COMMANDS.map(c=>[c.name,c]));
  for(const n of ['decisions','decision','scouts','scout'])assert.ok(byName[n],n);
  assert.deepEqual(byName.decision.options,[{type:4,name:'n',description:'How many back: 1 is the latest',required:false,min_value:1,max_value:50}]);
  assert.deepEqual(byName.scout.options.map(o=>[o.type,o.name,o.required]),[[4,'n',false],[3,'stock',false]]);assert.equal(byName.scout.options[0].max_value,30);
  assert.ok(Object.values(byName).every(c=>c.default_member_permissions==='0'),'administrators only, as the others');
  const core=new PhoneCore(new DatabaseSync(':memory:'),{allow});
  assert.deepEqual(core.optionsOf('decision',[{name:'n',value:3}]),{n:3});assert.deepEqual(core.optionsOf('decision',[{name:'n',value:'7'}]),{n:7});assert.deepEqual(core.optionsOf('decision',[]),{});
  assert.equal(core.optionsOf('decision',[{name:'n',value:'x'}]),null);assert.equal(core.optionsOf('decision',[{name:'n',value:{}}]),null);
  assert.deepEqual(core.optionsOf('scout',[{name:'n',value:2},{name:'stock',value:'NASD:FXTR'}]),{n:2,stock:'NASD:FXTR'});assert.equal(core.optionsOf('scout',[{name:'stock',value:'<@1>'}]),null);
});

test('through the listener: answered with no PIN, nothing changes, no alert; Activity says only which view was sent',async()=>{
  const w=app();w.review(1,{decision:{action:'Buy',symbol:'990002',quantity:3,explanation:'A reason with ₩12,000 in it.'}});
  const db=new DatabaseSync(':memory:');let now=Date.now();const sent=[],lines=[],alerts=[];let handlers={};
  const svc=new PhoneService({makeCore:al=>new PhoneCore(db,{allow:al,clock:()=>now}),spawn:()=>({postMessage:m=>sent.push(m),on:(e,fn)=>{handlers[e]=fn;},kill(){}}),clock:()=>now,
    log:(t,b)=>lines.push([t,b]),notify:(t,c)=>alerts.push([t,c]),executor:C.createExecutor({automation:w.a})});svc.start('p','s');
  handlers.message({type:'state',state:'keys-ok',allow});await new Promise(r=>setImmediate(r));let seq=0n;
  const ask=async(command,options=[])=>{now+=7000;handlers.message({type:'interaction',ref:(seq++).toString(16).padStart(24,'0'),interaction:{id:String(((BigInt(now)-1420070400000n)<<22n)|seq),type:2,applicationId:allow.application,serverId:allow.server,channelId:allow.channel,userId:allow.user,command,options}});for(let i=0;i<6;i++)await new Promise(r=>setImmediate(r));return sent.at(-1);};
  const before=JSON.stringify(w.db.prepare('SELECT * FROM reviews').all());
  const d=await ask('decisions');assert.equal(d.kind,'message');assert.match(d.text,/990002 × 3/);
  const one=await ask('decision',[{name:'n',value:1}]);assert.match(one.text,/A reason with ₩12,000 in it\./,'the AI\'s words, amounts included');
  await ask('scouts');await ask('scout');assert.equal(sent.filter(m=>m.kind==='modal'||m.kind==='summary').length,0,'no PIN form, no confirm');
  assert.deepEqual(alerts,[]);assert.equal(JSON.stringify(w.db.prepare('SELECT * FROM reviews').all()),before,'nothing changed');
  assert.deepEqual(lines.map(l=>l[1]),['Decisions listed.','A decision sent.','Scout runs listed.','A scout run sent.'],'no AI text in Activity');
});
