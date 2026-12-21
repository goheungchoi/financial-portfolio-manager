// Review at the open for waiting decisions (design 2026-12-21-open-review): a Buy or Sell decided while its market was closed is
// decided again about a minute after that market opens, once per market and open, and Home's next review time shows it. The
// real tick and the real market hours; review is stubbed (a review can keep a decision for a closed market, as the real one does).
const test=require('node:test');const assert=require('node:assert/strict');const {DatabaseSync}=require('node:sqlite');
const at=s=>Date.parse(s);const PRE=require('../electron/market-hours.cjs').PRE_OPEN_MS;const OPEN='Market open · waiting decisions';
function rig({scope,mode='pre-open',start,normal=60,ext=null,environment='mock',db=new DatabaseSync(':memory:'),fresh=true}){
  const {Automation}=require('../electron/automation.cjs');const {PaperEngine}=require('../electron/paper-engine.cjs');
  const a=new Automation(db,new PaperEngine(db,[{symbol:'990010',price:100,name:'F'}],()=>[]),{request:async()=>({})},()=>{});
  a.config={...a.config,scope,closedMarketReviews:mode,autoReviewInterval:false,intervalMinutes:normal,enabled:true,...(ext===true?{sessionKrNxt:true,sessionUsPre:true,sessionUsAfter:true,sessionUsDaytime:true}:ext??{})};a.sessionArmed=true;a.live={getConnection:()=>({snapshot:{environment}})};
  const r={a,db,now:start,starts:[],keep:[],quoted:new Map(),logs:[]};a.watchScope=()=>scope+':acct';a.log=(id,kind,title,body)=>r.logs.push([title,body]);
  a.keepAliveTick=()=>{};a.sectorTick=()=>{};a.checkAiAlerts=()=>{};a.syncLearning=()=>{};a.learningLastRun=Infinity;a.reflections={tick:async()=>{}};a.digest={tick:()=>{}};a.scoutTick=()=>{};
  r.emergency=false;a.emergencyState=()=>({active:r.emergency,activeMarkets:r.emergency?['KR']:[]});a.observeEmergency=()=>{};a.lossWaits=()=>{};a.schedulerStatus=()=>({label:'Monitoring'});a.lastDeskCheck=Infinity;a.lastScheduleObservation=Infinity;
  a.priceTrigger=()=>null;a.slowFactor=()=>1;a.pendingOrders=()=>[];a.severalOpenNow=()=>false;a.applyFillBaselines=()=>{};a.trialRunning=()=>false;a.newsEvents={pending:()=>[]};
  // Quotes: each symbol quoted now (fresh) or at the time set in r.quoted.
  const quotes=()=>[...new Set(a.pending.waiting(a.watchScope()).map(p=>p.symbol))].map(symbol=>({symbol,price:10,receivedAt:r.quoted.has(symbol)?(r.now>=r.quoted.get(symbol)?r.quoted.get(symbol):0):fresh?r.now:0}));a.marketQuotes=quotes;a.usQuotes=[];a.liveQuotes=quotes;
  a.pending.clock=()=>r.now;
  const real=Date.now;Date.now=()=>r.now;try{a.restoreClock();if(!(a.lastRun>0)){a.lastStart=a.lastRun=a.reviewStart=r.now;a.reviewSessionKey=a.sessionKey(r.now);a.saveClock();}}finally{Date.now=real;}
  // A review keeps the decisions in r.keep[trigger] (symbol and action) when their market is closed, as record() does.
  a.review=async trigger=>{r.starts.push([trigger,r.now]);a.lastStart=a.lastRun=a.reviewStart=r.now;a.reviewSessionKey=a.sessionKey(r.now);a.saveClock();
    for(const [symbol,action] of r.keep.filter(k=>k[2]===trigger)){const market=/:/.test(symbol)?'US':'KR';a.pending.record(a.watchScope(),{decision:{action,symbol,quantity:1,explanation:'x'},marketOpen:m=>m!==market?true:a.sessionOpen(m,r.now)});}};
  r.wait=(symbol,action='Buy',createdAt=r.now)=>{const p=a.pending.record(a.watchScope(),{decision:{action,symbol,quantity:1,explanation:'x'},marketOpen:()=>false});a.pending.save({...p,createdAt});return p;};
  r.run=(hours,{step=60000,until}={})=>{const real=Date.now;Date.now=()=>r.now;const shown=[];try{const end=r.now+hours*3600000;
    while(r.now<end&&!(until&&r.starts.length>=until)){a.tick();if(until&&r.starts.length>=until)break;shown.push([r.now,a.nextReviewAt()]);r.now+=step;}}finally{Date.now=real;}
    for(const [t,s] of shown){const next=r.starts.find(([,x])=>x>t);if(!next)continue;assert.ok(s<=next[1]&&next[1]-s<step,`at ${new Date(t).toISOString()} Home shows ${new Date(s).toISOString()}; the ${next[0]} starts ${new Date(next[1]).toISOString()}`);}
    return r.starts.map(([k,t])=>[k,new Date(t).toISOString()]);};
  return r;}
