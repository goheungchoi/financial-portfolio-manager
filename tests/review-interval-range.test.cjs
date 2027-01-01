// The review interval range (2026-12-17, the user: "so that I can set the ai review interval more flexibly", then "One
// range for both"): Fixed, or the AI within Normal / Shortest / Longest. Settings saved before behave as before.
const test=require('node:test'),assert=require('node:assert/strict');const {DatabaseSync}=require('node:sqlite');const fs=require('node:fs'),path=require('node:path');
const {ReviewInterval,intervalRange,rangeError}=require('../electron/review-interval.cjs');
const ROOT=path.join(__dirname,'..');const moving={heldMoves:[{symbol:'999001',changePct:-3.4}]};
const at=t=>Date.parse(t);

test('settings saved before the range: normal up to 60, shortest min(5, normal), longest 60, and the same answers as before',()=>{
  assert.deepEqual(intervalRange({autoReviewInterval:true,intervalMinutes:90}),{normal:60,shortest:5,longest:60,shorterBelow:90,legacy:true});
  assert.deepEqual(intervalRange({autoReviewInterval:true,intervalMinutes:3}),{normal:3,shortest:3,longest:60,shorterBelow:3,legacy:true});
  let now=at('2026-10-20T02:36:00Z');const iv=new ReviewInterval(new DatabaseSync(':memory:'),()=>now);const old={autoReviewInterval:true,intervalMinutes:90,eventTolerancePct:3};
  assert.equal(iv.get('a',old).minutes,60,'a saved 90 runs at 60 with auto on, as before');
  assert.equal(iv.set('a',{minutes:61,reason:'Calm'},old).reason,'INVALID_INTERVAL','over 60 refused, as before');
  assert.equal(iv.set('a',{minutes:60,reason:'Calm'},old).reason,'SHORTER_NEEDS_A_MOVING_HOLDING','under the saved 90 is shorter, as before');
  assert.match(iv.set('a',{minutes:4,reason:'Falling'},old,moving).note,/at least 5 minutes/);
  const s=iv.set('a',{minutes:45,reason:'Falling'},old,moving);assert.equal(s.until,'2026-10-20T03:36:00.000Z');
  const l=iv.set('a',{minutes:60,reason:'Calm'},{...old,intervalMinutes:30},{nextOpenAt:now+3600000});assert.equal(l.status,'saved');assert.equal(l.until,undefined,'a longer choice keeps no end before a range is saved');
  assert.equal(iv.get('a',{autoReviewInterval:false,intervalMinutes:90}).minutes,90,'Fixed is the saved number');
});

test('a saved range: inside [shortest, longest]; shorter needs a moving holding and lasts an hour; longer lasts until the next open',()=>{
  let now=at('2026-12-17T01:00:00Z');const iv=new ReviewInterval(new DatabaseSync(':memory:'),()=>now);
  const cfg={autoReviewInterval:true,intervalMinutes:90,intervalShortest:30,intervalLongest:240,eventTolerancePct:3};
  const first=iv.get('a',cfg);assert.equal(first.minutes,90,'normal 90 with auto runs at 90');assert.deepEqual([first.normal,first.shortest,first.longest],[90,30,240]);
  const over=iv.set('a',{minutes:241,reason:'Quiet'},cfg);assert.equal(over.reason,'INVALID_INTERVAL');assert.match(over.note,/30 to 240 minutes/);
  assert.equal(iv.set('a',{minutes:60,reason:'Falling'},cfg).reason,'SHORTER_NEEDS_A_MOVING_HOLDING');
  const under=iv.set('a',{minutes:29,reason:'Falling'},cfg,moving);assert.equal(under.reason,'INVALID_INTERVAL');assert.match(under.note,/30 to 240/);
  const short=iv.set('a',{minutes:30,reason:'Falling 3.4%'},cfg,moving);assert.equal(short.minutes,30);assert.equal(short.until,'2026-12-17T02:00:00.000Z');
  now+=3600000;assert.equal(iv.get('a',cfg).minutes,90,'back to normal after an hour');
  const open=at('2026-12-17T14:30:00Z');const long=iv.set('a',{minutes:240,reason:'Nothing moves'},cfg,{nextOpenAt:open});assert.equal(long.minutes,240);assert.equal(long.until,'2026-12-17T14:30:00.000Z');
  now=open-60000;assert.equal(iv.get('a',cfg).minutes,240);now=open;const back=iv.get('a',cfg);assert.equal(back.minutes,90);assert.match(back.reason,/ended at the market open/);
  assert.equal(iv.set('a',{minutes:120,reason:'Quiet'},cfg,{nextOpenAt:null}).until,new Date(now+24*3600000).toISOString(),'no open found: after 24 hours (review 1, item 4)');
  // Shortest = normal: never shorter; longest = normal: never longer.
  const flat={...cfg,intervalShortest:90,intervalLongest:90};assert.equal(iv.set('a',{minutes:91,reason:'x'},flat).reason,'INVALID_INTERVAL');assert.equal(iv.set('a',{minutes:89,reason:'x'},flat,moving).reason,'INVALID_INTERVAL');
});

