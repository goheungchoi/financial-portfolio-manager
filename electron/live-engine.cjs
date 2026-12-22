const {randomUUID}=require('node:crypto');const {seoulDate}=require('./kis-activity.cjs');
const SC=require('./settlement-check.cjs');
const {validateLoss,lossStatus}=require('./loss-policy.cjs');const {FundingLedger}=require('./funding-ledger.cjs');
// The cash rule every U.S. buy is checked against, as the reviews and the scout read it (2026-11-19, decision.md step 3:
// the model sizes from the figure that will be applied). R17 is buyingPower.usd; R3 is the shared ledger under the
// unknown regime.
const WON_RULE='The app checks every U.S. buy, automatic or yours, twice before it is sent: it must fit buyingPower.usd (KIS\'s figure, capped at real cash), and it must fit Korean won cash at the exchange rate plus 2%, together with open Korean buys and unsettled U.S. buys (the shared cash rule; U.S. dollar cash adds no room under it). A U.S. buy larger than the smaller of buyingPower.usd and buyingPower.wonRule.roomUSD, fees included, is not sent.';
// The editable limits of a policy; everything else on it (the day's baseline and its identity) is the loss basis.
// An order request refused before it left the app by the KIS request limit (M-1a, M-1.5a).
// TOKEN_EXPIRED (the token fix): KIS's gateway refused an expired sign-in, so the order, revision or cancellation is not at KIS.
const notSentError=e=>e?.message==='ORDER_NOT_SENT'||e?.message==='TOKEN_EXPIRED'||e?.message==='RATE_LIMITED'&&e?.notSent===true;
const LIMIT_FIELDS=new Set(['symbols','maxOrderKRW','maxDailyTurnoverKRW','maxCompanyPct','maxDailyLossKRW','lossLimit','anyStock']);
// One open order of yours in KIS as a pending row (M-1.4 F2: at its full ordered quantity, at its listed price). Its kind
// (B3e): a Sell KIS names 유대신규 is a short sale and counts toward the short cap; a row whose kind cannot be read is not
// counted as a short. Used by the send's check (pendingOrders) and by the review's capUsedPct alike.
// A short counts its open remainder only: its filled part is in the balance's short rows (or the lagging rule), so the
// full quantity would count it twice (planner review: a half-filled outside short showed 15% for a true 10%).
function yoursRow(o){const short=o.side==='Sell'&&require('./outside-fills.cjs').kindOf(o)==='short';const q=short?Math.max(0,Number(o.remaining)||0):Number.isFinite(o.quantity)&&o.quantity>=o.remaining?o.quantity:o.remaining;
  return {symbol:o.symbol,side:o.side,credit:short?'short':null,quantity:q,fullQuantity:q,price:o.price??0,notional:q*(o.price??0),extended:false,yours:true};}
