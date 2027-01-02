const {randomUUID}=require('node:crypto');
// Order statuses that start a review when an order changes into them, statuses of an order still waiting at the broker,
// and how long routine reviews may wait for a pending order.
// A scheduled scout run refused in passing by KIS before its AI request is tried once more (noteScoutRetry, 2026-11-19).
const SCOUT_RETRY_CODES=['BROKER_REJECTED','RATE_LIMITED','REQUEST_TIMEOUT','NETWORK_UNAVAILABLE'],SCOUT_RETRY_MS=120000;
// A(b), 2026-11-19: an order refused by a code of the order class: "Not sent" (it never became an order at KIS), or
// "Rejected by KIS" (KIS refused it, at its broker check or its placement), with KIS's own code when it gave one.
// Codes after which the order's state at KIS is unknown are not refusals: the review fails, as before.
const UNKNOWN_AT_KIS=['ORDER_UNCERTAIN','BROKER_ORDER_MISMATCH'];
function refusedNote(d,code,error=null){const what=`${d.action} ${d.quantity} ${d.symbol}`;
  if(code==='BROKER_REJECTED')return `Rejected by KIS: ${what}${/^[A-Z0-9_-]{1,24}$/.test(error?.brokerCode??'')?` (KIS ${error.brokerCode}${typeof error?.brokerMessage==='string'&&error.brokerMessage?`: ${error.brokerMessage}`:''})`:''}.`;
  // The buy-back block's refusal carries its dated words (buyback.cjs refusal).
  if(['BUYBACK_BLOCKED','BUYBACK_UNKNOWN'].includes(code)&&typeof error?.detail==='string'&&error.detail)return `Not sent: ${what}: ${error.detail.replace(/^Not sent: /,'')}`;
  return `Not sent: ${what}: ${require('./activity-today.cjs').reasonText(code,error?.detail)}.`;}
// Review at the open (review 1, item 3): the refusals at a review's entry, in words.
const OPEN_REFUSED={REVIEW_BACKOFF:'automatic reviews are paused after failed answers',REVIEW_PROVIDER_WAIT:'the AI provider asked the app to wait, or the model is held',CLAUDE_TRADING_BLOCKED:'the Claude review cannot start',CLAUDE_FIRST_REVIEW_PENDING:'the first Claude review has not run',REVIEW_BUSY:'another review was running'};
const ORDER_EVENTS=['Filled','Partially filled','Canceled','Rejected'],PENDING_ORDER=['Accepted','Partially filled'],ORDER_BACKSTOP_MS=120*60000,EVENT_RETRY_MS=5*60000,BATCH_LIMIT_MS=5*60000,ORDERS_PER_REVIEW_MAX=22,OPEN_REVIEW_DELAY_MS=60000,OPEN_REVIEW_QUOTE_WAIT_MS=5*60000,NEW_ORDER_WAIT_MS=30*60000,UNIVERSE_PER_MARKET=20,EVIDENCE_TRIGGERS=['Price movement trigger','News event trigger','Agent trigger','Order update','Market open · waiting decisions'];const {seoulDate}=require('./kis-activity.cjs');
// creditProtectionApproved: the user approved Stage 3 (audit 2026-11-04); until then no credit close is automatic.
const SHORT_CASH_WAIT='a short is open and KIS\'s orderable cash could not be read';
// Item 3: how long a fired stop is tried again after a passing failure before anything was sent, and which failures
// pass by themselves (an unknown KIS gateway code is REQUEST_FAILED; artifacts/reviews/2026-12-01-phone-and-live-issues/
// item3-research.md). The app's own checks and KIS's answers that will not change are not retried.
// STOP_RETRY_GAP_MS: tries more than 90 seconds apart do not follow one another; the count and window start again.
// AUTH_FAILED is not retried; TOKEN_EXPIRED has its own wait (renewed, tried each minute, said after 5 minutes).
// STOP_EPISODE_TRIES: failed tries in all within one episode before the stop is rejected (review of item 3, B);
// STOP_EPISODE_END_MS: the condition read as not met this long on end ends the episode.
const STOP_EPISODE_TRIES=7,STOP_EPISODE_END_MS=300000;
const STOP_RETRY_MS=300000,STOP_RETRY_GAP_MS=90000,STOP_PASSING=['REQUEST_FAILED','NETWORK_UNAVAILABLE','REQUEST_TIMEOUT','SERVER_ERROR','RATE_LIMITED','INVALID_RESPONSE'];
const SHORTFALL_WAIT=require('./short-rules.cjs').SHORTFALL_UNKNOWN_WORDS;
// Shorts on, stage 3: an app short while conditional orders are off.
// Hourly cache, stage C: the keep-alive is sent 55 minutes after the entry was written or renewed, at most 2 in a row without a
// review; it reserves a read of 40,000 tokens and 100 output tokens at the model's rates (settled at the real usage).
const KEEP_ALIVE_AFTER_MS=55*60000,KEEP_ALIVE_MAX=2;
// Longer gaps (design 4, 2026-12-29): the most keep-alives between two reviews more than an hour apart, so that they cost at
// most half of what they save. Rates per million tokens; the prefix's size cancels out. alive: a one-hour entry can be read
// at the review's start, and the choice is to keep it or to write the instructions again (write): half of write / cached.
// Otherwise it is written new at the one-hour rate instead of the five-minute rate, now and again at the next review: half
// of (2 x write - write1h) / cached. At today's rates (0.2, 5, 8): 12 and 5. Never more than 12.
const keepAliveMost=(model,alive)=>{const r=require('./ai-models.cjs').MODELS[model];if(!(r?.cached>0&&r.write>0&&r.write1h>0))return 0;
  return Math.max(0,Math.min(12,Math.floor(0.5*(alive?r.write:2*r.write-r.write1h)/r.cached+1e-9)));};
// Sectors S2: the sector assignment looks for work at most every 10 minutes.
const SECTOR_CHECK_MS=10*60000;
const keepAliveReserve=model=>{const r=require('./ai-models.cjs').MODELS[model];return r?Math.max(1000,Math.ceil(40000*(r.cached??r.input*0.1)+100*r.output)):10000;};
const COND_OFF_WORDS="conditional orders are off, so it has no cover stop and no loan-end buy-back; turn them on in Engine settings or buy it back in KIS's own app";
const DEFAULTS={phoneControl:false,alertTrial:'off',notHeldPriceReviews:'default',researchSuppression:'off',creditProtectionApproved:false,unlimitedCalls:false,unlimitedBudget:false,reflectionUnlimitedCalls:false,reflectionUnlimitedBudget:false,autoReviewInterval:false,intervalShortest:null,intervalLongest:null,reflectionEnabled:false,reflectionCallsPerDay:5,reflectionUSDPerDay:1,enabled:false,autoSubmit:false,scope:'paper',shareKisWithOpenAI:false,shareKisWithAnthropic:false,anthropicCallsPerDay:10,anthropicUSDPerDay:1,anthropicUnlimitedCalls:false,anthropicUnlimitedBudget:false,provider:'local',openaiModel:'gpt-6-luna',reasoningEffort:'none',intervalMinutes:10,eventTolerancePct:3,maxCallsPerDay:20,maxUSDPerDay:1,desktopAlerts:false,mobileAlerts:false,closedMarketReviews:'pre-open',sessionKrNxt:false,sessionUsPre:false,sessionUsAfter:false,sessionUsDaytime:false,extendedMaxOrderPct:5,phoneSnapshots:true,phoneAmounts:true,newsURL:'',guidelines:'',lossAction:'review',maxAutoOrdersPerDay:0,maxConsecutiveFailures:0,digestEnabled:false,digestHour:16,newsTrigger:'disclosures',watchlistAlerts:'observe',reviewGate:'observe',routineReviews:'full',orderTracking:true,orderUpdateReviews:false,watchlistMovePct:null,skipUnchanged:true,maxSkipMinutes:120,routineModel:'gpt-6-luna',routineEffort:'none',degradeNearBudget:true,scoutEnabled:false,scoutAiRequests:true,screenStocksPerExchange:300,screenEtfs:true,newsFeeds:[],kisNews:true,usTickerNews:true,narrativeEnabled:true,sizingRiskPct:1,sizingAtrMultiple:2,ordersPerReview:1,severalOpenOrders:false,...require('./agent-desk.cjs').COND_DEFAULTS,...require('./agent-models.cjs').AGENT_DEFAULTS,...require('./scout-timing.cjs').TIMING_DEFAULTS};
// Settings that no longer exist: accepted from a saved profile or the window and ignored. sessionKrxSingle switched on
// the KRX after-hours single-price auction, which KRX ended on 2026-09-14 (fact check X1).
// Shadow evaluation and complexity routing were removed on 2026-11-12 (step A1, artifacts/reviews/2026-11-12-engine-settings):
// their saved values are ignored. routineModel and routineEffort stay: they are the context-compacting model.
// conditionalMaxActive: the limit on armed conditional orders, removed 2026-11-26 at the user's word; a saved value is dropped.
const LEGACY_SETTINGS=['conditionalMaxActive','shareKisWithAI','scoutSchedule','sessionKrxSingle','modelRouting','complexityThreshold','spotCheckPct','lunaMaxRuns','lunaMaxMinutes','shadowEvaluation','shadowPct','shadowUSDPerDay'];
const LOG_LIMIT=30000;
const heldSymbols=positions=>Object.entries(positions??{}).filter(([,p])=>p?.quantity>0).map(([symbol])=>symbol);
// Watchlist symbols in a review's universe: the ones it could research, for its coverage count.
const watchedIn=(discovery,context)=>{const universe=new Set((context.universe??[]).map(r=>r.symbol));return (discovery?.list?.()??[]).map(e=>e.symbol).filter(s=>universe.has(s));};
// The console keeps a copy of the supplied context. Large sections are summarized in that copy so it fits the event log; the AI still receives everything.
function loggableContext(context){
  const value={...context};let text=JSON.stringify(value);
  const keys=Object.keys(value).filter(key=>!['environment','market','currency','universe','positions','risk'].includes(key)).sort((a,b)=>(JSON.stringify(value[b])?.length??0)-(JSON.stringify(value[a])?.length??0));
  for(const key of keys){if(text.length<=LOG_LIMIT)break;value[key]=`[not kept in the log: ${(JSON.stringify(value[key])?.length??0).toLocaleString('en-US')} characters; the AI received it in full]`;text=JSON.stringify(value);}
  return text.length<=LOG_LIMIT?text:text.slice(0,LOG_LIMIT-1)+'…';
}
// What a dry run reports about the assembled review inputs: when and for which account they were built, market
// sessions, quote times, holdings, open orders and their confirmation, conditional orders and whether they are
// monitored, cash, and returns with deposits and withdrawals excluded.
function dryRunSummary(c,{assembledAt=Date.now(),account=null,scope=null}={}){
  const perf=market=>{const h=c.performance?.history?.[market]??(c.market===market?c.performance?.history:null);if(!h)return null;if(h.unavailable)return {unavailable:h.unavailable};const all=(h.timeWeightedReturns??[]).find(p=>p.period==='All');const last=(h.recentDailyPnl??[]).at(-1)??null;
    return {allPeriodReturnPct:all?.returnPct??null,since:all?.from??null,latestDay:last,...(h.drawdownSinceStart?{drawdownSinceStart:h.drawdownSinceStart}:{}),...(h.unconfirmedFlows?.length?{unconfirmedFlows:h.unconfirmedFlows}:{})};};
  const co=c.agentDesk?.conditionalOrders??null;const iso=t=>Number.isFinite(t)?new Date(t).toISOString():null;
  const quoteTimes=(c.quotes??[]).map(q=>q.timestamp??q.retrievedAt).filter(Number.isFinite);
  const sessions=Array.isArray(c.markets)&&c.markets.length?Object.fromEntries(c.markets.map(m=>[m.market,m.marketSession?.status??null])):{[c.market??'KR']:c.marketSession?.status??null};
  const price=s=>(c.quotes??[]).find(q=>q.symbol===s)?.price??null;
  return {assembledAt:iso(assembledAt),scope,account,environment:c.environment??null,sessions,
    quotes:{count:quoteTimes.length,oldest:iso(Math.min(...quoteTimes)),newest:iso(Math.max(...quoteTimes)),stale:(c.quotes??[]).filter(q=>q.stale).length},
    positions:Object.entries(c.positions??{}).filter(([,p])=>p?.quantity>0).map(([symbol,p])=>({symbol,quantity:p.quantity,costTotal:p.costTotal??null,price:price(symbol)})),cash:c.cash??null,...((r=>r!=null?{reportedCash:r,cashBasis:c.cashBasis??(c.markets??[]).find(m=>m?.market==='KR')?.cashBasis??null}:{})(c.reportedCash??(c.markets??[]).find(m=>m?.market==='KR')?.reportedCash??null)),
    openOrders:(c.orders??[]).map(({symbol,side,quantity,filled,status,orderId,placedAt,lastConfirmedAt})=>({symbol,side,quantity,filled,status,orderId:orderId??null,placedAt:placedAt??null,lastConfirmedAt:lastConfirmedAt??null})),orderReconciliation:c.orderReconciliation??null,
    conditionalOrders:co?{allowed:Boolean(co.allowed),monitoring:co.monitoring??null,armed:(co.armed??[]).map(o=>({symbol:o.symbol,side:o.side,quantity:o.quantity,conditions:o.conditions,expires:o.expires,...(o.trail?{trail:{level:o.trail.level,high:o.trail.high,floor:o.trail.floor}}:{})}))}:null,
    performance:{...(c.performance?.history?.ALL?{ALL:perf('ALL')}:{}),KR:perf('KR'),US:perf('US')}};
}
// The symbols that started a review and the symbols it assessed: those, its verdicts and decision, and holdings
// (audit 2026-11-04, Stage 5), so observation episodes can be linked to the reviews that actually looked at them.
// The validation snapshot of a review (release review 2026-11-05, P1): the full position memory and quotes, taken from
// the review context before it is compressed for the prompt, and checked again at the execution boundary.
function validationOf(context){return {positionMemory:Array.isArray(context?.positionMemory)?structuredClone(context.positionMemory):null,quotes:structuredClone(context?.quotes??[])};}
function reviewSymbols(context,decision){const t=context?.triggerEvidence;const trigger=[...new Set([t?.symbol,...(t?.symbols??[]),...(t?.alerts??[]).map(a=>a?.symbol),...(t?.alongside??[]).map(a=>a?.symbol),...(t?.events??[]).flatMap(e=>[e?.symbol,...(e?.symbols??[])])].filter(s=>typeof s==='string'&&s))];
  const held=Object.entries(context?.positions??{}).filter(([,p])=>p?.quantity>0).map(([s])=>s);
  return {triggerSymbols:trigger,assessed:[...new Set([...trigger,...(decision?.planVerdicts??[]).map(v=>v.symbol),decision?.symbol,...held].filter(s=>typeof s==='string'&&s))]};}
// Release B, step B1 (artifacts/reviews/2026-11-12-engine-settings/b1-design.md): data sharing and daily limits per AI
// provider. A profile saved before B1 had one switch, shareKisWithAI, given for OpenAI (its hint said "sent to
// OpenAI"): it becomes the OpenAI switch; the Anthropic one starts off.
function providerConsent(saved){if(!saved||typeof saved!=='object'||!Object.hasOwn(saved,'shareKisWithAI')||Object.hasOwn(saved,'shareKisWithOpenAI'))return {};return {shareKisWithOpenAI:saved.shareKisWithAI===true,shareKisWithAnthropic:false};}
// The daily limits of one provider, in the shape budgetExceeded and nearBudget read. OpenAI keeps the keys every profile
// already has (maxCallsPerDay, maxUSDPerDay and their No limit switches).
// Claude trading D-1: 1.5.60's publish time. A Claude dry run from before it used older request forms (review.md).
const CLAUDE_FORMS_SINCE=Date.parse('2026-11-15T11:36:26Z');
const versionAtLeast=(v,min)=>{const a=String(v).split('.').map(Number),b=String(min).split('.').map(Number);for(let i=0;i<3;i++){if((a[i]||0)!==(b[i]||0))return (a[i]||0)>(b[i]||0);}return true;};
function vendorLimits(config,vendor){return vendor==='anthropic'?{maxCallsPerDay:config.anthropicCallsPerDay,maxUSDPerDay:config.anthropicUSDPerDay,unlimitedCalls:config.anthropicUnlimitedCalls,unlimitedBudget:config.anthropicUnlimitedBudget}:{maxCallsPerDay:config.maxCallsPerDay,maxUSDPerDay:config.maxUSDPerDay,unlimitedCalls:config.unlimitedCalls,unlimitedBudget:config.unlimitedBudget};}
const VENDOR_NAMES={openai:'OpenAI',anthropic:'Anthropic'};
// B3 review F1: the reason a Claude agent does not run on an account with no completed Claude dry run.
const CLAUDE_GATE_REASON='Run one dry run on Claude on this account first';
// B2: the measurement of one dry run, from its own AI call records: per request, the kind (dry-run or compact), model,
// status, stop reason, tokens (cache read and write apart), service tier, reserved and settled cost and sizes; and the
// totals. Built for GPT and Claude runs alike; a record made before B2 has no block and still opens.
// The app's own rule for an answer it did not accept (short gate 1.5.56, note 2): the rule text of fail(rule) in the
// clients and of the validators, as the provider worker forwards it (decisionDetail), with the answer's stop reason.
// Kept on the failed dry-run record for the Dry-run panel only; the dry run logs no line with it. The only rule that
// quotes the answer is checkDecision's "unexpected <field names>" (up to six names of 30 characters); control
// characters are removed and the whole rule is cut to 200 characters.
const ANSWER_CODES=['INVALID_AI_RESPONSE','AI_OUTPUT_LIMIT','AI_SCHEMA_FAILED','AI_REFUSED'];
function answerRule(error){if(!ANSWER_CODES.includes(error?.message))return null;const d=error?.detail&&typeof error.detail==='object'?error.detail:null;
  const clean=(v,n)=>String(v).replace(/[\u0000-\u001f\u007f-\u009f]/g,' ').replace(/\s+/g,' ').trim().slice(0,n);
  const rule=typeof d?.rule==='string'&&d.rule.trim()?clean(d.rule,200):typeof error?.detail==='string'&&error.detail.trim()?clean(error.detail,200):null;
  const stop=typeof error?.stopReason==='string'?error.stopReason:typeof d?.status==='string'?d.status:null;
  return rule||stop?{code:error.message,...(rule?{rule}:{}),...(stop?{stopReason:clean(stop,30).replace(/[^a-z_ ]/g,'')}:{})}:null;}
// The first refused call of a review (ai-accounting.cjs settle keeps providerError on it), for the dry-run record.
function firstRefusal(db,reviewId){try{for(const r of db.prepare('SELECT payload FROM ai_calls ORDER BY rowid').all()){const p=JSON.parse(r.payload);if(p.reviewId===reviewId&&p.providerError)return p.providerError;}}catch{}return null;}
function dryRunMeasurement(db,reviewId){
  try{const rows=db.prepare('SELECT payload FROM ai_calls ORDER BY rowid').all().map(r=>JSON.parse(r.payload)).filter(p=>p.reviewId===reviewId);
    const usd=m=>m==null?null:Math.round(m)/1e6;const requests=rows.map((p,i)=>({request:i+1,kind:p.kind??'review',model:p.model??null,status:p.status??null,stopReason:p.stopReason??null,
      inputTokens:p.usage?.inputTokens??null,outputTokens:p.usage?.outputTokens??null,cacheReadTokens:p.usage?.cachedTokens??null,cacheWriteTokens:p.usage?.cacheWriteTokens??null,serviceTier:p.usage?.serviceTier??null,
      reservedUSD:usd(p.reservedMicro),costUSD:usd(p.accountedMicro??p.estimatedMicro),requestBytes:p.requestSizes?.totalBytes??null,responseChars:p.responseChars??null,...(p.answerForm?{answerForm:p.answerForm}:{}),...(p.formFallback?{formFallback:true}:{}),...(p.textPartsDropped?{textPartsDropped:p.textPartsDropped}:{}),...(p.droppedThinking?{droppedThinking:p.droppedThinking}:{})}));
    const sum=k=>requests.reduce((n,r)=>n+(Number.isFinite(r[k])?r[k]:0),0);
    return {requests,totals:{requests:requests.length,inputTokens:sum('inputTokens'),outputTokens:sum('outputTokens'),cacheReadTokens:sum('cacheReadTokens'),cacheWriteTokens:sum('cacheWriteTokens'),reservedUSD:Math.round(sum('reservedUSD')*1e6)/1e6,costUSD:Math.round(sum('costUSD')*1e6)/1e6}};}
  catch{return null;}
}
// M-5 (e): the review record's further orders (m5-plan.md section 6; M-6 shapes it): one row per further order sent from
// a batch, in item order, with what became of it. The first order keeps today's proposalId, orderId and executionNote.
function furtherOrderRows(rows){return rows.filter(r=>r.item>0).sort((a,b)=>a.item-b.item).map(r=>({item:r.item,symbol:r.symbol,action:r.action,quantity:r.quantity,
  proposalId:r.proposal?.id??null,orderId:r.order?.id??null,executionNote:r.executionNote??null,outcome:r.outcome??null,
  // M-6 part 3: the engine's status and reason of the order, as for the first (orderOutcome), synced when it leaves unclear.
  ...(r.order?{orderOutcome:{status:r.order.status??null,reason:r.order.reason??null}}:{})}));}
// An opening whose stop is not on the losing side of the current price (below for a long, above for a short; Stage 3):
// {side, q, eff}, else null. Covers and repayments need no stop. One function for the first order and each further one.
function stopSideGap(decision,context){
  const eff=(()=>{try{return decision.action==='Hold'?null:require('./credit-paths.cjs').effectOf({side:decision.action,credit:decision.credit});}catch{return null;}})();
  if(!eff?.opening||!decision.plan)return null;const q=context.quotes?.find(r=>r.symbol===decision.symbol);const side=require('./credit-paths.cjs').stopSide(eff.effect);
  return q?.price>0&&!(side==='below'?decision.plan.stopPrice<q.price:decision.plan.stopPrice>q.price)?{side,q,eff}:null;}
// B2: whether an armed buy that triggers while KIS is still settling last night's trades stays armed and is checked again
// every 5 minutes, instead of being rejected for good. The user's choice; off (today's behaviour) until it is made.
const ARMED_BUY_WAITS_FOR_KIS=false;
const LOSS_WAIT_LONG_MS=3*3600000;
// S1 (artifacts/reviews/2026-12-14-value-step/stop-day-guard.md): the wait of an armed order whose send the engine refused
// because its trading day is not opened yet.
const DAY_WAIT='the trading day is not opened yet',DAY_WAIT_MS=30000;
class Automation {
  constructor(db,paper,provider,log) {
    this.armedBuyWaitsForKis=ARMED_BUY_WAITS_FOR_KIS;this.db=db;this.paper=paper;this.provider=provider;this.log=log;this.providerStatus={aiConnected:false,openaiConnected:false,anthropicConnected:false,dartConnected:false,pushConnected:false};this.news=[];this.newsError=null;this.busy=false;this.lastRun=0;this.lastStart=0;this.reviewStart=0;this.lastPrices=new Map();this.usVenues=new Map();
    db.exec('CREATE TABLE IF NOT EXISTS ai_usage_vendor(day TEXT NOT NULL,vendor TEXT NOT NULL,calls INTEGER NOT NULL,reservedMicro INTEGER NOT NULL,PRIMARY KEY(day,vendor))');db.exec('CREATE TABLE IF NOT EXISTS dry_runs(id TEXT PRIMARY KEY,timestamp INTEGER NOT NULL,payload TEXT NOT NULL)');db.exec('CREATE TABLE IF NOT EXISTS review_clock(scope TEXT PRIMARY KEY,payload TEXT NOT NULL)');db.exec('CREATE TABLE IF NOT EXISTS automation_settings(id INTEGER PRIMARY KEY CHECK(id=1),payload TEXT NOT NULL);CREATE TABLE IF NOT EXISTS reviews(id TEXT PRIMARY KEY,payload TEXT NOT NULL);CREATE TABLE IF NOT EXISTS lessons(id TEXT PRIMARY KEY,text TEXT NOT NULL,approved INTEGER NOT NULL DEFAULT 0);CREATE TABLE IF NOT EXISTS ai_usage(day TEXT PRIMARY KEY,calls INTEGER NOT NULL,reservedMicro INTEGER NOT NULL);CREATE TABLE IF NOT EXISTS reviewed_fills(id TEXT PRIMARY KEY);');
    db.exec('CREATE TABLE IF NOT EXISTS ai_calls(id TEXT PRIMARY KEY,day TEXT NOT NULL,payload TEXT NOT NULL)');
    db.exec('CREATE TABLE IF NOT EXISTS claude_trading_state(id INTEGER PRIMARY KEY CHECK(id=1),payload TEXT NOT NULL)');// Claude trading D-3 (review F1: created once)
    this.reviewInterval=new (require('./review-interval.cjs').ReviewInterval)(db);
    this.watchStopped=new (require('./watch-while-stopped.cjs').WatchWhileStopped)(db);// orders while stopped, B-3
    this.watches=new (require('./review-watches.cjs').ReviewWatches)(db);
    this.outcomes=new (require('./outcome-ledger.cjs').OutcomeLedger)(db);this.memory=new (require('./learning-memory.cjs').LearningMemory)(db);try{this.memory.proposeProcedural();}catch{}this.alertTrial=new (require('./alert-trial.cjs').AlertTrial)(db);
    this.trials=new (require('./lesson-trials.cjs').LessonTrials)(db,this.memory);
    this.reflections=new (require('./reflection.cjs').ReflectionQueue)(db,this.memory);
    // Observation only: records when event-driven scheduling would run beside the current schedule; changes nothing.
    this.scheduleObserver=new (require('./schedule-observer.cjs').ScheduleObserver)(db);this.scheduleObserver.tag=()=>this.alertTag();
    this.researchGaps=new (require('./research-gaps.cjs').ResearchGaps)(db);
    {const W=require('./watch-alerts.cjs');this.watchAlerts=new W.WatchAlerts();this.entryLevels=new W.WatchAlerts();this.alertObservations=new W.AlertObservations(db);}this.reviewGate=new (require('./review-gate.cjs').ReviewGate)(db);this.waits=new (require('./waits.cjs').Waits)(db);this.pending=new (require('./pending-decisions.cjs').PendingDecisions)(db);this.assessments=new (require('./assessments.cjs').Assessments)(db);
    this.scoreboard=new (require('./scoreboard.cjs').Scoreboard)(db,Date.now,()=>{try{return this.live?.identity()??null;}catch{return null;}});this.guardrails=new (require('./guardrails.cjs').Guardrails)(db);this.newsEvents=new (require('./news-events.cjs').NewsEvents)(db);this.digest=new (require('./daily-digest.cjs').DailyDigest)(db);this.scoutStore=new (require('./scout.cjs').ScoutStore)(db);const feedback=require('./scout-feedback.cjs');this.briefs=new feedback.BriefStore(db);this.scoutScorecard=new feedback.ScoutScorecard(db,this.scoreboard);this.desk=new (require('./agent-desk.cjs').AgentDesk)(db);this.desk.onDayWaitExpired=o=>{this.log(o.id,'System','Conditional order · expired',`${o.side} ${o.quantity} ${o.symbol} (${o.purpose}): expired while waiting because ${DAY_WAIT}. Nothing was sent.`);if(o.purpose==='stop_loss')try{this.notify?.('day-wait-expired-'+o.id,`The stop for ${o.symbol} was hit but expired before it could be sent: ${DAY_WAIT}. Nothing was sent; the position is not protected until a new one is armed.`);}catch{}};this.desk.onError=(title,message)=>this.log(randomUUID(),'System',title,message);this.desk.sellStatus=o=>{const id=o.orderId??o.proposalId;return id?this.engineOrders().find(r=>r.id===id)?.status??null:null;};this.desk.sellOrder=o=>{const id=o.orderId??o.proposalId;return id?this.engineOrders().find(r=>r.id===id)??null:null;};this.narratives=new (require('./narrative.cjs').NarrativeStore)(db);this.replays=new (require('./replay.cjs').ReplayStore)(db);this.contextFailures=new (require('./context-failures.cjs').ContextFailures)(db);this.episodes=new (require('./episodes.cjs').EpisodeLibrary)(db);db.exec('CREATE TABLE IF NOT EXISTS narrative_slots(id INTEGER PRIMARY KEY CHECK(id=1),slot TEXT NOT NULL)');
    const row=db.prepare('SELECT payload FROM automation_settings WHERE id=1').get();const saved=row?JSON.parse(row.payload):{};this.config={...DEFAULTS,...saved,...(require('./scout-timing.cjs').migrate(saved)??{}),...providerConsent(saved)};for(const k of LEGACY_SETTINGS)delete this.config[k];this.sessionArmed=false;this.pausedByRestart=true;this.lastError=null;this.lastSuccess=0;this.savedAt=null;if(!row)this.saveConfig();
  }
  // The account a review or console entry belongs to: the paper account, or the connected KIS account (its hashed identity).
  accountTag(){if(this.config.scope==='paper')return {key:'paper',label:'Paper'};try{const key=this.live?.identity();if(!key)return null;const env=this.live.getConnection?.()?.snapshot?.environment;return {key,label:env==='live'?'KIS live':env==='mock'?'KIS mock':'KIS'};}catch{return null;}}
  // Parts of getState() that only read stored history (lag fix L1, artifacts/reviews/2026-11-10-lag): reused while
  // nothing was written through the app's database connection (SQLite total_changes(), which counts every row any
  // INSERT, UPDATE or DELETE on it changed), the settings revision and the account scope are the same, and it is the
  // same clock minute (time windows such as 'the last 7 days' and 'today' move at most a minute late). All writes go
  // through this one connection (storage.cjs). stateCacheOff turns it off (tests compare both).
  // PRAGMA data_version changes when another connection commits to the file (CPU fix F1 follow-on: total_changes() sees
  // only this connection's writes; a per-second paper save used to hide that; the desktop fixtures write directly).
  // The learning sync's key (lag fix L1): the database's change count and the clock minute, read after the sync so its
  // own writes do not cause a second run.
  learningKey(){try{return `${(this.totalChanges??=this.db.prepare('SELECT total_changes() AS n')).get().n}|${Math.floor(Date.now()/60000)}|${(this.dataVersion??=this.db.prepare('PRAGMA data_version')).get().data_version}`;}catch{return null;}}
  // The key the cached history reads share (L1); also sent to the window as historyVersion (L2b), so Journal and News
  // fetch the 1.6 MB history again only when it can have changed. null when the change count cannot be read.
  historyVersion(){try{return `${(this.totalChanges??=this.db.prepare('SELECT total_changes() AS n')).get().n}|${this.revision??0}|${this.watchScope()}|${Math.floor(Date.now()/60000)}|${(this.dataVersion??=this.db.prepare('PRAGMA data_version')).get().data_version}`;}catch{return null;}}
  stateCached(name,fn){if(this.stateCacheOff)return fn();const key=this.historyVersion();if(key==null)return fn();const cache=this.stateCache??=new Map();const hit=cache.get(name);if(hit&&hit.key===key)return hit.value;
    const value=fn();cache.set(name,{key,value});return value;}
  reviewHistory(limit=50,all=false){const key=all?null:this.accountTag()?.key;return (key?this.db.prepare("SELECT payload FROM reviews WHERE json_extract(payload,'$.account.key')=? ORDER BY rowid DESC LIMIT ?").all(key,limit):this.db.prepare('SELECT payload FROM reviews ORDER BY rowid DESC LIMIT ?').all(limit)).map(row=>{const r=require('./decision-names.cjs').readRecord(this.syncOrderOutcome(JSON.parse(row.payload)));return Array.isArray(r?.orders)?{...r,allOrders:require('./review-orders.cjs').ordersOfReview(r).map(({decision:_,...o})=>o)}:r;});}
  // M-6 part 0 (F1): a review's orderOutcome is written when the review is recorded. An order unclear then (Uncertain,
  // Submitting) that later leaves that state (you linked it, marked it not placed, or the order history resolved it)
  // updates its review here, so the Journal stops saying "Unclear: check KIS". Read from the engines' own order records;
  // runs whenever the reviews are read for the window (any order change is a database write, which renews that cache).
  // M-6 part 3: the same for each further order's row in orders. The window also gets allOrders, every order of the
  // review (review-orders.cjs ordersOfReview), computed here and not stored.
  syncOrderOutcome(review){if(!review||typeof review!=='object')return review;const UNCLEAR=['Uncertain','Submitting'];
    const engineOrder=id=>{for(const engine of [this.live,this.usLive]){try{const o=engine?.orders?.().find(x=>x.id===id);if(o)return o;}catch{}}return null;};
    const fresh=(id,o)=>{if(!id||!o||!UNCLEAR.includes(o.status))return null;const now=engineOrder(id);return now&&now.status!==o.status?{status:now.status??null,reason:now.reason??null}:null;};
    let changed=false,updated=review;const first=fresh(review.orderId,review.orderOutcome);if(first){updated={...updated,orderOutcome:first};changed=true;}
    if(Array.isArray(review.orders)){const rows=review.orders.map(row=>{const f=fresh(row?.orderId,row?.orderOutcome);if(!f)return row;changed=true;return {...row,orderOutcome:f};});if(changed)updated={...updated,orders:rows};}
    if(changed)try{this.db.prepare('UPDATE reviews SET payload=? WHERE id=?').run(JSON.stringify(updated),review.id);}catch{}
    return updated;}
  watchScope(){if(this.config.scope==='paper')return 'paper';try{return this.config.scope+':'+(this.live??this.usLive).identity();}catch{return this.config.scope+':disconnected';}}
  // The review clock: when this account and scope last had a review (run, skipped or failed) and which pre-open review
  // already ran, kept across restarts, so starting auto trading resumes the schedule instead of reviewing again.
  // The clock in memory belongs to clockScope. When the account or scope changes, both fields are replaced by that
  // scope's saved clock, or reset when it has none: another account's review time never carries over. Nothing changes
  // while a review runs, so its time is saved under the scope it reviewed. A disconnected account keeps the clock it
  // had, since its identity is unknown; a clock started while disconnected belongs to no account and is replaced. The
  // first scope adopted keeps a clock set before any scope was known, unless its saved one is later. A saved time in
  // the future (the system clock moved back) counts as now, so the interval still applies.
  saveClock(){const scope=this.clockScope;if(!scope||scope.endsWith(':disconnected')||!(this.lastRun>0)&&!this.preOpenKey&&!Object.keys(this.openKeys??{}).length)return;
    try{this.db.prepare('INSERT INTO review_clock VALUES(?,?) ON CONFLICT(scope) DO UPDATE SET payload=excluded.payload').run(scope,JSON.stringify({lastRun:this.lastRun,lastStart:this.lastStart,reviewStart:this.reviewStart,preOpenKey:this.preOpenKey??null,...(Object.keys(this.openKeys??{}).length?{openKeys:this.openKeys}:{})}));}catch{}}
  restoreClock(){if(this.busy)return;const scope=this.watchScope();if(scope===this.clockScope)return;if(scope.endsWith(':disconnected')){this.clockScope??=scope;return;}let c=null;
    try{const row=this.db.prepare('SELECT payload FROM review_clock WHERE scope=?').get(scope);c=row?JSON.parse(row.payload):null;}catch{}
    const first=this.clockScope==null,saved=Number.isFinite(c?.lastRun)&&c.lastRun>0?Math.min(c.lastRun,Date.now()):0;this.clockScope=scope;
    this.lastRun=first?Math.max(this.lastRun,saved):saved;
    // An old row has no lastStart: its start counts as its end (the interval as before, once).
    const savedStart=Number.isFinite(c?.lastStart)&&c.lastStart>0?Math.min(c.lastStart,saved||Date.now()):saved;this.lastStart=first?Math.max(this.lastStart,savedStart):savedStart;
    // The real start of the last review (review interval, review 4); an old saved clock without it: lastStart.
    const savedReview=Number.isFinite(c?.reviewStart)&&c.reviewStart>0?Math.min(c.reviewStart,Date.now()):savedStart;this.reviewStart=first?Math.max(this.reviewStart??0,savedReview):savedReview;this.preOpenKey=typeof c?.preOpenKey==='string'?c.preOpenKey:first?this.preOpenKey??null:null;
    // The open review's key per market ("Market open · waiting decisions"), each scope its own.
    this.openKeys=c?.openKeys&&typeof c.openKeys==='object'?{...c.openKeys}:first?this.openKeys??{}:{};}
  saveConfig(){this.db.prepare('INSERT INTO automation_settings VALUES(1,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload').run(JSON.stringify(this.config));}
  configure(value) {
    value=value&&typeof value==='object'?Object.fromEntries(Object.entries(value).filter(([k])=>!LEGACY_SETTINGS.includes(k))):value;
    // claudeTradingConfirmed (Claude trading D-1) is not a setting: it confirms one save and is removed before storing.
    if(!value || Object.keys(value).some(key=>key!=='claudeTradingConfirmed'&&!Object.hasOwn(DEFAULTS,key)))throw new Error('INVALID_SETTINGS');
    const next={...this.config,...value};
    if(!['local','openai','external'].includes(next.provider)||!Number.isInteger(next.intervalMinutes)||next.intervalMinutes<1||next.intervalMinutes>1440||!Number.isFinite(next.eventTolerancePct)||next.eventTolerancePct<.1||next.eventTolerancePct>50||!Number.isInteger(next.maxCallsPerDay)||next.maxCallsPerDay<1||next.maxCallsPerDay>200||!Number.isFinite(next.maxUSDPerDay)||next.maxUSDPerDay<.01||next.maxUSDPerDay>100||typeof next.newsURL!=='string'||next.newsURL.length>1000||typeof next.guidelines!=='string'||next.guidelines.length>6000)throw new Error('INVALID_SETTINGS');
    if(!Number.isInteger(next.reflectionCallsPerDay)||next.reflectionCallsPerDay<1||next.reflectionCallsPerDay>200||!Number.isFinite(next.reflectionUSDPerDay)||next.reflectionUSDPerDay<.01||next.reflectionUSDPerDay>100)throw new Error('INVALID_SETTINGS');
    for(const key of ['unlimitedCalls','unlimitedBudget','reflectionUnlimitedCalls','reflectionUnlimitedBudget','autoReviewInterval','reflectionEnabled','enabled','autoSubmit','orderUpdateReviews','desktopAlerts','mobileAlerts','phoneSnapshots','phoneAmounts','phoneControl'])if(typeof next[key]!=='boolean')throw new Error('INVALID_SETTINGS');
    if(!['paper','kis','us','both'].includes(next.scope)||typeof next.shareKisWithOpenAI!=='boolean'||typeof next.shareKisWithAnthropic!=='boolean')throw new Error('INVALID_SETTINGS');
    if(!Number.isInteger(next.anthropicCallsPerDay)||next.anthropicCallsPerDay<1||next.anthropicCallsPerDay>200||!Number.isFinite(next.anthropicUSDPerDay)||next.anthropicUSDPerDay<.01||next.anthropicUSDPerDay>100||typeof next.anthropicUnlimitedCalls!=='boolean'||typeof next.anthropicUnlimitedBudget!=='boolean')throw new Error('INVALID_SETTINGS');
    if(typeof next.orderTracking!=='boolean'||!['full','focused'].includes(next.routineReviews)||!['off','observe','on'].includes(next.reviewGate)||!['off','on'].includes(next.researchSuppression)||!['off','observe','on'].includes(next.watchlistAlerts)||!['off','on'].includes(next.alertTrial)||!require('./not-held.cjs').CHOICES.includes(next.notHeldPriceReviews)||next.alertTrial==='on'&&next.notHeldPriceReviews!=='default'||next.alertTrial==='on'&&(next.watchlistAlerts!=='observe'||next.scope==='paper'||this.config.alertTrial==='on'&&next.scope!==this.config.scope)||next.watchlistMovePct!==null&&(!Number.isFinite(next.watchlistMovePct)||next.watchlistMovePct<.1||next.watchlistMovePct>50))throw new Error('INVALID_SETTINGS');
    // The user's interval range (2026-12-17): a readable refusal, not INVALID_SETTINGS.
    {const e=require('./review-interval.cjs').rangeError(next);if(e)throw new Error(e);}
    require('./guardrails.cjs').validateGuardrails(next);if(!require('./news-events.cjs').MODES.includes(next.newsTrigger))throw new Error('INVALID_SETTINGS');
    require('./ai-models.cjs').settings(next);
    // A Claude model is not a trading model yet (Anthropic provider A1b): refused for the trading review and, through each
    // agent's resolved model, for every other agent (step A2) before anything is saved.
    require('./ai-models.cjs').assertTradingModel(next.openaiModel);
    // Claude trading D-1: with the gate open, a Claude trading model is saved only under the conditions of the D-0 note,
    // section 2. claudeTradingConfirmed belongs to this save only and is never stored. Switching back is always allowed.
    const toClaude=this.vendorOf(next.openaiModel)==='anthropic'&&this.vendorOf(this.config.openaiModel)!=='anthropic',fromClaude=this.vendorOf(next.openaiModel)!=='anthropic'&&this.vendorOf(this.config.openaiModel)==='anthropic';
    // Stop is never refused (2026-11-18): a save that only turns scheduled reviews and order submission off skips the
    // Claude conditions. Before, Stop on Claude with no dry run that counted (or no key, or consent off) threw here and
    // auto trading stayed on.
    const turningOff=Object.keys(value).length>0&&Object.entries(value).every(([k,v])=>(k==='enabled'||k==='autoSubmit')&&v===false);
    if(!turningOff&&this.vendorOf(next.openaiModel)==='anthropic'){const why=this.claudeTradingRefusal(next,{saving:true,switching:toClaude});if(why)throw Object.assign(new Error(why.code),{text:why.text});}
    delete next.claudeTradingConfirmed;{const AM=require('./agent-models.cjs');const claude=AM.AGENTS.filter(a=>a!=='trading').some(a=>this.vendorOf(AM.agentModel(next,a).openaiModel)==='anthropic');AM.validate(next,{claudeAllowed:turningOff||claude&&Boolean(this.completedClaudeDryRun())});}
    if(['sessionKrNxt','sessionUsPre','sessionUsAfter','sessionUsDaytime'].some(k=>typeof next[k]!=='boolean')||!Number.isFinite(next.extendedMaxOrderPct)||next.extendedMaxOrderPct<0.5||next.extendedMaxOrderPct>50||!['pre-open','off','keep'].includes(next.closedMarketReviews)||typeof next.skipUnchanged!=='boolean'||typeof next.degradeNearBudget!=='boolean'||!Number.isInteger(next.maxSkipMinutes)||next.maxSkipMinutes<15||next.maxSkipMinutes>720)throw new Error('INVALID_SETTINGS');
    if(typeof next.scoutAiRequests!=='boolean'||typeof next.scoutEnabled!=='boolean')throw new Error('INVALID_SETTINGS');if(typeof next.screenEtfs!=='boolean'||!Number.isInteger(next.screenStocksPerExchange)||next.screenStocksPerExchange<50||next.screenStocksPerExchange>400)throw new Error('INVALID_SETTINGS');require('./scout-timing.cjs').validate(next);
    // M-6: several open orders (the user's switch, default off) and the most orders one review may place (default 1; at
    // most the highest model ceiling, 22; the selected model's ceiling limits what is used).
    if(typeof next.severalOpenOrders!=='boolean'||!Number.isInteger(next.ordersPerReview)||next.ordersPerReview<1||next.ordersPerReview>ORDERS_PER_REVIEW_MAX)throw new Error('INVALID_SETTINGS');
    if(!Array.isArray(next.newsFeeds)||next.newsFeeds.length>10||next.newsFeeds.some(f=>!f||typeof f.url!=='string'||!/^https:\/\//.test(f.url)||f.url.length>500||typeof(f.label??'')!=='string'||String(f.label??'').length>60)||typeof next.kisNews!=='boolean'||typeof next.usTickerNews!=='boolean'||typeof next.narrativeEnabled!=='boolean'||!Number.isFinite(next.sizingRiskPct)||next.sizingRiskPct<0.1||next.sizingRiskPct>20||!Number.isFinite(next.sizingAtrMultiple)||next.sizingAtrMultiple<0.5||next.sizingAtrMultiple>5)throw new Error('INVALID_SETTINGS');
    if(typeof next.conditionalOrders!=='boolean'||typeof next.trailingStops!=='boolean'||typeof next.conditionalAutoSubmit!=='boolean'||typeof next.creditProtectionApproved!=='boolean'||!Number.isFinite(next.conditionalMaxOrderPct)||next.conditionalMaxOrderPct<1||next.conditionalMaxOrderPct>50||!Number.isFinite(next.conditionalMaxSlippagePct)||next.conditionalMaxSlippagePct<.1||next.conditionalMaxSlippagePct>10||!Number.isFinite(next.conditionalMaxHours)||next.conditionalMaxHours<1||next.conditionalMaxHours>336)throw new Error('INVALID_SETTINGS');
    // Trailing stops switched off (T2): armed trailing stops stay armed as fixed stops at their current level; switched
    // on again they resume from the next quotes (no catch-up of the off time). The two-check memory starts afresh.
    if(Boolean(next.trailingStops)!==Boolean(this.config.trailingStops)){this.trailMemory=new Map();this.trailSeen=new Map();
      // Switched on again (ruling 5): the off time is not caught up; daily bars count only from the next day.
      if(next.trailingStops)try{const T=require('./trailing-stops.cjs'),now=Date.now();for(const o of this.desk.orders(this.watchScope()))if(o.trail&&!o.trail.awaitingFill){const day=T.dayOf(now,T.marketOf(o.symbol));this.desk.update(o,{trail:{...o.trail,watchedDay:day,watchedAt:now,catchUpFrom:[o.trail.catchUpFrom,T.nextDay(day)].filter(Boolean).sort().at(-1),resumedAt:now,...(o.trail.catchUpDue?{catchUpDue:null}:{})}});}}catch{}
      if(!next.trailingStops)try{const n=this.desk.orders(this.watchScope()).filter(o=>o.trail).length;if(n)this.log(randomUUID(),'System','Trailing stops paused',`${n} trailing ${n===1?'stop stays armed at its current level':'stops stay armed at their current levels'}.`);}catch{}}
    if(next.alertTrial!==this.config.alertTrial){if(next.alertTrial==='on'){this.alertTrial.start({scope:this.watchScope(),markets:require('./market-hours.cjs').marketsFor(next.scope)});this.log(randomUUID(),'System','Watchlist alert trial started','Price reviews now come from the selective watchlist rules; the current rule runs in shadow. Every other trigger and all protection are unchanged.');}
      else{const t=this.alertTrial.end('turned off');if(t)this.log(randomUUID(),'System','Watchlist alert trial stopped','Turned off. Price reviews come from the current rule again.');}}
    // Audit item 15 (2026-11-19): only Start arms a session (auto-launch.cjs sets sessionArmed). A save never arms one,
    // including turning "Scheduled reviews" on: it saves the switch, and the schedule runs from the next Start. A save
    // with enabled off disarms. Before, every Engine settings save sent the saved enabled:true and re-armed a session
    // paused after a restart without Start.
    const switchesChanged=next.conditionalAutoSubmit!==this.config.conditionalAutoSubmit||next.autoSubmit!==this.config.autoSubmit;
    // New Claude models M3: another model for any agent, or Start, ends the holds (one more try each).
    const endHolds=value.enabled===true||JSON.stringify(require('./agent-models.cjs').agentModels(next))!==JSON.stringify(require('./agent-models.cjs').agentModels(this.config));
    // Another decision maker or trading model ends a waiting early retry (size-retry.cjs): it belongs to the review that failed.
    const maker=this.tradingMaker();this.config=next;if(this.failedInput&&this.tradingMaker()!==maker)this.failedInput.unsent=false;
    this.revision=(this.revision??0)+1;this.saveConfig();if(endHolds)this.clearModelHolds();this.savedAt=Date.now();if(Object.hasOwn(value,'enabled')&&!next.enabled)this.sessionArmed=false;
    // Orders while stopped, B-3: a switch saved while auto trading runs is the last running value.
    if(switchesChanged)this.refreshWatchRecord();
    // Claude trading D-3 (D-0 note section 8; review C): the switch to Claude makes the first review wait for your press;
    // switching back to another vendor's model clears it.
    if(toClaude)this.setClaudeFirstReview({state:'pending',since:Date.now()});else if(fromClaude)this.setClaudeFirstReview(null);
    return this.getState();
  }
  schedulerStatus(){
    if(this.launching)return {label:'Starting auto trading',detail:'Checking the selected account.'};
    if(this.busy)return {label:'Review in progress',detail:'Waiting for the decision and risk checks to complete.'};
    if(!this.config.enabled)return {label:'Manual reviews only',detail:'Scheduled reviews are disabled in your saved settings.'};
    // Audit item 15: "Paused after restart" only until the first Start of this app run; a session disarmed later (Scheduled
    // reviews turned off and on again) reads "Paused".
    if(!this.sessionArmed)return this.pausedByRestart!==false?{label:'Paused after restart',detail:'Your settings were restored. Use Start auto trading to resume, or run a manual review.'}:{label:'Paused',detail:'Press Start auto trading to resume.'};
    if(this.config.provider==='external')return {label:'Waiting for external agent',detail:'The external agent must send a decision through the bridge.'};
    if(require('./ai-models.cjs').decisionMaker(this.config)==='ai'){const missing=this.missingKey(this.config.openaiModel);if(missing)return {label:'API key required',detail:`Import provider JSON with an ${missing} key for the selected model.`};}
    if(this.config.scope==='paper'&&this.paper.account().paused)return {label:'Paper account paused',detail:'Enable Paper trading to allow scheduled reviews.'};
    if(this.config.scope!=='paper'&&require('./ai-models.cjs').decisionMaker(this.config)==='ai'&&!this.consentFor(this.config.openaiModel))return {label:'Data sharing required',detail:this.consentMessage(this.config.openaiModel)};
    if(require('./ai-models.cjs').decisionMaker(this.config)==='ai'&&this.budgetBlocked(this.config.openaiModel,require('./ai-models.cjs').reservation(this.config)))return {label:'Daily API limit reached',detail:'Review your budget or wait for the next Seoul calendar day.'};
    const hours=this.marketHours();if(!hours.open&&this.config.closedMarketReviews!=='keep'&&hours.next){const fmt=t=>new Date(t).toLocaleString('en-GB',{timeZone:'Asia/Seoul',weekday:'short',hour:'2-digit',minute:'2-digit'}),at=fmt(this.config.closedMarketReviews==='pre-open'?hours.next.at-require('./market-hours.cjs').PRE_OPEN_MS:hours.next.at),name=hours.next.market==='KR'?'Korean':'U.S.';
      // Part B: once the pre-open review ran, the next one is a scheduled review after the open (nextReviewAt).
      const after=this.config.closedMarketReviews==='pre-open'&&this.preOpenRan(hours)?this.nextReviewAt():null;if(after)return {label:'Monitoring',detail:`Markets closed; the pre-open review has run. Next review ${fmt(after)} KST, after the ${name} open.`,closed:true};
      // With "off", an interval or order wait ending after the open gives a later time (Part B review 1, item 5).
      const later=this.config.closedMarketReviews==='off'?this.nextReviewAt():null;if(later&&later>hours.next.at+60000)return {label:'Monitoring',detail:`Markets closed. Next review ${fmt(later)} KST, after the ${name} open.`,closed:true};
      return {label:'Monitoring',detail:this.config.closedMarketReviews==='pre-open'?`Markets closed. Next review ${at} KST, before the ${name} open.`:`Markets closed. Reviews resume at the ${name} open, ${at} KST.`,closed:true};}
    return {label:'Monitoring',detail:'Waiting for the next scheduled review or price-movement trigger.'};
  }
  // Markets in the review scope that accept orders now; Korean holidays come from KIS session checks during reviews.
  // Extended sessions you switched on (live accounts only), as passed to the broker worker and the session schedule.
  // U.S. quotes from a refresh, as price triggers see them. With no U.S. session the app can trade open, a quote is a
  // broker snapshot (overnight the regular feed keeps an old price), so it is stale and starts no review. The regular and
  // daytime feeds can differ by several percent at the same moment, so when a symbol's feed changes, its baselines start
  // again from the new feed's price instead of counting the difference as a move.
  acceptUSQuotes(value){
    const open=value?.marketSession?.open===true,switched=[];
    this.usQuotes=(value?.quotes??[]).map(row=>{const venue=row.venue??'regular',before=this.usVenues.get(row.symbol);this.usVenues.set(row.symbol,venue);
      if(before&&before!==venue&&row.price>0)switched.push(row);return {...row,venue,timestamp:row.retrievedAt,stale:!open};});
    if(switched.length){for(const row of switched)this.lastPrices.set(row.symbol,row.price);this.watches.rebase(this.watchScope(),switched);}
    return this.usQuotes;
  }
  sessionOptions(){return {krNxt:this.config.sessionKrNxt,usPre:this.config.sessionUsPre,usAfter:this.config.sessionUsAfter,usDaytime:this.config.sessionUsDaytime};}
  // The extended sessions the user switched on, for this scope's markets (instruction rewrite: the condition of the
  // extended-session part, so the review's text follows the setting and not the clock). An empty list when none is on.
  extendedSessions(){const o=this.sessionOptions(),markets=require('./market-hours.cjs').marketsFor(this.config.scope);
    return [...(markets.includes('KR')&&o.krNxt?['Nextrade pre- and after-market']:[]),...(markets.includes('US')?[o.usPre&&'U.S. pre-market',o.usAfter&&'U.S. after-market',o.usDaytime&&'U.S. daytime (KIS)'].filter(Boolean):[])];}
  marketHours(now=Date.now()){this.closedDays??=new Set();const closed=new Set([...this.closedDays,...(this.officialClosedDays?.()??[])]);const mh=require('./market-hours.cjs');const base=mh.marketHours(this.config.scope,now,closed);
    const enabled=this.sessionOptions();if(!Object.values(enabled).some(Boolean))return base;
    // An enabled extended session counts as open; the next review opening is the earliest tradable session start.
    const ms=require('./market-sessions.cjs');const environment=this.live?.getConnection?.()?.snapshot?.environment??'mock';const markets=mh.marketsFor(this.config.scope);const opts=m=>({environment,enabled,...(m==='KR'?{closedDays:closed}:{})});
    if(markets.some(m=>{const s=ms.tradableNow(m,now,opts(m));return s&&!s.regular;}))return {...base,open:true,preOpen:null};
    let next=base.next;for(const m of markets){const s=ms.marketStatus(m,now,opts(m));const start=[...s.sessions,...ms.sessionsOn(m,ms.localDay(now+86400000,s.timeZone),opts(m))].filter(x=>x.tradable==='app'&&x.startAt>now).sort((a,b)=>a.startAt-b.startAt)[0];if(start&&(!next||start.startAt<next.at))next={market:m,at:start.startAt};}
    const preOpen=next&&next.at-now<=mh.PRE_OPEN_MS?{market:next.market,at:next.at-mh.PRE_OPEN_MS,key:`${next.market}:${next.at}`}:null;return {...base,next,preOpen};}
  // Whether a session the app can trade is open in this market now (an extended session counts when you switched it on).
  // The end of the app's own regular session today (appEndAt: 15:20 in Korea, 10 minutes before the U.S. close) and the
  // market's close (closeAt), or null.
  sessionEnds(market,now=Date.now()){try{const ms=require('./market-sessions.cjs');const environment=this.live?.getConnection?.()?.snapshot?.environment??'mock';
    const closed=new Set([...(this.closedDays??[]),...(this.officialClosedDays?.()??[])]);const r=ms.marketStatus(market,now,{environment,enabled:this.sessionOptions(),...(market==='KR'?{closedDays:closed}:{})}).regular;
    return Number.isFinite(r?.appEndAt)&&Number.isFinite(r?.endAt)?{appEndAt:r.appEndAt,closeAt:r.endAt}:null;}catch{return null;}}
  appEndAt(market,now=Date.now()){return this.sessionEnds(market,now)?.appEndAt??null;}
  sessionOpen(market,now=Date.now()){return Boolean(this.currentSession(market,now));}
  // The session the order path uses for a market at now (market-sessions tradableNow), or null.
  currentSession(market,now=Date.now()){const ms=require('./market-sessions.cjs');const environment=this.live?.getConnection?.()?.snapshot?.environment??'mock';
    const closed=new Set([...(this.closedDays??[]),...(this.officialClosedDays?.()??[])]);return ms.tradableNow(market,now,{environment,enabled:this.sessionOptions(),...(market==='KR'?{closedDays:closed}:{})});}
  // Review at the open for waiting decisions (design 2026-12-21-open-review): a Buy or Sell decided while its market was closed
  // is decided again about a minute after that market's session opens (OPEN_REVIEW_DELAY_MS), once every waiting symbol has a
  // quote from after the open or 5 minutes more have passed. Once per market and session start (openKeys, saved in the review
  // clock before the review starts), and only while no review has started since that start. Nothing is executed from the
  // stored decision: the review is the ordinary one. No waiting decision: null, and nothing changes.
  openReviewDue(now=Date.now()){if(this.config.scope==='paper')return null;const rows=this.pending.waiting(this.watchScope());if(!rows.length)return null;
    const {marketOf}=require('./pending-decisions.cjs');const quotes=this.liveQuotes();
    const quotedAt=q=>Math.max(...[q?.receivedAt,q?.retrievedAt,q?.timestamp].map(v=>typeof v==='number'?v:Date.parse(v??'')).filter(Number.isFinite),-Infinity);
    for(const m of require('./market-hours.cjs').marketsFor(this.config.scope)){const mine=rows.filter(p=>marketOf(p.symbol)===m);if(!mine.length||!this.sessionOpen(m,now))continue;
      const s=this.currentSession(m,now);if(!s)continue;const key=`${m}:${s.startAt}`;if(this.openKeys?.[m]===key||(this.reviewStart??0)>=s.startAt)continue;
      const before=mine.filter(p=>p.createdAt<s.startAt);if(!before.length||now<s.startAt+OPEN_REVIEW_DELAY_MS)continue;
      if(now<s.startAt+OPEN_REVIEW_DELAY_MS+OPEN_REVIEW_QUOTE_WAIT_MS&&!before.every(p=>quotedAt(quotes.find(q=>q?.symbol===p.symbol))>s.startAt))continue;
      return {market:m,key,session:s,decisions:before};}
    return null;}
  // When the tick would start that review, for Home's next review time: per market with a waiting decision, its open session
  // (now, if its review has not run) or its next one, plus OPEN_REVIEW_DELAY_MS; the quote wait is not foreseen. clock: a
  // session clock (session-clock.cjs); without one (the tests' fixed hours) only the session open now.
  openReviewAt(now,clock,rows=this.pending.waiting(this.watchScope()),{reviewStart=this.reviewStart,lastRun=this.lastRun}={}){if(this.config.scope==='paper'||!rows.length)return null;const {marketOf}=require('./pending-decisions.cjs');let best=null;
    for(const m of require('./market-hours.cjs').marketsFor(this.config.scope)){const mine=rows.filter(p=>marketOf(p.symbol)===m);if(!mine.length)continue;
      // A row counts for a session only while it is still waiting when that review would start (review 1, item 2).
      const due=s=>this.openKeys?.[m]!==`${m}:${s.startAt}`&&(reviewStart??0)<s.startAt&&mine.some(p=>p.createdAt<s.startAt&&p.expiresAt>s.startAt+OPEN_REVIEW_DELAY_MS);
      const sessionAt=t=>clock?.session?clock.session(m,t):t===now&&this.sessionOpen(m,now)?this.currentSession(m,now):null;
      let s=sessionAt(now),at=null;if(s&&!this.sessionOpen(m,now))s=null;
      if(s&&due(s))at=s.startAt+OPEN_REVIEW_DELAY_MS;
      else if(clock?.session)for(const b of clock.boundaries(now,now+7*86400000,[m])){const n=clock.session(m,b);if(n&&n.startAt!==s?.startAt&&n.startAt>now){if(due(n))at=n.startAt+OPEN_REVIEW_DELAY_MS;break;}}
      if(at!=null)best=best==null?at:Math.min(best,at);}
    return best==null?null:Math.max(best,now,lastRun+60000);}
  noteSessions(context){const {krOpen,seoulDay}=require('./market-hours.cjs');const kr=context?.environment==='kis-combined'?context.markets?.find(m=>m.market==='KR')?.marketSession:this.config.scope==='kis'?context?.marketSession:null;
    if(kr&&kr.open===false&&kr.status==='closed'&&krOpen(Date.now(),this.closedDays??=new Set()))this.closedDays.add(seoulDay(Date.now()));}
  // When the next scheduled review is due: while markets are closed, the pre-open review or the open itself.
  // The pre-open review already ran for the next open: the next one is a scheduled review after that open.
  // The scheduled interval counts from the start of the last review that ran or was skipped (the user, 2026-11-25:
  // "measured from the start of the review not after the review finished"); a failed review counts from its failure.
  // Everything else (the 60-second rest, order waits, trigger waits, the emergency retry) counts from its end (lastRun).
  // The next regular-session open of a market in scope after now (a market open now: its next session), or null. A choice
  // longer than the user's normal interval ends there (review interval rule 6); that open starts no review of its own.
  nextRegularOpen(now=Date.now()){try{const mh=require('./market-hours.cjs');const closed=new Set([...(this.closedDays??[]),...(this.officialClosedDays?.()??[])]);
    const at=mh.marketHours(this.config.scope,now,closed).markets.map(m=>{let s=now;if(m.open){for(let i=0;i<96&&mh.nextOpen(m.market,s,closed)<=s+60000;i++)s+=1800000;}return mh.nextOpen(m.market,s,closed);}).filter(t=>Number.isFinite(t)&&t>now);
    return at.length?Math.min(...at):null;}catch{return null;}}
  scheduleBase(){return this.lastStart>0?Math.min(this.lastStart,this.lastRun||this.lastStart):this.lastRun;}
  nextReviewAt(){if(!this.config.enabled||!this.sessionArmed)return null;this.restoreClock();const next=this.reviewTimeFrom({base:this.scheduleBase(),lastRun:this.lastRun,reviewStart:this.reviewStart});return this.earlyRetryStart(next)??next;}
  // The interval the tick measures against now.
  intervalMs(){return this.reviewInterval.get(this.watchScope(),this.config,{lastStart:this.reviewStart}).minutes*60000*this.slowFactor();}
  // Who decides the trading reviews: the decision maker and, for the AI, its model.
  tradingMaker(){return `${this.config.provider}|${this.agentModel('trading').openaiModel}`;}
  // When the early retry after a size failure may start (size-retry.cjs), or null: not before a wait of the trading model's
  // provider or the format backoff ends, none when the scheduled review comes first, and none unless the AI decides.
  earlyRetryAt(){const f=this.failedInput,scope=this.watchScope();if(f?.scope!==scope||!f.unsent||f.earlyTried||require('./ai-models.cjs').decisionMaker(this.config)!=='ai'||this.emergencyState().active)return null;
    const interval=this.intervalMs(),at=Math.max(require('./size-retry.cjs').earlyRetryAt(f,{interval,last:this.lastEarlyRetry?.scope===scope?this.lastEarlyRetry.at:0}),this.reviewBackoff().until??0,this.providerWaitFor(this.agentModel('trading').openaiModel)||0);
    return at<this.scheduleBase()+interval?at:null;}
  // The same for Home: the time the tick really starts it (open markets, the order wait), or null when next comes first.
  earlyRetryStart(next){try{const e=this.earlyRetryAt();if(e==null||next==null)return null;let at=Math.max(Date.now(),e,this.lastRun+60000);const closed=()=>this.config.closedMarketReviews==='keep'?null:(h=>h.open?null:h)(this.marketHours(at));
    let h=closed();if(h){if(!h.next)return null;at=h.next.at;}const defer=this.deferForPendingOrder(at);if(defer){at=Math.max(at,defer.until);h=closed();if(h){if(!h.next)return null;at=h.next.at;}}
    return at<next?at:null;}catch{return null;}}
  // The same from given clocks: base (the interval counts from it), lastRun (the 60-second rest) and reviewStart. keepMemo
  // false: an estimate for a review still running (keepAliveBound), which leaves the kept answer alone.
  reviewTimeFrom({base,lastRun,reviewStart,keepMemo=true}){const emergency=this.emergencyState().active;
    const chosen=this.reviewInterval.get(this.watchScope(),this.config,{lastStart:reviewStart}),slow=this.slowFactor(),interval=Math.max(60000,emergency?60000:chosen.minutes*60000*slow);
    // A choice that ends before the review it would give (a longer one at an open, review 1 item 5; a shorter one at its hour
    // mark once a review has started since it was set, review 3): the tick measures against normal from its end, so the
    // review is due at max(end, start + normal), with the values of this moment; the rest and the order wait apply after.
    // A shorter choice with no review since it was set has no end here: it gives that review (start + choice).
    const until=!emergency&&chosen.until&&Number.isFinite(chosen.normal)&&(chosen.minutes>chosen.normal||reviewStart>(chosen.updatedAt??0))?Date.parse(chosen.until):NaN;
    const dueFrom=()=>Number.isFinite(until)&&until<base+interval?Math.max(until,base+Math.max(60000,chosen.normal*60000*slow)):base+interval;
    if(emergency)return Math.max(Date.now(),dueFrom(),lastRun+60000);
    // Part B (review interval, review 2): the time the tick really starts the next scheduled review, for every setting. The
    // tick runs one only while a session is open (unless "keep"), once the interval in force has passed since the start, a
    // minute after the last review, and once an order wait has ended or the open markets have changed since the review;
    // with "pre-open", the pre-open review runs at its window whatever the interval. Triggers and fills stay unforeseeable.
    const mode=this.config.closedMarketReviews,gated=mode!=='keep',PRE=require('./market-hours.cjs').PRE_OPEN_MS,now=Date.now();
    const intervalAt=t=>Number.isFinite(until)&&t>=until?Math.max(60000,chosen.normal*60000*slow):interval;
    // The time as the interval alone gives it (cccfbe48), for when no open is found within a week (Part B review 1, item 3).
    const plain=()=>{const due=Math.max(now,dueFrom(),lastRun+60000);const defer=this.deferForPendingOrder(now);return defer?Math.max(due,defer.until):due;};
    // Kept for at most a minute and dropped when the clock goes back (Part B review 1, item 2): within it, the answer is the
    // first time from now that qualifies and holds while nothing it reads changes.
    const environment=this.live?.getConnection?.()?.snapshot?.environment??'mock',closedDays=new Set([...(this.closedDays??[]),...(this.officialClosedDays?.()??[])]);
    let waiting=[];if(this.config.scope!=='paper')try{waiting=this.pending.waiting(this.watchScope());}catch{}
    const key=JSON.stringify([mode,base,lastRun,reviewStart,this.preOpenKey??null,this.reviewSessionKey??null,this.config.scope,this.sessionOptions(),environment,[...closedDays],chosen.minutes,chosen.normal??null,chosen.until??null,chosen.updatedAt??null,slow,this.severalOpenNow?.()??false,this.pendingOrders(now).map(o=>[o.id,o.status,o.day??null]),waiting.map(p=>[p.id,p.symbol,p.createdAt]),this.openKeys??{}]);
    const memo=this.nextReviewMemo;if(keepMemo&&memo?.key===key&&now>=memo.made&&now-memo.made<60000&&now<memo.at)return memo.at;
    // Market hours from each market's session rows, read once (session-clock.cjs): the same answers as marketHours and
    // sessionKey, asked only at session boundaries (Part B review 1, item 1).
    const clock=this.marketClock({closedDays,environment});
    // The review at the open for waiting decisions, when it comes first (design 2026-12-21-open-review).
    const opening=waiting.length?this.openReviewAt(now,clock,waiting,{reviewStart,lastRun}):null;
    const keep=at=>{if(opening!=null&&opening<at)at=opening;if(keepMemo)this.nextReviewMemo={key,at,made:now};return at;};
    const preOpenOf=h=>mode==='pre-open'&&h.next&&this.preOpenKey!==`${h.next.market}:${h.next.at}`?Math.max(now,h.next.at-PRE):null;
    const hoursNow=clock.hours(now);if(gated&&!hoursNow.open&&hoursNow.next){const p=preOpenOf(hoursNow);if(p!=null)return keep(p);}
    let t=Math.max(now,dueFrom(),lastRun+60000),found=null;
    for(let i=0;i<32&&found==null;i++){
      if(t-base<intervalAt(t)){t=base+intervalAt(t);continue;}
      if(gated){const h=clock.hours(t);if(!h.open){if(!h.next)return keep(plain());const p=preOpenOf(h);if(p!=null){found=Math.max(t,p);break;}t=h.next.at;continue;}}
      const defer=this.deferForPendingOrder(t,clock.sessionKey);if(!defer){found=t;break;}
      // Released at its end, or once the open markets differ from the review's (the first change before the end).
      const was=this.reviewSessionKey;t=was?clock.first(t,defer.until,x=>clock.sessionKey(x)!==was)??defer.until:defer.until;}
    if(found==null)found=t;
    // With "pre-open", a closed time before that brings the pre-open review of the open after it first, also another market's
    // when one market's pre-open review has run (Part B review 1, item 4).
    if(mode==='pre-open')for(const b of clock.boundaries(now,found)){if(clock.open?.(b)??clock.hours(b).open)continue;const h=clock.hours(b);if(h.open)continue;const p=preOpenOf(h);if(p==null||p>=found)continue;
      const at=Math.max(b,p),there=clock.hours(at);if(!there.open&&there.next?.at===h.next.at)return keep(at);}
    return keep(found);}
  // Hourly cache, stage B: whether a review starting at `startedAt` writes its instructions with the one-hour lifetime: on a
  // Claude trading model, with auto trading on and started, no loss-limit response running, a scheduled interval of an hour
  // or less (the agent's, doubled near the budget), and a market in scope with a session the app trades open when the next
  // scheduled review starts (start + interval); or, for a longer gap, when keep-alives can bridge it (keepAliveBound).
  // Otherwise the five-minute lifetime, as before.
  cacheHourFor(startedAt,model=this.config.openaiModel,most=this.keepAliveBound(startedAt,model)){return most>0;}
  hourMarkFor(startedAt,model){try{if(this.vendorOf(model)!=='anthropic'||!this.config.enabled||!this.sessionArmed||this.config.scope==='paper')return false;
    if(this.emergencyState().active)return false;const interval=this.reviewInterval.get(this.watchScope(),this.config,{lastStart:this.reviewStart}).minutes*60000*this.slowFactor();if(!(interval>0&&interval<=3600000))return false;
    const at=startedAt+interval;return this.scoutMarkets().some(m=>this.sessionOpen(m,at));}catch{return false;}}
  // How many keep-alives may follow a review started at startedAt: 2 as before when the next one is within the hour
  // (hourMarkFor); for a longer gap (design 4) at most keepAliveMost, when all it takes can be sent; 0: no one-hour lifetime.
  // The next review's time is an estimate (the AI may change its interval, an order wait may begin); keepAliveTick reads it
  // again before each keep-alive. None after a failure, which turns them off until the app restarts (keepAliveOff). The entry
  // can be read (alive) when a request of its review was answered or a keep-alive read it, and its hour has a minute left at
  // the time the request leaves.
  keepAliveBound(startedAt,model=this.config.openaiModel){if(this.hourMarkFor(startedAt,model))return KEEP_ALIVE_MAX;
    try{if(this.vendorOf(model)!=='anthropic'||!this.config.enabled||!this.sessionArmed||this.config.scope==='paper'||this.keepAliveOff||this.emergencyState().active)return 0;
      const next=this.reviewTimeFrom({base:startedAt,lastRun:startedAt,reviewStart:startedAt,keepMemo:false});if(!(next-startedAt>3600000))return 0;
      const e=this.keepAliveEntry,alive=Boolean(e&&!e.stopped&&e.model===model&&(e.pings>0||this.cacheHourReview?.ok===true)&&Math.max(startedAt,Date.now())<Math.max(e.at,e.lastPingAt??0)+59*60000&&e.stamp===this.prefixStamp());
      const most=keepAliveMost(model,alive),need=this.keepAlivesNeeded(startedAt,next,most);return need>0&&need<=Math.min(most,this.keepAliveCallsLeft())?most:0;}catch{return 0;}}
  // The keep-alives from `from` (the entry written or renewed) to the review at `next`, one every 55 minutes; Infinity when
  // more than most are needed or one falls where none may be sent (keepAliveAllowed).
  keepAlivesNeeded(from,next,most){const n=Math.ceil((next-from)/KEEP_ALIVE_AFTER_MS)-1;if(n>most)return Infinity;
    for(let i=1;i<=n;i++)if(!this.keepAliveAllowed(from+i*KEEP_ALIVE_AFTER_MS,next))return Infinity;return Math.max(0,n);}
  // Not through the hours when every market the app trades is closed: a session open then, or the review within the hour.
  keepAliveAllowed(at,next){return next-at<=3600000||this.scoutMarkets().some(m=>this.sessionOpen(m,at));}
  // With a daily cap on Claude calls, keep-alives between longer gaps take at most a fifth of it.
  keepAliveCallsLeft(){const l=vendorLimits(this.config,'anthropic');if(l.unlimitedCalls)return Infinity;
    return Math.max(0,Math.floor(0.2*l.maxCallsPerDay)-this.db.prepare("SELECT COUNT(*) n FROM ai_calls WHERE day=? AND json_extract(payload,'$.kind')='keep-alive'").get(seoulDate()).n);}
  // One line when the next review starts, for the keep-alives of a longer gap (the first had its own line);
  // when they stopped before it, that and why.
  noteKeepAlives(id,e){if(!(e?.most>KEEP_ALIVE_MAX&&e.pings>0))return;const usd=e.micro/1e6;
    const why=e.stopped??(e.stamp!==this.prefixStamp()?'settings changed':Date.now()>=Math.max(e.at,e.lastPingAt??0)+3600000?'lapsed':null);if(!why&&e.pings<2)return;
    const sum=`${e.pings} request${e.pings===1?'':'s'}${Number.isFinite(usd)?`, about $${usd.toFixed(usd<.1?3:2)} in all`:', cost not known'}`;
    if(!why){this.log(id,'System','Kept the saved instructions until this review',sum+'.');return;}
    this.log(id,'System','Keeping the saved instructions stopped',`${sum}, then stopped: ${{lapsed:'more than an hour passed without one','settings changed':'a setting changed',failed:'a request failed',wrote:'they had not been kept'}[why]??'a request could not be used'}. This review writes the instructions again.`);}
  // Hourly cache, stage C: what the instructions are made from (the settings and the account's exposure policy, which sets
  // the short-selling text). Any change since the entry was written: no keep-alive.
  prefixStamp(){let policy=null;try{policy=this.live?.exposure?.policy?.(this.live.identity())??null;}catch{}const {phoneControl:_phone,...config}=this.config;return JSON.stringify({config,policy});}
  // The keep-alive (stage C). About 55 minutes after the entry was written by a review (its start) or renewed by a keep-alive,
  // at most 2 in a row without a review, and only while: the entry was written with the one-hour lifetime by this trading
  // model and nothing that shapes it changed; auto trading runs on Claude; a scheduled review is due within the hour with a
  // session the app trades open then; no review runs; the provider is not waiting; the daily budget and call cap allow it.
  // It is not a review: it reads no decision, stores no review, sets no review clock and never delays one.
  keepAliveTick(now=Date.now()){const e=this.keepAliveEntry;if(!e||e.stopped||this.keepAliveOff||this.keepAliveBusy||this.busy)return;
    const base=Math.max(e.at,e.lastPingAt??0),most=e.most??KEEP_ALIVE_MAX,longer=most>KEEP_ALIVE_MAX;if(now<base+KEEP_ALIVE_AFTER_MS||e.pings>=most)return;if(now>=base+3600000){e.stopped='lapsed';return;}
    const model=this.config.openaiModel;if(model!==e.model||this.vendorOf(model)!=='anthropic'||require('./ai-models.cjs').decisionMaker(this.config)!=='ai'||!this.config.enabled||!this.sessionArmed||this.config.scope==='paper')return;
    if(this.prefixStamp()!==e.stamp){e.stopped='settings changed';return;}
    const next=this.nextReviewAt();if(!next||next<=now)return;
    // A longer gap: this one may be sent now, and with those still to come the bound holds for the review as now expected.
    if(longer){if(!this.keepAliveAllowed(now,next)||e.pings+1+this.keepAlivesNeeded(now,next,most)>most||this.keepAliveCallsLeft()<1)return;}
    else if(next-now>3600000||!this.scoutMarkets().some(m=>this.sessionOpen(m,next)))return;
    if(this.providerWaitFor(model)||this.reviewDryRunMissing(model,{unknown:true}))return;const reserve=keepAliveReserve(model);if(this.budgetBlocked(model,reserve))return;
    this.keepAliveBusy=true;void this.keepAlive(e,model,reserve,base+3600000).catch(()=>{e.stopped??='unexpected';}).finally(()=>{this.keepAliveBusy=false;});}
  async keepAlive(e,model,reserve,deadline){const id=randomUUID(),day=seoulDate(),at=Date.now();
    try{this.reserveCall({openaiModel:model},reserve,id,day,JSON.stringify({kind:'keep-alive',model,reservedMicro:reserve,status:'pending',timestamp:at}));}catch{return;}
    let r;try{r=await this.provider.request('keep-alive',{options:{openaiModel:model,notBefore:e.at,deadline}});}
    catch(error){try{require('./ai-accounting.cjs').settle(this.db,'ai_usage',day,id,{model,usage:null},'failed-or-uncertain');}catch{}e.stopped='failed';this.keepAliveOff='failed';
      if(!this.keepAliveFailLogged){this.keepAliveFailLogged=true;this.log(id,'System','Keeping the saved instructions failed',`Anthropic did not take the request that keeps the saved instructions${error?.detail?.status?` (HTTP ${error.detail.status}${error.detail.type?', '+error.detail.type:''})`:''}. It is not tried again this session; reviews are not affected, and the next one writes the instructions again.`);}return;}
    // An answer of no known shape (follow-up 1): the request may have been sent, so the row is settled as uncertain (it keeps
    // its reservation) and the entry stops.
    if(!r||typeof r!=='object'||!r.skipped&&!(r.cache&&typeof r.cache==='object')){try{require('./ai-accounting.cjs').settle(this.db,'ai_usage',day,id,{model,usage:null},'failed-or-uncertain');}catch{}e.stopped='unexpected';return;}
    if(r.skipped){this.releaseCall(model,reserve,id,day);e.stopped=r.skipped==='LATE'?'lapsed':String(r.skipped).toLowerCase();return;}
    try{require('./ai-accounting.cjs').settle(this.db,'ai_usage',day,id,r,'completed');}catch{}
    const usd=require('./ai-models.cjs').costDetails(r.model??model,r.usage)?.micro;const cost=Number.isFinite(usd)?`about $${(usd/1e6).toFixed(usd<100000?3:2)}`:'cost not known';
    if(r.cache?.read>0&&!(r.cache.write>0)){e.pings++;e.lastPingAt=at;e.micro=(e.micro??0)+(Number.isFinite(usd)?usd:NaN);if(e.most>KEEP_ALIVE_MAX&&e.pings>1)return;this.log(id,'Program','Kept the saved instructions for the next review',`${cost}. ${r.cache.read.toLocaleString('en-US')} tokens read from the saved instructions, none written.`);return;}
    e.stopped='wrote';this.log(id,'System','Keeping the saved instructions stopped',`The request read ${(r.cache?.read??0).toLocaleString('en-US')} tokens and wrote ${(r.cache?.write??0).toLocaleString('en-US')}, so the saved instructions had not been kept (${cost}). No more of these until the next review writes them again.`);}
  // A keep-alive that sent nothing (skipped in the client): its reservation and its call are taken back, its row removed.
  // Follow-up 2: only a row still pending is taken back; an id never reserved, or a row already settled, changes nothing.
  releaseCall(model,reserve,callId,day){const vendor=this.vendorOf(model);this.db.exec('BEGIN IMMEDIATE');try{
    const gone=this.db.prepare("DELETE FROM ai_calls WHERE id=? AND json_extract(payload,'$.status')='pending'").run(callId).changes;if(gone!==1){this.db.exec('COMMIT');return false;}
    this.db.prepare('UPDATE ai_usage SET calls=MAX(calls-1,0),reservedMicro=MAX(reservedMicro-?,0) WHERE day=?').run(reserve,day);
    this.db.prepare('UPDATE ai_usage_vendor SET calls=MAX(calls-1,0),reservedMicro=MAX(reservedMicro-?,0) WHERE day=? AND vendor=?').run(reserve,day,vendor);
    this.db.exec('COMMIT');return true;}catch{try{this.db.exec('ROLLBACK');}catch{}return false;}}
  // Why the keep-alive did or did not fire, for the runtime state (the planner reads it from the live record).
  keepAliveView(){const e=this.keepAliveEntry;return {off:this.keepAliveOff??null,entry:e?{at:e.at,most:e.most??KEEP_ALIVE_MAX,pings:e.pings,lastPingAt:e.lastPingAt,stopped:e.stopped??null}:null};}
  preOpenRan(hours=this.marketHours()){return Boolean(hours.next)&&this.preOpenKey===`${hours.next.market}:${hours.next.at}`;}
  // Near the daily AI budget, scheduled reviews run at twice the interval instead of stopping (tick and nextReviewAt).
  // The 80% slowdown follows the trading model's provider: its limits and its usage today (B1).
  slowFactor(){const v=this.vendorOf(this.config.openaiModel);return require('./ai-models.cjs').decisionMaker(this.config)==='ai'&&this.config.degradeNearBudget&&require('./token-saver.cjs').nearBudget(vendorLimits(this.config,v),this.vendorUsage(v))?2:1;}
  executionState(){const selected=this.config.scope==='both'?[['KR',this.live],['US',this.usLive]]:this.config.scope==='paper'?[['Paper',{enabled:!this.paper.account().paused,autoEnabled:true}]]:[[this.config.scope==='us'?'US':'KR',this.config.scope==='us'?this.usLive:this.live]];const markets=selected.map(([market,engine])=>({market,enabled:Boolean(engine?.enabled),automatic:Boolean(engine?.enabled&&engine?.autoEnabled)}));const describe=market=>(market==='US'?'U.S.':market==='KR'?'Korea':market);const blocked=markets.filter(row=>!row.enabled||this.config.autoSubmit&&!row.automatic);return {label:!this.config.autoSubmit?'Approval first':blocked.length?'Automatic requested · waiting for activation':'Automatic execution ready',detail:markets.map(row=>describe(row.market)+': '+(!row.enabled?'orders off':!this.config.autoSubmit?'approval first':row.automatic?'automatic orders enabled':'automatic orders off; approval required')).join(' · '),markets};}
  emergencyState(){const candidates=this.config.scope==='both'?[{market:'KR',loss:this.live?.getState().loss},{market:'US',loss:this.usLive?.getState().loss}]:[{market:this.config.scope==='us'?'US':'KR',loss:this.config.scope==='paper'?this.paper.getState().loss:(this.config.scope==='us'?this.usLive:this.live)?.getState().loss}];const selected=candidates.find(row=>row.loss?.breached)??candidates[0];return {active:candidates.some(row=>row.loss?.breached),scope:this.config.scope,currency:selected.market==='US'?'USD':'KRW',activeMarkets:candidates.filter(row=>row.loss?.breached).map(row=>row.market),ambiguousMarkets:candidates.filter(row=>row.loss?.ambiguous).map(row=>row.market),unavailableMarkets:candidates.filter(row=>row.loss?.unavailable).map(row=>row.market),lateMarkets:candidates.filter(row=>row.loss?.restrictedForDay).map(row=>row.market),...(w=>w.length?{waitingMarkets:w}:{})(candidates.filter(row=>row.loss?.waiting).map(row=>row.market)),loss:selected.loss??null,reviewIntervalSeconds:60,objective:'Prioritize justified loss reduction after costs. Reassess both markets when selected; respect native currencies, broker capacity, hours and approval. Do not chase losses.'};}
  // S1: armed orders whose send waits for an unopened day, for Home. The day opened: the wait ends and the order is checked at
  // once (syncDayWaits, every 5 seconds). unopenedMarkets: the markets whose day KIS keeps unopened while the app may trade.
  dayWaitOrders(){const open={};const shut=m=>open[m]??=(()=>{const e=m==='US'?this.usLive:this.live;try{return {shut:e?.dayNotSet?.()===true,day:e?.day?.()??null};}catch{return {shut:false};}})();
    return this.desk.orders(this.watchScope()).filter(o=>o.dayWait&&!o.dayWait.unmet&&o.waiting!=='market closed').map(o=>({order:o,...shut(/:/.test(o.symbol)?'US':'KR')})).filter(x=>x.shut&&x.day===x.order.dayWait.day).map(x=>x.order);}
  syncDayWaits(){const waiting=this.desk.orders(this.watchScope()).filter(o=>o.dayWait);if(!waiting.length)return;const still=new Set(this.dayWaitOrders().map(o=>o.id));
    for(const o of waiting){const e=/:/.test(o.symbol)?this.usLive:this.live;let shut=true;try{shut=e?.dayNotSet?.()===true&&e.day()===o.dayWait.day;}catch{}if(!still.has(o.id)&&!shut)this.desk.update(o,{dayWait:null,...(o.waiting===DAY_WAIT?{waiting:null,nextCheckAt:0}:{})});}}
  unopenedMarkets(){return [['KR',this.live],['US',this.usLive]].filter(([m,e])=>require('./watch-while-stopped.cjs').inScope(this.config.scope,m)&&e?.dayUnopened?.()===true&&!this.marketHalted(e)).map(([m])=>m);}
  // Of those, the ones Home names in red: a session the app may trade in is open now, or an armed order there is waiting. On an
  // ordinary night with the market closed only the market's own panel says it.
  unopenedNow(markets=this.unopenedMarkets()){if(!markets.length)return [];const hit=new Set(this.dayWaitOrders().map(o=>/:/.test(o.symbol)?'US':'KR'));return markets.filter(m=>hit.has(m)||(()=>{try{return this.sessionOpen(m);}catch{return true;}})());}
  // B2: the markets whose loss check has waited for KIS for 3 hours, or waits while their regular session is open, for Home's
  // attention list. An ordinary night ends well before. Timed from when this run first saw the wait (or from a Start in it).
  lossWaits(now=Date.now(),e=this.emergencyState()){const seen=this.lossWaitSince??={};for(const m of Object.keys(seen))if(!e.waitingMarkets?.includes(m))delete seen[m];
    return (e.waitingMarkets??[]).map(market=>{let l=null;try{const g=(market==='US'?this.usLive:this.live).getState();l=g.loss;seen[market]??=Number(g.policy?.baselineWaiting?.since)||now;}catch{seen[market]??=now;}
      let open=false;try{open=require('./market-hours.cjs').regularOpen(market,now,this.closedDays??new Set())===true;}catch{}return {market,since:seen[market],unopened:l?.unopened===true,open};}).filter(w=>w.open||now-w.since>=LOSS_WAIT_LONG_MS);}
  observeEmergency(emergency){if(emergency.active!==Boolean(this.lastEmergencyActive)||emergency.active&&emergency.scope!==this.lastEmergencyScope){this.lastEmergencyActive=emergency.active;this.lastEmergencyScope=emergency.scope;this.emergencyStartedAt=emergency.active?Date.now():null;this.log(randomUUID(),'Risk',emergency.active?'Emergency mode entered':'Emergency mode cleared',JSON.stringify(emergency));}}
  // Headlines about your symbols first; general headlines are trimmed when the market narrative already summarizes them.
  // Market stories covered by many outlets in the last 24 hours (electron/news-stories.cjs), recomputed at most every
  // ten minutes. Given to reviews, the scout and the narrative whatever the portfolio holds.
  // Live bid/ask for the symbols a review is most likely to act on (holdings, scout targets, review watches; at most
  // eight), read just before the review and only while that symbol's regular session is open. Background for skipping.
  // A book older than five minutes, or of unknown age, is kept but marked stale; the feed's delay note is kept.
  async attachOrderBooks(context){
    if(context.environment==='local-paper'||!this.evidence)return;
    const session=market=>context.environment==='kis-combined'?context.markets?.find(m=>m.market===market)?.marketSession:context.marketSession;
    const regular=market=>{const s=session(market);return s?.open===true&&s?.session?.regular!==false;};
    const universe=new Set((context.universe??[]).map(r=>r.symbol));
    const wanted=[...Object.entries(context.positions??{}).filter(([,p])=>p?.quantity>0).map(([s])=>s),...(context.scoutPlan?.targets??[]).map(t=>t.symbol),...(context.reviewWatches??[]).map(w=>w.symbol)];
    const symbols=[...new Set(wanted)].filter(s=>universe.has(s)&&regular(/^\d{6}$/.test(s)?'KR':'US')).slice(0,8);if(!symbols.length)return;
    const books=await Promise.all(symbols.map(symbol=>this.evidence.get({symbol,dataset:'order_book'},context).catch(()=>null)));
    const STALE_SECONDS=300;const available=books.filter(b=>b?.status==='available'&&b.data);
    const rows=available.map(b=>{const age=Number.isFinite(b.data.ageSeconds)?b.data.ageSeconds:null;return {symbol:b.symbol,bid:b.data.bid,ask:b.data.ask,bidSize:b.data.bidSize,askSize:b.data.askSize,spreadPct:b.data.spreadPct,quoteTime:b.data.quoteTime??null,ageSeconds:age,stale:age==null||age>STALE_SECONDS,...(age==null?{ageUnknown:true}:{})};});
    if(rows.length)context.orderBooks={readAt:new Date(Math.max(...available.map(b=>b.retrievedAt??0))||Date.now()).toISOString(),staleAfterSeconds:STALE_SECONDS,delay:available.find(b=>b.delay)?.delay??null,books:rows};
  }
  async reconcileOpenOrders(){
    for(const [market,engine] of [['KR',this.live],['US',this.usLive]]){if(!engine?.orderReconciliation?.())continue;try{await engine.reconcile();}catch{}this.observeReconcile(market,engine.reconcileHealth);}
  }
  // A deposit or withdrawal found in the balance, not recorded by the user: one log entry and one alert.
  noteDetectedFlow(flow){
    const amount=flow.currency==='USD'?`$${Math.abs(flow.amount).toLocaleString('en-US')}`:`₩${Math.abs(flow.amount).toLocaleString('en-US')}`;
    const message=`${flow.amount>0?'Deposit':'Withdrawal'} detected: ${flow.market==='US'?'U.S.':'Korean'} cash ${flow.amount>0?'rose':'fell'} by ${amount} with no matching trade on ${flow.day}. Until you confirm or remove it, it counts as a ${flow.amount>0?'deposit':'withdrawal'}; if it was income, Performance shows the returns both ways. Confirm or remove it under Performance → Deposits & withdrawals.`;
    this.log(randomUUID(),'System',flow.amount>0?'Deposit detected':'Withdrawal detected',message);try{this.notify?.('flow-'+flow.id,message);}catch{}
  }
  // One alert per episode when open-order statuses cannot be confirmed with KIS after three checks; cleared on success.
  observeReconcile(market,health){
    this.reconcileAlerts??={};if(!health?.failures){this.reconcileAlerts[market]=false;return;}
    if(health.failures<3||this.reconcileAlerts[market])return;this.reconcileAlerts[market]=true;
    const message=`Order status could not be confirmed with KIS (${market}, ${health.error}) after ${health.failures} checks. An open order may already be filled; new ${market} orders, including stop-losses, are blocked until it is confirmed. Check the order in the KIS app.`;
    this.log(randomUUID(),'System','Order status not confirmed',message);try{this.notify?.('reconcile-'+market+'-'+health.since,message);}catch{}
  }
  topStories(now=Date.now()){
    if(this.storiesCache&&now-this.storiesCache.at<10*60000)return this.storiesCache.value;
    let value=[];try{const events=this.db.prepare('SELECT payload,firstSeenAt FROM news_events WHERE firstSeenAt>=?').all(now-7*86400000).map(r=>({...JSON.parse(r.payload),firstSeenAt:r.firstSeenAt}));value=require('./news-stories.cjs').topStories(events,now);}catch{}
    this.storiesCache={at:now,value};return value;
  }
  storiesContext(){return this.topStories().map(s=>({headline:s.headlines[0]?.title??null,otherHeadlines:s.headlines.slice(1,3).map(h=>h.title),outlets:s.outlets,timesUsual:s.timesUsual,terms:s.terms,latest:s.latest,...(s.symbols?{symbols:s.symbols}:{})}));}
  newsContext(){const relevant=this.newsEvents.relevant(8).map(({title,published,source,symbols,importance})=>({title,published,source,symbols,importance}));const seen=new Set(relevant.map(item=>item.title));const general=this.storyContext().marketNarrative?2:Math.max(2,10-relevant.length);return [...relevant,...this.news.filter(item=>!seen.has(item.title)).slice(0,general).map(({title,published,source})=>({title,published,source,symbols:[],importance:'normal'}))].slice(0,12);}
  // Symbols whose news matters: overridden by the main process with holdings, watchlist, allowlist and watches.
  relevantSecurities(){return this.paper.getState().universe.map(({symbol,name})=>({symbol,name,englishName:''}));}
  // One recorded event and alert per kind per Seoul day, except stops, which are always recorded.
  trip(kind,detail){
    const {seoulDate:today}=require('./kis-activity.cjs');
    if(kind!=='auto-stopped'&&this.guardrails.eventsOn(today()).some(event=>event.kind===kind)){this.log(randomUUID(),'Risk','Guardrail · '+kind,detail);return;}
    if(kind==='auto-stopped')require('./auto-launch.cjs').stop(this);
    const event=this.guardrails.record(kind,detail);this.log(event.id,'Risk','Guardrail · '+kind,detail);this.notify?.('guardrail:'+event.id,'Guardrail: '+detail);
  }
  // Daily counts of skipped and full reviews (days before step A1 also count routine, escalated and confirmation reviews).
  recordSaving(kind){
    this.db.exec('CREATE TABLE IF NOT EXISTS token_savings(day TEXT PRIMARY KEY,payload TEXT NOT NULL)');const day=seoulDate();const row=this.db.prepare('SELECT payload FROM token_savings WHERE day=?').get(day);const value=row?JSON.parse(row.payload):{};
    value[kind]=(value[kind]??0)+1;this.db.prepare('INSERT INTO token_savings VALUES(?,?) ON CONFLICT(day) DO UPDATE SET payload=excluded.payload').run(day,JSON.stringify(value));
  }
  // Per-review token use and estimated cost from recorded AI calls, newest first.
  tokenSavingState(){
    this.db.exec('CREATE TABLE IF NOT EXISTS token_savings(day TEXT PRIMARY KEY,payload TEXT NOT NULL)');const row=this.db.prepare('SELECT payload FROM token_savings WHERE day=?').get(seoulDate());
    // Completed calls only (fix R2): a refused or failed call has no measured cost, and its reservation is not a review's cost.
    const calls=this.db.prepare('SELECT payload FROM ai_calls ORDER BY rowid DESC LIMIT 120').all().map(r=>JSON.parse(r.payload)).filter(c=>c.reviewId&&c.status==='completed');const reviews=new Map();
    for(const call of calls){const r=reviews.get(call.reviewId)??{reviewId:call.reviewId,timestamp:call.timestamp,calls:0,inputTokens:0,cachedTokens:0,outputTokens:0,micro:0,models:[]};r.calls++;r.timestamp=Math.min(r.timestamp,call.timestamp);r.inputTokens+=call.usage?.inputTokens??0;r.cachedTokens+=call.usage?.cachedTokens??0;r.outputTokens+=call.usage?.outputTokens??0;r.micro+=call.estimatedMicro??call.accountedMicro??call.reservedMicro??0;if(!r.models.includes(call.model))r.models.push(call.model);reviews.set(call.reviewId,r);}
    const recent=[...reviews.values()].sort((a,b)=>b.timestamp-a.timestamp).slice(0,20);
    return {today:row?JSON.parse(row.payload):{},recent,averageMicro:recent.length?Math.round(recent.reduce((n,r)=>n+r.micro,0)/recent.length):null};
  }
  // Background AI (the scout, reflections and the market narrative) paused for this session only: the saved settings are
  // unchanged and it runs again after a restart, as the status says. Trading reviews and order safety are separate.
  setBackgroundPaused(paused){if(typeof paused!=='boolean')throw new Error('INVALID_REQUEST');this.backgroundPaused=paused;this.log(randomUUID(),'System',paused?'Background AI paused':'Background AI resumed',paused?'Scout, reflection and narrative runs are paused for this session; your saved settings are unchanged.':'Scout, reflection and narrative runs follow your settings again.');return this.getState();}
  backgroundAi(){const c=this.config;return {paused:Boolean(this.backgroundPaused),enabled:[c.scoutEnabled&&'scout',c.reflectionEnabled&&'reflections',c.narrativeEnabled&&'market narrative'].filter(Boolean)};}
  // claudeTrading (D-3): what the settings window and Home need for trading on Claude: whether the gate is open, whether
  // a dry run allows the switch, and the first review's state.
  getState(){this.syncLearning();return {keepAlive:this.keepAliveView(),...(()=>{try{const m=this.unopenedMarkets();const n=this.unopenedNow(m);return m.length?{unopenedMarkets:m,...(n.length?{unopenedNow:n}:{})}:{};}catch{return {};}})(),kisFeed:(()=>{try{return this.kisFeed?.()??null;}catch{return null;}})(),shortsCanOpen:(()=>{try{return this.shortFactsInForce();}catch{return false;}})(),modelNames:require('./ai-models.cjs').modelNames(),modelCompanies:Object.fromEntries(Object.entries(require('./ai-models.cjs').MODELS).map(([m,r])=>[m,r.vendor])),...this.claudeTradingState(),claudeReservation:this.stateCached?this.stateCached('claudeReservation',()=>{try{const {CLAUDE_TRADING_MODELS:list}=require('./ai-models.cjs');return this.claudeReservation(list.includes(this.config.openaiModel)?this.config.openaiModel:list[0],vendorLimits(this.config,'anthropic'));}catch{return null;}}):null,claudeDryRun:this.completedClaudeDryRunCached(),modelHolds:this.modelHoldState(),agentModels:require('./agent-models.cjs').agentModels(this.config),usageByVendor:this.usageByVendor(),backgroundAi:this.backgroundAi(),lastErrorAt:this.lastError?this.lastErrorAt??null:null,reviewBackoff:this.reviewBackoffState(),providerWait:this.providerWaitState(),accountEnvironment:this.live?.getConnection?.()?.snapshot?.environment??null,calendar:this.calendarState(),regime:this.regimeState(),exposure:this.exposureState(),narrative:this.narrativeState(),desk:this.deskState(),scout:this.scoutState(),tokenSaving:{...this.tokenSavingState(),reviewGate:this.reviewGateState()},watchlistAlerts:this.watchlistAlertsState(),newsEvents:this.stateCached('newsEvents',()=>this.newsEvents.list(100)),lastNewsTrigger:this.lastNewsTrigger??null,guardrails:this.guardrails.state(this.config,Date.now(),{autoOrders:this.stateCached('autoOrdersToday',()=>this.guardrails.autoOrdersToday())}),digests:this.digest.list(),lessonTrials:this.trials.list(),reviewInterval:this.reviewInterval.get(this.watchScope(),this.config,{lastStart:this.reviewStart}),reflections:this.reflections.state(),aiCalls:this.db.prepare('SELECT payload FROM ai_calls ORDER BY rowid DESC LIMIT 20').all().map(r=>JSON.parse(r.payload)),learning:{...this.memory.summary(),lastRun:this.learningLastRun??null,error:this.learningError??null},watches:this.watches.list(this.watchScope()),outcomes:this.outcomes.list(),execution:this.executionState(),emergency:this.emergencyState(),config:this.config,sessionArmed:this.sessionArmed,savedAt:this.savedAt,heartbeat:Date.now(),scheduler:this.schedulerStatus(),lastAttempt:this.lastRun||null,lastSuccess:this.lastSuccess||null,lastError:this.lastError,lastErrorDetail:this.lastErrorDetail??null,nextReview:this.nextReviewAt(),providerStatus:this.providerStatus,busy:this.busy,news:this.news,newsUpdatedAt:this.newsUpdatedAt??null,newsError:this.newsError,account:this.accountTag(),orderLimits:this.orderLimits(),reviews:this.stateCached('reviews',()=>this.reviewHistory(50)),allReviews:this.stateCached('allReviews',()=>this.reviewHistory(50,true)),lessons:this.memory.list(),usage:this.db.prepare('SELECT calls,reservedMicro FROM ai_usage WHERE day=?').get(seoulDate())??{calls:0,reservedMicro:0}};}
  localDecision(context) {
    if(context.currency==='USD'||context.currency==='MULTI')return {action:'Hold',symbol:'',quantity:0,explanation:'U.S. portfolio requires an AI review or a manual proposal; the domestic demonstration rule does not trade USD assets.'};
    if(context.orders.some(order=>['Pending','Partially filled','Accepted','Submitting','Uncertain'].includes(order.status)))return {action:'Hold',symbol:'',quantity:0,explanation:'Wait for pending orders to reconcile before another rebalance.'};
    if(context.emergency?.active){
      const candidates=context.universe.map(row=>({row,quote:context.quotes.find(q=>q.symbol===row.symbol),quantity:context.positions[row.symbol]?.quantity??0})).filter(item=>item.quantity>0&&item.quote&&!item.quote.stale).sort((a,b)=>b.quantity*b.quote.price-a.quantity*a.quote.price);
      for(const item of candidates){const quantity=Math.min(item.quantity,Math.max(1,Math.ceil(item.quantity*.25)),Math.floor((context.risk.maxOrderKRW??context.equity)*.9/item.quote.price),1000);if(quantity>0)return {action:'Sell',symbol:item.row.symbol,quantity,explanation:'Emergency local rule: propose reducing up to 25% of the largest available position to lower exposure. This deterministic rule is not an AI forecast; approval and independent execution checks still apply.'};}
      return {action:'Hold',symbol:'',quantity:0,explanation:'Emergency local rule: no eligible held position with a fresh quote is available to reduce. Preserve cash and request further evidence.'};
    }
    const costs=context.tradingCosts;const roundTripPct=costs?.basis==='simulation'?2*(costs.commissionPct+costs.slippagePct):costs?.settings?2*costs.settings.krCommissionPct+(costs.krSaleTaxPct??0.2):0;
    if(roundTripPct>=this.config.eventTolerancePct)return {action:'Hold',symbol:'',quantity:0,explanation:'Estimated round-trip costs exceed the allocation-drift threshold. Avoid demonstration rebalancing that is smaller than its cost.'};
    for(const row of context.universe) {
      const quote=context.quotes.find(q=>q.symbol===row.symbol);if(!quote||quote.stale)continue;
      const quantity=context.positions[row.symbol]?.quantity??0;const target=Math.floor(context.equity*.10/quote.price);const difference=target-quantity;
      if(Math.abs(difference)*quote.price/context.equity*100<this.config.eventTolerancePct)continue;
      const bounded=Math.min(Math.abs(difference),Math.floor(900000/quote.price),1000);
      if(bounded>0)return {action:difference>0?'Buy':'Sell',symbol:row.symbol,quantity:bounded,explanation:'Local test rule: move toward a 10% per-company paper allocation. This is a deterministic demonstration, not an AI prediction.'};
    }
    return {action:'Hold',symbol:'',quantity:0,explanation:'No paper allocation drift exceeds the configured threshold.'};
  }
  context() {
    const state=this.paper.getState();
    return {environment:'local-paper',paperVersion:state.account.version,equity:state.account.equity,cash:state.account.availableCash,positions:state.account.positions,universe:state.universe,quotes:state.quotes,orders:state.orders.filter(order=>['Pending','Partially filled'].includes(order.status)).map(({symbol,side,quantity,filled,status})=>({symbol,side,quantity,filled,status})),risk:state.policy,news:this.newsContext(),reviewedLessons:this.db.prepare("SELECT text FROM lessons WHERE approved=1 AND id NOT LIKE 'procedural:%' ORDER BY rowid DESC LIMIT 5").all().map(row=>row.text)};
  }
  // A review's inputs, built through the normal path: fresh market data, reconciled orders, account context, lessons,
  // costs, performance, plan and order books. Shared by reviews and dry runs.
  // Dry runs check a review without acting on it. 'inputs' builds a fresh review input snapshot and makes no AI call;
  // 'review' also asks the configured model, with every state-changing tool answering "not applied: dry run". Neither
  // proposes or submits orders, changes conditional orders, watches, triggers, notes, the watchlist, the review interval
  // or the schedule, nor feeds the journal, lessons or learning. AI cost is accounted as usual.
  // Building the inputs still refreshes market data and reconciles open orders with KIS, as every review does.
  // options.model: {openaiModel, reasoningEffort} to run one dry-run review on another model while the saved settings
  // stay as they are (Anthropic A5: one read-only review on a Claude trading model). Validated by settings(); it needs that
  // vendor's key and the one data-sharing switch, which covers whichever provider receives the account (decision D4).
  async dryRun(mode='inputs',options={}){
    if(!['inputs','review'].includes(mode))throw new Error('INVALID_REQUEST');if(this.busy)throw new Error('REVIEW_BUSY');
    let override=null;if(options?.model!=null){if(mode!=='review'||typeof options.model!=='object')throw new Error('INVALID_REQUEST');override={openaiModel:String(options.model.openaiModel??''),reasoningEffort:String(options.model.reasoningEffort??'')};const M=require('./ai-models.cjs');try{M.settings(override);}catch{throw new Error('INVALID_MODEL_SETTINGS');}
      // A dry run is a trading review: on Claude, only on a model that may trade.
      if(M.vendorOf(override.openaiModel)==='anthropic'&&!M.CLAUDE_TRADING_MODELS.includes(override.openaiModel))throw new Error('INVALID_MODEL_SETTINGS');}
    if(this.config.scope==='paper')throw new Error('DRY_RUN_NEEDS_KIS');if(mode==='review'&&(require('./ai-models.cjs').decisionMaker(this.config)!=='ai'||this.missingKey((override??this.config).openaiModel)))throw new Error('AI_NOT_CONNECTED');
    // B1: the provider the dry run's model sends to must have its own consent (a Claude dry run needs the Anthropic one).
    if(mode==='review'&&!this.consentFor((override??this.agentModel('trading')).openaiModel))throw new Error('DATA_SHARING_NOT_ENABLED');
    this.busy=true;const id=randomUUID();const watchScope=this.watchScope();
    try{
      const {context}=await this.assembleReviewContext({watchScope,trigger:'Dry run'});const summary=dryRunSummary(context,{assembledAt:Date.now(),account:this.accountTag(),scope:this.config.scope});
      // The full assembled inputs, as the model would receive them, are kept with the record for inspection.
      const snapshot=require('./token-saver.cjs').compact(context);
      let review=null;
      if(mode==='review'){
        // Shaped and logged as a live review is ("Review size"); the size, every request's bytes and the full research
        // transcript (detail reads, condensing, refusals) are kept with the record, also when the review fails.
        // M-7 (c): n as a review computes it (ordersFor), with the dry run's own model; the context says it when above 1.
        const dryOrders=this.ordersFor(override??this.agentModel('trading'));if(dryOrders>1)context.ordersPerReview=dryOrders;
        // Item 12 step 1: shaped with the dry run's own model's limit and kept sections, as a review would be.
        const dryModel=override??this.agentModel('trading'),dryM=require('./ai-models.cjs');
        const shapedDry=require('./review-context.cjs').shape(require('./token-saver.cjs').compact(context),{limit:dryM.reviewByteLimit({},dryModel),refuse:dryM.reviewRefusalLimit({},dryModel),keep:dryM.contextKeep(dryModel),tables:dryM.contextTables(dryModel)});const dryValidation=validationOf(context);
        const size={...shapedDry.report,mandatoryBytes:shapedDry.mandatoryBytes,steps:shapedDry.steps,detailAvailable:shapedDry.context.detailAvailable??[]};
        this.log(id,'System','Review size',JSON.stringify({dryRun:true,...size}));
        // readContext: what the tools and everything else here read. On Claude the sent context may hold tables and first pages,
        // so it is the whole context, as in a live review.
        const providerContext=shapedDry.context,readContext=dryM.contextTables(dryModel)?context:providerContext;const transcript=[],requests=[];
        const trace=()=>({size,requests,transcript,detailReads:transcript.filter(t=>t.title.startsWith('Context detail')).map(t=>t.title.replace(/^Context detail · /,'')+' → '+t.body),condensed:transcript.filter(t=>t.title==='Research context condensed').map(t=>t.body)});
        // A refused request (Claude refused-request design 1): the first refused call's local record goes with the failed
        // dry run for the Dry-run panel; the console line carries its status, type and request id, never the message.
        const failed=error=>{const at=Date.now();const providerError=firstRefusal(this.db,id);if(providerError)this.log(id+':refused','System','Dry-run review · request refused',`${providerError.status}${providerError.errorType?' '+providerError.errorType:''}${providerError.requestId?` · request ${providerError.requestId}`:''}`);
          const notAccepted=providerError?null:answerRule(error);
          const record={id,timestamp:at,mode,summary,review:{failed:/^[A-Z_]{3,40}$/.test(error?.message)?error.message:'DRY_RUN_FAILED',...(providerError?{providerError}:{}),...(notAccepted?{answerRule:notAccepted}:{}),measurement:dryRunMeasurement(this.db,id),...trace(),...(error?.metrics?{research:error.metrics}:{})}};
          try{this.db.prepare('INSERT INTO dry_runs VALUES(?,?,?)').run(id,at,JSON.stringify({...record,snapshot}));}catch{}return error;};
        if(!shapedDry.fits){const failure=require('./review-context.cjs').sizeFailure(shapedDry,{stage:'dry-run first request'});this.saveSizeFailure(id,failure,{report:size,steps:shapedDry.steps,input:providerContext});throw failed(failure);}
        const noop=name=>async()=>({status:'not-applied',reason:`Dry run: ${name} was not applied.`});
        const read=this.discovery?{...(this.discovery.research?{get_company_research:args=>this.discovery.research(args)}:{}),...(this.discovery.marketOverview?{get_market_overview:()=>this.discovery.marketOverview()}:{}),screen_market:args=>this.discovery.screen_market(args),search_securities:args=>this.discovery.search_securities(args),update_watchlist:noop('update_watchlist')}:null;
        // Every desk tool is a no-op except run_screen (and the older compute), which only read prices; in a dry run live()
        // uses the review's own quotes and reads nothing from KIS.
        const desk=readContext.agentDesk?(()=>{const real=this.deskActions(watchScope,readContext,id,()=>{},null,{dryRun:true});return Object.fromEntries(Object.keys(real).map(k=>[k,k==='compute'||k==='run_screen'?real[k]:noop(k)]));})():null;
        const model=override??this.agentModel('trading');const models=require('./ai-models.cjs');let calls=0;const callIds=[];
        // Hourly cache, stage B: the dry run sends the one-hour form on Claude, so it proves what reviews will send.
        const request=async options=>{options={...options,...model,validation:dryValidation,...(dryOrders>1?{moreOrders:dryOrders-1}:{})};if(this.vendorOf(model.openaiModel)==='anthropic')options={...options,cacheHour:true};
          requests.push({call:requests.length+1,followUp:Boolean(options.continuation),bytes:Buffer.byteLength(JSON.stringify(options.continuation??[{role:'user',content:JSON.stringify(providerContext)}])),limitBytes:models.reviewRefusalLimit(options,model)});
          const reserve=models.reservation(model,providerContext,{...options,maxBytes:models.reviewRefusalLimit(options,model)});
          const day=seoulDate();
          const callId=randomUUID();callIds.push(callId);this.reserveCall(model,reserve,callId,day,JSON.stringify({reviewId:id,model:model.openaiModel,reasoningEffort:model.reasoningEffort,reservedMicro:reserve,status:'pending',timestamp:Date.now(),kind:'dry-run'}));
          calls++;try{const r=await this.decisionWithRetry(providerContext,options);require('./ai-accounting.cjs').settle(this.db,'ai_usage',day,callId,r,'completed');return r;}
          catch(error){require('./ai-accounting.cjs').settle(this.db,'ai_usage',day,callId,error,'failed-or-uncertain');throw error;}};
        // Condensing uses the routine model as a live review does (accounted as kind compact under this dry run's id).
        const log=(kind,title,body)=>{transcript.push({at:new Date().toISOString(),kind,title,body:String(body).slice(0,4000)});this.log(id,kind,title,String(body));};
        let r;try{r=await require('./research-review.cjs').researchReview({context:readContext,model,detail:shapedDry.detail,watched:watchedIn(this.discovery,readContext),wrap:null,evidence:this.evidence,discovery:readContext.discovery?.enabled?read:null,setInterval:noop('set_review_interval'),setWatch:noop('set_review_watch'),actions:desk,log,compact:require('./ai-models.cjs').decisionMaker(this.config)!=='ai'?null:payload=>this.compactResearch(id,payload),request});}
        catch(error){throw failed(error);}
        const micro=this.db.prepare('SELECT payload FROM ai_calls').all().map(row=>JSON.parse(row.payload)).filter(p=>p.reviewId===id).reduce((sum,p)=>sum+(p.accountedMicro??p.estimatedMicro??0),0);
        // Claude trading D-1: what made this dry run (the app version, the instruction set and fingerprint of its
        // context, and the form of its final answer), so the trading gate can ask for a new one after a text or schema change.
        const measurement=dryRunMeasurement(this.db,id);let instructions=null;try{instructions=require('./ai-client.cjs').instructions(require('./review-context.cjs').untabled(providerContext),undefined,{tables:require('./ai-models.cjs').contextTables(model)});}catch{}
        review={model:model.openaiModel,vendor:require('./decision-names.cjs').vendorOfModel(model.openaiModel),effort:model.reasoningEffort,decision:r.decision,usage:r.usage??null,research:r.metrics??null,calls,costUSD:Math.round(micro)/1e6,measurement,appVersion:this.appVersion(),instructions,answerForm:measurement?.requests?.at(-1)?.answerForm??null,tools:transcript.filter(t=>/request/i.test(t.title)).map(t=>t.title+': '+t.body.slice(0,120)),...trace()};
      }
      const record={id,timestamp:Date.now(),mode,summary,...(review?{review}:{})};
      this.db.prepare('INSERT INTO dry_runs VALUES(?,?,?)').run(id,record.timestamp,JSON.stringify({...record,snapshot}));
      this.log(id,'System',mode==='review'?'Dry-run review · nothing applied':'Dry run · inputs checked',JSON.stringify(review?{summary,decision:{action:review.decision.action,symbol:review.decision.symbol,quantity:review.decision.quantity,explanation:review.decision.explanation},calls:review.calls,costUSD:review.costUSD,requestBytes:review.requests.map(q=>q.bytes),detailReads:review.detailReads.length,condensed:review.condensed.length}:{summary}));
      return record;
    }finally{this.busy=false;}
  }
  // Both engines' order records, open and resolved, for checking what notes claim about orders.
  engineOrders(){return [this.live,this.usLive].flatMap(e=>{try{return e?.orders?.()??[];}catch{return [];}});}
  // Orders of the markets this review covers: Korea for kis, the U.S. for us, both for both; none for paper.
  scopedOrders(){const engines={kis:[this.live],us:[this.usLive],both:[this.live,this.usLive]}[this.config.scope]??[];return engines.flatMap(e=>{try{return e?.orders?.()??[];}catch{return [];}});}
  // Notes with their claims checked against confirmed account state (electron/note-staleness.cjs): holdings and order
  // status from the broker engines, the time of the latest successful order check, and whether status is unconfirmed.
  // Holdings from the broker engines' latest balances: {symbol: {quantity}}.
  brokerPositions(){const positions={};
    for(const e of [this.live,this.usLive].filter(Boolean)){try{const snap=e.riskBalance??e.getConnection?.()?.snapshot;for(const h of snap?.holdings??[])positions[h.symbol]={quantity:h.quantity};}catch{}}
    return positions;}
  annotatedNotes(notes){
    const engines=[this.live,this.usLive].filter(Boolean);const positions=this.brokerPositions();
    const reconciliation=engines.map(e=>{try{return e.orderReconciliation?.()??null;}catch{return null;}}).find(r=>r?.status==='unconfirmed')??null;
    const confirmedAt=Math.max(...engines.map(e=>e.reconcileHealth?.lastSuccessAt??-Infinity),...this.engineOrders().map(o=>o.reconciledAt??-Infinity));
    return require('./note-staleness.cjs').annotate(notes,{orders:this.engineOrders(),positions,reconciliation,confirmedAt:Number.isFinite(confirmedAt)?confirmedAt:null});
  }
  // Order events: a pending order that fills, partly fills, is cancelled or rejected starts a review promptly, once per
  // change. Orders first seen after the app starts are only recorded.
  orderEvents(){
    this.orderSeen??=new Map();const events=[];
    for(const o of this.scopedOrders()){if(!o?.id)continue;const key=`${o.status}|${o.filled??0}`;const prev=this.orderSeen.get(o.id);this.orderSeen.set(o.id,key);
      // An order the request limit stopped before it was sent (M-1a) has its own review request, after KIS may be asked.
      if(prev!==undefined&&prev!==key&&ORDER_EVENTS.includes(o.status)&&!(o.status==='Rejected'&&o.reason==='ORDER_NOT_SENT'))events.push(o);}
    return events;
  }
  // M-4 part 2: a decision with further orders, after the first order's checks. Each further order still standing gets the
  // checks the first got after the AI answered (position memory at the execution boundary, the stop's side), one by one;
  // then D8: an order (the first or a further one) for a stock with an app order still open at the broker is held back,
  // here at the decision so the record says so (the send-time guard stays). A single order keeps today's path.
  // Returns the decision: the first order (held back if D8 applies), moreOrders standing, moreWithheld with each reason.
  furtherAtDecision(id,{moreOrders,moreWithheld},result,context){
    const PM=require('./position-memory.cjs'),{sameStock}=require('./broker-open-orders.cjs'),{trimExplanation}=require('./ai-client.cjs');
    // Open: waiting at the broker on its own day (pendingOrders), or unclear (sent with a lost reply, being sent, a
    // cancellation not confirmed), whatever its day: rule U's set (F2, the planner's p31).
    const UNCLEAR=['Submitting','Uncertain','Cancellation uncertain'];
    const open=[...this.pendingOrders(),...this.scopedOrders().filter(o=>UNCLEAR.includes(o.status))],openFor=symbol=>open.some(o=>sameStock(o.symbol,symbol)),OPEN='an order for this stock is still open';
    const withheld=[...moreWithheld],standing=[];const hold=(o,reason,kind)=>withheld.push({item:o.item,action:o.action,symbol:o.symbol,quantity:o.quantity,reason,kind});
    let {moreOrders:_m,moreWithheld:_w,...decision}=result.decision;
    if(decision.action!=='Hold'&&openFor(decision.symbol)){const d=decision;const {execution:_e,reversal:_r,reversalFlag:_f,portfolioImpactCheck:_p,...kept}=d;
      decision={...kept,action:'Hold',symbol:'',quantity:0,credit:'none',loanDate:'',explanation:trimExplanation(`${d.explanation} [The app held back a ${d.action} of ${d.quantity} ${d.symbol}: ${OPEN}.]`),withheld:{symbol:d.symbol,quantity:d.quantity,reason:OPEN,kind:'open-order'}};
      this.log(id,'System','Order held back · order still open',`${d.action} ${d.quantity} ${d.symbol}: ${OPEN}.`);}
    const boundary=require('./decision-names.cjs').isAi(result.provider)&&context.environment!=='local-paper';
    for(const o of moreOrders){
      if(boundary){const e=PM.enforce({...o,explanation:''},context.positionMemory??[],{price:context.quotes?.find(q=>q.symbol===o.symbol)?.price??null});if(e.withheld){hold(o,e.withheld.reason,'reversal');continue;}}
      const gap=stopSideGap(o,context);if(gap){hold(o,`stop not ${gap.side} price`,'stop-side');continue;}
      if(openFor(o.symbol)){hold(o,OPEN,'open-order');continue;}
      standing.push(o);}
    withheld.sort((a,b)=>a.item-b.item);
    for(const w of withheld)this.log(id,'System','Further order held back',`${w.item?`Order ${w.item+1}: `:''}${[w.action,w.quantity||'',w.symbol].filter(Boolean).join(' ')}${w.symbol?': ':''}${w.reason}.`);
    return {...decision,moreOrders:standing,...(withheld.length?{moreWithheld:withheld}:{})};
  }
  // Orders waiting at the broker on their own trading day. One left from an earlier day has expired: KIS reports some
  // expired day orders without a cancel flag, so they would otherwise stay Accepted and hold reviews back.
  pendingOrders(now=Date.now()){const today={KR:seoulDate(now),US:require('./kis-overseas.cjs').localDate(new Date(now))};
    return this.scopedOrders().filter(o=>PENDING_ORDER.includes(o.status)&&(!o.day||o.day>=today[o.market==='US'?'US':'KR']));}
  // Which markets are open: a change since the last review (an open or a close) is a backstop for a deferred review.
  sessionKey(now=Date.now()){try{return this.marketHours(now).markets.map(m=>`${m.market}:${m.open?'open':'closed'}`).join(',');}catch{return '';}}
  // While an order only waits at the broker, routine scheduled reviews would keep re-checking it: they wait for the
  // order's fill, partial fill or cancellation instead, with backstops: price, news and agent triggers still run, and so
  // does a review once a market opens or closes or ORDER_BACKSTOP_MS after the last one.
  // The session clock nextReviewAt reads (session-clock.cjs), for this scope, these session options and closed days.
  // A marketHours set on the instance (the tests' fixed hours) is read as it is, with no boundaries between.
  marketClock({closedDays,environment}){if(Object.prototype.hasOwnProperty.call(this,'marketHours'))return {hours:t=>this.marketHours(t),sessionKey:t=>this.sessionKey(t),boundaries:function*(){},first:()=>null};
    return require('./session-clock.cjs').sessionClock({scope:this.config.scope,closedDays,enabled:this.sessionOptions(),environment});}
  // sessionKeyAt: nextReviewAt passes its session clock's (the same answer, without a market-hours read).
  deferForPendingOrder(now=Date.now(),sessionKeyAt=t=>this.sessionKey(t)){
    const orders=this.pendingOrders(now);if(!orders.length)return null;
    // M-6 part 4 (the user's "Wait 30 min for new orders"): with several open orders on, a scheduled review waits only
    // for the orders the latest review placed, and for at most NEW_ORDER_WAIT_MS after it; older resting orders (an
    // earlier review's, a conditional order's) no longer hold reviews back. With it off, today's rule, unchanged.
    if(this.severalOpenNow()){const ids=this.latestReviewOrderIds();const mine=orders.filter(o=>ids.has(o.id));
      if(!mine.length||now-this.lastRun>=NEW_ORDER_WAIT_MS||this.reviewSessionKey&&sessionKeyAt(now)!==this.reviewSessionKey)return null;
      return {orders:mine,until:this.lastRun+NEW_ORDER_WAIT_MS};}
    if(now-this.lastRun>=ORDER_BACKSTOP_MS||this.reviewSessionKey&&sessionKeyAt(now)!==this.reviewSessionKey)return null;
    return {orders,until:this.lastRun+ORDER_BACKSTOP_MS};
  }
  // The broker orders the latest review of this account placed (its first and further orders).
  latestReviewOrderIds(){try{const [r]=this.reviewHistory(1);return new Set(require('./review-orders.cjs').ordersOfReview(r).map(o=>o.orderId).filter(Boolean));}catch{return new Set();}}
  // Live state for the schedule observer (electron/schedule-observer.cjs), from data the app already holds: regular
  // sessions, streamed and refreshed quotes, the engines' holdings and orders, the regime, cached top stories and the scout
  // plan. Makes no broker or AI calls.
  scheduleState(now=Date.now()){
    const ms=require('./market-sessions.cjs'),mh=require('./market-hours.cjs');const environment=this.live?.getConnection?.()?.snapshot?.environment??'mock';
    const closed=new Set([...(this.closedDays??[]),...(this.officialClosedDays?.()??[])]);const markets={};
    for(const m of mh.marketsFor(this.config.scope)){const s=ms.marketStatus(m,now,{environment,enabled:this.sessionOptions(),...(m==='KR'?{closedDays:closed}:{})});markets[m]=s.regular?{open:s.regular.startAt<=now&&now<s.regular.endAt,startAt:s.regular.startAt,endAt:s.regular.endAt}:{open:false};}
    const prices={};for(const q of [...(this.marketQuotes?.()??[]),...(this.usQuotes??[])])if(q?.price>0)prices[q.symbol]=q.price;
    const holdings={};for(const e of [this.live,this.usLive].filter(Boolean)){try{const snap=e.riskBalance??e.getConnection?.()?.snapshot;for(const h of snap?.holdings??[])holdings[h.symbol]=h.quantity;}catch{}}
    const scope=this.watchScope();const plan=this.scoutStore.latest(scope);
    const watched=[...new Set([...Object.keys(holdings),...(plan?.plan?.targets??[]).map(t=>t.symbol),...this.watches.list(scope).map(w=>w.symbol)])];
    const recon=[this.live,this.usLive].filter(Boolean).map(e=>{try{return e.orderReconciliation?.()?.status??null;}catch{return null;}});
    const names=new Set(watched.flatMap(s=>{let n=null;try{n=(/^\d{6}$/.test(s)?this.live:this.usLive)?.nameOf?.(s);}catch{}return [s,n].filter(Boolean);}));
    // A top story counts when it names a watched symbol or company, or is broad-market news.
    const BROAD=/코스피|코스닥|증시|나스닥|금리|환율|사이드카|서킷|연준|fed|s&p|dow/i;
    const stories=this.topStories(now).map(s=>({key:s.terms?.[0]??'',relevant:(s.symbols??[]).some(x=>watched.includes(x))||(s.terms??[]).some(t=>[...names].some(n=>String(n).toLowerCase()===t))||(s.terms??[]).some(t=>BROAD.test(t))}));
    return {at:now,markets,prices,watched,holdings,orders:this.engineOrders().filter(o=>now-(o.createdAt??0)<7*86400000).map(o=>({id:o.id,status:o.status,filled:o.filled??0})),
      reconciliation:recon.includes('unconfirmed')?'unconfirmed':recon.includes('confirmed')?'confirmed':null,regime:this.regimeState()?.regime??null,stories,scoutPlanAsOf:plan?.timestamp??null};
  }
  // Whether armed conditional orders are being checked and can fire: the one rule the firing loop, reviews and the UI share.
  // The model and effort an agent runs on (step A2): 'trading', 'scout', 'narrative', 'compacting' or 'reflection'.
  agentModel(agent){return require('./agent-models.cjs').agentModel(this.config,agent);}
  conditionalMonitoringActive(){return Boolean(this.config.conditionalOrders&&this.config.enabled&&this.sessionArmed&&this.config.scope!=='paper')||this.watchingWhileStopped();}
  // Orders while stopped, B-3 (electron/watch-while-stopped.cjs). The KIS account and environment connected now, or null.
  connectedAccount(){try{const account=this.live?.identity?.();const environment=this.live?.getConnection?.()?.snapshot?.environment;return typeof account==='string'&&account&&['live','mock'].includes(environment)?{account,environment}:null;}catch{return null;}}
  autoTradingRuns(){return Boolean(this.config.enabled&&this.sessionArmed);}
  switchesRecord(){return require('./watch-while-stopped.cjs').recordOf({config:this.config,engines:{KR:this.live,US:this.usLive}});}
  // Watched whether or not auto trading runs: the setting on for the account and environment connected now, not Stop
  // everything, conditional orders on, a broker scope. Nothing else (no review, no AI call) runs because of it.
  watchingWhileStopped(){if(!this.config.conditionalOrders||this.config.scope==='paper'||!this.watchStopped)return false;const v=this.watchStopped.get();return Boolean(v&&!v.everythingStopped&&this.watchStopped.matches(this.connectedAccount()));}
  // Whether this market's watched orders follow the switches record: the setting on, and auto trading not running or the
  // market's engine stopped (after a restart or a reconnect, the unclear-order halt, a hand stop, or its trading enabled
  // by hand after Stop). While auto trading runs with the engine enabled, the live switches decide, as in 1.5.73, so
  // approval there never depends on the record. With the setting off, never (1.5.73).
  recordDecides(engine,market){return this.watchingWhileStopped()&&!(this.autoTradingRuns()&&engine?.enabled!==false&&require('./watch-while-stopped.cjs').inScope(this.config.scope,market));}
  // Whether a watched order of this market is sent by itself while its trading is stopped (the switches record).
  autoWhileStopped(market){return require('./watch-while-stopped.cjs').autoWhileStopped(this.watchStopped?.get(),this.config,market);}
  // The setting. Turning it on is the consent for the account connected now, with its environment in the phrase; it also
  // ends Stop everything. Off removes the consent and the record.
  setWatchWhileStopped(on,confirmation){const W=this.watchStopped;
    if(on!==true){W.clear();this.syncConditionalPermits();return null;}
    if(this.config.scope==='paper')throw new Error('PAPER_SCOPE');// the setting has no meaning on paper
    const c=this.connectedAccount();if(!c)throw new Error('KIS_NOT_CONNECTED');
    if(confirmation!==(c.environment==='live'?'WATCH WHILE STOPPED LIVE':'WATCH WHILE STOPPED MOCK'))throw new Error('APPROVAL_REQUIRED');
    const kept=W.matches(c)?W.get().record??null:null;const v=W.turnOn({...c,record:this.autoTradingRuns()?this.switchesRecord():kept});
    this.log(randomUUID(),'System','Conditional orders · kept working while stopped',`On for the ${c.environment} account.`);this.syncConditionalPermits();return v;}
  // Stop everything: auto trading stops as with Stop, and the watch while stopped pauses until Start or until the setting
  // is turned on again, across a restart.
  stopEverything(){try{require('./auto-launch.cjs').stop(this);}finally{this.watchStopped?.stopEverything();this.syncConditionalPermits();}const L=require('./auto-launch.cjs');let shorts=[];try{shorts=this.shortBalance().shorts.filter(l=>Number(l.quantity)>0).map(l=>({symbol:l.symbol,name:l.name??null}));}catch{shorts=[];}return L.EVERYTHING_STOPPED+L.stopShortWords(shorts);}
  // The record follows the switches while auto trading runs: called on every change of them (Engine settings, each
  // market's trading and automatic switch in main.cjs) and by Stop and every automatic stop before they are cleared, so it
  // is the switches as they were when auto trading stopped. Written only when they differ.
  refreshWatchRecord(){if(!this.autoTradingRuns()||!this.watchStopped?.matches(this.connectedAccount()))return;const r=this.switchesRecord(),old=this.watchStopped.get().record;
    if(old)for(const [m,e] of [['KR',this.live],['US',this.usLive]])if(e?.enabled!==true)r.markets[m]=old.markets?.[m]===true;
    const same=old&&JSON.stringify({...old,at:0})===JSON.stringify({...r,at:0});if(!same)this.watchStopped.setRecord(r);}
  // Start: the switches now in force become the record, and Stop everything ends.
  watchStarted(){if(this.watchStopped?.matches(this.connectedAccount()))this.watchStopped.started(this.switchesRecord());this.syncConditionalPermits();}
  // Each engine's permit follows the rule above; an account or environment other than the consent's voids it. A market
  // with an unclear order (one open order at a time) gets none until KIS order history settles it (question C).
  syncConditionalPermits(){const W=this.watchStopped;if(!W)return;const v=W.get(),c=this.connectedAccount();
    if(v&&c&&!(v.account===c.account&&v.environment===c.environment)){W.clear();this.log(randomUUID(),'System','Conditional orders · not watched while stopped','A different KIS account or environment is connected, so the setting is off until you turn it on for this one.');}
    const watching=this.watchingWhileStopped(),row=watching?W.get():null,WS=require('./watch-while-stopped.cjs');
    for(const [engine,market] of [[this.live,'KR'],[this.usLive,'US']]){if(typeof engine?.permitConditional!=='function')continue;
      let want=null;if(watching&&WS.inScope(this.config.scope,market)&&!this.unclearOpen(engine)){let account=null;try{account=engine.identity();}catch{}if(account)want={account,auto:WS.autoWhileStopped(row,this.config,market)};}
      const p=engine.conditionalPermit;if(!want){if(p)engine.revokeConditional();continue;}
      if(!p||p.account!==want.account||p.auto!==want.auto)engine.permitConditional(want);}}
  // Orders while stopped, B-4: what Home, the Agent Desk and the setting's row say. Always an object, so the row knows the
  // connected environment while the setting is off.
  whileStoppedState(){const W=this.watchStopped,v=W?.get()??null,c=this.connectedAccount(),running=this.autoTradingRuns();
    const base={on:Boolean(v),environment:v?.environment??c?.environment??null,connected:Boolean(c),running,
      // Turned on now: sent by themselves only while auto trading runs with its switches on; otherwise proposed until Start.
      sendsNow:Boolean(running&&this.config.conditionalAutoSubmit&&this.config.autoSubmit&&[['KR',this.live],['US',this.usLive]].some(([m,e])=>e&&e.enabled&&e.autoEnabled&&require('./watch-while-stopped.cjs').inScope(this.config.scope,m)))};
    if(!v)return base;const matches=W.matches(c),watching=this.watchingWhileStopped();
    // Disconnected: the consented account's armed orders, so Home can say they are not watched.
    let orders=[];try{orders=this.config.conditionalOrders?this.desk.orders(c?this.watchScope():this.config.scope+':'+v.account):[];}catch{orders=[];}
    const mk=s=>/:/.test(s)?'US':'KR',engineOf=m=>m==='US'?this.usLive:this.live;const auto={},notStarted={};
    for(const m of ['KR','US']){const e=engineOf(m);let p=null;try{p=e?.policy?.();}catch{}notStarted[m]=Boolean(e&&!p);
      auto[m]=Boolean(e&&(this.recordDecides(e,m)?this.autoWhileStopped(m):this.config.conditionalAutoSubmit&&this.config.autoSubmit&&e.autoEnabled!==false));}
    let em={};try{em=this.emergencyState();}catch{}const lossMarkets=this.config.lossAction==='stop'?(em.activeMarkets??(em.active?['KR','US']:[])):[];
    const held={KR:this.oneOpenWait(this.live,'KR'),US:this.oneOpenWait(this.usLive,'US')};
    const live=orders.filter(o=>!notStarted[mk(o.symbol)]),ready=live.filter(o=>!held[mk(o.symbol)]);
    const waitBuys=live.filter(o=>o.side==='Buy'&&!o.credit&&lossMarkets.includes(mk(o.symbol)));
    const out={...base,matches,watching,everythingStopped:Boolean(v.everythingStopped),recorded:Boolean(v.record),
      // B3f-1: a cover (a Buy that repays a short) is named apart from the buys in every count.
      orders:orders.length,buys:live.filter(o=>o.side==='Buy'&&o.credit?.kind!=='cover').length,covers:live.filter(o=>o.side==='Buy'&&o.credit?.kind==='cover').length,sentByThemselves:ready.filter(o=>auto[mk(o.symbol)]).length,proposedOnly:ready.filter(o=>!auto[mk(o.symbol)]).length,
      waiting:['KR','US'].filter(m=>held[m]).map(m=>({why:held[m],orders:live.filter(o=>mk(o.symbol)===m).length})).filter(x=>x.orders>0),
      notStarted:[...new Set(orders.filter(o=>notStarted[mk(o.symbol)]).map(o=>o.symbol))],
      lossLimit:!running&&lossMarkets.length&&watching?{closing:live.filter(o=>!waitBuys.includes(o)).length,covers:live.filter(o=>!waitBuys.includes(o)&&o.side==='Buy'&&o.credit?.kind==='cover').length,buysWait:waitBuys.length}:null,
      // "Submit them automatically" on now but off in the record: it takes effect at the next Start.
      takesEffectAtStart:Boolean(!running&&this.config.conditionalAutoSubmit&&(!v.record||v.record.conditionalAutoSubmit!==true))};return {...out,said:require('./auto-launch.cjs').watchedWords(out)};}
  // Armed stocks outside the app's own price lists, per market, and how many of them the reader keeps priced at once
  // (capacity: it reads one per market every 3 seconds and a price lasts 2 minutes, so 40). Item 3b: with no limit on armed
  // orders, more than that rotate in and out of being checked; Home and the tool answer say how many are not checked.
  outsidePolls(){const polled=new Set((()=>{try{return this.liveQuotes();}catch{return [];}})().map(q=>q?.symbol));const out={};for(const m of ['KR','US'])out[m]=this.watchedSymbols(m).filter(s=>!polled.has(s)).length;
    const AQ=require('./armed-quotes.cjs');out.capacity=Math.floor(AQ.MAX_AGE_MS/AQ.SPACING_MS);return out;}
  // The tool answer's sentence for a newly armed order on a stock outside the price lists, when its market has more such
  // stocks than the reader keeps priced; null otherwise.
  priceCheckNote(order){let o;try{o=this.outsidePolls();}catch{return null;}const m=/:/.test(order?.symbol??'')?'US':'KR',n=o[m];let polled=new Set();try{polled=new Set(this.liveQuotes().map(q=>q?.symbol));}catch{}
    const outside=require('./armed-quotes.cjs').orderSymbols(order).filter(s=>!polled.has(s));if(!outside.length||!(n>o.capacity))return null;
    const rest=`${n} such stocks in this market are more than the ${o.capacity} it keeps priced at once, so about ${n-o.capacity} are not being checked at any moment and this order may fire late.`;
    // Review of item 3, point 8: an order on a polled stock whose condition reads an outside stock is affected too.
    return outside.includes(order.symbol)?`This order's stock is outside the app's price lists. ${rest}`:`The price this order watches (${outside.slice(0,3).join(', ')}) is outside the app's price lists. ${rest}`;}
  // Why this order is held now under one open order at a time, from the engine's own records (no KIS request), or null:
  // {why, blocking: the order that holds it (id, side, symbol, status) or null}. A sale of a stock an open or unclear sale
  // already sells, with none of its shares left free, is not held (the shares check closes it as not needed); a plan
  // stop held only by its own purchase says so.
  holdReason(order,engine,market){const why0=this.oneOpenWait(engine,market);if(!why0)return null;let rows=[];try{rows=(engine.orders?.()??[]).filter(o=>typeof o.symbol==='string'&&(/:/.test(o.symbol)?'US':'KR')===market);}catch{rows=[];}
    const open=rows.filter(o=>['Submitting','Uncertain','Accepted','Partially filled','Cancellation uncertain'].includes(o.status)),sameSale=order.side==='Sell'&&open.some(o=>o.side==='Sell'&&o.symbol===order.symbol);
    // Item 9 (review, N2): a hit cash stop held only by app sales of its own stock that it may take back is not held here:
    // the take-back decides (it takes them, or the stop waits further on). Your orders in KIS's app still hold it.
    if(order.purpose==='stop_loss'&&order.side==='Sell'&&!order.credit&&open.length&&open.every(o=>this.stopCanTake(order,o,order.scope))&&!this.outsideOpen(engine,rows).length)return null;
    if(sameSale){if(order.credit)return null;let free=1;try{const bal=engine.riskBalance??engine.getConnection?.()?.snapshot;if(bal?.holdings)free=require('./credit-paths.cjs').remaining(bal,{symbol:order.symbol,side:'Sell'},engine.orders?.()??[]).available;}catch{}if(free<1)return null;}
    let why=why0;if(order.linkedBuy&&!open.some(o=>o.id!==order.linkedBuy.id)){const lp=this.linkedPurchase(order);why=lp&&lp.filled<1?'its purchase has not filled':'its purchase is still open';}
    const b=open.find(o=>o.status==='Uncertain')??open.find(o=>o.id!==order.linkedBuy?.id)??open[0]??null;
    return {why,blocking:b?{id:b.id,side:b.side,symbol:b.symbol,status:b.status}:null};}
  // A stop loss held now: armed, its conditions met on the watch's prices now, and held by the rule now (B-4 review 3).
  stopHeldNow(order){if(!(order?.side==='Sell'||require('./short-stops.cjs').isCover(order))||order.purpose!=='stop_loss'||order.status!=='armed')return null;const market=/:/.test(order.symbol)?'US':'KR',engine=market==='US'?this.usLive:this.live;if(!engine)return null;
    const hold=this.holdReason(order,engine,market);if(!hold||hold.why==='its purchase has not filled')return null;let met=false;try{met=require('./formula.cjs').checkConditions(order.conditions,order.combine,this.watchData()).met;}catch{met=false;}return met?hold:null;}
  // Each tick: a stop held now is stamped with when its hold began (one episode: the review gate asks one review for it);
  // a hold that ended has its words and stamp cleared (no stale line) and is checked again at once.
  syncHolds(scope=this.watchScope()){const HELD=/^(another order in |an earlier order in |its purchase is still open)/;let orders=[];try{orders=this.desk.orders(scope);}catch{return;}
    // A hold that resumes within 5 minutes of ending is the same episode (a price hovering at the stop): the stamp is kept,
    // so the gate key is the same and the fire writes no new Activity line (B-4 review 4).
    const now=Date.now(),SAME_MS=300000;
    for(const o of orders){const held=this.stopHeldNow(o),words=HELD.test(o.waiting??'');
      if(held){if(!o.heldSince||o.heldEndedAt&&now-o.heldEndedAt>SAME_MS)this.desk.update(o,{heldSince:now,heldEndedAt:null,lastHoldWhy:null});else if(o.heldEndedAt)this.desk.update(o,{heldEndedAt:null});}
      else if(words)this.desk.update(o,{waiting:null,nextCheckAt:0,heldEndedAt:o.heldEndedAt??now,lastHoldWhy:o.waiting});
      else if(o.heldSince&&!o.heldEndedAt)this.desk.update(o,{heldEndedAt:now});
      else if(o.heldSince&&now-o.heldEndedAt>SAME_MS)this.desk.update(o,{heldSince:null,heldEndedAt:null,lastHoldWhy:null});}}
  // The held stops as facts for a review (no instruction): what is true now.
  // B3d-2: a short's cover stop by its lot's quantity (a short is not a position).
  heldStopFacts(scope=this.watchScope()){const positions=this.brokerPositions();const {shorts}=this.shortBalance();const SS=require('./short-stops.cjs');let orders=[];try{orders=this.desk.orders(scope);}catch{return [];}
    // A held cover stop reaches the review only while short selling is enabled (until then the review sees nothing new).
    const held=o=>SS.isCover(o)?(this.shortsEnabled()?(shorts.find(l=>l.symbol===o.symbol&&l.loanDate===o.credit.loanDate)?.quantity??0):0):o.side==='Sell'&&!SS.isCover(o)?(positions?.[o.symbol]?.quantity??0):0;
    return orders.filter(o=>held(o)>0).map(o=>[o,this.stopHeldNow(o)]).filter(([,h])=>h).map(([o,h])=>({symbol:o.symbol,...(SS.isCover(o)?{short:true}:{}),stopOrderId:o.id,quantity:Math.min(held(o),o.quantity),heldQuantity:held(o),since:Number.isFinite(o.heldSince)?new Date(o.heldSince).toISOString():null,
      ...(h.blocking?{waitsFor:h.blocking}:{}),fact:`The ${SS.isCover(o)?'cover stop for the short of':'stop loss for'} ${o.symbol} was hit and is still armed; it is not sent while ${h.why}${h.blocking&&h.why!=='its purchase is still open'?` (order ${h.blocking.id}, ${h.blocking.side} ${h.blocking.symbol}, ${h.blocking.status})`:''}.`}));}
  // Whether short selling is enabled for the connected Korean account (Short & leverage).
  // B3e (rulings-b3e-text.md): coverStop on each open short of the Korean context's productRisk.credit.shorts, only while
  // shorts are enabled: armed with its level, unprotected with the cause (the B3d-2 rule: rejected, lapsed or held), or
  // null when none was armed. Nothing changes with shorts off.
  // Stage 3: credit.short.coverStops, what the app's covers do now (the conditional-order switches): armed or not, and a
  // hit one sent by itself or proposed for approval.
  coverStopFacts(context,scope){if(!this.shortFactsInForce())return;const kr=context?.environment==='kis-combined'?(context.markets??[]).find(m=>m?.market==='KR'):context;
    if(kr?.productRisk?.credit?.short)kr.productRisk.credit.short.coverStops=this.coverStopsNow();
    const shorts=kr?.productRisk?.credit?.shorts;if(!Array.isArray(shorts)||!shorts.length)return;let unprotected=[];try{unprotected=this.unprotectedNow(scope).filter(u=>u.short);}catch{unprotected=[];}
    kr.productRisk.credit.shorts=shorts.map(p=>{const u=unprotected.find(x=>x.symbol===p.symbol&&x.loanDate===p.loanDate);if(u)return {...p,coverStop:{state:'unprotected',cause:u.held?`held: ${u.waiting}`:(u.outcome??u.cause??'its stop is not working')}};
      let armed=null;try{armed=this.desk.lotStops(scope,p.symbol,p.loanDate).find(o=>o.status==='armed'||o.status==='firing')??null;}catch{armed=null;}const level=Number(armed?.conditions?.[0]?.value);
      return {...p,coverStop:armed?{state:'armed',level:Number.isFinite(level)?level:null}:null};});}
  // B3e: the short facts, short lessons and memory, and the instructions in force for the dry run apply only while shorts
  // are enabled and their paths can be sent (credit-paths shortPathsOpen; open since shorts on, so the switch decides).
  // Stages 3-3b: whether the app's cover stops and loan-end covers are armed (conditional orders on) and what a hit one does
  // now, by the rule the fire itself and the start notice use: while Korean auto trading runs, sent by itself when
  // conditionalAutoSubmit, autoSubmit and the engine's automatic are all on, else proposed for approval; while stopped,
  // the engine's permit (start-notice permitState: sent, proposed, or not watched when it holds none). whenHit: 'sent',
  // 'proposed' or 'not'.
  coverStopsNow(){if(this.config.conditionalOrders!==true||this.config.scope==='paper')return {armed:false,whenHit:null};const e=this.live;
    let running=false;try{running=this.autoTradingRuns()&&e?.enabled!==false&&require('./watch-while-stopped.cjs').inScope(this.config.scope,'KR');}catch{running=false;}
    if(running)return {armed:true,whenHit:this.config.conditionalAutoSubmit===true&&this.config.autoSubmit===true&&e?.autoEnabled!==false?'sent':'proposed'};
    let watching=false;try{watching=this.watchingWhileStopped();}catch{watching=false;}if(!watching)return {armed:true,whenHit:'not'};
    return {armed:true,whenHit:require('./start-notice.cjs').permitState(e)};}
  shortFactsInForce(){if(!this.shortsEnabled())return false;try{return require('./credit-paths.cjs').shortPathsOpen({approved:this.live?.creditApproved?.()===true});}catch{return false;}}
  // The instructions in force carry the short part when the review's context would get it: a Korean or combined scope
  // (only the Korean context has a credit block) with the short facts in force. A U.S.-only or paper scope: today's text.
  instructionsShort(){return ['kis','both'].includes(this.config.scope)&&this.shortFactsInForce();}
  // Shorts on, stage 1b: the engine's rule (the switch, or a cover of the app's own short); false when it cannot be read.
  // Shorts on, stage 1c: turning short selling on changes what Claude is sent (the short part and its fingerprints), and
  // a review checks the dry run only at a settings save. So while auto trading runs on Claude the switch is not turned on:
  // CLAUDE_SHORTS_RUNNING. Turning it off is never refused: the fingerprints go back to those without shorts, so the dry
  // run made without shorts counts again. was/next: the saved and the new short.enabled.
  // Stage 2a: only when the scope in force sends the Korean context (instructionsShort's scopes).
  shortsSwitchRefusal({was,next}){if(next!==true||was===true||!this.autoTradingRuns()||!['kis','both'].includes(this.config.scope))return null;
    if(require('./ai-models.cjs').decisionMaker(this.config)!=='ai'||this.vendorOf(this.agentModel('trading').openaiModel)!=='anthropic')return null;return 'CLAUDE_SHORTS_RUNNING';}
  // Stage 1c: the app's own short lots as the engine ties them (live-engine appLots).
  // Stage 2a: one read per second for the desk step's several callers (the same balance reading).
  // Stage 2c: the cache also follows the engine's order writes (ordersVersion), so a tie or fill written now is read now.
  appLotsNow(){const raw=this.shortBalanceRaw(),ver=this.live?.ordersVersion??null;const c=this.appLotsCache;if(c&&c.raw===raw&&c.ver===ver&&Date.now()-c.at<1000)return c.value;const value=this.appLotsRead();this.appLotsCache={raw,ver,at:Date.now(),value};return value;}
  appLotsRead(){let orders=[];try{orders=this.live?.orders?.()??[];}catch{orders=[];}
    const {shorts,known}=this.shortBalance();const balance={...(this.shortBalanceRaw()??{}),...(known?{shorts}:{shorts:undefined})};
    return require('./short-stops.cjs').appLots({orders,balance});}
  // Stage 2c: with the switch off, the most an app cover of a lot may take: the app's own shares left there less its open
  // covers (null with the switch on: the whole lot, as before).
  appCoverCap(appInfo,lot){if(this.shortsEnabled())return null;const e=appInfo.lots.get(`${lot.symbol}|${lot.loanDate}`);return e?Math.max(0,e.quantity-e.open):0;}
  shortsOnFor(kind,symbol,loanDate){try{return this.live?.shortsOnFor?.({kind,loanDate:loanDate||null},symbol)===true;}catch{return false;}}
  // Lending list, stage L2 (review of L2): only a trading review asks for a refresh, and only when its Korean context lists
  // short candidates; it starts the read and goes on (lendRefresh never awaits), so the review never waits. A fired armed
  // order's context never asks (a stop must not queue behind a list page).
  // Stage L3: the `lending` facts for a Korean context, with short selling on and a list store; null otherwise.
  lendingFacts(symbols){if(!this.lendList||this.shortsEnabled()!==true)return null;try{return require('./lend-list.cjs').lendingFacts(this.lendList,{symbols,industryOf:s=>this.kisIndustry?.(s)??null});}catch{return null;}}
  askLendRefresh(kr){try{const c=kr?.productRisk?.credit?.short?.candidates;if(Array.isArray(c)&&c.length)this.lendRefresh?.();}catch{}}
  shortsEnabled(){try{return this.live?.exposure?.policy?.(this.live.identity())?.short?.enabled===true;}catch{return false;}}
  // The short's trail (short.trailingStop, off by default): each armed stop-loss cover of the Korean account follows the
  // lowest fresh price (the watch's view, at most 60 s old, the regular session) since its fill, from its entry; its level
  // is that low plus the short's stop distance (stopLossPct), and only moves down, each move one Activity line.
  trackShortTrails(scope=this.watchScope(),now=Date.now()){let policy=null;try{policy=this.live?.exposure?.policy?.(this.live.identity())?.short;}catch{policy=null;}if(policy?.trailingStop!==true)return;
    if(this.krShortSession(now)!=='regular')return;const SS=require('./short-stops.cjs'),AQ=require('./armed-quotes.cjs');const pct=Number(policy.stopLossPct)>0?Number(policy.stopLossPct):15;let view=[];try{view=this.watchQuotes(now);}catch{view=[];}
    // Only the stops the app armed for its own lots; the low moves only on two consecutive distinct fresh quotes, to the
    // higher of the two (one bad print moves nothing); at most one Activity line per stop per 10 minutes.
    this.shortTrailSeen??=new Map();
    for(const o of this.desk.orders(scope).filter(o=>SS.isCoverStop(o)&&o.status==='armed'&&o.armedBy==='app')){const q=view.find(x=>x?.symbol===o.symbol);if(!q||!AQ.freshEnough(q,now))continue;
      const stamp=require('./trailing-stops.cjs').stamp(q),prev=this.shortTrailSeen.get(o.id);if(prev?.stamp===stamp)continue;this.shortTrailSeen.set(o.id,{stamp,price:q.price});if(!prev||!(now-prev.stamp<=120000))continue;const confirmed=Math.max(prev.price,q.price);
      const c0=o.conditions?.[0];if(!c0||c0.op!=='>='||!/^price\("[^"]+"\)$/.test(String(c0.expr)))continue;const low=o.shortTrail?.low??(Number(c0.value)/(1+pct/100));
      const step=SS.trailStep({low,price:confirmed,level:Number(c0.value),pct});if(!step||!step.moved)continue;
      const say=!(now-(o.shortTrail?.lineAt??0)<600000);this.desk.update(o,{shortTrail:{low:step.low,at:now,lineAt:say?now:o.shortTrail?.lineAt??null},conditions:[{...c0,value:step.level},...(o.conditions.slice(1))]});
      if(say)this.log(o.id,'System','Cover stop trailed',`Buy ${o.quantity} ${o.symbol} (cover): ${c0.value} → ${step.level}, ${pct}% above the low of ${step.low}.`);}}
  // Short selling B3d-2: the Korean balance's short lots, and whether they are known (a balance read with its shorts list).
  shortBalanceRaw(){const e=this.live;try{return e?.riskBalance??e?.getConnection?.()?.snapshot??null;}catch{return null;}}
  shortBalance(){const e=this.live;let bal=null;try{bal=e?.riskBalance??e?.getConnection?.()?.snapshot??null;}catch{bal=null;}return {shorts:Array.isArray(bal?.shorts)?bal.shorts:[],known:Array.isArray(bal?.shorts)};}
  // Each desk step: a cover stop is armed for each lot of the app's filled shorts that has none (entry x (1 + the short
  // policy's stopLossPct), the lot's quantity), reduced with its lot and closed when the lot is gone (short-stops.cjs).
  syncShortStops(scope=this.watchScope()){if(this.config.scope==='paper'||!this.config.conditionalOrders||!this.live)return;const SS=require('./short-stops.cjs');const {shorts,known}=this.shortBalance();if(!known)return;
    let appShorts=[],deskOrders=[];try{appShorts=this.live.orders().filter(o=>o.side==='Sell'&&o.credit?.kind==='short');deskOrders=this.desk.orders(scope);}catch{return;}
    let pct=15;try{const p=this.live.exposure?.policy?.(this.live.identity())?.short?.stopLossPct;if(Number(p)>0)pct=Number(p);}catch{}
    // From each app lot's own record (lotDecision): arm, list or covered; never neither.
    const appInfo=this.appLotsNow(),mine=new Set(appInfo.lots.keys());
    const toArm=shorts.filter(l=>Number(l.quantity)>0&&mine.has(`${l.symbol}|${l.loanDate}`)&&this.shortLotDecision(scope,l).arm);
    for(const lot0 of toArm){let left=lot0.quantity;try{const bal=this.shortBalanceRaw();left=Math.max(0,lot0.quantity-require('./credit-paths.cjs').remaining(bal,{symbol:lot0.symbol,side:'Buy',credit:{kind:'cover',loanDate:lot0.loanDate}},this.live.orders()).reserved);}catch{left=0;}
      // Covers filled or open that the balance has not shown yet take their shares: arm only for what is left, none at 0.
      // With the switch off, at most the app's own shares (stage 2c).
      {const cap=this.appCoverCap(appInfo,lot0);if(cap!=null)left=Math.min(left,cap);}
      if(left<1)continue;const lot={...lot0,quantity:left};const entry=lot.entryPrice??appInfo.lots.get(`${lot.symbol}|${lot.loanDate}`)?.fillPrice;let level=SS.coverStopLevel(entry,pct);
      // A stop re-armed for the same lot keeps the trail its last app stop had reached (its low and level).
      // Only from the lot's newest stop, when it was the app's, trailed, and its cover filled with shares of the lot still open
      // (a lot that went to zero in between, then a new short on that loan date, starts fresh, above its own entry).
      let carried=null;try{const prev=this.desk.lotStops(scope,lot.symbol,lot.loanDate)[0];const v=Number(prev?.conditions?.[0]?.value);if(prev?.armedBy==='app'&&prev.shortTrail&&prev.status==='submitted'&&Number.isFinite(v)&&(level==null||v<level)){level=v;carried=prev.shortTrail;}}catch{}
      const said=k=>`Cover stop for the short of ${lot.quantity} ${lot.symbol} (loan ${lot.loanDate})${k}`;
      if(level==null){if(this.shortStopNoted?.[lot.symbol+lot.loanDate]!=='entry'){(this.shortStopNoted??={})[lot.symbol+lot.loanDate]='entry';this.log(randomUUID(),'System','Cover stop not armed',said(': its entry price could not be read.'));}continue;}
      const r=this.desk.setOrder(scope,{action:'add',id:'',symbol:lot.symbol,side:'Buy',quantity:lot.quantity,limitPrice:null,conditions:[{expr:`price("${lot.symbol}")`,op:'>=',value:level}],combine:'all',purpose:'stop_loss',expiresInHours:this.config.conditionalMaxHours,reason:`Cover stop at ${pct}% above the short's entry.`,credit:{kind:'cover',loanDate:lot.loanDate,source:lot.source??'distribution'}},{config:this.config,universe:[lot.symbol],lot:{ok:true,account:(()=>{try{return this.live.identity();}catch{return null;}})()}});
      if(r?.status==='armed'||r?.status==='saved'){try{const made=this.desk.orders(scope).find(o=>o.id===r.id);if(made)this.desk.update(made,{armedBy:'app',...(carried?{shortTrail:carried}:{})});}catch{}this.log(r.id??randomUUID(),'System','Cover stop armed',said(` at ${level}${carried?' (its trail kept)':''}.`));}
      else if(this.shortStopNoted?.[lot.symbol+lot.loanDate]!=='refused'){(this.shortStopNoted??={})[lot.symbol+lot.loanDate]='refused';this.log(randomUUID(),'System','Cover stop not armed',said(`: ${r?.reason??r?.error??'refused'}`));}}
    this.shortLoanEnds(scope,shorts,appShorts);
    const capInfo=this.appLotsNow();const {reduce,close,raise}=SS.lotChanges({shorts,deskOrders,balanceKnown:known,capOf:lot=>this.appCoverCap(capInfo,lot)});
    for(const {order,quantity} of raise){this.desk.update(order,{quantity});this.log(order.id,'System','Cover stop raised',`Buy ${order.symbol} (cover): ${order.quantity} → ${quantity}, the shares its short lot now holds; its level stays at ${order.conditions?.[0]?.value}.`);}
    for(const {order,quantity} of reduce){this.desk.update(order,{quantity});this.log(order.id,'System','Cover stop reduced',`Buy ${order.symbol} (cover): ${order.quantity} → ${quantity}, the shares its short lot still holds.`);}
    for(const {order,why} of close){const capped=why==='capped';this.desk.update(order,{status:'cancelled',outcome:capped?"Not needed now: the app's shares in its short lot are already being bought back by an open cover; it is armed again if that cover does not take them.":'Not needed: its short lot is covered.',closedAt:Date.now(),closedBy:'app'});
      this.log(order.id,'System','Cover stop closed',capped?`Buy ${order.quantity} ${order.symbol} (cover): not needed now, the app's shares in the lot are already being bought back by an open cover.`:`Buy ${order.quantity} ${order.symbol} (cover): not needed, its short lot is covered.`);}}
  // Short selling B3d-3: the loan's end. A short is lent for maxDays (90) calendar days from its loan date, with no
  // extension; the last day a cover can be made is taken as the last business day strictly before the end (until a real short shows
  // KIS's figure). For the app's own lots: from coverBeforeDays + 5 business days before that day, one warning a day (the
  // day kept on the lot's record, so a restart does not repeat it); from coverBeforeDays before it (or past it), a cover of
  // what is left is armed to go at once (purpose exit), decided from the lot's own exit-cover record as a stop is
  // (lotDecision): live, at KIS or awaiting approval adds nothing; filled with shares left or expired arms again; a
  // lasting rejection or your cancel is not re-armed and Home says the short is not being covered.
  shortLoanEnds(scope,shorts,appShorts,now=Date.now()){const SS=require('./short-stops.cjs');let p=null;try{p=this.live?.exposure?.policy?.(this.live.identity())?.short;}catch{p=null;}const maxDays=Number(p?.maxDays)>0?Number(p.maxDays):90,before=Number.isInteger(p?.coverBeforeDays)&&p.coverBeforeDays>0?p.coverBeforeDays:5;
    const today=require('./market-hours.cjs').seoulDay(now);let closed=new Set();try{closed=new Set([...(this.closedDays??[]),...(this.officialClosedDays?.()??[])]);}catch{}const isOpen=d=>closed.has(d)?false:null;
    let account=null;try{account=this.live.identity();}catch{}
    // The warnings' days, kept per lot: the table made once, and only when there are shorts; rows of lots gone removed.
    if(!shorts.length&&!this.shortLoanTable)return;if(!this.shortLoanTable){this.db.exec('CREATE TABLE IF NOT EXISTS short_loan_warnings(lot TEXT PRIMARY KEY,day TEXT NOT NULL)');this.shortLoanTable=true;}
    if(account){const keep=new Set(shorts.filter(l=>Number(l.quantity)>0).map(l=>`${account}|${l.symbol}|${l.loanDate}`));for(const r of this.db.prepare('SELECT lot FROM short_loan_warnings WHERE lot LIKE ?').all(account+'|%'))if(!keep.has(r.lot))this.db.prepare('DELETE FROM short_loan_warnings WHERE lot=?').run(r.lot);}
    const appInfo=this.appLotsNow(),mine=new Set(appInfo.lots.keys());
    for(const lot of shorts.filter(l=>Number(l.quantity)>0&&/^\d{4}-\d{2}-\d{2}$/.test(String(l.loanDate))&&mine.has(`${l.symbol}|${l.loanDate}`))){
      const {end,lastDay}=SS.loanEnd(lot.loanDate,maxDays,isOpen),left=SS.businessDaysTo(today,lastDay,isOpen),key=`${account}|${lot.symbol}|${lot.loanDate}`;
      if(left<=before){const d=this.loanEndDecision(scope,lot);if(!d.arm)continue;let qty=lot.quantity;try{qty=Math.max(0,lot.quantity-require('./credit-paths.cjs').remaining(this.shortBalanceRaw(),{symbol:lot.symbol,side:'Buy',credit:{kind:'cover',loanDate:lot.loanDate}},this.live.orders()).reserved);}catch{qty=0;}{const cap=this.appCoverCap(appInfo,lot);if(cap!=null)qty=Math.min(qty,cap);}if(qty<1)continue;
        const r=this.desk.setOrder(scope,{action:'add',id:'',symbol:lot.symbol,side:'Buy',quantity:qty,limitPrice:null,conditions:[{expr:`price("${lot.symbol}")`,op:'>=',value:1}],combine:'all',purpose:'exit',expiresInHours:this.config.conditionalMaxHours,reason:`Cover before the ${maxDays}-day loan ends on ${end}.`,credit:{kind:'cover',loanDate:lot.loanDate,source:lot.source??'distribution'}},{config:this.config,universe:[lot.symbol],lot:{ok:true,account}});
        if(r?.status==='armed'||r?.status==='saved'){try{const made=this.desk.orders(scope).find(o=>o.id===r.id);if(made)this.desk.update(made,{armedBy:'app'});}catch{}this.log(r.id??randomUUID(),'System','Short loan ends: cover armed',`The short of ${qty} ${lot.symbol} (loan ${lot.loanDate}) ends its ${maxDays}-day loan on ${end}; the last day to cover is taken as ${lastDay}, ${left<0?'already past':left+' business '+(left===1?'day':'days')+' away'}, so ${this.ordersWatched()?'it is covered now':'its cover is armed and is sent once orders are watched'}.`);}}
      else if(left<=before+5){const row=this.db.prepare('SELECT day FROM short_loan_warnings WHERE lot=?').get(key);if(row?.day===today)continue;this.db.prepare('INSERT INTO short_loan_warnings VALUES(?,?) ON CONFLICT(lot) DO UPDATE SET day=excluded.day').run(key,today);
        this.log(randomUUID(),'System','Short loan ends soon',`The short of ${lot.quantity} ${lot.symbol} (loan ${lot.loanDate}) ends its ${maxDays}-day loan on ${end}; the last day to cover is taken as ${lastDay}; the app covers it ${before} business days before, in ${left-before} business ${left-before===1?'day':'days'}.`);}}}
  // The loan-end cover's decision for a lot, from its own exit-cover record (lotDecision, purpose exit).
  loanEndDecision(scope,lot){const SS=require('./short-stops.cjs');let rows=[];try{rows=this.desk.lotStops(scope,lot.symbol,lot.loanDate,'exit');}catch{return {list:{cause:'unreadable',words:'its cover record could not be read'}};}
    const rec=o=>{try{return this.live?.orders?.().find(r=>r.id===o.proposalId)??null;}catch{return null;}};return SS.lotDecision(rows,{purpose:'exit',brokerStatus:o=>rec(o)?.status??null,brokerFilled:o=>rec(o)?.filled??0,brokerExpired:o=>{const r=rec(o);return Boolean(r&&Number.isFinite(r.expiresAt)&&r.expiresAt<Date.now());}});}
  // Whether armed orders are being watched now: the watch active and KIS connected.
  ordersWatched(){return Boolean(this.conditionalMonitoringActive()&&this.connectedAccount());}
  // Home's loan-end alarms: an app lot in its cover window whose loan-end cover is not being made (refused, cancelled) or
  // waits for your approval.
  shortLoanAlarms(scope=this.watchScope(),now=Date.now()){const SS=require('./short-stops.cjs');const {shorts}=this.shortBalance();if(!shorts.length)return [];let appShorts=[];try{appShorts=this.live.orders().filter(o=>o.side==='Sell'&&o.credit?.kind==='short');}catch{return [];}
    let p=null;try{p=this.live?.exposure?.policy?.(this.live.identity())?.short;}catch{}const maxDays=Number(p?.maxDays)>0?Number(p.maxDays):90,before=Number.isInteger(p?.coverBeforeDays)&&p.coverBeforeDays>0?p.coverBeforeDays:5;
    const today=require('./market-hours.cjs').seoulDay(now);let closed=new Set();try{closed=new Set([...(this.closedDays??[]),...(this.officialClosedDays?.()??[])]);}catch{}const isOpen=d=>closed.has(d)?false:null;
    const appInfo=this.appLotsNow(),mine=new Set(appInfo.lots.keys());const out=[];
    const watched=this.ordersWatched();
    for(const lot of shorts.filter(l=>Number(l.quantity)>0&&mine.has(`${l.symbol}|${l.loanDate}`))){const {end,lastDay}=SS.loanEnd(lot.loanDate,maxDays,isOpen);if(SS.businessDaysTo(today,lastDay,isOpen)>before)continue;const d=this.loanEndDecision(scope,lot);if(d.list)out.push({symbol:lot.symbol,loanDate:lot.loanDate,end,lastDay,cause:d.list.cause,words:d.list.words});
      else if(d.covered==='armed'&&!watched)out.push({symbol:lot.symbol,loanDate:lot.loanDate,end,lastDay,cause:'unwatched',words:'its cover is armed but not watched until auto trading is started'});}
    return out;}
  // Short selling B3f-2 (rulings-b3f-plan.md 2): the rows of the "Short positions" section, one per open lot in the Korean
  // balance: stock, quantity, sale price, price now, result so far (the proceeds KIS holds less buying it back now),
  // loan date, KIS's end of the loan and the calendar days to it, and the stop: armed (its level), waiting (held, with
  // why) or no working stop (with the cause). A lot the app did not sell (opened in the KIS app) is marked so, and no stop
  // is claimed for it. No open short: [] (the section is absent). No KIS read: the balance and the app's own records.
  shortPositionsView(scope=this.watchScope(),now=Date.now()){const c=this.shortViewCache;if(c&&c.scope===scope&&now-c.at>=0&&now-c.at<5000)return c.value;const value=this.shortPositionsRead(scope,now);this.shortViewCache={scope,at:now,value};return value;}
  // Planner review: one read of the cover stops per call, cached 5 s (portfolioState is called often); a price of 0 is
  // unreadable; a hand short shows a cover stop that exists (not the app's); the last buy-back day and the business days
  // to it are the loan-end rule's own (the app's count), "past" never negative.
  shortPositionsRead(scope,now){const {shorts}=this.shortBalance();const open=shorts.filter(l=>Number(l.quantity)>0);if(!open.length)return [];const SS=require('./short-stops.cjs');
    let p=null;try{p=this.live?.exposure?.policy?.(this.live.identity())?.short;}catch{}const maxDays=Number(p?.maxDays)>0?Number(p.maxDays):90;
    const today=require('./market-hours.cjs').seoulDay(now);let closed=new Set();try{closed=new Set([...(this.closedDays??[]),...(this.officialClosedDays?.()??[])]);}catch{}const isOpen=d=>closed.has(d)?false:null;
    const mine=new Set(this.appLotsNow().lots.keys());
    let unprotected=[];try{unprotected=this.unprotectedNow(scope).filter(u=>u.short);}catch{unprotected=[];}
    let stops=[];try{stops=this.desk.recentRows('conditional_orders',scope,500).filter(o=>o.side==='Buy'&&o.credit?.kind==='cover'&&o.purpose==='stop_loss'&&['armed','firing'].includes(o.status));}catch{stops=[];}
    const num=v=>typeof v==='number'&&Number.isFinite(v)?v:null,pos=v=>num(v)!=null&&v>0?v:null;
    // A lot listed because the app sold a short of the stock and cannot tie it (unmatched or ambiguous) is not shown as
    // opened by hand: its row says why it has no stop (found in the 1.5.75 desktop run).
    const untiedKey=new Set(unprotected.filter(u=>['unmatched','ambiguous'].includes(u.cause)).map(u=>`${u.symbol}|${u.loanDate}`));
    return open.map(l=>{const byHand=!mine.has(`${l.symbol}|${l.loanDate}`)&&!untiedKey.has(`${l.symbol}|${l.loanDate}`);let lastDay=null,businessDaysLeft=null;try{if(l.loanDate){lastDay=SS.loanEnd(l.loanDate,maxDays,isOpen).lastDay;businessDaysLeft=SS.businessDaysTo(today,lastDay,isOpen);}}catch{}
      const price=pos(l.price),result=num(l.proceeds)!=null&&price!=null?Math.round(l.proceeds-Number(l.quantity)*price):null;
      const armed=stops.find(o=>o.symbol===l.symbol&&o.credit?.loanDate===l.loanDate)??null,level=Number(armed?.conditions?.[0]?.value);let stop=null;
      if(byHand){if(armed)stop={state:'armed',level:Number.isFinite(level)?level:null,notApps:true};}
      else{const u=unprotected.find(x=>x.symbol===l.symbol&&x.loanDate===l.loanDate);if(u)stop=u.held?{state:'waiting',why:u.waiting??'held'}:{state:'none',cause:u.outcome??u.cause??'its stop is not working'};
        else stop=armed?{state:'armed',level:Number.isFinite(level)?level:null}:{state:'none',cause:'no cover stop is armed'};}
      return {symbol:l.symbol,name:l.name??null,quantity:Number(l.quantity),entryPrice:num(l.entryPrice),price,result,loanDate:l.loanDate??null,lastDay,businessDaysLeft:businessDaysLeft!=null&&businessDaysLeft<0?null:businessDaysLeft,pastLastDay:businessDaysLeft!=null&&businessDaysLeft<0,byHand,stop};});}
  // The decision for one short lot from its own cover-stop record, with its order's state at KIS.
  shortLotDecision(scope,lot){const SS=require('./short-stops.cjs');let rows=[];try{rows=this.desk.lotStops(scope,lot.symbol,lot.loanDate);}catch{return {list:{cause:'unreadable',words:'its cover stop record could not be read'}};}
    const rec=o=>{try{return this.live?.orders?.().find(r=>r.id===o.proposalId)??null;}catch{return null;}};return SS.lotDecision(rows,{brokerStatus:o=>rec(o)?.status??null,brokerFilled:o=>rec(o)?.filled??0,brokerExpired:o=>{const r=rec(o);return Boolean(r&&Number.isFinite(r.expiresAt)&&r.expiresAt<Date.now());}});}
  // Unprotected holdings: the desk's (a stop rejected or lapsed), and a stop that was hit and is held by the one-open rule
  // (held: it is sent once that order is done; until then the holding has no working stop), running or stopped.
  unprotectedNow(scope){const positions=this.brokerPositions();const SS=require('./short-stops.cjs');const {shorts}=this.shortBalance();
    // B3d-2: short lots whose cover stop was rejected or lapsed, and cover stops hit and held, as a long's.
    let rows=[];try{rows=[...this.desk.recentRows('conditional_orders',scope)].sort((x,y)=>(y.closedAt??y.createdAt??0)-(x.closedAt??x.createdAt??0));}catch{rows=[];}
    const appInfo=this.appLotsNow(),appLots=new Set(appInfo.lots.keys());
    // Stage 1c: a short lot the app cannot tie to its own filled short of that stock (no lot matched it) is listed, never
    // left silently without a stop.
    const untied=shorts.filter(l=>Number(l.quantity)>0&&appInfo.leftovers.some(x=>x.symbol===l.symbol&&x.loanDate===l.loanDate)).map(l=>({symbol:l.symbol,short:true,loanDate:l.loanDate,...(amb=>amb?{orderId:amb.orderId,cause:'ambiguous',outcome:"the app sold a short of this stock and cannot tell which of its lots is the app's, so none has the app's cover stop; buy it back in KIS's own app"}:{orderId:appInfo.unmatched.find(u=>u.symbol===l.symbol)?.orderId??null,cause:'unmatched',outcome:"the app sold a short of this stock but cannot tie it to this lot's loan date, so it has no cover stop; buy it back in KIS's own app"})(appInfo.ambiguous.find(u=>u.symbol===l.symbol&&u.candidates.includes(l.loanDate))),quantity:l.quantity,heldQuantity:l.quantity,coveredQuantity:0,rejectedAt:new Date().toISOString()}));
    const appList=shorts.filter(l=>Number(l.quantity)>0&&appLots.has(`${l.symbol}|${l.loanDate}`)).map(l=>[l,this.shortLotDecision(scope,l)]).filter(([,d])=>d.list).map(([l,d])=>{const last=(()=>{try{return this.desk.lotStops(scope,l.symbol,l.loanDate)[0];}catch{return null;}})();return last?.acknowledgedAt?null:{symbol:l.symbol,short:true,loanDate:l.loanDate,orderId:last?.id??null,quantity:l.quantity,heldQuantity:l.quantity,coveredQuantity:0,cause:d.list.cause,...(d.list.held?{held:true,waiting:'your approval of its cover'}:{}),rejectedAt:new Date(last?.closedAt??Date.now()).toISOString(),outcome:d.list.words};}).filter(Boolean);
    // Shorts on, stage 3: with conditional orders off the app arms no cover stop and no loan-end cover, so every app lot is
    // listed with that cause (in place of its own record's), never shown as stopped.
    const condOff=this.config.conditionalOrders!==true&&this.config.scope!=='paper';
    const offList=condOff?shorts.filter(l=>Number(l.quantity)>0&&appLots.has(`${l.symbol}|${l.loanDate}`)).map(l=>({symbol:l.symbol,short:true,loanDate:l.loanDate,orderId:null,quantity:l.quantity,heldQuantity:l.quantity,coveredQuantity:0,cause:'conditional-off',rejectedAt:new Date().toISOString(),outcome:COND_OFF_WORDS})):[];
    const shortList=[...(condOff?offList:appList),...untied,...SS.unprotectedShorts({shorts:shorts.filter(l=>!appLots.has(`${l.symbol}|${l.loanDate}`)&&!untied.some(u=>u.symbol===l.symbol&&u.loanDate===l.loanDate)),rows,lapsed:o=>{try{return ['Canceled','Rejected','Expired'].includes(this.desk.sellStatus?.(o));}catch{return false;}}})];
    let heldCovers=[];try{heldCovers=this.desk.orders(scope).filter(o=>SS.isCover(o)&&!shortList.some(u=>u.symbol===o.symbol&&u.loanDate===o.credit.loanDate)).map(o=>[o,this.stopHeldNow(o),shorts.find(l=>l.symbol===o.symbol&&l.loanDate===o.credit.loanDate)]).filter(([,h,l])=>h&&l?.quantity>0);}catch{heldCovers=[];}
    const shortsOut=[...shortList,...heldCovers.map(([o,h,l])=>({symbol:o.symbol,short:true,loanDate:l.loanDate,orderId:o.id,quantity:Math.min(l.quantity,o.quantity),heldQuantity:l.quantity,coveredQuantity:0,held:true,waiting:h.why}))];
    const listed=this.desk.unprotected(scope,positions);const seen=new Set(listed.map(u=>u.symbol));
    let held=[];try{held=this.desk.orders(scope).filter(o=>positions?.[o.symbol]?.quantity>0&&!seen.has(o.symbol)).map(o=>[o,this.stopHeldNow(o)]).filter(([,h])=>h);}catch{held=[];}
    const heldRows=held.map(([o,h])=>({symbol:o.symbol,orderId:o.id,quantity:Math.min(positions[o.symbol].quantity,o.quantity),heldQuantity:positions[o.symbol].quantity,coveredQuantity:0,held:true,waiting:h.why}));
    // Item 3c: holdings with stops that together cover fewer shares than are held (Home and the Journal only; the review's
    // own list, agent-desk unprotected, is unchanged).
    let uncovered=[];try{uncovered=this.uncoveredHoldings(scope,positions,new Set([...listed,...heldRows].map(u=>u.symbol)));}catch{uncovered=[];}
    return [...listed,...heldRows,...shortsOut,...uncovered];}
  // Item 3c (planner's ruling, 2026-12-01): a holding with at least one live stop loss (armed or firing) whose stops together
  // cover fewer shares than are held. A purchase still open with its own linked stop: the stop's share of the purchase not
  // yet filled is counted with what it buys, not as cover of shares held, so a position being built is not short of cover
  // and a stop on the new purchase does not hide old shares without one. A holding with no stop is not listed (the agents'
  // and the user's choice). Said, not treated as a fault: stops may be split. Dismissed per holding at its counts.
  // A linked stop whose purchase record cannot be read: the cover is "not known" for that holding (coveredQuantity null),
  // never a number that treats the purchase as bought or not (review of item 3, point 8).
  uncoveredHoldings(scope,positions,skip=new Set()){const stops=this.desk.rows('conditional_orders',scope).filter(o=>o.side==='Sell'&&o.purpose==='stop_loss'&&!o.credit&&(o.status==='armed'||o.status==='firing'));const out=[];
    for(const [symbol,p] of Object.entries(positions??{})){const held=Number(p?.quantity);if(!(held>0)||skip.has(symbol))continue;const mine=stops.filter(o=>o.symbol===symbol);if(!mine.length)continue;
      let unknown=false;const buying=mine.reduce((n,o)=>{if(!o.linkedBuy||o.linkedBuy.settled)return n;const lp=this.linkedPurchase(o);if(!lp){unknown=true;return n;}if(lp.ended)return n;return n+Math.min(Number(o.quantity)||0,Math.max(0,(Number(lp.record?.quantity)||0)-lp.filled));},0);
      const covered=unknown?null:Math.max(0,mine.reduce((n,o)=>n+(Number(o.quantity)||0),0)-buying);if(covered!=null&&covered>=held)continue;
      if(this.desk.uncoveredSeen(scope,symbol)===`${held}|${covered??'unknown'}`)continue;out.push({symbol,heldQuantity:held,coveredQuantity:covered,uncovered:true,...(unknown?{coverUnknown:true}:{})});}
    return out;}
  // Item 9 (the user, 2026-12-01: "The app cancels its own waiting sale and sends the stop at once."; the planner's rulings).
  // A fired cash stop short of free shares because open sales of the same stock hold them takes back, from sales the app's
  // agents made, just enough: a review's sale or proposal (madeBy 'review') or a conditional order's sale that is not a
  // stop's. Never your own (a ticket, or any order you placed in KIS's app or took over), never another stop's, never an
  // extended-session order or one in an unclear state. Proposals first (withdrawn at once), then sales at KIS from the
  // highest price (cancelled; nothing is sent for those shares until the order record shows the cancel). Nothing is taken
  // back when the stop's own send is not allowed now. At most once per firing (takeBack on the stop, cleared when its
  // condition stops holding); a cancel in flight is followed from the orders' own records, also after a restart, and a
  // refused cancel is tried once more after 60 seconds only while the order is still open at KIS with no cancel pending.
  // Returns 'wait' (the stop waits for a cancel), 'freed' (a proposal was withdrawn or every cancel is confirmed: size again)
  // or null (nothing to do).
  // An open app order a hit cash stop may take back: a sale of its stock made by the app's agents (a review's, or a
  // conditional order's that is not a stop's), not yours, not taken over, regular session, with shares left: a proposal
  // inside its time, or an order at KIS with no cancel pending.
  // Item 8 stage (c): the Scout panel's Plan overview and Home's line, from the plan in force and the balances already read
  // (no KIS request): the planByTime block (groups planned beside held, cash, not in a group); by stock, each target's role,
  // its planned share (item F: of the whole account; an older plan's of its own market) beside the share held now, its group and the scout's current period with when it
  // was stated, and for a held stock the period planned at purchase; and how the plan changed over the last runs (targets
  // added and dropped, a period or group changed from → to). No setting; the app only adds up and compares.
  planOverview(scope){const rec=this.scoutStore.latest(scope);if(!rec?.plan)return null;const PBT=require('./plan-by-time.cjs');
    const holdings=[],markets=[];for(const [e,m] of [[this.live,'KR'],[this.usLive,'US']]){if(!e)continue;let snap=null;try{snap=e.riskBalance??e.getConnection?.()?.snapshot;}catch{snap=null;}if(!snap)continue;
      markets.push({market:m,equity:snap.reportedTotal,cash:snap.cash});for(const h of snap.holdings??[])if(h?.quantity>0)holdings.push({symbol:h.symbol,quantity:h.quantity,price:h.marketValue>0?h.marketValue/h.quantity:h.price,market:m});}
    let usdKRW=null;try{usdKRW=this.fx?.()?.usdKRW??null;}catch{}const now=Date.now();let block=PBT.build({holdings,markets,usdKRW,record:rec,fills:this.planFills(),now});
    // Held shares are numbers only when known (review of stage (c), 2026-12-01: "0%" showed with no balance read). By time:
    // every connected account's market read with a known equity above 0, else the groups', "not in a group"'s and cash's
    // held shares are null (shown "—"). The AI's planByTime block is built elsewhere and is not changed here.
    const connected=[[this.live,'KR'],[this.usLive,'US']].filter(([e])=>{try{return Boolean(e?.getConnection?.()?.snapshot?.accountKey);}catch{return false;}}).map(([,m])=>m);
    const read=new Set(markets.filter(x=>Number(x.equity)>0).map(x=>x.market));const allKnown=read.size>0&&markets.every(x=>Number(x.equity)>0)&&connected.every(m=>read.has(m));
    if(block&&!allKnown)block={...block,...(Array.isArray(block.groups)?{groups:block.groups.map(g=>({...g,actualPct:null}))}:{}),...(block.notInAGroup?{notInAGroup:{actualPct:null}}:{}),...(block.cash?{cash:{...block.cash,actualPct:null}}:{})};
    // By stock: of the stock's own market, only when that market's equity is known above 0 (0 when known and not held).
    const native=s=>{const m=/:/.test(s)?'US':'KR',eq=Number(markets.find(x=>x.market===m)?.equity),h=holdings.find(x=>x.symbol===s);return !(eq>0)?null:h?Math.round(h.quantity*h.price/eq*1000)/10:0;};
    // Item F: a weight of the whole account (weightBasis 'whole') is shown beside the held share of the whole account, in won,
    // known only when every connected market's equity is (allKnown) and, with U.S. figures, the rate; one market: the same as native.
    const won=(v,m)=>m==='US'?(usdKRW>0?v*usdKRW:null):v;const wholeEq=allKnown?markets.reduce((n,x)=>{const v=won(Number(x.equity),x.market);return n==null||v==null?null:n+v;},0):null;
    const whole=s=>{if(!allKnown)return null;if(markets.length<=1)return native(s);const m=/:/.test(s)?'US':'KR',h=holdings.find(x=>x.symbol===s);if(!(wholeEq>0))return null;if(!h)return 0;const v=won(h.quantity*h.price,m);return v==null?null:Math.round(v/wholeEq*1000)/10;};
    const per=new Map((block?.holdings??[]).map(h=>[h.symbol,h]));
    const byStock=(rec.plan.targets??[]).map(t=>({symbol:t.symbol,name:t.name??null,role:t.role,plannedPct:t.targetWeightPct??null,heldPct:rec.plan.weightBasis==='whole'||t.weightBasis==='whole'?whole(t.symbol):native(t.symbol),basis:rec.plan.weightBasis==='whole'||t.weightBasis==='whole'?'whole':'market',...(t.weightDropped?{weightDropped:true}:{}),scoutNow:PBT.scoutNow(t,rec.plan,rec.timestamp,now),...(per.get(t.symbol)?{atPurchase:per.get(t.symbol).atPurchase}:{}),...(t.notRestated?{notRestated:true}:{})}));
    let runs=[];try{runs=this.scoutStore.recent(scope,6)??[];}catch{runs=[];}
    const changes=runs.slice(0,5).map((r,i)=>{const prev=runs[i+1]?.plan,cur=r.plan??{},was=new Map((prev?.targets??[]).map(t=>[t.symbol,t]));
      const changed=prev?(cur.targets??[]).filter(t=>was.has(t.symbol)).flatMap(t=>{const o=was.get(t.symbol),out=[];if((o.horizonDays??null)!==(t.horizonDays??null))out.push({symbol:t.symbol,field:'period',from:o.horizonDays??null,to:t.horizonDays??null});
        if((o.horizonGroup??null)!==(t.horizonGroup??null))out.push({symbol:t.symbol,field:'group',from:o.horizonGroup??null,to:t.horizonGroup??null});return out;}):[];
      return {at:r.timestamp,groups:(cur.horizonGroups??null),added:prev?(cur.targets??[]).filter(t=>!was.has(t.symbol)).map(t=>t.symbol):[],dropped:prev?(prev.targets??[]).filter(t=>!(cur.targets??[]).some(x=>x.symbol===t.symbol)).map(t=>t.symbol):[],changed};});
    return {planAt:rec.timestamp,block,byStock,changes};}
  // Item 8 stage (b): the filled orders of the connected accounts (trade_outcomes, from the broker), for the periods planned
  // at purchase (plan-by-time atPurchase).
  planFills(){const accounts=[this.live,this.usLive].flatMap(e=>{try{return e?[e.identity()]:[];}catch{return [];}});let rows=[];try{rows=this.db.prepare('SELECT payload FROM trade_outcomes').all().map(r=>JSON.parse(r.payload));}catch{return [];}
    const {effectOf}=require('./outcome-evaluation.cjs');return rows.map(o=>o.effect?o:{...o,effect:effectOf(o)}).filter(o=>o.source==='broker'&&accounts.includes(o.accountKey)&&o.status!=='Retracted');}
  stopCanTake(stop,o,scope,now=Date.now()){if(!o||o.symbol!==stop.symbol||o.side!=='Sell'||o.credit||o.handsOff)return false;
    const left=Math.max(0,(o.quantity??0)-(o.filled??0));if(left<1||o.session&&!/regular/.test(o.session))return false;
    let by=o.madeBy==='review';if(!by&&o.madeBy==='conditional'){try{const c=this.desk.rows('conditional_orders',scope).find(x=>x.id===o.conditionalId);by=Boolean(c&&c.purpose!=='stop_loss');}catch{by=false;}}if(!by)return false;
    return o.status==='Ready'&&Number.isFinite(o.expiresAt)&&o.expiresAt>now||['Accepted','Partially filled'].includes(o.status)&&Boolean(o.brokerOrderId)&&!o.cancelRequestedAt;}
  // Open orders in KIS's day history that are not the app's (yours in KIS's app). Order numbers are compared without
  // their leading zeros (order-chain norm: KIS gives "0000000101" at the place reply and lists "101" in history; review
  // of item 9, N1), and a row descended from an app order (a revision or cancellation of it) is the app's too. KIS's numbers
  // restart each day, so only the app's records of the engine's current trading day are matched (engine.day(): Seoul's date
  // in Korea, New York's in the U.S., the day the history covers; P1): a record of another day can only make a row read as
  // not the app's, the safe side (a holder: nothing is taken).
  outsideOpen(engine,rows){const {norm}=require('./order-chain.cjs');let hist=[];try{hist=engine.history?.()??[];}catch{return [];}
    let today=null;try{today=typeof engine.day==='function'?engine.day():null;}catch{today=null;}const mine=today?rows.filter(o=>o.day===today):rows;
    const known=new Set(mine.flatMap(o=>[o.brokerOrderId,o.currentBrokerOrderId,...(o.brokerOrderIds??[]),...(o.revisions??[]).map(r=>r?.to)].map(norm).filter(Boolean)));
    for(let grew=true;grew;){grew=false;for(const h of hist){const id=norm(h?.orderId);if(id&&!known.has(id)&&known.has(norm(h.originalOrderId))){known.add(id);grew=true;}}}
    return hist.filter(h=>h&&Number(h.remaining)>0&&['Pending','Partially filled'].includes(h.status)&&!known.has(norm(h.orderId)));}
  async stopTakeBack(order,engine,{need,market,scope,mark={}}){const now=Date.now(),rec=id=>{try{return engine.orders?.().find(o=>o.id===id)??null;}catch{return null;}};
    const tb=order.takeBack;// The KIS order number, as the other lines show it (review of item 9: the internal id was shown).
    const W=ids=>`waiting for the cancel of the app's sale (${ids.map(id=>{const o=rec(id);return o?.currentBrokerOrderId??o?.brokerOrderId??id;}).join(', ')})`;
    if(tb?.pending?.length){const open=tb.pending.filter(id=>{const o=rec(id);return o&&!['Canceled','Filled','Rejected'].includes(o.status);});
      if(!open.length){this.desk.update(order,{takeBack:{...tb,pending:[],confirmedAt:now},waiting:null});order.takeBack={...tb,pending:[],confirmedAt:now};return 'freed';}
      // A refused cancel (still open at KIS, no cancel pending, not unclear): once more after 60 seconds.
      for(const id of open){const o=rec(id);if(o&&['Accepted','Partially filled'].includes(o.status)&&!o.cancelRequestedAt&&!(tb.retried??[]).includes(id)&&now>=(tb.retryAt??0)){
        try{await engine.revise(id,{cancel:true});}catch{}tb.retried=[...(tb.retried??[]),id];}}
      this.desk.update(order,{status:'armed',takeBack:{...tb,pending:open},waiting:W(open),nextCheckAt:now+10000});return 'wait';}
    if(tb)return null;
    // The stop's own send must be allowed now: sent by itself (auto trading's or the stopped-watch's permission), no KIS
    // request-limit or service wait. (The session, the holds and a busy engine are checked before this point.)
    let auto=false;try{auto=Boolean(this.recordDecides(engine,market)?this.autoWhileStopped(market):this.config.conditionalAutoSubmit&&this.config.autoSubmit&&engine.autoEnabled!==false);}catch{auto=false;}
    let paused=null;try{paused=this.armedPause?.()??null;}catch{}if(!auto||paused||engine.busy)return null;
    let rows=[];try{rows=engine.orders?.()??[];}catch{rows=[];}
    const left=o=>Math.max(0,(o.quantity??0)-(o.filled??0)),price=o=>Number(o.currentPrice??o.limitPrice)||0;
    const can=rows.filter(o=>this.stopCanTake(order,o,scope,now)).sort((x,y)=>(x.status==='Ready'?0:1)-(y.status==='Ready'?0:1)||price(y)-price(x));
    // Review of item 9 (F1): decide first what would still hold the stop after the take-back. An open order at KIS holds it
    // (any in this market under one open order at a time; one of the same stock when several are allowed, as KIS's guard
    // refuses), whoever placed it: the app's records and KIS's history of the day (your orders in KIS's app). If one that
    // cannot be taken would still hold it, nothing is taken and the stop waits as before. Every takeable order at KIS that
    // holds it is taken in the same decision (it would hold the stop otherwise); proposals only as far as the shares need.
    const OPENREC=['Submitting','Uncertain','Accepted','Partially filled','Cancellation uncertain'],takeable=new Set(can.map(o=>o.id));
    const several=engine.severalOpen===true,same=require('./broker-open-orders.cjs').sameStock,inMarket=o=>(/:/.test(String(o.symbol))?'US':'KR')===market;
    const holders=[...rows.filter(o=>inMarket(o)&&OPENREC.includes(o.status)&&!takeable.has(o.id)),...this.outsideOpen(engine,rows)];
    if(holders.some(o=>several?same(o.symbol,order.symbol):true))return null;
    const atKis=can.filter(o=>o.status!=='Ready');const picked=[];let still=need;
    for(const o of atKis){picked.push({o,took:Math.max(0,Math.min(left(o),still))});still-=left(o);}
    for(const o of can.filter(o=>o.status==='Ready')){if(still<=0)break;picked.push({o,took:Math.min(left(o),still)});still-=left(o);}
    if(!picked.length)return null;const taken=[],pending=[];
    for(const {o,took} of picked){const by={stopId:order.id,at:now},label=o.status==='Ready'?`proposal ${o.id}`:`sale ${o.brokerOrderId??o.id}`;
      if(o.status==='Ready'){try{// Expired before now (credit-paths stops reserving a proposal only once expiresAt is past; at the same millisecond it
        // still held the shares and the stop waited behind its own withdrawal).
        engine.annotate?.(o.id,{expiresAt:now-1,reason:'TAKEN_BY_STOP',takenByStop:by});}catch{continue;}
        this.log(order.id,'System','Stop takes back a sale',`Stop for ${order.symbol} hit: withdrew the app's ${label} (Sell ${left(o)}) to sell at once; the stop takes ${took} of its ${left(o)} shares.`);taken.push({id:o.id,label,shares:left(o),took});continue;}
      try{engine.annotate?.(o.id,{takenByStop:by});await engine.revise(o.id,{cancel:true});pending.push(o.id);
        this.log(order.id,'System','Stop takes back a sale',`Stop for ${order.symbol} hit: asked KIS to cancel the app's ${label} (Sell ${left(o)} at ${price(o)}); ${took>0?`the stop takes ${took} of its ${left(o)} shares`:`it would hold the stop at KIS; the stop takes none of its ${left(o)} shares`}. Nothing is sent for them until KIS confirms the cancel.`);taken.push({id:o.id,label,shares:left(o),took});}
      catch(error){const code=require('./broker-errors.cjs').classify(error).code;
        this.log(order.id,'System','Stop takes back a sale',`Stop for ${order.symbol} hit: KIS did not cancel the app's ${label} (${code}); the stop waits behind it.`);
        // Refused (still open, no cancel pending): followed like a pending one, with its one retry after 60 seconds; an unclear
        // reply (Cancellation uncertain) is never retried, only followed from the order history.
        const after=rec(o.id);if(after&&!['Canceled','Filled','Rejected'].includes(after.status))pending.push(o.id);}}
    const next={at:now,taken,pending,retryAt:now+60000};order.takeBack=next;
    if(pending.length){this.desk.update(order,{status:'armed',takeBack:next,waiting:W(pending),nextCheckAt:now+10000});return 'wait';}
    this.desk.update(order,{takeBack:next});return 'freed';}
  // The condition of a stop that took back a sale no longer holds: the stop stays armed and the sale stays cancelled (said once).
  endTakeBack(order){const tb=order.takeBack;if(!tb)return null;const what=(tb.taken??[]).map(t=>t.label).join(', ')||'the app\'s sale';
    this.log(order.id,'System','Stop takes back a sale',`Stop for ${order.symbol}: its condition no longer holds, so it stays armed; ${what} stays ${(tb.taken??[]).every(t=>/^proposal/.test(t.label))?'withdrawn':'cancelled'} and is not placed again.`);return {takeBack:null};}
  // The user dismisses a holding's "fewer shares covered" row at its counts now; it comes back once they change.
  dismissUncovered(scope,symbol){const row=this.uncoveredHoldings(scope,this.brokerPositions()).find(u=>u.symbol===symbol);if(!row)throw new Error('NOT_FOUND');this.desk.dismissUncovered(scope,symbol,`${row.heldQuantity}|${row.coveredQuantity??'unknown'}`);return row;}
  // Short selling B3d-1: a short's limit, its placement price raised to the uptick floor from the polled last trade (the
  // send checks it again against the price read then). No fresh last trade: the placement price, which the send refuses
  // if it is below the floor.
  shortLimit(symbol,placementPrice,now=Date.now()){const R=require('./short-rules.cjs');const q=(this.marketQuotes?.()??[]).find(x=>x?.symbol===symbol);
    const session=this.krShortSession(now),floor=R.floorNow({session,last:q?.price,lastAt:require('./armed-quotes.cjs').quoteTime(q),previousClose:q?.previousClose??null,now});
    // The opening auction needs the previous close; without it the short is not priced or sent (it waits for the regular session).
    if(session==='auction'&&floor==null)throw Object.assign(new Error('SHORT_AUCTION_NO_CLOSE'),{detail:'In the opening auction the previous close is not known, so the short waits for the regular session.'});
    return R.shortPrice(placementPrice,floor)??placementPrice;}
  // Short selling B3c: the Korean session a short is priced in now: 'auction' (the 30 minutes before the open), 'regular'
  // (the open to the app's last order time, krWindow, special days included), else 'other' (no short).
  krShortSession(now=Date.now()){const day=new Date(now+9*3600000).toISOString().slice(0,10),m=Math.floor(((now+9*3600000)%86400000)/60000);const w=require('./kr-hours.cjs').krWindow(day);
    // Not a Korean business day by the app's calendar (weekends, the KIS calendar's closed days, days seen closed): no session.
    // An unreadable calendar is no session for a short; the tracker goes on with the other orders.
    let closed;try{closed=new Set([...(this.closedDays??[]),...(this.officialClosedDays?.()??[])]);}catch{return 'other';}const wd=new Date(now+9*3600000).getUTCDay();if(wd===0||wd===6||closed.has(day))return 'other';
    return m>=w.open-30&&m<w.open?'auction':m>=w.open&&m<w.appEnd?'regular':'other';}
  // Why a market's orders wait under one open order at a time, or null: an earlier app order there is unclear, or another
  // is open. A passing cause (B-4 review): an armed order waits and is checked again, never closed for it.
  oneOpenWait(engine,market){if(!engine||engine.severalOpen)return null;let rows=[];try{rows=(engine.orders?.()??[]).filter(o=>typeof o.symbol==='string'&&(/:/.test(o.symbol)?'US':'KR')===market);}catch{return null;}const where=market==='US'?'the U.S.':'Korea';
    if(rows.some(o=>o.status==='Uncertain'))return `an earlier order in ${where} is unclear`;
    if(rows.some(o=>['Submitting','Accepted','Partially filled','Cancellation uncertain'].includes(o.status)))return `another order in ${where} is open`;return null;}
  unclearOpen(engine){if(engine.severalOpen)return false;try{return engine.orders().some(o=>o.status==='Uncertain');}catch{return true;}}
  // The token fix, fifth review: "KIS never took it". The engine records the Uncertain order not sent; a conditional order
  // (a stop, a cover stop, any armed order) that sent it is armed again, as after a not-sent refusal (its tries not
  // counted, one Activity line). When the unclear reply had stopped the market's trading (one open order at a time) and no
  // permit to send while stopped holds now, nothing is sent until you press Start: returned and shown on Home, never
  // restarted by the app.
  marketHalted(engine){try{return engine?.enabled!==true&&!engine?.permitHolds?.();}catch{return true;}}
  markNotTaken(market,id,confirmation){const engine=market==='US'?this.usLive:this.live;if(!engine)throw new Error('UNKNOWN_ORDER');
    // Sixth review: with orders watched while stopped, the permit may be granted again here; then it is armed and still
    // watched (it may be sent before Start), and the words say that, not "nothing is sent".
    engine.markNotTaken(id,confirmation);try{this.syncConditionalPermits();}catch{}const halted=this.marketHalted(engine);let watched=false;try{watched=!halted&&engine.enabled!==true&&Boolean(engine.permitHolds?.());}catch{}const rearmed=[];
    const scope=this.watchScope();let rows=[];try{rows=this.desk.rows('conditional_orders',scope,'submitted').filter(c=>c.proposalId===id||c.orderId===id);}catch{rows=[];}
    for(const c of rows){if(Number(c.expiresAt)<=Date.now()){this.desk.update(c,{status:'expired',closedAt:Date.now(),outcome:'KIS never took its order; it had expired, so it is not armed again.'});continue;}
      const w=halted?'KIS never took its order; armed again, nothing is sent until you press Start':watched?'KIS never took its order; armed again, watched while auto trading is stopped':'KIS never took its order; armed again';
      this.desk.update(c,{status:'armed',waiting:w,outcome:null,closedAt:null,proposalId:null,orderId:null,brokerStatus:null,unconfirmed:false,notTakenAt:Date.now(),nextCheckAt:Date.now()});
      this.log(c.id,'System','Conditional order · armed again',`${c.side} ${c.quantity} ${c.symbol} (${c.purpose}): you confirmed KIS never took its order, so it is armed again${halted?`. ${market==='US'?'U.S.':'Korean'} auto trading is stopped (the unclear reply stopped it): nothing is sent until you press Start`:watched?`. ${market==='US'?'U.S.':'Korean'} auto trading is stopped, but orders are watched while stopped: it may be sent before you press Start`:''}.`);rearmed.push({id:c.id,symbol:c.symbol,side:c.side,quantity:c.quantity,purpose:c.purpose});}
    return {rearmed,halted,watched,market};}
  // Seventh review: what will hold once one Uncertain order of this market is marked not taken, by the permit rule
  // (syncConditionalPermits): 'running' (trading on), 'watched' (stopped, but the setting is on for this account, in
  // scope, and no other order is unclear: the permit is granted again and a stop may be sent right away), 'halted'
  // (nothing is sent until Start). Never promises 'halted' when it cannot tell: 'unknown' reads as 'may be sent'.
  notTakenOutlook(market){try{const engine=market==='US'?this.usLive:this.live;if(!engine)return 'unknown';if(engine.enabled===true)return 'running';
    const WS=require('./watch-while-stopped.cjs');if(!this.watchingWhileStopped()||!WS.inScope(this.config.scope,market))return 'halted';
    const others=engine.severalOpen?0:engine.orders().filter(o=>o.status==='Uncertain').length-1;if(others>0)return 'halted';
    let account=null;try{account=engine.identity();}catch{}return account?'watched':'halted';}catch{return 'unknown';}}
  // Home: armed again after "KIS never took it" while the market's trading is stopped, per market.
  notTakenHeld(){const out=[];let rows=[];try{rows=this.desk.orders(this.watchScope()).filter(o=>o.notTakenAt);}catch{return out;}
    for(const [engine,market] of [[this.live,'KR'],[this.usLive,'US']]){if(!engine||!this.marketHalted(engine))continue;const mine=rows.filter(o=>(/:/.test(o.symbol)?'US':'KR')===market);if(mine.length)out.push({market,orders:mine.slice(0,3).map(o=>({symbol:o.symbol,side:o.side,quantity:o.quantity,purpose:o.purpose}))});}
    return out;}
  // Orders while stopped, B-1 (electron/armed-quotes.cjs): every stock the armed conditional orders read (their own and
  // their conditions'), per market, while they are watched (none otherwise), for main.cjs's reader of their prices.
  watchedSymbols(market){if(!this.conditionalMonitoringActive())return [];return require('./armed-quotes.cjs').symbolsOf(this.desk.orders(this.watchScope()),market);}
  // The copies read for the watch only (main.cjs's reader), kept apart from the polled quotes: no other reader sees them.
  // Each read attempt of a watched stock: when, and whether it gave a price (a stock whose reads keep failing moves back in
  // the order, is retried at most once a minute, and is named by its own cause on Home); successful reads per market, for
  // the capacity test.
  armedAttempted(symbol,ok,at=Date.now()){(this.armedAttempts??=new Map());const p=this.armedAttempts.get(symbol);this.armedAttempts.set(symbol,{at,ok,fails:ok?0:(p?.fails??0)+1});
    if(ok){const m=String(symbol).includes(':')?'US':'KR';(this.armedReads??={})[m]=[...(this.armedReads[m]??[]).filter(t=>at-t<120000),at];}}
  acceptArmedQuote(q){if(!q?.symbol||!(q.price>0))return;(this.armedQuotes??=new Map());
    const row=String(q.symbol).includes(':')?{...q,venue:q.venue??'regular',timestamp:q.retrievedAt,stale:!q.session}:{...q,source:'rest'};this.armedQuotes.set(q.symbol,row);}
  // The watch's own view (the 5-second check and trailing stops): per watched stock the newer of the polled quote and the
  // copy, nothing older than 2 minutes. watchData(): formulaData with prices from that view only.
  watchQuotes(now=Date.now()){let base=[];try{base=this.liveQuotes();}catch{}const watched=[...this.watchedSymbols('KR'),...this.watchedSymbols('US')];if(!watched.length)return base;
    return require('./armed-quotes.cjs').watchQuotes(base,this.armedQuotes,watched,now);}
  watchData(now=Date.now()){const view=this.watchQuotes(now),base=this.formulaData();return {...base,price:sym=>view.find(q=>q.symbol===sym&&Number.isFinite(q.price))?.price??null};}
  armedNeeds(market,now=Date.now()){const watched=this.watchedSymbols(market);if(!watched.length)return [];const AQ=require('./armed-quotes.cjs');
    // The latest copy of each stock known, even one too old to use: the stalest-first order goes by it.
    const last=new Map();let base=[];try{base=this.liveQuotes();}catch{}for(const q of [...base,...(this.armedQuotes?.values()??[])]){const t=AQ.quoteTime(q);if(q?.symbol&&Number.isFinite(t)&&!(last.get(q.symbol)>=t))last.set(q.symbol,t);}
    // ... or the last attempt to read it, so a failed read moves it back; one whose last read failed waits a minute.
    for(const [s,a] of this.armedAttempts??[])if(Number.isFinite(a.at)&&!(last.get(s)>=a.at))last.set(s,a.at);
    return AQ.needs(watched,this.watchQuotes(now),now,last).filter(s=>{const a=this.armedAttempts?.get(s);return !(a&&!a.ok&&now-a.at<AQ.RETRY_FAILED_MS);});}
  // The Home line's stocks (no price on checks 30 s apart, past the first read's grace), updated by the tick.
  staleWatched(){return this.staleShown??[];}
  updateArmedWatch(now=Date.now()){const AQ=require('./armed-quotes.cjs');const armed=[...this.watchedSymbols('KR'),...this.watchedSymbols('US')];
    if(this.armedQuotes)for(const s of [...this.armedQuotes.keys()])if(!armed.includes(s))this.armedQuotes.delete(s);
    if(this.armedAttempts)for(const s of [...this.armedAttempts.keys()])if(!armed.includes(s))this.armedAttempts.delete(s);
    if(!armed.length&&!this.staleTracker)return;this.staleTracker??=new AQ.StaleTracker();
    const view=this.watchQuotes(now);this.staleShown=this.staleTracker.update(armed,AQ.staleArmed(armed,view,{now,open:(m,t)=>this.sessionOpen(m,t)}),now);
    // The reader's backlog per market: since when some watched stock has needed a read without a pause. Past 2 minutes, the
    // stale stocks are said to be too many to price (the reader cannot keep up), not a passing gap.
    this.armedBacklog??={};for(const m of ['KR','US']){let n=[];try{n=this.armedNeeds(m,now);}catch{}if(n.length)this.armedBacklog[m]??=now;else this.armedBacklog[m]=null;}
    // A stock of a closed market named in an order of an open market cannot be priced fresh: the order's own row says so.
    const closedNote=sym=>`no live price for ${sym} while its market is closed`;const have=new Set(view.map(q=>q.symbol));
    for(const o of this.desk.orders(this.watchScope())){const own=String(o.symbol).includes(':')?'US':'KR';let open=false;try{open=this.sessionOpen(own,now);}catch{}
      const missing=open?AQ.orderSymbols(o).find(s=>s!==o.symbol&&(String(s).includes(':')?'US':'KR')!==own&&!have.has(s)&&!this.sessionOpen(String(s).includes(':')?'US':'KR',now)):null;
      const want=missing?closedNote(missing):null;if(want&&o.waiting!==want&&(o.waiting==null||/while its market is closed$/.test(o.waiting)))this.desk.update(o,{waiting:want});
      else if(!want&&/while its market is closed$/.test(o.waiting??''))this.desk.update(o,{waiting:null});}}
  // Why each of the Home line's stocks has no price, by its own cause: KIS's request limit or the service's cool-down being
  // waited out (limit, with its time); its last reads failed (failed: "no price from KIS"); more stocks needing reads in its
  // market than the reader read in the last 2 minutes, with a backlog that long (capacity, with the orders left unwatched);
  // else a passing gap.
  armedStaleWhy(now=Date.now()){const s=this.staleShown??[];if(!s.length)return null;let pause=null;try{pause=this.armedPause?.()??null;}catch{}
    const mk=x=>String(x).includes(':')?'US':'KR';const failed=s.filter(x=>{const a=this.armedAttempts?.get(x);return a&&!a.ok;});const rest=s.filter(x=>!failed.includes(x));
    const over=m=>{const t=this.armedBacklog?.[m];if(!(t!=null&&now-t>=120000))return false;let n=[];try{n=this.armedNeeds(m,now);}catch{}const reads=(this.armedReads?.[m]??[]).filter(x=>now-x<120000).length;return n.length>reads;};
    const limit=pause?rest:[],cap=pause?[]:rest.filter(x=>over(mk(x))),gap=pause?[]:rest.filter(x=>!cap.includes(x));
    const orders=[...new Set(this.desk.orders(this.watchScope()).filter(o=>require('./armed-quotes.cjs').orderSymbols(o).some(x=>cap.includes(x))).map(o=>o.symbol))];
    return {limit:limit.length?{until:pause,stocks:limit}:null,failed,capacity:cap.length?{watched:this.watchedSymbols('KR').length+this.watchedSymbols('US').length,stocks:cap,orders}:null,gap};}
  dryRuns(limit=5){return this.db.prepare('SELECT payload FROM dry_runs ORDER BY timestamp DESC LIMIT ?').all(limit).map(r=>{const {snapshot,...rest}=JSON.parse(r.payload);return rest;});}
  // What a dry-run review would cost before it starts: today's AI use against the limits, and an estimate from the
  // recent completed reviews on the model it would run on (a review is one or more requests). model: the dry run's
  // override (release gate R1: a Claude trading model gets its own measured cost, or none until a review on it completed).
  dryRunEstimate({model=null}={}){const m=require('./ai-models.cjs').CLAUDE_TRADING_MODELS.includes(model)?model:this.config.openaiModel,claude=m.startsWith('claude-');
    const same=c=>claude?String(c.model??'').startsWith(m):c.model===m;
    const day=seoulDate(),vendor=this.vendorOf(m),usage=this.vendorUsage(vendor,day),limits=vendorLimits(this.config,vendor);
    // Claude trading D-2 (D-0 note section 0): live reviews first; for Claude with no live review yet, its dry runs (kind
    // dry-run), so the estimate is never missing after a completed Claude dry run. basis says which.
    const calls=this.db.prepare('SELECT payload FROM ai_calls ORDER BY rowid DESC LIMIT 400').all().map(r=>JSON.parse(r.payload)).filter(same);
    const live=calls.filter(c=>!c.kind),fromDry=claude&&!live.some(c=>c.status==='completed'&&Number.isFinite(c.accountedMicro));const all=fromDry?calls.filter(c=>c.kind==='dry-run'):live;
    const rows=all.filter(c=>c.status==='completed'&&Number.isFinite(c.accountedMicro));
    const byReview=new Map();for(const c of rows){const v=byReview.get(c.reviewId)??{micro:0,calls:0};v.micro+=c.accountedMicro;v.calls++;byReview.set(c.reviewId,v);}
    const recent=[...byReview.values()].slice(0,10);const sorted=recent.map(v=>v.micro).sort((a,b)=>a-b);const median=sorted.length?sorted[Math.floor(sorted.length/2)]:null;
    const usd=v=>v==null?null:Math.round(v)/1e6;
    const reserveFigures=vendor==='anthropic'?this.claudeReservation(m,limits):null;
    return {model:m,...(reserveFigures?{claude:reserveFigures}:{}),vendor:claude?'Anthropic':'OpenAI',ran:all.length>0||live.length>0,estimateUSD:usd(median),highUSD:usd(sorted.at(-1)??null),requests:recent.length?{min:Math.min(...recent.map(v=>v.calls)),max:Math.max(...recent.map(v=>v.calls))}:null,basis:`${recent.length} recent ${m} ${fromDry?'dry run':'review'}${recent.length===1?'':'s'}`,
      today:{provider:VENDOR_NAMES[vendor],calls:usage.calls,usedUSD:usd(usage.reservedMicro),maxCalls:limits.unlimitedCalls?null:limits.maxCallsPerDay,maxUSD:limits.unlimitedBudget?null:limits.maxUSDPerDay},
      note:'A dry-run review counts against the same daily AI limits as live reviews.'};
  }
  async assembleReviewContext({watchScope,trigger='User request',externalDecision=null,setStage=()=>{},evidence}){
    let context;
      // Korean breadth and flows are refreshed before each review while the Korean session is open, so no review starts
      // from a previous session's reading.
      try{await this.freshenMarket?.();}catch{}
      // Open orders are checked against KIS order history first, so a review does not reason from a stale order status.
      await this.reconcileOpenOrders();
      let usValue;let execution=this.config.scope==='us'?this.usLive:this.live;
      if(this.config.scope!=='paper') {
        if(this.config.scope==='us'||this.config.scope==='both')usValue=await this.refreshUS();
        if(externalDecision)throw new Error('EXTERNAL_KIS_DISABLED');
        if(require('./ai-models.cjs').decisionMaker(this.config)==='ai'&&!this.consentFor(this.agentModel('trading').openaiModel))throw new Error('DATA_SHARING_NOT_ENABLED');
        if(this.config.scope==='both'){const kr=await this.live.context(),us=await this.usLive.context(usValue);kr.tradingCosts=this.costs?.context('KR',kr.universe,kr.positions);us.tradingCosts=this.costs?.context('US',us.universe,us.positions);context=require('./combined-context.cjs').combinedContext(kr,us,this.fx?.(),this.metadata?.());this.askLendRefresh(kr);}else{context=await execution.context(this.config.scope==='us'?usValue:null);if(this.config.scope!=='us')this.askLendRefresh(context);}context.news=this.newsContext();if(context.environment!=='local-paper'){const stories=this.storiesContext();if(stories.length)context.topStories=stories;}context.reviewedLessons=this.db.prepare('SELECT text FROM lessons WHERE approved=1 ORDER BY rowid DESC LIMIT 5').all().map(row=>row.text);
      }else context=this.context();
      // Item A3: the Korean cash the review sizes from is the figure the cash check applies, when that is missing or lower;
      // before the gate, the pending-input hash, positionSizing and planGap read it. The engine's own context is untouched.
      require('./review-context.cjs').sizingCash(context);
      // Short selling B3e: each open short's cover stop, as a fact, while shorts are enabled.
      if(context.environment!=='local-paper')try{this.coverStopFacts(context,watchScope);}catch{}
      setStage('Local trade evidence');const shorts=this.shortFactsInForce();this.outcomes.sync();this.memory.sync({covers:shorts});const accounts=[this.live,this.usLive].flatMap(engine=>{try{return [engine.identity()];}catch{return [];}});const lessons=this.memory.relevantLessons(context,accounts,{covers:shorts});context.reviewedLessons=lessons.map(row=>row.text);const lessonIds=lessons.map(row=>row.id);
      // The last filled entry and exit per held or recently traded symbol, with the reviews that decided them (audit 2026-11-04, Stage 4).
      if(context.environment!=='local-paper')try{const tag=this.accountTag()?.key??null;const outcomes=this.db.prepare('SELECT payload FROM trade_outcomes').all().map(r=>JSON.parse(r.payload));const ids=[...new Set(outcomes.map(o=>o.reviewId).filter(Boolean))];
        const reviewAt=new Map(ids.length?this.db.prepare(`SELECT id,json_extract(payload,'$.timestamp') AS t FROM reviews WHERE id IN (${ids.map(()=>'?').join(',')})`).all(...ids).map(r=>[r.id,r.t]):[]);
        const since=tag?this.db.prepare("SELECT count(*) AS n FROM reviews WHERE json_extract(payload,'$.account.key')=? AND json_extract(payload,'$.timestamp')>?"):null;
        const memory=require('./position-memory.cjs').build(outcomes,{accounts,positions:context.positions,reviewAt,reviewsSince:(symbol,t)=>since?since.get(tag,t).n:null,shorts});if(memory.length)context.positionMemory=memory;}catch{}
      const conflicts=this.scoreboard.conflicts().filter(c=>lessonIds.includes(c.a)&&lessonIds.includes(c.b));if(conflicts.length)context.lessonConflicts=conflicts.map(c=>({lessons:[lessonIds.indexOf(c.a)+1,lessonIds.indexOf(c.b)+1],symbol:c.symbol,note:c.reason+' Weigh both; neither is a validated rule.'}));
      if(context.environment!=='local-paper'){const board=this.scoreboard.context();if(board)context.decisionScoreboard=board;const macro=this.macro?.context();if(macro)context.macro=macro;}
      setStage('Portfolio context');const emergency=context.environment==='kis'?{...this.emergencyState(),active:false,loss:null}:this.emergencyState();
      if(context.environment==='kis'){const policy=context.risk;const {lossStatus}=require('./loss-policy.cjs');const own=(()=>{try{return (this.config.scope==='us'?this.usLive:this.live)?.getState().loss??null;}catch{return null;}})();if(own){emergency.loss=own;emergency.active=Boolean(own.breached);}else emergency.loss=lossStatus(policy.lossLimit??{mode:'amount',value:policy.maxDailyLossKRW},policy.baseline,context.equity);emergency.active=emergency.loss.breached;}
      // Combined reviews state trading costs once (not again inside markets[]) and the tax rules once for both markets.
      if(context.environment==='kis-combined')Object.assign(context,require('./review-context.cjs').combineTradingCosts(context.markets));
      else context.tradingCosts=context.environment==='kis-combined'?null:context.environment==='local-paper'?{basis:'simulation',currency:'KRW',commissionPct:.1,slippagePct:.1,saleTaxPct:0,capitalGainsTax:'Not modeled in the local paper simulator. Live trading uses your fee and tax settings.'}:this.costs?.context(context.market??'KR',context.universe,context.positions);context.emergency=emergency;context.userGuidelines=this.config.guidelines;const peak=context.environment==='local-paper'?(this.paper.account().dayPeakEquity??this.paper.account().dayBaseline):(context.environment==='kis-combined'?null:context.risk.dayPeakEquity??context.risk.baseline);context.performance={dailyBaseline:emergency.loss?.baseline??null,observedDailyPeak:peak,currentEquity:context.equity,drawdownFromObservedPeakPct:peak>0?Math.max(0,(peak-context.equity)/peak*100):null};
      context.reviewInterval=this.reviewInterval.get(watchScope,this.config,{lastStart:this.reviewStart});context.extendedSessions=this.extendedSessions();if(context.environment==='kis'||context.environment==='kis-combined'){let history;try{history=context.environment==='kis-combined'?{KR:this.performanceSummary?.('KR')??null,US:this.performanceSummary?.('US')??null}:this.performanceSummary?.(context.market)??null;}catch(error){history={unavailable:'The performance records could not be read.'};if(!this.performanceUnavailableLogged){this.performanceUnavailableLogged=true;try{const at=String(error?.stack??'').match(/([A-Za-z0-9_-]+\.cjs):(\d+)/);this.log(randomUUID(),'System','Performance history unavailable',`The review runs without the performance history: the performance records could not be read (${error?.name??'Error'}${at?` at ${at[1]}:${at[2]}`:''}). Logged once per run.`);}catch{}}}
        // ALL (2026-12-03): the whole account first, read on its own so a failure there keeps KR and US.
        if(context.environment==='kis-combined'&&history&&!history.unavailable){let all;try{all=this.performanceSummary?.('ALL')??null;}catch{all={unavailable:'The whole account\'s performance could not be read.'};}if(all)history={ALL:all,...history};}
        if(history)context.performance.history=history;}
      context.reviewWatches=this.watches.list(watchScope).map(({baseline,revision,...watch})=>watch);{const notHeld=require('./not-held.cjs').contextText(this.config.notHeldPriceReviews);if(notHeld)context.notHeldPriceReviews=notHeld;}
      // Sector moves in the other market, as leads for the next session here (electron/main.cjs sectorLeads).
      if(this.config.scope!=='paper'&&this.sectorLeads){try{const leads=await this.sectorLeads(this.config.scope);if(leads)context.sectorLeads=leads;}catch{}}
      // How a pending order is followed, so reviews do not keep re-deciding an order that is only waiting.
      {const pending=this.pendingOrders();if(pending.length)context.orderFollowUp={orders:pending.map(o=>this.openOrderView(o)),
        // M-1b: what the app does when an order updates follows the user's switch; the note says so either way.
        note:`${this.config.orderUpdateReviews===true?`The app starts a review as soon as a pending order fills, partly fills or is cancelled, and otherwise routine reviews wait for it up to ${ORDER_BACKSTOP_MS/60000} minutes`:`Routine reviews wait for a pending order up to ${ORDER_BACKSTOP_MS/60000} minutes and resume at their scheduled time once it has filled or been cancelled; a fill or cancellation does not start a review of its own`} (price, news and agent triggers and market opens or closes still start reviews). Do not re-decide a pending order in each review: say only what would make you cancel or change it (a broken thesis, a price far from the limit, new evidence), and act if that has happened.`};}if(context.environment!=='local-paper'){const latestPlan=this.scoutStore.latest(watchScope);const plan=require('./scout.cjs').reviewContext(latestPlan,Date.now(),{facts:t=>this.carriedFacts(t,context.quotes),stale:this.staleCarried(latestPlan?.plan?.targets,context.quotes),failed:(()=>{const f=this.scoutStore.failedAfter(watchScope,latestPlan);return f&&f.trigger!=='User request'?f:null;})()});if(plan){context.scoutPlan=plan;const gap=require('./plan-gap.cjs').planGap(context);if(gap)context.planGap=gap;}if(context.environment!=='local-paper')try{const f=require('./plan-by-time.cjs').fromReviewContext(context,{record:plan?latestPlan:null,fills:this.planFills(),now:Date.now()});if(f)context.planByTime=f;}catch{}if(context.environment!=='local-paper'&&this.config.scope!=='us'){const syms=[...Object.keys(context.positions??{}),...(context.universe??[]).map(r=>r.symbol)];const l=this.lendingFacts(syms);if(l)context.lending=l;}const brief=this.scoutBriefState(watchScope);if(brief)context.scoutBrief=brief;context.agentDesk=this.desk.context(watchScope,this.config,(context.universe??[]).map(r=>r.symbol),context.positions,(()=>{try{return this.heldStopFacts(watchScope);}catch{return [];}})());if(context.agentDesk?.notes?.length){const flags=new Map(this.annotatedNotes(this.desk.notes(watchScope)).map(n=>[n.symbol,n]));context.agentDesk.notes=context.agentDesk.notes.map(n=>{const f=flags.get(n.symbol??'');return {...n,...(f?.accountStateConflict?{accountStateConflict:f.accountStateConflict}:{}),...(f?.orderClaimUnverified?{orderClaimUnverified:f.orderClaimUnverified}:{})};});}if(context.agentDesk?.conditionalOrders?.allowed)context.agentDesk.conditionalOrders.monitoring=this.conditionalMonitoringActive()?'active':'inactive: auto trading is paused, so armed orders do not fire until it is started';const story=this.storyContext();if(story.marketNarrative)context.marketNarrative=story.marketNarrative;if(story.similarEpisodes?.length)context.similarEpisodes=story.similarEpisodes;const risk=this.riskContext(context);Object.assign(context,risk);if(context.planGap)require('./plan-gap.cjs').addMinimumPositions(context);try{require('./outside-context.cjs').apply(context,this.outsideData?.()??null);}catch{}const events=this.calendarState(14,(context.universe??[]).map(r=>({symbol:r.symbol,name:r.name})));if(events.length)context.eventCalendar=events.slice(0,15).map(({date,kind,market,symbol,title,estimated})=>({date,kind,market,symbol,title,estimated}));}if(context.environment!=='local-paper'&&this.discovery){const starters=this.discovery.starters?.()??[];const usStarters=['us','both'].includes(this.config.scope)?this.discovery.usStarters?.()??[]:[];const starterCandidates=[...(starters.length?[{market:'KR',symbols:starters,source:'KIS market-cap ranking',note:'Korea has no allowlist, watchlist or holdings, so the largest listed companies were added to the review universe as a starting point. They are not recommendations.'}]:[]),...(usStarters.length?[{market:'US',symbols:usStarters,source:'KIS NASDAQ and NYSE market-cap rankings',note:'The U.S. market has no allowlist, watchlist or holdings, so the largest listed companies were added to the review universe as a starting point. They are not recommendations.'}]:[])];context.discovery={enabled:true,watchlist:this.discovery.list().map(({symbol,name,source,reason})=>({symbol,name,source,reason})),...(starterCandidates.length?{starterCandidates}:{})};}if(EVIDENCE_TRIGGERS.includes(trigger))context.triggerEvidence=evidence===undefined?this.triggerEvidence:evidence;
      try{await this.attachOrderBooks(context);}catch{}
      // The account valuation (electron/valuation.cjs, set by main) is the equity reviews reason from: its low bound, and
      // when it is an estimate, how much it may understate and why. Without both markets in it the engines' figure stays.
      // A valuation that cannot be read is said so (1.5.48 audit, A4): the equity is then KIS's total, not a net figure.
      if(context.environment==='kis-combined'){const c=(()=>{try{return this.valuation?.()?.combined??null;}catch{context.equityUncertainty={...(context.equityUncertainty??{}),reasons:[...(context.equityUncertainty?.reasons??[]),'the account valuation could not be read; equity is the KIS total, which may overstate it']};return null;}})();
        if(c&&c.low!=null&&c.scope.length===2){context.equity=Math.round(c.low);if(!c.exact)context.equityUncertainty={...(context.equityUncertainty??{}),understatedUpToKRW:Math.round(c.high-c.low),reasons:[...new Set([...(context.equityUncertainty?.reasons??[]),...c.reasons])].slice(0,6),basis:'estimated net equity: the low bound'};}}
      // Whether total equity can be trusted for weights: unconfirmed order status, an uncertain settlement or a missing market.
      if(context.environment!=='local-paper'){const reasons=[];if(context.orderReconciliation)reasons.push('open order status unconfirmed');
        reasons.push(...(context.equityUncertainty?.reasons??[]));
        if(!Number.isFinite(context.equity))reasons.push('total equity unavailable (a market or the exchange rate is missing)');context.equityReliability={reliable:!reasons.length,...(reasons.length?{reasons}:{})};}
      // Data gaps that persisted across reviews, with the research already tried (electron/research-gaps.cjs).
      if(context.environment!=='local-paper'){const gaps=this.researchGaps.context(watchScope);if(gaps.length)context.researchGaps=gaps;}
      // Data sources that do not answer (electron/source-health.cjs), present only while one is down. The review gate and the
      // unchanged-review skip compare their own lists of fields, so this never starts a review or counts as a change.
      if(context.environment!=='local-paper')try{const down=this.sourceHealth?.context();if(down)context.sourcesDown=down;}catch{}
      {const open=this.waits.context(watchScope,{enforced:this.config.reviewGate==='on'||this.config.researchSuppression==='on'});if(open.length)context.waits=open;const pending=this.pending.context(watchScope);if(pending.length)context.pendingDecisions=pending;
        if(context.agentDesk){const symbols=[...new Set([...Object.keys(context.positions??{}),...(context.universe??[]).map(r=>r.symbol)])];const list=this.assessments.context(watchScope,{context,symbols,events:this.newsEvents.list(300),movePct:this.config.eventTolerancePct??3});if(list.length)context.assessments=list;}}
      // The previous review on this account, so a reversal (Hold to Buy, waiting to acted) explains what changed.
      // R4 (2026-12-16): its time in Korean time (+09:00), the same instant: the AI copied the UTC text into its explanations.
      if(context.environment!=='local-paper'){const key=this.accountTag()?.key;const prev=key?this.db.prepare("SELECT payload FROM reviews WHERE json_extract(payload,'$.account.key')=? ORDER BY rowid DESC LIMIT 1").get(key):null;
        if(prev){const r=JSON.parse(prev.payload),d=r.decision??{};context.previousReview={at:new Date(r.timestamp+9*3600e3).toISOString().replace('Z','+09:00'),action:d.withheld?'Buy withheld (incomplete plan)':d.action,...(d.action!=='Hold'||d.withheld?{symbol:d.withheld?.symbol??d.symbol,quantity:d.withheld?.quantity??d.quantity}:{}),
          // A(b) 2, 2026-11-19: whether its order went out, and why not (the review decided the same U.S. buy twice).
          ...((d.action==='Buy'||d.action==='Sell')&&!d.withheld?{sent:Boolean(r.orderId)&&!['Rejected','Ready','Uncertain','Submitting'].includes(r.orderOutcome?.status),...(/^(Not sent|Rejected by KIS):/.test(r.executionNote??'')?{notPlaced:String(r.executionNote).slice(0,240)}:{})}:{}),verdicts:Object.fromEntries((d.planVerdicts??[]).map(v=>[v.symbol,v.verdict])),explanation:String(d.explanation??'').slice(0,400),
          // M-6 part 3: the previous review's further orders, and whether each was sent (only when it had them).
          ...(Array.isArray(r.orders)&&r.orders.length?{moreOrders:r.orders.map(o=>({action:o.action,symbol:o.symbol,quantity:o.quantity,sent:Boolean(o.orderId)&&!['Rejected','Uncertain','Submitting'].includes(o.orderOutcome?.status)}))}:{})};}}
    // The review's own stocks join the nightly screening set (screen-universe own list "review").
     try{this.lastReviewUniverse=(context.universe??[]).map(r=>r.symbol).filter(s=>typeof s==='string');}catch{}
     return {context,emergency,usValue,execution,lessonIds};
  }
  // Repeated format failures (1.5.48 audit, A5): after the second in a row, automatic reviews wait 15 minutes, doubling
  // with each further failure up to 6 hours, kept in the database so a restart does not reset it. Your own review
  // requests and an external agent's decisions still run; order tracking, conditional orders and the loss guardrails are
  // separate and keep running. Independent of the consecutive-failure cap, which may be off. A completed review clears it.
  // The backoff as getState() and the attention panel show it (CPU fix F3: the panel no longer builds the whole state).
  reviewBackoffState(){let b;try{b=this.reviewBackoff();}catch{b={until:0};}return b.until>Date.now()?{until:b.until,count:b.count,lastCode:b.lastCode??null,lastRule:b.lastRule??null}:null;}
  reviewBackoff(){this.db.exec('CREATE TABLE IF NOT EXISTS review_backoff(id INTEGER PRIMARY KEY CHECK(id=1),payload TEXT NOT NULL)');const r=this.db.prepare('SELECT payload FROM review_backoff WHERE id=1').get();return r?JSON.parse(r.payload):{count:0,until:0};}
  setReviewBackoff(next){this.reviewBackoff();this.db.prepare('INSERT INTO review_backoff VALUES(1,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload').run(JSON.stringify(next));}
  // OpenAI refusal fix R2 (artifacts/reviews/2026-11-13-openai-rate-limit: design 5, review Q2, the user's emergency
  // decision): one wait per AI provider, shared by every automatic path. A rate limit, a server error, a timeout or a
  // connection failure ('rate') waits max(Retry-After + up to 20 %, 2 min x 2^(n-1)), at most 30 min; used-up credit or a
  // spend limit ('quota') waits 60 min. Failures within a minute of each other count as one (a retry inside one call).
  // The first completed call to that provider ends the wait. Accounting is not touched here (ai-accounting.cjs).
  providerBackoff(vendor){this.db.exec('CREATE TABLE IF NOT EXISTS provider_backoff(vendor TEXT PRIMARY KEY,payload TEXT NOT NULL)');const r=this.db.prepare('SELECT payload FROM provider_backoff WHERE vendor=?').get(vendor);return r?JSON.parse(r.payload):{count:0,until:0};}
  setProviderBackoff(vendor,next){this.providerBackoff(vendor);this.db.prepare('INSERT INTO provider_backoff VALUES(?,?) ON CONFLICT(vendor) DO UPDATE SET payload=excluded.payload').run(vendor,JSON.stringify(next));}
  providerWaitKind(error){const code=error?.message,p=error?.providerError;const E=require('./ai-errors.cjs');
    if(code==='AI_QUOTA_EXHAUSTED'||p&&(E.QUOTA_CODES.includes(p.errorCode)||p.errorType==='insufficient_quota'))return 'quota';
    if(['AI_RATE_LIMITED','AI_SERVER_ERROR','AI_TIMEOUT','AI_REQUEST_FAILED'].includes(code)||p&&(p.status===429||p.status>=500))return 'rate';return null;}
  noteProviderOutcome(vendor,error,now=Date.now()){try{
    const prev=this.providerBackoff(vendor);
    if(!error){if(prev.count||!prev.lastOkAt||now-prev.lastOkAt>60000)this.setProviderBackoff(vendor,{count:0,until:0,lastOkAt:now,...(prev.count?{lastOutage:{kind:prev.kind,firstAt:prev.firstAt,lastAt:prev.lastAt,failures:prev.failures,lastCode:prev.lastCode,endedAt:now}}:prev.lastOutage?{lastOutage:prev.lastOutage}:{})});
      // R3: one recovery notice, only after an outage that was alerted.
      if(prev.count&&prev.alertedAt){const hm=t=>new Date(t).toLocaleTimeString('en-GB',{hour:'2-digit',minute:'2-digit',timeZone:'Asia/Seoul'});const message=`${this.failingCalls(vendor)} running again: ${VENDOR_NAMES[vendor]??vendor} failed from ${hm(prev.firstAt)} to ${hm(prev.lastAt)} KST (${prev.failures??prev.count} attempt${(prev.failures??prev.count)===1?'':'s'}).`;
        this.log(randomUUID(),'System','AI provider recovered',message);try{this.notify?.(`ai-recovered:${vendor}:${prev.firstAt}`,message);}catch{}}
      return;}
    const kind=this.providerWaitKind(error);if(!kind)return;const p=error.providerError??null;
    const same=prev.count&&prev.lastAt&&now-prev.lastAt<60000;const count=same?prev.count:(prev.count??0)+1;
    const retryMs=Number.isInteger(p?.retryAfterSec)?p.retryAfterSec*1000*(1+0.2*(this.random??Math.random)()):0;
    const wait=kind==='quota'?60*60000:Math.max(retryMs,Math.min(30*60000,2*60000*2**(count-1)));
    this.setProviderBackoff(vendor,{...prev,count,kind,firstAt:prev.count?prev.firstAt:now,lastAt:now,until:now+wait,failures:(prev.count?prev.failures??0:0)+1,lastCode:/^[A-Z_]{3,40}$/.test(error.message)?error.message:'AI_REQUEST_FAILED',
      ...(p?{lastRefusal:{status:p.status,...(p.errorCode?{errorCode:p.errorCode}:{}),...(p.errorType?{errorType:p.errorType}:{}),...(p.requestId?{requestId:p.requestId}:{}),...(p.message?{message:p.message}:{}),...(Number.isInteger(p.retryAfterSec)?{retryAfterSec:p.retryAfterSec}:{})}}:{lastRefusal:null}),retryAfterSec:Number.isInteger(p?.retryAfterSec)?p.retryAfterSec:null});
    // R3: one console line when a wait starts or grows (a retry inside one call does not add one), with its reason and next try.
    if(!same){const b=this.providerBackoff(vendor),why=this.providerReason(vendor,b);this.log(randomUUID(),'System',count===1?'AI provider wait':'AI provider wait longer',`${why.text} (${why.code}). Automatic AI calls to ${VENDOR_NAMES[vendor]??vendor} wait until ${new Date(b.until).toLocaleTimeString('en-GB',{hour:'2-digit',minute:'2-digit',timeZone:'Asia/Seoul'})} KST (failure ${count} in a row). Your own requests still run. ${this.lossWords(kind,vendor)}`);}
  }catch{}}
  // When automatic calls to this provider may run again (0: now). An emergency review waits at most max(Retry-After,
  // 2 min) after the last failure of a rate wait, without growth; for used-up credit it waits like the rest.
  providerWaitUntil(vendor,{emergency=false}={},now=Date.now()){let b;try{b=this.providerBackoff(vendor);}catch{return 0;}if(!b.count||!(b.until>now))return 0;
    const until=emergency&&b.kind==='rate'?Math.min(b.until,b.lastAt+Math.max(120000,(b.retryAfterSec??0)*1000)):b.until;return until>now?until:0;}
  // One line for a skipped run: which provider, why it waits, and when it tries again (KST).
  providerWaitText(model,until){{const h=this.modelHoldState().find(x=>x.model===model);if(h)return h.summary;}let v=null;try{v=this.vendorOf(model);}catch{}const b=v?this.providerBackoff(v):{};const name=VENDOR_NAMES[v]??'The AI provider';
    return `${name} is ${b.kind==='quota'?'refusing requests: the account credit or spend limit is used up':'limiting requests or unavailable'}; automatic runs wait until ${new Date(until).toLocaleTimeString('en-GB',{hour:'2-digit',minute:'2-digit',timeZone:'Asia/Seoul'})} KST.`;}
  // R3 (fix design 6, review Q1, Q3, Q5, Q6 and the R2/R3 notes): what a wait means, in a few words and with its code.
  // A connection failure without a provider record (AI_REQUEST_FAILED) is also the fallback for an unknown local failure,
  // so it names the code and does not say the provider is down. A 429 with an unknown code may be a new billing code.
  providerReason(vendor,b=this.providerBackoff(vendor)){const name=VENDOR_NAMES[vendor]??'The AI provider',r=b.lastRefusal??{},code=r.errorCode??r.errorType??b.lastCode??'unknown';
    // Claude trading D-1: an Anthropic 429 has no errorCode, only its error type; one other than rate_limit_error is unfamiliar too.
    const unknown=r.status===429&&b.kind!=='quota'&&(r.errorCode?!['rate_limit_exceeded','slow_down'].includes(r.errorCode):vendor==='anthropic'&&Boolean(r.errorType)&&r.errorType!=='rate_limit_error');
    const text=b.kind==='quota'?`${name} refuses requests: the account credit or spend limit is used up`:unknown?`${name} refused requests with an unfamiliar code`:r.status===429||b.lastCode==='AI_RATE_LIMITED'?`${name} is limiting requests`
      :b.lastCode==='AI_SERVER_ERROR'||r.status>=500?`${name} is unavailable`:b.lastCode==='AI_TIMEOUT'?`${name} did not answer in time`:`AI requests are failing`;
    return {text,code,unknown:Boolean(unknown)};}
  providerWaitState(){const hm=t=>new Date(t).toLocaleTimeString('en-GB',{hour:'2-digit',minute:'2-digit',timeZone:'Asia/Seoul'});const out=[];
    for(const vendor of Object.keys(VENDOR_NAMES)){let b;try{b=this.providerBackoff(vendor);}catch{continue;}if(!b.count||!(b.until>Date.now()))continue;const why=this.providerReason(vendor,b);
      out.push({vendor,name:VENDOR_NAMES[vendor],kind:b.kind,until:b.until,nextTry:hm(b.until),since:b.firstAt,failures:b.failures??b.count,code:why.code,summary:`${why.text}. ${b.kind==='quota'?'Add credit or raise the limit; next check':'Next try'} ${hm(b.until)}.`,
        ...(b.lastRefusal?.requestId?{requestId:b.lastRefusal.requestId}:{}),...(b.lastRefusal?.message?{message:b.lastRefusal.message}:{})});}
    return out;}
  lastCompletedReviewAt(){try{return this.db.prepare("SELECT json_extract(payload,'$.timestamp') AS t FROM reviews ORDER BY rowid DESC LIMIT 1").get()?.t??null;}catch{return null;}}
  // One alert per outage, while a market of this scope is in session (or at the next open): at the first failure for used-up
  // credit (Q1) or an unfamiliar 429 code (Q6), at the third in a row otherwise; and one alert when no review has completed
  // for 30 minutes of an open session after a failed attempt, whatever the cause (Q3), unless an outage alert covers it.
  checkAiAlerts(now=Date.now()){try{
    const markets=require('./market-hours.cjs').marketsFor(this.config.scope);const open=markets.filter(m=>{try{return this.sessionOpen(m,now);}catch{return false;}});if(!open.length)return;
    const hm=t=>new Date(t).toLocaleTimeString('en-GB',{hour:'2-digit',minute:'2-digit',timeZone:'Asia/Seoul'}),at=t=>t?hm(t)+' KST':'none today';const last=this.lastCompletedReviewAt();let alerted=false; // the reviews' own company was alerted: no stall alert on top
    for(const vendor of Object.keys(VENDOR_NAMES)){const b=this.providerBackoff(vendor);if(!b.count)continue;if(b.alertedAt&&b.alertedAt>=b.firstAt){alerted||=this.tradingUses(vendor);continue;}const why=this.providerReason(vendor,b);
      if(!(b.kind==='quota'||why.unknown||b.count>=3))continue;
      const message=`${this.failingCalls(vendor)} failing: ${why.text} (${why.code}) since ${hm(b.firstAt)} KST${this.tradingUses(vendor)?`; last completed review ${at(last)}`:''}. ${b.kind==='quota'?'Add credit or raise the limit on the provider account.':`Next try ${hm(b.until)} KST.`} ${this.lossWords(b.kind,vendor)}`;
      this.setProviderBackoff(vendor,{...b,alertedAt:now});alerted||=this.tradingUses(vendor);this.log(randomUUID(),'System','AI provider alert',message+(b.lastRefusal?.message?` Message: ${b.lastRefusal.message}`:''));try{this.notify?.(`ai-outage:${vendor}:${b.firstAt}`,message);}catch{}}
    // A held trading model was alerted when it was held: no second alert for the reviews it stops.
    if(require('./ai-models.cjs').decisionMaker(this.config)==='ai'&&this.modelHold(this.agentModel('trading').openaiModel)?.alertedAt)alerted=true;
    if(!(this.lastErrorAt>(this.lastSuccess||0)))this.stallFrom=null;else this.stallFrom??=this.lastErrorAt;
    if(!alerted&&this.stallFrom&&now-this.stallFrom>=30*60000&&now-(last??0)>=30*60000&&this.stallAlertedFor!==this.stallFrom){this.stallAlertedFor=this.stallFrom;
      const message=`No AI review has completed for 30 minutes while ${open.map(m=>m==='US'?'the U.S. market':'the Korean market').join(' and ')} is open (last completed review ${at(last)}; last error ${this.lastError??'unknown'}). ${this.lossWords('stall')}`;
      this.log(randomUUID(),'System','AI review alert',message);try{this.notify?.(`ai-stalled:${this.stallFrom}`,message);}catch{}}
  }catch{}}
  providerWaitFor(model,opts={}){let vendor;try{vendor=this.vendorOf(model);}catch{return 0;}if(!vendor)return 0;
    // A held model (below) waits with no end of its own: the time is only when a caller asks again.
    const until=this.providerWaitUntil(vendor,opts);return this.modelHold(model)?Math.max(until,Date.now()+EVENT_RETRY_MS):until;}
  // New Claude models M3 (M1/M2 review, point 2): a refusal that stands until the account or the choice of model changes
  // (AI_DATA_RETENTION) holds the automatic requests to that model alone, from its first refusal; no other model is held.
  // Your own requests still go out, and one that is answered ends the hold; so do a change of an agent's model, Start and a
  // key you import. One alert per hold, and only when an agent uses the model (a dry run says its own failure). Kept in
  // the provider_backoff table under 'hold:<model>', so a restart does not send the refused request again.
  modelHold(model){try{const h=this.providerBackoff('hold:'+model);return h.heldAt?h:null;}catch{return null;}}
  noteModelOutcome(model,error,now=Date.now()){try{const held=this.modelHold(model),name=require('./ai-models.cjs').displayName(model);
    if(!error){if(held){this.setProviderBackoff('hold:'+model,{count:0,until:0});this.log(randomUUID(),'System','AI model answers again',`${name} answered a request; automatic requests to it continue.`);}return;}
    if(error.message!=='AI_DATA_RETENTION')return;const h=held??{count:0,until:0,model,code:error.message,heldAt:now,...(error.providerError?.requestId?{requestId:error.providerError.requestId}:{})};
    const alert=!h.alertedAt&&this.agentsOn(model).length>0;if(held&&!alert)return;this.setProviderBackoff('hold:'+model,alert?{...h,alertedAt:now}:h);
    const text=this.modelHoldWords(model);
    this.log(randomUUID(),'System','AI model held',text);if(alert)try{this.notify?.(`ai-model-held:${model}:${h.heldAt}`,text);}catch{}}catch{}}
  // What still protects the account while automatic reviews fail or wait, in the user's own settings: the one sentence of every
  // such alert. The loss limit then does only what lossAction does without a review: with "Review more often" (the default)
  // that is nothing. Emergency reviews wait for used-up credit ('quota') and a held model ('held'); on a rate wait ('rate') they
  // are still tried at most max(Retry-After, 2 min) apart (providerWaitUntil), and in a stall ('stall') as usual.
  // vendor: whose failure it is; one the trading reviews do not use takes nothing from the loss limit.
  // 'format': automatic reviews paused after answers that did not fit. Whatever the failure told about, a state that stops
  // emergency reviews now (emergencyBlock) is said.
  lossWords(kind,vendor=null){const stops='Armed stops still work while auto trading runs.',block=this.emergencyBlock();if(vendor&&!this.tradingUses(vendor)&&!block)return stops+' The daily loss limit works as usual.';
    const wait=Boolean(block)||['quota','held','format'].includes(kind);
    const waits=kind==='held'?'':wait?' Emergency loss reviews wait too.':kind==='rate'?' Emergency loss reviews are still tried, less often.':'';
    const loss={'block-buys':'The daily loss limit still blocks new AI buys.',stop:'The daily loss limit still stops auto trading.'}[this.config.lossAction]
      ??`Your loss-limit response is "Review more often", so reaching the daily loss limit does nothing ${wait?'meanwhile':'until a review completes'}.`;
    return stops+waits+' '+loss;}
  // What stops an emergency review right now, or null: {why, text (Home's line)}. The lasting causes first. Never throws.
  emergencyBlock(){try{const ai=require('./ai-models.cjs').decisionMaker(this.config)==='ai';
      if(ai){if(this.modelHoldState().some(h=>h.agents.includes('trading')))return {why:'held',text:'No emergency review can run: the trading model is held (see its line here).'};
        const refusal=this.vendorOf(this.agentModel('trading').openaiModel)==='anthropic'?this.claudeTradingRefusal(this.config):null;
        if(refusal)return {why:'refused',text:refusal.code==='CLAUDE_TRADING_DRY_RUN'?'No emergency review can run: the trading model needs a dry run (see its line here).':`No emergency review can run. ${refusal.text}`};
        const model=this.agentModel('trading').openaiModel,missing=this.missingKey(model);
        if(missing)return {why:'key',text:`No emergency review can run. Load your ${missing} key in Connections first.`};
        if(this.config.scope!=='paper'&&!this.consentFor(model))return {why:'consent',text:`No emergency review can run. ${this.consentMessage(model)}`};
        if(this.providerWaitState().some(w=>w.kind==='quota'&&this.tradingUses(w.vendor)))return {why:'quota',text:'Emergency reviews wait: the AI credit or spend limit is used up (see its line here).'};
        // The least a review reserves, or what the last one asked for when the limit refused it.
        const asked=this.refusedReserve?.model===model?this.refusedReserve.reserve:0;
        if(this.budgetBlocked(model,Math.max(asked,require('./ai-models.cjs').reservation(this.config))))return {why:'limit',text:'No emergency review can run: the daily AI call or budget limit is reached. Raise it in Engine settings, or wait for the next day (Korea time).'};}
      if(this.reviewBackoffState())return {why:'format',text:'Emergency reviews wait: automatic reviews are paused after repeated failures (see its line here).'};
    }catch{}return null;}
  // Whose calls a failure of this company stops, for the start of a sentence: the reviews, or the agents that use it.
  failingCalls(vendor){if(this.tradingUses(vendor))return 'AI reviews are';const names={scout:'scout',narrative:'market narrative',compacting:'context compacting',reflection:'reflection'};
    const all=Object.entries(require('./agent-models.cjs').agentModels(this.config)).filter(([a,m])=>names[a]&&this.vendorOf(m.openaiModel)===vendor).map(([a])=>a);
    const on=all.filter(a=>!(a==='reflection'&&this.config.reflectionEnabled!==true||a==='narrative'&&this.config.narrativeEnabled===false)),list=(on.length?on:all).map(a=>names[a]);
    if(!list.length)return 'AI calls are';const text=list.length>1?list.slice(0,-1).join(', ')+' and '+list.at(-1):list[0];return text[0].toUpperCase()+text.slice(1)+' calls are';}
  // The text of a queued alert as of its sending: a held model's follows the settings meanwhile; null keeps the stored one.
  alertText(id){try{const m=/^ai-model-held:([a-z0-9-]+):(\d+)$/.exec(id);const h=m&&this.modelHold(m[1]);return h&&h.heldAt===Number(m[2])?this.modelHoldWords(m[1]):null;}catch{return null;}}
  tradingUses(vendor){return require('./ai-models.cjs').decisionMaker(this.config)==='ai'&&this.vendorOf(this.agentModel('trading').openaiModel)===vendor;}
  // Home's "Daily loss limit reached" line: whether an emergency review can run now.
  emergencyDetail(){return this.emergencyBlock()?.text??'Emergency loss-reduction reviews are active.';}
  // What a hold stops, in the user's own settings, and how it ends.
  modelHoldWords(model){const agents=this.agentsOn(model),trading=agents.includes('trading')&&require('./ai-models.cjs').decisionMaker(this.config)==='ai';
    const names={scout:'the scout',narrative:'the market narrative',compacting:'context compacting',reflection:'reflection'};
    const stops=trading?`No automatic review runs until this is cleared, emergency loss reviews included. ${this.lossWords('held')}`
      :agents.length?`Held: ${agents.map(a=>names[a]??a).join(', ')}. Reviews still run.`:'No agent uses it.';
    return `${require('./ai-models.cjs').displayName(model)} is held: your Anthropic account is set to keep no data. ${stops} To clear it, choose another model; or allow 30-day data retention for the workspace in the Claude Console, then stop and start auto trading or import your Anthropic key again${trading?' (or run a review yourself)':''}.`;}
  clearModelHolds(){try{for(const id of Object.keys(require('./ai-models.cjs').MODELS))if(this.modelHold(id))this.setProviderBackoff('hold:'+id,{count:0,until:0});}catch{}}
  agentsOn(model){return Object.entries(require('./agent-models.cjs').agentModels(this.config)).filter(([,m])=>m.openaiModel===model).map(([a])=>a);}
  // The holds that matter now: the held models an agent uses.
  modelHoldState(){const out=[];try{const {MODELS,displayName}=require('./ai-models.cjs');for(const id of Object.keys(MODELS)){const h=this.modelHold(id);if(!h)continue;const agents=this.agentsOn(id);if(!agents.length)continue;
    out.push({model:id,name:displayName(id),code:h.code,since:h.heldAt,agents,summary:this.modelHoldWords(id),...(h.requestId?{requestId:h.requestId}:{})});}}catch{}return out;}
  // Every AI call goes through this wrapper, which records its outcome for the provider wait; nothing else changes.
  get provider(){return this.guardedProvider;}
  set provider(p){this.rawProvider=p;if(!p||typeof p.request!=='function'){this.guardedProvider=p;return;}const self=this,AI=new Set(['decision','scout','narrative','compact','reflection']);
    const g=Object.create(p);g.request=async(op,payload)=>{let vendor=null;if(AI.has(op))try{vendor=require('./ai-models.cjs').vendorOf(payload?.options?.openaiModel);}catch{}const model=AI.has(op)||op==='classify'?payload?.options?.openaiModel:null;
      let result;try{result=await p.request(op,payload);}catch(error){if(vendor)self.noteProviderOutcome(vendor,error);if(model)self.noteModelOutcome(model,error);throw error;}if(vendor)self.noteProviderOutcome(vendor,null);if(model)self.noteModelOutcome(model,null);return result;};this.guardedProvider=g;}
  noteReviewOutcome(code,error=null,now=Date.now()){const E=require('./ai-errors.cjs');
    if(code==null){if(this.reviewBackoff().count)this.setReviewBackoff({count:0,until:0,clearedAt:now});return;}
    if(!E.FORMAT_CODES.includes(code))return;const prev=this.reviewBackoff(),count=(prev.count??0)+1,until=count>=2?now+Math.min(6*3600000,15*60000*2**(count-2)):0;
    this.setReviewBackoff({count,until,lastAt:now,lastCode:code,lastRule:E.ruleDetail(error).trim().slice(0,220)||null});
    if(until)this.log(randomUUID(),'System','Automatic reviews paused',`${count} reviews in a row failed on the response's format (${code}). Automatic reviews wait until ${new Date(until).toLocaleTimeString('en-GB',{hour:'2-digit',minute:'2-digit',timeZone:'Asia/Seoul'})} KST. Your own review requests still run; order tracking continues. ${this.lossWords('format')}`);}
  // earlyRetry: the one early retry after a size failure (size-retry.cjs); only the tick asks for it.
  async review(trigger='User request',externalDecision,{earlyRetry=false}={}) {
    if(!['User request','External agent'].includes(trigger)){const b=this.reviewBackoff();if(b.until>Date.now()){if(EVIDENCE_TRIGGERS.includes(trigger)&&this.triggerEvidence)this.restoreEvents(this.watchScope(),this.triggerEvidence);throw new Error('REVIEW_BACKOFF');}
      // The provider wait (fix R2): an automatic review does not call a provider that is waiting; its one-off events are
      // kept and held until the wait ends. Your own review requests still run.
      const until=require('./ai-models.cjs').decisionMaker(this.config)==='ai'?this.providerWaitFor(this.agentModel('trading').openaiModel,{emergency:trigger==='Emergency loss response'}):0;
      if(until){if(EVIDENCE_TRIGGERS.includes(trigger)&&this.triggerEvidence){const scope=this.watchScope(),evidence=this.triggerEvidence;this.restoreEvents(scope,evidence);this.holdEvents(scope,require('./size-retry.cjs').eventKeys(evidence),until);}throw new Error('REVIEW_PROVIDER_WAIT');}}
    // Claude trading D-1, the check at review time (D-0 note section 3): a Claude trading model whose dry run, key or
    // consent no longer holds does not review. Nothing is sent to any provider (no fallback); the Journal and an alert
    // say why once per cause; the trigger's events are kept and held as for a failed review. Every trigger, yours too.
    if(require('./ai-models.cjs').decisionMaker(this.config)==='ai'&&this.vendorOf(this.agentModel('trading').openaiModel)==='anthropic'){const why=this.claudeTradingRefusal(this.config);
      if(why){this.noteClaudeRefusal(why);
        if(EVIDENCE_TRIGGERS.includes(trigger)&&this.triggerEvidence){const scope=this.watchScope(),evidence=this.triggerEvidence;this.restoreEvents(scope,evidence);this.holdEvents(scope,require('./size-retry.cjs').eventKeys(evidence),Date.now()+EVENT_RETRY_MS);}
        throw new Error('CLAUDE_TRADING_BLOCKED');}
      // D-3: until the first review on Claude has completed, only your own request, an external agent's and an emergency
      // review run; the others are held, their events kept, and said once.
      if(this.claudeFirstReview()?.state==='pending'&&!['User request','External agent','Emergency loss response'].includes(trigger)){
        if(!this.claudeFirstShown){this.claudeFirstShown=true;this.log(randomUUID(),'System','First Claude review waits for you',`Automatic reviews wait until you run the first review on ${require('./ai-models.cjs').displayName(this.agentModel('trading').openaiModel)} (Home → Run first review) and it completes. Armed stops keep running.`);}
        if(EVIDENCE_TRIGGERS.includes(trigger)&&this.triggerEvidence)this.restoreEvents(this.watchScope(),this.triggerEvidence);throw new Error('CLAUDE_FIRST_REVIEW_PENDING');}
      // Review F1: after an update whose instructions differ from those of the last Claude dry run, reviewing goes on; one
      // Journal line and one alert (once per instruction fingerprint in a run) advise a new dry run.
      try{const fp=require('./review-instructions.cjs').fingerprint(undefined,{short:this.instructionsShort(),tables:true});if(this.claudeAdviceShown!==fp&&!this.claudeTradingDryRun(this.agentModel('trading').openaiModel)){this.claudeAdviceShown=fp;const text='The review instructions changed in this version; a Claude dry run on it is advised (Dashboard → Dry run).';
        this.log(randomUUID(),'System','Claude dry run advised',text);try{this.notify?.('claude-dry-run-advised',text);}catch{}}}catch{}}
    // The evidence that started this review, captured before anything is awaited: a later trigger replaces
    // this.triggerEvidence, and a review that fails before its context is built (account data) still puts it back.
    // Review of 8ef1be1, P1: an agent trigger followed by INCOMPLETE_BALANCE was used up with no decision.
    const entryEvidence=EVIDENCE_TRIGGERS.includes(trigger)?this.triggerEvidence??null:null;
    if(this.busy){if(entryEvidence)this.restoreEvents(this.watchScope(),entryEvidence);throw new Error('REVIEW_BUSY');}const startedAt=Date.now();this.restoreClock();
    // An early retry that decides nothing and sent nothing leaves the review clock as if it had not run.
    const early=earlyRetry?{lastRun:this.lastRun,lastStart:this.lastStart,reviewStart:this.reviewStart,reviewSessionKey:this.reviewSessionKey}:null;let sent=false;
    this.busy=true;this.reviewSessionKey=this.sessionKey();const id=randomUUID();this.reviewTraded=new Map();if(this.trialRunning())try{this.alertTrial.attempt({now:startedAt,trigger,reviewId:id,shadowFired:trigger==='Price movement trigger'&&this.lastShadow&&startedAt-this.lastShadow.at<15000?this.lastShadow.fired:null});}catch{}let context,decided=false,firstRequest=null;let stage='Account data';if(this.config.scope!=='paper'&&!externalDecision)try{this.scheduleObserver.noteEventReview(trigger,this.scheduleState());}catch{}const revision=this.revision;const watchScope=this.watchScope();let costRevision=null;
    const skippedAt=()=>{this.lastRun=Date.now();this.lastStart=startedAt;this.reviewStart=startedAt;};
    const earlySkip=why=>{Object.assign(this,early);this.log(id,'System','Early retry · nothing to do',`${why} No AI call was made; the next review comes as scheduled.`);return {skipped:true,id};};
    try {
      costRevision=this.costSnapshot();
      let emergency,usValue,execution,lessonIds;({context,emergency,usValue,execution,lessonIds}=await this.assembleReviewContext({watchScope,trigger,externalDecision,setStage:value=>{stage=value;},evidence:entryEvidence}));
      this.observeEmergency(emergency);if(emergency.active)this.lastEmergencyAttempt=Date.now();
      // The account may have connected or changed since the check above: once more, before anything is sent. No account: refused.
      if(require('./ai-models.cjs').decisionMaker(this.config)==='ai'){const m=this.agentModel('trading').openaiModel;if(this.reviewDryRunMissing(m,{unknown:true})){this.noteClaudeRefusal({code:'CLAUDE_TRADING_DRY_RUN',text:this.reviewDryRunText(m)});throw Object.assign(new Error('CLAUDE_TRADING_BLOCKED'),{reviewGate:true});}}
      // Not refused by either check, or not a Claude review: a refusal from now on is a new one, and is said again.
      this.claudeRefusalShown=null;
      // Token saving: an unchanged scheduled review is skipped before any provider call.
      const saver=require('./token-saver.cjs');const hash=saver.fingerprint(context);
      this.noteSessions(context);
      // Review gate (electron/review-gate.cjs): what changed since the last successful decision. 'observe' logs it beside
      // the skip above; 'on' lets it decide. Either way its reasons are logged for every scheduled review.
      // News is read once, with the context: the baseline marks seen only what this review could have seen.
      const gateMode=this.config.reviewGate??'off';let gate=null;const gateEvents=gateMode!=='off'?this.newsEvents.list(300):[];
      if(gateMode!=='off'&&!externalDecision)try{const RG=require('./review-gate.cjs');gate=RG.compare(this.reviewGate.baseline(watchScope),RG.decisionState(context),{trigger,config:this.config,events:gateEvents,waits:this.waits.all(watchScope),pending:this.pending.active(watchScope)});}catch{gate=null;}
      const skippable=require('./ai-models.cjs').decisionMaker(this.config)==='ai'&&!externalDecision&&!emergency.active;
      const oldSkip=skippable&&saver.shouldSkip({trigger,config:this.config,fingerprint:hash,last:this.lastFingerprint?.scope===watchScope?this.lastFingerprint:null});
      const gateLog=(ran,extra={})=>{if(gate)try{this.reviewGate.log(Date.now(),{scope:watchScope,trigger,mode:gateMode,alerts:this.alertTag(),oldSkip,ran,reviewId:ran?id:null,...extra,gate});}catch{}};
      if(gateMode==='on'&&gate&&skippable&&trigger==='Scheduled review'&&!gate.needsReview){
        if(early)return earlySkip('Nothing decision-relevant changed since the last decision.');
        gateLog(false);skippedAt();this.recordSaving('skipped');const stamp=t=>new Date(t).toLocaleTimeString('en-GB',{hour:'2-digit',minute:'2-digit',timeZone:'Asia/Seoul'});
        this.log(id,'System','Review skipped · nothing decision-relevant changed',`Holdings, orders, cash, execution, risk, protection, exposure, prices (cumulative since the decision), entry levels and filings are unchanged since the last decision. No AI call was made. A full review runs by ${stamp(gate.nextBackstopAt)} KST at the latest.${gate.degraded.length?` Data missing or stale: ${gate.degraded.join(', ')}.`:''}`);return {skipped:true,id};}
      if(gateMode!=='on'&&oldSkip){
        if(early)return earlySkip('Nothing changed since the last completed review.');
        gateLog(false);skippedAt();this.recordSaving('skipped');this.log(id,'System','Review skipped · no change',`Holdings, cash, prices (within ${this.config.eventTolerancePct/2}%), news, lessons and market sessions are unchanged since the review at ${new Date(this.lastFingerprint.completedAt).toLocaleTimeString()}. No AI call was made. A full review runs at least every ${this.config.maxSkipMinutes} minutes.`);return {skipped:true,id};
      }
      // A review that failed for its size is not retried on materially the same inputs; a material change (prices beyond
      // the tolerance, holdings, cash, sessions, important news), an emergency or the user's own request runs again.
      // After a failure on the app's own size limit, a review tries again only when something that can change a decision
      // changed (electron/size-retry.cjs); the skip is logged once per failure and every retry says what allowed it.
      const failed=this.failedInput?.scope===watchScope?this.failedInput:null;const inputState=require('./review-gate.cjs').decisionState(context);
      const eventKeys=require('./size-retry.cjs').eventKeys(entryEvidence);
      if(failed){let verdict=require('./size-retry.cjs').retryAfterSizeFailure(failed,{trigger,evidence:entryEvidence,emergency:emergency.active,version:this.appVersion(),state:inputState,events:this.newsEvents.list(300),config:this.config,backstop:!early});if(early)verdict=require('./size-retry.cjs').earlyVerdict(failed,hash,verdict);
        if(!verdict.retry&&early)return earlySkip(verdict.why+'.');
        if(!verdict.retry){gateLog(false,{failedInputs:true});skippedAt();failed.skipped=(failed.skipped??0)+1;failed.eventKeys=[...new Set([...(failed.eventKeys??[]),...eventKeys])];this.restoreEvents(watchScope,entryEvidence);
          if(failed.skipped===1)this.log(id,'System','Review skipped · same inputs as a failed review',`The review at ${new Date(failed.at).toLocaleTimeString('en-GB',{timeZone:'Asia/Seoul'})} KST failed (${failed.code}) and ${verdict.why.replace(/^nothing/,'nothing')}. No AI call was made. A fill, an order change, a lost stop loss, a risk limit, a filing, a price move past the review gate's limits, a newly reached price level or met agent trigger, an app update, your own request or an emergency tries again; so does a 30-minute backstop. Later skips for this failure are not logged.`);
          return {skipped:true,id};}
        this.log(id,'System','Retrying after a size failure',`${failed.code} at ${new Date(failed.at).toLocaleTimeString('en-GB',{timeZone:'Asia/Seoul'})} KST${failed.skipped?` (${failed.skipped} checks skipped since)`:''}; retried because: ${verdict.why}.`);}
      this.pendingInput={...hash,maker:this.tradingMaker(),cash:require('./review-context.cjs').cashOf(context),scope:watchScope,state:inputState,version:this.appVersion(),seen:this.newsEvents.list(300).map(require('./review-gate.cjs').newsKey),eventKeys:[...new Set([...(failed?.eventKeys??[]),...eventKeys])]};
      // Routine reviews focus on what changed (setting routineReviews 'focused'); broad ones compare every strategy. The
      // comparison with the last decision is made here whatever the review gate's mode (audit 2026-11-04, Stage 4).
      if(this.config.routineReviews==='focused'&&!externalDecision)try{const RG=require('./review-gate.cjs');const base=this.reviewGate.baseline(watchScope);
        const scopeGate=gate??RG.compare(base,RG.decisionState(context),{trigger,config:this.config,events:this.newsEvents.list(300),waits:this.waits.all(watchScope),pending:this.pending.active(watchScope)});
        const key=this.accountTag()?.key;const last=key?this.db.prepare("SELECT json_extract(payload,'$.timestamp') AS t FROM reviews WHERE json_extract(payload,'$.account.key')=? AND coalesce(json_extract(payload,'$.reviewScope'),'broad')!='routine' ORDER BY rowid DESC LIMIT 1").get(key):null;
        context.reviewScope=RG.reviewScope(scopeGate,trigger,base,{lastBroadAt:last?.t??null,marketOpen:this.marketHours().open});}catch{}
      gateLog(true);if(gate&&trigger==='Scheduled review')this.log(id,'System',gate.needsReview?'Why this review runs':'Review gate · would skip',gate.needsReview?gate.reasons.map(r=>r.detail).join('; '):`Nothing decision-relevant changed since the last decision; ${gateMode==='on'?'':'the review gate is observing, so '}the review runs.`);
      this.log(id,'Program',trigger,context.environment!=='local-paper'?'Reviewing permitted KIS portfolio data. Credentials are excluded.':'Reviewing the local paper portfolio. KIS account data and credentials are excluded.');
      this.log(id,'Context','Supplied context',loggableContext(context));
      let result;
      // Formula use in this review (agent tools T0): counting only, never fails the review.
      const formulaUse=(()=>{try{return new (require('./formula-use.cjs').FormulaUse)();}catch{return null;}})();
      if(externalDecision){const {validateDecision}=require('./ai-client.cjs');result={decision:validateDecision(externalDecision,context.universe.map(row=>row.symbol)),provider:'external'};}
      else if(require('./ai-models.cjs').decisionMaker(this.config)==='ai') {
        if(this.missingKey(this.config.openaiModel))throw new Error('AI_NOT_CONNECTED');
        stage='AI research and decision';
        // The configured model decides every review (model routing and shadow evaluation were removed in step A1).
        const selected=this.agentModel('trading');
        // The validation snapshot: position memory and quotes before compression, for every request of this review.
        const validation=validationOf(context);
        // M-6: n for this review, once; the context says it only when it is above 1 (the more-orders instruction part).
        const reviewOrders=this.ordersFor({openaiModel:selected.openaiModel,reasoningEffort:selected.reasoningEffort});if(reviewOrders>1)context.ordersPerReview=reviewOrders;
        let providerContext=saver.compact(context);
        // Item 12 step 1: the trading model's first-request limit and the sections it keeps whole (on Claude, 80,000 and
        // performance; on OpenAI, 70,000 and none, as before). A1 (2026-12-09): shortened toward that limit, refused only
        // over the refusal limit (on Claude 120,000; on OpenAI the same 70,000).
        const shaped=require('./review-context.cjs').shape(providerContext,{limit:require('./ai-models.cjs').reviewByteLimit({},selected),refuse:require('./ai-models.cjs').reviewRefusalLimit({},selected),keep:require('./ai-models.cjs').contextKeep(selected),tables:require('./ai-models.cjs').contextTables(selected)});providerContext=shaped.context;const detail=shaped.detail;
        this.log(id,'System','Review size',JSON.stringify({...shaped.report,mandatoryBytes:shaped.mandatoryBytes,steps:shaped.steps}));
        if(!shaped.fits){const failure=require('./review-context.cjs').sizeFailure(shaped,{stage:'first request'});failure.unsent=true;this.saveSizeFailure(id,failure,{report:{...shaped.report,mandatoryBytes:shaped.mandatoryBytes},steps:shaped.steps,input:providerContext});throw failure;}
        this.replays.saveContext(id,providerContext);firstRequest=providerContext;
        const research=()=>require('./research-review.cjs').researchReview({context,model:selected,detail,watched:watchedIn(this.discovery,context),evidence:this.evidence,discovery:context.discovery?.enabled?{...(this.discovery.research?{get_company_research:this.researchFor({watchScope,trigger,emergency:emergency.active,gate,gateMode,id})}:{}),...(this.discovery.marketOverview?{get_market_overview:()=>this.discovery.marketOverview()}:{}),screen_market:args=>this.discovery.screen_market(args),search_securities:args=>this.discovery.search_securities(args),update_watchlist:args=>{if(this.disposed||revision!==this.revision||watchScope!==this.watchScope())throw new Error('STALE_DECISION');return this.discovery.update_watchlist(args);}}:null,setInterval:args=>{if(this.disposed||revision!==this.revision||watchScope!==this.watchScope())throw new Error('STALE_DECISION');return this.reviewInterval.set(watchScope,args,this.config,{heldMoves:this.heldMoves(context),nextOpenAt:this.nextRegularOpen(),lastStart:this.reviewStart});},setWatch:args=>{if(this.disposed||revision!==this.revision||watchScope!==this.watchScope())throw new Error('STALE_DECISION');return require('./not-held.cjs').withWatchNote(this.watches.set(watchScope,args,context),this.config.notHeldPriceReviews,args,this.heldNow());},actions:context.agentDesk?this.deskActions(watchScope,context,id,()=>{if(this.disposed||revision!==this.revision||watchScope!==this.watchScope())throw new Error('STALE_DECISION');},formulaUse):null,log:(kind,title,body)=>this.log(id,kind,title,body),compact:context.environment==='local-paper'||require('./ai-models.cjs').decisionMaker(this.config)!=='ai'?null:payload=>this.compactResearch(id,payload),request:async options=>{
          {const changed=this.staleReason(watchScope,revision,costRevision);if(changed)throw Object.assign(new Error('STALE_DECISION'),{detail:{changed}});}
          const modelConfig={openaiModel:selected.openaiModel,reasoningEffort:selected.reasoningEffort};const n=reviewOrders;if(this.cacheHourReview?.id!==id){this.noteKeepAlives(id,this.keepAliveEntry);const most=this.keepAliveBound(startedAt,modelConfig.openaiModel);this.cacheHourReview={id,value:this.cacheHourFor(startedAt,modelConfig.openaiModel,most)};this.keepAliveEntry=this.cacheHourReview.value?{at:startedAt,pings:0,lastPingAt:null,model:modelConfig.openaiModel,stamp:this.prefixStamp()}:null;if(this.keepAliveEntry&&most>0)this.keepAliveEntry.most=most;}options={...options,...modelConfig,validation,...(n>1?{moreOrders:n-1}:{})};options={...options,keepPrefix:true,...(this.cacheHourReview.value?{cacheHour:true}:{})};
          const reserve=require('./ai-models.cjs').reservation(modelConfig,providerContext,{...options,maxBytes:require('./ai-models.cjs').reviewRefusalLimit(options,modelConfig)});
          const day=seoulDate();
          const callId=randomUUID(),record={reviewId:id,model:modelConfig.openaiModel,reasoningEffort:modelConfig.reasoningEffort,reservedMicro:reserve,status:'pending',timestamp:Date.now()};
          this.refusedReserve=this.budgetBlocked(modelConfig.openaiModel,reserve)?{model:modelConfig.openaiModel,reserve}:null;
          this.reserveCall(modelConfig,reserve,callId,day,JSON.stringify(record));
          // From here a request may have been sent and paid for, whatever comes back.
          sent=true;
          try{const response=await this.decisionWithRetry(providerContext,options);if(this.cacheHourReview?.id===id)this.cacheHourReview.ok=true;require('./ai-accounting.cjs').settle(this.db,'ai_usage',day,callId,response,'completed');return {...response,model:response.model??modelConfig.openaiModel};}
          catch(error){require('./ai-accounting.cjs').settle(this.db,'ai_usage',day,callId,error,'failed-or-uncertain');throw error;}

        }});
        result=await research();this.recordSaving('fixed');
      } else if(this.config.provider==='external')throw new Error('EXTERNAL_DECISION_REQUIRED');
      else result={decision:this.localDecision(context),provider:'local'};
      if(this.disposed)return;{const changed=this.staleReason(watchScope,revision,costRevision);if(changed)throw Object.assign(new Error('STALE_DECISION'),{detail:{changed}});}
      decided=true;stage='Decision recording and execution';if(result.model)this.log(id,'System','Model used',result.model+' · '+this.agentModel('trading').reasoningEffort);
      this.log(id,'Agent','Decision',JSON.stringify(result.decision,null,2));
      const furtherPart=Array.isArray(result.decision.moreOrders)?{moreOrders:result.decision.moreOrders,moreWithheld:result.decision.moreWithheld??[]}:null;
      // The execution boundary (release review 2026-11-05, P1): a model decision is checked once more against this review's
      // full position memory, whatever the prompt showed, so compression or a repair round can never remove the reversal rule.
      if(require('./decision-names.cjs').isAi(result.provider)&&context.environment!=='local-paper')result={...result,decision:require('./position-memory.cjs').enforce(result.decision,context.positionMemory??[],{price:context.quotes?.find(q=>q.symbol===result.decision.symbol)?.price??null})};
      if(result.decision.withheld)this.log(id,'System',result.decision.withheld.kind==='reversal'?'Opening held back · reversal not explained':'Buy held back · trade plan',`${result.decision.withheld.quantity} ${result.decision.withheld.symbol}: ${result.decision.withheld.reason}.`);
      if(result.decision.reversalFlag)this.log(id,'System','Reversal not explained',`${result.decision.action} ${result.decision.quantity} ${result.decision.symbol}: ${result.decision.reversalFlag.reason}. A reduction is never held back for this.`);
      // A Buy whose stop is not below the current price is held back too.
      // The stated before-and-after weights, checked against the app's own figures and kept with the decision.
      if(result.decision.action==='Buy'&&result.decision.plan?.portfolioImpact)try{const check=require('./plan-gap.cjs').impactCheck(context,result.decision);if(check){result={...result,decision:{...result.decision,portfolioImpactCheck:check}};if(check.differencePts>3)this.log(id,'System','Portfolio impact differs',JSON.stringify(check));}}catch{}
      // An opening's stop is on the losing side: below the price for a long, above it for a short (Stage 3). Covers and
      // repayments reduce exposure and need no stop.
      {const gap=stopSideGap(result.decision,context);
      if(gap){const {side,q,eff}=gap;const d=result.decision;const what=eff.effect==='OPEN_SHORT'?'short sale':'Buy';this.log(id,'System','Buy held back · trade plan',`${d.quantity} ${d.symbol}: stop ${d.plan.stopPrice} is not ${side} the price ${q.price}.`);result={...result,decision:{action:'Hold',symbol:'',quantity:0,credit:'none',loanDate:'',plan:d.plan,explanation:require('./ai-client.cjs').trimExplanation(`${d.explanation} [The app held back a ${what} of ${d.quantity} ${d.symbol}: the stop price is not ${side} the current price.]`),withheld:{symbol:d.symbol,quantity:d.quantity,reason:`stop not ${side} price`},...require('./position-memory.cjs').keptBeside(d)}};}}
      // M-4 part 2: the further orders, carried past the first order's checks above (which rebuild a held-back first order
      // without them), get the same checks after them, one by one, and the open-order rule (D8).
      if(furtherPart)result={...result,decision:this.furtherAtDecision(id,furtherPart,result,context)};
      // The brief rides on the decision; it is saved for the scout and never affects the trade.
      {const PG=require('./plan-gap.cjs');const missing=PG.missingVerdicts(context,result.decision);const issues=PG.verdictIssues(context,result.decision,{earlier:this.verdictsToday()});if(missing.length||issues.length)this.log(id,'System','Plan verdicts incomplete',[missing.length?`No verdict on ${missing.join(', ')}.`:'',...issues].filter(Boolean).join(' '));}
      if(result.decision.scoutBrief){const {scoutBrief,...decision}=result.decision;result={...result,decision};if(context.scoutBrief){const value=this.briefScout(watchScope,scoutBrief,id);this.log(id,'Tool','Scout brief',JSON.stringify({brief:scoutBrief,result:value}));}}
      const contextEvidence={guidelines:this.config.guidelines,environment:context.environment,marketSession:context.marketSession??null,quote:context.quotes.find(q=>q.symbol===result.decision.symbol)??null,position:context.positions?.[result.decision.symbol]??null,emergency:context.emergency.active,reviewedLessons:context.reviewedLessons,lessonIds};
      // The tables text goes by the model the request was sent to, as when it was shaped: a reply may name a dated id.
      const recorded={model:result.model??null,contextEvidence,id,timestamp:Date.now(),scope:this.config.scope,account:this.accountTag(),trigger,provider:require('./decision-names.cjs').decisionMakerOf(result.provider),...(require('./decision-names.cjs').isAi(result.provider)?(v=>v?{vendor:v}:{})(['openai','anthropic'].includes(result.vendor)?result.vendor:require('./decision-names.cjs').vendorOfModel(result.model)):{}),...(require('./decision-names.cjs').isAi(result.provider)?{instructions:require('./ai-client.cjs').instructions(context,undefined,{tables:require('./ai-models.cjs').contextTables(this.agentModel('trading'))})}:{}),...(context.reviewScope?{reviewScope:context.reviewScope.kind}:{}),alerts:this.alertTag(),...reviewSymbols(context,result.decision),decision:result.decision,proposalId:null,orderId:null,usage:result.usage??null,research:result.metrics??null,...((u=>u?{formulaUse:u}:{})((()=>{try{return formulaUse?.summary(result.decision)??null;}catch{return null;}})()))};
      this.db.prepare('INSERT INTO reviews VALUES(?,?)').run(id,JSON.stringify(recorded));
      // A completed review answers the watchlist alert trial's open alerts on the symbols it assessed.
      if(this.trialRunning())try{this.alertTrial.answered({reviewId:id,assessed:recorded.assessed??[]});}catch{}
      if(this.config.scope!=='paper')try{const events=this.db.prepare("SELECT payload FROM events WHERE json_extract(payload,'$.runId')=?").all(id).map(r=>JSON.parse(r.payload));this.researchGaps.record(watchScope,result.decision.planVerdicts,require('./research-gaps.cjs').researchFromEvents(events));}catch{}
      try{const {nextOpen}=require('./market-hours.cjs');const closed=new Set([...(this.closedDays??[]),...(this.officialClosedDays?.()??[])]);
        // The daily reassessment: the first open after the session in progress (or after now, while closed).
        const openAt=(m,t)=>{const o=nextOpen(m,t,closed);return o!=null&&o<=t+60000;};const sessionAfter=(m,t)=>{let s=t;for(let i=0;i<48&&openAt(m,s);i++)s+=1800000;return nextOpen(m,s,closed);};
        this.waits.record(watchScope,result.decision,{reviewId:id,context,research:this.researchSeen?.get(id)??[],nextOpen:(m,t)=>nextOpen(m,t,closed),sessionAfter});}catch{}
      if(this.config.scope!=='paper')try{const cost=this.db.prepare('SELECT payload FROM ai_calls').all().map(r=>JSON.parse(r.payload)).filter(c=>c.reviewId===id&&!c.kind).reduce((a,c)=>a+(c.accountedMicro??c.estimatedMicro??0),0)/1e6;this.scheduleObserver.recordReview(recorded,cost);}catch{}
      let proposal=null,order=null,executionNote=null,notSentTimings=null;const onProposal=proposal=>this.db.prepare('UPDATE reviews SET payload=? WHERE id=?').run(JSON.stringify({...recorded,proposalId:proposal.id}),id);
      // M-5 (c): with further orders standing, the batch places the first and each further order (placeBatch); the first
      // order's fields below stay its own. A single order goes as before.
      const further=Array.isArray(result.decision.moreOrders)&&result.decision.moreOrders.length?result.decision.moreOrders:null;
      let batchRows=null;
      if(further){const sent=batchRows=await this.placeBatch([...(result.decision.action!=='Hold'?[result.decision]:[]),...further],{id,context,watchScope,revision,costRevision,base:execution,decidedAt:recorded.timestamp,onProposal});
        const first=sent.find(r=>r.item===0);if(first){({proposal,order,executionNote}=first);notSentTimings=first.outcome?.timings??null;}}
      // A(b), 2026-11-19: a single order refused with an order code (order-outcomes.cjs ORDER: a refusal of this order) is
      // recorded as not sent, with its reason, and the review completes, as in the batch path. A stop code or an unknown
      // one still fails the review. Before, every refusal thrown by the send failed the review (and counted toward the
      // consecutive-failure guardrail and the no-review alert). An order whose state at KIS is unknown (ORDER_UNCERTAIN,
      // BROKER_ORDER_MISMATCH) still fails the review: it is not a refusal, and its intent is left for reconciliation.
      else if(result.decision.action!=='Hold'){try{({proposal,order,executionNote}=await this.placeOrder(result.decision,{id,context,watchScope,revision,base:execution,onProposal}));}
        catch(error){const O=require('./order-outcomes.cjs'),code=O.codeOf(error);if(O.classOf(code)!=='order'||UNKNOWN_AT_KIS.includes(code))throw error;proposal=error?.proposal??null;order=null;notSentTimings=error?.timings??null;
          const d=result.decision;executionNote=refusedNote(d,code,error);
          this.log(id,'System',code==='BROKER_REJECTED'?'Order rejected by KIS':'Order not sent',executionNote);}}
      const review={model:result.model??null,contextEvidence,id,scope:this.config.scope,account:recorded.account,timestamp:Date.now(),trigger,provider:recorded.provider,...(recorded.vendor?{vendor:recorded.vendor}:{}),...(recorded.instructions?{instructions:recorded.instructions}:{}),...(recorded.reviewScope?{reviewScope:recorded.reviewScope}:{}),...(recorded.assessed?{triggerSymbols:recorded.triggerSymbols,assessed:recorded.assessed}:{}),...(recorded.alerts?{alerts:recorded.alerts}:{}),emergency:context.emergency.active,marketSession:context.marketSession?.status??null,decision:result.decision,executionNote,...(notSentTimings?{notSentTimings}:{}),proposalId:proposal?.id??null,orderId:order?.id??null,...(order?{orderOutcome:{status:order.status??null,reason:order.reason??null}}:{}),usage:result.usage??null,research:result.metrics??null,...(recorded.formulaUse?{formulaUse:recorded.formulaUse}:{}),...(batchRows?{orders:furtherOrderRows(batchRows)}:{})};
      this.db.prepare('UPDATE reviews SET payload=? WHERE id=?').run(JSON.stringify(review),id);
      this.lastFingerprint={...hash,scope:watchScope,completedAt:Date.now()};
      // M-5 (e): each further order kept for a closed market is its own pending decision, and closes its own (carried out).
      const more=batchRows?batchRows.filter(r=>r.item>0).map(r=>({decision:further.find(o=>o.item===r.item)??r,orderId:r.order?.id??null,proposalId:r.proposal?.id??null})):[];
      try{this.pending.record(watchScope,{decision:result.decision,reviewId:id,proposalId:proposal?.id??null,
        // An order that did not go out (refused, or Ready waiting for approval) is not a carried-out decision (A(b) 3).
        orderId:order?.id&&!['Rejected','Ready'].includes(order.status)?order.id:null,context,marketOpen:this.marketOpenIn(context),...(more.length?{more}:{})});}catch{}
      if(gateMode!=='off')try{const RG=require('./review-gate.cjs'),m=result.metrics??{};const prev=this.db.prepare('SELECT payload FROM reviews ORDER BY rowid DESC LIMIT 20').all().map(r=>JSON.parse(r.payload)).find(r=>r.id!==id&&r.scope===this.config.scope&&r.decision);
        this.reviewGate.complete(id,{completed:true,orderId:order?.id??null,...(batchRows?{orders:batchRows.filter(r=>r.order?.id).length}:{}),proposalId:proposal?.id??null,research:{toolCalls:m.toolCalls??0,researchReads:m.researchReads??0,detailReads:m.detailReads??0,fetched:m.fetched??0,refreshed:m.refreshed??0,reused:m.reused??0},change:RG.decisionChange(prev?.decision,result.decision)});}catch{}
      // The baseline is also what focused routine reviews compare with, so it is kept while they are on, gate or no gate.
      if(gateMode!=='off'||this.config.routineReviews==='focused')try{this.reviewGate.settle(watchScope,require('./review-gate.cjs').decisionState(context),{decision:{action:result.decision?.action,symbol:result.decision?.symbol,orderId:order?.id??proposal?.id??null,...(batchRows?{placed:batchRows.filter(r=>r.item>0&&(r.order?.id||r.proposal?.id)).map(r=>({symbol:r.symbol,action:r.action}))}:{})},contextAt:startedAt,events:(gateMode!=='off'?gateEvents:this.newsEvents.list(300)).filter(e=>e.firstSeenAt<=startedAt)});}catch{}
      // D-3: the first completed review on Claude ends the wait; automatic reviews continue.
      if(this.vendorOf(this.agentModel('trading').openaiModel)==='anthropic'&&this.claudeFirstReview()?.state==='pending'){const fr=this.claudeFirstReview();this.setClaudeFirstReview({...fr,state:'done',doneAt:Date.now()});this.claudeFirstShown=false;this.log(randomUUID(),'System','First Claude review completed',`Automatic reviews on ${require('./ai-models.cjs').displayName(this.agentModel('trading').openaiModel)} continue at your interval.`);}
      this.noteReviewOutcome(null);this.lastRun=Date.now();this.lastStart=startedAt;this.reviewStart=startedAt;this.lastSuccess=this.lastRun;this.guardrails.succeeded();this.lastError=null;this.failedInput=null;this.eventHold=null;this.lastErrorDetail=null;{const base=this.tradedBaselineQuotes(context.quotes);this.lastPrices=new Map(base.map(row=>[row.symbol,row.price]));this.watches.rebase(watchScope,base);this.tradedBaselines=new Map(this.reviewTraded??[]);}this.lastWatchScope=watchScope;this.log(id,'System','Review completed',result.usage?JSON.stringify(result.usage):'No provider tokens used.');if(result.metrics)this.log(id,'System','Research metrics',JSON.stringify(result.metrics));return review;
    }catch(error){const failedAt=Date.now(),freeRetry=Boolean(early&&!sent&&!decided);if(freeRetry)Object.assign(this,early);else{this.lastRun=failedAt;this.lastStart=failedAt;this.reviewStart=startedAt;}
      // The second dry-run check is a gate, as the first is: not a failed review (no "Review failed", no failure count). The
      // attempt still counts for the timing above, since it read the account.
      if(error?.reviewGate){if(entryEvidence){this.restoreEvents(watchScope,entryEvidence);this.holdEvents(watchScope,require('./size-retry.cjs').eventKeys(entryEvidence),Date.now()+EVENT_RETRY_MS);}throw new Error(error.message);}
      if(this.cacheHourReview?.id===id&&!this.cacheHourReview.ok)this.keepAliveEntry=null;this.lastErrorAt=failedAt;this.lastError=require('./ai-errors.cjs').publicCode(error)??(['AI_NOT_CONNECTED','AI_BUDGET_EXHAUSTED','EXTERNAL_DECISION_REQUIRED','PROVIDER_REQUEST_FAILED','AI_REQUEST_FAILED','DATA_SHARING_NOT_ENABLED','KIS_TRADING_DISABLED','STALE_DECISION','SESSION_CLOSED','AUTH_FAILED','RATE_LIMITED','REQUEST_FAILED','BROKER_REJECTED','FEATURE_UNAVAILABLE','INCOMPLETE_BALANCE'].includes(error.message)?error.message:'REVIEW_FAILED');this.lastErrorDetail=require('./ai-errors.cjs').detail(this.lastError,stage,error)+require('./ai-errors.cjs').sizeDetail(error);
      // B(2), 2026-11-19: a failure from a KIS request names its code, KIS's own code and the request, whatever the review's
      // code shows (01:22 read only "REVIEW_FAILED · Stage: Account data"). App codes only; no reply text.
      // Order-rule audit item 13: a STOP code from the order path says why, in words (activity-today.cjs).
      if(typeof error?.kisOperation!=='string'&&require('./order-outcomes.cjs').classOf(error?.message)==='stop')this.lastErrorDetail=`${error.message}: ${require('./activity-today.cjs').reasonText(error.message,error.message==='RISK_DATA_UNAVAILABLE'?error.detail:null)}. `+(this.lastErrorDetail??'');
      if(typeof error?.kisOperation==='string'&&/^[A-Z][A-Z0-9_]{2,63}$/.test(error.message??''))this.lastErrorDetail=`KIS ${error.message}${/^[A-Z0-9_-]{1,24}$/.test(error.brokerCode??'')?` (KIS ${error.brokerCode})`:''} on ${error.kisOperation}. `+this.lastErrorDetail;
      // M-5 (e): a batch that failed on an error the app does not know: its record keeps what became of each order (the
      // first order's proposal id was written when it was made; the further orders here).
      if(Array.isArray(error?.batch))try{const row=this.db.prepare('SELECT payload FROM reviews WHERE id=?').get(id);const first=error.batch.find(r=>r.item===0);
        if(row)this.db.prepare('UPDATE reviews SET payload=? WHERE id=?').run(JSON.stringify({...JSON.parse(row.payload),...(first?{executionNote:first.executionNote??null,orderId:first.order?.id??null,...(first.order?{orderOutcome:{status:first.order.status??null,reason:first.order.reason??null}}:{})}:{}),orders:furtherOrderRows(error.batch)}),id);}catch{}
      // What research changed before the failure is reported apart from the failed result (1.5.48 audit, A5).
      if(Array.isArray(error?.applied)&&error.applied.length){const list=error.applied.slice(0,10).map(a=>`${a.tool}${a.id?` ${a.id}`:''} (${a.status})`).join('; ');this.lastErrorDetail+=` Changed during research before the failure, and kept: ${list}.`;if(!this.disposed)this.log(id,'System','Research changes kept after a failed review',list);}
      try{this.noteReviewOutcome(this.lastError,error);}catch{}
      // A size failure is remembered with its inputs so the same inputs are not retried (see the skip above).
      // A research round that did not fit carries the continuation it would have sent (research-review.cjs).
      // A request the client refused for size after shaping (ai-client.cjs) comes back from the provider worker without
      // its input: the record then holds the first request that was sent.
      if(require('./ai-errors.cjs').SIZE_CODES.includes(this.lastError)&&!error?.failureRecord&&(error?.input||firstRequest))this.saveSizeFailure(id,error,{report:error.detail??null,input:error.input??{firstRequest,note:'The request the client refused is not returned by the provider worker; this is the first request of the review.'}});
      const sizeFailed=require('./ai-errors.cjs').SIZE_CODES.includes(this.lastError)&&this.pendingInput;
      // unsent: refused before any request, so trying again costs nothing if it is refused again; only such a failure gets an
      // early retry. An early retry refused again keeps the first failure: its time and the inputs later reviews compare with.
      if(sizeFailed&&!freeRetry)this.failedInput={...this.pendingInput,code:this.lastError,at:Date.now(),unsent:error?.unsent===true&&this.pendingInput.maker===this.tradingMaker()};
      if(freeRetry)this.lastErrorDetail=(this.lastErrorDetail??'')+' This was the early retry; nothing was sent, the schedule is unchanged and it does not count as another failed review in a row.';
      // A review that reached no decision does not use up its one-off events (levels, agent triggers, filings). After a
      // size failure they are held until it clears; after any other failure, for EVENT_RETRY_MS, so a failing provider
      // is not called again every minute.
      if(!decided&&entryEvidence){this.restoreEvents(watchScope,entryEvidence);const keys=require('./size-retry.cjs').eventKeys(entryEvidence);
        if(!sizeFailed&&keys.length){this.holdEvents(watchScope,keys,Math.max(Date.now()+EVENT_RETRY_MS,require('./ai-models.cjs').decisionMaker(this.config)==='ai'?this.providerWaitFor(this.agentModel('trading').openaiModel):0));if(!this.disposed)this.log(id,'System','Trigger kept for a later review',`No decision was made, so ${require('./size-retry.cjs').eventItems(entryEvidence).map(e=>e.label).join('; ')} ${keys.length>1?'are':'is'} kept and tried again from ${new Date(this.eventHold.until).toLocaleTimeString('en-GB',{hour:'2-digit',minute:'2-digit',timeZone:'Asia/Seoul'})} KST.`);}}
      if(!this.disposed){this.log(id,'System','Review failed',this.lastError+' · '+this.lastErrorDetail);if(error?.metrics)this.log(id,'System','Research metrics',JSON.stringify(error.metrics));const streak=freeRetry?0:this.guardrails.failed(),limit=this.config.maxConsecutiveFailures;if(limit>0&&streak>=limit&&(this.config.enabled||this.config.autoSubmit))this.trip('auto-stopped',`Auto trading stopped after ${streak} consecutive failed reviews (latest: ${this.lastError}).`);}throw new Error('REVIEW_FAILED');}
    finally{this.busy=false;this.researchSeen?.delete(id);this.firstAfterStart=false;this.saveClock();this.startRequestedScout();}
  }
  // A momentary OpenAI failure (connection, server error or timeout) is retried once after a short pause.
  // Which of a review's freshness guards tripped (once, a pre-open review failed STALE_DECISION and nothing said
  // why). Returns null when the review is still current; otherwise 'disposed', 'account scope', 'settings', or
  // 'cost settings: <changed top-level keys>'. Key names only, never values: no rates, tax figures or account ids.
  // What a review's cost freshness compares (STALE_DECISION fix S-1, artifacts/reviews/2026-11-15-claude-trading/
  // stale-decision.md): only what the user sets, the saved cost settings and the tax profile. Derived figures (taxStatus,
  // krTaxStatus, marketUsdKRW, taxLots, annualRealizedKRW, the ledger-filled basis) move with the broker, the market and
  // background jobs (a trade-history read two minutes after start failed the first Claude review); they never make a
  // decision stale. Never throws: unreadable is null on both sides.
  costSnapshot(){try{if(!this.costs)return null;return JSON.stringify({...this.costs.saved(),taxProfile:this.costs.profile?.get?.()??null});}catch{return null;}}
  staleReason(watchScope,revision,costRevision){
    if(this.disposed)return 'disposed';if(watchScope!==this.watchScope())return 'account scope';if(revision!==this.revision)return 'settings';
    const now=this.costSnapshot();if(costRevision===now)return null;
    let keys=[];try{const a=JSON.parse(costRevision??'null')??{},b=JSON.parse(now??'null')??{};keys=[...new Set([...Object.keys(a),...Object.keys(b)])].filter(k=>JSON.stringify(a[k])!==JSON.stringify(b[k])).sort();}catch{}
    return 'cost settings'+(keys.length?': '+keys.slice(0,8).map(k=>String(k).replace(/[^A-Za-z0-9_.-]/g,'').slice(0,40)).join(', '):'');
  }
  // B1: whether KIS data may go to the provider of this model, and the message when not.
  vendorOf(model){try{return require('./ai-models.cjs').vendorOf(model);}catch{return 'openai';}}
  // Audit item 16: a call that sends KIS data to a model needs that model's vendor's key and sharing switch. Throws
  // AI_NOT_CONNECTED or DATA_SHARING_NOT_ENABLED before any request.
  vendorAllowed(model){if(this.missingKey(model))throw new Error('AI_NOT_CONNECTED');if(!this.consentFor(model))throw new Error('DATA_SHARING_NOT_ENABLED');}
  consentFor(model){return this.vendorOf(model)==='anthropic'?this.config.shareKisWithAnthropic===true:this.config.shareKisWithOpenAI===true;}
  consentMessage(model){return `Allow sharing KIS data with ${VENDOR_NAMES[this.vendorOf(model)]} in Connections.`;}
  // Today's usage of one provider. On the first day of B1 the per-provider table has no row while ai_usage already has the
  // day's calls; every call before B1 was OpenAI, so OpenAI's row is seeded from the total (review condition a).
  vendorUsage(vendor,day=seoulDate()){
    const row=this.db.prepare('SELECT calls,reservedMicro FROM ai_usage_vendor WHERE day=? AND vendor=?').get(day,vendor);if(row)return {calls:row.calls,reservedMicro:row.reservedMicro};
    const any=this.db.prepare('SELECT COUNT(*) n FROM ai_usage_vendor WHERE day=?').get(day).n;const total=this.db.prepare('SELECT calls,reservedMicro FROM ai_usage WHERE day=?').get(day);
    if(!any&&total&&vendor==='openai')return {calls:total.calls,reservedMicro:total.reservedMicro};return {calls:0,reservedMicro:0};}
  // B3: reflection on Claude also counts against the Anthropic limits: the check, and the provider row written in the
  // reflection's own transaction. On OpenAI there is none, and reflection stays exactly as before.
  reflectionProviderBudget(){const model=this.agentModel('reflection').openaiModel;const vendor=this.vendorOf(model);if(vendor!=='anthropic')return null;
    return {vendor,gateClosed:this.claudeGateClosed('reflection'),missing:this.missingKey(model),blocked:reserve=>this.budgetBlocked(model,reserve),add:(day,reserve)=>{const mine=this.vendorUsage(vendor,day);this.db.prepare('INSERT INTO ai_usage_vendor VALUES(?,?,?,?) ON CONFLICT(day,vendor) DO UPDATE SET calls=excluded.calls,reservedMicro=excluded.reservedMicro').run(day,vendor,mine.calls+1,mine.reservedMicro+reserve);}};}
  usageByVendor(day=seoulDate()){return Object.fromEntries(Object.keys(VENDOR_NAMES).map(v=>[v,this.vendorUsage(v,day)]));}
  budgetBlocked(model,reserve){return require('./ai-models.cjs').budgetExceeded(vendorLimits(this.config,this.vendorOf(model)),this.vendorUsage(this.vendorOf(model)),reserve);}
  // One reservation for every AI call (B1): the provider's limits, then in one transaction the all-provider total
  // (ai_usage), the provider's row (ai_usage_vendor, seeded on the first day) and the call record. A failure leaves all
  // three as they were. Throws AI_BUDGET_EXHAUSTED at the provider's limit.
  reserveCall(modelConfig,reserve,callId,day,record){
    if(this.budgetBlocked(modelConfig.openaiModel,reserve))throw new Error('AI_BUDGET_EXHAUSTED');const vendor=this.vendorOf(modelConfig.openaiModel);
    const mine=this.vendorUsage(vendor,day),total=this.db.prepare('SELECT calls,reservedMicro FROM ai_usage WHERE day=?').get(day)??{calls:0,reservedMicro:0};
    const seed=vendor!=='openai'&&!this.db.prepare('SELECT COUNT(*) n FROM ai_usage_vendor WHERE day=?').get(day).n&&total.calls?{calls:total.calls,reservedMicro:total.reservedMicro}:null;
    this.db.exec('BEGIN IMMEDIATE');try{
      this.db.prepare('INSERT INTO ai_usage VALUES(?,?,?) ON CONFLICT(day) DO UPDATE SET calls=excluded.calls,reservedMicro=excluded.reservedMicro').run(day,total.calls+1,total.reservedMicro+reserve);
      if(seed)this.db.prepare('INSERT INTO ai_usage_vendor VALUES(?,?,?,?) ON CONFLICT(day,vendor) DO NOTHING').run(day,'openai',seed.calls,seed.reservedMicro);
      this.db.prepare('INSERT INTO ai_usage_vendor VALUES(?,?,?,?) ON CONFLICT(day,vendor) DO UPDATE SET calls=excluded.calls,reservedMicro=excluded.reservedMicro').run(day,vendor,mine.calls+1,mine.reservedMicro+reserve);
      this.db.prepare('INSERT INTO ai_calls VALUES(?,?,?)').run(callId,day,record);this.db.exec('COMMIT');}catch(error){this.db.exec('ROLLBACK');throw error;}}
  // B2: what a Claude dry run reserves with the current settings. firstRequestUSD from the size of the latest review's
  // first request (the "Review size" log), else the first-request refusal limit; upToUSD: four requests at the refusal
  // limits (the first at 120,000 bytes on Claude, three continuations at 232,000), the most one dry run can reserve. blocked: the
  // provider's dollar limit is below the first request's reservation, so the run cannot start.
  // B3 review F1: the gate holds at call time too, not only when settings are saved. An agent saved on Claude while one
  // account had a completed dry run must not call Claude after the connection changes to an account without one. The
  // cached value is keyed by historyVersion, which carries the account identity through watchScope.
  claudeGateClosed(agent){return this.vendorOf(this.agentModel(agent).openaiModel)==='anthropic'&&!this.completedClaudeDryRunCached();}
  completedClaudeDryRunCached(){return this.stateCached?this.stateCached('claudeDryRun',()=>{try{return this.completedClaudeDryRun();}catch{return null;}}):null;}
  // The trading models' dry runs for the screens (M4): ready by model (dryRunReady: any of them), and each one's record.
  claudeTradingState(){const read=()=>{try{return this.claudeDryRuns();}catch{return {};}};const runs=this.stateCached?this.stateCached('claudeDryRuns',read):read();
    const ready=Object.fromEntries(Object.entries(runs).map(([id,r])=>[id,Boolean(this.dryRunAllowsTrading(r))]));
    return {claudeTrading:{enabled:require('./ai-models.cjs').claudeTradingEnabled(),dryRunReady:Object.values(ready).some(Boolean),ready,firstReview:this.claudeFirstReview()?.state??null},claudeDryRuns:runs};}
  claudeReservation(model,limits){const M=require('./ai-models.cjs');const cfg={openaiModel:model,reasoningEffort:'medium'};
    let bytes=null;try{const row=this.db.prepare("SELECT payload FROM events WHERE json_extract(payload,'$.title')='Review size' ORDER BY seq DESC LIMIT 1").get();const w=row?JSON.parse(JSON.parse(row.payload).body??'{}').wireBytes:null;if(Number.isInteger(w)&&w>0)bytes=w;}catch{}
    const first=M.reservationAt(cfg,Math.min(bytes??M.reviewRefusalLimit({},cfg),M.reviewRefusalLimit({},cfg)));// Haiku compacting H-1: the condensing figure is the compacting model's when it is a Claude model (Haiku or Opus).
    const comp=(()=>{try{const c=this.agentModel('compacting');return M.vendorOf(c.openaiModel)==='anthropic'?c:cfg;}catch{return cfg;}})();const compactUpTo=M.reservationAt(comp,400000,'compact');const upTo=M.reservationAt(cfg,M.reviewRefusalLimit({},cfg))+3*M.reservationAt(cfg,M.reviewRefusalLimit({continuation:[]},cfg));
    const usd=m=>Math.round(m/1e4)/100;return {firstRequestUSD:usd(first),firstRequestBasis:bytes?`the latest review's first request, ${bytes.toLocaleString('en-US')} bytes`:'the first-request size limit',upToUSD:usd(upTo),requestsUpTo:4,compactUpToUSD:usd(compactUpTo),keepAliveUSD:usd(keepAliveReserve(model)),
      blocked:!limits.unlimitedBudget&&limits.maxUSDPerDay*1e6<first,limitUSD:limits.unlimitedBudget?null:limits.maxUSDPerDay};}
  // The card's figures and the gate are cached with stateCached: its key (historyVersion) holds the database's total
  // changes, the settings revision, the scope and the minute, so a finished dry run (a new dry_runs row), a new review
  // size line or a changed limit shows on the next state read, and otherwise they are read at most once a minute.
  // B2: the latest completed Claude dry run on this account, or null. Completed: a review-mode run on a Claude model,
  // not failed, with a decision; its account is the current one; every Claude call it made completed with usage and a
  // settled cost; at least one call; and it has the measurement block. B3 and C gate on it.
  // The failed dry run recorded since `since` (this request's own record): its refused request's local record and its
  // measurement, for the Dry-run panel (Claude refused-request design 1). Null when none was recorded.
  dryRunFailure(since){try{const row=this.db.prepare('SELECT payload FROM dry_runs WHERE timestamp>=? ORDER BY timestamp DESC LIMIT 1').get(since);if(!row)return null;const r=JSON.parse(row.payload);if(!r.review?.failed)return null;
    return {failed:r.review.failed,providerError:r.review.providerError??null,answerRule:r.review.answerRule??null,measurement:r.review.measurement??null};}catch{return null;}}
  // model (new Claude models M4): only a run on that model counts; none given: a run on any Claude model.
  // all: every record of that model, not only the newest 50 (the check at review time must not forget an old dry run).
  completedClaudeDryRun(model=null,{all=false}={}){const tag=this.accountTag();if(!tag?.key)return null;
    const rows=all?this.db.prepare("SELECT payload FROM dry_runs WHERE CASE WHEN json_valid(payload) THEN json_extract(payload,'$.review.model') END=? ORDER BY timestamp DESC").all(model)
      :this.db.prepare('SELECT payload FROM dry_runs ORDER BY timestamp DESC LIMIT 50').all();
    for(const row of rows){let r;try{r=JSON.parse(row.payload);}catch{continue;}const v=r.review;
      if(r.mode!=='review'||!v||!String(v.model??'').startsWith('claude-')||model&&v.model!==model||v.failed||!v.decision?.action||!(v.calls>=1)||!v.measurement)continue;
      if(r.summary?.account?.key!==tag.key)continue;
      const calls=this.db.prepare('SELECT payload FROM ai_calls').all().map(c=>JSON.parse(c.payload)).filter(c=>c.reviewId===r.id&&String(c.model??'').startsWith('claude-'));
      if(!calls.length||calls.some(c=>c.status!=='completed'||!c.usage||!Number.isFinite(c.accountedMicro)))continue;
      return {id:r.id,timestamp:r.timestamp,model:v.model,calls:v.calls,costUSD:v.measurement.totals?.costUSD??v.costUSD??null,account:tag.label??null,
        appVersion:v.appVersion??null,instructions:v.instructions??null,answerForm:v.answerForm??v.measurement.requests?.at(-1)?.answerForm??null};}
    return null;}
  // Claude trading D-1 (review.md, the change to condition 1): the completed Claude dry run that allows trading on Claude,
  // or null. A record with the instructions fingerprint must match the current set's (a later text, tool or schema change
  // asks for a new dry run); one with only an app version needs 1.5.60 or later; an older-style record counts when it was
  // made at or after 1.5.60's publish time and its final request recorded its answer form (the 1.5.60 forms record it).
  // 2026-11-18 (artifacts/reviews/2026-11-18-claude-dry-run-start): a dry run that offered several orders records the
  // set's several-orders fingerprint (M-6 part 2); it counts too. Its inputs hold the single-order inputs unchanged and in
  // order, so a match vouches for both. Before, only the single-order fingerprint counted, so no such dry run ever did.
  // New Claude models M4: trading on a Claude model needs a dry run on that very model; one on Opus 5.5 does not open Opus 5.6.
  claudeTradingDryRun(model=null){return this.dryRunAllowsTrading(this.completedClaudeDryRun(model));}
  // The state's records by trading model, for the settings hint and the confirmation's cost line.
  claudeDryRuns(){return Object.fromEntries(require('./ai-models.cjs').CLAUDE_TRADING_MODELS.map(id=>[id,this.completedClaudeDryRun(id)]));}
  dryRunAllowsTrading(r){if(!r)return null;
    // B3e: the instructions in force: with the short part while shorts are enabled, so switching them on asks a new dry run.
    // The interval range (2026-12-17, the planner's ruling): the range sentence and tool description are mapped to their
    // base text here only, so a dry run made with either counts for both, in both directions. Nothing else is mapped.
    if(r.instructions?.fingerprint){const RI=require('./review-instructions.cjs'),short=this.instructionsShort();return [false,true].flatMap(range=>[RI.fingerprint(undefined,{short,range,tables:true}),RI.fingerprint(undefined,{orders:true,short,range,tables:true})]).includes(r.instructions.fingerprint)?r:null;}
    if(r.appVersion)return versionAtLeast(r.appVersion,'1.5.60')?r:null;
    return r.timestamp>=CLAUDE_FORMS_SINCE&&r.answerForm?r:null;}
  // Why a Claude trading model may not trade, or null (D-0 note section 2). cfg: the settings being saved, or the saved
  // ones at review time. Conditions 4 (the limits cover one review) and 5 (the confirmation) apply only when saving; 5 only
  // when switching from another vendor's model.
  // At review time (review F1) the gate, the key and the consent are checked. The instructions of the dry run never are, so an
  // update that changes them does not stop trading (claudeTradingAdvice). For Opus 5.5 the dry run is a condition of the switch
  // only; a model whose row says reviewNeedsDryRun also needs one on record at each review (reviewDryRunMissing).
  // The first review on Claude (D-3): {state:'pending'|'done', since, doneAt?} or null, kept apart from the settings so no
  // settings save can set it. Never throws.
  // Review F1: read from the table once per run, then kept in memory; setClaudeFirstReview writes through.
  claudeFirstReview(){if(this.claudeFirstCache===undefined){try{const r=this.db.prepare('SELECT payload FROM claude_trading_state WHERE id=1').get();this.claudeFirstCache=r?JSON.parse(r.payload):null;}catch{return null;}}return this.claudeFirstCache;}
  setClaudeFirstReview(value){this.claudeFirstCache=value??null;try{if(value==null)this.db.prepare('DELETE FROM claude_trading_state WHERE id=1').run();else this.db.prepare('INSERT INTO claude_trading_state VALUES(1,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload').run(JSON.stringify(value));}catch{}}
  // The dry run a trading review needs when it runs (review 1 of M3 + M4): true when the model's row asks for one and none is
  // completed on this model for the account in use. Not the instruction fingerprint: an update must not stop reviews. Found
  // once, it is remembered for the run (these records are never deleted). unknown: the answer while no account is connected.
  reviewDryRunMissing(model=this.agentModel('trading').openaiModel,{unknown=false}={}){if(require('./ai-models.cjs').MODELS[model]?.reviewNeedsDryRun!==true)return false;
    const key=this.accountTag()?.key;if(!key)return unknown;const id=model+'|'+key;if(this.dryRunSeen?.has(id))return false;
    let found=null;try{found=this.completedClaudeDryRun(model,{all:true});}catch{}if(found)(this.dryRunSeen??=new Set()).add(id);return !found;}
  // Home's line for it, or null: only while the trading reviews are the AI's.
  reviewDryRunNeeded(){try{if(require('./ai-models.cjs').decisionMaker(this.config)!=='ai')return null;const model=this.agentModel('trading').openaiModel;if(!this.reviewDryRunMissing(model))return null;
    return {name:require('./ai-models.cjs').displayName(model),text:this.reviewDryRunText(model)};}catch{return null;}}
  reviewDryRunText(model){const name=require('./ai-models.cjs').displayName(model);return `${name} has no completed dry run on this account. No review runs until it has one, emergency loss reviews included; armed stops still work while auto trading runs. Run one (Dashboard → Dry run → ${name}), or choose another model.`;}
  noteClaudeRefusal(why){if(this.claudeRefusalShown===why.code)return;this.claudeRefusalShown=why.code;this.log(randomUUID(),'System','Claude review not started',why.text);try{this.notify?.('claude-review-'+why.code,`Claude review not started: ${why.text}`);}catch{}}
  claudeTradingRefusal(cfg,{saving=false,switching=false}={}){const model=cfg.openaiModel;
    if(!saving&&!require('./ai-models.cjs').claudeTradingEnabled())return {code:'CLAUDE_NOT_ENABLED_FOR_TRADING',text:'Claude models run dry-run reviews only for now; trading on Claude is not enabled yet.'};
    // Haiku compacting H-1 (review C): only the Claude trading models trade; another Claude id in saved settings does not review.
    const M=require('./ai-models.cjs'),name=M.displayName(model);
    if(!M.CLAUDE_TRADING_MODELS.includes(model))return {code:'CLAUDE_MODEL_NOT_FOR_TRADING',text:`Only ${M.claudeTradingNames()} can be the trading model.`};
    if(saving&&!this.claudeTradingDryRun(model))return {code:'CLAUDE_TRADING_DRY_RUN',text:`Trading on ${name} needs a dry run on this version first: Dashboard → Dry run → ${name}.`};
    if(this.missingKey(model))return {code:'CLAUDE_TRADING_KEY',text:'Load your Anthropic key in Connections first.'};
    if(cfg.shareKisWithAnthropic!==true)return {code:'CLAUDE_TRADING_CONSENT',text:'Allow sharing KIS data with Anthropic in Connections first.'};
    if(saving){const r=this.claudeReservation(model,vendorLimits(cfg,'anthropic'));const calls=cfg.anthropicUnlimitedCalls===true||cfg.anthropicCallsPerDay>=(r?.requestsUpTo??4);const usd=cfg.anthropicUnlimitedBudget===true||(Number.isFinite(r?.upToUSD)&&cfg.anthropicUSDPerDay>=r.upToUSD);
      if(!calls||!usd)return {code:'CLAUDE_TRADING_LIMITS',text:`Your Claude daily limits do not cover one review (about $${r?.upToUSD??'?'} and up to ${r?.requestsUpTo??4} requests). Raise them in Engine settings.`};
      if(switching&&cfg.claudeTradingConfirmed!==true)return {code:'CLAUDE_TRADING_CONFIRM',text:`Confirm trading on ${name} first.`};}
    if(!saving&&this.reviewDryRunMissing(model))return {code:'CLAUDE_TRADING_DRY_RUN',text:this.reviewDryRunText(model)};
    return null;}
  // The vendor name whose key a model needs, when that key is not connected; null when it is (Anthropic A5). A status
  // without per-vendor flags (before the provider file is read, or a test double) counts aiConnected as OpenAI.
  missingKey(model){let vendor;try{vendor=require('./ai-models.cjs').vendorOf(model);}catch{return 'AI';}const s=this.providerStatus??{};
    const ok=vendor==='anthropic'?s.anthropicConnected===true:s.openaiConnected===true||Boolean(s.aiConnected)&&s.anthropicConnected!==true;return ok?null:vendor==='anthropic'?'Anthropic':'OpenAI';}
  // The enforced decision form's two console lines (enforced-form review E1, E3): the fallback to text and a JSON-text part
  // that was not accepted, each named without any of its content.
  noteAnswerForm(r,source='review'){try{const id=require('node:crypto').randomUUID();
    if(r?.formTooLarge===true)this.log(id+':form','System','Claude form over the size limit; sent as text',`The ${source} request's enforced form counted more than Anthropic's limit allows, so it was not sent in that form; it was sent as text.`);
    else if(r?.formFallback===true)this.log(id+':form','System','Claude refused the enforced form; sent as text',`The ${source} request was refused as too large for Anthropic's answer-format check and was sent once more as text. Requests stay in the text form for the rest of the day.`);
    const parts=Array.isArray(r?.textPartsDropped)?r.textPartsDropped.filter(k=>['strategyCheck','scoutBrief','planVerdicts','moreOrders'].includes(k)):[];
    if(parts.length)this.log(id+':text','System','Claude answer: text part not accepted',`${parts.join(', ')} ${parts.length===1?'was':'were'} not valid JSON of the expected kind and ${parts.length===1?'was':'were'} dropped; the decision stands.`);}catch{}}
  async decisionWithRetry(context,options,pauseMs=3000){
    try{const r=await this.provider.request('decision',{context,options});this.noteAnswerForm(r);return r;}
    catch(error){if(!['AI_REQUEST_FAILED','AI_SERVER_ERROR','AI_TIMEOUT'].includes(error?.message)||this.disposed)throw error;await new Promise(r=>setTimeout(r,pauseMs));
      // The retry's failure follows an uncertain attempt on the same call record: settle never takes it as a certain
      // refusal at zero (Claude refused-request diff review F2).
      try{const r=await this.provider.request('decision',{context,options});this.noteAnswerForm(r);return r;}catch(retry){if(retry&&typeof retry==='object')retry.earlierUncertain=true;throw retry;}}
  }
  // Sectors S2: instruments held, in the scout plan or on the watchlist with no label of yours, no table result and no
  // current assignment (sectorCandidates, from main) are given a sector by the helper model set for condensing: at most 20
  // in one call and 60 a day, never while a review, a scout run or a keep-alive is in flight, never while background AI is
  // paused; with that model's key, its data-sharing switch and, on Claude, its dry run, as for condensing. Counted in the
  // budget and the daily calls (an ai_calls row of kind 'sectors'), one AI activity line; a failure is said once and the
  // next try is the next day, with no alert.
  sectorTick(now=Date.now()){if(this.sectorBusy||this.busy||this.scouting||this.keepAliveBusy||this.backgroundPaused||!this.sectorStore||typeof this.sectorCandidates!=='function')return;
    if(now-(this.lastSectorCheck??0)<SECTOR_CHECK_MS)return;this.lastSectorCheck=now;this.sectorBusy=true;void this.assignSectors(now).catch(()=>{}).finally(()=>{this.sectorBusy=false;});}
  async assignSectors(now=Date.now()){const S=require('./sectors.cjs'),models=require('./ai-models.cjs');const day=seoulDate();const d=this.sectorStore.day(day);
    if(d.failedAt)return {skipped:'failed today'};if(d.asked>=S.CLASSIFY_DAILY)return {skipped:'daily cap'};
    let list=[];try{list=this.sectorCandidates()??[];}catch{return {skipped:'candidates'};}
    const take=list.slice(0,Math.min(S.CLASSIFY_LIMIT,S.CLASSIFY_DAILY-d.asked));if(!take.length)return {skipped:'none'};
    const modelConfig=this.agentModel('compacting');if(this.vendorOf(modelConfig.openaiModel)==='anthropic'&&this.claudeGateClosed('compacting'))return {skipped:'dry run'};
    try{this.vendorAllowed(modelConfig.openaiModel);}catch(error){return {skipped:error.message};}if(this.providerWaitFor(modelConfig.openaiModel))return {skipped:'provider wait'};
    const payload=S.classifyPayload(take);const reserve=models.reservation(modelConfig,payload,{maxBytes:60000,kind:'classify'});const callId=randomUUID();
    try{this.reserveCall(modelConfig,reserve,callId,day,JSON.stringify({kind:'sectors',model:modelConfig.openaiModel,reasoningEffort:modelConfig.reasoningEffort,reservedMicro:reserve,status:'pending',timestamp:now}));}catch{return {skipped:'budget'};}
    this.sectorStore.noteDay(day,{asked:d.asked+take.length});
    let r;try{r=await this.provider.request('classify',{payload,options:modelConfig});}
    catch(error){require('./ai-accounting.cjs').settle(this.db,'ai_usage',day,callId,error,'failed-or-uncertain');this.sectorStore.noteDay(day,{failedAt:Date.now()});
      this.log(callId,'System','Sector assignment failed',`The request to give ${take.length} instrument${take.length===1?'':'s'} a sector failed (${error?.message??'error'}). They stay as they are; the next try is tomorrow.`);return {failed:error?.message??'error'};}
    require('./ai-accounting.cjs').settle(this.db,'ai_usage',day,callId,r,'completed');
    const got=S.parseClassification(r,take.map(i=>i.symbol)),at=Date.now(),model=r?.model??modelConfig.openaiModel;
    // A symbol the answer leaves out, or gives in a form the filter drops, is stored as not told (Unclassified), so it is asked
    // again only when its KIS category changes or you press Assign again (S2 review, change 2).
    for(const i of take){const a=got.get(i.symbol)??{sector:S.UNCLASSIFIED,detail:null};try{this.sectorStore.write(i.symbol,{...a,model,at,category:i.category??null});}catch{}}
    const told=take.filter(i=>(got.get(i.symbol)?.sector??S.UNCLASSIFIED)!==S.UNCLASSIFIED).length;
    const usd=models.costDetails(model,r?.usage)?.micro;
    this.log(callId,'Program','Sectors assigned',`${told} of ${take.length} instrument${take.length===1?'':'s'} given a sector by ${model}${Number.isFinite(usd)?`, about $${(usd/1e6).toFixed(usd<100000?3:2)}`:''}.${told<take.length?` ${take.length-told} could not be told; they stay Unclassified until KIS's category changes or you press Assign again.`:''}`);
    return {asked:take.length,assigned:told};}
  // Cheap-model condensation of older research results in a review near its size limit; metered like other AI calls.
  async compactResearch(reviewId,payload){
    const modelConfig=this.agentModel('compacting');const models=require('./ai-models.cjs');
    // B3: condensing on Claude needs a completed dry run. Audit item 16 (2026-11-19): every vendor's condensing needs that
    // vendor's key and its sharing switch (research results can carry order and holding details); before, only Claude's
    // were checked, so an OpenAI compacting model under a Claude review was sent them with OpenAI sharing off. Refused
    // before any request; the review then carries the result by reference, as on any condensing failure.
    if(this.vendorOf(modelConfig.openaiModel)==='anthropic'&&this.claudeGateClosed('compacting'))throw new Error('CLAUDE_DRY_RUN_REQUIRED');
    this.vendorAllowed(modelConfig.openaiModel);
    // Claude trading D-2: no call while the compacting model's vendor has a provider wait (an OpenAI account without
    // credit would otherwise be called, and its wait re-armed, during every Claude review). The review then carries the
    // results by reference, as on any condensing failure (context-fit.cjs).
    if(this.providerWaitFor(modelConfig.openaiModel))throw new Error('PROVIDER_WAIT');
    const reserve=models.reservation(modelConfig,payload,{maxBytes:400000,kind:'compact'});const day=seoulDate();
    
    const callId=randomUUID(),record={reviewId,model:modelConfig.openaiModel,reasoningEffort:modelConfig.reasoningEffort,reservedMicro:reserve,status:'pending',timestamp:Date.now(),kind:'compact'};
    this.reserveCall(modelConfig,reserve,callId,day,JSON.stringify(record));
    try{const response=await this.provider.request('compact',{payload,options:modelConfig});require('./ai-accounting.cjs').settle(this.db,'ai_usage',day,callId,response,'completed');return response;}
    catch(error){require('./ai-accounting.cjs').settle(this.db,'ai_usage',day,callId,error,'failed-or-uncertain');
      // Haiku compacting H-1: a failed condensing request is said once per model and code in a run; the review goes on with
      // the older results by reference (context-fit.cjs), as on any condensing failure.
      try{const code=/^[A-Z_]{3,40}$/.test(error?.message)?error.message:'COMPACT_FAILED',key=modelConfig.openaiModel+':'+code;this.compactFailuresShown??=new Set();
        if(!this.compactFailuresShown.has(key)){this.compactFailuresShown.add(key);const name=require('./ai-models.cjs').displayName(modelConfig.openaiModel);
          this.log(reviewId,'System','Context compacting failed',`${name}: ${code}. The review went on with older results by reference.`);}}catch{}
      throw error;}
  }
  // Formula inputs: the latest quotes the app holds and cached daily closes; tools may warm the cache first.
  liveQuotes(){return this.config.scope==='both'?[...(this.usQuotes??[]),...(this.marketQuotes?.()??[])]:this.config.scope==='us'?(this.usQuotes??[]):(this.marketQuotes?.()??[]);}
  formulaData(quotes=[]){
    const live=this.liveQuotes();
    const all=[...quotes,...live];
    return {price:sym=>all.find(q=>q.symbol===sym&&Number.isFinite(q.price))?.price??null,previousClose:sym=>all.find(q=>q.symbol===sym)?.previousClose??null,closes:sym=>this.series?.closes(sym)??null};
  }
  // The price to place an order at, from a freshly read order book (electron/order-pricing.cjs): the best bid for a
  // sale, the best ask for a purchase, held at the agent's bound. Without a usable book it retries every 3 seconds for
  // up to a minute (still(): whether placing is still wanted), then gives up (null) and asks for a review.
  // The placement of one order (M-5 (a)): the first order's chain from review(), lifted as it was. base: the engine
  // assembleReviewContext chose (combined scope picks by the symbol, as before); onProposal: called when a proposal is made
  // (the review records its id). Returns {proposal, order, executionNote}; throws as the chain did.
  // M-6 (m6-plan.md section 1): several open orders allowed now on every engine a review can place in (both in combined
  // scope), from the engines themselves (the user's saved switch). False on paper and when an engine is missing.
  severalOpenNow(){if(this.config.scope==='paper')return false;const engines=this.config.scope==='both'?[this.live,this.usLive]:[this.config.scope==='us'?this.usLive:this.live];
    return engines.every(e=>{try{return e?.allowsSeveralOpen?.()===true;}catch{return false;}});}
  // n, the most orders this review may place: 1 unless several open orders are allowed now; then "Orders per review",
  // limited by the trading model's ceiling (ai-models.cjs orderCeiling). The request asks for n - 1 further orders.
  // A review can trade only the stocks it is quoted: at most 20 per market (kis-worker.cjs, kis-overseas.cjs context),
  // holdings included; so in a one-market scope n is at most 20 (the planner's p19), and combined scope has 40.
  ordersFor(modelConfig){if(!this.severalOpenNow())return 1;const saved=Number.isInteger(this.config.ordersPerReview)?this.config.ordersPerReview:1;
    return Math.max(1,Math.min(saved,require('./ai-models.cjs').orderCeiling(modelConfig,'decide'),this.universeLimit()));}
  universeLimit(){return this.config.scope==='both'?2*UNIVERSE_PER_MARKET:UNIVERSE_PER_MARKET;}
  // What the settings screen shows for "Orders per review": the most a review may place now (the trading model's ceiling
  // within the stocks a review is shown), the model, whether several open orders is on, and the scope.
  orderLimits(){try{const m=this.agentModel('trading');return {ceiling:Math.min(require('./ai-models.cjs').orderCeiling({openaiModel:m.openaiModel,reasoningEffort:m.reasoningEffort},'decide'),this.universeLimit()),model:m.openaiModel,several:this.severalOpenNow(),scope:this.config.scope};}catch{return null;}}
  // M-5 (c), several orders from one review (m5-plan.md section 3): closing orders first (sales, repayments, covers), in
  // the AI's order among themselves, then openings in the AI's order; each through placeOrder, its book read one order
  // ahead (bookFeed). An order not started within BATCH_LIMIT_MS of the decision is not sent, nor the ones after it. One
  // follow-up review is asked after the batch when an order had no book or the limit passed. Returns one row per order,
  // in the order given: {item (0 the first), symbol, action, quantity, proposal, order, executionNote}.
  // M-5 (d): each order's outcome is classed (order-outcomes.cjs). A refusal of this order (class 'order') is that order
  // only; a class 'stop' outcome, or one checked before each order (the account or saved settings changed, automatic
  // trading stopped, the batch limit), leaves the rest not sent; the orders before stand. An error the app does not know
  // stops the rest too, and after the batch the review fails with it (error.batch: every order's outcome).
  async placeBatch(orders,{id,context,watchScope,revision,costRevision,base,decidedAt,onProposal}){
    const O=require('./order-outcomes.cjs');
    const closing=o=>{try{return require('./credit-paths.cjs').effectOf({side:o.action,credit:o.credit}).opening===false;}catch{return false;}};
    const seq=[...orders.filter(closing),...orders.filter(o=>!closing(o))],feed=this.bookFeed(seq.map(o=>o.symbol),{id}),done=new Map();let stopped=null,failure=null;
    const STOPS={STALE_DECISION:'the account or saved settings changed during the batch',AUTO_TRADING_STOPPED:'automatic trading was stopped',SEVERAL_OPEN_OFF:'several open orders was turned off during the batch',BATCH_LIMIT:'the batch limit (5 minutes from the decision) passed'};
    // Automatic trading stopped during the batch: the app closed, or automation or automatic submission turned off since
    // it started (a saved change also moves the revision, which staleReason reports first).
    const started={enabled:this.config.enabled,autoSubmit:this.config.autoSubmit,several:this.severalOpenNow()},turnedOff=()=>this.disposed||started.enabled&&!this.config.enabled||started.autoSubmit&&!this.config.autoSubmit;
    for(let k=0;k<seq.length;k++){const o=seq[k],item=o.item??0;
      // A test seam (M-7 scenarios: an event "before order k", 1-based in send order); nothing in the app sets it.
      try{this.beforeBatchOrder?.(k+1,o);}catch{}
      if(!stopped){const changed=this.staleReason(watchScope,revision,costRevision);
        // M-6: several open orders turned off since the batch started: today's one-open-order rule applies at once.
        if(changed)stopped={code:'STALE_DECISION',text:STOPS.STALE_DECISION};else if(started.several&&!this.severalOpenNow())stopped={code:'SEVERAL_OPEN_OFF',text:STOPS.SEVERAL_OPEN_OFF};else if(turnedOff())stopped={code:'AUTO_TRADING_STOPPED',text:STOPS.AUTO_TRADING_STOPPED};
        else if(Date.now()-decidedAt>(this.batchLimitMs??BATCH_LIMIT_MS))stopped={code:'BATCH_LIMIT',text:STOPS.BATCH_LIMIT};}
      if(stopped){const note=`Not sent: ${o.action} ${o.quantity} ${o.symbol}: ${stopped.text}.`;this.log(id,'System','Order not sent · batch',note);done.set(o,{proposal:null,order:null,executionNote:note,outcome:{class:'stop',code:stopped.code}});feed.missed.push(`${o.action} ${o.symbol} (${stopped.code==='BATCH_LIMIT'?'batch limit':stopped.text})`);continue;}
      feed.ahead(k);feed.ahead(k+1);
      try{const r=await this.placeOrder(o,{id,context,watchScope,revision,base,onProposal:item===0?onProposal:null,price:args=>feed.price(k,args)});
        done.set(o,{...r,outcome:{class:'order',code:r.order?.reason??r.order?.status??(r.proposal?(r.proposal.reason?'BLOCKED':'PROPOSED'):'NOT_PROPOSED')}});}
      catch(error){const code=O.codeOf(error),cls=O.classOf(code);
        // The same words as a single refused order (refusedNote, activity-today reasonText; planner 2026-11-19): "Not
        // sent: …: <reason>", or "Rejected by KIS: … (KIS code)"; an order whose state at KIS is unknown is "Not
        // confirmed", never "Not sent". The follow-up review's list (feed.missed) keeps the codes.
        const words=c=>c?require('./activity-today.cjs').reasonText(c,error?.detail):'an error the app does not know';
        let note,title;
        if(cls==='order'&&UNKNOWN_AT_KIS.includes(code)){note=`Not confirmed: ${o.action} ${o.quantity} ${o.symbol}: ${words(code)}.`;title='Order not confirmed';}
        else if(cls==='order'){note=refusedNote(o,code,error);title=code==='BROKER_REJECTED'?'Order rejected by KIS':'Order not sent';}
        else{note=`Not sent: ${o.action} ${o.quantity} ${o.symbol}: ${words(code)}; the orders after it in this review were not sent.`;title='Order not sent · batch stopped';}
        this.log(id,'System',title,note);done.set(o,{proposal:error?.proposal??null,order:null,executionNote:note,outcome:{class:cls,code,...(error?.timings?{timings:error.timings}:{})}});
        if(cls!=='order'){stopped={code:code??'UNKNOWN',text:`an earlier order in this review failed (${words(code)})`};feed.missed.push(`${o.action} ${o.symbol} (${code??'unknown error'})`);if(cls==='unknown')failure=error;}}}
    const missed=feed.missed;if(missed.length)this.requestReview('Orders not placed',`${missed.join('; ')}: not placed from this review; decide again.`,seq[0]?.symbol??null);
    const rows=orders.map(o=>({item:o.item??0,symbol:o.symbol,action:o.action,quantity:o.quantity,...done.get(o)}));
    if(failure)throw Object.assign(failure,{batch:rows});
    return rows;
  }
  // Order books for a batch (M-5 (c)), each read once, one order ahead of its send: ahead(k) starts order k's read; price(k,
  // args) prices order k as placementPrice prices one order (same arguments and result). A read retries every 3 seconds
  // for up to a minute from its own request; a book no longer usable when its order is priced (older than the usable age,
  // order-pricing MAX_BOOK_AGE_MS) is read again. An order with no book is listed in missed (one follow-up review).
  bookFeed(symbols,{id}){const P=require('./order-pricing.cjs'),reads=new Map(),missed=[];
    const read=k=>{const p=(async()=>{let why=null;for(let attempt=0;;attempt++){let reply=null;try{reply=await this.orderBook?.(symbols[k]);}catch(error){reply={status:'unavailable',reason:error.message};}
      if(P.usableBook(reply,Date.now(),/:/.test(symbols[k]??'')?'US':'KR'))return {reply};if(!why)why=reply?.reason??(reply?.status==='available'?'stale or one-sided book':'no order book');
      if(attempt>=20)return {reply:null,why};await this.wait(3000);}})();reads.set(k,p);return p;};
    return {missed,ahead:k=>{if(k<symbols.length&&!reads.has(k))read(k);},
      price:async(k,{symbol,side,bound=null,still=()=>true})=>{const market=/:/.test(symbol)?'US':'KR';let r=await (reads.get(k)??read(k)),book=r.reply?P.usableBook(r.reply,Date.now(),market):null;
        if(r.reply&&!book){r=await read(k);book=r.reply?P.usableBook(r.reply,Date.now(),market):null;}
        if(!book||!still()){if(!book){missed.push(`${side} ${symbol} (no order book: ${r.why??'unusable'})`);this.log(id,'System','Order waits for the order book',`${side} ${symbol}: ${r.why??'unusable'}; no usable book within a minute.`);}return null;}
        const t=P.target({side,book,bound,market});this.log(id,'System','Order priced',`${side} ${symbol} at ${t.price}: ${side==='Sell'?'best bid':'best ask'} ${t.best}${t.atBound?`, held at your bound ${bound}`:''} (book read ${new Date(book.retrievedAt).toLocaleTimeString('en-GB',{timeZone:'Asia/Seoul'})} KST).`);return {...t,book};}};
  }
  async placeOrder(d,{id,context,watchScope,revision,base,onProposal,price=null}){
        let execution=base;
        let proposal=null,order=null,executionNote=null,pendingAlready=null,placement=null,bounds=null,checked=null,stopNow=null,lotIssue=null;
        if(context.environment==='kis-combined')execution=/^\d{6}$/.test(d.symbol)?this.live:this.usLive;
        if(context.environment==='local-paper'&&context.paperVersion!==this.paper.account().version)throw new Error('STALE_DECISION');
        const selected=context.environment==='kis-combined'?context.markets.find(row=>row.market===execution.market):context;
        // The buy-back block, before any pricing: an app buy of a stock you sold outside the app is not sent.
        if(d.action==='Buy'&&d.credit!=='cover'&&context.environment!=='local-paper'&&execution){const refused=require('./buyback.cjs').refusalFor(execution,d.symbol,execution.market);if(refused)throw refused;}
        // The breach is read live, as the late, unavailable and uncertain checks below are (M-5 (b)): a reading that arrived
        // during the review (or, with several orders, after an earlier one's fill) counts. Before, it was the value taken
        // when the review started (context.emergency).
        const lossNow=this.emergencyState(),lossBreached=context.environment==='kis-combined'?(lossNow.activeMarkets??[]).includes(execution.market):Boolean(lossNow.active);
        // Whether the limit is reached depends on unresolved valuation (live-engine.cjs lossOf): new buys are restricted
        // as a breach would restrict them, without claiming a loss; a short cover is not new exposure.
        const opening=(()=>{try{return require('./credit-paths.cjs').effectOf({side:d.action,credit:d.credit}).opening;}catch{return d.action==='Buy';}})();
        const creditPath=require('./credit-paths.cjs').pathStatus(d.credit,{approved:this.config.creditProtectionApproved===true,shortsOn:this.shortsOnFor(d.credit,d.symbol,d.loanDate)});
        const lossAmbiguous=!lossBreached&&opening&&context.environment!=='local-paper'&&(this.emergencyState().ambiguousMarkets??[]).includes(execution?.market??context.market??'KR');
        // A daily-loss check that cannot be evaluated (1.5.48 audit, A4) restricts new exposure whatever the loss-limit
        // response: there is no loss to review. Sales and covers are not held back.
        const lossUnavailable=opening&&context.environment!=='local-paper'&&(this.emergencyState().unavailableMarkets??[]).includes(execution?.market??context.market??'KR');
        // A day whose basis was taken late (1.5.48 review round 2): automatic new exposure stays restricted for the day.
        const lossLate=opening&&context.environment!=='local-paper'&&(this.emergencyState().lateMarkets??[]).includes(execution?.market??context.market??'KR');
        if(opening&&lossBreached&&this.config.lossAction!=='review'){executionNote='Guardrail: new buys are blocked after the daily loss limit, and so are new short sales. Recommendation recorded; no order proposal was made.';this.log(id,'System','Guardrail · buys blocked',executionNote);this.trip('buys-blocked',`Blocked a ${d.symbol} buy after the daily loss limit was reached.`);}
        else if(lossLate){executionNote='Guardrail: today\'s opening value could not be read, so whether the daily loss limit was reached before the app could measure is unknown. Automatic new buys stay restricted for the rest of the day; sales are not affected. Recommendation recorded; no order proposal was made.';this.log(id,'System','Guardrail · buys restricted (late daily baseline)',executionNote);}
        // B2: KIS is still settling last night's trades; whatever the loss-limit response, as when it cannot be evaluated.
        else if(opening&&context.environment!=='local-paper'&&(lossNow.waitingMarkets??[]).includes(execution?.market??context.market??'KR')){executionNote='Guardrail: KIS has not finished settling last night\'s trades, so the daily loss cannot be checked yet. New buys wait until it can. No loss is claimed. Recommendation recorded; no order proposal was made.';this.log(id,'System','Guardrail · buys wait (KIS is settling)',executionNote);}
        else if(lossUnavailable){executionNote='Guardrail: the daily loss check cannot be evaluated right now (its data could not be read), so new buys are restricted until it can. No loss is claimed. Recommendation recorded; no order proposal was made.';this.log(id,'System','Guardrail · buys restricted (loss check unavailable)',executionNote);}
        else if(lossAmbiguous&&this.config.lossAction!=='review'){executionNote='Guardrail: whether the daily loss limit is reached depends on values not yet confirmed (an estimated valuation or unresolved money changes), so new buys are restricted as a breach would restrict them. No loss is claimed. Recommendation recorded; no order proposal was made.';this.log(id,'System','Guardrail · buys restricted (loss limit uncertain)',executionNote);}
        // A credit path whose broker fields are not confirmed: the idea is kept as a draft and nothing can be approved or
        // sent (electron/credit-paths.cjs).
        else if(d.credit&&d.credit!=='none'&&!creditPath.executable){executionNote=`Draft only: ${creditPath.reason}. ${creditPath.label??''} No order proposal was made; nothing can be approved or sent on this path.`.replace(/\s+/g,' ');this.log(id,'System','Draft only · credit order',executionNote);}
        else if(d.credit&&d.credit!=='none'&&(context.environment==='local-paper'||execution.market!=='KR')){executionNote='Credit orders (margin buying, short selling) are only available for Korean live accounts. Recommendation recorded; no order proposal was made.';this.log(id,'System','Review only · credit order',executionNote);}
        else if(context.environment!=='local-paper'&&(selected?.executionEnabled===false||!execution.enabled)){executionNote=(execution.market==='US'?'U.S.':'Korea')+' trading session is off. Recommendation recorded; no order proposal or submission was made.';this.log(id,'System','Review only · execution off',executionNote);}
        // The same Buy or Sell already pending while its market is closed: one proposal, reassessed when it opens.
        // A KIS decision for a closed market places nothing: it is kept as a pending decision and reassessed when the market
        // opens (a proposal made now would expire unused, and pricing it would wait for a book that is not there).
        else if(context.environment!=='local-paper'&&!this.marketOpenIn(context)(/:/.test(d.symbol)?'US':'KR')){pendingAlready=this.pending.repeats(watchScope,d,this.marketOpenIn(context));executionNote=`The ${/:/.test(d.symbol)?'U.S.':'Korean'} market is closed: ${d.action} ${d.symbol} is kept as a pending decision${pendingAlready?` (pending since ${new Date(pendingAlready.createdAt).toLocaleTimeString('en-GB',{hour:'2-digit',minute:'2-digit',timeZone:'Asia/Seoul'})} KST)`:''} and reassessed when it opens. No order was placed.`;this.log(id,'System','Pending decision kept',executionNote);}
        // KIS orders are priced from a fresh order book; without one for a minute nothing is placed and a review follows.
        // Restrictions supplied but invalid withhold the order; a stop time or cancel condition is checked again after the
        // price is read (that can take a minute), immediately before the order is proposed and submitted.
        else if(context.environment!=='local-paper'&&(checked=this.executionBounds(d,context.quotes.find(row=>row.symbol===d.symbol)?.price,id)).invalid.length){executionNote=`Execution withheld: ${d.action} ${d.symbol} came with restrictions the app cannot honour (${checked.invalid.join('; ')}). No order was placed; the next review decides again.`;}
        else if(context.environment!=='local-paper'&&(bounds=checked.bounds,stopNow=this.restrictionStop(bounds,Date.now(),{quotes:context.quotes,strict:true}))){executionNote=`Execution withheld: ${d.action} ${d.symbol}: ${stopNow}. No order was placed.`;this.log(id,'System','Execution withheld · restriction',executionNote);}
        else if(context.environment!=='local-paper'&&!(placement=await (price??(args=>this.placementPrice(args)))({symbol:d.symbol,side:d.action,bound:bounds?.bound??null,id,still:()=>!this.disposed&&revision===this.revision&&watchScope===this.watchScope()&&!this.restrictionStop(bounds,Date.now(),{quotes:context.quotes,strict:true})}))){stopNow=this.restrictionStop(bounds,Date.now(),{quotes:context.quotes,strict:true});executionNote=stopNow?`Execution withheld: ${d.action} ${d.symbol}: ${stopNow} while the order book was awaited. No order was placed.`:`No usable order book for ${d.symbol} for a minute; no order was placed. A review decides again.`;if(stopNow)this.log(id,'System','Execution withheld · restriction',executionNote);}
        else if(context.environment!=='local-paper'&&(stopNow=this.restrictionStop(bounds,Date.now(),{quotes:context.quotes,strict:true}))){executionNote=`Execution withheld: ${d.action} ${d.symbol}: ${stopNow} while the order was priced. No order was placed.`;this.log(id,'System','Execution withheld · restriction',executionNote);}
        else if(pendingAlready=this.pending.repeats(watchScope,d,this.marketOpenIn(context))){executionNote=`${d.action} ${d.symbol} has been pending since ${new Date(pendingAlready.createdAt).toLocaleTimeString('en-GB',{hour:'2-digit',minute:'2-digit',timeZone:'Asia/Seoul'})} KST${pendingAlready.proposalId?` (proposal ${pendingAlready.proposalId})`:''}; it is reassessed when its market opens. No new proposal was made.`;this.log(id,'System','Pending decision kept',executionNote);}
        // A closing order larger than what is free in its lot is not proposed (credit-paths.cjs, Stage 3): recorded with the
        // reason, as a decision the review made, not a failed review.
        else if(context.environment!=='local-paper'&&(lotIssue=(()=>{try{const bal=execution.riskBalance??execution.getConnection?.()?.snapshot;if(!bal?.holdings)return null;const credit=d.credit&&d.credit!=='none'?{kind:d.credit,loanDate:d.loanDate||null}:null;
          const r=require('./credit-paths.cjs').remaining(bal,{symbol:d.symbol,side:d.action,credit},execution.orders?.()??[]);return r&&d.quantity>r.available?`${r.available} free in its lot${r.reserved?` (${r.reserved} already in waiting orders)`:''}`:null;}catch(e){return e.message==='NO_SUCH_LOT'?'no lot with that loan date':null;}})())){
          executionNote=`Not proposed: ${d.action} ${d.quantity} ${d.symbol} is more than the shares it can close: ${lotIssue}. No order proposal was made.`;this.log(id,'System','Not proposed · lot',executionNote);}
        else{
        proposal=context.environment!=='local-paper'?execution.propose({...(d.credit&&d.credit!=='none'?{credit:{kind:d.credit,...(d.loanDate?{loanDate:d.loanDate}:{})}}:{}),symbol:d.symbol,side:d.action,quantity:d.quantity,limitPrice:d.credit==='short'?this.shortLimit(d.symbol,placement.price):placement.price}):this.paper.propose({symbol:d.symbol,side:d.action,quantity:d.quantity});
        onProposal?.(proposal);
        // The order carries its bounds for the tracker, saved before it can be submitted.
        // and where it came from (madeBy, order-origin.cjs: a review's order, the first or a further one).
        // The price-alert baseline of a stock this review trades is the price its order was placed at, then its fill
        // (found in live use: a review-time quote well away from the order book started a false price review).
        if(context.environment!=='local-paper'&&proposal?.id&&proposal.status!=='Rejected'&&placement?.price>0)this.reviewTraded?.set(d.symbol,{price:placement.price,id:proposal.id,market:execution.market??(/:/.test(d.symbol)?'US':'KR')});
        if(context.environment!=='local-paper')execution.annotate?.(proposal.id,{madeBy:'review',reviewId:id,...(bounds?{tracking:bounds}:{})});
        this.log(id,'Risk','Proposal result',proposal.reason??'Paper risk checks passed.');
        if(d.action==='Buy'&&(d.credit??'none')==='none'&&d.plan&&context.environment!=='local-paper')this.followPlan(watchScope,d,id,{proposalId:proposal.id,market:execution.market??null,positions:(()=>{try{const bal=execution.riskBalance??execution.getConnection?.()?.snapshot;return Object.fromEntries((bal?.holdings??[]).map(h=>[h.symbol,{quantity:h.quantity}]));}catch{return {};}})(),quotes:context.quotes??[],placedAt:placement?.price??null});
        const autoEligible=this.config.autoSubmit && (context.environment==='local-paper'||execution.autoEnabled!==false) && proposal.status==='Ready' && (context.environment==='kis-combined'?context.markets.find(row=>row.market===execution.market)?.marketSession.open===true:context.marketSession?.open!==false);
        // One daily cap across reviews and conditional orders (1.5.48 audit, A6): the slot is taken before the send and
        // released only when the engine's record shows nothing was sent.
        const orderCap=this.config.maxAutoOrdersPerDay;const slot=autoEligible?this.guardrails.reserveSlot({cap:orderCap,source:'review',ref:id,closing:!opening}):null;
        if(autoEligible&&!slot){executionNote=`Guardrail: the daily limit of ${orderCap} automatic orders is reached. Proposal awaits manual approval.`;this.log(id,'System','Guardrail · order limit',executionNote);this.trip('order-limit',`Daily automatic order limit (${orderCap}) reached; later proposals need approval.`);}
        else if(autoEligible) {const statusOf=()=>{try{return context.environment==='local-paper'?null:execution.orders?.().find(r=>r.id===proposal.id)??null;}catch{return null;}};
          try{order=context.environment!=='local-paper'?await execution.autoSubmit(proposal.id):this.paper.submit(proposal.id);}catch(error){this.settleAutoSlot(slot,statusOf());
            // 2026-11-19 (A(c)): refused before it reached KIS (still Ready, e.g. SESSION_CLOSED or INSUFFICIENT_CAPACITY): the
            // purchase is marked Rejected with its code now, and the stops linked to it close at once, not when it expires.
            if(context.environment!=='local-paper')this.endUnsent(execution,proposal.id,error);
            throw error&&typeof error==='object'?Object.assign(error,{proposal}):error;}
          this.settleAutoSlot(slot,context.environment==='local-paper'?{status:'Filled'}:statusOf()??order);this.log(id,'Tool','Order submission',JSON.stringify(order));
          // M-1a: refused by KIS's request limit before it was sent: nothing is at KIS, trading stays on, and a review
          // decides again once KIS may be asked (on fresh prices and checks), not before.
          // A(b): KIS refused the placement (the send saved it Rejected with BROKER_REJECTED): said so, with KIS's code.
          if(order?.status==='Rejected'&&order.reason==='BROKER_REJECTED'){executionNote=refusedNote(d,'BROKER_REJECTED',order);this.log(id,'System','Order rejected by KIS',executionNote);}
          if(order?.status==='Rejected'&&order.reason==='ORDER_NOT_SENT'){const at=Number.isFinite(order.retryAt)?order.retryAt:Date.now()+60000;
            executionNote=`Not sent: ${order.notSentCause==='ticket-expired'?'the broker check made for':order.notSentCause==='token-expired'?'KIS had ended the app\'s sign-in when the app went to send':'KIS\'s request limit was reached just before'} ${d.action} ${d.quantity} ${d.symbol} ${order.notSentCause==='ticket-expired'?'expired (15 seconds) before it could go out':order.notSentCause==='token-expired'?'(the sign-in is renewed)':'went out'}, so nothing reached KIS. Trading stays on; a review decides again after ${new Date(at).toLocaleTimeString('en-GB',{timeZone:'Asia/Seoul'})} KST.`;
            this.log(id,'System',order.notSentCause==='ticket-expired'?'Order not sent · check expired':order.notSentCause==='token-expired'?'Order not sent · sign-in renewed':'Order not sent · request limit',executionNote);this.requestReview('Order not sent',`${d.action} ${d.symbol} was not sent (${order.notSentCause==='ticket-expired'?'its broker check expired':order.notSentCause==='token-expired'?'KIS had ended the sign-in':'KIS request limit'}); decide again.`,d.symbol,{notBefore:at});}}
        if(proposal?.reason)this.db.prepare('INSERT INTO lessons(id,text) VALUES(?,?)').run(randomUUID(),`Candidate lesson: avoid proposals blocked by ${proposal.reason}. Review freshness, reservations and configured limits before retrying.`);
        if(context.environment!=='local-paper'&&this.config.autoSubmit&&execution.autoEnabled===false){executionNote=(execution.market==='US'?'U.S.':'Korea')+' automatic execution is off. Proposal awaits manual approval.';this.log(id,'System','Approval required',executionNote);}}

        return {proposal,order,executionNote};
  }
  // quiet: no "Order priced" line (a buy re-checking KIS's orderable cash, or the shortfall of open shorts, while a short is open).
  async placementPrice({symbol,side,bound=null,id,still=()=>true,quiet=false}){const P=require('./order-pricing.cjs');const market=/:/.test(symbol)?'US':'KR';let why=null;
    // 21 reads 3 seconds apart: 0, 3, ... 60 seconds.
    for(let attempt=0;;attempt++){let reply=null;try{reply=await this.orderBook?.(symbol);}catch(error){reply={status:'unavailable',reason:error.message};}
      const book=P.usableBook(reply,Date.now(),market);if(book){const t=P.target({side,book,bound,market});if(!quiet)this.log(id,'System','Order priced',`${side} ${symbol} at ${t.price}: ${side==='Sell'?'best bid':'best ask'} ${t.best}${t.atBound?`, held at your bound ${bound}`:''} (book read ${new Date(book.retrievedAt).toLocaleTimeString('en-GB',{timeZone:'Asia/Seoul'})} KST).`);return {...t,book};}
      if(!why){why=reply?.reason??(reply?.status==='available'?'stale or one-sided book':'no order book');this.log(id,'System','Order waits for the order book',`${side} ${symbol}: ${why}. Trying again every 3 seconds for up to a minute.`);}
      if(attempt>=20||!still()){if(still())this.requestReview('Order not placed',`${side} ${symbol} could not be priced for a minute (${why}); decide again.`,symbol);return null;}
      await this.wait(3000);}}
  wait(ms){return new Promise(resolve=>setTimeout(resolve,ms));}
  // The order tracker. Every open app order (not one you took over in KIS, not paused after an unclear reply, not
  // cancelling, regular session, today's) moves to the best bid (a sale) or ask (a purchase) when that is 0.2% or more
  // from its price, held at the agent's bound, with no limit on revisions; it is cancelled when the agent's stop time
  // passes or a cancel condition is met. Every 60 seconds while a market is open, the day's KIS order history (every
  // order, the app's or not) is read and kept.
  // The day's KIS order history (every order, the app's or not), so the flow detector can explain cash moved by orders made
  // outside the app (found in live use). Read every 60 seconds while a market is open; in Korea also every 5 minutes
  // before the open (08:00–09:00 KST) and after the app's session until KIS's last fill of the day (20:00 KST: closing
  // auction, after-close and evening orders), and once after it; once when the app starts on a closed market. When a new
  // day begins while the app runs, yesterday's is read and the missed days are read again (syncMissed: from the flow
  // detector's last reading, so days slept through are covered). KIS's fee figure for those orders is then read
  // (refreshOutsideCharges). A read that fails waits 1, 2, 4 … minutes, at most 3 while the session is open and 30 when
  // it is closed; every read, the day-change one included, is under that wait. These reads run whether or not Order
  // tracking is on (tracking only decides whether open orders are moved).
  async syncHistories(now=Date.now()){if(this.config.scope==='paper')return;const {lateWindow,afterLastFill}=require('./outside-fills.cjs');
    for(const [market,engine] of [['KR',this.live],['US',this.usLive]]){if(!engine)continue;const open=this.sessionOpen(market,now);
      (this.lastOpenAt??={});if(open)this.lastOpenAt[market]=now;const readAt=engine.historyReadAt,h=((this.historyState??={})[market]??={});
      let day=null;try{day=engine.day();}catch{}if(day&&!h.day)h.day=day;const newDay=Boolean(day&&h.day&&h.day!==day);
      // Another account: read at once (not at the next due read), with no wait left from the old one.
      let key=null;try{key=engine.identity();}catch{}if(key&&h.key!==key){if(h.key)(this.lastHistorySync??={})[market]=0;h.key=key;h.failures=0;h.retryAt=0;}
      const late=market==='KR'&&lateWindow(now),final=market==='KR'&&afterLastFill(now)&&!(readAt>=afterLastFill(now));
      // A read not recorded for the known account (made before the account was known; found in live use) is due again.
      const unkeyed=Boolean(key&&engine.historyKey!==key);
      const due=open||late||final||newDay||unkeyed||!Number.isFinite(readAt)||readAt<(this.lastOpenAt[market]??0),gap=open?60000:late?300000:60000;
      // The missed days, until read: tried again whenever due by their own wait (syncMissed: 5 minutes after a failure; no
      // call while the account is not known), also at night after a day change.
      if(engine.missedRead===false&&!due)void Promise.resolve(engine.syncMissed?.(now)).catch(()=>{});
      if(!due||now-((this.lastHistorySync??={})[market]??0)<gap||now<(h.retryAt??0))continue;this.lastHistorySync[market]=now;
      try{if(newDay){await engine.syncHistory(h.day);h.day=day;engine.missedRead=false;}await engine.syncHistory();h.failures=0;h.retryAt=0;}
      catch{h.failures=(h.failures??0)+1;h.retryAt=now+Math.min(open?3:30,2**(h.failures-1))*60000;continue;}
      // Off the tick: the missed days are read one at a time by syncMissed itself.
      void Promise.resolve(engine.syncMissed?.(now)).catch(()=>{});if(market==='KR'){try{await engine.refreshOutsideCharges?.(now);}catch{}}}}
  // The buy-back block's own step (not part of order tracking, so it runs with tracking off and in any session): every open
  // app buy of a stock with a known block (not a cover, not your ticket) is cancelled, retried after 1, 2, 4 … up to 15
  // minutes when the cancel fails, and said as it happened (the shares cancelled, those filled before); a proposal of one,
  // still unsent, is ended. A list that cannot be known cancels nothing (its buys only wait).
  async cancelBlockedBuys(now=Date.now()){if(this.config.scope==='paper')return;const B=require('./buyback.cjs');
    for(const [market,engine] of [['KR',this.live],['US',this.usLive]]){if(!engine)continue;let orders;try{orders=engine.orders();}catch{continue;}
      for(const o of orders){if(!B.appliesTo({side:o.side,credit:o.credit?.kind??null,ticket:o.madeBy==='ticket'}))continue;
        const c=o.buybackCancel;
        // Settled after a cancel: what happened, once.
        if(c&&!c.reported&&['Canceled','Filled','Rejected'].includes(o.status)){const filled=o.filled??0,left=o.quantity-filled;
          this.log(o.id,'System','Buy-back block · order closed',`${o.side} ${o.quantity} ${o.symbol}: ${left>0?`${left} of ${o.quantity} shares were not bought`:'none of it was left to cancel'}${filled?`; ${filled} filled before the cancel`:''}.`);engine.annotate?.(o.id,{buybackCancel:{...c,reported:true}});continue;}
        if(o.status==='Ready'&&o.expiresAt>now){const b=B.check(engine,o.symbol,market);if(b&&!b.unknown){engine.annotate?.(o.id,{expiresAt:now,reason:'BUYBACK_BLOCKED'});this.log(o.id,'System','Proposal ended',`${o.side} ${o.quantity} ${o.symbol}: ended unsent: you sold ${o.symbol} outside the app; the app's own buys of it are blocked until ${b.blockedUntil}.`);}continue;}
        // A cancel whose reply was lost (unconfirmed) waits for KIS's history to settle it; a taken-over order (you revised it in
        // KIS) is tried once on the number KIS now lists (currentBrokerOrderId), then left to you with words.
        if(!['Accepted','Partially filled'].includes(o.status)||!o.brokerOrderId||o.cancelRequestedAt||o.unconfirmed||now<(c?.nextAt??0)||c?.handedToYou)continue;
        const b=B.check(engine,o.symbol,market);if(!b||b.unknown)continue;if(engine.busy)break;const remaining=o.quantity-(o.filled??0),attempts=(c?.attempts??0)+1;
        try{await engine.revise(o.id,{cancel:true,block:true});engine.annotate?.(o.id,{buybackCancel:{attempts,sentAt:now,filledAtSend:o.filled??0}});
          this.log(o.id,'System','Buy-back block · cancel sent',`${o.side} ${o.symbol}: cancel sent for the remaining ${remaining} of ${o.quantity} shares${o.filled?` (${o.filled} filled so far)`:''}: you sold ${o.symbol} outside the app; the app's own buys of it are blocked until ${b.blockedUntil}.`);}
        catch(error){const code=/^[A-Z_]{3,40}$/.test(error?.message??'')?error.message:'CANCEL_FAILED';const handed=Boolean(o.handsOff)||code==='FEATURE_UNAVAILABLE';engine.annotate?.(o.id,{buybackCancel:{attempts,nextAt:now+Math.min(15,2**(attempts-1))*60000,lastError:code,...(handed?{handedToYou:true}:{})}});
          if(handed&&o.handsOff&&code!=='FEATURE_UNAVAILABLE'){this.log(o.id,'System','Buy-back block · cancel it in KIS',`${o.side} ${remaining} ${o.symbol}: you changed this order in KIS and the app could not cancel it (${code}); cancel it in the KIS app. You sold ${o.symbol} outside the app; the app's own buys of it are blocked until ${b.blockedUntil}.`);continue;}
          if(attempts===1||attempts%4===0)this.log(o.id,'System','Buy-back block · cancel failed',`${o.side} ${remaining} ${o.symbol}: the cancel failed (${code})${code==='FEATURE_UNAVAILABLE'?'; this order (an extended-session order) cannot be cancelled by the app: cancel it in the KIS app':`; trying again in ${Math.min(15,2**(attempts-1))} minutes`}. You sold ${o.symbol} outside the app; the app's own buys of it are blocked until ${b.blockedUntil}.`);}}}}
  async trackOrders(now=Date.now()){const P=require('./order-pricing.cjs');await this.syncHistories(now);const active=new Set();
    for(const [market,engine] of [['KR',this.live],['US',this.usLive]]){if(!engine)continue;const open=this.sessionOpen(market,now);
      if(!open)continue;let orders;try{orders=engine.orders();}catch{continue;}
      for(const o of orders){
        if(!['Accepted','Partially filled'].includes(o.status)||!o.brokerOrderId||o.handsOff||o.trackingStopped||o.cancelRequestedAt||o.session&&!/regular/.test(o.session)||o.day!==engine.day())continue;
        if(engine.busy)break;const t=o.tracking??{},remaining=o.quantity-(o.filled??0);
        // A buy the buy-back block cancels is not chased (cancelBlockedBuys does the cancel).
        if(o.side==='Buy'&&o.buybackCancel){if(require('./buyback.cjs').check(engine,o.symbol,market))continue;engine.annotate?.(o.id,{buybackCancel:null});}
        active.add(o.id);
        // A stop time from the app's session end (15:20 in Korea) up to, not including, that day's close would never be
        // reached while orders are tracked (found in live use: an order whose stop time was near the close ran into the closing auction
        // and ended unfilled, uncancelled): it is acted on in the last 90 seconds before the app's end. A stop time at or
        // after the close is left to KIS's own end of the day, as before. A cancel KIS refuses is tried again 15 seconds
        // later, not every tick.
        let stop=this.restrictionStop(t,now);const ends=t.cancelAfter?this.sessionEnds(market,now):null,cancelAt=Date.parse(t.cancelAfter??'');
        if(!stop&&ends&&cancelAt>=ends.appEndAt&&cancelAt<ends.closeAt&&now>=ends.appEndAt-90000)stop=`its stop time ${t.cancelAfter} falls after the app stops tracking orders and before the close, so it is cancelled before then`;
        if(stop){if(now<(o.cancelRetryAt??0))continue;try{await engine.revise(o.id,{cancel:true});this.log(o.id,'System','Order cancelled',`${o.side} ${remaining} ${o.symbol}: ${stop}.`);}
          catch(error){const first=!o.cancelRetryAt;engine.annotate?.(o.id,{cancelRetryAt:now+15000});if(first)await this.trackFailed(engine,o,error,{cancel:true});}continue;}
        // A failed revision is tried again no sooner than 60 seconds later (review of item 5: refused revisions were
        // retried every tick, 181 requests in 10 minutes). There is no cap on how often one order is revised (the user,
        // 2026-12-01: "No cap"). A short's uptick floor raise does not wait on a refused move: it keeps its own 60 seconds
        // after its own refusal (floorRetryAt).
        // Order ticket (2026-12-22): your own order at a fixed price is never moved in price (its stop time, fills and the
        // session end above still apply; the buy-back block never applies to your ticket), a short sale included: no uptick
        // floor raise either (the user, 2026-12-22: "Never move it"). One that follows without a usable bound is held the
        // same way (the engine refuses to make one). Orders with no priceMode (the AI's, conditional ones, and yours placed
        // before this change) are tracked as before.
        const fixed=o.priceMode==='fixed'||o.priceMode==='follow'&&!(Number(t.bound)>0);
        const isShort=o.side==='Sell'&&o.credit?.kind==='short',waiting=now<(o.reviseRetryAt??0);if(fixed||waiting&&!isShort)continue;
        let reply=null;try{reply=await this.orderBook?.(o.symbol);}catch{}const book=P.usableBook(reply,Date.now(),market);if(!book){this.noteTrack(o,'no usable order book; it stays at its price');continue;}
        const target=P.target({side:o.side,book,bound:t.bound??null,market}),current=o.currentPrice??o.limitPrice;
        // Short selling B3c: a short sale's every revised price is at or above the uptick floor read now (short-rules
        // reviseShort): raised when the floor passes it, never moved below it, not repriced on a stale trade or outside the
        // regular session.
        if(isShort){const q=(this.marketQuotes?.()??[]).find(x=>x?.symbol===o.symbol);const r=require('./short-rules.cjs').reviseShort({current,target:target.price,session:this.krShortSession(now),last:q?.price,lastAt:require('./armed-quotes.cjs').quoteTime(q),now});
          if(r.price==null){if(r.why)this.noteTrack(o,r.why);continue;}const raise=r.why==='raised to the uptick floor';if(raise?now<(o.floorRetryAt??0):waiting)continue;if(!raise&&!P.shouldRevise(current,r.price))continue;
          try{await engine.revise(o.id,{price:r.price});this.log(o.id,'System','Order revised',`${o.side} ${remaining} ${o.symbol} (short sale): ${current} → ${r.price}${r.why?` (${r.why})`:''}.`);}catch(error){await this.trackFailed(engine,o,error,{now,retryKey:raise?'floorRetryAt':'reviseRetryAt'});}continue;}
        // The 0.2% step keeps an order from chasing every tick. But a purchase below the ask, or a sale above the bid,
        // cannot fill where it is: a minute after it became so it moves to the target of that moment, however small the
        // step, at most once a minute, never past the bound (found in live use: a 0.007% gap on a high-priced ETF kept a buy
        // below the ask all day; the review of item 5: a flickering ask must not restart the wait).
        const stranded=o.side==='Sell'?current>target.best&&target.price<current:current<target.best&&target.price>current;
        this.strandedSince??=new Map();if(!stranded)this.strandedSince.delete(o.id);else if(!this.strandedSince.has(o.id))this.strandedSince.set(o.id,now);
        const waited=stranded&&now-this.strandedSince.get(o.id)>=60000;
        if(!waited&&!P.shouldRevise(current,target.price)){if(target.atBound&&current===target.price)this.noteTrack(o,`held at your bound ${t.bound} (${o.side==='Sell'?'best bid':'best ask'} ${target.best})`);continue;}
        try{await engine.revise(o.id,{price:target.price});if(stranded)this.strandedSince.set(o.id,now);this.log(o.id,'System','Order revised',`${o.side} ${remaining} ${o.symbol}: ${current} → ${target.price} (${o.side==='Sell'?'best bid':'best ask'} ${target.best}${target.atBound?`, held at your bound ${t.bound}`:''}).`);}
        catch(error){await this.trackFailed(engine,o,error,{now});}}}
    // An order no longer tracked (filled, cancelled, ended, another day) leaves the stranded clock (review of item 5).
    if(this.strandedSince)for(const id of [...this.strandedSince.keys()])if(!active.has(id))this.strandedSince.delete(id);}
  // A refused revision usually means the order just filled or closed: its status is read now. An unclear reply pauses
  // the order until history shows what happened (electron/live-engine.cjs). Another order being sent just waits.
  // A failed price revision (not a cancel, not another order being sent, not an unclear reply, which pauses the order) is
  // counted (failedRevisions) and waits 60 seconds before the next try; its reason is said at the first failure only
  // (review of item 5). A cancel's reason is said once by the caller's first failure.
  async trackFailed(engine,o,error,{now=Date.now(),cancel=false,retryKey='reviseRetryAt'}={}){const code=/^[A-Z_]{3,40}$/.test(error?.message)?error.message:'REVISE_FAILED';if(code==='KIS_ORDER_BUSY')return;
    if(!cancel&&code!=='ORDER_UNCERTAIN'){const failed=(o.failedRevisions??0)+1;engine.annotate?.(o.id,{failedRevisions:failed,[retryKey]:now+60000});if(failed>1){if(code==='BROKER_REJECTED')try{await engine.reconcile();}catch{}return;}}
    if(code==='DAILY_LOSS_RESTRICTED'){this.noteTrack(o,'the daily loss check cannot clear a higher price right now (unavailable, or today\'s opening value was not read); it stays at its price');return;}
    if(code==='APPROVAL_REQUIRED'){this.noteTrack(o,'a higher price now needs your approval under the product rules; it stays at its price');return;}
    // M-1.5a: KIS's request limit refused the change before it was sent: nothing changed at KIS; tried again later.
    if(code==='TOKEN_EXPIRED'){this.noteTrack(o,'KIS had ended the app\'s sign-in before the change was sent; nothing changed at KIS, the sign-in is renewed and it is tried again');return;}
    if(code==='ORDER_NOT_SENT'||code==='RATE_LIMITED'&&error?.notSent===true){this.noteTrack(o,'KIS\'s request limit was reached before the change was sent; nothing changed at KIS, and it is tried again');return;}
    if(code==='SESSION_CLOSED'||code==='FEATURE_UNAVAILABLE'){this.noteTrack(o,code==='SESSION_CLOSED'?'KIS revises it only in the regular session; it stays at its price':'this session cannot be revised; it stays at its price');return;}
    this.log(o.id,'System','Order not revised',`${o.side} ${o.symbol}: ${code==='ORDER_UNCERTAIN'?'KIS did not confirm the change; the order waits until its history shows what happened':code==='BROKER_REJECTED'?'KIS refused the change (it may have just filled); checking its status':code}.`);
    if(code==='BROKER_REJECTED')try{await engine.reconcile();}catch{}}
  // Notes about a tracked order, each logged at most once every 5 minutes.
  noteTrack(o,text){const key=o.id+'|'+text,now=Date.now();this.trackNotes??=new Map();if(now-(this.trackNotes.get(key)??-Infinity)<300000)return;this.trackNotes.set(key,now);this.log(o.id,'System','Order tracking',`${o.side} ${o.symbol}: ${text}.`);}
  // The agent's execution restrictions for an order (decision.execution), checked before use: a bound within 50% of the
  // price, a stop time within the next 7 days, cancel conditions the formula engine accepts (at most 5). No restriction
  // supplied is not the same as one supplied but invalid: an invalid one withholds the order (it is never dropped and the
  // rest carried out). Returns {bounds: {bound?, cancelAfter?, cancelIf?} or null, invalid: [what failed]}.
  // Review of 8ef1be1, P1: a Sell whose stop time had passed lost the restriction and was submitted at the bid.
  executionBounds(decision,price,id,now=Date.now()){const e=decision?.execution;if(!e)return {bounds:null,invalid:[]};const out={},invalid=[...(e.invalid??[])];
    if(e.bound!=null){if(e.bound>0&&price>0&&Math.abs(e.bound/price-1)<=0.5)out.bound=e.bound;else invalid.push(price>0?`bound ${e.bound} (more than 50% from ${price})`:`bound ${e.bound} (no current price to check it against)`);}
    if(e.cancelAfter){const t=Date.parse(e.cancelAfter);if(t>now&&t<=now+7*86400000)out.cancelAfter=new Date(t).toISOString();else invalid.push(`cancelAfter ${e.cancelAfter} (${Number.isFinite(t)?t<=now?'already passed':'more than 7 days ahead':'not a time'})`);}
    if(e.cancelIf?.length){try{out.cancelIf=require('./formula.cjs').readConditions(e.cancelIf,5).conditions.map(({ast,...c})=>c);}catch(error){invalid.push(`cancelIf (${error.code??'invalid'})`);}}
    if(invalid.length)this.log(id,'System','Execution withheld · invalid restrictions',`${decision.action} ${decision.symbol}: ${invalid.join('; ')}. No order is placed.`);return {bounds:Object.keys(out).length?out:null,invalid};}
  // Why an order's restrictions stop it now: its stop time passed, or a cancel condition is met. Checked before an order
  // is proposed (after its price is read, which can take a minute) and by the tracker for open orders. quotes: the
  // review's own quotes, preferred to the live ones. strict (before placing): a condition that cannot be evaluated (no
  // price or history for it) stops the order too, since the app could not honour it.
  // The review's quotes are only a fallback: they were read when it started, and a review can run for minutes, so a
  // condition met since then is judged on the fresh live price.
  restrictionStop(t,now=Date.now(),{quotes=[],strict=false}={}){if(!t)return null;if(t.cancelAfter&&Date.parse(t.cancelAfter)<=now)return `its stop time ${t.cancelAfter} passed`;
    if(t.cancelIf?.length){const snap=this.formulaData(quotes),live=this.liveQuotes().filter(q=>!q.stale&&Number.isFinite(q.price));
      const data={...snap,price:sym=>live.find(q=>q.symbol===sym)?.price??snap.price(sym),previousClose:sym=>live.find(q=>q.symbol===sym)?.previousClose??snap.previousClose(sym)};
      const c=require('./formula.cjs').checkConditions(t.cancelIf,'any',data);if(c.met)return 'a cancel condition was met: '+c.results.filter(r=>r.met).map(r=>`${r.expr} ${r.op} ${r.value} (now ${r.actual})`).join(', ');
      const unknown=c.results.filter(r=>r.error);if(strict&&unknown.length)return 'a cancel condition cannot be checked now: '+unknown.map(r=>`${r.expr} (${r.error})`).join(', ');}return null;}
  // A review the app asks for itself (an order that could not be priced); it starts when nothing else runs.
  // At most one per symbol every 15 minutes, so a book that stays unreadable cannot start a review a minute.
  requestReview(trigger,reason,symbol=null,{notBefore=null}={}){const now=Date.now();this.requested??=new Map();if(symbol&&now-(this.requested.get(symbol)??-Infinity)<15*60000)return false;if(symbol)this.requested.set(symbol,now);this.reviewRequested={trigger,reason,at:now,...(Number.isFinite(notBefore)?{notBefore}:{})};return true;}
  // An open app order as the agents see it: its price now and how it got there, its bounds, and whether the app still
  // moves it (not when you took it over in KIS, or while it is paused after an unclear reply).
  // An order at a fixed price (your ticket, part 1 review 1) is not tracked: the AI reads tracked:false and the plain fact.
  // Orders with no priceMode give the same view as before.
  openOrderView(o){const fixed=o.priceMode==='fixed'||o.priceMode==='follow'&&!(Number(o.tracking?.bound)>0);const tracked=!fixed&&this.config.orderTracking!==false&&!o.handsOff&&!o.trackingStopped&&!o.cancelRequestedAt;
    return {symbol:o.symbol,side:o.side,quantity:o.quantity,filled:o.filled??0,status:o.status,...(o.limitPrice!=null?{placedAt:o.limitPrice,price:o.currentPrice??o.limitPrice}:{}),revisions:(o.revisions??[]).filter(r=>!r.cancel).length,
      ...(o.tracking?{bounds:o.tracking}:{}),tracked,...(o.handsOff?{takenOverByUser:true}:{}),...(o.trackingStopped?{paused:o.trackingStopped.reason}:{}),...(o.cancelRequestedAt?{cancelling:true}:{}),...(fixed?{fixedPrice:'fixed price: the app does not move it'}:{})};}
  // One-off events (a level reached or crossed, an agent trigger met, a filing, an order update) whose review made no decision are put
  // back, so a review that never decided does not use them up (electron/size-retry.cjs eventItems). They are held
  // (heldEvents) without rebuilding a review, then fire again. The selective alerts' own record is touched only when
  // they are the rule in force ('on'); in 'observe' it stays independent.
  restoreEvents(scope,evidence){for(const e of require('./size-retry.cjs').eventItems(evidence)){try{
    if(e.type==='agent')this.desk.reopenTrigger(scope,e.id);else if(e.type==='news')this.newsEvents.unmark([e.id]);
    else if(e.type==='order'){const o=this.config.orderUpdateReviews===true?this.orderTaken?.get(e.id):null;if(o){this.orderQueue??={scope:this.config.scope,orders:new Map()};if(!this.orderQueue.orders.has(e.id))this.orderQueue.orders.set(e.id,o);}}else{this.watches.unfire(scope,e.symbol,e.revision);if(e.revision&&this.config.watchlistAlerts==='on')this.watchAlerts.restore(e.revision);if(e.revision&&(this.config.notHeldPriceReviews??'default')!=='default')this.entryLevels.restore(e.revision);}}catch{}}}
  // Events held in this scope: those a size failure already had, until it clears, and those kept after any other
  // failure, until their retry time (EVENT_RETRY_MS).
  // Q7 (fix R2): the console line for order updates that start a review. An order kept after a review that decided
  // nothing comes back as a retry with the time it was first announced, never as a new event.
  orderUpdateLine(list,t=Date.now()){const fresh=list.filter(o=>!o.announcedAt),again=list.filter(o=>o.announcedAt);for(const o of fresh)o.announcedAt=t;
    const line=o=>`${o.status}: ${o.side} ${o.symbol}, ${o.filled??0}/${o.quantity} shares`,hm=x=>new Date(x).toLocaleTimeString('en-GB',{hour:'2-digit',minute:'2-digit',timeZone:'Asia/Seoul'});
    return {title:fresh.length?'Order update':'Order update · retry',body:[fresh.length?fresh.map(line).join('; ')+'.':'',again.length?`Retrying the review for: ${again.map(o=>`${line(o)} (update at ${hm(o.announcedAt)} KST)`).join('; ')}.`:''].filter(Boolean).join(' ')+' A review starts now.'};}
  // Holds events in this scope until a time (kept with any still held): EVENT_RETRY_MS after a failure, or the end of a
  // provider wait (fix R2), whichever is later.
  holdEvents(scope,keys,until,now=Date.now()){const before=this.eventHold?.scope===scope&&now<this.eventHold.until?this.eventHold:null;this.eventHold={scope,keys:new Set([...(before?.keys??[]),...keys]),until:Math.max(until,before?.until??0)};}
  heldEvents(scope,now=Date.now()){const f=this.failedInput,h=this.eventHold;return new Set([...(f?.scope===scope?f.eventKeys??[]:[]),...(h?.scope===scope&&now<h.until?h.keys:[])]);}
  // The installed app version (a size failure is tried again after an update).
  appVersion(){try{return require('../package.json').version;}catch{return null;}}
  // A size failure's record on this computer (electron/context-failures.cjs): the input that was not sent, its sizes and
  // versions. Never fails the review path; the log names the record.
  saveSizeFailure(id,error,{report=null,steps=[],input}){try{const r=this.contextFailures.save({code:error.message,stage:error.detail?.stage??null,reviewId:id,appVersion:this.appVersion(),schema:require('./review-context.cjs').SCHEMA,report,steps,input});error.failureRecord=r.id;
    this.log(id,'System','Size failure saved',`${error.message}${error.detail?.stage?` at ${error.detail.stage}`:''}: record ${r.id} on this computer${r.count>1?` (the same failure ${r.count} times)`:''}${r.inputKept?', with the input that was not sent':'; the input was too large to keep, its sizes are'}. Nothing was uploaded.`);}catch{}}
  // Whether a market's session was open in a review's context.
  marketOpenIn(context){return market=>context.environment==='kis-combined'?context.markets?.find(row=>row.market===market)?.marketSession?.open===true:context.marketSession?.open!==false;}
  // Company research for a live review, held back by an open wait on its symbol (electron/waits.cjs): answered with the
  // wait while the review gate is on, logged as what would be held while it observes. Your own requests, emergencies
  // and anything the gate saw change about the symbol read as usual.
  // Each reply's sections are noted for the review (waits.outcomes), so a wait can hold exactly what was unavailable. A
  // request with some sections held reads the others and says which were skipped and why.
  researchFor({watchScope,trigger,emergency,gate,gateMode,id}){const note=(args,r)=>{try{const found=require('./waits.cjs').outcomes(args,r,{ttl:require('./research-service.cjs').sourceTtl});const seen=(this.researchSeen??=new Map());if(!seen.has(id))seen.set(id,[]);seen.get(id).push(...found);this.waits.available(watchScope,found);}catch{}return r;};
    // Research suppression (audit 2026-11-04, Stage 4) is its own setting: on, research the tools confirmed unavailable is
    // held whatever the review gate does; a filing or important news about the symbol since a block began releases it.
    const suppress=this.config.researchSuppression==='on';const changedSince=(symbol,t)=>{try{return this.newsEvents.list(300).some(e=>(e.symbols??[]).includes(symbol)&&(e.kind==='disclosure'||e.importance==='high')&&e.firstSeenAt>t);}catch{return false;}};
    return async args=>{
    // Without a gate result (it failed) nothing could override a wait, so nothing is held unless suppression is on.
    const held=(suppress||gateMode!=='off'&&gate)&&!emergency&&!['User request','Emergency loss response'].includes(trigger)?this.waits.guard(watchScope,args?.symbol,{sections:args?.sections,overridden:new Set(gate?.changedSymbols??[]),isOpen:m=>this.sessionOpen(m),changedSince}):null;
    if(held){const what=held.reason==='market_closed'?`market closed until it opens`:held.held.map(h=>`${h.section} (${h.unavailable}) until ${h.until}`).join(', ');
      if(gateMode==='on'||suppress){this.log(id,'System','Research waits',`${held.symbol}: ${what}${held.status==='partial'?`; reading ${held.read.join(', ')}`:''}.`);if(held.status!=='partial')return held;
        const r=note(args,await this.discovery.research({...args,sections:held.read}));return r&&typeof r==='object'?{...r,skippedSections:held.held.map(({section,unavailable,until})=>({section,unavailable,until})),skippedNote:held.note,releasedBy:held.releasedBy}:r;}
      this.log(id,'System','Research would wait',`${held.symbol}: ${what}; the review gate is observing, so it is read.`);}
    return note(args,await this.discovery.research(args));};}
  // The review gate for the settings page: its mode and what it found over the last 7 days.
  reviewGateState(){let summary=null;try{summary=this.stateCached('gateSummary',()=>this.reviewGate.summary(Date.now()-7*86400000));}catch{}return {mode:this.config.reviewGate??'off',summary};}
  // The selective alert rules for the settings page: thresholds and what observation found over the last 7 days.
  // The completed reviews since a time and the symbols each assessed (triggered by, gave a verdict on or held); reviews
  // saved before Stage 5 give their verdicts and decision symbol only. Returns assessed(symbol, from, to) for episodes.
  assessedLookup(since){const list=this.db.prepare("SELECT payload FROM reviews WHERE json_extract(payload,'$.timestamp')>=? ORDER BY json_extract(payload,'$.timestamp')").all(since).map(r=>JSON.parse(r.payload))
      .map(r=>({t:r.timestamp,symbols:new Set(r.assessed??[...(r.decision?.planVerdicts??[]).map(v=>v.symbol),r.decision?.symbol].filter(Boolean))}));
    return (symbol,from,to)=>list.find(r=>r.t>from&&r.t<=to&&r.symbols.has(symbol))?.t??null;}
  watchlistAlertsState(){const T=this.config.eventTolerancePct;let summary=null;try{summary=this.stateCached('alertSummary',()=>{const since=Date.now()-7*86400000;return this.alertObservations.summary(since,{assessed:this.assessedLookup(since)});});}catch{}
    let trial=null;try{trial=this.alertTrial.report();}catch{}
    return {mode:this.config.watchlistAlerts,holdingPct:T,watchlistPct:this.config.watchlistMovePct??2*T,summary,trial};}
  // How each watchlist symbol is monitored under the rule in force: a holding, an entry level the AI set, or watching.
  monitoring(){const scope=this.watchScope();if(!scope)return null;const notHeld=this.config.notHeldPriceReviews??'default';const held=notHeld==='default'?new Set(heldSymbols(this.brokerPositions())):this.heldNow();const watches=this.watches.list(scope);
    const T=this.config.eventTolerancePct,mode=this.config.watchlistAlerts,W=mode==='on'?this.config.watchlistMovePct??2*T:T;
    return {mode,holdingPct:T,watchlistPct:W,symbols:Object.fromEntries((this.discovery?.list?.()??[]).map(e=>{const w=watches.find(x=>x.symbol===e.symbol);
      return [e.symbol,held.has(e.symbol)?{kind:'holding',pct:w?.percent??T}:notHeld==='never'?{kind:'off'}:w?.price!=null&&!w.priceFired?{kind:'entry-level',price:w.price,direction:w.direction}:notHeld==='levels'?{kind:'off'}:{kind:'watching',pct:w?.percent??W}];}))};}
  // The price review to start, if any: the one rule for every quoted symbol (watchlistAlerts 'off'), or the selective
  // rules of electron/watch-alerts.cjs ('on'). 'observe' keeps the one rule and logs what the selective rules would do:
  // both read the watches as they were before this check, and the selective rules keep their own record of fired
  // levels, so the rule in force marking a level fired does not hide it from them.
  // skipLevels: level events held while a size failure stands (electron/size-retry.cjs); they apply to the rule in force
  // only, so observation records what its rules would do whatever happened to live reviews.
  priceTrigger(scope,quotes,now=Date.now(),{skipLevels=new Set()}={}){
    // Item 11: off the default, "Price reviews for stocks you don't hold" (priceTriggerNotHeld); the path below is today's.
    {const notHeld=this.config.notHeldPriceReviews??'default';if(notHeld!=='default')return this.priceTriggerNotHeld(scope,quotes,now,skipLevels,notHeld);}
    // The watchlist alert trial (electron/alert-trial.cjs) runs the selective rules as 'on' and the current rule in shadow.
    const trial=this.trialRunning();const mode=trial?'on':this.config.watchlistAlerts??'off';const watches=this.watches.list(scope);const current=mode==='on'?null:this.watches.detect(scope,quotes,this.lastPrices,this.config.eventTolerancePct,now,skipLevels);
    if(current?.kind==='price')this.watches.fired(scope,current.symbol);if(mode==='off')return current;
    const fresh=quotes.filter(q=>{const t=q.timestamp??q.retrievedAt;return !q.stale&&q.price>0&&Number.isFinite(t)&&t<=now+1000&&now-t<=90000&&this.sessionOpen(/:/.test(q.symbol)?'US':'KR',now);}).map(q=>({...q,timestamp:q.timestamp??q.retrievedAt}));
    const held=new Set(heldSymbols(this.brokerPositions()));const tolerance=this.config.eventTolerancePct;
    const shadow=trial?this.watches.detect(scope,quotes,this.lastPrices,tolerance,now,skipLevels):null;
    let checked;try{checked=this.watchAlerts.check({quotes:fresh,held,baselines:this.lastPrices,watches,tolerance,wide:this.config.watchlistMovePct??2*tolerance,now,ownFired:mode==='observe',skipLevels:mode==='on'?skipLevels:new Set()});}
    catch(error){if(!trial)throw error;this.endTrial('check-error');return shadow;}const {trigger,deliver}=checked;
    if(mode==='observe'){deliver();try{this.alertObservations.record(now,{current,proposed:trigger,held,scope});}catch{}return current;}
    for(const symbol of deliver())this.watches.fired(scope,symbol);
    // Shadow: what the current rule would have done, read before the selective rules mark levels fired and never acted on.
    if(trial){try{this.alertObservations.record(now,{current:shadow,proposed:trigger,held,scope,mode:'trial'});}catch{this.endTrial('shadow-log');}this.lastShadow={at:now,fired:Boolean(shadow)};this.alertTrial.check({now,shadow,proposed:trigger,held,quotes:fresh,watches});}
    return trigger;}
  // Item 11 (artifacts/reviews/2026-11-17-not-held-price-reviews/design-note.md, cleared): 'levels' or 'never'. Holdings
  // keep the rules of the "Watchlist alerts" mode; a stock not held starts a price review only by crossing a level the AI
  // set on it ('levels', the crossing rule in every mode) or not at all ('never'). Under Off and Observe the rule in force
  // sees the held quotes only (detect returns its first match, so a stock not held must not hide a holding), then the
  // entry-level tracker checks the stocks not held (under 'never' it only keeps each level's side). Observe still logs
  // both rules unfiltered, with the setting. No trial runs with this setting (setConfig).
  heldNow(){return new Set(heldSymbols(this.config.scope==='paper'?this.paper.getState().account.positions:this.brokerPositions()));}
  priceTriggerNotHeld(scope,quotes,now,skipLevels,notHeld){
    const mode=this.config.watchlistAlerts??'off',watches=this.watches.list(scope),tolerance=this.config.eventTolerancePct,held=this.heldNow(),rule=notHeld==='levels'?'levels':'none',wide=this.config.watchlistMovePct??2*tolerance;
    const fresh=quotes.filter(q=>{const t=q.timestamp??q.retrievedAt;return !q.stale&&q.price>0&&Number.isFinite(t)&&t<=now+1000&&now-t<=90000&&this.sessionOpen(/:/.test(q.symbol)?'US':'KR',now);}).map(q=>({...q,timestamp:q.timestamp??q.retrievedAt}));
    if(mode==='on'){const {trigger,deliver}=this.watchAlerts.check({quotes:fresh,held,baselines:this.lastPrices,watches,tolerance,wide,now,skipLevels,notHeld:rule});for(const symbol of deliver())this.watches.fired(scope,symbol);return trigger;}
    let trigger=this.watches.detect(scope,quotes.filter(q=>held.has(q.symbol)),this.lastPrices,tolerance,now,skipLevels);
    const entry=this.entryLevels.check({quotes:fresh.filter(q=>!held.has(q.symbol)),held:new Set(),baselines:this.lastPrices,watches,tolerance,wide,now,skipLevels,notHeld:rule});
    if(trigger?.kind==='price')this.watches.fired(scope,trigger.symbol);else if(!trigger&&entry.trigger){trigger=entry.trigger;for(const symbol of entry.deliver())this.watches.fired(scope,symbol);}
    if(mode==='observe'){const current=this.watches.detect(scope,quotes,this.lastPrices,tolerance,now,skipLevels);const checked=this.watchAlerts.check({quotes:fresh,held,baselines:this.lastPrices,watches,tolerance,wide,now,ownFired:true});checked.deliver();
      try{this.alertObservations.record(now,{current,proposed:checked.trigger,held,scope,notHeld});}catch{}}
    return trigger;}
  trialRunning(){return this.config.alertTrial==='on'&&Boolean(this.alertTrial?.current());}
  // Which price-alert rules were in force (audit 2026-11-04, Stage 5), saved on gate, schedule and review records so the
  // trial's effect on review timing is never read as review-gate or schedule performance.
  alertTag(){const trial=this.trialRunning()?this.alertTrial.current():null;return {mode:trial?'trial':this.config.watchlistAlerts??'off',rules:require('./watch-alerts.cjs').RULES_VERSION,...(trial?{trialId:trial.id}:{}),...((this.config.notHeldPriceReviews??'default')!=='default'?{notHeld:this.config.notHeldPriceReviews}:{})};}
  // Ends the trial: the setting goes back to off (price reviews from the current rule), with the reason logged and sent.
  endTrial(reason,detail=null){const t=this.alertTrial.end(reason,detail);this.config={...this.config,alertTrial:'off'};this.saveConfig();this.revision=(this.revision??0)+1;
    const why=reason==='completed'?`Completed: ${detail??''}`:`Rolled back: ${detail??require('./alert-trial.cjs').ROLLBACK[reason]??reason}`;this.log(randomUUID(),'System','Watchlist alert trial ended',`${why} Price reviews come from the current rule again.`);try{this.notify?.('alert-trial-'+(t?.id??reason),`Watchlist alert trial ended. ${why}`);}catch{}return t;}
  // Today's change of each holding whose market has a session open and whose quote is fresh: [{symbol, changePct}].
  // Korean quotes carry it; U.S. ones are measured against the previous close, from the quote or the daily closes.
  heldMoves(context){const quotes=context.quotes??[];const data=this.formulaData(quotes);
    return heldSymbols(context.positions).flatMap(symbol=>{const us=/:/.test(symbol);const q=quotes.find(x=>x.symbol===symbol);if(!(q?.price>0)||q.stale||!this.sessionOpen(us?'US':'KR'))return [];
      let pct=Number.isFinite(q.changePct)?q.changePct:null;
      if(pct==null){const today=new Intl.DateTimeFormat('en-CA',{timeZone:us?'America/New_York':'Asia/Seoul'}).format(new Date());const prev=data.previousClose(symbol)??(data.closes(symbol)??[]).filter(c=>c.date<today).at(-1)?.close;if(prev>0)pct=(q.price/prev-1)*100;}
      return Number.isFinite(pct)?[{symbol,changePct:Math.round(pct*100)/100}]:[];});}
  // Carried scout targets that newer evidence contradicts (scout.staleCarried), from this account's recent trading
  // reviews, the latest prices and the daily closes.
  staleCarried(targets,quotes=[]){if(!targets?.some(t=>t.carriedFrom))return [];const data=this.formulaData(quotes);const key=this.accountTag()?.key;
    const reviews=this.db.prepare('SELECT payload FROM reviews ORDER BY rowid DESC LIMIT 80').all().map(r=>JSON.parse(r.payload)).filter(r=>r.scope===this.config.scope&&r.account?.key===key);
    return require('./scout.cjs').staleCarried(targets,{reviews,price:data.price,movePct:2*(this.config.eventTolerancePct??3)});}
  // Each target the scout wrote in this run keeps the price it was written at, the baseline for a later move; carried
  // targets keep theirs.
  // A carried target's facts (scout.carriedFacts): the price from the same data the review's prices come from, and the
  // regular sessions started since it was set, from the app's session calendar with the closed days it knows.
  carriedFacts(t,quotes=[]){const S=require('./scout.cjs');const data=this.formulaData(quotes);let closed=new Set();try{closed=new Set([...(this.closedDays??[]),...(this.officialClosedDays?.()??[])]);}catch{}
    return S.carriedFacts(t,{price:s=>data.price(s),sessionsSince:(market,since)=>S.sessionsStarted(market,since,Date.now(),closed)});}
  priceTargets(plan,now=Date.now()){const data=this.formulaData();return {...plan,targets:plan.targets.map(t=>{if(t.carriedFrom)return t;const p=data.price(t.symbol);return p>0?{...t,priceWhenSet:p,priceWhenSetAt:now}:t;})};}
  async warmSeries(symbols){for(const sym of symbols.slice(0,6))try{await this.series?.ensure(sym);}catch{}}
  // A review's scripts (S4): one time budget for all of them (warm-up included; REVIEW_SCRIPTS.ms), after which a script
  // is answered "this review spent its script time"; a script cut off by it is cancelled (no further pass or live read).
  // A complete, successful answer of a script without live() is reused for the same text (nothing stopped or in error,
  // no stock without history, stale, not computable or without a live price, and no daily read still running).
  // Before a script that reads daily history, the daily history of the review stocks it names is read when the nightly
  // store is not current for them: every stock named by its code (codes in upper case), at most warmNamed a script; for a
  // universe all the review's stocks, at most warmMax a review; each stock once, within warmMs a script. A dry run reads
  // nothing.
  reviewScreens({screenRun,allowed,dryRun=false,clock=Date.now,budget=Automation.REVIEW_SCRIPTS}){const B=budget;const FS=require('./formula-script.cjs'),SR=require('./screen-run.cjs');
    const mine=new Set(allowed);const warmed=new Set();const cache=new Map();let spent=0,byUniverse=0,reading=0;
    const timeUp=()=>Object.assign(new Error('REVIEW_SCRIPT_TIME'),{code:'REVIEW_SCRIPT_TIME',words:`this review spent its script time (${Math.round(B.ms/1000)} seconds)`});
    const within=(p,ms,onTimeout=null)=>new Promise((resolve,reject)=>{const t=setTimeout(()=>{try{onTimeout?.();}catch{}reject(timeUp());},Math.max(0,ms));t.unref?.();p.then(v=>{clearTimeout(t);resolve(v);},e=>{clearTimeout(t);reject(e);});});
    const current=s=>{try{const H=require('./history-store.cjs');const sc=this.screens;if(!sc?.store)return false;const day=H.asOfDay(H.marketOf(s),clock(),sc.closedDays?.()??new Set());const n=sc.store.progress(s)?.newest;return Boolean(day&&n&&n>=day);}catch{return false;}};
    const codes=text=>[...new Set([...text.matchAll(/"(\d{6}|(?:NASD|NYSE|AMEX):[A-Z][A-Z0-9.-]{0,14})"/gi)].map(m=>m[1].toUpperCase()))].filter(s=>mine.has(s));
    const needs=text=>{if(dryRun||!B.history.test(text))return {named:[],all:[]};const fresh=s=>!warmed.has(s)&&!current(s);
      const named=codes(text).filter(fresh).slice(0,B.warmNamed);const all=/\buniverse\s*\(/i.test(text)?[...mine].filter(s=>fresh(s)&&!named.includes(s)).slice(0,Math.max(0,B.warmMax-byUniverse)):[];return {named,all};};
    // A read that outlives its script's time goes on in the background (it cannot be cancelled); answers wait for it.
    const ensure=s=>{reading++;return Promise.resolve().then(()=>this.series?.ensure(s)).finally(()=>{reading--;});};
    const warm=async(symbols,until)=>{let done=true;for(const s of symbols){if(clock()>=until){done=false;break;}warmed.add(s);try{await within(ensure(s),until-clock());}catch{done=false;break;}}return done;};
    const complete=r=>Boolean(r&&typeof r==='object'&&!r.stopped&&r.status!=='error'&&(Array.isArray(r.coverage)?r.coverage:[]).every(c=>!(c?.noHistory>0||c?.stale>0||c?.errors>0||c?.noLive>0)));
    return async text=>{let key=null;try{if(!SR.usesLive(FS.parseScript(text)))key=text;}catch{key=text;}
      if(key!==null&&cache.has(key))return cache.get(key);
      if(spent>=B.ms)throw timeUp();const start=clock();
      try{const {named,all}=needs(text);byUniverse+=all.length;let warmDone=true;
        if(named.length||all.length)warmDone=await warm([...named,...all],start+Math.min(B.warmMs,B.ms-spent));
        const left=B.ms-spent-(clock()-start);if(left<=0)throw timeUp();let cut=false;
        const r=await within(screenRun(text,{cancelled:()=>cut}),left,()=>{cut=true;});
        if(key!==null&&warmDone&&reading===0&&complete(r))cache.set(key,r);return r;}
      finally{spent+=clock()-start;}};}
  // The desk tools a review may call; every write checks that the account and settings are unchanged.
  // Why a Buy of a leveraged or inverse product may not open now (fact check X2), or null: the AI may consider these
  // products only with the switch on and broker eligibility confirmed. Sells (closing or protecting) are never refused here.
  // A failure to classify leaves the Buy alone (standard Buys must not be blocked); once the product is known to be
  // leveraged or inverse, a failure to read the setting refuses it.
  leveragedEntryRefusal(engine,symbol,side){if(side!=='Buy')return null;const ex=engine?.exposure;if(!ex)return null;let product;try{product=ex.classify(symbol);}catch{return null;}if(!product||product.kind==='standard')return null;
    let access;try{access=require('./exposure.cjs').leveragedAccess(ex.policy(engine.identity()).leveragedEtps);}catch{return `A ${product.kind} product (${product.factor}x daily): could not read the leveraged-product setting; nothing was sent.`;}
    return access.allowed?null:`A ${product.kind} product (${product.factor}x daily) is not permitted for this account: ${access.reason}`;}
  // use: the review's FormulaUse counter (T0), or null; it only counts and never changes a reply.
  deskActions(scope,context,reviewId,guard,use=null,{dryRun=false}={}){
    const count=fn=>{try{if(use)fn();}catch{}};
    const universe=(context.universe??[]).map(r=>r.symbol);const formula=require('./formula.cjs');
    // run_screen (S4): the script tool over this review's own stocks (its universe and the holdings of its own scope), in
    // place of compute; one screen run per review (its live bound and wait budget), live() from the review's fresh quotes
    // first. It never throws.
    const held=Array.isArray(context.positions)?context.positions.filter(p=>!(Number(p?.quantity)<=0)).map(p=>p?.symbol):Object.entries(context.positions??{}).filter(([,p])=>!(Number(p?.quantity)<=0)).map(([s])=>s);
    const allowedStocks=[...new Set([...universe,...held].filter(s=>typeof s==='string'))];
    let screenRun=null;try{screenRun=typeof this.openScreenRun==='function'?this.openScreenRun({guard,review:{allowed:allowedStocks,quotes:context.quotes??[],dryRun}}):null;}catch{screenRun=null;}
    const runScreen=screenRun?this.reviewScreens({screenRun,allowed:allowedStocks,dryRun}):null;
    const screenTool=require('./scout.cjs').screenTool({screen:runScreen,guard,onRecord:(script,facts)=>count(()=>use.screen(script,facts)),noRoomWords:'the script was not run: this review has no room left for another screen result; decide with what you have'});
    return {
      run_screen:(args,options)=>screenTool(args,options),
      compute:async args=>{
        const list=Array.isArray(args?.formulas)?args.formulas.slice(0,5):[];if(!list.length)return {status:'rejected',reason:'Give 1 to 5 formulas.'};
        const parsed=list.map(f=>{try{return {name:String(f.name??'').slice(0,40)||'value',expr:f.expr,...formula.parse(f.expr)};}catch(e){return {name:f.name,expr:f.expr,error:e.code+(e.detail?`: ${e.detail}`:'')};}});
        const symbols=[...new Set(parsed.flatMap(p=>p.symbols??[]))];if(symbols.length>6)return {status:'rejected',reason:'At most 6 symbols per call.'};
        await this.warmSeries(symbols);const data=this.formulaData(context.quotes??[]);
        const results=parsed.map(p=>{if(p.error)return {name:p.name,error:p.error};try{const v=formula.evaluate(p.ast,data);return {name:p.name,value:Math.round(v*1e6)/1e6};}catch(e){return {name:p.name,error:e.code+(e.detail?`: ${e.detail}`:'')};}});
        count(()=>use.compute(parsed,results));
        return {status:'ok',results,note:'Daily functions use completed daily closes; price() is the latest quote.'};
      },
      set_review_trigger:async args=>{guard();const reply=this.desk.setTrigger(scope,args,{universe,reviewId});if(reply.status==='saved')void this.warmSeries(reply.symbols);if(reply.status==='saved'){count(()=>use.item('trigger',reply.id,this.desk.triggers(scope).find(t=>t.id===reply.id)?.conditions));const check=formula.checkConditions(this.desk.triggers(scope).find(t=>t.id===reply.id).conditions,args.combine,this.formulaData(context.quotes??[]));reply.currentValues=check.results.map(r=>({expr:r.expr,actual:r.actual,met:r.met,...(r.error?{error:r.error}:{})}));const note=require('./not-held.cjs').triggerNote(this.config.notHeldPriceReviews,reply.symbols,this.heldNow());if(note)reply.note=note;}return reply;},
      save_assessment:async args=>{guard();return this.assessments.save(scope,args,{context,reviewId,symbols:[...new Set([...Object.keys(context.positions??{}),...(context.universe??[]).map(r=>r.symbol)])]});},
      save_note:async args=>{guard();return this.desk.saveNote(scope,args,{orderIds:this.engineOrders().filter(o=>o.symbol===String(args?.symbol??'').trim().toUpperCase()&&require('./note-staleness.cjs').OPEN.includes(o.status)).map(o=>o.id)});},
      set_conditional_order:async args=>{guard();if(args?.action!=='cancel'&&context.environment==='local-paper')return {status:'rejected',reason:'Conditional orders need a KIS account.'};
        if(args?.action!=='cancel'&&args?.side==='Buy'){const sym=String(args.symbol??'').trim().toUpperCase();const refused=this.leveragedEntryRefusal(/:/.test(sym)?this.usLive:this.live,sym,'Buy');if(refused)return {status:'rejected',reason:refused};
          // The buy-back block: a conditional buy of a stock you sold outside the app is not armed.
          // Arming is refused only on a known block; while the list cannot be known, a fire waits at propose.
          {const engine=/:/.test(sym)?this.usLive:this.live;const b=engine?require('./buyback.cjs').check(engine,sym,/:/.test(sym)?'US':'KR'):null;if(b&&!b.unknown)return {status:'rejected',reason:require('./buyback.cjs').refusal(b)};}}if(args?.trail!=null&&/:/.test(String(args.symbol??'')))await this.warmTrail(String(args.symbol));else if(args?.trail?.atrMultiple!=null)await this.warmSeries([String(args.symbol??'')]);const reply=this.desk.setOrder(scope,args,{config:this.config,universe,quotes:context.quotes??[],regular:this.trailRegular(),lastClose:(sym,at)=>this.trailLastClose(sym,at),reviewId,positions:context.positions??null,atr:sym=>this.trailAtr(sym),linkFilled:l=>this.linkedPurchase({symbol:args?.symbol,linkedBuy:l})?.filled??0,lot:args?.action!=='cancel'&&args?.credit?this.creditLot(args,{quantity:args.quantity}):null});if(reply.replaced)this.logStopReplaced(scope,reviewId,reply.replaced,reply.id);if(reply.status==='armed'){await this.warmSeries(this.desk.orders(scope).find(o=>o.id===reply.id).symbols);const o=this.desk.orders(scope).find(x=>x.id===reply.id);count(()=>use.item('conditionalOrder',reply.id,o?.conditions));const check=formula.checkConditions(o.conditions,o.combine,this.formulaData(context.quotes??[]));reply.currentValues=check.results.map(r=>({expr:r.expr,actual:r.actual,met:r.met,...(r.error?{error:r.error}:{})}));if(check.met)reply.warning='The conditions are already met; it will fire on the next check while auto trading is on and the market is open.';{const note=this.priceCheckNote(o);if(note)reply.priceChecks=note;}if(o.trail){reply.trail={level:o.trail.level,high:o.trail.high,active:o.trail.active,distance:o.trail.kind==='pct'?`${o.trail.pct}%`:o.trail.distance};if(!reply.renewed)this.log(o.id,'System',`Trailing stop armed · ${o.symbol}`,require('./trailing-stops.cjs').armedText(o));}}return reply;},
    };
  }
  // One console entry for a stop replaced in one step (step A-R): both ids and both levels. Never throws.
  logStopReplaced(scope,reviewId,oldId,newId){try{const all=this.desk.rows('conditional_orders',scope);const find=id=>all.find(o=>o.id===id);const level=o=>(o?.conditions??[]).map(c=>`${c.op} ${c.value}`).join(' and ')||'?';const n=find(newId);
    this.log(reviewId??randomUUID(),'System',`Stop loss replaced: ${oldId} → ${newId}`,`${n?.symbol??''} ${n?.side??''} ${n?.quantity??''}: ${level(find(oldId))} → ${level(n)}`.trim());}catch{}}
  // Conditional orders fire one at a time: fresh account read, conditions re-checked, then every guardrail before the normal proposal path.
  // A conditional order's credit lot against the Korean account now (audit 2026-11-04, Stage 4): its path must be
  // executable and automatic (credit-paths.cjs: confirmed broker fields and the user's Stage 3 approval), the lot must
  // exist with that loan date and source, and quantity (when given) must fit what remains after waiting orders.
  // Returns {ok, lot, available, reserved, account} or {ok:false, reason}.
  creditLot(order,{quantity=null}={}){const CP=require('./credit-paths.cjs');const c=order.credit,what=c.kind==='cover'?'cover':'margin repayment';const engine=this.live;
    if(/:/.test(order.symbol)||!engine)return {ok:false,reason:'Credit lots exist only on the Korean account.'};
    const path=CP.pathStatus(c.kind,{approved:this.config.creditProtectionApproved===true,shortsOn:this.shortsOnFor(c.kind,order.symbol,c.loanDate)});
    if(!path.executable||!path.automatic)return {ok:false,reason:`A ${what} cannot run as a conditional order now: ${path.executable?path.label:path.reason}. The lot stays unprotected; close it in KIS if needed.`};
    const bal=engine.riskBalance??engine.getConnection?.()?.snapshot;if(!bal?.holdings)return {ok:false,reason:'The account balance is not available to check the lot.'};
    let r;try{r=CP.remaining(bal,{symbol:order.symbol,side:order.side,credit:{kind:c.kind,loanDate:c.loanDate}},engine.orders?.()??[]);}catch{return {ok:false,reason:`No ${what} lot of ${order.symbol} with loan date ${c.loanDate}.`};}
    if(r.lot.source&&r.lot.source!==c.source)return {ok:false,reason:`The ${order.symbol} lot of ${c.loanDate} is a ${r.lot.source} loan, not ${c.source}.`};
    if(quantity!=null&&quantity>r.available)return {ok:false,reason:`The ${order.symbol} lot of ${c.loanDate} has ${r.available} shares left after waiting orders (${r.reserved} reserved).`};
    return {ok:true,lot:r.lot,available:r.available,reserved:r.reserved,account:(()=>{try{return engine.identity();}catch{return null;}})()};}
  // Item 3: a stop's retry state lasts only while its tries follow one another. Any fire that is not a failed try of the
  // stop (a hold, a wait, the condition not met, a send) ends it, so the next failure starts a fresh count and window
  // (review of item 3, points 1 and 2).
  // A stop's condition read as not met: its run ends at once (with the row's "tried again shortly" text); its episode ends
  // once that has lasted 5 minutes on end (stopUnmetSince). Returns the patch, or null when there is nothing to change.
  stopUnmetPatch(order,now=Date.now()){const patch={};if(order.takeBack)Object.assign(patch,this.endTakeBack(order)??{});if(order.hitWaitSince!=null||order.hitWaitNoticeAt!=null)Object.assign(patch,{hitWaitSince:null,hitWaitNoticeAt:null});
    if(order.stopRetries||order.stopRetrySince!=null||order.stopRetryLastAt!=null||order.freeCap!=null||order.signInSince!=null)Object.assign(patch,{stopRetries:0,stopRetrySince:null,stopRetryLastAt:null,freeCap:null,signInSince:null,signInNoticeAt:null});
    if(/^tried again shortly/.test(order.waiting??''))patch.waiting=null;
    if(order.stopEpisodeTries>0||order.stopEpisodeSince!=null){const since=Number.isFinite(order.stopUnmetSince)?order.stopUnmetSince:now;
      if(now-since>=STOP_EPISODE_END_MS)Object.assign(patch,{stopEpisodeSince:null,stopEpisodeTries:0,stopUnmetSince:null});else if(!Number.isFinite(order.stopUnmetSince))patch.stopUnmetSince=now;}
    return Object.keys(patch).length?patch:null;}
  async fireConditional(order){const mark={retried:false,signIn:false};try{return await this.fireConditionalOnce(order,mark);}finally{
    try{const row=this.desk.rows('conditional_orders',order.scope).find(o=>o.id===order.id);
      if(row?.status==='armed'){const patch={};if(!mark.retried&&(row.stopRetries||row.stopRetrySince!=null||row.stopRetryLastAt!=null||row.freeCap!=null))Object.assign(patch,{stopRetries:0,stopRetrySince:null,stopRetryLastAt:null,freeCap:null,...(/^tried again shortly/.test(row.waiting??'')?{waiting:null}:{})});
        if(!mark.signIn&&(row.signInSince!=null||row.signInNoticeAt!=null))Object.assign(patch,{signInSince:null,signInNoticeAt:null});
        Object.assign(patch,this.hitWaitPatch(row,patch,mark));if(Object.keys(patch).length)this.desk.update(row,patch);}}catch{}}}
  // Review of item 9 (N3): one rule for every wait a hit stop can be in (behind another order, behind a sale that holds its
  // shares, for a cancel, behind KIS's open-order guard, held but none free, no fresh quote or book). Once it has been hit
  // and waiting for 5 minutes on end it is said once, with the reason of that moment, in Activity, on Home (deskState
  // hitWaits) and in a phone alert; it keeps waiting, and the mark clears when it sells, is closed, or its condition no
  // longer holds. Not a wait: the market closed (waiting for the session), a retry run (its own episode and alert) or an
  // expired sign-in or an unopened day (their own notices). Each fire is a hit: the tick fires a stop only when its condition is met.
  hitWaitPatch(row,pending={},mark={},now=Date.now()){if(row.purpose!=='stop_loss')return {};const w=pending.waiting!==undefined?pending.waiting:row.waiting;
    const clear=row.hitWaitSince!=null||row.hitWaitNoticeAt!=null?{hitWaitSince:null,hitWaitNoticeAt:null}:{};
    if(mark.unmet||!w||w===DAY_WAIT||/^(tried again shortly|market closed)|sign-in/.test(w))return clear;
    const since=Number.isFinite(row.hitWaitSince)?row.hitWaitSince:now;if(!Number.isFinite(row.hitWaitSince))return {hitWaitSince:since};
    if(now-since<STOP_RETRY_MS||row.hitWaitNoticeAt!=null)return {};
    const text=`The stop for ${row.symbol} was hit and is waiting: ${w}.`;this.log(row.id,'System','Stop hit and waiting',text);try{this.notify?.('stop-hit-wait-'+row.id,text);}catch{}
    return {hitWaitNoticeAt:now};}
  async fireConditionalOnce(order,mark={}){
    // A stop's retry state from tries that no longer follow one another (an app restart, a Stop and Start, a long wait) is
    // read as none (review of item 3, point 2).
    {const now=Date.now(),last=Number.isFinite(order.stopRetryLastAt)?order.stopRetryLastAt:order.stopRetrySince;if((order.stopRetries||order.stopRetrySince!=null||order.freeCap!=null)&&!(order.stopRetries>0&&Number.isFinite(last)&&now-last<=STOP_RETRY_GAP_MS))order={...order,stopRetries:0,stopRetrySince:null,stopRetryLastAt:null,freeCap:null};}
    let restQuantity=0;
    const scope=this.watchScope();if(order.scope!==scope)return;const note=(status,outcome,extra={})=>{if(order.trail)outcome+=require('./trailing-stops.cjs').firedText(order);
      // Tries in all within the stop's episode (this one included when it is not itself a failed try).
      {const tries=extra.stopEpisodeTries!=null?extra.stopEpisodeTries:(order.stopEpisodeTries??0)+1;if(tries>1&&['submitted','rejected','proposed'].includes(status))outcome+=` It was tried ${tries} times.`;}
      // Item 9: what the stop took back, by order, with the shares each had and the shares the stop took.
      if((order.takeBack?.taken??[]).length&&['submitted','proposed'].includes(status))outcome+=` It took back ${order.takeBack.taken.map(t=>`the app's ${t.label} (${t.took} of its ${t.shares} shares)`).join(', ')}.`;
      // Review of item 3, point 3: a stop sent (or proposed) for fewer shares than its quantity because fewer were free,
      // with shares still held after it: a stop for the rest stays armed at the same level (and trail). Never more than the
      // original quantity in total.
      if(restQuantity>=1&&['submitted','proposed'].includes(status)){try{const rest=this.desk.armRest(order,restQuantity);outcome+=` A stop for the other ${restQuantity} ${restQuantity===1?'share':'shares'} stays armed (${rest.id}).`;}catch{}}
      // Orders while stopped, B-4: sent or proposed while auto trading was stopped, in Activity and on the phone.
      if(['submitted','proposed'].includes(status)&&!this.autoTradingRuns()&&this.watchingWhileStopped()){outcome+=status==='submitted'?' Sent while auto trading was stopped.':' Proposed while auto trading was stopped.';
        try{this.notify?.('while-stopped-'+order.id,`${order.purpose==='stop_loss'?'Stop':order.purpose==='take_profit'?'Take-profit':'Conditional order'} for ${order.symbol} fired while auto trading was stopped: ${order.side} ${order.quantity} ${status==='submitted'?'sent':'awaits your approval'}.`);}catch{}}const saved=this.desk.update(order,{status,outcome,closedAt:Date.now(),waiting:null,...(order.dayWait?{dayWait:null}:{}),...extra});this.log(order.id,'System','Conditional order · '+status,`${order.side} ${order.quantity} ${order.symbol} (${order.purpose}): ${outcome}`);
      if(status==='rejected'&&order.side==='Sell'&&order.purpose==='stop_loss')try{this.notify?.('stop-rejected-'+order.id,`Stop loss for ${order.symbol} was rejected: ${outcome} The position is not protected until a new one is armed.`);}catch{}return saved;};
    // The market comes once from the instrument (a U.S. symbol carries its exchange, as NASD:NVDA) and must be the
    // account's. Audit 2026-11-04: the Buy checks read an undeclared market, so every conditional Buy threw a
    // ReferenceError that was reported as a broker refusal.
    const market=/:/.test(order.symbol)?'US':'KR';const engine=market==='US'?this.usLive:this.live;if(!engine)return note('rejected','No account for this market.');
    if(engine.market&&engine.market!==market)return note('rejected',`Internal error (MARKET_MISMATCH): ${order.symbol} is a ${market} listing but the account trades ${engine.market}. Nothing was sent.`);
    // A proposal this order made that never reached KIS is retired before the order is retried, so a retry never leaves two
    // proposals for one order. status: the engine's record of it (null before any proposal or when the engine has none).
    let proposal=null,slot=null;const status=id=>{try{return engine.orders?.().find(r=>r.id===id)?.status??null;}catch{return null;}};
    // Expired before now: a proposal stops reserving its shares only once expiresAt is past (the item 9 finding).
    const retire=()=>{if(proposal&&status(proposal.id)==='Ready')try{engine.annotate?.(proposal.id,{expiresAt:Date.now()-1,reason:'SUPERSEDED'});}catch{}};
    const BUSY='another order in progress';const busy=()=>{retire();if(order.waiting!==BUSY)this.log(order.id,'System','Conditional order · waiting',`${order.side} ${order.quantity} ${order.symbol} (${order.purpose}): another order for this market is being sent; checking again in 10 seconds.`);this.desk.update(order,{status:'armed',waiting:BUSY,nextCheckAt:Date.now()+10000});};
    // A passing refusal before anything reached KIS (rate limit, timeout, network, server): armed again for up to three
    // attempts a minute apart, each logged as not executed, then closed as rejected (temporary).
    // at: when the broker may be asked again (a request-limit refusal's retryAt, M-1a); never sooner than a minute.
    const retry=(code,at=null)=>{retire();const retries=(order.retries??0)+1;if(retries>3)return note('rejected',`Not sent: ${code} on three attempts in a row (temporary). Nothing reached the broker.`,{retries});
      const next=Math.max(Date.now()+60000,Number.isFinite(at)?at:0),when=next-Date.now()>61000?`at ${new Date(next).toLocaleTimeString('en-GB',{timeZone:'Asia/Seoul'})} KST`:'in a minute';
      this.log(order.id,'System','Conditional order · waiting',`${order.side} ${order.quantity} ${order.symbol} (${order.purpose}): not executed, ${code} before anything reached the broker; trying again ${when} (attempt ${retries} of 3).`);this.desk.update(order,{status:'armed',waiting:`temporary refusal (${code})`,retries,nextCheckAt:next});};
    const closed=()=>this.desk.update(order,{status:'armed',waiting:'market closed',nextCheckAt:Date.now()+300000});
    // Item 3 (the user, 2026-12-01: "keep it armed and try again"): a stop whose step before the send failed for a passing
    // reason, with nothing sent, stays armed and is tried again while its condition holds: after 10 seconds, then 30, then
    // every 60, for at most 5 minutes from the first failure; every try passes every check again at the price of that
    // moment. One Activity line at the first failure; the outcome line says how many tries it took; still failing after
    // 5 minutes it is closed as rejected, with the alert. extra: fields kept for the next try (freeCap, item 3a).
    // Which orders the rule covers (review of item 3, point 4): a Sell of cash shares with purpose stop_loss, and a short's
    // cover stop (a Buy with credit cover and purpose stop_loss). No other Buy, whatever its purpose label.
    const isStop=order.purpose==='stop_loss'&&(order.side==='Sell'&&!order.credit||order.side==='Buy'&&order.credit?.kind==='cover');
    // at: no sooner than this (a request-limit refusal's retryAt). extra: fields for the next try only (freeCap, 3a); a try
    // without them clears them.
    // The episode (review of item 3, second rerun, B): it starts at the first failed try and ends only when a try is sent or
    // the condition has been read as not met for 5 minutes on end; waits and short recoveries do not end it. Within it the
    // first-failure line is said once, and after STOP_EPISODE_TRIES failed tries in all, whatever the gaps, the stop is
    // rejected with the alert (7 is what one uninterrupted run makes). The run (tries that follow one another) still sets
    // the 10/30/60-second schedule and its own 5-minute window.
    const stopRetry=(code,why,extra={},at=null)=>{retire();mark.retried=true;const now=Date.now(),since=order.stopRetries>0&&Number.isFinite(order.stopRetrySince)?order.stopRetrySince:now,tries=(order.stopRetries??0)+1,next=Math.max(now+([10000,30000][tries-1]??60000),Number.isFinite(at)?at:0);
      const episode=Number.isFinite(order.stopEpisodeSince)?order.stopEpisodeSince:now,total=(order.stopEpisodeTries??0)+1,ep={stopEpisodeSince:episode,stopEpisodeTries:total,stopUnmetSince:null};
      if(total>=STOP_EPISODE_TRIES||next-since>STOP_RETRY_MS)return note('rejected',`Not sent: ${why} on every try${next-since>STOP_RETRY_MS?' for 5 minutes':''} (temporary). Nothing reached the broker.`,{stopRetries:tries,stopRetrySince:since,stopRetryLastAt:now,freeCap:null,...ep,...extra});
      if(total===1)this.log(order.id,'System','Conditional order · waiting',`${order.side} ${order.quantity} ${order.symbol} (${order.purpose}): not sent: ${why}; nothing reached the broker. It stays armed and is tried again while its condition holds, up to ${STOP_EPISODE_TRIES} tries.`);
      this.desk.update(order,{status:'armed',waiting:`tried again shortly (${code})`,stopRetries:tries,stopRetrySince:since,stopRetryLastAt:now,freeCap:null,nextCheckAt:next,...ep,...extra});};
    // S1: the engine refused the send because its trading day is not opened (past midnight, or New York's day change, while
    // KIS still settles): nothing reached KIS. The order, of any kind, stays armed and is checked again in full; it was closed
    // as rejected before. One Activity line per order and day, one notice per market and day.
    const day=()=>{try{return engine.day?.()??null;}catch{return null;}},dayNotSet=()=>{try{return engine.dayNotSet?.()===true;}catch{return false;}};
    const dayWait=()=>{retire();const now=Date.now(),d=day(),again=order.dayWait?.day===d&&order.dayWait!=null;
      if(!again){this.log(order.id,'System','Conditional order · waiting',`${order.side} ${order.quantity} ${order.symbol} (${order.purpose}): not sent: ${DAY_WAIT}; nothing reached the broker. It stays armed and is checked again every 30 seconds until the day is opened.`);
        let said=false;try{said=this.desk.recentRows('conditional_orders',scope).some(o=>o.id!==order.id&&o.dayWait?.day===d&&(/:/.test(o.symbol)?'US':'KR')===market);}catch{}
        if(!said)try{this.notify?.(`day-unopened:${market}:${d}`,`${order.purpose==='stop_loss'?'The stop':'An armed order'} for ${order.symbol} was hit but cannot be sent: the ${market==='US'?'U.S.':'Korean'} trading day is not opened because KIS ${market==='US'?'is still settling a U.S. trade':'has not finished updating last night\'s trades'}. It stays armed and is sent once the day opens, if the condition still holds. Stopping and starting auto trading opens the day now; armed orders may not be watched while it is stopped.`);}catch{}}
      this.desk.update(order,{status:'armed',waiting:DAY_WAIT,dayWait:{day:d,since:again?order.dayWait.since:now},nextCheckAt:now+DAY_WAIT_MS});};
    // A fire is a reading of the condition as met: an unmet stretch of the episode ends here.
    this.desk.update(order,{status:'firing',firingAt:Date.now(),...(order.stopUnmetSince!=null?{stopUnmetSince:null}:{})});
    try{
      // Short selling B3d-1: while a cash buy of this market waits on KIS's orderable cash (a short open, the figure unread
      // within 5 minutes), a cash buy waits here: no pricing, proposal or line; re-checked once the 5 minutes pass.
      // The shortfall holdback (planner review, 2026-11-24): the same rule while the shortfall of open shorts could not be
      // read for this market (the user's ticket is not held back, so not held here either).
      if(order.side==='Buy'&&!order.credit){let who=null;try{who=engine.identity();}catch{}let shortOpen=false;try{shortOpen=((engine.riskBalance??engine.getConnection?.()?.snapshot)?.shorts??[]).length>0;}catch{}
        for(const [key,w] of [['shortCashWait',SHORT_CASH_WAIT],['shortfallWait',SHORTFALL_WAIT]]){if(key==='shortfallWait'&&order.madeBy==='ticket')continue;const w0=this[key]?.[market];if(w0&&w0.account!==who)delete this[key][market];const since=this[key]?.[market]?.at;
          if(Number.isFinite(since)&&shortOpen&&Date.now()-since<300000){if(order.waiting!==w)this.log(order.id,'System','Conditional order · waiting',`${order.side} ${order.quantity} ${order.symbol} (${order.purpose}): not sent: ${w}; buys wait and it is checked again in 5 minutes.`);this.desk.update(order,{status:'armed',waiting:w,nextCheckAt:since+300000});return;}}}
      // One open order at a time: an unclear or open order in this market holds this one, kept armed (1.5.73 closed it).
      // Checked from the engine's own records before any KIS request, so a waiting order costs none (B-4 review).
      // A sale of a stock an open or unclear sale already sells, with none of its shares left free, goes on to the shares
      // check below (closed as not needed).
      {const hold=this.holdReason(order,engine,market),why=hold?.why;
        // One Activity line per episode: not again when the same hold resumes within 5 minutes.
        const resumed=Boolean(order.heldSince&&order.lastHoldWhy===why);
        if(why){if(order.waiting!==why&&!resumed)this.log(order.id,'System','Conditional order · waiting',`${order.side} ${order.quantity} ${order.symbol} (${order.purpose}): not sent: ${why}; it stays armed and is checked again in 30 seconds.`);this.desk.update(order,{status:'armed',waiting:why,heldSince:order.heldSince??Date.now(),heldEndedAt:null,nextCheckAt:Date.now()+30000});return;}}
      let ctx=await engine.context(market==='US'?await this.refreshUS():null);
      if(!ctx.marketSession?.open)return closed();
      // Orders while stopped, B-1: every stock the order and its conditions read comes from a read made for this check (the
      // engine's fresh read, or one read now, at most 8); a stock that cannot be read means no order, never a stored or polled
      // copy. The reads are for this check only (the engine's value and what reviews receive are not changed).
      {const AQ=require('./armed-quotes.cjs');const usable=q=>q?.price>0&&(!Number.isFinite(AQ.quoteTime(q))||AQ.freshEnough(q));
        // A quote older than 60 s by its own time is not fresh: dropped from this check's quotes, so it is read again or the
        // order waits.
        ctx={...ctx,quotes:ctx.quotes.filter(usable)};const need=AQ.orderSymbols(order).filter(s=>!ctx.quotes.some(q=>q.symbol===s));
        if(need.length){let more=[];if(typeof this.readFreshQuotes==='function')try{more=await this.readFreshQuotes(need);}catch{more=[];}more=more.filter(q=>AQ.freshEnough(q));
          if(need.some(s=>!more.some(q=>q?.symbol===s))){this.desk.update(order,{status:'armed',waiting:'no fresh quote',nextCheckAt:Date.now()+60000});return;}ctx={...ctx,quotes:[...ctx.quotes,...more]};}}
      const quote=ctx.quotes.find(q=>q.symbol===order.symbol);if(!(quote?.price>0)){this.desk.update(order,{status:'armed',waiting:'no fresh quote',nextCheckAt:Date.now()+60000});return;}
      const formula=require('./formula.cjs');const base=this.formulaData(ctx.quotes);const check=formula.checkConditions(order.conditions,order.combine,{...base,price:sym=>ctx.quotes.find(q=>q.symbol===sym&&q.price>0)?.price??null});
      // A condition no longer met ends a stop's retries (item 3): a later hit starts afresh.
      if(!check.met){mark.unmet=true;const read=!(check.results??[]).some(r=>r.error||r.actual==null);this.desk.update(order,{status:'armed',waiting:null,...(order.dayWait?{dayWait:{...order.dayWait,unmet:true}}:{}),retries:0,stopRetries:0,stopRetrySince:null,stopRetryLastAt:null,freeCap:null,...(read?this.stopUnmetPatch(order)??{}:{}),...(read&&order.takeBack?this.endTakeBack(order):{}),lastCheck:check.results,nextCheckAt:Date.now()+60000});return;}
      // A plan stop linked to its purchase (P1) sells at most what that purchase filled; nothing filled yet, it waits while
      // the purchase is open and closes once it ended unfilled. Shares held before the purchase are never sold by it.
      // A record that cannot be read (orders() is empty while the account identity cannot be read) is usually momentary:
      // the stop stays armed and retries; after five minutes of this it is shown on Home (review of the plan stop fixes).
      // A settled link (its purchase ended and the stop was sized to it once) caps nothing: the stop sells up to what is
      // sellable, as any stop (found in live use).
      let linkedCap=null;if(order.linkedBuy&&!order.linkedBuy.settled){const lp=this.linkedPurchase(order);if(!lp){const since=order.unreadableSince??Date.now();this.desk.update(order,{status:'armed',waiting:'its purchase record cannot be read',unreadableSince:since,nextCheckAt:Date.now()+30000});
          if(Date.now()-since>300000&&!order.unreadableNoticeAt){this.desk.update({...order,unreadableSince:since},{status:'armed',waiting:'its purchase record cannot be read',unreadableSince:since,unreadableNoticeAt:Date.now(),nextCheckAt:Date.now()+30000});this.log(order.id,'System','Stop order cannot check its purchase',`${order.side} ${order.quantity} ${order.symbol} (${order.purpose}): the record of its purchase has not been readable for more than five minutes; it stays armed and keeps trying.`);try{this.notify?.('stop-unreadable-'+order.id,`The stop order for ${order.symbol} cannot read its purchase record; it stays armed and keeps trying.`);}catch{}}
          return;}
        if(order.unreadableSince){order={...order,unreadableSince:null,unreadableNoticeAt:null};this.desk.update(order,{status:'firing'});}
        if(lp.filled<1){if(lp.ended)return note('cancelled',`Not needed: the purchase did not fill (it was ${lp.status}${lp.reason?`: ${lp.reason}`:''}).`,{results:check.results});this.desk.update(order,{status:'armed',waiting:'its purchase has not filled',nextCheckAt:Date.now()+30000});return;}
        linkedCap=lp.filled;}
      // Priced from a fresh order book with limitPrice as the bound (a sale's floor, a purchase's cap); without a book for a
      // minute the order stays armed and a review is asked for.
      // A market whose trading was never set up on this account (no limits saved: Start never ran on it) cannot propose; while
      // stopped the order stays armed, not watched until Start, rather than being closed as refused.
      if(engine.enabled===false&&this.watchingWhileStopped()){let p=null;try{p=engine.policy?.();}catch{}if(!p){const w='auto trading has not been started on this account';if(order.waiting!==w)this.log(order.id,'System','Conditional order · waiting',`${order.side} ${order.quantity} ${order.symbol} (${order.purpose}): not sent: ${w}; it stays armed until you start auto trading.`);this.desk.update(order,{status:'armed',waiting:w,nextCheckAt:Date.now()+300000});return;}}
      // Question A (the user's answer, "Sells keep working"): with the loss limit's response "stop", a Buy watched while
      // its market's trading is stopped waits while the limit is reached (checked again every 5 minutes, within its expiry).
      {const e=order.credit?{}:this.emergencyState();if(order.side==='Buy'&&this.config.lossAction==='stop'&&engine.enabled===false&&this.watchingWhileStopped()&&(e.activeMarkets??(e.active?[market]:[])).includes(market)){const w='the daily loss limit is reached';
        if(order.waiting!==w)this.log(order.id,'System','Conditional order · waiting',`${order.side} ${order.quantity} ${order.symbol} (${order.purpose}): not sent: ${w} and auto trading stopped; it stays armed and is checked again while the limit applies.`);this.desk.update(order,{status:'armed',waiting:w,nextCheckAt:Date.now()+300000});return;}}
      // The token fix, fifth review: armed again after "KIS never took it" while the market's trading is stopped (the
      // unclear reply stopped it) and no permit holds: it waits, armed, until you press Start; never closed for it.
      if(order.notTakenAt&&this.marketHalted(engine)){const w='KIS never took its order; armed again, nothing is sent until you press Start';if(order.waiting!==w)this.log(order.id,'System','Conditional order · waiting',`${order.side} ${order.quantity} ${order.symbol} (${order.purpose}): not sent: ${market==='US'?'U.S.':'Korean'} auto trading is stopped; it stays armed until you press Start.`);this.desk.update(order,{status:'armed',waiting:w,nextCheckAt:Date.now()+60000});return;}
      const placement=await this.placementPrice({symbol:order.symbol,side:order.side,bound:order.limitPrice??null,id:order.id,still:()=>this.watchScope()===scope,quiet:order.waiting===SHORT_CASH_WAIT||order.waiting===SHORTFALL_WAIT});
      if(!placement){this.desk.update(order,{status:'armed',waiting:'no order book',nextCheckAt:Date.now()+60000});return;}const limit=placement.price;
      const drift=Math.abs(limit/quote.price-1)*100;if(drift>this.config.conditionalMaxSlippagePct)return note('rejected',`Limit ${limit} is ${drift.toFixed(2)}% from the price ${quote.price}, above the ${this.config.conditionalMaxSlippagePct}% limit.`,{results:check.results});
      // Another order for this market is being sent (the engine sends one at a time): the order stays armed and is checked
      // again shortly, with its conditions re-read. Checked before proposing, so no proposal is left behind.
      if(engine.busy)return busy();
      let quantity=linkedCap==null?order.quantity:Math.min(order.quantity,linkedCap);
      // A credit-lot order: the path, the account, the lot and what remains in it are checked again now; the order never
      // takes more than remains, so a partial fill or a duplicate trigger cannot sell or buy past the lot.
      if(order.credit){const lot=this.creditLot(order);if(!lot.ok)return note('rejected',`Not sent: ${lot.reason}`,{results:check.results});
        if(order.credit.account&&lot.account&&order.credit.account!==lot.account)return note('rejected','Not sent: the account changed since this order was armed.',{results:check.results});
        if(lot.available<1)return lot.reserved>0?note('cancelled',`Not needed: an order already waiting takes this lot (${lot.reserved}).`,{results:check.results}):note('rejected','The lot is already closed.',{results:check.results});
        quantity=Math.min(quantity,lot.available);}
      // No shares held on a fresh read: the stop has nothing left to protect (for example a duplicate stop after the first
      // sold the share), so it is closed as not needed, without a "not protected" alert. Only when the holdings could not
      // be read is it a rejection.
      else if(order.side==='Sell'){const known=Boolean(ctx.positions&&typeof ctx.positions==='object'),held=ctx.positions?.[order.symbol]?.quantity??0;if(held<1)return known?note('cancelled',`Not needed: no shares of ${order.symbol} are held.`,{results:check.results}):note('rejected','No shares held to sell: the holdings could not be read.',{results:check.results});
        // Only cash shares not already in a waiting sale (credit-paths.cjs, Stage 3): margin-loan shares are never sold as
        // cash, and two stops never sell the same shares. Shares a waiting sale already takes need no second order.
        // cashHeld: the cash shares held on that balance (the holding less its margin-loan lots), whatever holds the unsold
        // ones: an app sale, or your own sale in KIS's app, which only KIS's orderable count shows (review of item 3, N1, N2).
        let free=held,reserved=0,cashHeld=held;const size=()=>{try{const bal=engine.riskBalance??engine.getConnection?.()?.snapshot;if(bal?.holdings){const r=require('./credit-paths.cjs').remaining(bal,{symbol:order.symbol,side:'Sell'},engine.orders?.()??[]);free=r.available;reserved=r.reserved;cashHeld=Math.min(held,r.lot.quantity);}}catch{}};size();
        // Item 9 (the user, 2026-12-01: "The app cancels its own waiting sale and sends the stop at once."): a hit cash stop takes
        // back the shares an open sale made by the app's agents holds (stopTakeBack); while a cancel at KIS is unconfirmed it waits.
        // S1: while the day is not opened the stop cannot be sent, so it takes nothing back (the app's sale keeps its place).
        if(isStop&&order.side==='Sell'&&!order.credit&&dayNotSet()&&!order.takeBack?.pending?.length&&Math.min(quantity,cashHeld)>free&&reserved>0)return dayWait();
        if(isStop&&order.side==='Sell'&&!order.credit){const tb=await this.stopTakeBack(order,engine,{need:Math.min(quantity,cashHeld)-free,market,scope,mark});if(tb==='wait')return;if(tb==='freed')size();}
        // Review of item 3, second rerun (A and C): a sale already waiting never closes a stop. That sale may be cancelled or
        // expire and leave the shares with no stop (found: a rest stop closed 5 seconds after it was armed; a stop closed
        // behind an app sale priced above the market, later cancelled). While an open sale takes all of the free shares the
        // stop stays armed and waits behind it, said once; it sells what is free once that sale ends, and is closed as not
        // held only when the balance then shows none held (above). Not a failed try. With some free, it sells those now and
        // its rest stop (below) covers the shares the other sale takes, waiting behind it in the same way.
        if(reserved>0&&free<1&&isStop){const w='a sale already waiting takes its shares';if(order.waiting!==w)this.log(order.id,'System','Conditional order · waiting',`${order.side} ${order.quantity} ${order.symbol} (${order.purpose}): not sent: a sale already waiting takes ${reserved} of its shares; it stays armed and sells what is free once that sale ends.`);
          this.desk.update(order,{status:'armed',waiting:w,nextCheckAt:Date.now()+30000});return;}
        // N2: cash shares held but none orderable and no app sale taking them: your own sale in KIS's app (or another hold
        // at KIS). The stop waits armed, said once, with the words used at the send; only a holding that really is all
        // margin-loan lots keeps the refusal below.
        if(free<1&&isStop&&cashHeld>0){const w='its shares are all in another sale';if(order.waiting!==w)this.log(order.id,'System','Conditional order · waiting',`${order.side} ${order.quantity} ${order.symbol} (${order.purpose}): not sent: its ${cashHeld} cash ${cashHeld===1?'share is':'shares are'} held but none can be ordered (in another sale, such as one placed in KIS's app); it stays armed and is checked again in 30 seconds.`);
          this.desk.update(order,{status:'armed',waiting:w,nextCheckAt:Date.now()+30000});return;}
        if(free<1)return reserved>0?note('cancelled',`Not needed: a sale already waiting takes these shares (${reserved}).`,{results:check.results}):note('rejected','No cash shares free to sell: the shares held are margin-loan lots, which only a margin repayment sale can close.',{results:check.results});
        const wanted=Math.min(quantity,held);quantity=Math.min(quantity,held,free);
        // Item 3a: KIS's balance at the last try showed fewer shares free than the app's: this try only, for those.
        if(Number.isFinite(order.freeCap)&&order.freeCap>0)quantity=Math.min(quantity,order.freeCap);
        // Review of item 3, point 3 and N1: sent for fewer than wanted because fewer were free: every cash share held and not
        // in this sale keeps a stop, whatever holds it (an app sale, your own sale in KIS's app), armed by note() once this
        // one is sent or proposed; a rest that then finds none free waits armed (above). Margin-loan shares, which a cash
        // stop never sells, are not counted.
        if(isStop&&quantity<wanted)restQuantity=Math.max(0,Math.min(wanted-quantity,cashHeld-quantity));}
      const notional=quantity*limit;
      if(order.side==='Buy'){
        const capBase=engine.capEquity?.(ctx)??ctx.equity,cap=capBase*this.config.conditionalMaxOrderPct/100;if(!(notional<=cap))return note('rejected',`Order value ${Math.round(notional)} is above ${this.config.conditionalMaxOrderPct}% of ${capBase<ctx.equity?'the account value the limits use while KIS is updating last night\'s trades':'equity'} (${Math.round(cap)}).`,{results:check.results});
        if(!(ctx.cash>=notional*1.005))return note('rejected','Not enough cash for the order and fees.',{results:check.results});
        // The same rule as a review's Buy: blocked only in the market whose daily loss limit is reached.
        const emergency=order.credit?{}:this.emergencyState();if((emergency.activeMarkets??(emergency.active?[market]:[])).includes(market)&&this.config.lossAction!=='review')return note('rejected','New buys are blocked after the daily loss limit.',{results:check.results});
        if((emergency.ambiguousMarkets??[]).includes(market)&&this.config.lossAction!=='review')return note('rejected','New buys are restricted: whether the daily loss limit is reached depends on values not yet confirmed. No loss is claimed.',{results:check.results});
        if((emergency.waitingMarkets??[]).includes(market)){if(!this.armedBuyWaitsForKis)return note('rejected','New buys are restricted: KIS has not finished settling last night\'s trades, so the daily loss cannot be checked yet. No loss is claimed.',{results:check.results});
          const w='KIS is still settling last night\'s trades';if(order.waiting!==w)this.log(order.id,'System','Conditional order · waiting',`${order.side} ${order.quantity} ${order.symbol} (${order.purpose}): not sent: ${w}, so the daily loss cannot be checked yet; it stays armed and is checked again in 5 minutes.`);this.desk.update(order,{status:'armed',waiting:w,nextCheckAt:Date.now()+300000});return;}
        if((emergency.unavailableMarkets??[]).includes(market))return note('rejected','New buys are restricted: the daily loss check cannot be evaluated right now (its data could not be read). No loss is claimed.',{results:check.results});
        if((emergency.lateMarkets??[]).includes(market))return note('rejected','New buys are restricted for the rest of the day: today\'s opening value could not be read, so an earlier loss cannot be ruled out.',{results:check.results});
        // Leveraged or inverse entries need the switch and confirmed broker eligibility (fact check X2), checked again here
        // because the setting can change after the order was armed.
        {const refused=this.leveragedEntryRefusal(engine,order.symbol,order.side);if(refused)return note('rejected',refused+' Nothing was sent.',{results:check.results});}
      }
      // A sale that went on past the wait above (its stock already in an open or unclear sale, with shares left): held here.
      {const why=this.oneOpenWait(engine,market);if(why){if(order.waiting!==why)this.log(order.id,'System','Conditional order · waiting',`${order.side} ${order.quantity} ${order.symbol} (${order.purpose}): not sent: ${why}; it stays armed and is checked again in 30 seconds.`);this.desk.update(order,{status:'armed',waiting:why,nextCheckAt:Date.now()+30000});return;}}
      // S1: refused for this day already and the day still not opened on the reading just made: no new proposal per check.
      if(order.dayWait&&order.dayWait.day===day()&&dayNotSet())return dayWait();
      proposal=engine.propose({symbol:order.symbol,side:order.side,quantity,limitPrice:limit,...(order.credit?{credit:{kind:order.credit.kind,loanDate:order.credit.loanDate}}:{})},{conditional:true});engine.annotate?.(proposal.id,{conditionalId:order.id,...(order.limitPrice>0?{tracking:{bound:order.limitPrice}}:{})});
      // The same daily cap as reviews' (1.5.48 audit, A6), taken before the send; a closing order is not held back by it.
      const cap=this.config.maxAutoOrdersPerDay;const wanted=(this.recordDecides(engine,market)?this.autoWhileStopped(market):this.config.conditionalAutoSubmit&&this.config.autoSubmit&&engine.autoEnabled!==false)&&proposal.status==='Ready'&&!proposal.requiresApproval;
      const closing=(()=>{try{return !require('./credit-paths.cjs').effectOf({side:order.side,credit:order.credit?.kind??'none'}).opening;}catch{return order.side==='Sell'&&!order.credit;}})();
      slot=wanted?this.guardrails.reserveSlot({cap,source:'conditional',ref:'conditional:'+proposal.id,closing}):null;const capReached=wanted&&!slot;const auto=wanted&&Boolean(slot);
      const waits=why=>note('proposed',`Not executed: proposal ${proposal.id} at ${limit} for ${quantity} shares ${why}. Nothing is at the broker until it is approved.`,{proposalId:proposal.id,results:check.results});
      if(!auto)return waits(capReached?'awaits your approval (daily automatic order limit reached)':'awaits your approval');
      // What KIS did with it, from the engine's record: accepted, refused, or unclear. An unclear reply is not accepted
      // or filled and is never retried here: the account takes no new order until KIS order history settles it.
      const placed=await engine.autoSubmit(proposal.id);const sent=placed?.status??'Accepted';this.settleAutoSlot(slot,engine.orders?.().find(r=>r.id===proposal.id)??placed);slot=null;
      if(placed?.reason==='APPROVAL_REQUIRED')return waits('needs your approval (extended session or product rule)');
      if(sent==='Rejected'&&placed.reason==='SESSION_CLOSED')return closed();
      // M-1a: KIS's request limit refused it before it was sent; armed again for when KIS may be asked.
      // The token fix: KIS had ended the sign-in, so nothing reached KIS; the sign-in is renewed and the order stays armed,
      // checked again in a minute, never closed for it (one line per episode).
      // Review of item 3, point 6: for a stop, after 5 minutes of this it is said once, on Home and in the phone alert, and
      // the tries go on.
      if(sent==='Rejected'&&placed.reason==='ORDER_NOT_SENT'&&placed.notSentCause==='token-expired'){retire();const w='KIS had ended the app\'s sign-in; renewed, tried again';if(order.waiting!==w)this.log(order.id,'System','Conditional order · waiting',`${order.side} ${order.quantity} ${order.symbol} (${order.purpose}): not sent: ${w}. Nothing reached KIS; it is checked again in a minute.`);
        const now=Date.now(),since=isStop?(Number.isFinite(order.signInSince)?order.signInSince:now):null;let noticeAt=order.signInNoticeAt??null;
        if(isStop){mark.signIn=true;if(noticeAt==null&&now-since>=STOP_RETRY_MS){noticeAt=now;const text=`The stop for ${order.symbol} cannot be sent: the KIS sign-in has expired. It is tried again each minute.`;this.log(order.id,'System','Stop cannot be sent',text);try{this.notify?.('stop-sign-in-'+order.id,text);}catch{}}}
        this.desk.update(order,{status:'armed',waiting:w,nextCheckAt:now+60000,...(isStop?{signInSince:since,signInNoticeAt:noticeAt}:{})});return;}
      // Review of item 3, point 5: a refusal the engine is certain never reached KIS (ORDER_NOT_SENT: KIS's request limit
      // held back by the app, an expired check ticket) gets a stop the same five-minute rule.
      if(sent==='Rejected'&&placed.reason==='ORDER_NOT_SENT'){const code=placed.notSentCause==='ticket-expired'?'TICKET_EXPIRED':'RATE_LIMITED';return isStop?stopRetry(code,`${code} at the send`,{},placed.retryAt):retry(code,placed.retryAt);}
      if(sent==='Rejected')return note('rejected',`The broker rejected it (${placed.reason??'BROKER_REJECTED'}${placed.brokerCode?`, KIS ${placed.brokerCode}${placed.brokerMessage?`: ${placed.brokerMessage}`:''}`:''}). No order was placed.`,{proposalId:proposal.id,orderId:placed.id??null,brokerStatus:sent,results:check.results});
      // A sale went out: the other armed cash sells of this symbol wait a minute, so the next one is judged on a balance read
      // after this fill. This narrows, not closes, the window where a fill is recorded before the balance shows it.
      if(order.side==='Sell'&&!order.credit)for(const other of this.desk.orders(scope))if(other.id!==order.id&&other.symbol===order.symbol&&other.side==='Sell'&&!other.credit)this.desk.update(other,{nextCheckAt:Math.max(other.nextCheckAt??0,Date.now()+60000)});
      if(sent==='Uncertain'||sent==='Submitting')return note('submitted',`Sent at ${limit} for ${quantity} shares, but the broker's reply was unclear (ORDER_UNCERTAIN): not confirmed as accepted or filled. New orders on this account wait until KIS order history confirms it; it is not retried.`,{proposalId:proposal.id,orderId:placed.id??null,brokerStatus:sent,unconfirmed:true,results:check.results});
      return note('submitted',`Submitted at ${limit} for ${quantity} shares.`,{proposalId:proposal.id,orderId:placed?.id??null,brokerStatus:sent,results:check.results});
    }catch(error){
      // unsent: nothing of it can be at KIS (no proposal, or the engine's record says it was never placed or was refused).
      const f=require('./broker-errors.cjs').classify(error);const at=proposal?status(proposal.id):null;const unsent=!['Submitting','Uncertain','Accepted','Partially filled','Filled','Cancellation uncertain'].includes(at);
      if(slot)this.settleAutoSlot(slot,proposal?engine.orders?.().find(r=>r.id===proposal.id)??null:null);
      if(f.code==='KIS_ORDER_BUSY')return busy();
      // The buy-back list not known yet (the user's rule: buys wait): the order stays armed and fires once it is known; one
      // Activity line, not one per check. Only a known block rejects it.
      // Another order opened between the check above and the send: the same wait.
      if(error?.message==='RECONCILIATION_REQUIRED'&&unsent){retire();const why=this.oneOpenWait(engine,market)??`another order in ${market==='US'?'the U.S.':'Korea'} is open`;if(order.waiting!==why)this.log(order.id,'System','Conditional order · waiting',`${order.side} ${order.quantity} ${order.symbol} (${order.purpose}): not sent: ${why}; it stays armed and is checked again in 30 seconds.`);this.desk.update(order,{status:'armed',waiting:why,nextCheckAt:Date.now()+30000});return;}
      if(error?.message==='DAILY_SESSION_SETUP_REQUIRED'&&unsent)return dayWait();
      // Short selling B3d-1: a short is open and KIS's orderable cash could not be read: the buy waits, armed.
      if(error?.message==='SHORT_OPEN_CASH_UNKNOWN'&&unsent){retire();let who=null;try{who=engine.identity();}catch{}(this.shortCashWait??={})[market]={account:who,at:Date.now()};const w=SHORT_CASH_WAIT;if(order.waiting!==w)this.log(order.id,'System','Conditional order · waiting',`${order.side} ${order.quantity} ${order.symbol} (${order.purpose}): not sent: ${w}; buys wait and it is checked again in 5 minutes.`);this.desk.update(order,{status:'armed',waiting:w,nextCheckAt:Date.now()+300000});return;}
      // The shortfall of open shorts could not be read (the user's holdback): the buy waits, armed, checked each minute.
      if(error?.message==='SHORT_SHORTFALL_UNKNOWN'&&unsent){retire();let who=null;try{who=engine.identity();}catch{}(this.shortfallWait??={})[market]={account:who,at:Date.now()};const w=SHORTFALL_WAIT;if(order.waiting!==w)this.log(order.id,'System','Conditional order · waiting',`${order.side} ${order.quantity} ${order.symbol} (${order.purpose}): not sent: ${w}; buys wait and it is checked again in 5 minutes.`);this.desk.update(order,{status:'armed',waiting:w,nextCheckAt:Date.now()+300000});return;}
      if(error?.message==='BUYBACK_UNKNOWN'){retire();const w='the orders you made outside the app are not read yet';if(order.waiting!==w)this.log(order.id,'System','Conditional order · waiting',`${order.side} ${order.quantity} ${order.symbol} (${order.purpose}): not sent: ${w}; it stays armed and fires once they are.`);this.desk.update(order,{status:'armed',waiting:w,nextCheckAt:Date.now()+60000});return;}
      // Item 3: a stop is tried again only when nothing of it can be at KIS: no proposal, or its proposal never left Ready
      // (a failure in the step before the send; that step only reads, item3-research.md).
      const ready=!proposal||at==='Ready';
      if(isStop&&ready&&f.code!=='SESSION_CLOSED'&&(f.kind==='temporary'||STOP_PASSING.includes(f.code)))return stopRetry(f.code,`${f.code}${f.brokerCode?` (KIS ${f.brokerCode})`:''} before the send`);
      // Review of item 9 (F5): KIS's open-order guard refused the preparation (an open order at KIS: any, under one open order
      // at a time; one of the same stock when several are allowed, yours in KIS's app included). Nothing was sent; the stop
      // waits armed behind it, said once, as under the one-open rule; it is not closed. Not a failed try.
      if(isStop&&ready&&f.code==='OPEN_BROKER_ORDERS'){retire();const w='another order for it is open at KIS';if(order.waiting!==w)this.log(order.id,'System','Conditional order · waiting',`${order.side} ${order.quantity} ${order.symbol} (${order.purpose}): not sent: ${w}; it stays armed and is checked again in 30 seconds.`);
        this.desk.update(order,{status:'armed',waiting:w,nextCheckAt:Date.now()+30000});return;}
      // Item 3a: KIS's balance at the send shows fewer cash shares free than the app's own (a share sold at KIS, or another
      // stop's sale not yet in the balance). Tried again for the shares free then, never more than its own quantity. None
      // free: closed as not needed only when that balance shows none held; held but all in another sale (the app's or yours
      // at KIS), it stays armed and waits, as behind another open order, said once (review of item 3, point 7).
      if(isStop&&ready&&error?.message==='EXCEEDS_LOT'&&order.side==='Sell'&&!order.credit){const free=Number(error.available),heldNow=Number(error.held);
        if(Number.isFinite(free)&&free<1){if(Number.isFinite(heldNow)&&heldNow<1)return note('cancelled',`Not needed: KIS's balance shows no ${order.symbol} shares held now.`);
          retire();const w='its shares are all in another sale';if(order.waiting!==w)this.log(order.id,'System','Conditional order · waiting',`${order.side} ${order.quantity} ${order.symbol} (${order.purpose}): not sent: KIS's balance shows its shares held but all in another sale; it stays armed and is checked again in 30 seconds.`);
          this.desk.update(order,{status:'armed',waiting:w,nextCheckAt:Date.now()+30000});return;}
        return stopRetry('EXCEEDS_LOT',`KIS's balance shows ${Number.isFinite(free)?`only ${free}`:'fewer'} ${order.symbol} shares free, fewer than the app's own balance`,Number.isFinite(free)?{freeCap:free}:{});}
      if(f.kind==='temporary'&&unsent)return f.code==='SESSION_CLOSED'?(retire(),closed()):retry(f.code);
      const left=proposal?` Proposal ${proposal.id} was not sent${at==='Ready'?'':` (its status: ${at??'unknown'})`}.`:' Nothing was proposed.';
      if(f.kind==='internal'){this.log(order.id,'System','Conditional order · internal error',`${order.side} ${order.quantity} ${order.symbol}: ${f.type}${f.where?` at ${f.where}`:''}. This is a fault in the app, not a broker or risk refusal.`);
        return note('rejected',unsent?`Internal error in the app (INTERNAL_ERROR, ${f.type}${f.where?` at ${f.where}`:''}).${left} Nothing was sent to the broker.`:`Internal error in the app (INTERNAL_ERROR, ${f.type}${f.where?` at ${f.where}`:''}) after proposal ${proposal.id} reached status ${at}: it may be at the broker. Check the order list before arming another.`,{failure:f});}
      if(f.kind==='uncertain'||!unsent)return note('submitted',`The broker's reply was unclear (${f.code}): not confirmed as accepted or filled. New orders on this account wait until KIS order history confirms it; it is not retried.`,{proposalId:proposal?.id??null,brokerStatus:at,unconfirmed:true,failure:f});
      if(f.kind==='broker')return note('rejected',`The broker rejected it (${f.code}${f.brokerCode?`, KIS ${f.brokerCode}${f.brokerMessage?`: ${f.brokerMessage}`:''}`:''}).${left}`,{failure:f});
      if(['BUYBACK_BLOCKED','BUYBACK_UNKNOWN'].includes(error?.message)&&typeof error.detail==='string')return note('rejected',`${error.detail}${left}`,{failure:f});
      if(error?.message==='RISK_DATA_UNAVAILABLE'&&error.detail===require('./settlement-check.cjs').LIMIT_BASE_REASON)return note('rejected',`Not sent: ${error.detail}.${left}`,{failure:f});
      return note('rejected',`An app order check refused it (${f.code}).${left}`,{failure:f});}
  }
  // Settles an automatic-order slot from the engine's record of the order (1.5.48 audit, A6): released only when it shows
  // nothing was sent (still Ready, waiting for approval, or refused by the app before sending); otherwise used.
  settleAutoSlot(slot,record){if(!slot)return;const s=record?.status??null,reason=record?.reason??null;
    const unsent=s==='Ready'||s==='Rejected'&&['SESSION_CLOSED','CREDIT_PATH_UNVERIFIED','ORDER_NOT_SENT'].includes(reason)||reason==='APPROVAL_REQUIRED'&&s!=='Submitting';
    this.guardrails.settleSlot(slot,unsent?'released':'used',{status:s,...(reason?{reason}:{})});}
  // ATR(14) for a trailing stop's distance (T2): completed daily bars only, so a bar of the exchange's current day is left
  // out. {value, date of the last bar used} or null.
  // R6: the regular-session test the trailing high uses (trackTrailing), for the price a trail starts from at arming.
  trailRegular(){const {regularOpen}=require('./market-hours.cjs');return (market,t)=>{const closed=new Set([...(this.closedDays??[]),...(this.officialClosedDays?.()??[])]);return regularOpen(market,t,closed);};}
  // R6 review A: the last completed U.S. day's close, from a daily read made after that day ended (the cache row's time);
  // null without one.
  trailLastClose(symbol,now=Date.now()){try{const T=require('./trailing-stops.cjs'),c=this.series?.cached?.(symbol),bars=c?.value?.closes;if(!Array.isArray(bars)||!Number.isFinite(c?.at))return null;
    const today=T.dayOf(now,'US'),readDay=T.dayOf(c.at,'US'),bar=bars.filter(b=>typeof b?.date==='string'&&b.date<today&&b.date<readDay&&b.close>0).at(-1);return bar?{close:Number(bar.close),date:bar.date}:null;}catch{return null;}}
  // Round 2, point 2: before a U.S. trail is armed, the daily bars are read fresh when the cached read is from an earlier New
  // York day (an evening read does not cover that day as complete); otherwise the usual warm-up.
  async warmTrail(symbol){const T=require('./trailing-stops.cjs');if(!/:/.test(symbol))return this.warmSeries([symbol]);
    try{const c=this.series?.cached?.(symbol);if(!Number.isFinite(c?.at)||T.dayOf(c.at,'US')<T.dayOf(Date.now(),'US'))await this.series?.ensure(symbol,true);else await this.series?.ensure(symbol);}catch{}}
  trailAtr(symbol){try{const T=require('./trailing-stops.cjs');const bars=this.series?.closes(symbol);if(!Array.isArray(bars))return null;const today=T.dayOf(Date.now(),T.marketOf(symbol));
    const done=bars.filter(b=>String(b?.date??'')<today);const v=require('./indicators.cjs').atr(done,14);return Number.isFinite(v)&&v>0?{value:Math.round(v*10000)/10000,date:done.at(-1)?.date??null}:null;}catch{return null;}}
  // One tracking step for every armed trailing stop (electron/trailing-stops.cjs, step T1): regular-session quotes only,
  // the two-check rule, and a row write only when the level moves by a tick. Never throws; a failure skips that order.
  trackTrailing(scope=this.watchScope(),now=Date.now()){const T=require('./trailing-stops.cjs');const {regularOpen}=require('./market-hours.cjs');this.trailMemory??=new Map();
    let quotes=[];try{quotes=this.watchQuotes(now);}catch{}const closed=new Set([...(this.closedDays??[]),...(this.officialClosedDays?.()??[])]);
    // T3: trailSeen (this run, per order): when tracking last stepped, when a quote was last accepted, and since when the
    // regular session has been open, for the gap test and "not tracked since"; trailCatching: catch-ups in flight.
    this.trailSeen??=new Map();this.trailCatching??=new Set();
    for(let o of this.desk.orders(scope)){if(!o.trail&&o.trailWanted&&o.linkedBuy){this.trailAtFill(o,now);continue;}if(!o.trail)continue;try{const market=T.marketOf(o.symbol),regular=t=>regularOpen(market,t,closed);
      // A plan stop starts trailing once its purchase has filled, from the fill price (ruling 4).
      if(o.trail.awaitingFill){const lp=this.linkedPurchase(o);if(!(lp?.filled>=1))continue;o=this.desk.update(o,T.startFromFill(o,{fillPrice:Number(lp.record?.fillPrice),now,etp:this.desk.etp(o.symbol)}));this.trailSeen.set(o.id,{stepAt:now,acceptedAt:null,regularSince:null});continue;}
      const seen=this.trailSeen.get(o.id),gap=!seen||now-seen.stepAt>T.GAP_MS;const s={stepAt:now,acceptedAt:seen?.acceptedAt??null,regularSince:regular(now)?(seen?.regularSince??now):null};this.trailSeen.set(o.id,s);
      // After a gap (app started, auto trading resumed, a long pause), or a catch-up whose bars could not be read and whose
      // retry is due: the catch-up runs first; the order is not tracked until it is done.
      // R6: a U.S. day still due (its bar was unfinished at the last catch-up) is caught up at the first check on a later day.
      const retry=o.trail.catchUp?.status==='unavailable'&&now>=(o.trail.catchUp.retryAt??0),due=T.due(o.trail,market,now);
      if((gap||retry||due)&&!this.trailCatching.has(o.id)){void this.catchUpTrail(o.id,{scope,from:gap?(seen?.stepAt??o.trail.watchedAt):null,now});continue;}
      if(this.trailCatching.has(o.id))continue;
      const quote=quotes.find(q=>q.symbol===o.symbol),accepted=T.usable(quote,{market,now,regular});if(accepted)s.acceptedAt=now;
      const r=T.step(o,quote,{now,regular,memory:this.trailMemory,etp:this.desk.etp(o.symbol)});
      let patch=r?.patch??null;const t=patch?.trail??o.trail;
      // "not tracked since" (review T1 note): no accepted quote for over 5 minutes inside a regular session.
      const base=Math.max(s.acceptedAt??0,s.regularSince??Infinity);
      if(!accepted&&s.regularSince!=null&&now-base>300000&&!t.notTrackedSince)patch={...(patch??{}),trail:{...t,notTrackedSince:base}};
      else if(accepted&&t.notTrackedSince){const {notTrackedSince,...rest}=t;patch={...(patch??{}),trail:rest};}
      if(!patch)continue;this.desk.update(o,patch);for(const e of r?.events??[])this.log(o.id,'System',e.title,e.body);}catch{}}}
  // The plan verdicts of this account's reviews since Seoul midnight, oldest first, for the verdict check (plan-gap.cjs
  // verdictIssues): verdict rows only, read with json_extract, no whole payloads. Empty on any failure.
  verdictsToday(now=Date.now()){try{const day=require('./kis-activity.cjs').seoulDate(now);const since=Date.parse(day+'T00:00:00+09:00');const key=this.accountTag()?.key??null;
    return this.db.prepare("SELECT json_extract(payload,'$.decision.planVerdicts') v,json_extract(payload,'$.scope') s,json_extract(payload,'$.account.key') k FROM (SELECT rowid r,payload FROM reviews ORDER BY rowid DESC LIMIT 120) WHERE json_extract(payload,'$.timestamp')>=? ORDER BY r").all(since)
      .filter(r=>r.s===this.config.scope&&(r.k??null)===key&&r.v).flatMap(r=>{try{const v=JSON.parse(r.v);return Array.isArray(v)?v:[];}catch{return [];}});}catch{return [];}}
  // The review's quotes with each traded stock's price set to the price its order was placed at: the baseline the price
  // trigger and the watches measure moves from (found in live use).
  tradedBaselineQuotes(quotes=[]){const t=this.reviewTraded;if(!t?.size)return quotes;return quotes.map(q=>{const x=t.get(q.symbol);return x?.price>0?{...q,price:x.price}:q;});}
  // Once a traded stock's order fills, its baseline becomes the fill price; an order that ended without one drops out.
  // Never throws.
  applyFillBaselines(scope){try{for(const [symbol,t] of this.tradedBaselines??[]){const lp=this.linkedPurchase({symbol,linkedBuy:{id:t.id,market:t.market}});if(!lp)continue;
      const fill=Number(lp.record?.fillPrice);if(lp.filled>=1&&fill>0){this.lastPrices.set(symbol,fill);this.watches.rebase(scope,[{symbol,price:fill}]);this.tradedBaselines.delete(symbol);}else if(lp.ended)this.tradedBaselines.delete(symbol);}}catch{}}
  // A plan stop armed without its planned trail (trailWanted): once its purchase has filled, the trail is added from the
  // fill price; a purchase that ended without a fill price, or a trail that still fails its checks, keeps the fixed stop,
  // and the reason replaces the old one (Home's "Needs you" goes on listing it). Never throws.
  trailAtFill(o,now=Date.now()){try{const lp=this.linkedPurchase(o);if(!(lp?.filled>=1))return;const fill=Number(lp.record?.fillPrice);
      if(!(fill>0)&&!lp.ended)return;
      const r=this.desk.trailAtFill(o,{fillPrice:fill,config:this.config,atr:sym=>this.trailAtr(sym)});
      if(r.patch){const n=this.desk.update(o,r.patch);(this.trailSeen??=new Map()).set(n.id,{stepAt:now,acceptedAt:null,regularSince:null});this.log(n.id,'System',`Trailing stop armed · ${n.symbol}`,`At the fill of its purchase: ${require('./trailing-stops.cjs').armedText(n)}`);return;}
      this.desk.update(o,{trailWanted:null,trailNotUsed:`${r.reason} (checked again at the fill)`});this.log(o.id,'System','Plan stop stays without trailing',`${o.quantity} ${o.symbol}: ${r.reason}. It stays a fixed stop at ${o.conditions[0]?.value}.`);}catch{}}
  // The catch-up for one trailing stop (T3): its daily bars read fresh, unless a capital change is known in the gap (review
  // D, Korean listings with OpenDART filings). Never throws; the order stays armed at its level whatever happens.
  // Queued (review T3, question 2): catch-ups read their daily bars one at a time, so ten stops at Start make ten reads in
  // turn, not at once. Each order is marked at once, so it is not tracked while it waits; its stop still fires as usual.
  catchUpTrail(id,opts){this.trailCatching??=new Set();this.trailCatching.add(id);const run=()=>this.runCatchUp(id,opts);this.trailCatchChain=(this.trailCatchChain??Promise.resolve()).then(run,run);return this.trailCatchChain;}
  async runCatchUp(id,{scope,from,now=Date.now()}){const T=require('./trailing-stops.cjs');
    try{const o=this.desk.orders(scope).find(x=>x.id===id);if(!o?.trail)return;const start=T.catchUpStart(o.trail);
      const blocked=this.capitalChange(o.symbol,start,T.dayOf(now,T.marketOf(o.symbol)));let bars=null;if(!blocked)try{bars=await this.dailyBars?.(o.symbol)??null;}catch{bars=null;}
      const fresh=this.desk.orders(scope).find(x=>x.id===id);if(!fresh?.trail)return;
      let price=null;try{price=this.liveQuotes().find(q=>q.symbol===fresh.symbol)?.price??null;}catch{}
      const r=T.catchUp(fresh,bars,{now,from,price,blocked,etp:this.desk.etp(fresh.symbol),exchangeDay:T.usTradingDay});this.desk.update(fresh,r.patch);for(const e of r.events)this.log(id,'System',e.title,e.body);}
    catch{}finally{this.trailCatching.delete(id);}}
  // A known change in the share count of a Korean listing between two days (review D): a rights issue, bonus issue,
  // capital reduction, split or reverse split filed on OpenDART from 60 days before the gap. Daily highs are adjusted
  // prices, so they are not applied across it. Returns the reason, or null (also when the filings cannot be read).
  capitalChange(symbol,from,to){try{if(/:/.test(symbol)||!from)return null;const filings=this.capitalFilings?.(symbol);if(!Array.isArray(filings))return null;
    const since=new Date(Date.parse(from+'T00:00:00Z')-60*86400000).toISOString().slice(0,10);
    const hit=filings.find(f=>f&&typeof f.date==='string'&&f.date>=since&&f.date<=to&&/유상증자|무상증자|감자|주식분할|주식병합/.test(String(f.title??'')));
    return hit?`A capital change of ${symbol} was filed on ${hit.date} (${String(hit.title).slice(0,60)}).`:null;}catch{return null;}}
  // A stop on Korean shares sold outside the app (found in live use: the shares were sold in the KIS app and the stop
  // stayed armed). It acts only on evidence, on two balance readings at least 3 minutes apart (a lagging balance never
  // changes one): outside sales of the stock, less outside purchases, placed after the last reading that showed the
  // higher count (lastHeldAt; each sale explains a fall once, since the count it explains then becomes the baseline),
  // covering the fall from that count (lastHeld). Then: none held, the stop is closed; fewer held, it is reduced to them.
  // Several stops on one stock that together cover more than is held: none changes, you are asked (the app cannot tell
  // whose shares were sold). A fall no order explains (a balance that lists no holdings by mistake, for example) never
  // changes a stop: it stays armed and you are asked, once for each count. Not a trading-scope limit: it sends nothing.
  // Credit-lot orders, plan stops still waiting for their purchase, stocks the app sold or has an order on, U.S. stocks
  // and the paper account are left to their own rules. Returns the ids changed or asked about.
  closeStopsNotHeld(balance,now=Date.now(),outside=null){const at=Date.parse(balance?.timestamp??'');if(this.config.scope==='paper'||!Array.isArray(outside)||!Array.isArray(balance?.holdings)||!Number.isFinite(at))return [];
    let orders,mine;try{orders=this.desk.orders(this.watchScope());mine=this.live?.orders?.()??[];}catch{return [];}
    const OPEN=['Ready','Submitting','Uncertain','Accepted','Partially filled','Cancellation uncertain'],changed=[],plural=n=>`${n} share${n===1?'':'s'}`,num=id=>require('./order-chain.cjs').norm(id);
    const eligible=orders.filter(o=>o.side==='Sell'&&!o.credit&&!/:/.test(o.symbol)&&!(o.linkedBuy&&!o.linkedBuy.settled&&!(this.linkedPurchase(o)?.filled>=1)));
    const ask=(o,held,words)=>{if(o.notice?.kind==='ask'&&o.notice.held===held)return;this.desk.update(o,{notice:{kind:'ask',held,words,at:now}});this.log(o.id,'System','Conditional order · check',words);changed.push(o.id);};
    // Judged per purpose, as setOrder covers: a stop loss and a take profit on the same shares are each judged against them.
    for(const group of [...new Set(eligible.map(o=>o.symbol+'|'+o.purpose))]){const [symbol]=group.split('|');const stops=eligible.filter(o=>o.symbol+'|'+o.purpose===group),held=balance.holdings.find(h=>h.symbol===symbol)?.quantity??0,need=stops.reduce((n,o)=>n+o.quantity,0);
      // An app order still open explains a change in the count; a proposal past its approval time does not (it stays Ready
      // in the record but can no longer be sent: Home's rule, found in live use).
      const app=mine.some(r=>r.symbol===symbol&&(OPEN.includes(r.status)&&!(r.status==='Ready'&&!(r.expiresAt>now))||now-(r.createdAt??0)<600000||r.side==='Sell'&&r.filled>0&&stops.some(o=>(r.createdAt??0)>=(o.createdAt??0))));
      // Covered (or the app's own orders explain it): the count held is the new baseline; a question about an older count goes.
      if(app||held>=need){for(const o of stops){const patch={};if(o.shortSince)patch.shortSince=null;if(held>=1&&o.lastHeld!==held){patch.lastHeld=held;patch.lastHeldAt=at;}if(o.notice?.kind==='ask')patch.notice=null;if(Object.keys(patch).length)this.desk.update(o,patch);}continue;}
      const ready=stops.filter(o=>{if(!Number.isFinite(o.shortSince)){this.desk.update(o,{shortSince:at});return false;}return at-o.shortSince>=180000;});if(ready.length<stops.length)continue;
      if(stops.length>1){for(const o of stops)ask(o,held,`${o.purpose==='take_profit'?'Take-profit orders':'Stops'} for ${symbol} cover ${plural(need)} together and ${plural(held)} ${held===1?'is':'are'} held. The app cannot tell which stop the shares sold were for, so none is changed; change them on the Agent Desk.`);continue;}
      // Clock margin: KIS gives the order time by its clock, the balance its time by this PC's; a sale counts only when ordered a
      // minute after the baseline reading, so a small clock difference can only make the app ask, never reuse a sale.
      const o=stops[0],base=o.lastHeld??o.quantity,since=Math.max(o.lastHeldAt??0,o.createdAt??0)+(o.lastHeldAt?60000:0);
      const mineOut=(outside??[]).filter(f=>f.symbol===symbol&&f.outside?.kind==='cash'&&f.createdAt>=since);
      const sales=mineOut.filter(f=>f.side==='Sell'),sold=sales.reduce((n,f)=>n+f.filled,0)-mineOut.filter(f=>f.side==='Buy').reduce((n,f)=>n+f.filled,0);
      const ids=[...new Set(sales.map(f=>num(f.outside.orderId)))].join(', ');
      if(sold<1||sold<base-held){ask(o,held,held<1?`${o.purpose==='take_profit'?'Take-profit order':'Stop'} for ${symbol}: the balance shows none held and no order explains it. It stays armed; cancel it on the Agent Desk if you sold the shares.`:`${o.purpose==='take_profit'?'Take-profit order':'Stop'} for ${symbol}: the balance shows ${plural(held)} of the ${plural(o.quantity)} it covers, and no order explains it. It stays as it is; change it on the Agent Desk if you sold them.`);continue;}
      if(held<1){const words=`${o.purpose==='take_profit'?'Take-profit order':'Stop'} for ${symbol} (${plural(o.quantity)}) closed: you sold the shares outside the app (KIS order ${ids}); none are held.`;
        this.desk.update(o,{status:'cancelled',outcome:words,closedAt:now,closedNotHeld:true,shortSince:null,notice:{kind:'closed',words,at:now}});this.log(o.id,'System','Conditional order · closed',words);changed.push(o.id);continue;}
      const words=`${o.purpose==='take_profit'?'Take-profit order':'Stop'} for ${symbol} reduced from ${o.quantity} to ${plural(held)}: you sold ${plural(base-held)} outside the app (KIS order ${ids}).`;
      this.desk.update(o,{quantity:held,lastHeld:held,lastHeldAt:at,shortSince:null,notice:{kind:'reduced',words,at:now}});this.log(o.id,'System','Conditional order · reduced',words);changed.push(o.id);}
    return changed;}
  // What closeStopsNotHeld told you in the last day (closed, reduced, or a question) that you have not dismissed, for Home.
  stopNotices(now=Date.now()){let rows=[];try{const scope=this.watchScope();rows=[...this.desk.orders(scope),...this.desk.recentOrders(scope,20)];}catch{return [];}
    return rows.filter(o=>o.notice&&!o.notice.acknowledgedAt&&(o.notice.kind==='ask'?o.status==='armed':now-(o.notice.at??0)<86400000));}
  acknowledgeStopNotice(id){let rows=[];try{const scope=this.watchScope();rows=[...this.desk.orders(scope),...this.desk.recentOrders(scope,20)];}catch{return;}const o=rows.find(x=>x.id===id&&x.notice);if(o)this.desk.update(o,{notice:{...o.notice,acknowledgedAt:Date.now()}});}
  deskState(){const scope=this.watchScope();return {monitoringActive:this.conditionalMonitoringActive(),triggers:this.desk.triggers(scope),notes:this.desk.notes(scope),orders:this.desk.orders(scope),recentOrders:this.desk.recentOrders(scope,10),unprotected:this.unprotectedNow(scope),signInStops:(()=>{try{return this.desk.orders(scope).filter(o=>o.signInNoticeAt!=null).map(o=>o.symbol);}catch{return [];}})(),hitWaits:(()=>{try{return this.desk.orders(scope).filter(o=>o.hitWaitNoticeAt!=null&&o.waiting).map(o=>({symbol:o.symbol,why:o.waiting}));}catch{return [];}})(),planStopFailures:this.desk.planStopFailures(scope),firedTriggers:this.desk.rows('agent_triggers',scope,'fired').slice(0,5),whileStopped:this.whileStoppedState(),outsidePolls:this.outsidePolls(),shortLoanAlarms:(()=>{try{return this.shortLoanAlarms();}catch{return [];}})(),shortfall:(()=>{try{const {shorts}=this.shortBalance();return require('./short-rules.cjs').shortfall({shorts});}catch{return null;}})(),...(()=>{let stale=[];try{stale=this.staleWatched();}catch{}return stale.length?{stalePrices:stale,staleWhy:this.armedStaleWhy()}:{};})()};}
  // The purchase a plan stop is linked to (P1): its engine record, the shares it filled, and whether it has ended (filled,
  // cancelled, rejected, or a proposal that expired unsent). null when the record cannot be read.
  linkedPurchase(order,now=Date.now()){const l=order?.linkedBuy;if(!l)return null;const engine=(l.market??(/:/.test(order.symbol)?'US':'KR'))==='US'?this.usLive:this.live;let rec=null;try{rec=engine?.orders?.().find(r=>r.id===l.id)??null;}catch{rec=null;}if(!rec)return null;
    const ended=['Filled','Canceled','Rejected'].includes(rec.status)||rec.status==='Ready'&&Number.isFinite(rec.expiresAt)&&now>rec.expiresAt;return {record:rec,filled:Math.max(0,Number(rec.filled)||0),ended,status:rec.status==='Ready'&&ended?'expired':String(rec.status).toLowerCase(),reason:rec.reason??null};}
  // An order an automatic send refused before it reached KIS (it is still Ready): marked Rejected with the refusal's code,
  // and its linked stops synced at once (A(c), 2026-11-19). An order already past Ready (sent, uncertain) is not touched.
  endUnsent(engine,id,error){try{const code=require('./order-outcomes.cjs').codeOf(error)??'NOT_SENT';const rec=engine?.orders?.().find(r=>r.id===id);
      if(rec?.status!=='Ready')return false;engine.annotate?.(id,{status:'Rejected',reason:code,notSentAt:Date.now()});this.syncLinkedStops();return true;}catch{return false;}}
  // Linked stops follow their purchase once it ends (P1): nothing filled, the stop is cancelled with the reason; partly
  // filled, its quantity becomes what was bought. Unlinked orders are not touched.
  // The link caps a stop only until its purchase ends (found in live use: after a second purchase, every replacement of
  // the stop was cut back to the first purchase's shares, for the life of the stop). At the end it is sized once to what
  // was bought and the link is marked settled; a settled link caps nothing more, here or when the stop fires.
  syncLinkedStops(scope=this.watchScope()){this.settleEndedLinksOnce(scope);for(const o of this.desk.orders(scope)){if(!o.linkedBuy||o.linkedBuy.settled||o.side!=='Sell')continue;const p=this.linkedPurchase(o);if(!p||!p.ended)continue;
      if(p.filled<1){const unsent=Number.isFinite(p.record?.notSentAt);
        this.desk.update(o,{status:'cancelled',outcome:unsent?`Not needed: the purchase was not sent (${p.reason??'refused before sending'}).`:`Not needed: the purchase did not fill (it was ${p.status}${p.reason?`: ${p.reason}`:''}).`,closedAt:Date.now(),closedBy:'app'});
        this.log(o.id,'System','Conditional order · cancelled',`${o.side} ${o.quantity} ${o.symbol} (${o.purpose}): its purchase ${unsent?'was not sent':'did not fill'}.`);continue;}
      // Settling also ends any "cannot read its purchase" mark: the record was read (review of the linked-stop fix).
      const settled={...o.linkedBuy,settled:true,settledAt:Date.now()},clear={unreadableSince:null,unreadableNoticeAt:null};
      if(p.filled<o.quantity){this.desk.update(o,{quantity:p.filled,resizedFrom:o.quantity,linkedBuy:settled,...clear});this.log(o.id,'System','Conditional order · resized',`${o.side} ${o.symbol} (${o.purpose}): now ${p.filled}, the shares its purchase bought.`);}
      else this.desk.update(o,{linkedBuy:settled,...clear});}}
  // Once, at the first sync after the update that brought settled links: every armed stop an earlier version linked (no
  // v:2 on its link) whose purchase has ended with shares bought is marked settled as it stands, its quantity unchanged,
  // nothing re-armed. A link made since carries v:2 and is sized at its purchase's end as the rule says. Done only when every such
  // purchase could be read, so a record unreadable now is never sized later by the new rule.
  // Recorded per account scope, never while disconnected (review of the linked-stop fix: a first tick while disconnected
  // or on another account would have marked it done without reading the real account's stops).
  settleEndedLinksOnce(scope){if(!scope||/:disconnected$/.test(scope))return;this.linksSettledChecked??=new Set();if(this.linksSettledChecked.has(scope))return;const key='linked-stops-settled:'+scope;
    try{this.db.exec('CREATE TABLE IF NOT EXISTS app_once(id TEXT PRIMARY KEY,at INTEGER NOT NULL)');if(this.db.prepare('SELECT 1 FROM app_once WHERE id=?').get(key)){this.linksSettledChecked.add(scope);return;}
      let unreadable=false;for(const o of this.desk.orders(scope)){if(!o.linkedBuy||o.linkedBuy.settled||o.linkedBuy.v===2||o.side!=='Sell')continue;const p=this.linkedPurchase(o);if(!p){unreadable=true;continue;}
        if(p.ended&&p.filled>=1)this.desk.update(o,{linkedBuy:{...o.linkedBuy,settled:true,settledAt:Date.now(),settledBy:'update'},unreadableSince:null,unreadableNoticeAt:null});}
      if(!unreadable){this.db.prepare('INSERT OR IGNORE INTO app_once VALUES(?,?)').run(key,Date.now());this.linksSettledChecked.add(scope);}}catch{}}
  // A Buy's plan becomes a note on the symbol, and a stop-loss order when conditional orders are allowed.
  // The stop is armed when the purchase is proposed, so protection exists the moment a fill can happen, and is linked
  // to it (plan stop fixes P1-P3, artifacts/reviews/2026-11-11-agent-tools/plan-stop-fixes.md): it never sells more than
  // that purchase filled, so shares held before it are never sold by it; it may not stack beyond the shares held plus
  // those being bought; and a stop that could not be armed is said so, on Home, by phone alert and in the next review.
  // quotes: the review's quotes; placedAt: the price the purchase was placed at. Both are for the trail's price check.
  followPlan(scope,decision,reviewId,{proposalId=null,market=null,positions={},quotes=[],placedAt=null}={}){
    // A cash long entry only (Stage 3): a cover or margin trade gets no ordinary Sell stop, and a short's protection
    // would be a cover above the price on its own lot, a path not yet confirmed (electron/credit-paths.cjs).
    if(decision.action!=='Buy'||(decision.credit??'none')!=='none')return;
    const p=decision.plan;const day=seoulDate();
    const text=`Plan from ${day}: ${p.thesis} Invalid if: ${p.invalidation}. Stop ${p.stopPrice}${p.targetPrice?`, target ${p.targetPrice}`:''}, horizon ${p.horizonDays} days, confidence ${p.confidence}.`;
    const note=this.desk.saveNote(scope,{action:'set',symbol:decision.symbol,note:text,expiresInDays:Math.min(90,Math.max(1,p.horizonDays))});this.log(reviewId,'Tool','Trade plan saved',JSON.stringify(note));
    if(this.config.conditionalOrders&&p.stopPrice){const args={action:'add',id:'',symbol:decision.symbol,side:'Sell',quantity:decision.quantity,limitPrice:null,conditions:[{expr:`price("${decision.symbol}")`,op:'<=',value:p.stopPrice}],combine:'all',purpose:'stop_loss',expiresInHours:this.config.conditionalMaxHours,reason:`Stop from the trade plan of ${day}: ${p.invalidation}`.slice(0,300)};
      const opts={config:this.config,reviewId,positions:positions??{},...(proposalId?{link:{id:proposalId,market,quantity:decision.quantity}}:{})};
      // A plan whose stop trails (T3): armed with the trail, trailing from the fill. A trail that cannot be used (both
      // fields, out of bounds, no ATR or price) arms the fixed stop and says why (ruling 3); the Buy is not held back.
      const wants=require('./agent-desk.cjs').trailingAllowed(this.config)&&(p.trailPct!=null||p.trailAtrMultiple!=null);let stop,trailNotUsed=null;
      // The price the trail is checked against (found in live use): the review's own quote, then the price the
      // purchase was placed at, then the app's live quotes, which hold only stocks already held (main.cjs), so a stock
      // bought for the first time had none there and its trail was refused.
      if(wants){let price=null,q0=null;const ownQ=(quotes??[]).find(q=>q?.symbol===decision.symbol&&!q.stale),own=Number(ownQ?.price);
        if(own>0){price=own;q0=ownQ;}else if(Number(placedAt)>0)price=Number(placedAt);else try{price=this.formulaData(this.liveQuotes()).price(decision.symbol);}catch{}
        stop=this.desk.setOrder(scope,{...args,trail:{pct:p.trailPct??null,atrMultiple:p.trailAtrMultiple??null,activateAt:null}},{...opts,quotes:price>0?[q0??{symbol:decision.symbol,price}]:[],atr:sym=>this.trailAtr(sym),regular:this.trailRegular(),lastClose:(sym,at)=>this.trailLastClose(sym,at)});
        if(stop.status!=='armed'){const fixed=this.desk.setOrder(scope,args,opts);if(fixed.status==='armed'){trailNotUsed=stop.reason??'the trail was refused';stop=fixed;}}}
      else stop=this.desk.setOrder(scope,args,opts);
      if(stop.status==='armed'){this.log(reviewId,'Tool','Stop-loss armed from the plan',JSON.stringify(stop));const o=this.desk.orders(scope).find(x=>x.id===stop.id);
        // A stop linked to its purchase keeps the plan's trail (trailWanted): it is added at the fill, from the fill price,
        // when the trail's checks pass then (trackTrailing). Until then Home's "Needs you" lists it.
        if(trailNotUsed){if(o)this.desk.update(o,{trailNotUsed,...(o.linkedBuy?{trailWanted:{pct:p.trailPct??null,atrMultiple:p.trailAtrMultiple??null}}:{})});this.log(stop.id,'System','Plan stop armed without trailing',`${decision.quantity} ${decision.symbol} at ${p.stopPrice}: ${trailNotUsed}`);}
        else if(o?.trail)this.log(o.id,'System',`Trailing stop armed · ${o.symbol}`,require('./trailing-stops.cjs').armedText(o));
        return;}
      const reason=stop.reason??'the stop order was refused';this.log(reviewId,'System','Stop-loss NOT armed from the plan',`${decision.quantity} ${decision.symbol} at ${p.stopPrice}: ${reason} The purchase goes ahead without a stop order.`);
      try{this.desk.recordPlanStopFailure(scope,{symbol:decision.symbol,quantity:decision.quantity,reason,proposalId});}catch{}
      try{this.notify?.('plan-stop-'+(proposalId??reviewId),`The purchase of ${decision.quantity} ${decision.symbol} has no stop order: ${reason}`);}catch{}}
  }
  // Upcoming events from cached research, the macro calendar and computed options expiries.
  calendarState(days=21,extra=[]){try{const p=this.portfolioHoldings?.();const symbols=[...new Map([...(p?.holdings??[]).map(h=>[h.symbol,{symbol:h.symbol,name:h.name}]),...(this.discovery?.list?.()??[]).map(w=>[w.symbol,{symbol:w.symbol,name:w.name}]),...(this.calendarSymbols?.()??[]).map(e=>[e.symbol,e]),...extra.map(e=>[e.symbol,e])]).values()].slice(0,60);
    return require('./event-calendar.cjs').build({today:seoulDate(),days,macroCalendar:this.macro?.get?.()?.calendar??[],symbols,sources:sym=>this.calendarSource?.(sym)});}catch{return [];}}
  // Exposure, sizing and regime, computed locally from holdings, cached history and stress signals.
  riskContext(context){
    const pr=require('./portfolio-risk.cjs');const insights=require('./kis-insights.cjs');const ind=require('./indicators.cjs');const out={};
    try{
      const closes=this.indexCloses?.()??{};const daily=sym=>this.series?.closes(sym)??[];const beta=sym=>{const index=/:/.test(sym)?closes.SPX:closes.KOSPI;const m=insights.riskMetrics(daily(sym),index??[],[]);return m?.market?.beta??null;};
      const p=this.portfolioHoldings?.();
      if(p?.holdings?.length)out.portfolioExposure=pr.exposure(p.holdings,{daily,sector:sym=>this.sectorOf?.(sym)??null,beta,cashKRW:p.cashKRW});
      const fx=this.fx?.()?.usdKRW??null;const equity=p?.equityKRW??(context.environment==='kis'?context.equity:null);
      const rows=(context.universe??[]).map(u=>{const q=context.quotes?.find(r=>r.symbol===u.symbol);const c=daily(u.symbol);const atr=ind.atr(c,14);const us=/:/.test(u.symbol);const usMarket=(context.markets??[]).find(m=>m.market==='US');const cashKRW=us?(fx?((usMarket?.buyingPower?.usd??context.cash?.USD??(context.environment==='kis'&&context.currency==='USD'?context.cash:null))??NaN)*fx:NaN):(context.cash===null?null:typeof context.cash==='object'?context.cash?.KRW:context.currency==='KRW'?context.cash:NaN);return {symbol:u.symbol,price:q?.price??c.at(-1)?.close,atr,fx:us?fx:1,cashKRW:Number.isFinite(cashKRW)?cashKRW:undefined,...(!us&&cashKRW===null?{cashUnknown:true}:{})};}).filter(r=>r.atr&&r.price&&r.fx);
      const sizing=pr.sizing({equityKRW:equity,riskPct:this.config.sizingRiskPct,atrMultiple:this.config.sizingAtrMultiple,rows});if(sizing?.rows.length)out.positionSizing=sizing;
      const g=this.regimeState();if(g)out.marketRegime={regime:g.regime,score:g.score,components:g.components.map(({name,value,reading,asOf,stale,note})=>({name,value,reading,...(asOf?{asOf}:{}),...(stale?{stale:true}:{}),...(note?{note}:{})}))};
    }catch{}
    return out;
  }
  exposureState(){try{const p=this.portfolioHoldings?.();if(!p?.holdings?.length)return null;const pr=require('./portfolio-risk.cjs');const closes=this.indexCloses?.()??{};const daily=sym=>this.series?.closes(sym)??[];const insights=require('./kis-insights.cjs');return pr.exposure(p.holdings,{daily,sector:sym=>this.sectorOf?.(sym)??null,beta:sym=>insights.riskMetrics(daily(sym),(/:/.test(sym)?closes.SPX:closes.KOSPI)??[],[])?.market?.beta??null,cashKRW:p.cashKRW});}catch{return null;}}
  regimeState(){
    const pr=require('./portfolio-risk.cjs');const closes=this.indexCloses?.()??{};const macro=this.macro?.get?.()??null;const cached=this.marketOverviewCache?.()??null;const market=cached?.value??null;
    const breadth=market?require('./market-freshness.cjs').breadthFreshness(cached.at,Date.now(),{closedDays:new Set([...(this.closedDays??[]),...(this.officialClosedDays?.()??[])])}):null;
    const ch=(c,k)=>c&&c.length>k?(c.at(-1).close/c.at(-1-k).close-1)*100:null;const series=id=>macro?.series?.find(s=>s.id===id);
    const kospi=closes.KOSPI??[];const sma50=kospi.length>=50?kospi.slice(-50).reduce((a,b)=>a+b.close,0)/50:null;const oil=series('US_WTI');const hy=series('US_HY_SPREAD');
    const oilHist=oil?.history??[];
    return pr.regime({vix:closes.VIX?.at(-1)?.close??series('US_VIX')?.value??null,vix5dChangePct:ch(closes.VIX,5),hySpread:hy?.value??null,hySpreadChange:hy?.change??null,advanceRatioPct:market?.breadth?.find(b=>b.index==='KOSPI')?.advanceRatioPct??null,kospiVs50dPct:sma50?(kospi.at(-1).close/sma50-1)*100:null,sox20dPct:ch(closes.SOX,20),oil20dPct:oilHist.length>=2?(oilHist.at(-1).value/oilHist[0].value-1)*100:null,breadth});
  }
  // Replays saved reviews with a change next to an unchanged baseline; no tools, no orders. Each call is metered.
  // C1 (artifacts/reviews/2026-11-13-c1-replay/review.md): the change may be a Claude trading model (medium) once a Claude dry run
  // has completed on this account, with the Anthropic key and its sharing switch; every refusal comes before any request,
  // the OpenAI baseline included (R5). A Claude run fails a row, not the run, on an answer the app does not accept or a
  // refusal (R6), and stops before a request that would take its measured spending past its cap (R3).
  replayPlan(options={}){
    const R=require('./replay.cjs');const instructions=typeof options.instructions==='string'?options.instructions.trim().slice(0,R.LIMITS.instructions):'';
    const models=require('./ai-models.cjs');const modelConfig=this.agentModel('trading');
    // A model change: the variant runs on another model and effort, the baseline on the configured one.
    let model=null;if(options.model&&typeof options.model==='object'){const m={openaiModel:String(options.model.openaiModel??''),reasoningEffort:String(options.model.reasoningEffort??'')};
      let vendor=null;try{models.settings(m);vendor=models.vendorOf(m.openaiModel);if(vendor==='anthropic'?!models.CLAUDE_TRADING_MODELS.includes(m.openaiModel)||m.reasoningEffort!=='medium':vendor!=='openai')throw 0;}catch{throw new Error('INVALID_MODEL_SETTINGS');}
      if(vendor==='anthropic'&&!this.completedClaudeDryRun())throw new Error('CLAUDE_DRY_RUN_REQUIRED');
      // Audit item 16: the variant's own vendor's key and sharing switch, whichever vendor (before: Claude's only).
      this.vendorAllowed(m.openaiModel);
      if(m.openaiModel!==modelConfig.openaiModel||m.reasoningEffort!==modelConfig.reasoningEffort)model=m;}
    // Audit item 16: the baseline runs on the trading model with saved reviews' KIS data: its vendor's key and sharing
    // switch (before: only the narrative model's key was checked, by replay's narrativeAvailable).
    this.vendorAllowed(modelConfig.openaiModel);
    // Instruction rewrite step 3: the change may be the proposed built-in text (the baseline keeps the current one).
    const variant={instructions,withoutNarrative:options.withoutNarrative===true,withoutEpisodes:options.withoutEpisodes===true,withoutRegime:options.withoutRegime===true,...(model?{model}:{}),...(options.proposedText===true?{proposedText:true}:{})};
    if(!variant.instructions&&!variant.withoutNarrative&&!variant.withoutEpisodes&&!variant.withoutRegime&&!variant.model&&!variant.proposedText)throw new Error('REPLAY_NO_CHANGE');
    const limit=Math.max(1,Math.min(R.LIMITS.reviews,Number(options.limit)||6));const day=v=>typeof v==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(v)?v:null;
    const reviews=this.db.prepare('SELECT payload FROM reviews ORDER BY rowid DESC LIMIT 400').all().map(r=>JSON.parse(r.payload));
    const picks=R.candidates({reviews,store:this.replays,events:this.loggedEvents?.()??[],from:day(options.from),to:day(options.to),limit});if(!picks.length)throw new Error('REPLAY_NOTHING');
    // A context saved before extendedSessions existed lacks it; with the proposed text it is filled from the current
    // settings on both sides (design 2.2), and the row says so.
    if(variant.proposedText)for(const pick of picks)if(!Array.isArray(pick.context.extendedSessions)){pick.context={...pick.context,extendedSessions:this.extendedSessions()};pick.filled=['extendedSessions'];}
    // Claude trading D-2: Claude on either side (the variant, or the baseline when the trading model is Claude) takes the
    // measured Claude path with its cap; the estimate and the costs are counted by each side's vendor, not by side.
    const vModel=variant.model??modelConfig,claudeSide=models.vendorOf(vModel.openaiModel)==='anthropic'&&Boolean(variant.model)?'variant':models.vendorOf(modelConfig.openaiModel)==='anthropic'?'baseline':null;
    const claude=claudeSide!=null;
    const capMicro=claude?Math.round(Math.max(0.01,Math.min(100,Number.isFinite(Number(options.capUSD))&&Number(options.capUSD)>0?Number(options.capUSD):3))*1e6):null;
    let estimate=null;if(claude){const bytes=c=>Buffer.byteLength(JSON.stringify(c));let c=0,o=0,reserved=0;
      const isClaude=m=>models.vendorOf(m.openaiModel)==='anthropic';let firstClaude=true;
      picks.forEach(pick=>{const v=R.applyVariant(pick.context,variant);for(const [m,ctx] of [[modelConfig,pick.context],[vModel,v]]){if(isClaude(m)){c+=R.estimateMicro(m.openaiModel,bytes(ctx),{first:firstClaude})??0;firstClaude=false;reserved=Math.max(reserved,models.reservation(m,ctx,{}));}else o+=R.estimateMicro(m.openaiModel,bytes(ctx))??0;}});
      estimate={reviews:picks.length,claudeUSD:Math.round(c)/1e6,openaiUSD:Math.round(o)/1e6,totalUSD:Math.round(c+o)/1e6,reservedPerClaudeUSD:Math.round(reserved)/1e6,capUSD:capMicro/1e6,basis:R.EST.basis};}
    return {R,models,modelConfig,variant,instructions,picks,claude,claudeSide,capMicro,estimate};
  }
  // The confirmation's figures for a Claude replay, with the same refusals as the run (nothing is sent).
  replayEstimate(options={}){const blocked=this.narrativeAvailable();if(blocked)throw new Error('REPLAY_UNAVAILABLE');const plan=this.replayPlan(options);if(!plan.claude)return null;return plan.estimate;}
  async replay(options={}){
    if(this.replaying)throw new Error('REPLAY_BUSY');const blocked=this.narrativeAvailable();if(blocked)throw new Error('REPLAY_UNAVAILABLE');
    const {R,models,modelConfig,variant,instructions,picks,claude,claudeSide,capMicro,estimate}=this.replayPlan(options);
    this.replaying=true;const id=R.newId();
    const decide=async(context,config=modelConfig,set)=>{const reserve=models.reservation(config,context,{maxBytes:models.reviewRefusalLimit({},config)});const d=seoulDate();
      const callId=require('node:crypto').randomUUID();this.reserveCall(config,reserve,callId,d,JSON.stringify({reviewId:id,model:config.openaiModel,reasoningEffort:config.reasoningEffort,reservedMicro:reserve,status:'pending',timestamp:Date.now(),kind:'replay'}));
      const n=R.replayOrders(context);// M-7 (c): what the saved review asked for, never more
      try{const r=await this.provider.request('decision',{context,options:{...config,research:false,...(set?{instructionSet:set}:{}),...(n>1?{moreOrders:n-1}:{})}});require('./ai-accounting.cjs').settle(this.db,'ai_usage',d,callId,r,'completed');const row=this.db.prepare('SELECT payload FROM ai_calls WHERE id=?').get(callId);const cost=row?JSON.parse(row.payload).accountedMicro??null:null;return {...r.decision,_usage:{model:config.openaiModel,effort:config.reasoningEffort,inputTokens:r.usage?.inputTokens??null,outputTokens:r.usage?.outputTokens??null,costMicro:cost}};}catch(error){require('./ai-accounting.cjs').settle(this.db,'ai_usage',d,callId,error,'failed-or-uncertain');throw error;}};
    this.log(id,'Program','Replay',`Replaying ${picks.length} saved review${picks.length===1?'':'s'} with a change: ${[instructions&&'extra instructions',variant.withoutNarrative&&'without the narrative',variant.withoutEpisodes&&'without episodes',variant.withoutRegime&&'without the regime gauge and sizing',variant.model&&`on ${variant.model.openaiModel} (${variant.model.reasoningEffort} effort) instead of ${modelConfig.openaiModel} (${modelConfig.reasoningEffort})`,variant.proposedText&&'the proposed built-in text instead of the current one'].filter(Boolean).join(', ')}. No orders are placed.`);
    if(claude)return this.replayClaude({id,R,models,modelConfig,variant,picks,capMicro,estimate,claudeSide});
    try{
      const closes=this.indexCloses?.()??{};const rows=[];
      for(const pick of picks){
        const set=variant.proposedText?'proposed':undefined;const baseline=await decide(pick.context);const changed=await decide(R.applyVariant(pick.context,variant),variant.model??modelConfig,set);
        for(const d of [baseline,changed]){const symbols=R.symbolsOf(d);if(symbols.length)await this.warmSeries(symbols);}
        const score=d=>R.outcomeAll(d,pick.day,s=>this.series?.closes(s),s=>/:/.test(s)?closes.SPX:closes.KOSPI);
        rows.push({reviewId:pick.review.id,day:pick.day,approximate:pick.approximate,...R.textOf(pick,variant,modelConfig),original:R.brief(pick.review.decision),baseline:{decision:R.brief(baseline),explanation:baseline?.explanation?.slice(0,1200)??null,verdicts:baseline?.planVerdicts??[],usage:baseline?._usage??null,outcome:score(baseline)},variant:{decision:R.brief(changed),explanation:changed?.explanation?.slice(0,1200)??null,verdicts:changed?.planVerdicts??[],usage:changed?._usage??null,outcome:score(changed)},changed:JSON.stringify(R.brief(baseline))!==JSON.stringify(R.brief(changed))});
      }
      const run=this.replays.saveRun({id,timestamp:Date.now(),variant,rows,summary:R.summarize(rows)});this.log(id,'System','Replay finished',JSON.stringify(run.summary));return run;
    }catch(error){this.log(id,'System','Replay failed',/^[A-Z_]{3,40}$/.test(error.message)?error.message:'REPLAY_FAILED');throw error;}
    finally{this.replaying=false;}
  }
  // C1: a replay whose change is Claude. Each call is measured (cost, time); a failed side is kept with its reason (the
  // app's rule or the refusal record, local only) and the run goes on; the cap is checked before each request against the
  // measured spending so far plus that request's estimate; the Anthropic limit is checked by reserveCall as for any call.
  async replayClaude({id,R,models,modelConfig,variant,picks,capMicro,estimate,claudeSide='variant'}){const vModel=variant.model??modelConfig;
    const {settle}=require('./ai-accounting.cjs');const bytes=c=>Buffer.byteLength(JSON.stringify(c));let spentMicro=0,stopped=null;const rows=[];
    const call=async(context,config,set)=>{const reserve=models.reservation(config,context,{maxBytes:models.reviewRefusalLimit({},config)});const d=seoulDate();const callId=require('node:crypto').randomUUID();
      this.reserveCall(config,reserve,callId,d,JSON.stringify({reviewId:id,model:config.openaiModel,reasoningEffort:config.reasoningEffort,reservedMicro:reserve,status:'pending',timestamp:Date.now(),kind:'replay'}));
      const t0=Date.now();const record=()=>{const r=this.db.prepare('SELECT payload FROM ai_calls WHERE id=?').get(callId);return r?JSON.parse(r.payload):null;};
      const n=R.replayOrders(context);
      try{const r=await this.provider.request('decision',{context,options:{...config,research:false,...(set?{instructionSet:set}:{}),...(n>1?{moreOrders:n-1}:{})}});settle(this.db,'ai_usage',d,callId,r,'completed');const rec=record();
        if(models.vendorOf(config.openaiModel)==='anthropic')this.noteAnswerForm(r,'replay');
        return {decision:r.decision,usage:{model:config.openaiModel,effort:config.reasoningEffort,inputTokens:r.usage?.inputTokens??null,outputTokens:r.usage?.outputTokens??null,costMicro:rec?.accountedMicro??null,ms:Date.now()-t0,...(r.answerForm?{answerForm:r.answerForm}:{}),...(r.formFallback?{formFallback:true}:{}),...(r.textPartsDropped?.length?{textPartsDropped:r.textPartsDropped}:{})}};}
      catch(error){settle(this.db,'ai_usage',d,callId,error,'failed-or-uncertain');const rec=record();const usage={model:config.openaiModel,effort:config.reasoningEffort,inputTokens:rec?.usage?.inputTokens??null,outputTokens:rec?.usage?.outputTokens??null,costMicro:rec?.accountedMicro??null,ms:Date.now()-t0,...(error?.formFallback?{formFallback:true}:{}),...(['enforced','text'].includes(error?.answerForm)?{answerForm:error.answerForm}:{})};
        const code=/^[A-Z_]{3,40}$/.test(error?.message)?error.message:'AI_REQUEST_FAILED';
        if(rec?.status==='refused'&&rec.providerError)return {failure:{kind:'refused',code,providerError:rec.providerError},usage};
        const rule=answerRule(error);if(rule)return {failure:{kind:'not-accepted',...rule},usage};
        return {failure:{kind:'uncertain',code},usage};}};
    const side=(res,score)=>res.failure?{decision:null,explanation:null,verdicts:[],usage:res.usage,outcome:{excessPct:null,basis:'failed'},failure:res.failure}
      :{decision:R.brief(res.decision),explanation:res.decision?.explanation?.slice(0,1200)??null,verdicts:res.decision?.planVerdicts??[],usage:res.usage,outcome:score(res.decision)};
    const blockedSide=kind=>({decision:null,explanation:null,verdicts:[],usage:null,outcome:{excessPct:null,basis:'failed'},failure:{kind,code:kind==='limit'?'AI_BUDGET_EXHAUSTED':'REPLAY_CAP'}});
    try{
      const closes=this.indexCloses?.()??{};
      for(const [i,pick] of picks.entries()){
        const vctx=R.applyVariant(pick.context,variant);const score=d=>R.outcomeAll(d,pick.day,s=>this.series?.closes(s),s=>/:/.test(s)?closes.SPX:closes.KOSPI);
        if(spentMicro+(R.estimateMicro(modelConfig.openaiModel,bytes(pick.context))??0)>capMicro){stopped={reason:'cap',left:picks.length-i};break;}
        let base;try{base=await call(pick.context,modelConfig);}catch(error){if(error?.message==='AI_BUDGET_EXHAUSTED'){stopped={reason:'limit',left:picks.length-i};break;}throw error;}
        spentMicro+=base.usage?.costMicro??0;
        let changed=null;
        if(spentMicro+(R.estimateMicro(vModel.openaiModel,bytes(vctx),{first:i===0})??0)>capMicro){stopped={reason:'cap',left:picks.length-i-1};changed=blockedSide('stopped');}
        else{try{changed=await call(vctx,vModel,variant.proposedText?'proposed':undefined);spentMicro+=changed.usage?.costMicro??0;}catch(error){if(error?.message!=='AI_BUDGET_EXHAUSTED')throw error;stopped={reason:'limit',left:picks.length-i-1};changed=blockedSide('limit');}}
        for(const r of [base,changed]){const symbols=R.symbolsOf(r?.decision);if(symbols.length)await this.warmSeries(symbols);}
        const b=side(base,score),v=changed.failure&&!changed.usage?changed:side(changed,score);
        rows.push({reviewId:pick.review.id,day:pick.day,approximate:pick.approximate,...R.textOf(pick,variant,modelConfig),original:R.brief(pick.review.decision),baseline:b,variant:v,changed:Boolean(b.decision&&v.decision)&&JSON.stringify(b.decision)!==JSON.stringify(v.decision)});
        if(stopped)break;
      }
      const claudeResult=R.claudeSummary(rows,{estimate,stopped,capMicro,claudeSide});
      const run=this.replays.saveRun({id,timestamp:Date.now(),variant,rows,summary:{...R.summarize(rows),claude:claudeResult}});
      // The log line carries counts only: the rule texts stay on the stored run (local only, review R6).
      const {byRule:_rules,...counts}=claudeResult.answers;this.log(id,'System','Replay finished',JSON.stringify({reviews:rows.length,changed:run.summary.changed,claude:{answers:counts,basis:claudeResult.basis,formatFailures:claudeResult.formatFailures,measured:claudeResult.measured,...(stopped?{stopped}:{})}}));return run;
    }catch(error){this.log(id,'System','Replay failed',/^[A-Z_]{3,40}$/.test(error.message)?error.message:'REPLAY_FAILED');throw error;}
    finally{this.replaying=false;}
  }
  // Market narrative and similar past episodes, as the agents read them.
  storyContext(){const n=require('./narrative.cjs');const latest=this.narratives.latest();const view=n.agentView(latest);if(!view)return {};const vix=this.indexCloses?.()?.VIX?.at(-1)?.close??null;return {marketNarrative:view,similarEpisodes:this.episodes.similar(latest,{vix})};}
  // B3: the narrative's own model's key; it carries no account data, so no sharing switch (tests/claude-agents pins that).
  narrativeAvailable(){if(require('./ai-models.cjs').decisionMaker(this.config)!=='ai')return 'Choose the AI as the decision maker';const missing=this.missingKey(this.agentModel('narrative').openaiModel);if(missing)return `Add an ${missing} key in Connections`;if(this.claudeGateClosed('narrative'))return CLAUDE_GATE_REASON;return null;}
  // Builds the narrative from recent headlines and numeric signals; metered like any other AI call.
  async buildNarrative(trigger='User request'){
    if(this.narrating)throw new Error('NARRATIVE_BUSY');const blocked=this.narrativeAvailable();if(blocked){this.narrativeError=blocked;throw new Error('NARRATIVE_UNAVAILABLE');}
    if(trigger!=='User request'&&this.providerWaitFor(this.agentModel('narrative').openaiModel))throw new Error('PROVIDER_WAIT');// fix R2
    this.narrating=true;const id=require('node:crypto').randomUUID();const n=require('./narrative.cjs');
    try{
      const closes=this.indexCloses?.()??{};const labels=Object.fromEntries(Object.entries(require('./performance.cjs').INDEXES).map(([k,v])=>[k,v.label]));
      const signalList=n.signals({indexCloses:closes,labels,macro:this.macro?.get?.()??null,market:this.marketOverviewCache?.()??null});
      const stories=this.topStories();const storyItems=stories.flatMap((s,k)=>s.headlines.map(h=>({title:h.title,source:h.source,published:h.published,symbols:s.symbols??[],story:k})));
      const headlineList=n.headlines([...storyItems,...this.newsEvents.list(300),...this.news.map(item=>({...item,symbols:[]}))]);
      const previous=this.narratives.latest();
      const context={today:seoulDate(),signals:signalList,headlines:headlineList.map(({url,...h})=>h),...(stories.length?{topStories:stories.map((s,k)=>({story:k,terms:s.terms,outlets:s.outlets,timesUsual:s.timesUsual,firstSeen:s.firstSeen,latest:s.latest}))}:{}),previousNarrative:previous?{asOf:new Date(previous.timestamp).toISOString(),drivers:previous.drivers.map(({id,kind,title,themes,since})=>({id,kind,title,themes,since}))}:null};
      this.log(id,'Program',trigger==='User request'?'Market narrative':'Market narrative · '+trigger,`Summarizing ${headlineList.length} recent headlines against ${signalList.length} market signals.`);
      const modelConfig=this.agentModel('narrative');const models=require('./ai-models.cjs');
      const reserve=models.reservation(modelConfig,context,{maxBytes:120000,kind:'narrative'});const day=seoulDate();
      
      const callId=require('node:crypto').randomUUID(),record={reviewId:id,model:modelConfig.openaiModel,reasoningEffort:modelConfig.reasoningEffort,reservedMicro:reserve,status:'pending',timestamp:Date.now(),kind:'narrative'};
      this.reserveCall(modelConfig,reserve,callId,day,JSON.stringify(record));
      let response;try{response=await this.provider.request('narrative',{context,options:modelConfig});require('./ai-accounting.cjs').settle(this.db,'ai_usage',day,callId,response,'completed');}catch(error){require('./ai-accounting.cjs').settle(this.db,'ai_usage',day,callId,error,'failed-or-uncertain');throw error;}
      const narrative=n.validate(response.narrative,{signalIds:signalList.map(x=>x.id),headlineList,previous});
      const saved=this.narratives.save(narrative,{runId:id,trigger,model:response.model??modelConfig.openaiModel,headlines:headlineList.length,signals:signalList.length});
      this.log(id,'Agent','Market narrative',JSON.stringify({regime:saved.regime,summary:saved.summary,drivers:saved.drivers.map(d=>({kind:d.kind,title:d.title,confirmed:d.confirmed,themes:d.themes}))},null,2));
      this.log(id,'System','Review completed',JSON.stringify(response.usage??{}));
      this.detectEpisodes();this.narrativeError=null;return saved;
    }catch(error){this.narrativeError=require('./ai-errors.cjs').publicCode(error)??(/^[A-Z_]{3,40}$/.test(error.message)?error.message:'NARRATIVE_FAILED');this.log(id,'System','Market narrative failed',this.narrativeError);throw error;}
    finally{this.narrating=false;}
  }
  // Episodes from large index moves; the day's narrative and stress readings are attached.
  detectEpisodes(){try{const closes=this.indexCloses?.()??{};if(!Object.keys(closes).length)return [];const closeOn=(index,day)=>(closes[index]??[]).filter(r=>r.day<=day).at(-1)?.close??null;
    return this.episodes.detect(closes,{narrativeAt:day=>this.narratives.at(day),signalsAt:day=>({VIX:closeOn('VIX',day),SOX:closeOn('SOX',day)}),since:new Date(Date.now()-120*86400000).toISOString().slice(0,10)});}catch{return [];}}
  narrativeState(){const latest=this.narratives.latest();return {latest,episodes:this.episodes.list().slice(0,20),similar:latest?this.episodes.similar(latest,{vix:this.indexCloses?.()?.VIX?.at(-1)?.close??null,limit:3,minScore:0.2}):[],busy:Boolean(this.narrating),blocked:this.narrativeAvailable(),error:this.narrativeError??null,enabled:this.config.narrativeEnabled};}
  // AI scout: research the market, update the shortlist and write a portfolio plan. Runs alongside reviews; it never trades.
  scoutAvailable(){
    if(require('./ai-models.cjs').decisionMaker(this.config)!=='ai')return 'Choose the AI as the decision maker';
    {const missing=this.missingKey(this.agentModel('scout').openaiModel);if(missing)return `Add an ${missing} key in Connections`;}
    if(this.claudeGateClosed('scout'))return CLAUDE_GATE_REASON;
    if(this.config.scope==='paper')return 'The scout works with KIS accounts';
    if(!this.consentFor(this.agentModel('scout').openaiModel))return `Allow sharing KIS data with ${VENDOR_NAMES[this.vendorOf(this.agentModel('scout').openaiModel)]}`;
    if(!this.discovery)return 'Connect your KIS account';
    try{(this.config.scope==='us'?this.usLive:this.live)?.identity();}catch{return 'Connect your KIS account';}
    return null;
  }
  // What a trading review may know about briefing the scout; null when the scout cannot run or is not in use.
  scoutBriefState(scope){
    if(this.scoutAvailable())return null;const plan=this.scoutStore.latest(scope);
    if(!this.config.scoutEnabled&&!this.config.scoutAiRequests&&!(plan&&Date.now()-plan.timestamp<=36*3600000))return null;
    const status=this.scoutStore.requests(scope,seoulDate());const open=this.briefs.open(scope);
    return {runAllowed:Boolean(this.config.scoutAiRequests)&&!this.scouting&&!this.pendingScout&&status.remainingToday>0&&!status.nextAllowedAt,...(this.config.scoutAiRequests?{remainingRunsToday:status.remainingToday}:{runRequests:'turned off'}),...(status.nextAllowedAt&&this.config.scoutAiRequests?{nextRunAllowedAt:new Date(status.nextAllowedAt).toISOString()}:{}),...(this.scouting?{running:true}:{}),
      ...(this.config.scoutEnabled?{scheduledRuns:require('./scout-timing.cjs').nextTimes(this.config,this.scoutMarkets(),Date.now(),this.scoutSessionOpts()).map(x=>x.text+' KST')}:{}),openBriefs:open.map(b=>({id:b.id,asOf:new Date(b.timestamp).toISOString(),asked:b.asked.slice(0,200)}))};
  }
  // A brief from a trading review: saved for the next scout run, and optionally a request to run after this review.
  briefScout(scope,args,reviewId){
    if(scope!==this.watchScope())return {status:'rejected',reason:'The account changed.'};
    const state=this.scoutBriefState(scope);if(!state)return {status:'rejected',reason:'The scout is not available.'};
    const brief=require('./scout-feedback.cjs').normalizeBrief(args);
    if(!brief)return {status:'rejected',reason:args?.request==='run'?'A short reason is required.':'The brief is empty.'};
    let run='not requested';
    if(brief.request==='run'){
      const status=this.scoutStore.requests(scope,seoulDate());
      run=!this.config.scoutAiRequests?'not started: run requests are turned off':this.scouting||state.running?'not started: a scout run is already in progress':this.pendingScout?'not started: a scout run is already requested':status.remainingToday===0?'not started: the daily limit of requested runs is reached':status.nextAllowedAt?'not started: too soon after the last requested run':!brief.reason?'not started: a reason is required':'scheduled';
    }
    const record=this.briefs.add(scope,brief,{reviewId:reviewId??null});
    if(run==='scheduled'){this.scoutStore.noteRequest(scope,seoulDate());this.pendingScout={scope,reason:brief.reason};}
    return {status:'saved',briefId:record.id,run,note:run==='scheduled'?'A scout run starts after this review ends and will answer this brief.':'The next scout run will answer this brief.'};
  }
  startRequestedScout(){const pending=this.pendingScout;this.pendingScout=null;if(!pending||this.disposed||pending.scope!==this.watchScope()||this.scouting)return;void this.scout('Requested by review · '+pending.reason.slice(0,80)).catch(()=>{});}
  // Scout timing (step A4): the markets a scheduled run can be for, and the calendar options its times are read with.
  // One check for a due scheduled scout run (called from the tick); returns what it did, for tests.
  scoutTick(now=Date.now()){if(!(this.config.scoutEnabled&&!this.backgroundPaused&&!this.scouting&&!this.scoutAvailable()))return null;{const retried=this.scoutRetryTick(now);if(retried)return retried;}const scope=this.watchScope();const timing=require('./scout-timing.cjs');const opts=this.scoutSessionOpts();const slot=timing.dueSlot(this.config,this.scoutMarkets(),now,opts);if(slot&&this.scoutStore.lastSlot(scope)!==slot.id&&now-(this.lastScoutAttempt??0)>=600000){this.scoutStore.markSlot(scope,slot.id);const late=timing.lateness(slot,now,opts);if(!late.onTime){this.log(randomUUID(),'Program','Scout run dropped · '+slot.label,late.reason);return {slot,dropped:late.reason};}const rule=timing.skipRule(slot,this.lastScoutRun(scope,opts),now,opts);if(rule.skip){this.log(randomUUID(),'Program','Scout run skipped · '+slot.label,rule.reason);return {slot,skipped:rule.reason};}
    {const wait=this.providerWaitFor(this.agentModel('scout').openaiModel,{},now);if(wait){const why=this.providerWaitText(this.agentModel('scout').openaiModel,wait);this.log(randomUUID(),'Program','Scout run skipped · '+slot.label,why);return {slot,skipped:why};}}// fix R2
    this.lastScoutAttempt=now;const note=[late.note,rule.reason].filter(Boolean).join('. ');void this.scout('Scheduled',{slot:{market:slot.market,label:slot.label,...(note?{note}:{})}}).catch(error=>this.noteScoutRetry(slot,error));return {slot,ran:true};}return null;}
  // One retry of a scheduled scout run that KIS refused in passing (audit 2026-11-19, B(1)): two minutes later, once
  // per slot, never while a review runs or an order is being sent (it waits), and dropped as a late slot is when it is
  // no longer on time (scout-timing lateness). A retry that fails too stands as the failure. Errors before the AI request
  // only, so a retry costs no AI call.
  noteScoutRetry(slot,error,now=Date.now()){if(!SCOUT_RETRY_CODES.includes(error?.message)||!slot?.id)return null;if(this.scoutRetryDone?.has(slot.id))return null;
    (this.scoutRetryDone??=new Set()).add(slot.id);this.scoutRetry={slot,at:now+SCOUT_RETRY_MS,code:error.message,...(/^[A-Z0-9_-]{1,24}$/.test(error.brokerCode??'')?{brokerCode:error.brokerCode}:{})};return this.scoutRetry;}
  scoutRetryTick(now=Date.now()){const r=this.scoutRetry;if(!r||now<r.at)return null;
    if(this.busy||this.scouting||this.live?.busy||this.usLive?.busy)return {waiting:true};this.scoutRetry=null;
    const late=require('./scout-timing.cjs').lateness(r.slot,now,this.scoutSessionOpts());
    if(!late.onTime){this.log(randomUUID(),'Program','Scout retry dropped · '+r.slot.label,late.reason);return {dropped:late.reason};}
    const code=r.code+(r.brokerCode?' '+r.brokerCode:'');this.log(randomUUID(),'Program',`Scout run · retry after ${r.code}${r.brokerCode?` (${r.brokerCode})`:''}`,`The account read was refused by KIS (${code}) at the scheduled run of "${r.slot.label}"; trying once more.`);
    this.lastScoutAttempt=now;void this.scout('Scheduled',{slot:{market:r.slot.market,label:r.slot.label,retry:true}}).catch(()=>{});return {retried:true};}
  // The latest scout run for the skip rule: when it finished and which markets its research covered. Plans saved before
  // A4 have no focus recorded; theirs is the clock rule at the time they finished (what those runs used).
  lastScoutRun(scope,opts=this.scoutSessionOpts()){const p=this.scoutStore.latest(scope);if(!p)return null;return {finishedAt:p.timestamp,focus:Array.isArray(p.focus)?p.focus:require('./scout.cjs').researchFocus(this.scoutMarkets(),p.timestamp,opts).markets};}
  scoutMarkets(){return this.config.scope==='kis'?['KR']:this.config.scope==='us'?['US']:['KR','US'];}
  scoutSessionOpts(){return {closedDays:new Set([...(this.closedDays??[]),...(this.officialClosedDays?.()??[])])};}
  // The screens of the latest run (a failure newer than the plan keeps its own), for the Scout panel when it opens them.
  scoutScreens(){return this.scoutStore.latestScreens(this.watchScope())??{runId:null,failed:false,at:null,screens:[]};}
  scoutState(){const scope=this.watchScope();const timing=require('./scout-timing.cjs');const due=timing.dueSlot(this.config,this.scoutMarkets(),Date.now(),this.scoutSessionOpts());return {enabled:this.config.scoutEnabled,times:timing.nextTimes(this.config,this.scoutMarkets(),Date.now(),this.scoutSessionOpts()).map(x=>x.text),busy:Boolean(this.scouting),blocked:this.scoutAvailable(),lastError:this.scoutError??null,lastErrorDetail:this.scoutErrorDetail??null,failedAfter:this.scoutStore.failedAfter(scope),lastSlot:this.scoutStore.lastSlot(scope),dueSlot:due?.id??null,latest:this.scoutStore.latest(scope),screenRun:this.scoutStore.screensSummary(scope),screens:(()=>{try{return this.screenStatus?.()??null;}catch{return null;}})(),briefs:this.briefs.open(scope).map(({id,timestamp,request,asked})=>({id,timestamp,request,asked})),scorecard:this.scoutScorecardState(scope),planHoldings:this.scoutPlanHoldings(scope),planOverview:(()=>{try{return this.planOverview(scope);}catch{return null;}})()};}
  // The Scout panel's two muted lines (the planner's ruling, 2026-12-01): held stocks whose target was carried because the
  // run did not restate it (notRestated, with when it was set), and held stocks with no target in the plan at all.
  scoutPlanHoldings(scope){try{const plan=this.scoutStore.latest(scope)?.plan;if(!plan)return null;const targets=plan.targets??[];const inPlan=new Set(targets.map(t=>t.symbol));
    const held=Object.entries(this.brokerPositions()??{}).filter(([,p])=>p?.quantity>0).map(([s])=>s);
    return {notRestated:targets.filter(t=>t.notRestated).map(t=>({symbol:t.symbol,carriedFrom:t.carriedFrom??null})),notInPlan:held.filter(s=>!inPlan.has(s))};}catch{return null;}}
  scoutScorecardState(scope){return this.stateCached('scoutScorecard:'+scope,()=>this.scoutScorecardUncached(scope));}
  scoutScorecardUncached(scope){try{const board=this.scoutScorecard.build(scope,this.briefs.feedback(scope,0));return {summary:board.summary,minSample:board.minSample,picks:board.picks.slice(0,20).map(({symbol,name,role,pickedAt,endedAt,benchmark,horizons,acted,feedback})=>({symbol,name,role,pickedAt,endedAt,benchmark,horizons,acted,feedback}))};}catch{return null;}}
  // focus: the markets this run focuses on (researchFocus over every market of the scope, before any account is read).
  async scoutAccount(focus=this.scoutMarkets()){
    // What each account may buy: cash in its own currency and whether leveraged or inverse products are allowed.
    const products=engine=>{try{const p=engine?.exposure?.policy(engine.identity());const access=require('./exposure.cjs').leveragedAccess(p?.leveragedEtps);return p?{leveragedOrInverseEtps:access.allowed?{allowed:true,maxPctOfEquity:p.leveragedEtps.maxPctOfEquity,maxHoldingDays:p.leveragedEtps.maxHoldingDays,singleStockAllowed:p.leveragedEtps.singleStock===true}:{allowed:false,reason:access.reason}}:null;}catch{return null;}};
    // The orders armed now for each holding (scout stop levels, 2026-11-25), in the review's own view: a trailing stop's
    // level as it stands, not the level the scout's previous plan named. Cash holdings only: a short's cover stop is not a
    // holding's order, and short lots are not in positions. Nothing with conditional orders off.
    const armed=new Map();if(this.config.conditionalOrders){let orders=[];try{orders=this.desk.orders(this.watchScope());}catch{orders=[];}const {armedView}=require('./agent-desk.cjs');
      for(const o of orders){if(o.credit)continue;const {side,quantity,purpose,conditions,combine,expires,trail}=armedView(o,this.config);(armed.get(o.symbol)??armed.set(o.symbol,[]).get(o.symbol)).push({side,quantity,purpose,conditions,combine,expires,...(trail?{trail}:{})});}}
    const pick=(c,engine)=>({market:c.market??'KR',currency:c.currency,equity:c.equity,cash:c.cash,...(typeof c.automaticExecutionEnabled==='boolean'?{automaticExecutionEnabled:c.automaticExecutionEnabled}:{}),...(c.buyingPower?{buyingPowerUSD:c.buyingPower.usd,integratedMargin:c.buyingPower.integratedMargin,...(c.buyingPower.wonRule?{wonRule:c.buyingPower.wonRule}:{})}:{}),...(products(engine)?{products:products(engine)}:{}),...((c.market??'KR')==='US'&&!((c.buyingPower?.usd??c.cash)>0)?{note:'No U.S. buying power: U.S. purchases need USD cash, or integrated margin with KRW cash.'}:(c.market??'KR')==='US'&&c.buyingPower?.integratedMargin?{note:'U.S. buys draw on KRW cash through integrated margin; that is the same money as the Korean account cash, so plan both markets from one pool.'}:{}),positions:Object.entries(c.positions??{}).map(([symbol,p])=>{const q=c.quotes?.find(x=>x.symbol===symbol);const value=q?q.price*p.quantity:null;return {symbol,name:c.universe?.find(u=>u.symbol===symbol)?.name??symbol,quantity:p.quantity,value,weightPct:value&&c.equity?Math.round(value/c.equity*1000)/10:null,...(armed.get(symbol)?.length?{armedOrders:armed.get(symbol)}:{})};})});
    if(this.config.scope==='kis')return [pick(await this.live.context(),this.live)];
    if(this.config.scope==='us')return [pick(await this.usLive.context(await this.refreshUS()),this.usLive)];
    // With both markets (audit 2026-11-19, B(1)): a Korean account that cannot be read is left out of the run when
    // the run does not focus on Korea; a run that focuses on Korea fails (a plan for a market it could not read is worse
    // than none) and its scheduled retry applies. Before, a Korean failure always ended the run. A failed U.S. read leaves
    // the U.S. out and the run goes on, in focus or not, as in every release: it reads the whole U.S. context (balance
    // and up to 20 quotes) and fails more easily, and a lasting failure there would otherwise stop every such run.
    const unavailable=(market,currency,error)=>({market,currency,status:'unavailable',reason:/^[A-Z_]{3,40}$/.test(error.message)?error.message:'REQUEST_FAILED'});
    let kr;try{kr=pick(await this.live.context(),this.live);}catch(error){if(focus.includes('KR'))throw error;kr=unavailable('KR','KRW',error);}
    let us;try{us=pick(await this.usLive.context(await this.refreshUS()),this.usLive);}catch(error){us=unavailable('US','USD',error);}
    return [kr,us];
  }
  async scout(trigger='User request',{slot=null}={}){
    if(this.scouting)throw new Error('SCOUT_BUSY');const blocked=this.scoutAvailable();if(blocked){this.scoutError=blocked;throw new Error('SCOUT_UNAVAILABLE');}
    // The provider wait (fix R2): an automatic scout run does not call a waiting provider; your own run still does.
    if(trigger!=='User request'&&this.providerWaitFor(this.agentModel('scout').openaiModel))throw new Error('PROVIDER_WAIT');
    this.scouting=true;const id=randomUUID();const scope=this.watchScope();
    // The run's screens: kept with its plan, or with its failure, so the panel shows what happened either way.
    const screens=[];
    try{
      const previous=this.scoutStore.latest(scope);
      // The run's focus before any account is read: which markets it must read (scoutAccount).
      const planned=require('./scout.cjs').researchFocus(this.scoutMarkets(),Date.now(),{...(slot?{slot}:{}),closedDays:new Set([...(this.closedDays??[]),...(this.officialClosedDays?.()??[])]),environment:this.live?.getConnection?.()?.snapshot?.environment??'mock',enabled:this.sessionOptions()}).markets;
      const accounts=await this.scoutAccount(planned);
      // Research only markets open or near their open or close; the others keep their previous targets.
      const scoutLib=require('./scout.cjs');const markets=[...new Set(accounts.filter(a=>a.status!=='unavailable').map(a=>a.market))];const focus=scoutLib.researchFocus(markets.length?markets:['KR'],Date.now(),{...(slot?{slot}:{}),closedDays:new Set([...(this.closedDays??[]),...(this.officialClosedDays?.()??[])]),environment:this.live?.getConnection?.()?.snapshot?.environment??'mock',enabled:this.sessionOptions()});
      const usTradable=accounts.some(a=>a.market==='US'&&a.status!=='unavailable'&&(a.buyingPowerUSD??a.cash)>0);
      const leads=this.sectorLeads?await this.sectorLeads(this.config.scope).catch(()=>null):null;
      const context={today:seoulDate(),userGuidelines:this.config.guidelines||null,researchFocus:focus,accounts,...(leads?{sectorLeads:leads}:{}),opportunitySet:{tradableMarkets:accounts.filter(a=>a.status!=='unavailable').map(a=>a.market),usStocksBuyable:usTradable,fxUSDKRW:this.fx?.()?.usdKRW??null,note:opportunityNote(accounts,usTradable)},watchlist:this.discovery.list().filter(({symbol})=>!focus.deferred.includes(scoutLib.marketOf(symbol))).map(({symbol,name,source,reason,pinned})=>({symbol,name,source,reason,pinned})),previousPlan:previous?{asOf:new Date(previous.timestamp).toISOString(),...previous.plan,targets:(previous.plan?.targets??[]).map(t=>{if(!focus.deferred.includes(scoutLib.marketOf(t.symbol)))return t;const f=this.carriedFacts({...t,carriedFrom:t.carriedFrom??new Date(previous.timestamp).toISOString()});return f?{...t,...f}:t;})}:null,macro:this.macro?.context()??null,news:this.newsContext(),...(()=>{const stories=this.storiesContext();return stories.length?{topStories:stories}:{};})()};
      // Item 8 stage (b): the plan by time as facts (both periods per holding, the scout's groups planned beside held), from the
      // plan in force; no instruction text. The full block, as the review gets it (about 3-5 KB; the largest scout request of
      // the last 8 days was about 120,000 bytes against SCOUT_REQUEST_BYTES, 180,000).
      try{const f=require('./plan-by-time.cjs').fromScoutAccounts(accounts,{usdKRW:this.fx?.()?.usdKRW??null,record:previous,fills:this.planFills(),now:Date.now()});if(f)context.planByTime=f;}catch{}
      // Stage L3: the lending facts for the scout too (Korea; its holdings and the plan's targets).
      {const syms=[...(accounts??[]).filter(x=>x&&(x.market??'KR')==='KR').flatMap(x=>(x.positions??[]).map(p=>p.symbol)),...((previous?.plan?.targets)??[]).map(t=>t?.symbol)];const l=this.lendingFacts(syms);if(l)context.lending=l;}
      // Feedback loop: open briefs from trading reviews, how earlier picks did, and the scout's own notes.
      const briefs=this.briefs.open(scope);if(briefs.length)context.briefs=briefs.map(b=>({id:b.id,asOf:new Date(b.timestamp).toISOString(),...(b.reason?{reason:b.reason}:{}),...(b.lookingFor?{lookingFor:b.lookingFor}:{}),...(b.avoid?{avoid:b.avoid}:{}),...(b.questions?{questions:b.questions}:{}),...(b.feedback?.length?{feedback:b.feedback}:{})}));
      const scorecard=this.scoutScorecard.context(scope,this.briefs.feedback(scope,0));if(scorecard)context.scorecard=scorecard;const lastVerdicts=this.db.prepare('SELECT payload FROM reviews ORDER BY rowid DESC LIMIT 40').all().map(r=>JSON.parse(r.payload)).find(r=>r.scope===this.config.scope&&r.account?.key===this.accountTag()?.key&&r.decision?.planVerdicts?.length&&Date.now()-r.timestamp<36*3600000);if(lastVerdicts)context.tradingVerdicts={asOf:new Date(lastVerdicts.timestamp).toISOString(),verdicts:lastVerdicts.decision.planVerdicts};
      // Open orders are not done: an acted verdict means an order was placed, not that it filled.
      {const open=this.pendingOrders();if(open.length)context.openOrders={orders:open.map(o=>this.openOrderView(o)),note:'These orders are placed but not filled: until they fill, the shares of a Sell are still held and a Buy has bought nothing. An acted trading verdict means an order was placed, not that it filled; positions are the holdings.'};}const deskNotes=this.annotatedNotes(this.desk.notes(scope).slice(0,15)).map(n=>({symbol:n.symbol||null,note:n.note,updated:new Date(n.updatedAt).toISOString(),...(n.accountStateConflict?{accountStateConflict:n.accountStateConflict}:{}),...(n.orderClaimUnverified?{orderClaimUnverified:n.orderClaimUnverified}:{})}));if(deskNotes.length)context.tradingNotes=deskNotes;const story=this.storyContext();if(story.marketNarrative)context.marketNarrative=story.marketNarrative;if(story.similarEpisodes?.length)context.similarEpisodes=story.similarEpisodes;const exposure=this.exposureState();if(exposure)context.portfolioExposure=exposure;const gauge=this.regimeState();if(gauge)context.marketRegime={regime:gauge.regime,score:gauge.score,components:gauge.components.map(({name,value,reading})=>({name,value,reading}))};const notes=this.scoutStore.retrospectives(scope);if(notes.length)context.retrospectives=notes;
      {const deferredTargets=(previous?.plan?.targets??[]).filter(t=>focus.deferred.includes(scoutLib.marketOf(t.symbol))).map(t=>({...t,carriedFrom:t.carriedFrom??new Date(previous.timestamp).toISOString()}));
        const stale=this.staleCarried(deferredTargets);if(stale.length)context.carriedNeedingReassessment=stale;}
      this.log(id,'Program',trigger==='User request'?'Scout run':'Scout run · '+trigger+(slot?' · '+slot.label:''),'Researching the market to update the shortlist and the portfolio plan. The scout does not trade.'+(slot?.note?' '+slot.note+'.':''));
      this.log(id,'Context','Supplied context',loggableContext(context));
      const modelConfig=this.agentModel('scout');
      const request=async({final,continuation})=>{
        const options={final,continuation,...modelConfig,maxBytes:scoutLib.SCOUT_REQUEST_BYTES};const models=require('./ai-models.cjs');
        const reserve=models.reservation(modelConfig,context,{...options,kind:'scout'});
        const day=seoulDate();
        
        const callId=randomUUID(),record={reviewId:id,model:modelConfig.openaiModel,reasoningEffort:modelConfig.reasoningEffort,reservedMicro:reserve,status:'pending',timestamp:Date.now(),kind:'scout'};
        this.reserveCall(modelConfig,reserve,callId,day,JSON.stringify(record));
        try{const response=await this.provider.request('scout',{context,options:{final,continuation,...modelConfig}});require('./ai-accounting.cjs').settle(this.db,'ai_usage',day,callId,response,'completed');this.noteAnswerForm(response,'scout');return response;}
        catch(error){require('./ai-accounting.cjs').settle(this.db,'ai_usage',day,callId,error,'failed-or-uncertain');throw error;}
      };
      // One screen run per scout run (its live-price bound is the run's); each script and what it printed is kept for the panel.
      const stale=()=>{if(this.disposed||scope!==this.watchScope())throw new Error('STALE_DECISION');};
      let screenRun=null;try{screenRun=typeof this.openScreenRun==='function'?this.openScreenRun({guard:stale}):null;}catch{screenRun=null;}
      const tools=scoutLib.focusTools(this.discovery,focus,{reassess:(context.carriedNeedingReassessment??[]).map(s=>s.symbol),guard:()=>{if(this.disposed||scope!==this.watchScope())throw new Error('STALE_DECISION');},screen:screenRun,screens});
      // An answer that says nothing (no summary or focus, or no target for a focused market you hold stocks in) is refused
      // and asked for once more; a second refusal fails the run and the previous plan stays (2026-11-18).
      const heldMarkets=accounts.filter(a=>a.status!=='unavailable'&&(a.positions?.length??0)>0).map(a=>a.market);
      const result=await scoutLib.runScout({request,tools,overheadBytes:require('./ai-client.cjs').scoutOverheadBytes(),watched:context.watchlist.map(e=>e.symbol),log:(kind,title,body)=>this.log(id,kind,title,body),
        check:plan=>scoutLib.planProblem(plan,{focus:focus.markets,heldMarkets})});
      if(this.disposed||scope!==this.watchScope())throw new Error('STALE_DECISION');
      const answered=this.briefs.answer(scope,result.plan.briefAnswers);const plan=scoutLib.wholeBasis(scoutLib.carryForward(this.priceTargets(result.plan),previous,focus.deferred,Date.now(),{reassessed:(context.carriedNeedingReassessment??[]).map(x=>x.symbol),held:accounts.filter(x=>x.status!=='unavailable').flatMap(x=>(x.positions??[]).map(p=>p?.symbol)).filter(Boolean)}));
      const saved=this.scoutStore.save(scope,plan,{runId:id,trigger,focus:focus.markets,instructions:require('./review-instructions.cjs').scoutRecord(context),model:result.model??modelConfig.openaiModel,usage:result.usage,research:result.metrics??null,rounds:result.rounds,...(result.retried?{retried:true}:{}),answered});try{this.scoutStore.saveScreens(scope,{runId:id,failed:false,screens});}catch{}this.scoutScorecard.record(scope,result.plan,saved.timestamp);
      // The answer as the model wrote it, before the checks, the cuts and the carry, for diagnosis (the planner's ruling, 2026-12-01:
      // a run's answer could not be read). One event in that run's research log, as the review's Decision is kept; sent
      // nowhere. Within the store's 32,000-character limit.
      if(result.answer!=null)try{this.log(id,'Agent','Scout answer (as written)',JSON.stringify(result.answer).slice(0,31000));}catch{}
      this.log(id,'Agent','Scout plan',JSON.stringify(plan,null,2));this.log(id,'System','Review completed',JSON.stringify(result.usage));if(result.metrics)this.log(id,'System','Research metrics',JSON.stringify(result.metrics));
      this.scoutError=null;return saved;
    }catch(error){this.scoutError=require('./ai-errors.cjs').publicCode(error)??(/^[A-Z_]{3,40}$/.test(error.message)?error.message:'SCOUT_FAILED');this.scoutErrorDetail=typeof error.detail==='string'?error.detail:null;this.log(id,'System','Scout failed',this.scoutError+(/^[A-Z0-9_-]{1,24}$/.test(error?.brokerCode??'')?' · KIS '+error.brokerCode:'')+(this.scoutErrorDetail?' · '+this.scoutErrorDetail:''));try{this.scoutStore.noteFailure(scope,{reason:this.scoutError,trigger});try{this.scoutStore.saveScreens(scope,{runId:id,failed:true,screens});}catch{}}catch{}if(error?.metrics)this.log(id,'System','Research metrics',JSON.stringify(error.metrics));throw error;}
    finally{this.scouting=false;}
  }
  syncLearning(){try{if(!this.learningSynced||this.stateCacheOff||this.learningSynced!==this.learningKey()){this.outcomes.sync();this.memory.sync({covers:this.shortFactsInForce()});this.reflections.sync();this.learningSynced=this.learningKey();}this.trials.observe(this.paper.getState().quotes,'paper');
      for(const [engine,quotes] of [[this.live,this.marketQuotes?.()??[]],[this.usLive,this.usQuotes??[]]]){if(engine){try{this.trials.observe(quotes,'broker',engine.identity());}catch(error){if(!['KIS_NOT_CONNECTED','ACCOUNT_CHANGED'].includes(error.message))throw error;}}}this.learningLastRun=Date.now();this.learningError=null;}catch{this.learningError='LOCAL_EVALUATION_FAILED';}}
  tick() {
    this.restoreClock();
    try{this.keepAliveTick();}catch{}
    try{this.sectorTick();}catch{}
    this.checkAiAlerts();// fix R3: one alert per AI outage or stall while a market is open
    if(!this.learningLastRun||Date.now()-this.learningLastRun>=15000)this.syncLearning();
    if(!this.busy&&!this.learningError&&!this.backgroundPaused&&!this.providerWaitFor(this.agentModel('reflection').openaiModel))void this.reflections.tick({...this.config,...this.agentModel('reflection'),shareKisAllowed:this.consentFor(this.agentModel('reflection').openaiModel),providerBudget:this.reflectionProviderBudget()},this.providerStatus.aiConnected,this.provider,this.log).catch(()=>{this.reflections.reason='Local reflection error';});
    const emergency=this.emergencyState();
    this.observeEmergency(emergency);this.lossWaits(Date.now(),emergency);
    if(emergency.active&&this.config.lossAction==='stop'&&(this.config.enabled||this.config.autoSubmit)&&!this.busy)this.trip('auto-stopped',`Auto trading stopped: daily loss limit reached in ${this.config.scope==='paper'?'the paper portfolio':emergency.activeMarkets.map(m=>m==='US'?'U.S.':'Korea').join(' and ')}. Positions and accepted broker orders are unchanged.`);
    this.digest.tick(this);
    for(const row of this.db.prepare('SELECT id,payload FROM paper_fills WHERE id NOT IN (SELECT id FROM reviewed_fills) ORDER BY seq LIMIT 20').all()) {
      const fill=JSON.parse(row.payload);this.db.prepare('INSERT INTO reviewed_fills VALUES(?)').run(row.id);
      if(fill.side==='Sell'&&fill.realized<0&&!this.db.prepare('SELECT id FROM paper_orders WHERE id=?').get(fill.orderId??''))this.db.prepare('INSERT INTO lessons(id,text) VALUES(?,?)').run(randomUUID(),`Candidate lesson: paper sale ${fill.symbol} realized a loss of KRW ${Math.abs(fill.realized)} after simulated fees. Inspect the linked decision, entry cost, slippage and market movement before drawing a causal conclusion. A loss alone does not establish a decision mistake.`);
    }
    // The narrative refreshes before the Korean open and after the close on weekdays, once per slot.
    if(this.config.narrativeEnabled&&!this.backgroundPaused&&!this.narrating&&!this.narrativeAvailable()){const slot=require('./scout.cjs').dueSlot('narrative');const last=this.db.prepare('SELECT slot FROM narrative_slots WHERE id=1').get()?.slot;if(slot&&slot!==last&&Date.now()-(this.lastNarrativeAttempt??0)>=600000){this.lastNarrativeAttempt=Date.now();this.db.prepare('INSERT INTO narrative_slots VALUES(1,?) ON CONFLICT(id) DO UPDATE SET slot=excluded.slot').run(slot);{const wait=this.providerWaitFor(this.agentModel('narrative').openaiModel);if(wait)this.log(randomUUID(),'Program','Market narrative skipped · '+slot,this.providerWaitText(this.agentModel('narrative').openaiModel,wait));else void this.buildNarrative('Scheduled').catch(()=>{});}}}
    // Scout runs follow their own weekday schedule, independent of trading reviews; each slot runs once.
    // Scheduled scout runs (step A4): the most recent switched-on slot of today from the session calendar, once. A slot
    // shortly after another scout run is skipped and logged, unless its market opened in between (scout-timing.cjs).
    this.scoutTick();
    // Desk checks every 5 seconds: conditional orders while auto trading is on, one at a time.
    // Schedule observation every 30 seconds while auto trading runs on KIS: records only (electron/schedule-observer.cjs).
    // The watchlist alert trial's rollback and completion checks, every 10 seconds while auto trading runs.
    // The check gap counts only from when auto trading is running (it pauses after a restart until resumed).
    if(!(this.sessionArmed&&this.config.enabled))this.trialWatchSince=null;
    if(this.trialRunning()&&this.sessionArmed&&this.config.enabled&&Date.now()-(this.lastTrialCheck??0)>=10000){this.lastTrialCheck=Date.now();this.trialWatchSince??=Date.now();try{const scope=this.watchScope();
      const {regularOpen}=require('./market-hours.cjs');const closedDays=new Set([...(this.closedDays??[]),...(this.officialClosedDays?.()??[])]);this.alertTrial.cover({regularOpen,closedDays});this.alertTrial.judge({regularOpen,closedDays});
      const r=this.alertTrial.monitor({busy:this.busy,since:this.trialWatchSince,held:Boolean(this.failedInput?.scope===scope)||emergency.active,marketsOpen:require('./market-hours.cjs').marketsFor(this.config.scope).some(m=>this.sessionOpen(m))});if(r)this.endTrial(r.end,r.detail);}catch{}}
    if(this.sessionArmed&&this.config.enabled&&this.config.scope!=='paper'&&Date.now()-(this.lastScheduleObservation??0)>=30000){this.lastScheduleObservation=Date.now();try{this.scheduleObserver.observe(this.scheduleState());}catch{}}
    const deskDue=Date.now()-(this.lastDeskCheck??0)>=5000;if(deskDue)this.lastDeskCheck=Date.now();
    if(deskDue&&this.config.scope!=='paper')try{this.syncLinkedStops();}catch{}
    if(deskDue&&this.config.scope!=='paper')try{this.syncShortStops();}catch{}
    if(deskDue)try{this.syncConditionalPermits();}catch{}
    if(deskDue&&this.config.scope!=='paper')try{this.syncHolds();}catch{}
    if(deskDue&&this.config.scope!=='paper')try{this.syncDayWaits();}catch{}
    if(deskDue)try{this.updateArmedWatch();}catch{}
    if(deskDue&&this.conditionalMonitoringActive()&&!this.firing){
      const scope=this.watchScope();const data=this.watchData();const formula=require('./formula.cjs');
      // Trailing stops move their level first (T1), so the check below reads the level as of this quote.
      if(this.config.trailingStops===true)this.trackTrailing(scope);
      // Short selling, the short's trail: only with short.trailingStop on (off by default).
      try{this.trackShortTrails(scope);}catch{}
      for(const order of this.desk.orders(scope)){if(order.nextCheckAt>Date.now())continue;const check=formula.checkConditions(order.conditions,order.combine,data);if(check.met){this.firing=true;void this.fireConditional(order).catch(()=>{}).finally(()=>{this.firing=false;});break;}
        // Review of item 3, point 1: a stop whose condition reads as not met ends its retries (the fire is not called then).
        // Only a condition actually read: a missing price is not a recovery.
        if(!(check.results??[]).some(r=>r.error||r.actual==null)){const patch={...(this.stopUnmetPatch(order)??{}),...(order.dayWait&&!order.dayWait.unmet?{dayWait:{...order.dayWait,unmet:true},...(order.waiting===DAY_WAIT?{waiting:null}:{})}:{})};if(Object.keys(patch).length)this.desk.update(order,patch);}}
    }
    // Open app orders follow the best bid or ask every 3 seconds while the app runs, auto trading on or not.
    // The buy-back block's cancels run on their own, tracking on or off.
    if(this.config.scope!=='paper'&&!this.cancellingBlocked&&Date.now()-(this.lastBlockedCheck??0)>=15000){this.lastBlockedCheck=Date.now();this.cancellingBlocked=true;void this.cancelBlockedBuys().catch(()=>{}).finally(()=>{this.cancellingBlocked=false;});}
    // With Order tracking off, the history is still read (syncHistories).
    if(this.config.orderTracking===false&&this.config.scope!=='paper'&&!this.syncingHistories&&Date.now()-(this.lastHistoryTick??0)>=3000){this.lastHistoryTick=Date.now();this.syncingHistories=true;void this.syncHistories().catch(()=>{}).finally(()=>{this.syncingHistories=false;});}
    if(this.config.orderTracking!==false&&this.config.scope!=='paper'&&!this.trackingOrders&&Date.now()-(this.lastTrack??0)>=3000){this.lastTrack=Date.now();this.trackingOrders=true;void this.trackOrders().catch(()=>{}).finally(()=>{this.trackingOrders=false;});}
    if(this.schedulerStatus().label!=='Monitoring')return;
    if(this.reviewRequested&&!this.busy&&this.config.scope!=='paper'&&Date.now()>=(this.reviewRequested.notBefore??0)){const r=this.reviewRequested;this.reviewRequested=null;this.triggerEvidence={kind:'placement',reason:r.reason};this.log(randomUUID(),'System',r.trigger,r.reason);void this.review(r.trigger).catch(()=>{});return;}
    // Order updates are noted every 5 seconds, also while markets are closed, and start a review when one can run.
    // Each order keeps its latest update; the queue belongs to the scope it was noted in.
    // M-1b: with "Review after an order update" off (the default), updates are still noted (so turning it on later starts
    // no review for old ones) but start no review of their own; the next scheduled or triggered review sees them.
    if(deskDue&&this.config.scope!=='paper'){const events=this.orderEvents();if(this.config.orderUpdateReviews!==true)this.orderQueue=null;else if(events.length){if(this.orderQueue?.scope!==this.config.scope)this.orderQueue={scope:this.config.scope,orders:new Map()};for(const o of events)this.orderQueue.orders.set(o.id,o);}}
    if(this.orderQueue&&this.orderQueue.scope!==this.config.scope)this.orderQueue=null;
    // While every market in scope is closed, nothing can execute: scheduled, news and agent-trigger reviews wait,
    // except one review shortly before the next open (unless set otherwise). Emergencies and your own requests still run.
    if(!emergency.active&&this.config.closedMarketReviews!=='keep'){const hours=this.marketHours();if(!hours.open){
      if(this.config.closedMarketReviews==='pre-open'&&hours.preOpen&&this.preOpenKey!==hours.preOpen.key&&!this.busy){this.preOpenKey=hours.preOpen.key;this.saveClock();void this.review('Pre-open review').catch(()=>{});}
      return;}}
    if(this.orderQueue?.orders.size&&!this.busy&&Date.now()-this.lastRun>=30000&&(held=>[...this.orderQueue.orders.values()].some(o=>!held.has(require('./size-retry.cjs').orderEventKey(o))))(this.heldEvents(this.watchScope()))){const list=[...this.orderQueue.orders.values()];this.orderQueue=null;this.orderTaken=new Map(list.map(o=>[o.id,o]));
      this.triggerEvidence={kind:'order',orders:list.map(o=>({id:o.id,symbol:o.symbol,market:o.market??'KR',side:o.side,quantity:o.quantity,filled:o.filled??0,status:o.status,fillPrice:o.fillPrice??null,placedAt:o.createdAt?new Date(o.createdAt).toISOString():null,...(o.takenByStop?.stopId&&o.status==='Canceled'?{cancelledFor:`the stop loss ${o.takenByStop.stopId}, which took back its shares`}:{})}))};
      {const {title,body}=this.orderUpdateLine(list);this.log(list[0].id,'System',title,body);}void this.review('Order update').catch(()=>{});return;}
    // Agent triggers: met conditions start a review with the values that met them.
    if(deskDue&&!this.busy&&this.config.scope!=='paper'&&Date.now()-this.lastRun>=60000){const open={KR:this.sessionOpen('KR'),US:this.sessionOpen('US')};const held=this.heldEvents(this.watchScope());const holding=this.config.notHeldPriceReviews==='never'?this.heldNow():null;const hit=this.desk.checkTriggers(this.watchScope(),this.formulaData(),t=>(!holding||require('./not-held.cjs').triggerLive('never',t.symbols,holding))&&!held.has('agent:'+t.id)&&(t.symbols??[]).every(sym=>open[/:/.test(sym)?'US':'KR']));if(hit){this.triggerEvidence={kind:'agent-trigger',trigger:{id:hit.trigger.id,name:hit.trigger.name,reason:hit.trigger.reason},results:hit.results};this.log(hit.trigger.id,'System','Agent trigger met',`${hit.trigger.name}: ${hit.results.map(r=>`${r.expr} = ${r.actual} (${r.op} ${r.value})`).join('; ')}`);void this.review('Agent trigger').catch(()=>{});return;}}
    const elapsed=Date.now()-this.lastRun,sinceStart=Date.now()-this.scheduleBase();
    if(emergency.active){if((this.lastEmergencyAttempt??0)<this.emergencyStartedAt||elapsed>=60000){this.lastEmergencyAttempt=Date.now();void this.review('Emergency loss response').catch(()=>{});}return;}
    if(elapsed<60000)return;
    // A Buy or Sell decided while its market was closed: a review about a minute after that market opens (design
    // 2026-12-21-open-review), once per market and open. Asked every 5 seconds; no waiting decision, nothing changes.
    // The tick watches the stops: a read that fails here never stops it (review 1, item 4).
    if(!this.busy&&Date.now()-(this.lastOpenCheck??0)>=5000){this.lastOpenCheck=Date.now();let due=null;try{due=this.openReviewDue();}catch{}if(due){this.openKeys={...(this.openKeys??{}),[due.market]:due.key};this.saveClock();
      const list=due.decisions.map(p=>({symbol:p.symbol,action:p.action,quantity:p.quantity,since:new Date(p.createdAt).toISOString()}));
      this.triggerEvidence={kind:'pending-decision',market:due.market,sessionStart:new Date(due.session.startAt).toISOString(),symbols:[...new Set(list.map(d=>d.symbol))],decisions:list,
        note:`These decisions were made while the ${due.market==='US'?'U.S.':'Korean'} market was closed, and it is open now. Decide each again on current prices, holdings, orders and risk checks; do not repeat one only because it was decided.`};
      this.log(randomUUID(),'System','Market open · waiting decisions',`${due.market==='US'?'The U.S.':'The Korean'} market is open: ${list.map(d=>`${d.action} ${d.quantity} ${d.symbol}`).join(', ')} ${list.length>1?'were':'was'} decided while it was closed; a review starts for ${list.length>1?'them':'it'} now.`);
      // The evidence goes into this review's context (EVIDENCE_TRIGGERS; review() takes it before its first wait) and is
      // cleared here, so no later review carries it. A review refused at entry decides nothing: said once (review 1, item 3).
      const evidence=this.triggerEvidence;
      void this.review('Market open · waiting decisions').catch(error=>{const why=OPEN_REFUSED[error?.message];if(why)this.log(randomUUID(),'System','Market open · decisions wait',`The review at the open did not start (${why}); ${list.length>1?'these decisions wait':'this decision waits'} for the next review.`);});
      if(this.triggerEvidence===evidence)this.triggerEvidence=null;return;}}
    const quotes=this.config.scope==='both'?[...(this.usQuotes??[]),...(this.marketQuotes?.()??[])]:this.config.scope==='us'?(this.usQuotes??[]):this.config.scope==='kis'?(this.marketQuotes?.()??[]):this.paper.getState().quotes;
    const scope=this.watchScope();if(this.lastWatchScope!==scope){this.lastPrices.clear();this.watchAlerts.clear();this.entryLevels.clear();this.lastWatchScope=scope;}
    this.applyFillBaselines(scope);
    let drift=this.priceTrigger(scope,quotes,Date.now(),{skipLevels:this.heldEvents(scope)});
    const sizeFailed=this.failedInput?.scope===scope?this.failedInput:null;
    if(drift&&sizeFailed&&!require('./size-retry.cjs').priceTriggerMoved(sizeFailed,drift,{tolerance:this.config.eventTolerancePct??3})){this.restoreEvents(scope,drift);if(!sizeFailed.priceHeld){sizeFailed.priceHeld=true;this.log(randomUUID(),'System','Price trigger held · size failure',`A price trigger (${drift.symbol??(drift.alerts??[]).map(a=>a.symbol).join(', ')}) was not rebuilt into a review: since the size failure at ${new Date(sizeFailed.at).toLocaleTimeString('en-GB',{timeZone:'Asia/Seoul'})} KST its price has not moved past the review gate's limit. Logged once.`);}drift=null;}
    if(drift)this.triggerEvidence=drift;
    if(!drift&&this.config.newsTrigger!=='off'&&Date.now()-(this.lastNewsTrigger??0)>=600000){const held=this.heldEvents(scope);const pending=this.newsEvents.pending(this.config.newsTrigger).filter(event=>!held.has('news:'+event.id)).slice(0,5);if(pending.length){this.lastNewsTrigger=Date.now();this.newsEvents.markTriggered(pending.map(event=>event.id));this.triggerEvidence={kind:'news',events:pending.map(({id,title,source,published,symbols,importance})=>({id,title,source,published,symbols,importance}))};void this.review('News event trigger').catch(()=>{});return;}}
    // Near the daily AI budget, scheduled reviews run at twice the interval instead of stopping.
    const interval=this.intervalMs();
    if(!drift&&sinceStart>=interval){const defer=this.deferForPendingOrder();if(defer){if(this.deferredAfter!==this.lastRun){this.deferredAfter=this.lastRun;const o=defer.orders[0];
      this.log(o.id,'System','Review waits for the pending order',`${o.side} ${o.quantity} ${o.symbol} is waiting at the broker (${o.status}${defer.orders.length>1?`, with ${defer.orders.length-1} more`:''}). The next review starts ${this.config.orderUpdateReviews===true?'when it fills, partly fills or is cancelled':'at the scheduled time once it has filled or been cancelled'}, on a price, news or agent trigger, when a market opens or closes, or at ${new Date(defer.until).toLocaleTimeString('en-GB',{hour:'2-digit',minute:'2-digit',timeZone:'Asia/Seoul'})} KST at the latest.`);}return;}}
    // One early retry after a review refused for its size before anything was sent; it waits for a pending order as a
    // scheduled review does, and it is a scheduled review in every other way.
    if(!drift&&sinceStart<interval){const early=this.earlyRetryAt();if(early!=null&&Date.now()>=early&&!this.busy&&!this.deferForPendingOrder()){
      // Marked before it starts: once per failure, also when review() refuses it at entry.
      this.failedInput.earlyTried=true;this.lastEarlyRetry={scope,at:Date.now()};void this.review('Scheduled review',undefined,{earlyRetry:true}).catch(()=>{});}return;}
    if(sinceStart>=interval||drift)void this.review(drift?'Price movement trigger':this.firstAfterStart?'Auto trading started':'Scheduled review').catch(()=>{});
  }
  approveLesson(id,approved){if(typeof id!=='string'||typeof approved!=='boolean')throw new Error('INVALID_REQUEST');this.syncLearning();if(this.learningError)throw new Error('LESSON_REVIEW_FAILED');const lifecycle=this.memory.lifecycle(id);if(lifecycle)this.memory.review(id,{expectedSignature:lifecycle.signature,action:approved?'approve':'retire'});else this.db.prepare('UPDATE lessons SET approved=? WHERE id=?').run(approved?1:0,id);return this.getState();}
}
// The scout's opportunity note: which listings can be bought, and whether each market's orders go out automatically
// (its automatic switch, buys and sales alike; R15 removed 2026-11-19). A market whose switch is off has its buys
// proposed to the user, not sent. accounts: the scout's accounts (scoutAccount); usTradable: U.S. buying power > 0.
function opportunityNote(accounts,usTradable){
  const manualOnly=accounts.filter(a=>a.status!=='unavailable'&&a.automaticExecutionEnabled===false).map(a=>a.market==='US'?'U.S.':'Korean');
  return (usTradable?'Both Korean and U.S. listings can be bought; compare them on the same footing. A U.S. buy is also counted against Korean won cash (wonRule on the U.S. account).':'Only Korean listings can be bought now. Korean-listed ETFs give exposure to foreign indexes (S&P 500, Nasdaq, China, Japan), commodities (gold, oil), bonds and the dollar.')
    +(manualOnly.length?` Automatic orders are off for the ${manualOnly.join(' and ')} account${manualOnly.length>1?'s':''} (automaticExecutionEnabled): a buy there is proposed to the user, not sent.`:'');}
// S4: a review's script budget (all its scripts, warm-up included), the daily-history warm-up's bounds, and the functions
// that read daily history.
Automation.REVIEW_SCRIPTS=Object.freeze({ms:60000,warmMs:10000,warmMax:24,warmNamed:6,history:/\b(close|change|ret|sma|ema|std|high|low|rsi|zscore|ratio_z|corr|avgvalue|atr|adx|macd|cci|stochrsi|ultimate|at)\s*\(/});
// The error code a settings save returns (runtime:configure): the codes the screen explains, else INVALID_SETTINGS.
// INTERVAL_RANGE_INVALID added with the user's interval range (review 1, item 1).
function settingsErrorCode(error){const m=String(error?.message??'');return m==='CLAUDE_NOT_ENABLED_FOR_TRADING'||/^CLAUDE_DRY_RUN_REQUIRED:(scout|narrative|compacting|reflection)$/.test(m)||/^CLAUDE_TRADING_(DRY_RUN|KEY|CONSENT|LIMITS|CONFIRM)$/.test(m)||m==='CLAUDE_MODEL_NOT_FOR_TRADING'||m==='INTERVAL_RANGE_INVALID'?m:'INVALID_SETTINGS';}
module.exports={settingsErrorCode,validationOf,loggableContext,dryRunSummary,dryRunMeasurement,answerRule,Automation,DEFAULTS,opportunityNote};