test('a choice outside a range saved later applies at once within it',()=>{
  const now=at('2026-12-17T01:00:00Z');const iv=new ReviewInterval(new DatabaseSync(':memory:'),()=>now);
  const cfg={autoReviewInterval:true,intervalMinutes:60,intervalShortest:10,intervalLongest:240,eventTolerancePct:3};
  iv.set('a',{minutes:240,reason:'Quiet'},cfg,{nextOpenAt:now+8*3600000});
  const r=iv.get('a',{...cfg,intervalLongest:120});assert.equal(r.minutes,120);assert.match(r.reason,/kept within your range of 10 to 120 minutes/);
  iv.set('a',{minutes:10,reason:'Falling'},cfg,moving);assert.equal(iv.get('a',{...cfg,intervalShortest:20}).minutes,20);
});

test('the save check: shortest <= normal <= longest within 5 to 1440; a normal under 5 is also the shortest; a readable refusal',()=>{
  const ok=(n,s,l,auto=true)=>rangeError({autoReviewInterval:auto,intervalMinutes:n,intervalShortest:s,intervalLongest:l});
  assert.equal(rangeError({autoReviewInterval:true,intervalMinutes:90,intervalShortest:null,intervalLongest:null}),null,'no range saved');
  for(const [n,s,l] of [[30,5,60],[90,30,240],[60,60,60],[3,3,60],[1440,5,1440]])assert.equal(ok(n,s,l),null,`${s} ${n} ${l}`);
  for(const [n,s,l] of [[30,4,60],[30,31,60],[30,5,29],[3,2,60],[3,5,60],[30,5,1441],[30,5.5,60],[30,null,60]])assert.equal(ok(n,s,l),'INTERVAL_RANGE_INVALID',`${s} ${n} ${l}`);
  assert.equal(ok(1440,5,60,false),null,'Fixed ignores the order of the range it keeps');
  const {Automation}=require('../electron/automation.cjs');const {PaperEngine}=require('../electron/paper-engine.cjs');const db=new DatabaseSync(':memory:');
  const a=new Automation(db,new PaperEngine(db,[{symbol:'990010',price:100,name:'F'}],()=>[]),{request:async()=>({})},()=>{});
  assert.throws(()=>a.configure({autoReviewInterval:true,intervalMinutes:30,intervalShortest:40,intervalLongest:60}),/INTERVAL_RANGE_INVALID/);
  a.configure({autoReviewInterval:true,intervalMinutes:90,intervalShortest:30,intervalLongest:240});assert.equal(a.reviewInterval.get(a.watchScope(),a.config).minutes,90);
  assert.match(fs.readFileSync(path.join(ROOT,'src/RuntimeSettings.tsx'),'utf8'),/INTERVAL_RANGE_INVALID:'Review interval: shortest, normal and longest must be in that order/);
});

test('above 60 minutes: no one-hour cache and no keep-alive; the start token is unchanged until a range is saved',()=>{
  const {Automation}=require('../electron/automation.cjs');const {PaperEngine}=require('../electron/paper-engine.cjs');const db=new DatabaseSync(':memory:');
  const a=new Automation(db,new PaperEngine(db,[{symbol:'990010',price:100,name:'F'}],()=>[]),{request:async()=>({})},()=>{});
  a.configure({scope:'kis',autoReviewInterval:true,intervalMinutes:60,intervalShortest:5,intervalLongest:240});
  a.config.enabled=true;a.sessionArmed=true;a.vendorOf=()=>'anthropic';a.scoutMarkets=()=>['KR'];a.sessionOpen=()=>true;a.slowFactor=()=>1;a.emergencyState=()=>({active:false});
  assert.equal(a.cacheHourFor(Date.now(),'claude-x'),true,'60 minutes: the one-hour cache, as before');
  a.config={...a.config,intervalMinutes:90};assert.equal(a.cacheHourFor(Date.now(),'claude-x'),false,'90 minutes: none');
  const tok=x=>require('../electron/auto-launch.cjs').launchState(x).token;const b=new Automation(new DatabaseSync(':memory:'),new PaperEngine(new DatabaseSync(':memory:'),[{symbol:'990010',price:100,name:'F'}],()=>[]),{request:async()=>({})},()=>{});
  b.live={getState:()=>({environment:'live',policy:{}}),identity:()=>'acct',enabled:false,autoEnabled:false};const before=tok(b);
  b.configure({autoReviewInterval:true,intervalMinutes:30,intervalShortest:5,intervalLongest:60});assert.notEqual(tok(b),before,'a saved range is a setting like any other');
});

test('the next regular open in scope: the next session when one is open, the coming open when closed',()=>{
  const {Automation}=require('../electron/automation.cjs');const {PaperEngine}=require('../electron/paper-engine.cjs');const db=new DatabaseSync(':memory:');
  const a=new Automation(db,new PaperEngine(db,[{symbol:'990010',price:100,name:'F'}],()=>[]),{request:async()=>({})},()=>{});a.configure({scope:'us'});
  // Wednesday 2026-12-16 (UTC-5): 11:00 New York is in session; the next open is Thursday 09:30. Before the open: today's.
  assert.equal(new Date(a.nextRegularOpen(Date.parse('2026-12-16T11:00:00-05:00'))).toISOString(),'2026-12-17T14:30:00.000Z');
  assert.equal(new Date(a.nextRegularOpen(Date.parse('2026-12-16T07:00:00-05:00'))).toISOString(),'2026-12-16T14:30:00.000Z');
});

test('the card: Fixed or the AI within my range, three numbers, the cost line on Claude above 60, details under More',()=>{
  const src=fs.readFileSync(path.join(ROOT,'src/EngineSettings.tsx'),'utf8');
  for(const s of ['<option value="fixed">Fixed</option><option value="auto">AI adjusts it within my range</option>','title="Every"','label="Normal review interval"','label="Shortest review interval"','label="Longest review interval"',
    'Only while a holding is moving, for an hour or until its first review','When little is happening','Used until the AI changes it, and returned to afterwards','Above 60 minutes, reviews lose the hourly cache discount, so each one costs more.',
    'A longer interval ends at the next market open.','Near the daily AI budget, scheduled reviews run at twice the interval, which can pass Longest.','`Now every ${state.reviewInterval.minutes} min. ${state.reviewInterval.reason}`'])assert.ok(src.includes(s),s);
  assert.match(src,/const over=\(auto\?Math\.max\(r\.normal,r\.longest\):config\.intervalMinutes\)>60&&isClaudeModel\(config\.openaiModel\)/);
  assert.match(src,/edit\('intervalMinutes',next\.normal\);edit\('intervalShortest',next\.shortest\);edit\('intervalLongest',next\.longest\)/,'editing one number saves all three');
});

// ---- The range text (the planner's ruling, 2026-12-17): a variant with its own version and fingerprint, mapped to its base
// text in the Claude dry-run gate only, so saving a range never asks for a new dry run.
const RI=require('../electron/review-instructions.cjs'),C=require('../electron/ai-client.cjs');
const RANGE_CTX={reviewInterval:{auto:true,range:true,minutes:90,normal:90,shortest:30,longest:240}},OLD_CTX={reviewInterval:{auto:true,minutes:60,normal:60,shortest:5,longest:60}};
test('no range saved: text, tool, version and fingerprint as before; a range: the range sentence and description, the same parameters',()=>{
  assert.equal(RI.fingerprint(),'1004c642ceabd60d','the pinned base fingerprint is unchanged');
  assert.deepEqual(RI.partsFor(OLD_CTX),['extended','interval']);assert.equal(RI.record(OLD_CTX).version,RI.INSTRUCTIONS_VERSION);assert.equal(RI.record(OLD_CTX).fingerprint,'1004c642ceabd60d');
  const old=RI.setReviewText(RI.partsFor(OLD_CTX)),now=RI.setReviewText(RI.partsFor(RANGE_CTX));assert.ok(old.includes(RI.RANGE_FROM)&&!old.includes(RI.RANGE_TO));
  assert.equal(now,old.replace(RI.RANGE_FROM,RI.RANGE_TO),'only the one sentence differs');assert.doesNotMatch(RI.RANGE_TO,/\d/,'no numbers in the text');
  assert.equal(RI.reviewBlocks(RI.partsFor(RANGE_CTX)).core,RI.REVIEW_CORE.replace(RI.RANGE_FROM,RI.RANGE_TO));
  const r=RI.record(RANGE_CTX);assert.equal(r.version,RI.INSTRUCTIONS_VERSION+' range');assert.notEqual(r.fingerprint,'1004c642ceabd60d');
  const tool=ctx=>C.reviewTools(ctx).find(t=>t.name==='set_review_interval');assert.deepEqual(tool(RANGE_CTX).parameters,tool(OLD_CTX).parameters,'the parameter schema is identical');
  assert.equal(tool(OLD_CTX).description,require('../electron/review-interval.cjs').TOOL.description);assert.match(tool(RANGE_CTX).description,/within the user's range in reviewInterval/);
  assert.deepEqual(C.reviewTools(RANGE_CTX).map(t=>t.name),C.reviewTools(OLD_CTX).map(t=>t.name),'the same tools');
});

function claude(){require('./fixtures/order-book.cjs');const {Automation}=require('../electron/automation.cjs');const {PaperEngine}=require('../electron/paper-engine.cjs');const db=new DatabaseSync(':memory:');
  const a=new Automation(db,new PaperEngine(db,[{symbol:'990010',price:100,name:'F'}],()=>[]),{request:async()=>({})},()=>{});
  a.configure({scope:'kis',provider:'openai',shareKisWithOpenAI:true,shareKisWithAnthropic:true,openaiModel:'gpt-6-sol',reasoningEffort:'medium',anthropicUnlimitedCalls:true,anthropicUnlimitedBudget:true});
  a.providerStatus={aiConnected:true,openaiConnected:true,anthropicConnected:true};return a;}
const dry=fingerprint=>({id:'D',timestamp:Date.now(),model:'claude-opus-5-5',calls:3,costUSD:0.33,account:'KIS live',appVersion:'1.6.13',instructions:{version:'x',fingerprint},answerForm:'enforced'});
test('the dry-run gate: a run with either interval text counts for both, in both directions; nothing else is mapped',()=>{
  const M=require('../electron/ai-models.cjs');M.setClaudeTradingForTests(true);try{
    const base=RI.fingerprint(undefined,{tables:true}),range=RI.fingerprint(undefined,{range:true,tables:true}),orders=RI.fingerprint(undefined,{orders:true,tables:true}),ordersRange=RI.fingerprint(undefined,{orders:true,range:true,tables:true});
    // Saving a range on Claude with a base dry run: Start and an unrelated save pass.
    let a=claude();a.completedClaudeDryRun=()=>dry(base);a.configure({openaiModel:'claude-opus-5-5',claudeTradingConfirmed:true});
    a.configure({autoReviewInterval:true,intervalMinutes:90,intervalShortest:30,intervalLongest:240});a.configure({enabled:true,autoSubmit:true});assert.equal(a.config.enabled,true,'Start');
    a.configure({eventTolerancePct:4});assert.equal(a.config.eventTolerancePct,4,'an unrelated save');assert.ok(a.claudeTradingDryRun());
    // The reverse: a dry run made with the range text counts once the range is gone (and with it).
    a=claude();a.completedClaudeDryRun=()=>dry(range);a.configure({openaiModel:'claude-opus-5-5',claudeTradingConfirmed:true});a.configure({enabled:true,autoSubmit:true});assert.equal(a.config.enabled,true);
    for(const fp of [base,range,orders,ordersRange]){a.completedClaudeDryRun=()=>dry(fp);assert.ok(a.claudeTradingDryRun(),fp);}
    // The range with another real text change (shorts on) is still refused; so is any other fingerprint.
    a.shortFactsInForce=()=>true;for(const fp of [base,range]){a.completedClaudeDryRun=()=>dry(fp);assert.equal(a.claudeTradingDryRun(),null,'shorts on: '+fp);}
    a.completedClaudeDryRun=()=>dry(RI.fingerprint(undefined,{short:true,range:true,tables:true}));assert.ok(a.claudeTradingDryRun(),'a dry run with shorts and the range counts with shorts on');
    a.shortFactsInForce=()=>false;a.completedClaudeDryRun=()=>dry('0123456789abcdef');assert.equal(a.claudeTradingDryRun(),null);
  }finally{M.setClaudeTradingForTests(false);}
});

test('rule 6: a longer choice made overnight ends at the open, so the open\'s review is at the time the normal interval gives, with or without pre-open',()=>{
  const {Automation}=require('../electron/automation.cjs');const {PaperEngine}=require('../electron/paper-engine.cjs');
  for(const closed of ['pre-open','off']){const db=new DatabaseSync(':memory:');const a=new Automation(db,new PaperEngine(db,[{symbol:'990010',price:100,name:'F'}],()=>[]),{request:async()=>({})},()=>{});
    a.configure({scope:'us',autoReviewInterval:true,intervalMinutes:30,intervalShortest:5,intervalLongest:900,closedMarketReviews:closed});
    const real=Date.now;let now=Date.parse('2026-12-16T21:00:00-05:00');Date.now=()=>now;a.reviewInterval.clock=()=>now;try{
      a.config.enabled=true;a.sessionArmed=true;a.restoreClock=()=>{};a.emergencyState=()=>({active:false});a.deferForPendingOrder=()=>null;a.slowFactor=()=>1;
      const open=Date.parse('2026-12-17T09:30:00-05:00');assert.equal(a.nextRegularOpen(now),open);
      // The last review ran at 21:00; the agent then chose 900 minutes (to 12:00, past the 09:30 open).
      a.lastRun=a.lastStart=now;const s=a.reviewInterval.set(a.watchScope(),{minutes:900,reason:'Nothing moves overnight'},a.config,{nextOpenAt:a.nextRegularOpen(now)});assert.equal(s.until,new Date(open).toISOString());
      const pre=open-require('../electron/market-hours.cjs').PRE_OPEN_MS;
      if(closed==='pre-open'){now=pre;a.lastRun=a.lastStart=pre;a.preOpenKey='US:'+open;}
      now=open;const at=a.nextReviewAt();const normal=Math.max(open,(closed==='pre-open'?pre:Date.parse('2026-12-16T21:00:00-05:00'))+30*60000);
      assert.equal(at,normal,`${closed}: one review at the normal interval's time`);assert.equal(a.reviewInterval.get(a.watchScope(),a.config).minutes,30);
      now=open-60000;assert.equal(a.reviewInterval.get(a.watchScope(),a.config).minutes,900,'before the open the longer choice holds');
    }finally{Date.now=real;}}
});

test('the card: turning AI adjusts on from Fixed saves a range around the fixed number; a saved range that fits is kept',()=>{
  const src=fs.readFileSync(path.join(ROOT,'src/EngineSettings.tsx'),'utf8');
  assert.ok(src.includes("onChange={e=>toAuto(e.target.value==='auto')}"));
  assert.ok(src.includes("if(!fits){edit('intervalShortest',Math.min(5,n));edit('intervalLongest',Math.max(60,n));}"));
});

// ---- Review 1 (2026-12-17) fixes.
test('item 1: the save refusal reaches the screen as INTERVAL_RANGE_INVALID through the handler\'s mapping',()=>{
  const {settingsErrorCode}=require('../electron/automation.cjs');assert.equal(settingsErrorCode(new Error('INTERVAL_RANGE_INVALID')),'INTERVAL_RANGE_INVALID');
  assert.equal(settingsErrorCode(new Error('CLAUDE_TRADING_DRY_RUN')),'CLAUDE_TRADING_DRY_RUN');assert.equal(settingsErrorCode(new Error('SOMETHING')),'INVALID_SETTINGS');
  assert.match(fs.readFileSync(path.join(ROOT,'electron/main.cjs'),'utf8'),/ipcMain\.handle\('runtime:configure'[^\n]*catch\(error\)\{return \{ok:false,error:require\('\.\/automation\.cjs'\)\.settingsErrorCode\(error\)\};\}/);
});
test('items 2 and 3: a longer choice under a raised normal ends; a choice above normal with no end ends; a moving choice keeps its hour',()=>{
  let now=at('2026-12-18T01:00:00Z');const iv=new ReviewInterval(new DatabaseSync(':memory:'),()=>now);
  const cfg={autoReviewInterval:true,intervalMinutes:60,intervalShortest:5,intervalLongest:240,eventTolerancePct:3};
  iv.set('a',{minutes:90,reason:'Quiet'},cfg,{nextOpenAt:at('2026-12-21T00:00:00Z')});
  const raised=iv.get('a',{...cfg,intervalMinutes:120});assert.equal(raised.minutes,120,'90 under a raised normal of 120 ends');assert.match(raised.reason,/now longer than the AI's choice/);
  assert.equal(iv.get('a',{...cfg,intervalShortest:100,intervalMinutes:120}).minutes,120,'clamped to a raised Shortest, still under normal: normal');
  // A choice above normal with no end: from the old rules, or equal to a normal the user lowered since.
  const db=new DatabaseSync(':memory:');db.exec('CREATE TABLE review_intervals(scope TEXT PRIMARY KEY,payload TEXT NOT NULL)');db.prepare('INSERT INTO review_intervals VALUES(?,?)').run('a',JSON.stringify({minutes:60,reason:'Calm',updatedAt:1}));
  const old=new ReviewInterval(db,()=>now);assert.equal(old.get('a',{...cfg,intervalMinutes:30,intervalShortest:5,intervalLongest:60}).minutes,30,'60 from the old rules under 5/30/60');
  assert.equal(old.get('a',{autoReviewInterval:true,intervalMinutes:30}).minutes,60,'settings saved before the range: unchanged');
  iv.set('a',{minutes:60,reason:'Same as normal'},cfg);assert.equal(iv.get('a',{...cfg,intervalMinutes:45}).minutes,45,'equal to normal, then normal lowered');
  iv.set('a',{minutes:10,reason:'Falling'},cfg,moving);assert.equal(iv.get('a',{...cfg,intervalMinutes:20}).minutes,10,'a moving choice keeps its hour');now+=3600000;assert.equal(iv.get('a',{...cfg,intervalMinutes:20}).minutes,20);
});
// Review 2 item 2 and review 3: the real tick() and deferForPendingOrder with review stubbed, every 15 seconds; each start is
// compared with the last nextReviewAt before it (markets on "keep", one open session; the scheduled path). The clock is saved
// and restored by the app's own saveClock/restoreClock, so a restart can be replayed on the same database.
const T0=at('2026-12-18T00:30:00Z');
function tickRig({normal=20,shortest=5,longest=480,db=new DatabaseSync(':memory:'),now=T0}={}){
  const {Automation}=require('../electron/automation.cjs');const {PaperEngine}=require('../electron/paper-engine.cjs');
  const a=new Automation(db,new PaperEngine(db,[{symbol:'990010',price:100,name:'F'}],()=>[]),{request:async()=>({})},()=>{});
  a.configure({scope:'paper',autoReviewInterval:true,intervalMinutes:normal,intervalShortest:shortest,intervalLongest:longest,closedMarketReviews:'keep'});
  const rig={a,db,now,starts:[],slow:1,orders:[],hours:null,triggers:[]};a.reviewInterval.clock=()=>rig.now;
  a.config.enabled=true;a.sessionArmed=true;a.keepAliveTick=()=>{};a.sectorTick=()=>{};a.checkAiAlerts=()=>{};a.syncLearning=()=>{};a.learningLastRun=Infinity;
  a.reflections={tick:async()=>{}};a.digest={tick:()=>{}};a.scoutTick=()=>{};a.emergencyState=()=>({active:false,activeMarkets:[]});a.observeEmergency=()=>{};a.lossWaits=()=>{};
  a.marketHours=()=>rig.hours??{open:true,markets:[],preOpen:null,next:null};a.schedulerStatus=()=>({label:'Monitoring'});a.sessionOpen=()=>true;a.slowFactor=()=>rig.slow;
  a.priceTrigger=()=>rig.triggers.includes(rig.now)?{kind:'price',symbol:'990010'}:null;a.pendingOrders=()=>rig.orders;a.severalOpenNow=()=>false;
  a.review=async trigger=>{rig.starts.push(rig.now);a.lastStart=a.lastRun=a.reviewStart=rig.now;a.saveClock();};
  rig.start=()=>{a.lastStart=a.lastRun=a.reviewStart=rig.now;const real=Date.now;Date.now=()=>rig.now;try{a.restoreClock();a.lastStart=a.lastRun=a.reviewStart=rig.now;a.saveClock();}finally{Date.now=real;}};
  rig.choose=(minutes,extra={})=>a.reviewInterval.set(a.watchScope(),{minutes,reason:'x'},a.config,{heldMoves:[{symbol:'990010',changePct:-5}],lastStart:a.reviewStart,...extra});
  rig.run=(minutes,{step=15000,shown=true,at:hook}={})=>{const real=Date.now;Date.now=()=>rig.now;const out=[];try{const end=rig.now+minutes*60000;let predicted=a.nextReviewAt();
    while(rig.now<end){rig.now+=step;const event=hook?.(rig)===true;const n=rig.starts.length;a.tick();if(rig.starts.length>n){if(shown&&!event&&!rig.triggers.includes(rig.now)){const d=rig.now-predicted;assert.ok(d>=0&&d<step,`start ${new Date(rig.now).toISOString()} vs shown ${new Date(predicted).toISOString()}`);}out.push(rig.now);}predicted=a.nextReviewAt();}}finally{Date.now=real;}return out;};
  return rig;}
const mins=t=>(t-T0)/60000;
const ORDER={id:'o1',side:'Buy',quantity:1,symbol:'990010',status:'Pending',market:'KR'};
test('review 3: a shorter choice gives its first review whatever delays it; Home shows the time the tick starts it',()=>{
  // Shorter 90 under 30/240/480: +90, then normal from that start.
  let rig=tickRig({normal:240,shortest:30});rig.start();rig.choose(90);assert.deepEqual(rig.run(400).map(mins),[90,330]);
  // The reviewer's rows, the real order wait (120 min from the last review): 240/90 and 240/30 with the order never filling,
  // 240/90 with it filled at +100 (a fill is an event Home cannot foresee), 60/30 unfilled. The first review comes when the wait ends, still under the choice.
  rig=tickRig({normal:240,shortest:30});rig.start();rig.orders=[ORDER];rig.choose(90);assert.deepEqual(rig.run(130).map(mins),[120]);
  assert.equal(rig.a.reviewInterval.get(rig.a.watchScope(),rig.a.config,{lastStart:rig.a.lastStart}).minutes,240,'its review has run and its hour passed: normal');
  rig=tickRig({normal:240,shortest:5});rig.start();rig.orders=[ORDER];rig.choose(30);assert.deepEqual(rig.run(130).map(mins),[120]);
  rig=tickRig({normal:240,shortest:30});rig.start();rig.orders=[ORDER];rig.choose(90);assert.deepEqual(rig.run(110,{at:r=>{if(r.now===T0+100*60000){r.orders=[];return true;}}}).map(mins),[100]);
  rig=tickRig({normal:60,shortest:5});rig.start();rig.orders=[ORDER];rig.choose(30);assert.deepEqual(rig.run(130).map(mins),[120]);
  // slowFactor up (2) before the review: start + 90 x 2; down again: start + 90.
  rig=tickRig({normal:240,shortest:30});rig.start();rig.choose(90);rig.run(30);rig.slow=2;assert.deepEqual(rig.run(160).map(mins),[180]);
  rig=tickRig({normal:240,shortest:30});rig.slow=2;rig.start();rig.choose(90);rig.run(30);rig.slow=1;assert.deepEqual(rig.run(70).map(mins),[90]);
  // A price review at +10 under choice 90: it is a review started since; the hour mark (+60) then ends the choice, so the
  // next scheduled review is that start + normal (+250), shown as such.
  rig=tickRig({normal:240,shortest:30});rig.start();rig.choose(90);rig.triggers=[T0+10*60000];assert.deepEqual(rig.run(260).map(mins),[10,250]);
  // Longer choices unchanged: ending at an open 10 minutes on gives +20, +40.
  rig=tickRig();rig.start();rig.choose(240,{nextOpenAt:rig.now+600000});assert.deepEqual(rig.run(45).map(mins),[20,40]);
});
test('review 3: a restart keeps the choice until its review',()=>{
  const db=new DatabaseSync(':memory:');let rig=tickRig({normal:240,shortest:30,db});rig.start();rig.choose(90);rig.run(70);assert.deepEqual(rig.starts,[]);
  const again=tickRig({normal:240,shortest:30,db,now:rig.now});assert.equal(again.a.reviewInterval.get(again.a.watchScope(),again.a.config,{lastStart:0}).minutes,90,'stored');
  assert.deepEqual(again.run(30).map(mins),[90],'restored clock (start T0) + 90; the hour has passed but no review has');
});
test('review 3: overnight with "off" and "pre-open", the choice gives no extra review against the normal interval',()=>{
  const PRE=require('../electron/market-hours.cjs').PRE_OPEN_MS;
  for(const mode of ['off','pre-open']){const runs=[];for(const choose of [false,true]){
    const rig=tickRig({normal:240,shortest:30});rig.a.config.closedMarketReviews=mode;rig.start();if(choose)rig.choose(90);
    const close=T0+30*60000,open=T0+16*3600000;
    const hook=r=>{const shut=r.now>=close&&r.now<open;r.hours=shut?{open:false,markets:[],next:{market:'KR',at:open},preOpen:r.now>=open-PRE?{key:'KR:'+open}:null}:null;};
    runs.push(rig.run(16*60+300,{shown:false,at:hook}).map(mins));}
    assert.deepEqual(runs[1],runs[0],mode);}
});
test('review 3: the end rule, the until shown and the reasons',()=>{
  let now=at('2026-12-18T01:00:00Z');const iv=new ReviewInterval(new DatabaseSync(':memory:'),()=>now);const cfg={autoReviewInterval:true,intervalMinutes:240,intervalShortest:30,intervalLongest:480,eventTolerancePct:3};
  const set=iv.set('a',{minutes:90,reason:'Falling'},cfg,{...moving,lastStart:now-1000});assert.equal(set.until,new Date(now+3600000).toISOString(),'the hour mark, set takes no slowFactor');
  const t=now;now+=61*60000;let g=iv.get('a',cfg,{lastStart:t-1000});assert.equal(g.minutes,90,'past the hour, no review since: kept');assert.equal(g.until,undefined,'until left out past the mark');
  now+=30*60000;g=iv.get('a',cfg,{lastStart:now-5000});assert.equal(g.minutes,240);assert.match(g.reason,/ended after its review/);
  iv.set('a',{minutes:90,reason:'Falling'},cfg,moving);const t2=now;now+=10*60000;assert.equal(iv.get('a',cfg,{lastStart:now}).minutes,90,'a review inside the hour: kept to the mark');
  now=t2+3600000;g=iv.get('a',cfg,{lastStart:t2+10*60000});assert.equal(g.minutes,240);assert.match(g.reason,/ended after an hour/);
  iv.set('a',{minutes:90,reason:'Falling'},cfg,moving);now+=3600000;assert.equal(iv.get('a',cfg).minutes,240,'no lastStart given: the hour alone');
  const old=new ReviewInterval(new DatabaseSync(':memory:'),()=>now);old.set('a',{minutes:10,reason:'Falling'},{autoReviewInterval:true,intervalMinutes:30,eventTolerancePct:3},moving);now+=3600000;
  assert.equal(old.get('a',{autoReviewInterval:true,intervalMinutes:30},{lastStart:0}).minutes,30,'old settings: the hour, whatever the reviews');
  iv.set('a',{minutes:300,reason:'Quiet'},cfg,{nextOpenAt:null});now+=24*3600000;assert.match(iv.get('a',cfg).reason,/^The longer interval ended after 24 hours/);
  iv.set('a',{minutes:300,reason:'Quiet'},cfg,{nextOpenAt:now+3600000});now+=3600000;assert.match(iv.get('a',cfg).reason,/^The longer interval ended at the market open/);
});
test('review 3: the four range fingerprints, pinned here and in the spec',()=>{
  const pins={range:'cb618ac5ee97150a','orders+range':'1fb79fab38b13ff9','short+range':'c7bec4040c0db288','orders+short+range':'e89b9deff72c12cc'};
  const got={range:RI.fingerprint(undefined,{range:true}),'orders+range':RI.fingerprint(undefined,{orders:true,range:true}),'short+range':RI.fingerprint(undefined,{short:true,range:true}),'orders+short+range':RI.fingerprint(undefined,{orders:true,short:true,range:true})};
  assert.deepEqual(got,pins);assert.equal(RI.fingerprint(),'1004c642ceabd60d','base unmoved');
  const spec=fs.readFileSync(path.join(ROOT,'docs/spec/3-ai.md'),'utf8');for(const v of Object.values(pins))assert.ok(spec.includes(v),'spec lists '+v);
});
test('item 6: settings saved before the range give the review context exactly as before; item 7: the proposed set has no range',()=>{
  const iv=new ReviewInterval(new DatabaseSync(':memory:'),()=>1);const g=iv.get('a',{autoReviewInterval:true,intervalMinutes:90});
  assert.deepEqual(Object.keys(g),['auto','minutes','reason','updatedAt'],'no normal, shortest, longest or range');
  const ranged=iv.get('a',{autoReviewInterval:true,intervalMinutes:90,intervalShortest:30,intervalLongest:240});assert.equal(ranged.range,true);assert.equal(ranged.normal,90);
  const p=RI.record(RANGE_CTX,'proposed');assert.equal(p.version,RI.setOf('proposed').version);assert.equal(p.fingerprint,RI.fingerprint('proposed'));assert.ok(!p.parts.includes('interval-range'));
  assert.ok(RI.record(RANGE_CTX).parts.includes('interval-range'));
});

test('review 4: a review that set a shorter choice and then failed does not end it; the schedule still counts from the failure',async()=>{
  const {Automation}=require('../electron/automation.cjs');const {PaperEngine}=require('../electron/paper-engine.cjs');const {LiveEngine}=require('../electron/live-engine.cjs');
  const db=new DatabaseSync(':memory:');const paper=new PaperEngine(db,[{symbol:'005930',price:100,name:'Fixture'}],()=>[]);
  const snapshot={accountKey:'acct',environment:'mock',reportedTotal:10000000,cash:5000000,holdings:[{symbol:'005930',name:'Fixture',quantity:10,cost:200000,price:217000}]};
  const live=new LiveEngine(db,{request:async()=>({balance:snapshot,quotes:[{symbol:'005930',price:217000,retrievedAt:Date.now()}],marketSession:{open:true,status:'open'}})},()=>({status:'connected',snapshot}));
  let calls=0;const provider={request:async()=>{if(++calls===1)return {toolCalls:[{name:'set_review_interval',callId:'i1',args:{minutes:90,reason:'A holding is falling'}}],continuation:[],usage:{inputTokens:1,outputTokens:1},provider:'openai'};await new Promise(r=>setTimeout(r,5));throw new Error('provider down');}};
  const a=new Automation(db,paper,provider,()=>{});a.live=live;a.providerStatus.aiConnected=true;a.evidence={get:async()=>({})};a.series={closes:()=>null,ensure:async()=>{}};
  a.marketQuotes=()=>[{symbol:'005930',price:217000,timestamp:Date.now(),retrievedAt:Date.now()}];
  a.configure({scope:'kis',provider:'openai',shareKisWithOpenAI:true,openaiModel:'gpt-6-sol',reasoningEffort:'low',autoReviewInterval:true,intervalMinutes:240,intervalShortest:30,intervalLongest:480});
  a.heldMoves=()=>[{symbol:'005930',changePct:-5}];
  await a.review('User request').catch(()=>{});
  assert.ok(calls>=2,'the tool was called, then the provider failed');
  const stored=JSON.parse(db.prepare('SELECT payload FROM review_intervals').get().payload);assert.equal(stored.minutes,90,'the choice was saved');
  assert.ok(a.lastStart>stored.updatedAt,'lastStart is the failure time, after the choice (the schedule as before)');
  assert.ok(a.reviewStart<stored.updatedAt,'reviewStart is the real start, before the choice');
  a.reviewInterval.clock=()=>stored.updatedAt+61*60000;
  assert.equal(a.reviewInterval.get(a.watchScope(),a.config,{lastStart:a.reviewStart}).minutes,90,'past the hour, its own review does not end it');
  assert.equal(a.reviewInterval.get(a.watchScope(),a.config,{lastStart:a.lastStart}).minutes,240,'(what lastStart would have done)');
  // Saved and restored with the clock; an old saved clock without it gives lastStart.
  a.clockScope=a.watchScope();a.saveClock();const saved=JSON.parse(db.prepare('SELECT payload FROM review_clock').get().payload);assert.equal(saved.reviewStart,a.reviewStart);
  const b=new Automation(db,paper,provider,()=>{});b.live=live;b.configure({scope:'kis'});b.restoreClock();assert.equal(b.reviewStart,a.reviewStart);
  db.prepare('UPDATE review_clock SET payload=?').run(JSON.stringify({lastRun:saved.lastRun,lastStart:saved.lastStart}));const c=new Automation(db,paper,provider,()=>{});c.live=live;c.configure({scope:'kis'});c.restoreClock();assert.equal(c.reviewStart,saved.lastStart);
});
test('review 4: the wait for a review only while the choice is under the current normal',()=>{
  let now=at('2026-12-18T01:00:00Z');const iv=new ReviewInterval(new DatabaseSync(':memory:'),()=>now);const cfg={autoReviewInterval:true,intervalMinutes:240,intervalShortest:30,intervalLongest:480,eventTolerancePct:3};
  iv.set('a',{minutes:90,reason:'Falling'},cfg,{...moving,lastStart:now-1000});const t=now;now+=61*60000;
  assert.equal(iv.get('a',cfg,{lastStart:t-1000}).minutes,90,'under 240: waits for its review');
  assert.equal(iv.get('a',{...cfg,intervalMinutes:60},{lastStart:t-1000}).minutes,60,'Normal lowered to 60: ends at the hour mark');
});