class LiveEngine {
  constructor(db,broker,getConnection,options={}) {
    this.market=options.market??'KR';this.day=this.market==='US'?require('./kis-overseas.cjs').localDate:seoulDate;this.validSymbol=symbol=>this.market==='US'?/^(NASD|NYSE|AMEX):[A-Z][A-Z0-9.-]{0,14}$/.test(symbol):/^\d{6}$/.test(symbol);this.validPrice=price=>Number.isFinite(price)&&price>=1&&(this.market==='US'?Math.abs(price*100-Math.round(price*100))<1e-7:Number.isSafeInteger(price));
    this.db=db;this.broker=broker;this.getConnection=getConnection;this.enabled=false;this.autoEnabled=false;this.busy=false;
    // Orders while stopped, B-2 (artifacts/reviews/2026-11-24-orders-while-stopped): a permit for the conditional watch's
    // orders only, separate from enabled, set and revoked by the app (automation), never by a review or a ticket.
    this.conditionalPermit=null;
    // M-1 (several orders open at once, artifacts/reviews/2026-11-16-multi-order): off unless turned on. Tests and the
    // desktop harness pass severalOpen:true to the constructor; the app (M-6, the user's "A switch in settings") gives
    // severalOpenSetting, a function of the saved setting (default off), read at every use so a change applies to the next
    // order. Off: today's one-open-order rule, byte for byte (tests/several-open).
    this.severalOpenFixed=options.severalOpen===true;this.severalOpenSetting=null;
    db.exec('CREATE TABLE IF NOT EXISTS live_policy(accountKey TEXT PRIMARY KEY,payload TEXT NOT NULL);CREATE TABLE IF NOT EXISTS live_intents(id TEXT PRIMARY KEY,accountKey TEXT NOT NULL,payload TEXT NOT NULL);CREATE TABLE IF NOT EXISTS broker_orders(id TEXT PRIMARY KEY,accountKey TEXT NOT NULL,day TEXT NOT NULL,seenAt INTEGER NOT NULL,payload TEXT NOT NULL);CREATE TABLE IF NOT EXISTS broker_order_charges(id TEXT PRIMARY KEY,accountKey TEXT NOT NULL,payload TEXT NOT NULL);');
    // A revision whose reply was lost to a restart stays unconfirmed, its higher price still committed, until history shows it.
    try{for(const r of db.prepare('SELECT payload FROM live_intents').all()){const o=JSON.parse(r.payload);if(o.pendingRevision&&String(o.accountKey??'').endsWith(':US')===(this.market==='US')){const {pendingRevision:p,...rest}=o;this.writeOrder({...rest,trackingStopped:{at:Date.now(),reason:'restart during a revision'},unconfirmed:{from:p.from,cancel:p.cancel,...(p.cancel?{}:{price:p.price})}});}}}catch{}
  }
  identity(){const connection=this.getConnection();if(!connection.snapshot?.accountKey)throw new Error('KIS_NOT_CONNECTED');return connection.snapshot.accountKey;}
  policy(){const key=this.identity();const row=this.db.prepare('SELECT payload FROM live_policy WHERE accountKey=?').get(key);return row?JSON.parse(row.payload):null;}
  orders(){let key;try{key=this.identity();}catch{return [];}return this.db.prepare('SELECT payload FROM live_intents WHERE accountKey=? ORDER BY rowid DESC').all(key).map(row=>JSON.parse(row.payload));}
  // The order and its funding commitment (electron/funding-ledger.cjs) are written in one transaction.
  save(order){this.db.exec('SAVEPOINT order_save');try{this.writeOrder(order);this.funding?.track(order);this.db.exec('RELEASE order_save');}catch(error){this.db.exec('ROLLBACK TO order_save');this.db.exec('RELEASE order_save');throw error;}}
  // ordersVersion: bumped on every write, so a reader's cache of the app's lots (automation appLotsNow) is never older.
  writeOrder(order){this.ordersVersion=(this.ordersVersion??0)+1;this.db.prepare('INSERT INTO live_intents VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload').run(order.id,order.accountKey,JSON.stringify(order));}
  configure(value,confirmation) {
    if(this.busy)throw new Error('KIS_ORDER_BUSY');
    const connection=this.getConnection();const key=this.identity();
    if(confirmation!==(connection.snapshot.environment==='live'?'ENABLE LIVE':'ENABLE MOCK'))throw new Error('ACTIVATION_REQUIRED');
    if(!this.funded(connection.snapshot))throw new Error('NO_FUNDED_BALANCE');
    if(!value || Object.keys(value).some(field=>!['symbols','maxOrderKRW','maxDailyTurnoverKRW','maxCompanyPct','maxDailyLossKRW','lossLimit'].includes(field)) || !Array.isArray(value.symbols)||value.symbols.length>20||value.symbols.some(symbol=>typeof symbol!=='string'||!this.validSymbol(symbol)))throw new Error('INVALID_LIMITS');
    const caps=require('./optional-caps.cjs').optionalCaps(value);
    const lossLimit=validateLoss(value.lossLimit??(value.maxDailyLossKRW!=null?{mode:'amount',value:value.maxDailyLossKRW}:{mode:'off',value:0}));
    // The day's loss basis is not an editable limit (1.5.48 audit, A3): editing limits, stopping and starting keep the
    // same day's baseline with its valuation version, bounds, time, peak and settlement snapshot as they are. A day
    // without one takes it from the account valuation, as observeBalance does at a day boundary, with its snapshot.
    // A valuation that cannot be read leaves the day pending (1.5.48 review, R1); a day already pending stays so, or
    // takes a late basis, labelled as such, when the valuation reads again. Neither is ever KIS's total.
    const existing=this.policy(),today=this.day(),same=existing?.day===today&&Number.isFinite(existing.baseline);
    const basis=same?Object.fromEntries(Object.entries(existing).filter(([k])=>!LIMIT_FIELDS.has(k))):this.basisFrom(this.riskBalance?.accountKey===key?this.riskBalance:connection.snapshot,existing?.day===today?existing.baselinePending??null:null,existing?.day===today?existing.baselineWaiting??null:null);
    const baseline=basis.baseline,known=Number.isFinite(baseline);const policy={...basis,...value,...caps,anyStock:value.symbols.length===0,lossLimit,maxDailyLossKRW:lossLimit.mode==='off'?null:lossLimit.mode==='percent'&&!known?null:Math.max(1,Math.round(lossLimit.mode==='percent'?(baseline+this.integratedFunding(connection.snapshot))*lossLimit.value/100:lossLimit.value)),day:today,baseline,dayPeakEquity:basis.dayPeakEquity??baseline};
    if(!value.lossLimit&&value.maxDailyLossKRW==null)delete policy.maxDailyLossKRW;
    this.writePolicy(key,policy);if(!same&&known)this.takeBaseline(key,policy);this.enabled=true;return this.getState();
  }
  writePolicy(key,policy){this.db.prepare('INSERT INTO live_policy VALUES(?,?) ON CONFLICT(accountKey) DO UPDATE SET payload=excluded.payload').run(key,JSON.stringify(policy));}
  // A new day's baseline and its settlement snapshot (stage 2b.4, electron/settlement-baseline.cjs). A snapshot that cannot
  // be saved is recorded on the policy, so the settlement corrections since the baseline read as unavailable rather than
  // as none (1.5.48 audit, A4).
  takeBaseline(key,policy){try{this.baselineTaken?.(policy);}catch(error){this.writePolicy(key,{...policy,baselineSnapshot:{error:/^[A-Z_]{3,40}$/.test(error?.message??'')?error.message:'SNAPSHOT_FAILED',at:Date.now()}});}}
  // A U.S. account that holds nothing can still buy with KRW through integrated margin.
  // The shared cash rule a U.S. buy must fit (WON_RULE), with the room it leaves now: the ledger's U.S. capacity worked
  // from readings already held (krReading: the app's Korean balance; this U.S. balance and its rate), with no KIS
  // request. An estimate as of those readings: the check at the send reads fresh balances. No room is given when a
  // reading or the rate is missing. Whether orders go out automatically is automaticExecutionEnabled, for buys and
  // sales alike (R15 removed, 2026-11-19).
  wonRule(balance){if(this.market!=='US'||!this.funding)return {};let room=null;
    try{const kr=this.krReading?.()??null,rate=balance?.fx?.usdKRW>0?balance.fx.usdKRW:null;if(kr&&rate)room=this.funding.capacityFrom({account:this.identity(),market:'US',kr,us:balance,rate});}catch{room=null;}
    // Item A: while KIS nets last night's settlement, the room is worked from the same smallest figure the check uses, said.
    let basis=null;try{const r=this.krReading?.();basis=r?FundingLedger.krCash(r).basis??null:null;}catch{basis=null;}
    return {wonRule:{rule:WON_RULE,...(Number.isFinite(room)?{roomUSD:Math.floor(room*100)/100,asOf:balance?.timestamp??null}:{roomUSD:null}),...(basis?{cashBasis:basis}:{})}};}
  integratedFunding(snapshot){if(this.market!=='US'||!this.buyingPower)return 0;try{return this.buyingPower(snapshot)?.fromKRWUSD||0;}catch{return 0;}}
  funded(snapshot){return (Number.isFinite(snapshot?.reportedTotal)&&snapshot.reportedTotal>0)||this.integratedFunding(snapshot)>0;}
  stop(){this.enabled=false;this.autoEnabled=false;return this.getState();}
  // The permit (B-2): while trading is stopped, an order the conditional watch makes (madeBy 'conditional') may be
  // proposed, approved by you, sent and tracked, for the account the permit names only; auto: whether it may be sent by
  // itself (the switches in force when auto trading last ran). Every other order is refused as when stopped
  // (KIS_TRADING_DISABLED). An unclear order that halts the market revokes it.
  permitConditional({account,auto=false}={}){if(typeof account!=='string'||!account)throw new Error('INVALID_REQUEST');this.conditionalPermit={account,auto:auto===true,at:Date.now()};return this.conditionalPermit;}
  revokeConditional(){this.conditionalPermit=null;}
  permitHolds(){const p=this.conditionalPermit;if(!p)return false;let key=null;try{key=this.identity();}catch{}return key===p.account;}
  admits(order){return this.enabled||(order?.madeBy==='conditional'&&this.permitHolds());}
  enableAuto(confirmation){const environment=this.getConnection().snapshot?.environment;if(!this.enabled||confirmation!==(environment==='live'?'ENABLE AUTO LIVE':'ENABLE AUTO MOCK'))throw new Error('ACTIVATION_REQUIRED');this.autoEnabled=true;return this.getState();}
  getState(){let policy=null;try{policy=this.policy();}catch{}const connection=this.getConnection().snapshot;const snapshot=this.riskBalance?.accountKey===connection?.accountKey?this.riskBalance:connection;// Seventh review: what will be true after "KIS never took it" for one of this market's Uncertain orders (decided by
    // automation from the permit rule, not from the present permit, which the unclear reply revoked).
    let notTakenOutlook=null;if(this.notTakenOutlook&&this.orders().some(o=>o.status==='Uncertain')){try{notTakenOutlook=this.notTakenOutlook();}catch{notTakenOutlook='unknown';}}
    return {...(this.conditionalPermit&&this.permitHolds()?{watchPermit:{auto:this.conditionalPermit.auto}}:{}),...(notTakenOutlook?{notTakenOutlook}:{}),httpStatus:this.httpStatus??null,brokerCode:this.brokerCode??null,refreshError:this.refreshError??null,warnings:this.refreshWarnings??[],market:this.market,currency:this.market==='US'?'USD':'KRW',portfolio:this.market==='US'?connection:null,enabled:this.enabled,autoEnabled:this.autoEnabled,busy:this.busy,environment:connection?.environment??null,policy,loss:this.lossNow(policy,snapshot),...(this.dayUnopened()?{unopened:true}:{}),orders:this.orders().map(({accountKey,...order})=>order),reconcileHealth:this.reconcileHealth??null,...(()=>{if(!this.settlingFills)return {};try{const n=this.settlingFills();return Number.isInteger(n)?{settlingFills:n}:{};}catch{return {};}})()};}
  // A new day takes its basis from the valuation, or is pending when it cannot be read (1.5.48 review, R1). A pending day
  // takes a late basis at the first reading that succeeds; a known day's peak moves only on readings of its own version.
  // D4: a Korean reading in the overnight settlement state (settlement-check.cjs) sets nothing: no baseline, no day's peak,
  // no risk balance; the last consistent reading stays in use. Its worked-out cash (settlementEstimated) changes none of this.
  // S3a (G2): nor does a U.S. reading the settlement hold marks (main.cjs useUs): settlementHeld (the last consistent
  // reading standing in for one KIS is moving a settlement in) or settlementProvisional (used after the hold's bound).
  observeBalance(snapshot){if(snapshot.accountKey!==this.identity())return;if(snapshot.settlementCheck?.overnight||snapshot.settlementHeld||snapshot.settlementProvisional)return;this.annotateBalance?.(snapshot);this.riskBalance=snapshot;if(this.market==='KR')this.tieShorts(snapshot);const policy=this.policy();if(!policy)return;const today=this.day(),key=this.identity();
    const write=next=>this.db.prepare('UPDATE live_policy SET payload=? WHERE accountKey=?').run(JSON.stringify(next),key);
    const {baselineSnapshot:_s,baselinePending:pending,baselineLate:_l,baselineWaiting:waiting,...carried}=policy;
    if(policy.day!==today||!Number.isFinite(policy.baseline)){const basis=this.basisFrom(snapshot,policy.day===today&&!waiting?pending??{since:Date.now(),reason:'the day\'s opening value was not recorded'}:null);
      const next={...carried,...basis};write(next);
      // Stage 2b.4: the settlement tracker's pieces are saved with a day's baseline (electron/settlement-baseline.cjs).
      if(Number.isFinite(next.baseline))this.takeBaseline(key,next);return;}
    const version=policy.valuation??'broker-total',v=version==='broker-total'?{low:snapshot.reportedTotal,high:snapshot.reportedTotal,version}:this.lossValue(snapshot);
    if(!v.unavailable&&v.version===version&&Number.isFinite(v.low)&&v.low>(policy.dayPeakEquity??policy.baseline))write({...policy,dayPeakEquity:v.low});}
  async context(supplied=null) {
    const executionEnabled=this.enabled;const configured=this.policy();
    const extra=this.market==='KR'?[...new Set((await this.extraSymbols?.())??[])].filter(symbol=>/^\d{6}$/.test(symbol)&&!(configured?.symbols??[]).includes(symbol)).slice(0,20):[];
    let value=supplied??await this.broker.request('live-context',{...(this.sessionOptions?{sessions:this.sessionOptions()}:{}),symbols:configured?.symbols??[],...(extra.length?{extra}:{})});
    if(value.balance.accountKey!==this.identity())throw new Error('ACCOUNT_CHANGED');
    // S3a (G2): a reading read here passes through the settlement hold once (acceptReading, U.S.); a supplied one
    // (automation.refreshUS) has already been accepted. The review sees the accepted reading, without the hold's marks.
    if(!supplied&&this.acceptReading)value={...value,balance:this.acceptReading(value.balance)};
    // Korea: one acceptance, as for the U.S.; while held the new reading is observed, which sets nothing.
    let held=null;if(this.balanceHold){const use=this.balanceHold.accept(value.balance);if(use.held)held=use.balance;else value={...value,balance:use.balance};}
    this.observeBalance(value.balance);
    // B1: a single-market review reads that its equity is an estimate; a combined one gets it from the account valuation.
    const estimate=this.market==='KR'&&!held&&value.balance.settlementProvisional?{equityUncertainty:(e=>({...(e&&e.high>e.low?{understatedUpToKRW:Math.round(e.high-e.low)}:{}),reasons:[e?SC.ESTIMATE_REASON:SC.UNESTIMATED_REASON]}))(value.balance.settlementEstimated)}:{};
    if(value.balance.settlementHeld||value.balance.settlementProvisional){const {settlementHeld:_h,settlementProvisional:_p,...shown}=value.balance;value={...value,balance:shown};}
    // D4: the review sees the last consistent Korean reading while KIS moves last night's settlement (settlement-check.cjs).
    if(held)value={...value,balance:held};
    return {...(this.market==='US'&&this.buyingPower?{buyingPower:{...this.buyingPower(value.balance),...this.wonRule(value.balance)}}:{}),...(this.market==='KR'&&this.fundingHold?(h=>h?{buyingPower:h}:{})((()=>{try{return this.fundingHold();}catch{return null;}})()):{}),...(this.market==='US'?(s=>({unsettledKRW:s.unsettledKRW,...(s.uncertainKRW?{unsettledUncertainKRW:s.uncertainKRW}:{})}))(require('./integrated-settlement.cjs').settlement(value.balance)):{}),environment:'kis',executionEnabled:executionEnabled&&this.enabled,automaticExecutionEnabled:this.autoEnabled,market:this.market,currency:this.market==='US'?'USD':'KRW',marketSession:value.marketSession??{open:false,status:'unverified'},equity:value.balance.reportedTotal,...estimate,cash:Number.isFinite(value.balance.settledCash)?value.balance.settledCash:value.balance.cash,depositCash:value.balance.cash,...(value.balance.pendingSaleProceeds>0?{pendingSaleProceeds:value.balance.pendingSaleProceeds}:{}),positions:Object.fromEntries(value.balance.holdings.map(row=>[row.symbol,{quantity:row.quantity,costTotal:row.cost*row.quantity}])),universe:value.quotes.map(quote=>({symbol:quote.symbol,name:value.balance.holdings.find(row=>row.symbol===quote.symbol)?.name??this.nameOf?.(quote.symbol)??quote.symbol,price:quote.price})),quotes:value.quotes.map(quote=>({...quote,timestamp:quote.retrievedAt,stale:value.marketSession?.open!==true})),orders:this.orders().filter(row=>['Accepted','Uncertain','Submitting','Partially filled'].includes(row.status)).map(({symbol,side,quantity,filled,status,brokerOrderId,createdAt,reconciledAt})=>({symbol,side,quantity,filled,status,orderId:brokerOrderId??null,placedAt:createdAt?new Date(createdAt).toISOString():null,lastConfirmedAt:reconciledAt?new Date(reconciledAt).toISOString():null})),...(this.orderReconciliation()?{orderReconciliation:this.orderReconciliation()}:{}),risk:(policy=>policy?{...policy,baseline:this.adjustedBaseline(policy),...(this.adjustedBaseline(policy)!==policy.baseline?{baselineIncludesFlows:this.adjustedBaseline(policy)-policy.baseline}:{})}:null)(this.policy())??{symbols:[],anyStock:true,maxOrderKRW:null,maxDailyTurnoverKRW:null,maxCompanyPct:null,baseline:value.balance.reportedTotal,dayPeakEquity:value.balance.reportedTotal,lossLimit:{mode:'off',value:0},readOnly:true},...this.productRisk(value)};
  }
  // First app purchase of a held symbol, for holding-period warnings on daily-reset products.
  firstBought(symbol){const buys=this.orders().filter(o=>o.symbol===symbol&&o.side==='Buy'&&o.filled>0).map(o=>o.createdAt);return buys.length?Math.min(...buys):null;}
  productRisk(value){
    if(!this.exposure)return {};const risk=this.exposure.context(this.identity(),value.quotes.map(q=>({symbol:q.symbol,name:value.balance.holdings.find(h=>h.symbol===q.symbol)?.name})),value.balance.holdings,value.balance.reportedTotal,symbol=>this.firstBought(symbol));
    if(this.market==='KR'){const policy=this.exposure.policy(this.identity()),held=this.exposure.creditRisk(this.identity(),value.balance,this.day());
      // What each credit path can do now (credit-paths.cjs), beside the saved preferences: openings are drafts or need
      // approval whatever the automatic setting says, and unconfirmed paths cannot be sent at all.
      if(policy.margin.enabled||policy.short.enabled||held){const CP=require('./credit-paths.cjs');risk.credit={liveAccountOnly:true,environment:value.balance.environment,effective:Object.fromEntries(['margin-buy','margin-sell','short','cover'].map(k=>[k,(({executable,automatic,reason,label})=>({executable,automatic,...(reason?{reason}:{}),...(label?{label}:{})}))(CP.pathStatus(k,{approved:this.creditApproved?.()===true,shortsOn:policy.short.enabled===true||k==='cover'&&this.holdsAppShort(value.balance)}))])),margin:{allowed:policy.margin.enabled,automatic:policy.margin.auto,maxLoanPctOfEquity:policy.margin.maxLoanPctOfEquity,annualInterestPct:policy.margin.interestPct},short:{allowed:policy.short.enabled,automatic:policy.short.auto,maxGrossPctOfEquity:policy.short.maxGrossPctOfEquity,stopLossPct:policy.short.stopLossPct,annualFeePct:policy.short.feePct},...(held?{loans:held.margin.loans,estimatedCollateralPct:held.margin.estimatedCollateralPct,shorts:held.short.positions}:{})};if(held)risk.warnings.push(...held.warnings);if(policy.short.enabled&&CP.shortPathsOpen({approved:this.creditApproved?.()===true}))this.shortFacts(risk.credit,value,policy);}}
    return risk.products.length||risk.warnings.length||risk.leveragedEtps.allowed||risk.credit?{productRisk:risk}:{};
  }
  get severalOpen(){if(this.severalOpenFixed)return true;try{return this.severalOpenSetting?.()===true;}catch{return false;}}
  // Whether several open orders are allowed now (M-6: the review asks for several orders only then).
  allowsSeveralOpen(){return this.severalOpen;}
  // ticket: your own order ticket in the app (live:propose, us:propose), which the buy-back block never refuses.
  propose(command,{ticket=false,conditional=false}={}) {
    // Optional credit: {kind:'margin-buy'|'margin-sell'|'short'|'cover', loanDate} for Korean margin and short orders (live accounts).
    const credit=command?.credit??null;if(command&&'credit' in command){const {credit:_,...rest}=command;command=rest;}
    // Order ticket (artifacts/reviews/2026-12-22-order-ticket): your own order says how its price behaves. priceMode
    // 'fixed' (the default, also when the form sends no mode): it stays at its price until it fills or you cancel it.
    // 'follow': the tracker moves it with the best ask (buy) or bid (sale), never past bound (a buy's most, a sale's
    // least), which is required. Only your ticket sets a mode; review, conditional and stop orders are as before.
    let priceMode=null,priceBound=null;if(command&&('priceMode' in command||'bound' in command)){const {priceMode:m,bound:b,...rest}=command;command=rest;if(!ticket)throw new Error('INVALID_ORDER');priceMode=m??null;priceBound=b??null;}
    if(credit!=null&&(this.market!=='KR'||typeof credit!=='object'||Object.keys(credit).some(k=>!['kind','loanDate',...(credit.kind==='short'?['market']:[])].includes(k))||credit.kind==='short'&&credit.market!=null&&!['KOSPI','KOSDAQ'].includes(credit.market)||!({'margin-buy':'Buy','margin-sell':'Sell',short:'Sell',cover:'Buy'})[credit.kind]||({'margin-buy':'Buy','margin-sell':'Sell',short:'Sell',cover:'Buy'})[credit.kind]!==command.side))throw new Error('INVALID_ORDER');
    if(credit&&this.getConnection().snapshot?.environment!=='live')throw new Error('FEATURE_UNAVAILABLE');
    if(!command || Object.keys(command).sort().join(',')!=='limitPrice,quantity,side,symbol' || !['Buy','Sell'].includes(command.side)||!Number.isSafeInteger(command.quantity)||command.quantity<1||command.quantity>10000||!this.validPrice(command.limitPrice)||!this.validSymbol(command.symbol))throw new Error('INVALID_ORDER');
    if(ticket){priceMode=priceMode??'fixed';if(!['fixed','follow'].includes(priceMode)||priceMode==='fixed'&&priceBound!=null)throw new Error('INVALID_ORDER');
      if(priceMode==='follow'&&!(this.validPrice(priceBound)&&(command.side==='Buy'?priceBound>=command.limitPrice:priceBound<=command.limitPrice)))throw Object.assign(new Error('PRICE_BOUND_REQUIRED'),{detail:command.side==='Buy'?'Following the market needs the most you will pay, at or above the starting price.':'Following the market needs the least you will accept, at or below the starting price.'});}
    if(!this.enabled&&!(conditional===true&&this.permitHolds()))throw new Error('KIS_TRADING_DISABLED');
    // The buy-back block (buyback.cjs): an app buy of a stock you sold outside the app, a cover excepted.
    // While the list cannot be known (BUYBACK_UNKNOWN) the app's own buys wait: fail closed, the user's rule.
    if(require('./buyback.cjs').appliesTo({side:command.side,credit:credit?.kind??null,ticket})){const refused=require('./buyback.cjs').refusalFor(this,command.symbol,this.market);if(refused)throw refused;}
    const policy=this.policy();if(!policy?.anyStock&&!policy?.symbols.includes(command.symbol))throw new Error('INSTRUMENT_NOT_ALLOWED');
    const notional=command.quantity*command.limitPrice;if(!Number.isFinite(notional)||policy.maxOrderKRW!=null&&notional>policy.maxOrderKRW)throw new Error('ORDER_SIZE_LIMIT');
    const current=this.getConnection().snapshot;const balance=this.riskBalance?.accountKey===current.accountKey?this.riskBalance:current;const costPerShare=credit?.kind==='short'?null:balance.holdings.find(row=>row.symbol===command.symbol)?.cost??null;const costSettings=this.costs?.get();const costEstimate=this.costs?require('./trading-costs.cjs').estimateCosts({market:this.market,side:command.side,quantity:command.quantity,price:command.limitPrice,symbol:command.symbol,costPerShare,settings:costSettings,classification:this.costs.classify?.(command.symbol)??null}):null;
    // Leveraged and inverse products need their own opt-in and cap; without automatic mode they wait for manual approval.
    const limits=this.limitReading(balance,{side:command.side,credit});// B3
    const pending=this.pendingOrders(null,null);// M-1.4: the app's open orders (none with the switch off)
    const gate=this.exposure?this.exposure.check({account:this.identity(),symbol:command.symbol,side:command.side,notional,equity:this.exposureBase(limits,{buy:command.side==='Buy'&&credit?.kind!=='cover'})+this.integratedFunding(balance),holdings:balance.holdings,pending}):null;
    // Stage 3 (audit 2026-11-04): a credit path whose broker fields are not confirmed cannot be proposed at all (the app
    // records the idea as a draft instead), and a closing order is limited to what remains in its own lot after closing
    // orders already waiting on it, so it can never flip the position (electron/credit-paths.cjs).
    const CP=require('./credit-paths.cjs');const path=CP.pathStatus(credit?.kind,{approved:this.creditApproved?.()===true,shortsOn:this.shortsOnFor(credit,command.symbol)});if(!path.executable)throw Object.assign(new Error('CREDIT_PATH_UNVERIFIED'),{detail:path.reason});
    {const lim=this.appCoverLimit(credit,command.symbol);if(lim!=null&&command.quantity>lim)throw Object.assign(new Error('EXCEEDS_LOT'),{detail:`With short selling off, the app buys back only the ${lim} shares it sold in this lot.`});}
    CP.check(balance,{symbol:command.symbol,side:command.side,quantity:command.quantity,credit},this.orders());
    // Short selling B3d-1: a short is for a KOSPI or KOSDAQ stock (the security master, instrumentOf; ETF short sales not
    // yet), in the regular session or the opening auction (shortSession, the app's Korean hours and calendar); its market
    // comes from the master and must match one given. Without either source it is refused.
    let shortMarket=null;if(credit?.kind==='short'){const R=require('./short-rules.cjs');let inst=null;try{inst=this.instrumentOf?.(command.symbol)??null;}catch{inst=null;}
      const allowed=R.instrumentAllowed({market:inst?.market,type:inst?.type});if(!allowed.ok)throw Object.assign(new Error(allowed.code),{detail:allowed.words});
      if(credit.market!=null&&credit.market!==inst.market)throw new Error('INVALID_ORDER');shortMarket=inst.market;
      let session='other';try{session=this.shortSession?.()??'other';}catch{session='other';}if(!R.sessionAllowed(session))throw Object.assign(new Error('SHORT_SESSION_CLOSED'),{detail:'Short sales are sent in the regular session or the opening auction only.'});}
    let creditGate=null;if(credit){if(!this.exposure)throw new Error('FEATURE_UNAVAILABLE');creditGate=this.exposure.checkCredit({account:this.identity(),kind:credit.kind,symbol:command.symbol,notional,equity:credit.kind==='short'?this.shortCapBase(limits):this.exposureBase(limits),balance,loanDate:credit.loanDate??null,...(credit.kind==='short'?{lagging:require('./short-rules.cjs').laggingShorts(this.orders(),balance),openShorts:this.openShortOrders()}:{}),pending:credit.kind==='short'?[...pending.filter(o=>!o.yours),...this.outsideOpenShorts()]:pending});}
    // A short cover reduces exposure: the product approval of a buy does not apply to it (1.5.48 review, R2).
    const productApproval=credit?.kind!=='cover'&&Boolean(gate?.requiresApproval);
    const intent={...(gate&&gate.product.kind!=='standard'?{product:gate.product,requiresApproval:productApproval}:{}),...(creditGate&&credit.kind==='short'?{borrowFeePct:this.exposure.policy(this.identity())?.short?.feePct??null}:{}),...(creditGate?{credit:{kind:credit.kind,type:creditGate.type,loanDate:credit.loanDate??null,...(shortMarket?{market:shortMarket}:{})},requiresApproval:creditGate.requiresApproval||productApproval||!path.automatic,...(path.label?{restriction:path.label}:{})}:{}),market:this.market,currency:this.market==='US'?'USD':'KRW',costPerShare,costSettings,costEstimate,id:randomUUID(),accountKey:this.identity(),source:'kis',environment:this.getConnection().snapshot.environment,...command,status:'Ready',createdAt:Date.now(),expiresAt:Date.now()+120000,day:this.day(),notional,brokerOrderId:null,filled:0,reason:null,...(conditional===true?{madeBy:'conditional'}:{}),...(priceMode?{priceMode}:{}),...(priceMode==='follow'?{tracking:{bound:priceBound}}:{})};this.save(intent);return intent;
  }
  // Your submission (the confirmation phrase is your approval). Automatic submissions go through autoSubmit; whether a
  // submission is automatic belongs to that call alone (1.5.48 review, R4): a competing call refused as busy cannot
  // change it, so its approval checks always apply.
  submit(id,confirmation){return this.send(id,confirmation,{automatic:false});}
  async send(id,confirmation,{automatic}) {
    if(this.busy)throw new Error('KIS_ORDER_BUSY');this.busy=true;
    try {
      let order=this.orders().find(row=>row.id===id);if(!order)throw new Error('UNKNOWN_ORDER');
      if(order.status!=='Ready')return order;
      // The same contract checks again at submission: a path not confirmed now is never sent, approval or not.
      if(order.credit&&!require('./credit-paths.cjs').pathStatus(order.credit.kind,{shortsOn:this.shortsOnFor(order.credit,order.symbol)}).executable)throw new Error('CREDIT_PATH_UNVERIFIED');
      {const lim=this.appCoverLimit(order.credit,order.symbol,{exclude:order.id});if(lim!=null&&order.quantity>lim)throw new Error('EXCEEDS_LOT');}
      const environment=this.getConnection().snapshot.environment;
      if(confirmation!==(environment==='live'?'PLACE LIVE ORDER':'PLACE MOCK ORDER'))throw new Error('APPROVAL_REQUIRED');
      if(!this.admits(order)||Date.now()>order.expiresAt)throw new Error('DISABLED_OR_EXPIRED');
      // The buy-back block again at sending (a proposal made before the stock was blocked), your own ticket excepted.
      if(require('./buyback.cjs').appliesTo({side:order.side,credit:order.credit?.kind??null,ticket:order.madeBy==='ticket'})){const refused=require('./buyback.cjs').refusalFor(this,order.symbol,this.market);if(refused)throw refused;}
      if(this.severalOpen){const stop=this.openBlock(order);if(stop)throw Object.assign(new Error('RECONCILIATION_REQUIRED'),{detail:stop});}
      else if(this.orders().some(row=>['Submitting','Uncertain','Accepted','Partially filled','Cancellation uncertain'].includes(row.status)) || this.db.prepare("SELECT id FROM live_intents WHERE json_extract(payload,'$.status') IN ('Uncertain','Submitting') LIMIT 1").get())throw new Error('RECONCILIATION_REQUIRED');
      let policy=this.policy();if(!policy.anyStock&&!policy.symbols.includes(order.symbol)||policy.maxOrderKRW!=null&&order.notional>policy.maxOrderKRW)throw new Error('LIMIT_CHANGED');
      const turnover=this.orders().filter(row=>row.day===this.day()&&['Submitting','Uncertain','Accepted','Partially filled','Filled','Canceled',...(this.severalOpen?['Cancellation uncertain']:[])].includes(row.status)).reduce((sum,row)=>sum+row.notional,0);
      if(policy.maxDailyTurnoverKRW!=null&&turnover+order.notional>policy.maxDailyTurnoverKRW)throw new Error('DAILY_TURNOVER_LIMIT');
      // 2026-11-18 order not sent (artifacts/reviews/2026-11-18-order-not-sent). F1: a buy's funding check needs the other
      // market's balance; it is read now, before the broker check, so the check's 15 seconds hold nothing but the order's
      // own steps (it was read after the check: the whole U.S. context, up to 20 quotes, 7 to 18 s inside the clock).
      // F3: from the check to the placement the order holds the KIS queue. F6: how long each step took, and what the
      // order waited behind, go on the order record (the "Order submission" event).
      const timings={},since=t=>Date.now()-t;let other,otherCause=null;
      // Cash reading retry (2026-12-22): the read tried once more when unusable (funding-ledger.cjs readOther); its attempts
      // go on the order record, and on the refusal when the check refuses (error.timings).
      if(this.funding?.otherReading&&order.side==='Buy'&&!['margin-buy','cover'].includes(order.credit?.kind)){const t=Date.now();if(this.funding.readOther){const r=await this.funding.readOther(this.market);other=r.reading;otherCause=r.cause;if(r.attempts.length>1||r.cause)timings.otherAttempts=r.attempts;}else other=await this.funding.otherReading(this.market,{account:order.accountKey,environment});timings.otherMarketMs=since(t);}
      timings.aheadOfCheck=this.broker.ahead?.()??null;
      const held=fn=>typeof this.broker.hold==='function'?this.broker.hold(fn,{label:`${order.side} ${order.quantity} ${order.symbol}`}):fn({waitedMs:0,released:()=>false});
      return await held(async hold=>{timings.holdWaitMs=hold.waitedMs;const stamp=o=>({...o,timings:{...timings,...(hold.released()?{holdReleasedByLimit:true}:{})}});
      // Shorts on (2026-11-25): a short or cover carries its loan-date plan (the remembered form first, one alternate), from
      // the app's Korean calendar; the worker sends it as planned (short-loan-date).
      if(['short','cover'].includes(order.credit?.kind)){const plan=this.loanDatePlan(order);if(plan)order={...order,credit:{...order.credit,send:plan}};}
      let t=Date.now();
      // The token fix, fourth review: a preparation refused for an ended sign-in (TOKEN_EXPIRED, before anything was sent)
      // is the same passing refusal as one at the order request: recorded not sent, so a stop stays armed and a review's
      // order takes its not-sent path. Nothing reached KIS, so no resend check is kept for it.
      let prepared;try{prepared=await this.broker.request('prepare-order',{...(this.sessionOptions?{sessions:this.sessionOptions()}:{}),command:{symbol:order.symbol,side:order.side,quantity:order.quantity,limitPrice:order.limitPrice,...(order.credit?{credit:order.credit}:{}),...(order.madeBy==='ticket'?{yours:true}:{})},...(this.severalOpen?{severalOpen:true}:{})}).then(p=>{this.noteLend(order,p,null);return p;},error=>{this.noteLend(order,null,error);throw error;});}
      catch(error){if(error?.message!=='TOKEN_EXPIRED')throw error;timings.checkMs=since(t);order=stamp({...order,status:'Rejected',reason:'ORDER_NOT_SENT',notSentCause:'token-expired',notSentAt:Date.now()});this.save(order);return order;}
      timings.checkMs=since(t);t=Date.now();
      // Shorts on, stage 1c: the order records the plan the ticket places (the preparation may have reduced it).
      if(prepared?.sendPlan&&order.credit?.send)order={...order,credit:{...order.credit,send:prepared.sendPlan}};
      // The token fix, third review: an order the gateway refused for an ended sign-in may still have reached KIS. Before
      // another order of that stock and side is sent, KIS's orders of today are read (the preparation did); one the app
      // does not know, placed since that attempt (a minute's margin) or with no time, whatever its status, refuses the send
      // and the refused order becomes Uncertain for you to link. With none, the attempt is cleared and never checked again.
      this.tokenResendCheck(order,prepared);
      // Its lot rechecked on the balance just read, with every other closing order waiting on it reserved.
      require('./credit-paths.cjs').check(prepared.balance,order,this.orders().filter(row=>row.id!==order.id));
      // Short selling B3d-1: your own buy while a short is open carries the fact on its record (checked as before).
      // B3f-4: the figure too (null: not read), so your ticket's order shows it.
      if(prepared.shortCash)order={...order,shortOrderableCash:Number.isFinite(prepared.shortCash.orderableCash)?prepared.shortCash.orderableCash:null,shortCashFact:Number.isFinite(prepared.shortCash.orderableCash)?`a short is open; KIS's orderable cash is ${prepared.shortCash.orderableCash.toLocaleString('en-US')}`:'a short is open; KIS\'s orderable cash could not be read'};
      // B3c: the lot as read now, so a fill is released only once a later balance shows it (short-rules balanceShows).
      if(order.credit?.kind==='cover'){const l=prepared.balance.shorts?.find(s=>s.symbol===order.symbol&&s.loanDate===order.credit.loanDate);order={...order,lotAtSend:Number.isFinite(l?.quantity)?l.quantity:null,lotAtSendAt:Date.parse(prepared.balance.timestamp??'')||Date.now()};}
      else if(order.credit?.kind==='short')order={...order,shortLotsAtSend:Object.fromEntries((prepared.balance.shorts??[]).filter(s=>s.symbol===order.symbol&&Number.isFinite(s.quantity)).map(s=>[s.loanDate,s.quantity])),lotAtSend:require('./short-rules.cjs').shortQuantity(prepared.balance,order.symbol),lotAtSendAt:Date.parse(prepared.balance.timestamp??'')||Date.now()};
      if(prepared.balance.accountKey!==order.accountKey)throw new Error('ACCOUNT_CHANGED');
      // M-1.4: the other open orders (the app's, and yours in KIS from this preparation) every limit counts with this one;
      // none with the switch off.
      const pending=this.pendingOrders(order,prepared);
      // M-1.5b: KIS's orderable answer, with the orders open at this moment, kept for Q1/Q2 (broker-raw.cjs
      // BrokerCapacity, set by the app). Recording never stops or changes the order.
      try{if(this.recordCapacity&&prepared.capacityRaw)this.recordCapacity({account:order.accountKey,market:this.market,order,capacity:prepared.capacityRaw,...(prepared.historyDropped?{historyDropped:prepared.historyDropped}:{}),
        open:{app:this.orders().filter(o=>o.id!==order.id&&['Submitting','Uncertain','Accepted','Partially filled','Cancellation uncertain'].includes(o.status)).map(o=>({id:o.id,symbol:o.symbol,side:o.side,quantity:o.quantity,filled:o.filled,status:o.status,price:o.currentPrice??o.limitPrice,brokerOrderId:o.currentBrokerOrderId??o.brokerOrderId})),kis:prepared.openOrders??[]}});}catch{}
      // Percentage limits use one base: the account value plus the KRW that funds U.S. buys through integrated margin (the
      // U.S. account alone may hold nothing, which would otherwise block every buy or skip the leveraged-product check).
      // B3: while KIS settles last night's Korean trades the limits read its worked-out figure (limitReading), not the total as
      // read, which an un-netted purchase leaves too high.
      const limits=this.limitReading(prepared.balance,order);
      const accountBase=this.exposureBase(limits,{buy:order.side==='Buy'&&order.credit?.kind!=='cover'})+this.integratedFunding(prepared.balance);
      // Extended sessions: U.S. pre- and after-market orders always wait for your approval, and every extended-session order is
      // capped at a smaller share of equity. Nothing has been sent to KIS yet, so the order simply stays Ready.
      if(prepared.session&&!prepared.session.regular){
        if(prepared.session.approval&&automatic)throw new Error('EXTENDED_APPROVAL_REQUIRED');
        // D6: summed across the app's open extended-session orders (yours in KIS carry no session the app can read).
        const pct=this.extendedMaxOrderPct?.()??5;if(order.notional+pending.filter(o=>o.extended).reduce((n,o)=>n+o.notional,0)>accountBase*pct/100)throw new Error('EXTENDED_SIZE_LIMIT');
        order={...order,session:prepared.session.id};}
      // S3a (G2): this reading passes through the settlement hold once (acceptReading, U.S.); a held or provisional one sets
      // no risk balance, baseline or peak. The order's own checks keep the reading as read: in a settlement debit it shows
      // less cash and a smaller base, so it can only refuse more, never admit more.
      this.observeBalance(this.acceptReading?this.acceptReading(prepared.balance):prepared.balance);
      policy=this.policy();
      if(policy.day!==this.day())throw new Error('DAILY_SESSION_SETUP_REQUIRED');
      if(order.credit){if(prepared.balance.environment!=='live')throw new Error('FEATURE_UNAVAILABLE');const again=this.exposure.checkCredit({account:order.accountKey,kind:order.credit.kind,symbol:order.symbol,notional:order.notional,equity:limits.reportedTotal,balance:prepared.balance,loanDate:order.credit.loanDate,pending,...(order.credit.kind==='short'?this.shortCapInputs(limits,{exclude:order.id,prepared,pending}):{})});if(again.type!==order.credit.type)throw new Error('LIMIT_CHANGED');}
      // The product and credit rules as they are now (1.5.48 review, R2): an approval they require now holds an automatic
      // submission, whatever the proposal recorded. Checked here and again after the funds are admitted.
      const approvalNow=()=>this.approvalNow(order,limits,accountBase,pending,prepared);
      if(automatic){const why=approvalNow();if(why)this.holdForApproval(order,why);}else approvalNow();
      // Company share: held, plus the unfilled shares of the stock's other open buys (the balance was read after the app's
      // last fill count, so a fill not yet counted is in both: over, never under), plus this order.
      const sameOpen=pending.filter(o=>o.side==='Buy'&&o.credit!=='cover'&&require('./broker-open-orders.cjs').sameStock(o.symbol,order.symbol)).reduce((n,o)=>n+o.quantity,0);
      if(policy.maxCompanyPct!=null&&order.side==='Buy'&&((prepared.balance.holdings.find(row=>row.symbol===order.symbol)?.quantity??0)+sameOpen+order.quantity)*order.limitPrice/accountBase*100>policy.maxCompanyPct)throw new Error('CONCENTRATION_LIMIT');
      if(!this.admits(order) || Date.now()>order.expiresAt || this.identity()!==order.accountKey)throw new Error('DISABLED_OR_EXPIRED');
      if(this.costs){const costSettings=this.costs.get();const costPerShare=order.credit?.kind==='short'?null:prepared.balance.holdings.find(row=>row.symbol===order.symbol)?.cost??null;order={...order,costSettings,costPerShare,costEstimate:require('./trading-costs.cjs').estimateCosts({market:this.market,side:order.side,quantity:order.quantity,price:order.limitPrice,symbol:order.symbol,costPerShare,settings:costSettings,classification:this.costs.classify?.(order.symbol)??null})};}
      // A margin buy is funded by the loan; the broker's credit capacity was checked when preparing the order.
      // U.S. buys may draw on KRW through integrated margin, capped at real cash (buying-power.cjs).
      const available=this.market==='US'&&this.buyingPower?this.buyingPower(prepared.balance).usd:Math.min(prepared.balance.cash,Number.isFinite(prepared.balance.settledCash)?prepared.balance.settledCash:prepared.balance.cash);
      // A cover is paid from the short's collateral (short selling B3d-3), as a margin buy from its loan: no cash check here.
      if(order.side==='Buy'&&!['margin-buy','cover'].includes(order.credit?.kind)&&order.costEstimate&&-order.costEstimate.netCash>available)throw new Error('INSUFFICIENT_CAPACITY');
      // Both markets' buys share one funding ledger: checked under its lock against fresh balances, and reserved
      // durably before anything is sent. Sales are never held back here.
      // Your own open buys at KIS in this market must fit beside it (at this order's fee factor); the app's are in the ledger.
      const yoursCost=pending.filter(o=>o.yours&&o.side==='Buy').reduce((n,o)=>n+o.notional,0)*FundingLedger.feeFactor(order);
      timings.checksMs=since(t);t=Date.now();
      if(this.funding&&order.side==='Buy'&&!['margin-buy','cover'].includes(order.credit?.kind)){try{await this.funding.admit({order,market:this.market,cost:FundingLedger.perShare(order)*order.quantity,balance:prepared.balance,environment,holdShortfall:order.madeBy!=='ticket',...(yoursCost>0?{alsoOpen:yoursCost}:{}),...(other!==undefined?{other,otherCause}:{})});}catch(error){if(error&&typeof error==='object'&&!error.timings)try{error.timings={...timings,fundingMs:since(t)};}catch{}throw error;}timings.fundingMs=since(t);t=Date.now();}
      // Rechecked immediately before sending, with no wait until the order is marked Submitting: trading may have been
      // stopped, the account changed or the order expired while funds were checked (stage 1 review, P1). Nothing has
      // been sent, so the reservation is released.
      {const stopped=this.notSendable(order,policy);if(stopped){this.funding?.release(order,'stopped before sending: '+stopped);throw new Error(stopped);}}
      if(automatic){let why;try{why=approvalNow();}catch(error){this.funding?.release(order,'stopped before sending: '+error.message);throw error;}
        if(why){this.funding?.release(order,'stopped before sending: approval required');this.holdForApproval(order,why);}}
      // The daily-loss restriction at the send boundary (1.5.48 review round 3, R5): preparation and the funds check are
      // asynchronous, and the loss inputs or the day (with a pending or late basis) can change during them. An automatic
      // order that opens exposure is refused here, synchronously before Submitting, when the check is unavailable or the
      // day is restricted; nothing is sent, its reservation is released, and the order stays Ready with the reason, so
      // you can still approve it. Your manual submissions and protective orders (sales, repayments, covers) are not held.
      if(automatic){const stop=this.lossRestriction(order);if(stop){this.funding?.release(order,'stopped before sending: '+stop);const {session:_,...rest}=order;this.writeOrder({...rest,reason:stop});throw new Error(stop);}}
      // sentBy (Activity step 4, 2026-11-19): sent automatically or submitted by the user; older orders carry no claim.
      order={...order,status:'Submitting',sentBy:automatic?'auto':'you'};this.save(order);
      timings.aheadOfPlace=this.broker.ahead?.()??null;t=Date.now();
      try {const {ticketAgeMs,...result}=await this.broker.request('place-order',{ticket:prepared.ticket});timings.placeMs=since(t);if(Number.isFinite(ticketAgeMs))timings.ticketAgeMs=ticketAgeMs;order=stamp({...order,...result,status:'Accepted'});this.noteLoanDate(order);}
      // SESSION_CLOSED comes from the session re-check before anything is sent to KIS, and CREDIT_PATH_UNVERIFIED from the
      // credit-path check before the request: the order was not placed.
      // M-1a: refused by the request limit before it left the app (ORDER_NOT_SENT from the worker, or the service's own
      // cooldown, which never reaches the worker): nothing is at KIS. Recorded as not placed with when KIS may be asked
      // again, its funds released (a rejection with no shares filled), and this market's trading stays on. A rate limit
      // KIS returns for the order request itself is not this case: that request was sent, so it stays uncertain.
      // M-1c: so is a prepared ticket the worker refused as missing or expired (15 s) before sending (TICKET_EXPIRED);
      // notSentCause says which.
      catch(error){timings.placeMs=since(t);if(Number.isFinite(error.ticketAgeMs))timings.ticketAgeMs=error.ticketAgeMs;order=stamp(order);
        const tried=require('./short-loan-date.cjs').tried(error.loanDateTried);
        if(error.message==='ORDER_NOT_SENT'||error.message==='TICKET_EXPIRED'||error.message==='TOKEN_EXPIRED'||error.message==='RATE_LIMITED'&&error.notSent===true){order={...order,status:'Rejected',reason:'ORDER_NOT_SENT',...(tried?{loanDateTried:tried}:{}),...(error.message==='TOKEN_EXPIRED'?{tokenAttemptAt:Date.now()}:{}),notSentCause:error.message==='TICKET_EXPIRED'?'ticket-expired':error.message==='TOKEN_EXPIRED'?'token-expired':'rate-limit',...(Number.isFinite(error.retryAt)?{retryAt:error.retryAt}:{})};this.save(order);return order;}
        if(['SESSION_CLOSED','CREDIT_PATH_UNVERIFIED'].includes(error.message)){order={...order,status:'Rejected',reason:error.message};this.save(order);return order;}order={...order,status:error.message==='BROKER_REJECTED'?'Rejected':'Uncertain',reason:error.message==='BROKER_REJECTED'?'BROKER_REJECTED':'ORDER_UNCERTAIN',...(tried?{loanDateTried:tried}:{}),...(error.message==='BROKER_REJECTED'?(r=>({...(/^[A-Z0-9_-]{1,24}$/.test(r.brokerCode??'')?{brokerCode:r.brokerCode}:{}),...(typeof r.brokerMessage==='string'&&r.brokerMessage?{brokerMessage:r.brokerMessage.slice(0,120)}:{})}))(tried&&!tried[0].unclear?tried[0]:error):{})};
        // Rule U (M-1.2): with several orders open allowed, an unclear order blocks only its own stock (openBlock) and is
        // counted in full in every sum; the market's trading stays on. Off: the market stops, as before.
        if(!this.severalOpen){this.enabled=false;this.conditionalPermit=null;}}
      this.save(order);return order;
      });
    }finally{this.busy=false;}
  }
  // Shorts on (2026-11-25): the loan dates a short or cover sends (short-loan-date candidates), from the remembered forms
  // (loanForms, the app's LoanDateForms; without it the defaults) and the app's Korean calendar (closedKrDays). Null when
  // a date cannot be made (the worker then refuses the order as invalid rather than guess).
  // Stage 1b: the calendar unreadable gives no alternate that day (the first date on weekdays).
  loanDatePlan(order){const LD=require('./short-loan-date.cjs');let closed=new Set(),calendar=true;try{closed=new Set(this.closedKrDays?.()??[]);}catch{calendar=false;}const isOpen=d=>closed.has(d)?false:null;
    let forms=LD.DEFAULT_FORMS;try{forms=this.loanForms?.get?.()??forms;}catch{}
    try{return LD.candidates(order.credit.kind,{today:require('./kis-activity.cjs').seoulDate(),loanDate:order.credit.loanDate??null,forms,isOpen,alternate:calendar});}catch{return null;}}
  // After KIS accepted a short or cover: the forms in use learn from it (LoanDateForms.accepted: a first-attempt acceptance
  // clears a pending count; the default taken on the alternate is put back at once; the other form taken on the
  // alternate is used first only after it happens twice). One Activity line when the alternate was taken
  // (onLoanDateLearned).
  noteLoanDate(order){const s=order.loanDateSent;if(!s?.form||!['short','cover'].includes(order.credit?.kind))return;let r={changed:false,count:0};try{r=this.loanForms?.accepted?.(order.credit.kind,s.form,{alternate:s.alternate===true,orderId:order.id})??r;}catch{}
    if(s.alternate===true){try{this.onLoanDateLearned?.(order,r);}catch{}}}
  // Shorts on, stage 1c: the app's own short lots in a balance (default: the engine's), short-stops appLots.
  // Stage 2c: from the ties recorded on the app's short orders (short-stops tieShorts, written at each reading).
  appLots(balance=null,{exclude=null}={}){let bal=balance;try{bal=bal??this.riskBalance??this.getConnection().snapshot;}catch{bal=null;}let orders=[];try{orders=this.orders();}catch{orders=[];}
    return require('./short-stops.cjs').appLots({orders,balance:bal,exclude});}
  // Each Korean balance reading: the app's shorts tied to their lots once, ties closed when the lot leaves (tieShorts).
  tieShorts(balance){let orders=[];try{orders=this.orders();}catch{return;}let closed=new Set();try{closed=new Set(this.closedKrDays?.()??[]);}catch{}const isOpen=d=>closed.has(d)?false:null;
    let changes=[];try{changes=require('./short-stops.cjs').tieShorts({orders,balance,isOpen});}catch{return;}
    for(const c of changes){const o=orders.find(x=>x.id===c.id);if(o){const next={...o,...c.set};if(next.lotTieAmbiguous===null)delete next.lotTieAmbiguous;this.writeOrder(next);
      // Stage 2d: a tie closed 'gone' is said once in Activity (onShortGone); Home lists it until dismissed.
      if(next.lotTie?.closed?.reason==='gone'&&o.lotTie?.closed?.reason!=='gone')try{this.onShortGone?.(next);}catch{}}}}
  // Stage 2d: Home's notice of a short whose lot left the balance, dismissed (once).
  acknowledgeGoneShort(id){const o=this.orders().find(x=>x.id===id);if(o?.lotTie?.closed?.reason!=='gone')return false;this.writeOrder({...o,lotTie:{...o.lotTie,closed:{...o.lotTie.closed,acknowledgedAt:Date.now()}}});return true;}
  appShortLots(balance=null){return new Set(this.appLots(balance).lots.keys());}
  holdsAppShort(balance){return this.appLots(balance).lots.size>0;}
  // Whether the short paths are open for this order: the short-selling switch on; with it off, only a cover of a short the
  // app itself opened (appLots), so turning the switch off never strips a position's protection, and a short opened in
  // KIS's app is handled as in 1.5.74.
  shortsSwitchOn(){try{return this.exposure?.policy?.(this.identity())?.short?.enabled===true;}catch{return false;}}
  shortsOnFor(credit,symbol){if(!credit||!['short','cover'].includes(credit.kind))return true;
    return this.shortsSwitchOn()||credit.kind==='cover'&&this.appShortLots().has(`${symbol}|${credit.loanDate}`);}
  // With the switch off, the app buys back no more of a lot than its own shares left there (a lot partly opened by hand); null when the
  // switch is on or the order is not a cover.
  // Stage 2a: less the unfilled shares of the app's open covers of that lot.
  // Stage 2c: the order being sent or approved is not counted among the open covers (exclude).
  appCoverLimit(credit,symbol,{exclude=null}={}){if(credit?.kind!=='cover'||this.shortsSwitchOn())return null;const e=this.appLots(null,{exclude}).lots.get(`${symbol}|${credit.loanDate}`);return e?Math.max(0,e.quantity-e.open):0;}
  // Rule U (M-1.2, several orders open allowed): why a new order may not be sent while others are open, or null.
  // - Order history unreadable while this account has an open order: no open order's state is known, so nothing is sent,
  //   protective sales included (D4, unchanged).
  // - An order whose state is not known for its stock, of any account in the database (as the one-order rule checked it):
  //   being sent (Submitting), sent with an unclear reply (Uncertain), a cancellation not confirmed, or a revision whose
  //   reply was lost (pendingRevision, unconfirmed). Its lot and quantity are unknown, so no other order of that stock,
  //   either side. Other stocks are sent: the unclear order is counted in full in every sum (the funding ledger already
  //   keeps it committed). Accepted and partly filled orders of the stock do not block here.
  openBlock(order){const OPEN=['Submitting','Uncertain','Accepted','Partially filled','Cancellation uncertain'];
    if((this.reconcileHealth?.failures??0)>0&&this.orders().some(o=>OPEN.includes(o.status)))return 'order history could not be read, so the open orders\' states are not confirmed';
    // Fails closed: records that cannot be read or parsed are never taken as "nothing unknown".
    let all;try{all=this.db.prepare('SELECT payload FROM live_intents').all().map(r=>JSON.parse(r.payload));}catch{return 'the app\'s order records could not be read';}
    const same=require('./broker-open-orders.cjs').sameStock;
    const unknown=all.find(o=>o.id!==order.id&&same(o.symbol,order.symbol)&&(['Submitting','Uncertain','Cancellation uncertain'].includes(o.status)||(['Accepted','Partially filled'].includes(o.status)&&(o.pendingRevision||o.unconfirmed))));
    return unknown?`${order.symbol} has an order whose state is not confirmed (${unknown.pendingRevision||unknown.unconfirmed?'an unconfirmed revision':unknown.status})`:null;}
  // M-1.3: the open KIS orders a preparation returned (several orders open allowed) that are not the app's: yours in KIS
  // (the user's D3: counted in the sums, M-1.4). An order is the app's when its number is in any app order's chain (its
  // first number, its revisions' and its current one), in any market. Without the switch the preparation returns none.
  othersOpen(prepared){const ours=new Set();let all=[];try{all=this.db.prepare('SELECT payload FROM live_intents').all().map(r=>JSON.parse(r.payload));}catch{all=null;}
    // Fails closed: when the app's records cannot be read, every open KIS order is treated as yours (counted in full).
    // Numbers compared without leading zeros (KIS may pad them); a mismatch could only count an app order as yours.
    const key=n=>String(n).replace(/^0+(?=\d)/,'');
    for(const o of all??[])for(const n of [o.brokerOrderId,o.currentBrokerOrderId,...(o.brokerOrderIds??[])])if(n!=null)ours.add(key(n));
    return (prepared?.openOrders??[]).filter(o=>!ours.has(key(o.orderId)));}
  // M-1.4 (several orders open): the open orders a new order or a revision is counted with, [] with the switch off.
  // - the app's: this account's orders that are being sent, open, unclear or cancelling (not the order itself), with
  //   their unfilled shares (quantity) and all their shares (fullQuantity), at the highest price they may carry
  //   (limit, confirmed revision, or one sent but not confirmed), and whether they are in an extended session;
  // - yours in KIS (othersOpen of a preparation): their full ordered shares at their listed price (0 when KIS lists none).
  pendingOrders(order,prepared){if(!this.severalOpen)return [];
    const OPEN=['Submitting','Uncertain','Accepted','Partially filled','Cancellation uncertain'],px=o=>Math.max(o.limitPrice??0,o.currentPrice??0,o.pendingRevision?.price??0,o.unconfirmed?.price??0);
    const app=this.orders().filter(o=>o.id!==order?.id&&OPEN.includes(o.status)).map(o=>{const left=Math.max(0,(o.quantity??0)-(o.filled??0));
      return {symbol:o.symbol,side:o.side,credit:o.credit?.kind??null,quantity:left,fullQuantity:o.quantity??0,price:px(o),notional:left*px(o),extended:Boolean(o.session&&!/regular/.test(o.session))};});
    // F2 (M-1.4 review): yours count at their full ordered quantity. The Korean preparation reads the balance before the
    // order history, so a fill of yours between the two reads is in neither; the ordered quantity covers it.
    const yours=this.othersOpen(prepared).map(yoursRow);
    return [...app,...yours];}
  // Why the current product and credit rules require your approval for an order, or null; their refusals throw.
  // Protective orders (sales, repayments, short covers) never need it (1.5.48 review, R2). Synchronous.
  approvalNow(order,balance,base,pending=[],prepared=null){const why=[];let product=null;
    if(this.exposure&&order.credit?.kind!=='cover'){const g=this.exposure.check({account:order.accountKey,symbol:order.symbol,side:order.side,notional:order.notional,equity:base,holdings:balance.holdings,pending});
      if(g.requiresApproval){product=g.product??null;why.push(g.product?.kind==='unclassified'?'the security master cannot classify this product now':`the ${g.product?.kind??'product'} rule requires your approval now`);}}
    if(order.credit&&['margin-buy','short'].includes(order.credit.kind)){const CP=require('./credit-paths.cjs');
      if(!CP.pathStatus(order.credit.kind,{approved:this.creditApproved?.()===true,shortsOn:this.shortsOnFor(order.credit,order.symbol)}).automatic)why.push('this credit path requires your approval');
      else if(this.exposure){const c=this.exposure.checkCredit({account:order.accountKey,kind:order.credit.kind,symbol:order.symbol,notional:order.notional,equity:balance.reportedTotal,balance,loanDate:order.credit.loanDate??null,pending,...(order.credit.kind==='short'?this.shortCapInputs(balance,{exclude:order.id,prepared,pending}):{})});if(c.requiresApproval)why.push('the credit rule requires your approval now');}}
    return why.length?{why:why.join('; '),product}:null;}
  // Why the daily-loss check holds an automatic order that opens exposure now, or null (1.5.48 review rounds 2-3): the
  // check unavailable (including a pending day), unreadable, or the day restricted after a late basis. Orders that close
  // or reduce exposure (by the position-effect rules of credit-paths.cjs), and a deliberately disabled limit, are never
  // held. A known breach is automation's, under your loss-limit response. Synchronous.
  lossRestriction(order){let opening=true;try{opening=require('./credit-paths.cjs').effectOf({side:order.side,credit:order.credit??null}).opening;}catch{}
    if(!opening)return null;let l;try{l=this.currentLoss();}catch{return 'DAILY_LOSS_RESTRICTED';}
    if(!l)return 'DAILY_LOSS_RESTRICTED';return l.unavailable||l.waiting||l.restrictedForDay?'DAILY_LOSS_RESTRICTED':null;}
  // Keeps an automatic order Ready for your approval, with why, and stops this submission. Nothing has been sent.
  holdForApproval(order,{why,product}){const {session:_,...rest}=order;
    this.writeOrder({...rest,requiresApproval:true,approvalReason:why,...(product&&product.kind!=='standard'?{product}:{}),reason:'APPROVAL_REQUIRED'});
    throw new Error('PRODUCT_APPROVAL_REQUIRED');}
  // Why an order may not be sent now, or null: trading stopped, another account connected, expired, or no longer allowed
  // by the current limits. Synchronous, so nothing can change between this check and the send.
  notSendable(order,policy){
    if(!this.admits(order)||Date.now()>order.expiresAt)return 'DISABLED_OR_EXPIRED';
    let key=null;try{key=this.identity();}catch{}if(key!==order.accountKey)return 'ACCOUNT_CHANGED';
    let now=null;try{now=this.policy();}catch{}if(!now||now.day!==policy.day||!now.anyStock&&!now.symbols.includes(order.symbol)||now.maxOrderKRW!=null&&order.notional>now.maxOrderKRW)return 'LIMIT_CHANGED';
    return null;}
  // Whether open orders' statuses were confirmed with KIS, for reviews: null when nothing is open. After failed checks an
  // order listed as open may already be filled, so its exposure is unknown rather than additional.
  // The day's starting value plus that day's deposits less withdrawals, so a deposit neither hides a loss nor a
  // withdrawal looks like one. flowsToday is supplied by the app (performance history) in this market's currency.
  adjustedBaseline(policy){if(!Number.isFinite(policy.baseline))return null;const f=this.flows(policy);return policy.baseline+(f.unavailable?0:f.confirmed);}
  // Money moved since the day's baseline was taken (flowsSince, set by the app): confirmed (recorded or confirmed by
  // you) and unresolved (detected, awaiting you). Only confirmed flows adjust the baseline; unresolved ones are a
  // scenario in lossOf. Without flowsSince, flowsToday counts as confirmed.
  // A configured reader that throws or returns something unreadable is never taken as "no money moved" (1.5.48 audit,
  // A4): the result is unavailable, with the reason, and the loss check reports itself unavailable. Only an engine with
  // no reader configured counts nothing.
  flows(policy){const none={confirmed:0,unresolved:0,uncertain:{confirmed:0,unresolved:0}},code=e=>/^[A-Z_]{3,40}$/.test(e?.message??'')?e.message:'READ_FAILED',fin=Number.isFinite;
    if(this.flowsSince){let f;try{f=this.flowsSince(policy);}catch(e){return {unavailable:`deposits and withdrawals since the day's baseline could not be read (${code(e)})`};}
      const pair=x=>x==null||fin(x.low)&&fin(x.high),num=x=>x==null||fin(Number(x));
      if(!f||!fin(f.confirmed)||!num(f.unresolved)||!num(f.uncertain?.confirmed)||!num(f.uncertain?.unresolved)||!pair(f.range))return {unavailable:'deposits and withdrawals since the day\'s baseline could not be read (an unreadable result)'};
      return {confirmed:f.confirmed,unresolved:Number(f.unresolved)||0,uncertain:{confirmed:Number(f.uncertain?.confirmed)||0,unresolved:Number(f.uncertain?.unresolved)||0},...(f.range?{range:{low:f.range.low,high:f.range.high}}:{})};}
    // Only a finite number is a successful read: nothing returned (null or undefined) is not "no money moved"
    // (1.5.48 review, R3).
    if(this.flowsToday){let n;try{n=this.flowsToday();}catch(e){return {unavailable:`today's deposits and withdrawals could not be read (${code(e)})`};}
      if(typeof n!=='number'||!fin(n))return {unavailable:`today's deposits and withdrawals could not be read (${n==null?'nothing returned':'an unreadable result'})`};return {...none,confirmed:n};}
    return none;}
  // The value the daily loss is measured on (audit 2026-11-04, Stage 2): the account valuation's net equity for this
  // market (netEquityOf, set by the app: {low, high, version}), or KIS's total when that is unavailable. A day's baseline
  // and its current value always use the same version: the baseline records its version when the day starts, and a
  // day that started on KIS's total stays on it, so the switch comes at the next trading-day boundary (this.day: the
  // Seoul date for Korea, the New York date for the U.S., which covers the overnight session).
  // KIS's total is the basis only for an engine with no valuation configured. A configured valuation that throws, returns
  // nothing or returns something unreadable is unavailable ({unavailable: reason}), never silently KIS's total (1.5.48
  // review, R1): a day cannot start on a different basis than the one configured.
  lossValue(snapshot){if(!this.netEquityOf)return {low:snapshot.reportedTotal,high:snapshot.reportedTotal,version:'broker-total'};
    let v;try{v=this.netEquityOf(snapshot);}catch(e){return {unavailable:`the account valuation could not be read (${/^[A-Z_]{3,40}$/.test(e?.message??'')?e.message:'READ_FAILED'})`};}
    if(v==null)return {unavailable:'the account valuation is not available (nothing returned)'};
    const l=v.loss??v;if(!Number.isFinite(l?.low)||!Number.isFinite(l?.high)||l.low>l.high||typeof v.version!=='string'||!v.version||v.version==='broker-total')return {unavailable:'the account valuation could not be read (an unreadable result)'};
    return {low:l.low,high:l.high,version:v.version};}
  // A day's loss basis from a valuation reading. Unreadable: the day is pending (baseline null, with the reason and when
  // it began), never KIS's total. A basis taken after the day's first reading failed is late: it is labelled with when the
  // opening failed, and the loss is measured from it, not from the day's opening (lossOf).
  // Korea (B2): a reading KIS is still settling is no basis: the day waits for the first consistent one,
  // which is then an ordinary baseline. A day already pending stays pending.
  basisFrom(snapshot,pending=null,waiting=null){const day=this.day();
    if(this.market==='KR'&&SC.settling(snapshot))return {day,baseline:null,baselineHigh:null,valuation:null,baselineAt:null,dayPeakEquity:null,...(pending?{baselinePending:pending}:{baselineWaiting:{since:waiting?.since??Date.now()}})};
    const v=this.lossValue(snapshot);
    if(v.unavailable)return {day,baseline:null,baselineHigh:null,valuation:null,baselineAt:null,dayPeakEquity:null,baselinePending:{since:pending?.since??Date.now(),reason:v.unavailable}};
    return {day,baseline:v.low,baselineHigh:v.high,valuation:v.version,baselineAt:Date.now(),dayPeakEquity:v.low,...(pending?{baselineLate:{openingFailedAt:pending.since,reason:pending.reason}}:{})};}
  // The day's loss under each defensible scenario: the low bounds, the high bounds, and with unresolved money changes
  // counted. A breach under every scenario is a breach; under some only it is ambiguous: reported with the scenarios,
  // and new buys are restricted as a breach would restrict them (automation.cjs), without claiming a loss. Deposits,
  // withdrawals and the resolution of funding uncertainty move baseline and value alike, so they are not losses.
  // Settlement corrections since the baseline (settlementAdjustments set by the app for the U.S. engine:
  // SettlementBaseline.adjustments, the one rule of S3b): {certain:{low,high}, items}, in this market's currency.
  // Unavailable (with the reason), never zero, when the configured reader fails, returns something unreadable, reports
  // itself unavailable (no snapshot for the day: ruling R1 of S3b), or has nothing for a baseline that should have a
  // snapshot (1.5.48 audit, A4). No reader configured: no corrections.
  settlement(policy){if(!this.settlementAdjustments)return null;
    if(policy.baselineSnapshot?.error)return {unavailable:`the settlement snapshot of the day's baseline could not be saved (${policy.baselineSnapshot.error})`};
    let a;try{a=this.settlementAdjustments(policy);}catch(e){return {unavailable:`settlement corrections since the day's baseline could not be read (${/^[A-Z_]{3,40}$/.test(e?.message??'')?e.message:'READ_FAILED'})`};}
    if(a==null)return {unavailable:Number.isFinite(policy.baselineAt)?'settlement corrections since the day\'s baseline could not be read (nothing returned)':'the day\'s baseline has no recorded time, so settlement corrections since it cannot be read'};
    if(typeof a.unavailable==='string')return {unavailable:a.unavailable};
    const pair=x=>Number.isFinite(x?.low)&&Number.isFinite(x?.high);
    if(!pair(a.certain))return {unavailable:'settlement corrections since the day\'s baseline could not be read (an unreadable result)'};
    return a;}
  // Today's daily-loss check on the balance the engine holds (as getState shows it), or null before the day's baseline.
  currentLoss(){const policy=this.policy(),connection=this.getConnection().snapshot,snapshot=this.riskBalance?.accountKey===connection?.accountKey?this.riskBalance:connection;
    return this.lossNow(policy,snapshot);}
  // B2 (artifacts/reviews/2026-12-14-value-step/design-b.md), Korea only: a reading KIS is still settling never decides the
  // loss, worked out or not (estimateKr's assumption is not proven). While the only figure is such a reading, or a new day has
  // had none but such readings (held ones included), the check waits: no breach is claimed, automatic openings are restricted
  // (a limit set), and the first consistent reading gives an ordinary baseline, not a late one.
  lossNow(policy,snapshot){if(!policy||!snapshot)return null;const today=policy.day===this.day();if(this.market!=='KR')return today?this.lossOf(policy,snapshot):null;
    const c=this.getConnection();if(!today)return c?.heldReading||SC.settling(snapshot)||SC.settling(c?.snapshot)?this.lossWaiting(policy,null,true):null;
    if(!Number.isFinite(policy.baseline))return policy.baselineWaiting?this.lossWaiting(policy,null):this.lossOf(policy,snapshot);
    return SC.settling(snapshot)?this.lossWaiting(policy,policy.baseline):this.lossOf(policy,snapshot);}
  // unopened: the policy's day is still an earlier one, so the app sends no order in this market, a stop's sale included
  // (DAILY_SESSION_SETUP_REQUIRED), until a consistent reading or a Start opens the day.
  // Whether the policy's day is still an earlier one: every send is refused (DAILY_SESSION_SETUP_REQUIRED) until a consistent
  // reading or a Start opens the day. dayUnopened: the same while KIS settles (a reading held or provisional), for the screens;
  // a new day before its first ordinary reading is not named. Both markets, whatever the loss limit.
  dayNotSet(){let p=null;try{p=this.policy();}catch{}return Boolean(p&&p.day!==this.day());}
  dayUnopened(){if(!this.dayNotSet())return false;const c=this.getConnection(),s=c?.snapshot;return Boolean(c?.heldReading||s?.settlementHeld||SC.settling(s));}
  lossWaiting(policy,baseline,unopened=false){const limit=policy.lossLimit??{mode:'amount',value:policy.maxDailyLossKRW},on=limit.mode!=='off';
    return {policy:limit,baseline,equity:null,loss:null,lossPct:null,limitKRW:limit.mode==='amount'?limit.value:on&&Number.isFinite(baseline)?baseline*limit.value/100:null,breached:false,ambiguous:false,waiting:on,...(unopened?{unopened:true}:{}),version:null,
      reasons:[`${on?'the daily loss cannot be checked yet':'no daily loss is measured yet'}: KIS has not finished settling last night's trades`,...(unopened?['no Korean order can be sent by the app, stops included, until it has or trading is started again']:on?['automatic new buys wait until it has; sales are sent as usual']:[])]};}
  lossOf(policy,snapshot){
    const limit=policy.lossLimit??{mode:'amount',value:policy.maxDailyLossKRW};
    // A pending day has no basis to measure from (1.5.48 review, R1): unavailable, with why, and new buys are restricted.
    if(!Number.isFinite(policy.baseline)){const why=`the day's opening value could not be read${policy.baselinePending?.reason?` (${policy.baselinePending.reason})`:''}`;
      return {policy:limit,baseline:null,equity:null,loss:null,lossPct:null,limitKRW:limit.mode==='amount'?limit.value:null,breached:false,ambiguous:limit.mode!=='off',unavailable:limit.mode!=='off',version:null,pending:true,
        reasons:limit.mode==='off'?[`no daily loss is measured: ${why}`]:[`the daily loss cannot be checked: ${why}`,'new buys are restricted until it can be checked']};}
    const version=policy.valuation??'broker-total';const f=this.flows(policy);
    // A cash-free change of the settlement tracker after the baseline moves the baseline with the value (S3b, the one
    // rule in settlement-baseline.cjs).
    const s0=version==='broker-total'?null:this.settlement(policy),adj=s0?.certain??{low:0,high:0};
    const v=version==='broker-total'?{low:snapshot.reportedTotal,high:snapshot.reportedTotal,version}:this.lossValue(snapshot);
    // Anything the check needs that cannot be read makes it unavailable (1.5.48 audit, A3/A4): never a zero adjustment,
    // never a baseline of one valuation against a value of another. New buys are restricted (automation.cjs).
    const missing=[...(f.unavailable?[f.unavailable]:[]),...(s0?.unavailable?[s0.unavailable]:[]),...(v.unavailable?[v.unavailable]:v.version!==version?[`the valuation this day started on (${version}) is not available now`]:[])];
    if(missing.length&&limit.mode!=='off')return {policy:limit,baseline:policy.baseline,equity:null,loss:null,lossPct:null,limitKRW:limit.mode==='percent'?policy.baseline*limit.value/100:limit.value,breached:false,ambiguous:true,unavailable:true,version,
      reasons:[`the daily loss cannot be checked: ${missing.join('; ')}`,'new buys are restricted until it can be checked']};
    // Flows whose side of the baseline cannot be told (same-day entries with only a date, a detection straddling the
    // baseline reading) are a scenario of their own, never a precise adjustment (release review 2026-11-05, P1).
    const u=f.uncertain??{confirmed:0,unresolved:0};
    // The combined range of uncertain money changes; from the sums when only they are given (each sum real or not).
    const r=f.range??(()=>{const parts=[f.unresolved,u.confirmed,u.unresolved].map(x=>Number(x)||0);
      return {low:parts.reduce((n,x)=>n+Math.min(0,x),0),high:parts.reduce((n,x)=>n+Math.max(0,x),0)};})();
    // Each scenario on the settlement adjustment.
    const on=a=>{const low=policy.baseline+a.low,high=(policy.baselineHigh??policy.baseline)+a.high,n=x=>x;
      return [[n('low bounds'),low+f.confirmed,v.low],[n('high bounds'),high+f.confirmed,v.high],...(f.unresolved?[[n('unresolved money changes counted'),low+f.confirmed+f.unresolved,v.low]]:[]),
        ...(u.confirmed||u.unresolved?[[n('flows of uncertain timing counted'),low+f.confirmed+u.confirmed+u.unresolved,v.low]]:[]),
        // Every uncertain money change together (review of f26d33f, P1): unresolved flows, flows of uncertain timing, held
        // changes, each real or not, at the lowest and highest combined total. The loss
        // grows with the money counted as moved, so these two bound every combination; on both bounds.
        ...(r&&(r.low||r.high)?[[n('all uncertain money changes at their lowest total, low bounds'),low+f.confirmed+r.low,v.low],[n('all uncertain money changes at their highest total, low bounds'),low+f.confirmed+r.high,v.low],
          [n('all uncertain money changes at their lowest total, high bounds'),high+f.confirmed+r.low,v.high],[n('all uncertain money changes at their highest total, high bounds'),high+f.confirmed+r.high,v.high]]:[])];};
    const scenarios=on(adj).map(([name,b,e])=>({name,...lossStatus(limit,b,e)}));
    const all=scenarios.every(x=>x.breached),any=scenarios.some(x=>x.breached);
    const settled=s0&&(adj.low||adj.high)?{settlement:{adjustment:adj,items:s0.items}}:{};
    const note=s0&&(adj.low||adj.high)?[`baseline adjusted for settlement corrections: low ${adj.low>=0?'+':''}${adj.low.toFixed(2)}, high ${adj.high>=0?'+':''}${adj.high.toFixed(2)}`]:[];
    // A late basis (R1): the loss is measured from when the valuation read again, not from the day's opening, and says so.
    // With a loss limit on, a late basis cannot show whether the limit was crossed before it, so automatic new exposure
    // stays restricted for the rest of that day (1.5.48 review round 2, your decision); the loss since it is still shown
    // and a breach after it is a breach. Protective reductions are not affected. No limit set: nothing to restrict.
    const late=policy.baselineLate?[`measured since ${new Date(policy.baselineAt).toLocaleTimeString()}, not since the day's opening: the opening value could not be read (${policy.baselineLate.reason}), so a loss before then is not included`,...(limit.mode!=='off'?['automatic new buys stay restricted for the rest of the day']:[])]:[];
    const reasons=[...(any&&!all?[`breached only with ${scenarios.filter(x=>x.breached).map(x=>x.name).join(' and ')}`]:[]),...note,...late];
    return {...scenarios[0],breached:all,ambiguous:any&&!all,version,...(late.length?{late:true,...(limit.mode!=='off'?{restrictedForDay:true}:{})}:{}),...(scenarios.length>1?{scenarios:scenarios.map(x=>({name:x.name,loss:x.loss,breached:x.breached}))}:{}),...(reasons.length?{reasons}:{}),...settled};
  }
  // The equity new exposure is measured against: KIS's total, or the account valuation's low bound when lower (it nets
  // liabilities KIS's total does not, such as KRW committed to U.S. buys). Not delayed to a day boundary.
  // With the valuation configured but unreadable, a buy's base is unavailable (RISK_DATA_UNAVAILABLE), never KIS's total,
  // which can be higher (1.5.48 audit, A4); a sale or cover keeps KIS's total, so protective orders are not held back.
  // Short selling B3d-1: the cap's base is the valuation's low bound only (never KIS's total); 0 when it cannot be read
  // (the cap then refuses as unknown).
  // Stage 2b: the short cap's inputs at the proposal and at the send alike (the send's check used KIS's reported total
  // and no waiting shorts before): the valuation's low bound; the app's open short orders other than this one; its filled
  // shorts the balance does not show yet; your open short orders in KIS, from the preparation's open-order read at the
  // send (from the stored order history otherwise), counted once.
  shortCapInputs(balance,{exclude=null,prepared=null,pending=[]}={}){const R=require('./short-rules.cjs');const yours=prepared?this.othersOpen(prepared).map(yoursRow):this.outsideOpenShorts();
    return {equity:this.shortCapBase(balance),lagging:R.laggingShorts(this.orders(),balance),openShorts:this.openShortOrders().filter(o=>o.id!==exclude),pending:[...(pending??[]).filter(o=>!o.yours),...yours]};}
  shortCapBase(balance){let v=null;try{v=this.netEquityOf?.(balance)??null;}catch{v=null;}return Number.isFinite(v?.low)&&v.low>0?v.low:0;}
  // The app's open short orders, every one whatever the several-open switch: unexpired proposals and orders at KIS, by
  // their unfilled notional.
  // Short selling B3e (rulings-b3e-text.md): what the review is told about shorts while they are enabled and their short
  // and cover paths can be sent (credit-paths shortPathsOpen; open since shorts on), from readings
  // already held (no KIS read for the context): the loan's cover rule, the fee per day, the shortfall held back, the cap
  // used and left, and the last lending-list answer for each universe stock (null: not read).
  // Your open short orders in KIS (B3e), from the stored order history (its rows keep KIS's kind name), as pending rows
  // of the same form the send's check counts (yoursRow). Today's open orders the app did not send.
  outsideOpenShorts(){let today=null;try{today=this.day();}catch{return [];}let rows=[];try{rows=this.historyRange(today);}catch{return [];}
    return require('./buyback.cjs').openOutsideOrders({market:this.market,rows,intents:this.orders()},today).map(yoursRow).filter(o=>o.credit==='short');}
  shortFacts(credit,value,policy){const R=require('./short-rules.cjs'),bal=value.balance,s=credit.short;s.coverBeforeDays=policy.short.coverBeforeDays;
    // What happens to a short the review decides (planner, B3e): sent by itself only when the setting says so AND its path
    // is automatic (credit-paths: an opening is proposed for approval until then).
    s.automatic=s.automatic===true&&credit.effective?.short?.automatic===true;
    const f=R.shortfall(bal);s.shortfall={amountKRW:f.amount,known:f.known,rows:f.rows.map(r=>({symbol:r.symbol,loanDate:r.loanDate,amountKRW:r.amount})),...(f.missing.length?{missing:f.missing}:{})};
    let use=null;try{use=R.capUse({value:{low:this.shortCapBase(this.limitReading(bal,{side:'Sell',credit:{kind:'short'}}))},shorts:bal.shorts??[],waiting:require('./exposure.cjs').shortWaiting({openShorts:this.openShortOrders(),pending:[...this.pendingOrders(null,null).filter(o=>!o.yours),...this.outsideOpenShorts()],lagging:R.laggingShorts(this.orders(),bal)}),maxPct:policy.short.maxGrossPctOfEquity});}catch{use=null;}
    s.capUsedPct=use?.capUsedPct??null;s.capLeftPct=use?.capLeftPct??null;
    if(Array.isArray(credit.shorts))credit.shorts=credit.shorts.map(p=>{const lot=(bal.shorts??[]).find(x=>x.symbol===p.symbol&&x.loanDate===p.loanDate);return {...p,feePerDay:Number.isFinite(lot?.proceeds)?Math.round(lot.proceeds*policy.short.feePct/100/365):null};});
    const reads=this.lendReads??new Map();s.candidates=(value.quotes??[]).map(q=>q.symbol).filter(sym=>/^[0-9A-Z]{6}$/.test(String(sym))).map(sym=>{const r=reads.get(sym);return {symbol:sym,borrowable:r?r.borrowable:null,readAt:r?new Date(r.at).toISOString():null};});}
  // The last lending-list answer of a short's preparation, per stock: borrowable (tradable now covered the order or not).
  noteLend(order,prepared,error){if(order?.credit?.kind!=='short')return;const code=error?.message;if(error&&!['SHORT_NOT_LENDABLE','SHORT_BORROW_SHORT'].includes(code))return;
    (this.lendReads??=new Map()).set(order.symbol,{borrowable:!error,at:Date.now()});
    // Stage L2: the exact per-stock read of a short that was prepared writes that stock's row of the stored list.
    const f=!error&&prepared?.capacity?.tr==='CTSC2702R'?prepared.capacity.fields:null;if(f)try{this.onLendRead?.(order.symbol,{tradable:f.trad_psbl_qty2,limit:f.lmt_qty1??null,used:f.use_qty1??null});}catch{}}
  tokenResendCheck(order,prepared,now=Date.now()){const {sameStock}=require('./broker-open-orders.cjs');
    const tries=this.orders().filter(o=>o.id!==order.id&&o.status==='Rejected'&&o.notSentCause==='token-expired'&&Number.isFinite(o.tokenAttemptAt)&&!o.tokenChecked&&now-o.tokenAttemptAt<86400000&&o.side===order.side&&sameStock(o.symbol,order.symbol));
    if(!tries.length||!Array.isArray(prepared?.todayOrders))return;
    const key=n=>String(n).replace(/^0+(?=\d)/,'');const known=new Set();for(const o of this.orders())for(const n of [o.brokerOrderId,o.currentBrokerOrderId,...(o.brokerOrderIds??[])])if(n!=null)known.add(key(n));
    const since=Math.min(...tries.map(o=>o.tokenAttemptAt))-60000;
    const stray=prepared.todayOrders.filter(r=>r.side===order.side&&sameStock(r.symbol,order.symbol)&&!known.has(key(r.orderId))&&(!Number.isFinite(r.timestamp)||r.timestamp>=since));
    if(!stray.length){for(const o of tries)this.save({...o,tokenChecked:now});return;}
    for(const o of tries)this.save({...o,status:'Uncertain',reason:'ORDER_UNCERTAIN',uncertainCause:'token-expired',kisCandidates:stray.slice(0,5).map(r=>({orderId:r.orderId,symbol:r.symbol,side:r.side,quantity:r.quantity??null,status:r.status??null,timestamp:r.timestamp??null}))});// fifth review: the rows themselves, shown when you decide
    throw Object.assign(new Error('RECONCILIATION_REQUIRED'),{detail:`KIS lists ${stray.length===1?'an order':'orders'} for ${order.symbol} the app did not send knowingly, placed after an order refused for an ended sign-in: that order is marked uncertain for you to link`});}
  openShortOrders(){const OPEN=['Ready','Submitting','Uncertain','Accepted','Partially filled','Cancellation uncertain'];return this.orders().filter(o=>o.side==='Sell'&&o.credit?.kind==='short'&&OPEN.includes(o.status)&&!(o.status==='Ready'&&o.expiresAt<Date.now())).map(o=>({id:o.id,credit:'short',notional:Math.max(0,(o.quantity??0)-(o.filled??0))*(Number(o.currentPrice??o.limitPrice)||0)}));}
  // B3: the reading an order's limits are measured on while KIS settles a Korean reading (settlement-check.cjs limitReading);
  // an order whose effect cannot be read counts as opening.
  limitReading(balance,order){if(this.market!=='KR')return balance;let closing=false;try{closing=!require('./credit-paths.cjs').effectOf({side:order.side,credit:order.credit??null}).opening;}catch{}return SC.limitReading(balance,{closing});}
  // The equity an armed buy's cap is a share of: the review's equity (context()), held to the same figure as every
  // other opening limit while that equity is an estimate or could not be worked out.
  capEquity(ctx){if(this.market!=='KR'||!ctx.equityUncertainty)return ctx.equity;const c=this.getConnection(),r=c.heldReading??c.snapshot;return SC.settling(r)?Math.min(ctx.equity,SC.limitReading(r).reportedTotal):ctx.equity;}
  // While KIS settles a Korean reading a buy's base of 0 or less is unavailable too: a share of it would pass any order.
  exposureBase(balance,{buy=false}={}){let v=null;if(this.netEquityOf){try{v=this.netEquityOf(balance)??null;}catch{}if(!Number.isFinite(v?.low)&&buy)throw new Error('RISK_DATA_UNAVAILABLE');}
    const base=Number.isFinite(v?.low)?Math.min(balance.reportedTotal,v.low):balance.reportedTotal;
    if(buy&&this.market==='KR'&&SC.settling(balance)&&!(base>0))throw Object.assign(new Error('RISK_DATA_UNAVAILABLE'),{detail:SC.LIMIT_BASE_REASON});return base;}
  // An app order brought up to date from KIS history, following revisions and cancellations (electron/order-chain.cjs).
  // A revision or cancellation the app did not make means you took the order over: tracking stops (handsOff).
  // keepClosed: an order the app already closed (expired at a session's end) takes a late fill but stays closed.
  // floor: the filled figure never goes down (a row that showed more filled may be missing from a later read).
  // noClose: KIS's rows close nothing (a daytime order in a pass that did not read both its days); fills are still booked.
  applyHistory(order,rows,{keepClosed=false,floor=false,noClose=false}={}){const {resolve}=require('./order-chain.cjs');let res=resolve(order,rows);if(!res)return order;
    // After an unclear revise or cancel reply: a link from that number matching what was asked is the app's own (adopt
    // it, and tracking resumes); any other link is still a takeover. A listing without such a link is not evidence that
    // the request failed (1.5.48 audit, A2): the listing may be delayed or incomplete (U8), so the unconfirmed terms and
    // their larger commitment stay, and tracking stays stopped, until a link appears or no unfilled share is left for the
    // request to have changed (the original filled in full). Fills on the original still apply.
    if(order.unconfirmed){const u=order.unconfirmed,own=res.outside.find(x=>x.from===u.from&&(u.cancel?x.kind==='cancel':x.kind==='revision'&&Math.abs((x.price??0)-u.price)<1e-6));
      const moot=!own&&!res.outside.length&&res.status==='Filled'&&res.filled>=order.quantity;
      if(own||moot){const {unconfirmed,trackingStopped,...rest}=order;order={...rest,...(own?{brokerOrderIds:[...new Set([order.brokerOrderId,...(order.brokerOrderIds??[]),own.orderId])]}:{})};res=resolve(order,rows);}}
    if(floor&&(Number(order.filled)||0)>res.filled){const f=Number(order.filled);res={...res,filled:f,fillPrice:order.fillPrice??res.fillPrice,remaining:Math.max(0,order.quantity-f),status:f>=order.quantity?'Filled':res.status==='Accepted'?'Partially filled':res.status};}
    if(noClose&&['Canceled','Rejected'].includes(res.status)){const {closedReason,...rest}=res;res={...rest,status:res.filled>0?'Partially filled':'Accepted'};}
    // With a day unread, a revision known from it is kept: its number and price, not the original's (the remaining shares
    // still sit at KIS at the revised price).
    if(noClose&&order.currentBrokerOrderId){const {norm}=require('./order-chain.cjs');if(!res.chain.some(id=>norm(id)===norm(order.currentBrokerOrderId)))res={...res,current:order.currentBrokerOrderId,currentPrice:order.currentPrice??res.currentPrice,chain:order.chain??res.chain};}
    // Korean order history reports the average execution price as averagePrice; U.S. history as fillPrice.
    const fillPrice=res.fillPrice;const resultCosts=res.filled>0&&fillPrice&&order.costSettings?require('./trading-costs.cjs').estimateCosts({market:this.market,side:order.side,quantity:res.filled,price:fillPrice,symbol:order.symbol,costPerShare:order.costPerShare,settings:order.costSettings,classification:this.costs?.classify?.(order.symbol)??null}):null;
    const closed=keepClosed||['Filled','Canceled','Rejected'].includes(res.status);
    // lotLoanDate: KIS's loan date for the app's credit order, from its history rows (a short's lot; a cover names it).
    // B3c: KIS's own names and loan date for the app's short or cover, checked against the app's record, in words.
    // Stage 1b: the other short lots of the stock in the balance, so a KIS date naming one of them is said so.
    const otherLots=order.credit?.kind==='cover'?(()=>{try{const b=this.riskBalance??this.getConnection().snapshot;return (b?.shorts??[]).filter(s=>s.symbol===order.symbol&&s.loanDate!==order.credit.loanDate).map(s=>s.loanDate);}catch{return [];}})():[];
    const creditCheck=order.credit?require('./short-rules.cjs').creditRowCheck(order,res.chain,otherLots):null;
    const next={...order,resultCosts,fillPrice,...(res.loanDate?{lotLoanDate:res.loanDate}:{}),...(creditCheck?{creditCheck}:{}),reconciledAt:Date.now(),...((res.status==='Filled'||res.filled>0&&closed)&&!order.filledObservedAt?{filledObservedAt:Date.now()}:{}),...(Number(res.filled)>(Number(order.filled)||0)?{lastFillSeenAt:Date.now()}:{}),filled:res.filled,status:keepClosed&&!['Filled','Canceled','Rejected'].includes(res.status)?order.status:res.status,reason:null,
      ...(res.closedReason&&!keepClosed?{closedReason:res.closedReason}:{}),currentBrokerOrderId:res.current,...(res.currentPrice?{currentPrice:res.currentPrice}:{}),chain:res.chain,...(res.outside.length&&!order.handsOff?{handsOff:{at:Date.now(),changes:res.outside}}:{})};
    this.save(next);if(creditCheck&&!order.creditCheck){try{this.onCreditCheck?.(next);}catch{}}return next;}
  orderReconciliation(){
    if(!this.orders().some(row=>['Accepted','Uncertain','Submitting','Partially filled'].includes(row.status)))return null;const h=this.reconcileHealth??{failures:0};
    return {status:h.failures?'unconfirmed':'confirmed',lastConfirmedAt:h.lastSuccessAt?new Date(h.lastSuccessAt).toISOString():null,...(h.failures?{failedChecks:h.failures,failingSince:new Date(h.since).toISOString(),error:h.error,
      note:'KIS order history could not be read, so these open-order statuses are not confirmed. An order listed as open may already be filled: compare positions before treating it as additional exposure. New orders in this market, including stop-losses, are blocked until the status is confirmed.'}:{})};
  }
  // Every order KIS lists for the account on a day, whoever placed it (the app or you in KIS), kept with its revision
  // and cancellation links.
  recordHistory(report,day){let key;try{key=this.identity();}catch{return;}const st=this.db.prepare('INSERT INTO broker_orders VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET seenAt=excluded.seenAt,payload=excluded.payload');
    for(const r of report?.orders??[])st.run(`${key}|${day}|${r.orderId}`,key,day,Date.now(),JSON.stringify({...r,market:this.market}));try{this.onHistory?.();}catch{}}
  history(day=this.day()){let key;try{key=this.identity();}catch{return [];}return this.db.prepare('SELECT payload FROM broker_orders WHERE accountKey=? AND day=? ORDER BY rowid').all(key,day).map(r=>JSON.parse(r.payload));}
  // Every recorded KIS order row from a day on, each with its day (for orders made outside the app, outside-fills.cjs).
  historyRange(fromDay){let key;try{key=this.identity();}catch{return [];}return this.db.prepare('SELECT day,payload FROM broker_orders WHERE accountKey=? AND day>=? ORDER BY day,rowid').all(key,fromDay).map(r=>({...JSON.parse(r.payload),day:r.day}));}
  // historyReadAt: when today's history was last read whole (the flow detector's ordersThrough). historyKey: the account it
  // was read for; another account starts again (nothing read yet, the missed days not read).
  resetHistoryFor(key){if(this.historyKey!==key){this.historyKey=key;this.historyReadAt=undefined;this.missedRead=false;this.missedRetryAt=0;this.missedDone=new Set();this.missedFailure=null;}}
  // The account is taken again once KIS answers (found in live use: at launch the first read is asked for before the
  // account is known and answered after the connection, so historyKey was never set and, on closed markets, the history
  // never counted as read). Still unknown: nothing is recorded as read (the next tick reads again). Known only now: the
  // reset is made for it before recording. Another account than when asked (a switch during the read): nothing is
  // recorded, so the old account's orders are never written under the new one's key.
  async syncHistory(day=this.day()){return (await this.readHistory(day)).report;}
  // {report, recorded, key}: recorded only when the account was known when KIS answered and was the one asked for.
  async readHistory(day=this.day()){let key=null;try{key=this.identity();}catch{}if(key)this.resetHistoryFor(key);
    const report=await this.broker.request('orders',{startDate:day,endDate:day});let after=null;try{after=this.identity();}catch{}
    if(!after||key&&after!==key)return {report,recorded:false,key:after};if(!key)this.resetHistoryFor(after);
    // onHistoryRead: after today's whole history is recorded and its read time set (item B: a Korean buy's funding is
    // released by KIS's evidence right after such a read, not only when a balance reading arrives).
    this.recordHistory(report,day);if(day===this.day()){this.historyReadAt=Date.now();try{this.onHistoryRead?.(day);}catch{}}return {report,recorded:true,key:after};}
  // The business days the app did not read, once per account and start: from backfillFrom() (the day the app was last
  // reading, that day included, in this market's own days; undefined while the account is not known yet) to yesterday,
  // within the last 31 calendar days (the buy-back block reaches 30). Read one at a time, a second apart, off the tick:
  // progress is kept per day (missedDone), so a day that fails is retried after 5 minutes without reading the others
  // again; after 3 failures it is named (missedFailure) for Home. Until all are read, missedRead stays false. The days are
  // read for the account the loop started with: when the account changes (or a day is not recorded for it), the loop
  // stops without counting that day or the whole as read, so a new account never counts as read without its own days.
  async syncMissed(now=Date.now()){if(this.missedRead||this.missedRunning||now<(this.missedRetryAt??0))return;const from=this.backfillFrom?.();if(from===undefined)return;const today=this.day();
    if(typeof from!=='string'||from>=today){this.missedRead=true;return;}
    const {isBusinessDay}=require('./business-days.cjs');const days=[],first=new Date(Date.parse(today+'T00:00:00Z')-31*86400000).toISOString().slice(0,10);for(let t=Date.parse((from>first?from:first)+'T00:00:00Z');;t+=86400000){const d=new Date(t).toISOString().slice(0,10);if(d>=today)break;if(isBusinessDay(this.market==='US'?'US':'KR',d))days.push(d);}
    this.missedRunning=true;this.missedDone??=new Set();let start=null;try{start=this.identity();}catch{}let complete=Boolean(start);
    try{for(const d of days){if(!complete)break;if(this.missedDone.has(d))continue;let cur=null;try{cur=this.identity();}catch{}if(cur!==start){complete=false;break;}
        try{const r=await this.readHistory(d);if(!r.recorded||r.key!==start){complete=false;break;}this.missedDone.add(d);if(this.missedFailure?.day===d)this.missedFailure=null;}
        catch(error){const tries=(this.missedFailure?.day===d?this.missedFailure.tries:0)+1;this.missedFailure={day:d,tries,error:String(error?.message??error).slice(0,40)};this.missedRetryAt=Date.now()+300000;throw error;}
        if(this.missedSpacing!==0)await new Promise(r=>setTimeout(r,this.missedSpacing??1000));}
      if(complete)this.missedRead=true;}finally{this.missedRunning=false;}}
  // KIS's fee-and-tax figure for Korean orders made outside the app (the order inquiry, as for the app's own orders), by
  // "<day>|<number>": {charges, filled} once read for that fill, {failed:true} after 6 failed attempts. Read soon after the
  // fill and again every 5 minutes, 3 orders per call, for today's and yesterday's rows; a fill that grows is read again.
  outsideCharges(){let key;try{key=this.identity();}catch{return {};}const {keyOf}=require('./outside-fills.cjs');
    return Object.fromEntries(this.db.prepare('SELECT payload FROM broker_order_charges WHERE accountKey=?').all(key).map(r=>JSON.parse(r.payload)).filter(p=>p.day).map(p=>[keyOf(p.day,p.orderId),Number.isFinite(p.charges)?{charges:p.charges,filled:p.filled}:p.attempts>=6?{failed:true}:null]).filter(([,v])=>v));}
  async refreshOutsideCharges(now=Date.now()){if(this.market!=='KR')return 0;let key;try{key=this.identity();}catch{return 0;}
    const {appOrderIds,keyOf}=require('./outside-fills.cjs');const {norm}=require('./order-chain.cjs');const yesterday=new Date(Date.parse(this.day()+'T00:00:00Z')-86400000).toISOString().slice(0,10);
    // Today's and yesterday's rows, and any older large fill still waiting for its figure (it is not counted until then).
    const {LARGE_KRW}=require('./outside-fills.cjs');const from=new Date(Date.parse(this.day()+'T00:00:00Z')-100*86400000).toISOString().slice(0,10);
    // Rows the detector can list (a kind name it knows), newest first, so a new fill is not kept waiting behind older ones.
    const {kindOf}=require('./outside-fills.cjs');const rows=this.historyRange(from).filter(r=>kindOf(r)&&(r.day>=yesterday||(Number(r.executionAmount)||0)>=LARGE_KRW)).sort((a,b)=>b.day.localeCompare(a.day)||(b.timestamp??0)-(a.timestamp??0)),mine=appOrderIds(rows,this.orders());const get=this.db.prepare('SELECT payload FROM broker_order_charges WHERE id=?'),put=this.db.prepare('INSERT INTO broker_order_charges VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload');
    let done=0;for(const r of rows){if(done>=3)break;if(!(r.filled>0)||mine.has(keyOf(r.day,r.orderId)))continue;const id=`${key}|${r.day}|${norm(r.orderId)}`;const was=get.get(id);
      const p=was?JSON.parse(was.payload):{orderId:String(r.orderId),day:r.day,attempts:0};const grown=Number.isFinite(p.filled)&&p.filled!==r.filled;
      if(Number.isFinite(p.charges)&&!grown||!grown&&p.attempts>=6||now-(p.lastAttempt??0)<300000)continue;done++;const base=grown?{orderId:String(r.orderId),day:r.day,attempts:0}:p;
      try{const c=await this.broker.request('charges',{day:r.day,orderId:String(r.orderId)});
        put.run(id,key,JSON.stringify(c.filled===r.filled&&Number.isFinite(c.charges)?{orderId:String(r.orderId),day:r.day,filled:r.filled,charges:c.charges,retrievedAt:now,lastAttempt:now}:{...base,filled:r.filled,attempts:base.attempts+1,lastAttempt:now,code:'FILL_MISMATCH'}));}
      catch(error){put.run(id,key,JSON.stringify({...base,filled:r.filled,attempts:base.attempts+1,lastAttempt:now,code:String(error?.message??'').slice(0,40)}));}}
    return done;}
  async reconcile() {
    if(this.busy)throw new Error('KIS_ORDER_BUSY');this.busy=true;
    try {
      const now=Date.now(),today=this.day(),orders=this.orders(),MS=require('./market-sessions.cjs'),{norm,resolve}=require('./order-chain.cjs');
      const open=orders.filter(row=>['Submitting','Uncertain','Accepted','Partially filled'].includes(row.status));
      // A U.S. order sent in the KIS daytime session belongs to the session that runs from the evening before a U.S.
      // trading day to its 04:00 New York, but it is dated the New York day it was made: one made after 20:00 New York
      // carries the earlier date while it can still fill until 04:00 the next day, and KIS cancels it then if unfilled
      // (F-KIS-US-HOURS-2026-12). Which day KIS files it (and a revision of it) under is not confirmed, so its history is
      // read on its own day and on its session's day, both from the start. The rule (planner review B2):
      // - closing it (cancelled, rejected, nothing left, expired) happens only in a pass that read both days, or at the
      //   fallback time, the end of the session day's after-market: a day that could not be read, for whatever reason and
      //   at whatever hour, means it is not closed in that pass (a revision filed under the other day could still fill).
      //   If KIS refuses a date not yet begun on every pass, the order stays open until the first pass after New York
      //   midnight that reads it, or the fallback: the accepted cost;
      // - fills are booked from any day that was read, and a filled figure never goes down;
      // - it expires only past its session's end plus a margin (DAYTIME_GRACE_MS: a fill KIS lists late, a PC clock running
      //   fast); every close sets expiredAt, from which its history is read again a few times (below).
      // A failed read of a day other than an open order's own day never counts as a failed check, so other orders are not
      // blocked. Every other order is as before: read on its day, expired once that day is past.
      const daytime=o=>this.market==='US'&&o.session==='us-daytime'?MS.usDaytimeSession(Number.isFinite(o.createdAt)?o.createdAt:Date.parse(o.day+'T12:00:00Z')):null;
      // After a daytime order was closed, its history is read again 1, 5, 15, 60 and 180 minutes after and at the next
      // daytime session's start (when later than those), so a fill KIS lists late is still booked (M4); never for other
      // orders. A slot is used up only by a pass that read every day of the order; a failed one is tried again next pass, at
      // most 10 times.
      this.lateReads??=new Map();this.lateTries??=new Map();
      const lateDue=o=>{if(!['Canceled','Rejected'].includes(o.status)||!Number.isFinite(o.expiredAt)||!o.brokerOrderId||(o.filled??0)>=o.quantity)return 0;const s=daytime(o);if(!s)return 0;
        const next=MS.usDaytimeSession(s.endAt+60000);const due=[1,5,15,60,180].map(m=>o.expiredAt+m*60000).concat(next&&next.startAt>o.expiredAt+180*60000?[next.startAt]:[]);
        const done=this.lateReads.get(o.id)??0,passed=due.filter(t=>now>=t).length;return passed>done?passed:0;};
      const late=orders.map(o=>[o,lateDue(o)]).filter(([,n])=>n>0);
      const planOf=(o,slot=0)=>{const s=daytime(o);const extra=s&&s.day!==o.day?s.day:null;
        return {order:o,late:slot>0,slot,own:o.day,extra,days:extra?[o.day,extra]:[o.day],endsAt:s?s.endAt:null,afterEnd:s?MS.zoned(s.day,MS.usSummer(s.day)?'20:00':'19:00','America/New_York'):null};};
      const plan=[...open.map(o=>planOf(o)),...late.map(([o,n])=>planOf(o,n))];
      // Required: the own days of open orders (a failure there is a failed check, as before). Every other read is optional.
      const required=new Set(open.map(o=>o.day));
      const reports=new Map(),unread=new Set();let failure=null;
      // M3: a row from the session's day is taken only when it names the same stock and side, and, for the order's own
      // number, its original quantity (KIS may give a number again the next day). When both days hold a matching row
      // with one number, the one showing more filled is taken.
      const ticker=s=>String(s??'').split(':').pop().toUpperCase();
      const rowsFor=p=>{const own=reports.get(p.own)??[];if(!p.extra)return own;const root=norm(p.order.brokerOrderId);
        const match=r=>ticker(r.symbol)===ticker(p.order.symbol)&&r.side===p.order.side&&(norm(r.orderId)!==root||Number(r.quantity)===Number(p.order.quantity));
        const out=[...own],at=new Map(own.map((r,i)=>[norm(r.orderId),i]));
        for(const r of reports.get(p.extra)??[]){if(!match(r))continue;const i=at.get(norm(r.orderId));if(i==null)out.push(r);else if(match(out[i])&&(Number(r.filled)||0)>(Number(out[i].filled)||0))out[i]=r;}
        return out;};
      this.keptOpenNoted??=new Set();
      const note=(o,title,body)=>{try{this.onOrderNote?.(o,title,body);}catch{}};
      const closedNow=(prev,next)=>['Canceled','Rejected'].includes(next.status)&&!['Canceled','Rejected'].includes(prev.status);
      const apply=p=>{const o=p.order,bothRead=p.days.every(d=>reports.has(d));
        if(p.late){if(bothRead)this.lateReads.set(o.id,p.slot);else{const t=this.lateTries.get(o.id),n=t?.slot===p.slot?t.n+1:1;this.lateTries.set(o.id,{slot:p.slot,n});if(n>=10)this.lateReads.set(o.id,p.slot);}
          if(!reports.has(p.own))return;
          // A reread that read both days also takes KIS's own final status and reason (a rejection releases the funding as it
          // does in time); it never reopens the order and never lowers a fill.
          const rows=rowsFor(p),res=resolve(o,rows);if(!res)return;const more=res.filled>(o.filled??0),kisFinal=bothRead&&['Canceled','Rejected'].includes(res.status);
          const reason=res.filled>=o.quantity?'filled; KIS reported it after the session ended':kisFinal?(res.closedReason??(more?'KIS reported fills after the session ended':null)):more?'expired at the session end; KIS reported fills after it ended':o.closedReason??null;
          const status=res.filled>=o.quantity?'Filled':kisFinal?res.status:o.status;
          if(!more&&status===o.status&&reason===(o.closedReason??null))return;
          const {closedReason:_c,...next}=this.applyHistory(o,rows,{keepClosed:true,floor:true});this.save({...next,status,...(reason?{closedReason:reason}:{})});
          if(more)note(o,'Late fill booked',`${o.symbol}: KIS reported ${res.filled-(o.filled??0)} more shares filled after the daytime session ended; booked on the order.`);return;}
        if(p.endsAt==null){const next=this.applyHistory(o,rowsFor(p));
          if(o.day<today&&['Accepted','Partially filled'].includes(next.status)&&next.brokerOrderId)this.save({...next,status:'Canceled',closedReason:'expired at the session end',reconciledAt:now});return;}
        // A daytime order. Its own day is always read here (a required read); the session's day may not be.
        const held=!bothRead&&['Canceled','Rejected'].includes(resolve(o,rowsFor(p))?.status);
        let next=this.applyHistory(o,rowsFor(p),{floor:true,noClose:!bothRead});
        if(closedNow(o,next)){next={...next,expiredAt:now};this.save(next);}
        const live=['Accepted','Partially filled'].includes(next.status)&&next.brokerOrderId;
        if(live&&bothRead&&now>=p.endsAt+MS.DAYTIME_GRACE_MS){this.save({...next,status:'Canceled',closedReason:'expired at the session end',expiredAt:now,reconciledAt:now});return;}
        if(live&&!bothRead&&now>=p.afterEnd){this.save({...next,status:'Canceled',closedReason:'expired at the session end',expiredAt:now,reconciledAt:now});
          note(o,'Daytime order closed without KIS history',`${o.symbol}: KIS's order history for ${p.extra} could not be read; the order is closed as expired after that day's after-market and read again later.`);return;}
        if(live&&!bothRead&&(p.extra<=today||held)&&!this.keptOpenNoted.has(o.id)){this.keptOpenNoted.add(o.id);note(o,'Daytime order kept open',`${o.symbol}: KIS's order history for ${p.extra} could not be read, so the order is not closed until it can be (fills are still booked).`);}};
      // Days are read in order and each order is settled once all its days are read, so a failing later read does not
      // hold back orders whose days were already read.
      const pending=new Set(plan);
      for(const day of [...new Set(plan.flatMap(p=>p.days))].sort()){
        try{const report=await this.broker.request('orders',{startDate:day,endDate:day});this.recordHistory(report,day);reports.set(day,report.orders??[]);}
        catch(error){if(required.has(day)){failure=error;break;}unread.add(day);}
        for(const p of [...pending])if(p.days.every(d=>reports.has(d)||unread.has(d))){pending.delete(p);apply(p);}
      }
      if(failure)throw failure;
      this.reconcileHealth={failures:0,lastSuccessAt:Date.now()};
      return this.getState();
    }catch(error){const h=this.reconcileHealth??{failures:0};this.reconcileHealth={...h,failures:(h.failures??0)+1,since:h.failures?h.since:Date.now(),error:/^[A-Z_]{3,40}$/.test(error.message)?error.message:'RECONCILE_FAILED'};throw error;}
    finally{this.busy=false;}
  }
  // Replaces estimated costs of executed orders with broker-reported figures once available, at most every 15 minutes per order.
  // KR: the order inquiry's fee-and-tax amount (live and mock). U.S.: settled trade history (live accounts only), matched by
  // ticker, side and trade date; when other trades of the same kind make the match ambiguous the estimate is kept.
  async refreshCharges(now=Date.now()){
    const {brokerCosts}=require('./trading-costs.cjs');const attempt=(o,status,code=null)=>this.save({...o,reportedCosts:{status,code,attempts:(o.reportedCosts?.attempts??0)+1,lastAttempt:now}});
    const provisional=o=>this.market==='US'&&o.reportedCosts?.status==='reported'&&!(o.reportedCosts.exchangeRate>0);
    const due=this.orders().filter(o=>o.filled>0&&o.fillPrice>0&&o.brokerOrderId&&o.costSettings&&['Filled','Canceled','Rejected'].includes(o.status)&&(!['reported','unavailable','ambiguous'].includes(o.reportedCosts?.status)||provisional(o))&&(o.reportedCosts?.attempts??0)<12&&now-(o.reportedCosts?.lastAttempt??0)>=15*60000&&now-(o.createdAt??now)<10*86400000);
    if(!due.length)return 0;let updated=0;
    if(this.market==='US'){
      const {readTradeHistory,addDay}=require('./trade-history.cjs');const start=due.map(o=>o.day).sort()[0];
      const ranges=await readTradeHistory((a,b,o)=>this.broker.request('charges',{start:a,end:b,...o}),start,this.day(now));
      // Nothing read at all: the failure is the answer for every order (unavailable on mock accounts).
      const failed=ranges.find(r=>r.reason==='READ_FAILED');if(!ranges.some(r=>r.complete)&&failed){const code=failed.code;for(const o of due)attempt(o,code==='FEATURE_UNAVAILABLE'?'unavailable':'pending',code);return 0;}
      const trades=ranges.flatMap(r=>r.rows),near=(a,b)=>Math.abs(Date.parse(a)-Date.parse(b))<=86400000;
      // Dates the history could not be read whole: an absent row is not "not settled", a quantity difference is not
      // final, and even a matching row may have peers on the unread pages, so the order waits (stage 2a).
      const unread=o=>ranges.some(r=>!r.complete&&r.start<=addDay(o.day,1)&&r.end>=addDay(o.day,-1));
      for(const o of due){
        if(unread(o)){attempt(o,'pending','HISTORY_INCOMPLETE');continue;}
        const rows=trades.filter(t=>t.ticker===o.symbol.split(':')[1]&&t.side===o.side&&near(t.tradeDate,o.day));if(!rows.length){attempt(o,'pending','NOT_SETTLED');continue;}
        const peers=this.orders().filter(p=>p.symbol===o.symbol&&p.side===o.side&&near(p.day,o.day)&&p.filled>0),rowQty=rows.reduce((n,r)=>n+r.quantity,0),appQty=peers.reduce((n,p)=>n+p.filled,0);
        if(rowQty!==appQty){attempt(o,'ambiguous','QUANTITY_MISMATCH');continue;}
        // KIS reports zero fees and rate until a trade is final; keep the estimate until it is.
        if(!rows.every(r=>r.exchangeRate>0)){attempt(o,'pending','NOT_FINAL');continue;}
        const share=o.filled/appQty,sum=key=>rows.every(r=>r[key]!=null)?rows.reduce((n,r)=>n+r[key],0)*share:null;
        const reported={status:'reported',source:'KIS settled trade history',feesUSD:Math.round(sum('feesUSD')*100)/100,settlementUSD:sum('settlementUSD')==null?null:Math.round(sum('settlementUSD')*100)/100,settlementKRW:sum('settlementKRW')==null?null:Math.round(sum('settlementKRW')),exchangeRate:rows[0].exchangeRate,settlementDate:rows[0].settlementDate,retrievedAt:now};
        this.save({...o,reportedCosts:reported,resultCosts:brokerCosts({market:'US',side:o.side,quantity:o.filled,price:o.fillPrice,costPerShare:o.costPerShare,symbol:o.symbol,settings:o.costSettings,reported})});updated++;
      }
      return updated;
    }
    for(const o of due){
      try{
        const r=await this.broker.request('charges',{day:o.day,orderId:o.brokerOrderId});if(r.filled!==o.filled){attempt(o,'pending','FILL_MISMATCH');continue;}
        const reported={status:'reported',source:'KIS order inquiry',charges:r.charges,retrievedAt:now};
        this.save({...o,reportedCosts:reported,resultCosts:brokerCosts({market:'KR',side:o.side,quantity:o.filled,price:o.fillPrice,costPerShare:o.costPerShare,symbol:o.symbol,settings:o.costSettings,reported,classification:this.costs?.classify?.(o.symbol)??null})});updated++;
      }catch(error){attempt(o,error.message==='FEATURE_UNAVAILABLE'?'unavailable':'pending',error.message);}
    }
    return updated;
  }
  // Proposals that need approval stay Ready for the user instead of being submitted automatically.
  // Adds fields to an app order (the agent's execution bounds for the tracker), before or after it is sent.
  // The watch's mark (madeBy 'conditional') comes only from propose({conditional:true}): a patch that sets it, or changes
  // it on a watch order, is refused (B-2 review, finding 3).
  annotate(id,patch){const order=this.orders().find(row=>row.id===id);if(!order)return null;if(patch&&'madeBy' in patch&&(patch.madeBy==='conditional'||order.madeBy==='conditional')&&patch.madeBy!==order.madeBy)throw new Error('INVALID_REQUEST');if(patch&&'conditionalId' in patch&&order.conditionalId!=null&&patch.conditionalId!==order.conditionalId)throw new Error('INVALID_REQUEST');
    // A price mode is set by propose only and never changed or removed; a follow order's bound is kept (part 1 review 1).
    if(patch&&'priceMode' in patch&&patch.priceMode!==order.priceMode)throw new Error('INVALID_REQUEST');if(patch&&'tracking' in patch&&order.priceMode==='follow'&&patch.tracking?.bound!==order.tracking?.bound)throw new Error('INVALID_REQUEST');const next={...order,...patch};this.save(next);return next;}
  // Moves an open app order to a new limit price, or cancels it, at KIS, for its unfilled shares. Each number KIS gives
  // a revision joins the order's own chain (brokerOrderIds), so history follows it as the app's. One KIS order action at
  // a time (busy). Refused for an order you took over in KIS (handsOff). An unclear reply stops tracking the order
  // until history shows what happened.
  // block: the buy-back block's cancel (automation.cancelBlockedBuys), which cancels an app buy also after you took it
  // over in KIS or tracking stopped on it.
  async revise(id,{price=null,cancel=false,block=false}={}){
    if(this.busy)throw new Error('KIS_ORDER_BUSY');this.busy=true;let order=null;
    try{order=this.orders().find(row=>row.id===id);if(!order)throw new Error('UNKNOWN_ORDER');
      if(!['Accepted','Partially filled'].includes(order.status)||!order.brokerOrderId)throw new Error('ORDER_NOT_OPEN');if(order.handsOff&&!(cancel&&block))throw new Error('ORDER_TAKEN_OVER');if(order.trackingStopped&&!(cancel&&block))throw new Error('TRACKING_STOPPED');
      if(order.session&&!/regular/.test(order.session))throw new Error('FEATURE_UNAVAILABLE');
      if(!cancel&&!this.validPrice(price))throw new Error('INVALID_ORDER');
      // Your order at a fixed price is not moved in price by anyone (part 1 review 1: only the tracker held it); a cancel
      // is still allowed. A short sale too: no uptick floor raise (the user, 2026-12-22: "Never move it"). A follow order
      // with no usable bound is held the same way.
      if(!cancel&&(order.priceMode==='fixed'||order.priceMode==='follow'&&!(Number(order.tracking?.bound)>0)))throw new Error('PRICE_FIXED');
      const remaining=order.quantity-(order.filled??0);if(remaining<1)throw new Error('ORDER_NOT_OPEN');const from=order.currentBrokerOrderId??order.brokerOrderId;
      // A higher price on a buy is checked and reserved first; the marker is written before the request, so a reply
      // lost to a crash or a timeout leaves the revision unconfirmed and the higher price committed.
      // A revision raising a buy above its effective price (its confirmed current price, else its limit) adds exposure:
      // it needs trading enabled and the order's account connected, before its funds are checked and again after
      // (stage 1 reviews, P1). That permission does not depend on whether the order's reservation already covers the
      // new price (one reduced earlier and raised again still reserves its original limit). Nothing has been sent if it
      // fails, so the commitment is recomputed without it. Sale revisions, lower prices and cancellations reduce exposure
      // and are not held back here.
      // The saved limits apply to it as to a new order (1.5.48 audit, A1): its whole cost on the new terms (filled shares
      // at their price, the rest at the new one) against the order cap, the day's turnover with this order counted once,
      // the company concentration and the product rules. Funds already reserved are not permission. Checked before its
      // funds and again after them, synchronously right before the marker is saved.
      const filledCost=(order.filled??0)*(order.fillPrice??order.currentPrice??order.limitPrice),nextNotional=cancel?order.notional:filledCost+remaining*price;
      if(!cancel&&order.side==='Buy'&&price>(order.currentPrice??order.limitPrice)){
        const stillAllowed=()=>this.revisionStop(order,{price,remaining,notional:nextNotional});
        {const stopped=stillAllowed();if(stopped)throw new Error(stopped);}
        if(this.funding){await this.funding.admitRevision({order,market:this.market,price,balance:null,environment:this.getConnection().snapshot?.environment??null});
          const stopped=stillAllowed();if(stopped){this.funding.track(order);throw new Error(stopped);}}}
      // The order's cost follows its terms: raised at once while the outcome is unknown (counted as the larger), set to the
      // new terms when confirmed, restored when KIS refuses the request.
      order={...order,pendingRevision:{at:Date.now(),from,cancel,...(cancel?{}:{price}),notional:order.notional},...(!cancel&&nextNotional>order.notional?{notional:nextNotional}:{})};this.save(order);
      let result;try{result=await this.broker.request('revise-order',{command:{originalOrderId:from,organization:order.currentOrganization??order.organization??'',symbol:order.symbol,side:order.side,quantity:remaining,price,cancel}});}
      // M-1.5a: a request the request limit refused before it left the app (ORDER_NOT_SENT, or the service's cooldown) was
      // not sent: the order is restored as after a refusal, and its tracking goes on. It changes nothing at KIS.
      catch(error){if(error.message==='BROKER_REJECTED'||notSentError(error)){const {pendingRevision:p,...rest}=order;order={...rest,notional:p.notional??rest.notional};this.save(order);}throw error;}
      {const {pendingRevision:_,...rest}=order;order=rest;}
      order={...order,brokerOrderIds:[...new Set([order.brokerOrderId,...(order.brokerOrderIds??[]),result.brokerOrderId])],currentBrokerOrderId:result.brokerOrderId,...(result.organization?{currentOrganization:result.organization}:{}),
        ...(cancel?{cancelRequestedAt:Date.now()}:{currentPrice:price,notional:nextNotional}),revisions:[...(order.revisions??[]),{at:Date.now(),from,to:result.brokerOrderId,...(cancel?{cancel:true}:{price})}]};
      this.save(order);return order;}
    catch(error){if(order?.pendingRevision&&error.message!=='BROKER_REJECTED'){const {pendingRevision:p,...rest}=order;order={...rest,trackingStopped:{at:Date.now(),reason:'KIS did not confirm a '+(cancel?'cancellation':'revision')},unconfirmed:{from:p.from,cancel,...(cancel?{}:{price})}};this.save(order);}
      else if(order&&error.message==='ORDER_UNCERTAIN'){order={...order,trackingStopped:{at:Date.now(),reason:'KIS did not confirm a '+(cancel?'cancellation':'revision')},unconfirmed:{from:order.currentBrokerOrderId??order.brokerOrderId,cancel,...(cancel?{}:{price})}};this.save(order);}throw error;}
    finally{this.busy=false;}
  }
  // Why a revision raising a buy may not be sent now, or null (1.5.48 audit, A1). Synchronous.
  revisionStop(order,{price,remaining,notional}){
    if(!this.admits(order))return 'DISABLED_OR_EXPIRED';let key=null;try{key=this.identity();}catch{}if(key!==order.accountKey)return 'ACCOUNT_CHANGED';
    let policy=null;try{policy=this.policy();}catch{}if(!policy||policy.day!==this.day())return 'DAILY_SESSION_SETUP_REQUIRED';
    if(!policy.anyStock&&!policy.symbols.includes(order.symbol))return 'INSTRUMENT_NOT_ALLOWED';
    if(!Number.isFinite(notional)||policy.maxOrderKRW!=null&&notional>policy.maxOrderKRW)return 'ORDER_SIZE_LIMIT';
    // A raise is new exposure: held while the daily loss cannot be checked or the day's basis was taken late (1.5.48
    // review round 2). These restrict automatic buys whatever the loss-limit response; a known breach is automation's.
    {const stop=this.lossRestriction({side:'Buy',credit:order.credit});if(stop)return stop;}
    const turnover=this.orders().filter(row=>row.id!==order.id&&row.day===this.day()&&['Submitting','Uncertain','Accepted','Partially filled','Filled','Canceled',...(this.severalOpen?['Cancellation uncertain']:[])].includes(row.status)).reduce((sum,row)=>sum+row.notional,0);
    if(policy.maxDailyTurnoverKRW!=null&&turnover+notional>policy.maxDailyTurnoverKRW)return 'DAILY_TURNOVER_LIMIT';
    const current=this.getConnection().snapshot,balance=this.riskBalance?.accountKey===current?.accountKey?this.riskBalance:current;if(!balance)return 'KIS_NOT_CONNECTED';
    let base;try{base=this.exposureBase(this.limitReading(balance,{side:'Buy',credit:order.credit}),{buy:true})+this.integratedFunding(balance);}catch(error){return error.message;}
    const held=balance.holdings?.find(row=>row.symbol===order.symbol)?.quantity??0;
    // D5 (several orders open): the held balance may be older than the app's fill counts, so the stock's other open buys
    // count at their full quantity, never their remainder: a fill newer than the balance can only overstate.
    const pending=this.pendingOrders(order,null),others=pending.filter(o=>o.side==='Buy'&&o.credit!=='cover'&&require('./broker-open-orders.cjs').sameStock(o.symbol,order.symbol)).reduce((n,o)=>n+o.fullQuantity,0);
    if(policy.maxCompanyPct!=null&&!(base>0&&(held+others+remaining)*price/base*100<=policy.maxCompanyPct))return 'CONCENTRATION_LIMIT';
    // Revisions are made by automatic tracking only: a product rule that requires your approval now holds the raise
    // (1.5.48 review, R2); lower prices, sale revisions and cancellations never come here.
    // F1 (M-1.4 review): the leveraged cap of a raise counts the other open buys at their full quantity too (D5's reason).
    if(this.exposure)try{if(this.exposure.check({account:order.accountKey,symbol:order.symbol,side:'Buy',notional,equity:base,holdings:balance.holdings,pending:pending.map(o=>({...o,notional:o.fullQuantity*o.price}))}).requiresApproval)return 'APPROVAL_REQUIRED';}catch(error){return /^[A-Z_]{3,40}$/.test(error.message)?error.message:'LIMIT_CHANGED';}
    return null;}
  async autoSubmit(id){const order=this.orders().find(row=>row.id===id);const underPermit=!(this.enabled&&this.autoEnabled)&&order?.madeBy==='conditional'&&this.permitHolds();if(underPermit?!this.conditionalPermit.auto:!this.autoEnabled)throw new Error('AUTO_KIS_DISABLED');
    // 2026-11-19, the user's decision (artifacts/reviews/2026-11-19-us-auto-buys/decision.md): automatic U.S. buys are
    // no longer blocked (R15 removed). This market's automatic switch (autoEnabled) governs buys and sales alike. A U.S.
    // buy is checked as a manual one is: KIS's buying power capped at real cash (R17) and the shared ledger under the
    // unknown regime, which counts it against won cash at the rate plus 2% with Korean buys (R3). U6–U9 stay off.
    if(order?.requiresApproval)return {...order,reason:'APPROVAL_REQUIRED'};try{return await this.send(id,this.getConnection().snapshot.environment==='live'?'PLACE LIVE ORDER':'PLACE MOCK ORDER',{automatic:true});}catch(error){if(error.message==='EXTENDED_APPROVAL_REQUIRED')return {...order,reason:'APPROVAL_REQUIRED'};if(error.message==='PRODUCT_APPROVAL_REQUIRED')return this.orders().find(row=>row.id===id)??{...order,requiresApproval:true,reason:'APPROVAL_REQUIRED'};throw error;}}
  // The token fix, fourth review: what an Uncertain order holds, for Home's Needs-you item: with several orders open only
  // its stock's orders (openBlock), otherwise the market's (stocks null). Null when none is Uncertain.
  uncertainHold(){const u=this.orders().filter(o=>o.status==='Uncertain');if(!u.length)return null;
    return {orders:u.slice(0,3),stocks:this.severalOpen?[...new Set(u.map(o=>o.symbol))].slice(0,3):null};}
  // The token fix, fourth review: an Uncertain order you know KIS never took (you checked in KIS) is marked not sent: its
  // funds are released and the market's orders are no longer held by it. The app may then send that order again.
  // Fifth review: only an Uncertain order (a Submitting one may still be on its way), never while a send, revision or
  // cancellation is in flight (busy). A conditional order that sent it is armed again by automation.markNotTaken.
  markNotTaken(id,confirmation){if(confirmation!=='KIS NEVER TOOK IT')throw new Error('APPROVAL_REQUIRED');
    if(this.busy)throw new Error('KIS_ORDER_BUSY');const order=this.orders().find(row=>row.id===id);if(!order||order.status!=='Uncertain')throw new Error('UNKNOWN_ORDER');
    this.save({...order,status:'Rejected',reason:'ORDER_NOT_SENT',notSentCause:'user-confirmed-not-taken',notTakenAt:Date.now()});return this.getState?.()??null;}
  async linkUncertain(id,brokerOrderId,confirmation) {
    if(confirmation!=='LINK BROKER ORDER')throw new Error('APPROVAL_REQUIRED');const order=this.orders().find(row=>row.id===id);if(!order||!['Uncertain','Submitting'].includes(order.status))throw new Error('UNKNOWN_ORDER');
    const report=await this.broker.request('orders',{startDate:order.day,endDate:order.day});const match=report.orders.find(row=>row.orderId===brokerOrderId);
    if(!match||match.symbol!==order.symbol||match.side!==order.side||match.quantity!==order.quantity||match.orderPrice!==order.limitPrice)throw new Error('BROKER_ORDER_MISMATCH');
    this.save({...order,brokerOrderId:match.orderId,status:'Accepted',reason:null});return this.reconcile();
  }
}
module.exports={LiveEngine,WON_RULE,LIMIT_FIELDS};
