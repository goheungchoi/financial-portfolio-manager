'use strict';
// Shared funding protection (Stage 1 of the 2026-11-05 settlement design, v3.3; the executable rules are listed in
// artifacts/reviews/2026-11-05-accounting/stage1-funding-spec.md). Korean and U.S. buys can draw on one KRW pool through
// integrated margin, so every buy's funding is a durable commitment in one ledger shared by both engines, checked
// under one process-wide lock against fresh balances before anything is sent.
// - A commitment is written before submission and changes only with the order record, in the same transaction
//   (LiveEngine.save). Nothing is released on time, on a later balance or on an empty order listing: only a
//   confirmed rejection with no shares filled releases a buy. Filled shares stay committed as filled-but-unpaid, and
//   an unfilled remainder stays committed until its cancellation and fills are final, which needs verified broker
//   semantics (U8) that Stage 1 does not have. Orders recorded before the ledger existed enter it the same way.
// - The funding route of a U.S. buy is not verified (U9), and that integrated margin is off is never inferred (equal
//   integrated and foreign buying-power figures can just mean no KRW is available). Unless a verified regime is set,
//   every U.S. commitment may be paid entirely in KRW: both checks run on the KRW pool, with every U.S. amount
//   revalued at the fresh rate plus the buffer on each check.
// - KIS's reported unsettled U.S. buy total enters the U.S. commitments once (it may include purchases outside the
//   app; Stage 1 attributes none of it to the app's own fills, so those count twice, conservatively).
// - A broker fill beyond what was committed marks the account over-committed: new buys are refused and an alert is
//   raised; sales are never checked here.
const FX_FRESH_MS=2*60000,BALANCE_FRESH_MS=2*60000,BUFFER=0.02,FALLBACK_FEE=0.01;
const OPEN=['Submitting','Uncertain','Accepted','Partially filled','Cancellation uncertain'];
const REGIMES=['unknown','integrated-usd-first','separate'];
const fail=(code,detail)=>Object.assign(new Error(code),{detail});
// Cash reading retry (artifacts/reviews/2026-12-22-cash-reading-retry, amendment 1). A balance read for the funding check
// may say how it went: READ_NOTE on the reading (a copy; the stored reading is never marked) is {timedOut, waitedMs} when
// it waited its turn at KIS for longer than its bound and the stored reading came back, {skippedBusy} when the read was
// skipped because KIS was busy, or {failed:code} when KIS's read failed and the stored reading came back. A read that is
// not usable (thrown, nothing, marked failed or skipped, or older than two minutes) is tried once more after RETRY_PAUSE_MS,
// bounded by RETRY_BOUND_MS; the Korean read, both attempts and the pause, ends READ_DEADLINE_MS after it was asked
// (review 1: the worst case was about 17 seconds). Not retried: a wait that timed out (a second wait would only wait on the same read), and the
// codes a second read cannot change (NOT_RETRIED). The check itself is unchanged: the reading it gets is still held to the
// two-minute rule, measured just before the check.
const READ_NOTE=Symbol.for('portfolio.fundingReadNote');
const RETRY_PAUSE_MS=1000,RETRY_BOUND_MS=8000,READ_DEADLINE_MS=10000;
const NOT_RETRIED=new Set(['ACCOUNT_CHANGED','TOKEN_EXPIRED','TOKEN_NOT_HELD','KIS_NOT_CONNECTED','BROKER_UNAVAILABLE']);
const codeOf=e=>/^[A-Z][A-Z0-9_]{2,63}$/.test(e?.message??'')?e.message:'UNKNOWN';
const LABEL={KR:'Korean',US:'U.S.'};
const baseAccount=key=>String(key??'').replace(/:US$/,'');
const marketOf=o=>o.market==='US'||String(o.accountKey??'').endsWith(':US')?'US':'KR';
class FundingLedger {
  // fresh(market): a fresh balance for that market (null when that market has no account); fx(): {usdKRW, timestamp};
  // regime: a verified funding regime, or null (unknown); alert(title, message).
  // krHold (item A): reading → its smallest cash figure in KIS's overnight state (settlement-check.cjs holdCash paired with
  // the last consistent reading), for a Korean reading that reaches the check without one (an engine's own prepared
  // balance).
  constructor(db,{clock=Date.now,fresh=null,balance=null,fx=null,regime=null,buffer=BUFFER,alert=null,krHold=null}={}){
    this.db=db;this.clock=clock;this.fresh=fresh;this.krHold=krHold;this.balanceOnly=balance;this.fxSource=fx;this.verifiedRegime=REGIMES.includes(regime)&&regime!=='unknown'?regime:null;this.buffer=buffer;this.alert=alert;this.queue=Promise.resolve();
    db.exec('CREATE TABLE IF NOT EXISTS funding_commitments(orderId TEXT PRIMARY KEY,account TEXT NOT NULL,market TEXT NOT NULL,payload TEXT NOT NULL);CREATE TABLE IF NOT EXISTS funding_events(id INTEGER PRIMARY KEY,at INTEGER NOT NULL,orderId TEXT,payload TEXT NOT NULL);CREATE TABLE IF NOT EXISTS funding_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL)');
    // What settled buys released of their filled part (S1a/S1b: by KIS evidence or by age; stage 2b.3's reconciliation
    // releases and reversals are gone since S4b-2/S5). Append-only; a commitment counts its amount less what was
    // released, never below its unfilled part. The citationId column (stage 2b.3) is kept, unread.
    db.exec(`CREATE TABLE IF NOT EXISTS funding_releases(id TEXT PRIMARY KEY,orderId TEXT NOT NULL,account TEXT NOT NULL,cents INTEGER NOT NULL,route TEXT,reconciliationId TEXT NOT NULL,at INTEGER NOT NULL,reason TEXT,citationId TEXT);
      CREATE TRIGGER IF NOT EXISTS funding_releases_no_update BEFORE UPDATE ON funding_releases BEGIN SELECT RAISE(ABORT,'funding_releases is append-only'); END;
      CREATE TRIGGER IF NOT EXISTS funding_releases_no_delete BEFORE DELETE ON funding_releases BEGIN SELECT RAISE(ABORT,'funding_releases is append-only'); END;`);
    if(!db.prepare('PRAGMA table_info(funding_releases)').all().some(c=>c.name==='citationId'))db.exec('ALTER TABLE funding_releases ADD COLUMN citationId TEXT');
  }
  regime(){return this.verifiedRegime??'unknown';}
  row(orderId){const r=this.db.prepare('SELECT payload FROM funding_commitments WHERE orderId=?').get(orderId);return r?JSON.parse(r.payload):null;}
  rows(account){return this.db.prepare('SELECT payload FROM funding_commitments WHERE account=?').all(baseAccount(account)).map(r=>JSON.parse(r.payload));}
  event(orderId,payload){this.db.prepare('INSERT INTO funding_events(at,orderId,payload) VALUES(?,?,?)').run(this.clock(),orderId,JSON.stringify(payload));}
  write(c){this.db.prepare('INSERT INTO funding_commitments VALUES(?,?,?,?) ON CONFLICT(orderId) DO UPDATE SET payload=excluded.payload').run(c.orderId,c.account,c.market,JSON.stringify(c));}
  // The cost per share of a buy in its currency: the estimate's net cash (fees included) per share, at the highest
  // price the order may carry (its limit, a confirmed revision, or one sent but not confirmed).
  static feeFactor(o){const est=o.costEstimate;return Math.max(1,est&&Number.isFinite(est.netCash)&&o.quantity>0&&o.limitPrice>0?-est.netCash/(o.quantity*o.limitPrice):1+FALLBACK_FEE);}
  static perShare(o){return Math.max(o.limitPrice??0,o.currentPrice??0,o.pendingRevision?.price??0,o.unconfirmed?.price??0)*FundingLedger.feeFactor(o);}
  // What an order commits now, from its record and the previous commitment. Stage 1 releases only a buy rejected with
  // no shares filled (KIS refused it at submission, the listing marks it rejected, or it was stopped before sending);
  // everything else committed stays committed.
  static commitment(o,prev=null,{pretracking=false}={}){
    // Short selling B3d-3: a cover is paid from the short's collateral (its proceeds), so it reserves no cash.
    if(o.side!=='Buy'||o.credit?.kind==='margin-buy'||o.credit?.kind==='cover')return null;
    // A Ready order commits nothing, unless the ledger reserved it for a submission under way.
    if(o.status==='Ready'&&prev?.state!=='reserved')return prev??null;
    const filled=Math.max(0,o.filled??0),quantity=Math.max(o.quantity??0,filled),per=FundingLedger.perShare(o);
    // Filled shares at the larger of KIS's net cash and the fill price with the estimated fees.
    const filledAmount=filled>0?Math.max(Number.isFinite(o.resultCosts?.netCash)?Math.abs(o.resultCosts.netCash):0,filled*(o.fillPrice??per)*FundingLedger.feeFactor(o)):0;
    let state,remainder=quantity-filled,reason;
    if(o.status==='Ready'){state='reserved';reason='reserved before submission';}
    else if(o.status==='Rejected'&&filled===0){state='released';remainder=0;reason='rejected with no shares filled';}
    else if(o.status==='Filled'){state='filled-unpaid';remainder=0;reason='filled; payment not yet evidenced';}
    else if(['Canceled','Rejected'].includes(o.status)){state=filled?'filled-unpaid':'cancel-reported';reason=`${o.status==='Canceled'?'cancellation':'rejection'} reported; final fills not verified (U8), so the unfilled ${remainder} stay committed`;}
    else if(['Submitting','Uncertain'].includes(o.status)){state='uncertain';reason='the order may have reached KIS';}
    else if(o.status==='Cancellation uncertain'){state='uncertain';reason='cancellation not confirmed';}
    else{state='open';reason='open at KIS';}
    // Committed shares never fall except by a conclusive rejection; more fills than were committed is over-commitment.
    const committedQty=state==='released'?0:Math.max(quantity,prev?.committedQty??0);
    const overCommitted=Boolean(prev?.overCommitted)||filled>Math.max(o.quantity??0,prev?.committedQty??0);
    const amount=state==='released'?0:Math.max(filledAmount+Math.max(0,committedQty-filled)*per,overCommitted?filledAmount:0);
    return {orderId:o.id,account:baseAccount(o.accountKey),market:marketOf(o),currency:marketOf(o)==='US'?'USD':'KRW',symbol:o.symbol,state,reason,committedQty,filledQty:filled,remainderQty:Math.max(0,committedQty-filled),
      perShare:Math.round(per*1e6)/1e6,amount:Math.round(amount*100)/100,overCommitted,pretracking:Boolean(prev?.pretracking||pretracking),status:o.status,updatedAt:Date.now()};
  }
  // Called by LiveEngine.save inside the order's own transaction.
  track(order,options={}){const prev=this.row(order.id);const next=FundingLedger.commitment(order,prev,options);if(!next)return null;
    if(prev&&JSON.stringify({...prev,updatedAt:0})===JSON.stringify({...next,updatedAt:0}))return prev;this.write(next);
    if(!prev||prev.state!==next.state||prev.amount!==next.amount)this.event(order.id,{kind:'commitment',from:prev?.state??null,to:next.state,amount:next.amount,currency:next.currency,reason:next.reason});
    if(next.overCommitted&&!prev?.overCommitted){this.event(order.id,{kind:'over-committed',filled:next.filledQty,committed:prev?.committedQty??null});try{this.alert?.('Funding over-committed',`${next.symbol}: KIS reports ${next.filledQty} shares filled, more than the ${prev?.committedQty??order.quantity} committed. New buys are refused until this is reviewed; sales are not affected.`);}catch{}}
    return next;}
  // First start: every order already recorded enters the ledger by the same rules, marked pre-tracking; a buy
  // reserved but never sent (Ready) is released, since it provably never reached KIS. Repeating it changes nothing.
  init(){
    const done=this.db.prepare("SELECT value FROM funding_meta WHERE key='bootstrapped'").get();
    let rows=[];try{rows=this.db.prepare('SELECT payload FROM live_intents').all().map(r=>JSON.parse(r.payload));}catch{}
    this.db.exec('BEGIN IMMEDIATE');try{
      if(!done){for(const o of rows)if(o.status!=='Ready')this.track(o,{pretracking:true});this.db.prepare("INSERT INTO funding_meta VALUES('bootstrapped',?)").run(String(this.clock()));this.event(null,{kind:'bootstrap',orders:rows.length});}
      const byId=new Map(rows.map(o=>[o.id,o]));
      for(const c of this.db.prepare('SELECT payload FROM funding_commitments').all().map(r=>JSON.parse(r.payload)))if(c.state==='reserved'&&(byId.get(c.orderId)?.status??'Ready')==='Ready'){this.write({...c,state:'released',amount:0,remainderQty:0,reason:'reserved but never sent (restart before submission)'});this.event(c.orderId,{kind:'commitment',from:'reserved',to:'released',reason:'never sent'});}
      this.db.exec('COMMIT');}catch(e){this.db.exec('ROLLBACK');throw e;}
  }
  // The filled part of a commitment in cents (its unfilled remainder excluded), and what was released of it.
  static filledCents(c){return c&&c.state!=='released'?Math.max(0,Math.round((c.amount-(c.remainderQty??0)*(c.perShare??0))*100)):0;}
  releasedCents(orderId){return this.db.prepare('SELECT COALESCE(SUM(cents),0) n FROM funding_releases WHERE orderId=?').get(String(orderId)).n;}
  // A commitment as it counts now: less what was released of its filled part.
  effective(c){const net=Math.min(Math.max(0,this.releasedCents(c.orderId)),FundingLedger.filledCents(c));
    return net?{...c,amount:Math.round(c.amount*100-net)/100,releasedUSD:net/100}:c;}
  // Settlement simplification S1a: a buy whose U.S. fill settled, by KIS evidence or by age (InFlight onSettled),
  // releases the filled part not yet released (funding_releases is append-only; its reconciliationId column holds
  // 'age:<orderId>' or 'evidence:<orderId>'), with event
  // 'released by age' or 'released by evidence'. The unfilled remainder of a live or cancelled order is not covered (U8).
  // Nothing left to release (already released, a sale, no commitment) does nothing, so a repeat is harmless.
  releaseSettled({orderId,why='age',at=this.clock(),citation=null}){if(!['age','evidence'].includes(why))throw new Error('INVALID_RELEASE');const row=this.row(String(orderId));if(!row||row.state==='released')return {cents:0};
    const left=Math.max(0,FundingLedger.filledCents(row)-this.releasedCents(orderId));if(!(left>0))return {cents:0};
    const reconciliationId=`${why}:${orderId}`,n=this.db.prepare('SELECT COUNT(*) n FROM funding_releases WHERE reconciliationId=?').get(reconciliationId).n;
    this.db.prepare('INSERT INTO funding_releases(id,orderId,account,cents,route,reconciliationId,at,reason,citationId) VALUES(?,?,?,?,?,?,?,?,?)').run(`${reconciliationId}:release${n?':'+(n+1):''}`,String(orderId),row.account,left,null,reconciliationId,at,why==='age'?'settled by age':'settled by evidence',typeof citation==='string'?citation.slice(0,500):null);
    this.event(String(orderId),{kind:why==='age'?'released by age':'released by evidence',cents:left});return {cents:left};}
  // Settlement simplification S1b: a Korean buy has no tracker piece, so its filled part is released by age here, at each
  // balance reading: 3 Korean business days after its order's trade day (the Seoul date the engine records; else the
  // Seoul date of acceptance or creation), from the KIS calendar (kr_calendar) with weekdays where it has no answer.
  // The unfilled remainder stays committed (U8). One savepoint: all of a reading's releases or none. Returns them.
  releaseAgedKR(account,{now=this.clock(),krOpen=null}={}){const B=require('./business-days.cjs');
    let open=krOpen;if(!open){let cal=new Map();try{cal=new Map(this.db.prepare('SELECT day,open FROM kr_calendar').all().map(r=>[r.day,Boolean(r.open)]));}catch{}open=d=>cal.has(d)?cal.get(d):null;}
    let orders=new Map();try{orders=new Map(this.db.prepare('SELECT payload FROM live_intents').all().map(r=>JSON.parse(r.payload)).map(o=>[String(o.id),o]));}catch{}
    const due=[];for(const c of this.rows(account)){if(c.market!=='KR'||c.state==='released')continue;if(!(FundingLedger.filledCents(c)-this.releasedCents(c.orderId)>0))continue;
      const o=orders.get(String(c.orderId)),at=Number.isFinite(o?.acceptedAt)?o.acceptedAt:o?.createdAt,tradeDay=/^\d{4}-\d{2}-\d{2}$/.test(o?.day??'')?o.day:Number.isFinite(at)?B.dateIn('KR',at):null;
      if(tradeDay&&B.agedOut('KR',{tradeDay,now,krOpen:open}).aged)due.push({orderId:String(c.orderId),tradeDay});}
    if(!due.length)return [];const out=[];this.db.exec('SAVEPOINT funding_kr_age');
    try{for(const d of due){const r=this.releaseSettled({orderId:d.orderId,why:'age',at:now});if(r.cents)out.push({...d,cents:r.cents});}this.db.exec('RELEASE funding_kr_age');}
    catch(e){this.db.exec('ROLLBACK TO funding_kr_age');this.db.exec('RELEASE funding_kr_age');throw e;}
    return out;}
  // Item B (the user, 2026-12-01: "Fix the double count"; artifacts/reviews/2026-12-01-phone-and-live-issues/itemB-design.md):
  // a filled Korean buy's funding is released by KIS's evidence, not only by age. KIS's D+2 cash (prvs_rcdl_excc_amt,
  // which kCash reads) nets a day's filled buys once KIS lists them, so keeping the commitment as well subtracted the
  // purchase twice. One reading R proves it, from KIS's own breakdown, for every app buy of a trade day together:
  // (1) R is consistent (no settlementCheck: neither the overnight state nor the relation off; not held or provisional;
  // every CORE field present), so its D+2 cash = deposit − buys + sales − fees; (2) R's buy total for that day
  // (thdt_buy_amt for R's own day, bfdy_buy_amt for the Korean business day before) is at least the gross amount of every
  // Korean buy fill of that day in KIS's order history, the app's and outside ones (a purchase made in KIS's app never
  // stands in for an app fill KIS has not counted yet), with each app order found there with its filled quantity;
  // (3) that history was read at or after R's time (or, for an earlier day, after that day's 20:00 KST close); R's day is a
  // Korean business day; the relation is checked here too; every counted amount is above 0 and KIS's total also covers the
  // app's own fills from its records; (4) R was taken at least 60 s after each counted fill was last seen (lastFillSeenAt, refreshed whenever an order's fills grow; else filledObservedAt), and the ledger's filled quantity is the order record's; (5) R is of this account. All of a day's app
  // buys are released by one reading, or none. Only the filled part, never more than filled (releaseSettled caps at
  // filled − released), never the unfilled remainder (U8); age stays the backstop and the two never double-release.
  // history: {rows(day): KIS order rows of the day, readAt(day): ms or null}. One savepoint. Returns the releases.
  releaseEvidenceKR(account,reading,history,{now=this.clock(),krOpen=null}={}){const B=require('./business-days.cjs'),{norm}=require('./order-chain.cjs'),{CORE,krCheck}=require('./settlement-check.cjs');
    const acc=baseAccount(account);if(!reading||baseAccount(reading.accountKey??'')!==acc||reading.settlementCheck||reading.settlementProvisional||reading.settlementHeld)return [];
    const raw=reading.raw??{};if(CORE.some(k=>!(typeof raw[k]==='number'&&Number.isFinite(raw[k]))))return [];
    // The guard does not depend on the caller: KIS's own relation is checked here too (planner's review of item B, 3).
    try{if(krCheck(raw))return [];}catch{return [];}
    const t=Date.parse(reading.timestamp??'');if(!Number.isFinite(t)||!history||typeof history.rows!=='function'||typeof history.readAt!=='function')return [];
    // The reading in use, at most 5 minutes old (it is also used right after a history read, planner's review of item B).
    if(now-t>300000||t>now+10000)return [];// and never stamped in the future (more than 10 s ahead; planner's review of item B)
    let open=krOpen;if(!open){let cal=new Map();try{cal=new Map(this.db.prepare('SELECT day,open FROM kr_calendar').all().map(r=>[r.day,Boolean(r.open)]));}catch{}open=d=>cal.has(d)?cal.get(d):null;}
    const rDay=B.dateIn('KR',t);
    // On a day that is not a Korean business day KIS's "today" is still the last business day, so its previous-day figure
    // could stand in for another day's purchases: no evidence release then; age covers it (planner's review of item B, 4).
    if(!B.isBusinessDay('KR',rDay,{krOpen:open}))return [];let prev=rDay;for(let i=0;i<15;i++){prev=new Date(Date.parse(prev+'T00:00:00Z')-86400000).toISOString().slice(0,10);if(B.isBusinessDay('KR',prev,{krOpen:open}))break;}
    const fieldOf=day=>day===rDay?'thdt_buy_amt':day===prev?'bfdy_buy_amt':null;
    let orders=new Map();try{orders=new Map(this.db.prepare('SELECT payload FROM live_intents').all().map(r=>JSON.parse(r.payload)).map(o=>[String(o.id),o]));}catch{}
    const dayOf=o=>{const at=Number.isFinite(o?.acceptedAt)?o.acceptedAt:o?.createdAt;return /^\d{4}-\d{2}-\d{2}$/.test(o?.day??'')?o.day:Number.isFinite(at)?B.dateIn('KR',at):null;};
    const groups=new Map();for(const c of this.rows(acc)){if(c.market!=='KR'||c.state==='released')continue;if(!(FundingLedger.filledCents(c)-this.releasedCents(c.orderId)>0))continue;
      const o=orders.get(String(c.orderId)),tradeDay=dayOf(o);
      if(!tradeDay||!fieldOf(tradeDay))continue;if(!groups.has(tradeDay))groups.set(tradeDay,[]);groups.get(tradeDay).push({c,o});}
    const due=[];
    for(const [day,members] of groups){const field=fieldOf(day);
      // (4) every app buy of the day seen filled at least 60 s before R, with its fill quantity known.
      const seenAt=o=>Number.isFinite(o?.lastFillSeenAt)?o.lastFillSeenAt:o?.filledObservedAt;
      if(members.some(({c,o})=>!o||!(o.filled>0)||!Number.isFinite(seenAt(o))||t<seenAt(o)+60000||Number(c.filledQty)!==Number(o.filled)))continue;
      // (3) the day's history recent enough.
      let readAt=null;try{readAt=history.readAt(day);}catch{readAt=null;}const closeAt=Date.parse(day+'T20:00:00+09:00');
      // The reading's own day: the history read at or after the reading, so no purchase made after the read can stand in for
      // an app fill (planner's review of item B, 2); an earlier day: read after its 20:00 KST close.
      if(!Number.isFinite(readAt)||!(day===rDay?readAt>=t:readAt>=closeAt))continue;
      let rows=[];try{rows=history.rows(day)??[];}catch{continue;}if(!Array.isArray(rows))continue;
      const buys=rows.filter(r=>r&&r.side==='Buy'&&Number(r.filled)>0);if(buys.some(r=>!(Number(r.executionAmount)>0)))continue;// a zero amount proves nothing (review, 1)
      // Each app order in the history with its filled quantity (its revisions and their descendants included).
      const found=members.every(({o})=>{const ids=new Set([o.brokerOrderId,o.currentBrokerOrderId,...(o.brokerOrderIds??[]),...(o.revisions??[]).map(r=>r?.to)].map(norm).filter(Boolean));if(!ids.size)return false;
        for(let grew=true;grew;){grew=false;for(const h of rows){const id=norm(h?.orderId);if(id&&!ids.has(id)&&ids.has(norm(h.originalOrderId))){ids.add(id);grew=true;}}}
        return buys.filter(r=>ids.has(norm(r.orderId))).reduce((n,r)=>n+Number(r.filled),0)>=o.filled;});
      if(!found)continue;
      // (2) KIS's buy total for the day covers every buy fill of that day it lists.
      const gross=buys.reduce((n,r)=>n+Number(r.executionAmount),0);if(!(raw[field]>=gross))continue;
      // And at least the app's own fills of the day from its order records (filled × fill price), released or not; an unknown
      // fill price gives no evidence release (review, 1).
      const own=[...orders.values()].filter(o=>o&&baseAccount(o.accountKey??'')===acc&&o.side==='Buy'&&!/:/.test(o.symbol??'')&&Number(o.filled)>0&&dayOf(o)===day);
      if(own.some(o=>!(Number(o.fillPrice)>0)))continue;const ownGross=own.reduce((n,o)=>n+Number(o.filled)*Number(o.fillPrice),0);if(!(raw[field]>=ownGross))continue;
      const citation=`reading ${new Date(t).toISOString()}: ${field} ${raw[field]}, prvs_rcdl_excc_amt ${raw.prvs_rcdl_excc_amt}, dnca_tot_amt ${raw.dnca_tot_amt}; history ${new Date(readAt).toISOString()}: ${buys.length} buy fills, gross ${gross}`;
      for(const {c} of members)due.push({orderId:String(c.orderId),tradeDay:day,citation,gross,field});}
    if(!due.length)return [];const out=[];this.db.exec('SAVEPOINT funding_kr_evidence');
    try{for(const d of due){const r=this.releaseSettled({orderId:d.orderId,why:'evidence',at:now,citation:d.citation});if(r.cents)out.push({orderId:d.orderId,tradeDay:d.tradeDay,cents:r.cents,field:d.field,gross:d.gross});}this.db.exec('RELEASE funding_kr_evidence');}
    catch(e){this.db.exec('ROLLBACK TO funding_kr_evidence');this.db.exec('RELEASE funding_kr_evidence');throw e;}
    return out;}
  // Commitments of an account in each currency.
  commitments(account){const rows=this.rows(account).filter(c=>c.state!=='released').map(c=>this.effective(c));const sum=m=>rows.filter(c=>c.market===m).reduce((n,c)=>n+c.amount,0);
    return {usd:Math.round(sum('US')*100)/100,krw:Math.round(sum('KR')),overCommitted:rows.some(c=>c.overCommitted),rows};}
  // F1/F2 (2026-11-18 order not sent): the other market's balance for an order of market, read before its broker check.
  // balance (constructor) reads a balance alone, no quotes; without it, fresh. A read that throws gives null, which the
  // check then takes as inputs takes a missing reading (a Korean one is refused as stale).
  async otherReading(market){return (await this.readOther(market)).reading;}
  // The same read with how it went (cash reading retry): {reading, attempts, cause}. cause is null when the reading is
  // usable, else the words for the refusal ("the Korean cash reading failed twice (KIS: CODE)"). Each attempt keeps its
  // time (ms), its outcome (threw, none, timedOut, skippedBusy, failed) and its reading's age in seconds.
  async readOther(market){const m=market==='US'?'KR':'US';const read=this.balanceOnly??this.fresh;if(!read)return {reading:null,attempts:[],cause:null};return this.readChecked(m,read);}
  async readChecked(m,read){
    const attempts=[];let reading=null,usable=false,marked=false;const deadline=m==='KR'?Date.now()+(this.readDeadlineMs??READ_DEADLINE_MS):Infinity;
    const ageOf=b=>{const x=Date.parse(b?.timestamp??'');return Number.isFinite(x)?Math.max(0,this.clock()-x):null;};
    for(let i=0;i<2;i++){
      const t=Date.now();let r=null,code=null,timer=null;
      const limit=Math.min(i===0?Infinity:this.retryBoundMs??RETRY_BOUND_MS,deadline-t);
      const bound=Number.isFinite(limit)?new Promise(res=>{timer=setTimeout(()=>res({bound:true}),Math.max(0,limit));timer.unref?.();}):null;
      try{const got=bound?await Promise.race([read(m),bound]):await read(m);if(got&&got.bound===true&&bound)r={bound:true};else r=got??null;}catch(e){code=codeOf(e);}finally{if(timer)clearTimeout(timer);}
      const a={ms:Date.now()-t};
      // noAnswer: this read's own bound fired (KIS did not answer within it); timedOut: the read itself waited its turn and gave up.
      if(r?.bound===true){a.noAnswer=true;a.boundSec=Math.max(1,Math.ceil(limit/1000));r=null;}
      const note=r?.[READ_NOTE]??null;const age=r?ageOf(r):null;
      if(code)a.threw=code;else if(!r&&!a.noAnswer)a.none=true;else if(note?.timedOut)a.timedOut=true;else if(note?.skippedBusy)a.skippedBusy=true;else if(note?.failed)a.failed=String(note.failed).slice(0,64);if(note?.timedOut)a.waitedSec=Math.max(1,Math.ceil((Number(note.waitedMs)||0)/1000));
      // marked: the reading this attempt gave came back marked; only the attempt whose reading is used counts (follow-up
      // to review 1: a clean retry after a marked first attempt carries no cause).
      marked=Boolean(a.timedOut||a.skippedBusy||a.failed);
      if(age!=null)a.ageSec=Math.round(age/1000);
      attempts.push(a);if(r||!reading)reading=r??reading;
      // No U.S. reading (no U.S. account) is not a failure: the check goes on without one, as before, with no retry.
      usable=Boolean(r)&&age!=null&&age<=BALANCE_FRESH_MS||!r&&!code&&!a.timedOut&&!a.noAnswer&&m==='US';if(usable)break;
      const pause=this.retryPauseMs??RETRY_PAUSE_MS;
      const blocked=a.timedOut||a.noAnswer||NOT_RETRIED.has(a.threw)||NOT_RETRIED.has(a.failed)||Date.now()+pause>=deadline;if(i>0||blocked)break;
      await new Promise(res=>{const p=setTimeout(res,pause);p.unref?.();});}
    // A usable reading that came back marked (stored after a wait, a failure or a skip) still carries its cause (review 1,
    // fix 3): inside two minutes at the read, it can be past them at the check, and the refusal then names how it went.
    return {reading,attempts,cause:usable&&!marked?null:FundingLedger.readCause(m,attempts,reading?ageOf(reading):null)};}
  // The words for a reading's attempts (review 1, fix 1): each attempt as it went, joined by "then"; "failed twice" only
  // when both failed with the same code; two readings that were only old give the last one's age. The stored reading's age is added when a stored reading came back.
  static readCause(m,attempts,ageMs){const label=LABEL[m]??m;if(!attempts.length)return null;
    const sec=n=>`${n} second${n===1?'':'s'}`;
    const what=a=>a.threw?`failed (KIS: ${a.threw})`:a.failed?`failed (KIS: ${a.failed})`:a.noAnswer?`got no answer from KIS within ${sec(a.boundSec)}`:a.timedOut?`waited ${sec(a.waitedSec??1)} for KIS and timed out`:a.skippedBusy?'was skipped (KIS busy)':a.none?'was not available':Number.isFinite(a.ageSec)?`was ${sec(a.ageSec)} old`:'had no time';
    const code=a=>a.threw??a.failed??null;const [x,y]=attempts;
    const body=y&&code(x)&&code(x)===code(y)?`failed twice (KIS: ${code(x)})`:y&&x.skippedBusy&&y.skippedBusy?'was skipped twice (KIS busy)':y&&[x,y].every(p=>Object.keys(p).every(k=>['ms','ageSec'].includes(k)))?what(y):y&&what(x)===what(y)?what(x)+' twice':attempts.map(what).join(', then ');
    const last=attempts[attempts.length-1];const stored=(last.timedOut||last.skippedBusy||last.failed)&&Number.isFinite(ageMs)?`; the stored reading was ${sec(Math.round(ageMs/1000))} old`:'';
    return `the ${label} cash reading ${body}${stored}`;}
  // One at a time: fresh balances, the check and the durable reservation.
  lock(fn){const run=this.queue.then(fn,fn);this.queue=run.catch(()=>{});return run;}
  // The balances and rate a check needs, each fresh and each of the order's own account and environment (stage 1
  // review, P1: a fresh balance of another account funded a submission). own: the balance the engine just read.
  // account: the order's account (Korean key; the U.S. one is it with ':US'); environment: live or mock.
  // other (2026-11-18 order not sent, F1): the other market's balance, read by otherReading before the order's broker
  // check; given, nothing is read here. It is held to the same account, environment and two-minute rules below.
  // otherCause (cash reading retry): readOther's words for an unusable other-market reading, added to the refusal.
  async inputs(market,own,{account=null,environment=null,other,otherCause=null}={}){
    // Ages are measured after every read has finished, just before the check (stage 1 review, P2: a slow read let
    // inputs older than the limit pass, measured from before the reads); the check follows with no further wait.
    const causes={};
    const fresh=async m=>{if(m===market&&own)return own;if(other!==undefined&&m!==market){if(otherCause)causes[m]=otherCause;return other;}if(!this.fresh)return null;const r=await this.readChecked(m,this.fresh);if(r.cause)causes[m]=r.cause;return r.reading;};
    const why=m=>causes[m]?' — '+causes[m]:'';const withHold=b=>b&&(b.settlementCheck?.overnight||b.settlementProvisional)&&!b.holdCash&&this.krHold?{...b,holdCash:(()=>{try{return this.krHold(b);}catch{return null;}})()}:b;
    const kr=withHold(await fresh('KR')),us=await fresh('US');const appRate=this.fxSource?.()??null;const now=this.clock();
    const env=environment??own?.environment??null;
    for(const [b,key,label] of [[kr,account,'Korean'],[us,account?account+':US':null,'U.S.']])if(b&&(key&&b.accountKey!==key||env&&b.environment!==env))throw fail('ACCOUNT_CHANGED',`the ${label} balance read for this check is of another account or environment`);
    const t=b=>{const x=Date.parse(b?.timestamp??'');return Number.isFinite(x)?x:null;};
    if(!kr||!(now-(t(kr)??-Infinity)<=BALANCE_FRESH_MS))throw fail('FUNDING_BALANCE_STALE','a Korean balance read within two minutes is required'+why('KR'));
    if(us&&!(now-(t(us)??-Infinity)<=BALANCE_FRESH_MS))throw fail('FUNDING_BALANCE_STALE','a U.S. balance read within two minutes is required'+why('US'));
    const kc=FundingLedger.krCash(kr);if(kc.overnight&&!Number.isFinite(kc.kCash))throw fail('FUNDING_BALANCE_STALE','KIS\'s overnight balance could not be checked');
    if(kc.missing)throw Object.assign(fail('FUNDING_BALANCE_STALE','KIS\'s balance is missing a figure the cash check needs'),{missingField:true});const kCash=kc.kCash;if(!Number.isFinite(kCash))throw fail('FUNDING_BALANCE_STALE','Korean cash is unknown');
    const fxOf=v=>{const ts=typeof v?.timestamp==='number'?v.timestamp:Date.parse(v?.timestamp??'');return v?.usdKRW>0&&Number.isFinite(ts)&&now-ts<=FX_FRESH_MS?v.usdKRW:null;};
    const rate=fxOf(us?.fx)??fxOf(appRate);
    return {kCash,uCash:us&&Number.isFinite(us.cash)?us.cash:0,reportedKRW:Math.max(0,Number(us?.unsettled?.buyKRW)||0),rate,kr,us};
  }
  // Whether a buy costing cost (its currency) fits, and if it does, its durable reservation. Throws when it does not.
  // The balances are read first; the commitments are read after them, and the check and the reservation follow with
  // no wait in between, so nothing that changed during the reads is missed (stage 1 review, P1).
  // alsoOpen (M-1.4, several orders open): the cost of open buys at KIS in this market the app did not place (yours), in
  // this market's currency. It must fit beside this order but is not reserved: it is not the app's. 0: as before.
  // other: see inputs (F1); without it the other market is read here, as before.
  // holdShortfall (the user's answer, 2026-11-24): the shortfall of open shorts (short-rules.shortfall, from the fresh
  // Korean balance) is held back from Korean cash for the app's own buys; false for your own ticket. Unknown while a
  // short is open: SHORT_SHORTFALL_UNKNOWN, the buy waits. No short open: nothing changes. Only where Korean cash is
  // drawn (planner review): a U.S. buy paid from separate USD is not held, whether the shortfall is known or not.
  drawsKorean(market){return !(this.regime()==='separate'&&market==='US');}
  // Item A: Korean cash for the check and the room. Outside KIS's overnight state: the smaller of deposit and settled
  // cash, as before. In it (the reading flagged overnight, or used provisionally): the smallest figure fundingReading
  // attached (settlement-check.cjs holdCash), never the un-netted D+2 figure; none attached or not a number gives NaN,
  // so the check refuses and no room is given.
  // Item A2 (the user, 2026-12-01: "Yes inside 1.6.2."): outside the overnight state too, Korean cash is the smallest of
  // deposit, settled cash and the D+2 cash the reading's own parts give (settlement-check.cjs expectedCash), so a reading
  // whose settled cash is higher than its parts add up to never funds the difference. A live reading missing a CORE field
  // (the parts cannot be added up; KIS's client always gives the raw fields): missing, NaN, so buys are refused and no
  // room is given. A reading with no raw fields at all (a stand-in, never one from KIS's client) keeps the smaller of
  // deposit and settled cash. A mock one keeps the smaller
  // of deposit and settled cash (KIS's mock balance may not give the parts; said in its basis). A reading with no
  // environment (stand-ins) keeps it too. Never raises the figure.
  static krCash(kr){const SC=require('./settlement-check.cjs');const overnight=Boolean(kr?.settlementCheck?.overnight||kr?.settlementProvisional);
    if(overnight)return {overnight,kCash:Number.isFinite(kr?.holdCash?.kCash)?kr.holdCash.kCash:NaN,basis:kr?.holdCash?.basis??null};
    const plain=Math.min(kr?.cash,Number.isFinite(kr?.settledCash)?kr.settledCash:kr?.cash),expected=SC.expectedCash(kr?.raw);
    if(expected==null){if(kr?.environment==='live'&&kr?.raw&&typeof kr.raw==='object')return {overnight,missing:true,kCash:NaN,basis:SC.MISSING_BASIS};return {overnight,kCash:plain,basis:kr?.environment==='mock'&&kr?.raw?SC.MOCK_BASIS:null};}
    return plain-expected>1?{overnight,kCash:expected,lowered:true,basis:SC.LOWER_BASIS}:{overnight,kCash:plain,basis:null};}// more than ₩1 apart, krCheck's own tolerance
  static holdBack(i,hold){if(!hold)return i;const f=require('./short-rules.cjs').shortfall(i.kr);if(!f.open)return i;
    if(!f.known)throw fail('SHORT_SHORTFALL_UNKNOWN',require('./short-rules.cjs').SHORTFALL_UNKNOWN_WORDS);
    return f.amount>0?{...i,kCash:i.kCash-f.amount,shortfall:f}:i;}
  async admit({order,market,cost,balance,environment=null,alsoOpen=0,other,otherCause=null,holdShortfall=true}){
    return this.lock(async()=>{
      const account=baseAccount(order.accountKey);const i=FundingLedger.holdBack(await this.inputs(market,balance,{account,environment,...(other!==undefined?{other,otherCause}:{})}),holdShortfall&&this.drawsKorean(market));
      const c=this.commitments(account);if(c.overCommitted)throw fail('FUNDING_OVERCOMMITTED','a broker fill exceeded what was committed; review before new buys');
      const check=this.check({market,cost:cost+(Number(alsoOpen)>0?Number(alsoOpen):0),commitments:c,inputs:i});if(!check.fits)throw fail('INSUFFICIENT_CAPACITY',check.detail);
      if(i.shortfall)check.shortfallHeld=i.shortfall.amount;
      const prev=this.row(order.id);const reserved={...FundingLedger.commitment({...order,status:'Submitting'},prev),state:'reserved',reason:'reserved before submission'};
      this.write(reserved);this.event(order.id,{kind:'commitment',from:prev?.state??null,to:'reserved',amount:reserved.amount,currency:reserved.currency,check});return check;});
  }
  // A reservation whose order provably never left (a check failed between admission and sending): released.
  release(order,reason){const prev=this.row(order.id);if(!prev||prev.state!=='reserved')return prev;const next={...prev,state:'released',amount:0,remainderQty:0,reason};this.write(next);this.event(order.id,{kind:'commitment',from:'reserved',to:'released',reason});return next;}
  // A revision raising the price of an open buy: the increase is checked and reserved under the lock before the
  // revision is sent. pendingRevision is the marker the engine then saves with the order.
  async admitRevision({order,market,price,balance,environment=null}){
    return this.lock(async()=>{
      const account=baseAccount(order.accountKey);const prev=this.row(order.id),next=FundingLedger.commitment({...order,pendingRevision:{price}},prev);const delta=Math.max(0,(next?.amount??0)-(prev?.amount??0));
      // Item A2: a revision that needs no more cash is not refused for a figure missing from KIS's live balance.
      let raw;try{raw=await this.inputs(market,balance,{account,environment});}catch(e){if(!(e?.missingField&&delta<=0))throw e;raw=null;}
      const i=raw?FundingLedger.holdBack(raw,order.madeBy!=='ticket'&&this.drawsKorean(market)):null;
      const c=this.commitments(account);if(c.overCommitted)throw fail('FUNDING_OVERCOMMITTED','a broker fill exceeded what was committed; review before new buys');
      if(delta>0){const check=this.check({market,cost:delta,commitments:c,inputs:i});if(!check.fits)throw fail('INSUFFICIENT_CAPACITY',check.detail);}
      if(next){this.write(next);this.event(order.id,{kind:'commitment',from:prev?.state??null,to:next.state,amount:next.amount,currency:next.currency,reason:'revision sent; the higher of the old and new prices stays committed until KIS confirms it'});}
      return {delta};});
  }
  // The capacity rule for the regime (spec F-rules). commitments: {usd, krw}; inputs: fresh balances and rate.
  check({market,cost,commitments,inputs}){
    const regime=this.regime(),{kCash,uCash,reportedKRW,rate}=inputs;const cUS=commitments.usd,cKR=commitments.krw;
    const needsRate=regime!=='separate'&&(market==='US'||cUS>0||reportedKRW>0);if(needsRate&&!(rate>0))throw fail('FX_STALE','a USD/KRW rate read within two minutes is required');
    const rho=rate>0?rate*(1+this.buffer):null,reportedUSD=rho?reportedKRW/rate:0,us=cUS+reportedUSD;
    let need,have;
    if(regime==='separate'){if(market==='US'){need=cUS+cost;have=uCash;}else{need=cKR+cost;have=kCash;}}
    else if(regime==='integrated-usd-first'){const usdShort=Math.max(0,us+(market==='US'?cost:0)-uCash);need=cKR+(market==='KR'?cost:0)+usdShort*rho;have=kCash;}
    else{need=cKR+(market==='KR'?cost:0)+(us+(market==='US'?cost:0))*rho;have=kCash;}
    const round=v=>Math.round(v*100)/100;
    const held=inputs.shortfall?.amount>0?`, after ${inputs.shortfall.amount} held back for losing shorts`:'';
    return {fits:need<=have+1e-6,regime,need:round(need),have:round(have),rate,rho,commitmentsUSD:round(us),commitmentsKRW:round(cKR),detail:`needs ${round(need)} against ${round(have)} (${regime} regime${held})`};
  }
  // Remaining capacity for a new buy in a market, for display and tests (same rule, solved for the cost).
  capacity({account,market,inputs}){const c=this.commitments(account);const z=this.check({market,cost:0,commitments:c,inputs});const r=this.regime();
    if(r==='separate'||market==='KR')return Math.max(0,z.have-z.need);
    // U.S.: the largest d the rule admits. Unknown: (kCash − C_KR − C_US·ρ)/ρ. USD first: USD left plus KRW left at ρ.
    if(z.have<z.commitmentsKRW)return 0;
    if(r==='integrated-usd-first')return Math.max(0,inputs.uCash-z.commitmentsUSD+(z.have-z.commitmentsKRW)/z.rho);
    return Math.max(0,(z.have-z.need)/z.rho);}
  // The same capacity from readings already held, for what the reviews read (2026-11-19, decision.md step 3): no read,
  // no freshness or account checks (those belong to the send), so it is an estimate as of the readings. kr, us: the
  // balances; rate: USD/KRW. Null when Korean cash or the rate is unknown.
  capacityFrom({account,market,kr,us=null,rate}){const kCash=kr?FundingLedger.krCash(kr).kCash:NaN;if(!Number.isFinite(kCash)||!(rate>0))return null;
    const f=this.drawsKorean(market)?require('./short-rules.cjs').shortfall(kr):{open:0};if(f.open&&!f.known)return null;
    return this.capacity({account,market,inputs:{kCash:kCash-(f.open?f.amount:0),uCash:us&&Number.isFinite(us.cash)?us.cash:0,reportedKRW:Math.max(0,Number(us?.unsettled?.buyKRW)||0),rate}});}
  summary(account){const c=this.commitments(account);return {regime:this.regime(),commitments:{USD:c.usd,KRW:c.krw},overCommitted:c.overCommitted,rows:c.rows.map(({orderId,market,symbol,state,amount,currency,reason,pretracking,releasedUSD})=>({orderId,market,symbol,state,amount,currency,reason,pretracking,...(releasedUSD?{releasedUSD}:{})}))};}
}
module.exports={FundingLedger,FX_FRESH_MS,BALANCE_FRESH_MS,BUFFER,REGIMES,READ_NOTE,RETRY_PAUSE_MS,RETRY_BOUND_MS,READ_DEADLINE_MS,NOT_RETRIED};