const iso=t=>new Date(t).toISOString();
// 2026-12-17 is a Thursday. Korea 09:00-15:30 KST (00:00-06:30Z); the U.S. 09:30-16:00 New York (14:30-21:00Z).
test('Korea: a buy decided in the pre-open review is decided again a minute after the open, once',()=>{
  const r=rig({scope:'kis',start:at('2026-12-17T23:30:00Z')});r.keep.push(['990010','Buy','Pre-open review']);
  assert.deepEqual(r.run(2.5,{until:3}),[['Pre-open review',iso(at('2026-12-18T00:00:00Z')-PRE)],[OPEN,'2026-12-18T00:01:00.000Z'],['Scheduled review','2026-12-18T01:01:00.000Z']]);
  assert.deepEqual(r.logs.filter(l=>l[0]===OPEN).map(l=>l[1]),['The Korean market is open: Buy 1 990010 was decided while it was closed; a review starts for it now.']);
  assert.equal(JSON.parse(r.db.prepare('SELECT payload FROM review_clock').get().payload).openKeys.KR,'KR:'+at('2026-12-18T00:00:00Z'));
});
test('the U.S.: the pre-open review, then the review a minute after the open; nothing without a waiting decision',()=>{
  const r=rig({scope:'us',start:at('2026-12-18T14:00:00Z')});r.keep.push(['NASD:TEST','Sell','Pre-open review']);
  assert.deepEqual(r.run(2,{until:3}),[['Pre-open review',iso(at('2026-12-18T14:30:00Z')-PRE)],[OPEN,'2026-12-18T14:31:00.000Z'],['Scheduled review','2026-12-18T15:31:00.000Z']]);
  const none=rig({scope:'us',start:at('2026-12-18T14:00:00Z')});
  assert.deepEqual(none.run(2,{until:2}),[['Pre-open review',iso(at('2026-12-18T14:30:00Z')-PRE)],['Scheduled review',iso(at('2026-12-18T14:30:00Z')-PRE+3600000)]]);
});
test('both markets: a Korean decision made in U.S. hours and a U.S. one made in Korean hours, one review at each open',()=>{
  const r=rig({scope:'both',start:at('2026-12-17T20:00:00Z'),normal:1440});r.wait('990010','Buy',r.now);
  const got=r.run(20,{step:300000,until:3});
  assert.deepEqual(got.slice(0,2),[['Pre-open review',iso(at('2026-12-18T00:00:00Z')-PRE)],[OPEN,'2026-12-18T00:05:00.000Z']]);
  // In Korean hours a U.S. decision is kept; the U.S. open review follows its pre-open review.
  const u=rig({scope:'both',start:at('2026-12-18T02:00:00Z'),normal:1440});u.wait('NASD:TEST','Buy',u.now);
  assert.deepEqual(u.run(14,{step:300000,until:2}),[['Pre-open review',iso(at('2026-12-18T14:30:00Z')-PRE)],[OPEN,'2026-12-18T14:35:00.000Z']]);
});
test('started after the open with a decision waiting: the review runs at once; after it, not again on a restart',()=>{
  const db=new DatabaseSync(':memory:');const r=rig({scope:'kis',start:at('2026-12-17T23:00:00Z'),db});r.wait('990010');
  r.now=at('2026-12-18T00:30:00Z');assert.deepEqual(r.run(0.1,{until:1}),[[OPEN,'2026-12-18T00:30:00.000Z']]);
  const again=rig({scope:'kis',start:at('2026-12-18T00:40:00Z'),db});assert.equal(again.a.openKeys.KR,'KR:'+at('2026-12-18T00:00:00Z'));
  assert.deepEqual(again.run(1,{until:1}),[['Scheduled review','2026-12-18T01:30:00.000Z']]);
});
test('a scope keeps its own key; a decision made after the open waits for the next one',()=>{
  const db=new DatabaseSync(':memory:');const r=rig({scope:'kis',start:at('2026-12-17T23:00:00Z'),db});r.wait('990010');r.now=at('2026-12-18T00:10:00Z');r.run(0.1,{until:1});
  const us=rig({scope:'us',start:at('2026-12-18T00:20:00Z'),db});assert.deepEqual(us.a.openKeys,{});
  // A Korean row created after Thursday's close is not that open's: Friday's open (09:00 KST) takes it.
  const late=rig({scope:'kis',start:at('2026-12-17T06:40:00Z'),normal:1440});late.wait('990010','Buy',at('2026-12-17T06:40:00Z'));
  assert.deepEqual(late.run(19,{step:300000,until:2}),[['Pre-open review',iso(at('2026-12-18T00:00:00Z')-PRE)],[OPEN,'2026-12-18T00:05:00.000Z']]);
});
test('a loss-limit response and a running review come first; the quote wait',()=>{
  const e=rig({scope:'kis',start:at('2026-12-17T23:50:00Z')});e.wait('990010');e.emergency=true;
  assert.deepEqual(e.run(0.3,{until:1}).map(x=>x[0]),['Emergency loss response']);
  const b=rig({scope:'kis',start:at('2026-12-17T23:55:00Z'),mode:'off'});b.wait('990010');b.a.busy=true;b.run(0.1);assert.equal(b.starts.length,0);b.a.busy=false;
  assert.deepEqual(b.run(0.1,{until:1}),[[OPEN,iso(at('2026-12-18T00:01:00Z'))]]);
  // No quote from after the open: it waits up to 5 minutes more; a quote at 09:03 starts it then.
  const q=rig({scope:'kis',start:at('2026-12-17T23:55:00Z'),mode:'off',fresh:false});q.wait('990010');
  const real=Date.now;Date.now=()=>q.now;let shown;try{q.now=at('2026-12-18T00:00:30Z');shown=q.a.nextReviewAt();}finally{Date.now=real;}assert.equal(shown,at('2026-12-18T00:01:00Z'));
  q.now=at('2026-12-17T23:55:00Z');const all=rig({scope:'kis',start:at('2026-12-17T23:55:00Z'),mode:'off',fresh:false});all.wait('990010');
  const ticks=(r,until)=>{const real=Date.now;Date.now=()=>r.now;try{while(r.now<until&&!r.starts.length){r.now+=10000;r.a.tick();}}finally{Date.now=real;}return r.starts.map(([k,t])=>[k,iso(t)]);};
  assert.deepEqual(ticks(all,at('2026-12-18T00:10:00Z')),[[OPEN,'2026-12-18T00:06:00.000Z']]);
  const some=rig({scope:'kis',start:at('2026-12-17T23:55:00Z'),mode:'off',fresh:false});some.wait('990010');some.quoted.set('990010',at('2026-12-18T00:03:00Z'));
  assert.deepEqual(ticks(some,at('2026-12-18T00:10:00Z')),[[OPEN,'2026-12-18T00:03:00.000Z']]);
});
test('extended sessions: a U.S. decision waits for the pre-market when it is on (live account)',()=>{
  // Pre-market 04:00 New York = 09:00Z.
  const r=rig({scope:'us',start:at('2026-12-18T07:00:00Z'),normal:1440,mode:'off',ext:{sessionUsPre:true},environment:'live'});r.wait('NASD:TEST');
  assert.deepEqual(r.run(3,{until:1}),[[OPEN,'2026-12-18T09:01:00.000Z']]);
});
test('the review carries the waiting decisions as its trigger evidence',()=>{
  const r=rig({scope:'kis',start:at('2026-12-18T00:30:00Z')});r.wait('990010','Sell',at('2026-12-17T23:50:00Z'));let ev;r.a.review=async t=>{ev=r.a.triggerEvidence;r.starts.push([t,r.now]);};r.a.lastRun=0;r.a.reviewStart=0;
  r.run(0.1,{until:1});assert.equal(ev.kind,'pending-decision');assert.equal(ev.market,'KR');assert.deepEqual(ev.symbols,['990010']);
  assert.deepEqual(ev.decisions,[{symbol:'990010',action:'Sell',quantity:1,since:'2026-12-17T23:50:00.000Z'}]);assert.match(ev.note,/Decide each again on current prices/);
  assert.equal(r.a.triggerEvidence,null,'cleared once the review has taken it (review 1, item 1)');
});

// Review 1, item 1: through the real review() and context assembly (a paper account stands in for the market data; the
// evidence path is the same for every scope): the context the model gets carries the evidence, and a later review does not.
test('the real review: the built context carries the waiting decisions; a later review does not; the answer form is unchanged',async()=>{
  const {Automation}=require('../electron/automation.cjs');const {PaperEngine}=require('../electron/paper-engine.cjs');const db=new DatabaseSync(':memory:');
  const paper=new PaperEngine(db,[{symbol:'990010',name:'F',price:100}],()=>[]);paper.saveAccount({...paper.account(),paused:false});const sent=[];
  const a=new Automation(db,paper,{request:async(op,payload)=>{sent.push([op,payload]);return {provider:'openai',decision:{action:'Hold',symbol:'',quantity:0,explanation:'Fixture.'}};}},()=>{});
  a.providerStatus.aiConnected=true;a.configure({enabled:true,provider:'openai',intervalMinutes:60,narrativeEnabled:false});a.sessionArmed=true;
  const evidence={kind:'pending-decision',market:'KR',sessionStart:'2026-12-18T00:00:00.000Z',symbols:['990010'],decisions:[{symbol:'990010',action:'Buy',quantity:1,since:'2026-12-17T23:50:00.000Z'}],note:'These decisions were made while the Korean market was closed, and it is open now. Decide each again on current prices, holdings, orders and risk checks; do not repeat one only because it was decided.'};
  a.triggerEvidence=evidence;await a.review(OPEN);a.triggerEvidence=null;
  const first=sent.find(([op])=>op==='decision');assert.ok(first,'a review ran');assert.deepEqual(first[1].context.triggerEvidence,evidence);
  await a.review('User request');const later=sent.filter(([op])=>op==='decision')[1];assert.ok(later);assert.equal(later[1].context.triggerEvidence,undefined,'not carried into a later review');
  const keys=o=>Object.keys(o).filter(k=>k!=='context').sort();assert.deepEqual(keys(first[1]),keys(later[1]),'the request has the same fields: only the context differs');
  const {eventItems,eventKeys}=require('../electron/size-retry.cjs');assert.deepEqual(eventItems(evidence),[]);assert.deepEqual(eventKeys(evidence),[],'nothing to restore or hold for this kind');
  assert.deepEqual(eventItems({kind:'something-new'}),[],'an unknown kind is harmless there');
});

test('a review refused at entry: said once; the key is kept, so no loop (review 1, item 3)',()=>{
  const r=rig({scope:'kis',start:at('2026-12-18T00:30:00Z')});r.wait('990010','Buy',at('2026-12-17T23:50:00Z'));r.a.lastRun=0;r.a.reviewStart=0;
  r.a.review=async t=>{r.starts.push([t,r.now]);throw new Error('REVIEW_BACKOFF');};
  const real=Date.now;Date.now=()=>r.now;try{for(let i=0;i<5;i++){r.a.tick();r.now+=60000;}}finally{Date.now=real;}
  return new Promise(res=>setImmediate(res)).then(()=>{
    assert.equal(r.starts.filter(([t])=>t===OPEN).length,1);
    assert.deepEqual(r.logs.filter(l=>l[0]==='Market open · decisions wait').map(l=>l[1]),['The review at the open did not start (automatic reviews are paused after failed answers); this decision waits for the next review.']);});
});

test('a damaged waiting row: skipped; the tick and Home\'s time go on (review 1, item 4)',()=>{
  const r=rig({scope:'kis',start:at('2026-12-17T23:30:00Z')});r.wait('990010','Buy',at('2026-12-17T23:20:00Z'));
  r.db.prepare("INSERT INTO pending_decisions VALUES('bad',?,'990020','pending','{not json')").run(r.a.watchScope());
  r.db.prepare("INSERT INTO pending_decisions VALUES('odd',?,'990030','pending','null')").run(r.a.watchScope());
  assert.deepEqual(r.a.pending.waiting(r.a.watchScope()).map(p=>p.symbol),['990010']);
  const starts=r.run(1);assert.deepEqual(starts.filter(([k])=>k===OPEN),[[OPEN,'2026-12-18T00:01:00.000Z']]);
  const t=rig({scope:'kis',start:at('2026-12-17T23:30:00Z')});t.a.pending.waiting=()=>{throw new Error('damaged');};
  const real=Date.now;Date.now=()=>t.now;try{assert.doesNotThrow(()=>t.a.tick());assert.doesNotThrow(()=>t.a.nextReviewAt());}finally{Date.now=real;}
});

test('Home\'s time: a row that expires before the next open\'s review does not count (review 1, item 2)',()=>{
  const r=rig({scope:'kis',start:at('2026-12-17T08:00:00Z')});const p=r.wait('990010','Buy',at('2026-12-17T07:50:00Z'));
  const real=Date.now;Date.now=()=>r.now;try{
    const clock=r.a.marketClock({closedDays:new Set(),environment:'mock'}),open=()=>r.a.openReviewAt(r.now,clock,r.a.pending.waiting(r.a.watchScope()));
    r.a.pending.save({...p,expiresAt:at('2026-12-18T00:00:30Z')});const short=open();
    r.a.pending.save({...p,expiresAt:at('2026-12-18T06:00:00Z')});const kept=open();
    assert.equal(kept,at('2026-12-18T00:01:00Z'),'a row still waiting then: the open review');assert.equal(short,null,'expired by then: no open review shown');
  }finally{Date.now=real;}
});
test('Home and the console: kept orders say they wait for the open; a card names its further orders',async()=>{
  const J=await import(require('node:url').pathToFileURL(require('node:path').join(__dirname,'../src/journalTabs.ts')).href);
  assert.equal(J.waitingNote({orders:[{waiting:true},{waiting:true}]}),'waiting for the open');
  assert.equal(J.waitingNote({orders:[{waiting:true},{}]}),'1 waiting for the open');
  assert.equal(J.waitingNote({orders:[{},{}]}),null);assert.equal(J.waitingNote({waiting:true}),'Waiting for the open');assert.equal(J.waitingNote({}),null);
  assert.equal(J.decisionHead({action:'Buy',symbol:'NASD:AAA',quantity:1}),'NASD:AAA · 1 share');
  assert.equal(J.decisionHead({action:'Buy',symbol:'NASD:AAA',quantity:1,moreOrders:[{action:'Buy',symbol:'NYSE:BBB',quantity:1}]}),'NASD:AAA · 1 share, NYSE:BBB · 1 share');
  assert.equal(J.decisionHead({action:'Buy',symbol:'990010',quantity:3,credit:'margin',moreOrders:[{action:'Sell',symbol:'990020',quantity:2},{action:'Buy',symbol:'990030',quantity:1},{action:'Buy',symbol:'990040',quantity:1}]}),'990010 · 3 shares (margin), Sell 990020 · 2 shares, 990030 · 1 share, +1 more order');
  const {briefReview}=require('../electron/runtime-state.cjs');
  {const kept='The U.S. market is closed: Buy NASD:AAA is kept as a pending decision and reassessed when it opens. No order was placed.';
    assert.equal(briefReview({id:'r',timestamp:1,decision:{action:'Buy',symbol:'NASD:AAA',quantity:1},executionNote:kept}).waiting,true);
    assert.equal(briefReview({id:'r',timestamp:1,decision:{action:'Buy',symbol:'NASD:AAA',quantity:1},executionNote:'Not sent: x'}).waiting,undefined);
    const b=briefReview({id:'r',timestamp:1,decision:{action:'Buy',symbol:'NASD:AAA',quantity:1},executionNote:kept,orders:[{item:1,action:'Buy',symbol:'NYSE:BBB',quantity:1,executionNote:kept}]});
    assert.deepEqual(b.orders.map(o=>o.waiting),[true,true]);}
});
