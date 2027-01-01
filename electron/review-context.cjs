// Shapes a review's context to fit its size budget without losing what the decision rests on.
// 1. A mandatory decision snapshot (holdings, cash, equity reliability, orders, execution restrictions, limits, prices,
//    trigger evidence) is never shortened. Trading costs are the one exception: past every background section, their
//    one-share rows lose fee breakdowns but keep every total, tax figure and tax status (COST_ROWS).
// 2. Long background sections start as summaries; the full section stays with the review and the agent reads it with
//    get_context_detail. A summary keeps ids, dates and missing-data flags, so it never implies complete evidence.
// 3. Only if the request is still over budget, background sections are compressed section by section (sizing keeps
//    symbol, shares and binding constraint; order books keep bid, ask, sizes and freshness; and so on), each recorded
//    as detail the agent can still read. Nothing is cut by row position.
// 4. Still over budget: background sections become references, lowest first (REFERENCE_ORDER). A reference keeps
//    timestamps, a short summary, stale and conflict flags, the rows about held, triggered, ordered or pending symbols,
//    and, for protective sections, every protection and execution state (KEEP); the full section stays readable.
// 5. If the snapshot that is never shortened cannot fit, the review fails with that reason instead of calling the model.
// ordersPerReview (M-6): the most orders this review may return, present only when above 1; the more-orders instruction
// part reads it, so it is never shortened.
const MANDATORY=['environment','market','currency','baseCurrency','equity','cash','positions','orders','orderReconciliation','equityReliability','equityUncertainty','ordersPerReview',
  'markets','risk','emergency','marketSession','executionEnabled','automaticExecutionEnabled','buyingPower','productRisk','quotes','universe','triggerEvidence','fx','tradingCosts','userGuidelines','objective'];
const CT=require('./context-tables.cjs'),CP=require('./context-pages.cjs');
const bytes=value=>Buffer.byteLength(JSON.stringify(value??null));
const wire=context=>Buffer.byteLength(JSON.stringify([{role:'user',content:JSON.stringify(context)}]));
const clip=(text,n)=>{const s=String(text??'');return s.length>n?s.slice(0,n-1)+'…':s;};
// Clipped to about n UTF-8 bytes (Korean text takes three bytes a character, so a character clip keeps three times more).
const clipBytes=(text,n)=>{const s=String(text??'');if(Buffer.byteLength(s)<=n)return s;let out='',size=0;for(const ch of s){const b=Buffer.byteLength(ch);if(size+b>n-3)break;out+=ch;size+=b;}return out+'…';};
const norm=t=>String(t??'').toLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim();

// Summaries given from the start (the full section is available on request).
const SUMMARIES={
  // Scout answers to earlier briefs: what was asked and the start of the answer, by brief id and date.
  'scoutPlan.briefAnswers':rows=>Array.isArray(rows)?rows.map(r=>({briefId:r.briefId,...(r.at?{at:r.at}:{}),...(r.answeredAt?{answeredAt:r.answeredAt}:{}),asked:clip(r.asked,160),answer:clip(r.answer??r.reply??r.summary,240)})):rows,
  // Past episodes: date, title, similarity, themes and what indices did next; driver text on request.
  similarEpisodes:rows=>Array.isArray(rows)?rows.map(({drivers,narrative,summary,...rest})=>({...rest,...(Array.isArray(drivers)?{drivers:drivers.slice(0,2).map(d=>clip(d,90)),driverCount:drivers.length}:{})})):rows,
  // Performance: identical period returns (a short history makes 1M..All the same) are stated once.
  performance:p=>{if(!p?.history)return p;const history=Object.fromEntries(Object.entries(p.history).map(([m,h])=>{if(!Array.isArray(h?.timeWeightedReturns))return [m,h];const groups=[];
    // Stage 3.4: periods are grouped only with the same settlement treatment, and an unavailable one keeps its first
    // reason and its corrections, so a null return is never read as a missing number.
    const extra=r=>({...(r.unavailable?{unavailable:[String(r.unavailable[0]).slice(0,240)]}:{}),...(r.accountingCorrections?{accountingCorrections:r.accountingCorrections}:{}),...(r.settlementAffected?{settlementAffected:r.settlementAffected}:{})}),key=r=>JSON.stringify(extra(r));
    for(const r of h.timeWeightedReturns){const g=groups.find(x=>x.returnPct===r.returnPct&&x.benchmarkPct===r.benchmarkPct&&x.from===r.from&&x.key===key(r));if(g){g.periods.push(r.period);g.partial=g.partial||r.partial;}else groups.push({periods:[r.period],from:r.from,returnPct:r.returnPct,benchmarkPct:r.benchmarkPct,partial:r.partial,key:key(r),extra:extra(r)});}
    return [m,{...h,timeWeightedReturns:groups.map(g=>({period:g.periods.join('/'),from:g.from,returnPct:g.returnPct,benchmarkPct:g.benchmarkPct,...(g.partial?{partial:true}:{}),...g.extra}))}];}));return {...p,history};},
  // News: the same story from several outlets is one item, with every symbol and the highest importance kept.
  news:rows=>{if(!Array.isArray(rows))return rows;const out=[];for(const r of rows){const k=norm(r.title).slice(0,80);const same=out.find(o=>norm(o.title).slice(0,80)===k);
    if(same){same.symbols=[...new Set([...(same.symbols??[]),...(r.symbols??[])])];if(r.importance==='high')same.importance='high';same.outlets=(same.outlets??1)+1;}else out.push({...r});}return out;},
};
// Section-specific compression, used only while the request is over budget, in this order.
const COMPRESS=[
  // Added 2026-11-04 (audit): background that had no compressor. Sector leads keep each market's time, indices and its
  // three strongest and weakest sectors; watchlist reasons and research-gap explanations are clipped (gap status and
  // retry limits stay). Price-watch reasons and desk notes come last, in TIGHT.
  ['sectorLeads',l=>l&&typeof l==='object'?Object.fromEntries(Object.entries(l).map(([m,v])=>[m,v&&Array.isArray(v.sectors)&&v.sectors.length>6?{...v,sectors:[...v.sectors.slice(0,3),...v.sectors.slice(-3)],sectorCount:v.sectors.length}:v])):l],
  // Stage L3: the lending facts keep their header and tradable; the KIS-industry rows and the rest go first.
  ['lending',l=>l&&typeof l==='object'&&!Array.isArray(l)?{basis:l.basis,listReadAt:l.listReadAt,complete:l.complete,...(l.note?{note:l.note}:{}),stocks:l.stocks,withShares:l.withShares,tradable:l.tradable}:l],
  ['discovery',d=>d&&Array.isArray(d.watchlist)?{...d,watchlist:d.watchlist.map(w=>({...w,...(w.reason?{reason:clipBytes(w.reason,90)}:{})}))}:d],
  // Sections added 2026-10-29 had no compressor, so a review over budget could not shorten them and failed
  // (a review just over the byte limit, with large assessments). The full sections stay readable as detail.
  // An assessment keeps its stale parts, conflict and the ids of the sources it rests on; the claims, dates and
  // assumptions are in the full section (get_context_detail, section assessments).
  ['assessments',a=>Array.isArray(a)?a.map(x=>({symbol:x.symbol,updated:x.updated,strategy:x.strategy,horizon:x.horizon,thesis:clipBytes(x.thesis,240),invalidation:clipBytes(x.invalidation,160),stale:x.stale,...(x.staleBecause?{staleBecause:x.staleBecause}:{}),...(x.conflict?{conflict:x.conflict}:{}),held:x.held,sourceIds:(x.evidence??[]).map(e=>e.sourceId).filter(Boolean),full:'get_context_detail section assessments'})):a],
  ['waits',w=>Array.isArray(w)?w.map(x=>({symbol:x.symbol,reason:x.reason,...(x.cause?{cause:x.cause}:{}),question:clipBytes(x.question,150),earliestCheck:x.earliestCheck,expires:x.expires,holdsResearch:x.holdsResearch})):w],
  // Position memory keeps every id, fill, stop and invalidation; rationales and theses are clipped (audit 2026-11-04, Stage 4).
  ['positionMemory',m=>Array.isArray(m)?m.map(r=>({...r,...Object.fromEntries(['lastEntry','lastExit'].filter(k=>r[k]).map(k=>[k,{...r[k],rationale:clipBytes(r[k].rationale,200),...(r[k].thesis?{thesis:clipBytes(r[k].thesis,120)}:{})}]))})):m],
  // A pending decision keeps what stops it executing: its market (closed until it opens), its invalidation and proposal.
  ['pendingDecisions',p=>Array.isArray(p)?p.map(x=>({symbol:x.symbol,action:x.action,quantity:x.quantity,market:x.market,since:x.since,reviews:x.reviews,rationale:clipBytes(x.rationale,240),...(x.invalidation?{invalidation:x.invalidation}:{}),...(x.priceThen!=null?{priceThen:x.priceThen}:{}),...(x.proposalId?{proposalId:x.proposalId}:{})})):p],
  ['reviewScope',s=>s&&Array.isArray(s.changes)?{...s,changes:s.changes.map(c=>clip(c,100)).slice(0,6)}:s],
  ['marketNarrative',n=>n&&typeof n==='object'?{asOf:n.asOf,regime:n.regime,summary:clip(n.summary,400),drivers:(n.drivers??[]).map(d=>({kind:d.kind,title:d.title,...(d.sectors?{sectors:d.sectors}:{})}))}:n],
  ['scoutPlan',s=>s&&typeof s==='object'?{...s,summary:clip(s.summary,300),focus:clip(s.focus,200),targets:(s.targets??[]).map(t=>({...t,...(t.thesis?{thesis:clip(t.thesis,160)}:{}),...(t.watch?{watch:clip(t.watch,120)}:{})}))}:s],
  ['positionSizing',s=>s&&Array.isArray(s.rows)?{...s,rows:s.rows.map(r=>({symbol:r.symbol,maxShares:r.maxShares,limitedBy:r.limitedBy,suggestedStop:r.suggestedStop,maxWeightPct:r.maxWeightPct}))}:s],
  ['orderBooks',o=>o&&Array.isArray(o.books)?{readAt:o.readAt,staleAfterSeconds:o.staleAfterSeconds,books:o.books.map(b=>({symbol:b.symbol,bid:b.bid,ask:b.ask,bidSize:b.bidSize,askSize:b.askSize,ageSeconds:b.ageSeconds,stale:b.stale}))}:o],
  ['macro',m=>Array.isArray(m?.series)?{...m,series:m.series.map(({history,...s})=>s)}:Array.isArray(m)?m.map(({history,...s})=>s):m],
  ['eventCalendar',e=>Array.isArray(e)?e.map(r=>({date:r.date??r.day,kind:r.kind,title:clip(r.title??r.name,90),...(r.symbols?{symbols:r.symbols}:{}),...(r.symbol?{symbol:r.symbol}:{})})):e],
  ['similarEpisodes',e=>Array.isArray(e)?e.map(({drivers,sharedThemes,...r})=>r):e],
  ['performance',p=>p?.history?{...p,history:Object.fromEntries(Object.entries(p.history).map(([m,h])=>[m,!h||typeof h!=='object'||h.unavailable?h:{...(h.basis?{basis:h.basis}:{}),since:h.since,currency:h.currency,benchmark:h.benchmark,...(h.drawdownSinceStart?{drawdownSinceStart:h.drawdownSinceStart}:{}),...(h.returnReliability?{returnReliability:h.returnReliability}:{}),timeWeightedReturns:h.timeWeightedReturns,risk:h.risk?{maxDrawdownPct:h.risk.maxDrawdownPct,currentDrawdownPct:h.risk.currentDrawdownPct,volatilityPct:h.risk.volatilityPct,...(h.risk.daysWithoutReturn?{daysWithoutReturn:h.risk.daysWithoutReturn}:{})}:undefined,...(h.settlement?{settlement:h.settlement}:{})}]))}:p],
  ['topStories',t=>Array.isArray(t)?t.map(r=>({title:clip(r.title,120),outlets:r.outlets,...(r.symbols?{symbols:r.symbols}:{})})):t],
  ['researchGaps',g=>Array.isArray(g)?g.map(({sourcesTried,document,unresolved,...x})=>({...x,...(unresolved?{unresolved:clipBytes(unresolved,120)}:{}),...(sourcesTried?{sourcesTried:sourcesTried.length}:{})})):g],
  ['planGap',g=>g&&Array.isArray(g.targets)?{...g,targets:g.targets.map(({minimumPosition,...t})=>({...t,...(minimumPosition?{minimumPosition:{feasible:minimumPosition.feasible,weightPct:minimumPosition.weightPct}}:{})}))}:g],
];
// Trading costs, only if the request is still over budget after every background section was compressed (before the
// tighter step below): one-share rows lose their fee breakdowns (gross, commission, gain after fees) and keep their
// totals (net cash, gain after estimated tax), every tax figure and the income-tax status with its missing inputs; the
// tax classes are listed once per class with their symbols. Holding sales, settings, rates and the tax model are kept
// as they are; the full section stays readable (get_context_detail, section tradingCosts).
const FEE_BREAKDOWN=['gross','commission','gainAfterFees'];
const withoutFees=side=>side&&typeof side==='object'?Object.fromEntries(Object.entries(side).filter(([k])=>!FEE_BREAKDOWN.includes(k))):side;
const byClass=c=>{const out=[];for(const [symbol,cls] of Object.entries(c)){const key=JSON.stringify(cls);const same=out.find(g=>g.key===key);if(same)same.symbols.push(symbol);else out.push({key,cls,symbols:[symbol]});}
  return out.map(g=>({...g.cls,symbols:g.symbols}));};
const compactMarket=m=>m&&typeof m==='object'?{...m,...(Array.isArray(m.oneShare)?{oneShare:m.oneShare.map(r=>({...r,...(r.buy?{buy:withoutFees(r.buy)}:{}),...(r.sell?{sell:withoutFees(r.sell)}:{})}))}:{}),
  ...(m.tax?.classification&&typeof m.tax.classification==='object'&&!Array.isArray(m.tax.classification)?{tax:{...m.tax,classification:byClass(m.tax.classification)}}:{})}:m;
const COST_ROWS=[
  ['tradingCosts',t=>t&&typeof t==='object'?{...compactMarket(t),...(Array.isArray(t.markets)?{markets:t.markets.map(compactMarket)}:{}),full:'fee breakdowns and per-symbol tax classes: get_context_detail section tradingCosts'}:t],
];
// A second step, used only if the request is still over budget after every section above was compressed: the sections
// whose full versions stay readable keep only what flags them (stale parts, conflict, what blocks execution) and where
// the rest is.
const TIGHT=[
  ['assessments',a=>Array.isArray(a)?a.map(x=>({symbol:x.symbol,updated:x.updated,stale:x.stale,...(x.conflict?{conflict:x.conflict}:{}),held:x.held,sourceIds:x.sourceIds??(x.evidence??[]).map(e=>e.sourceId).filter(Boolean),full:'get_context_detail section assessments'})):a],
  ['waits',w=>Array.isArray(w)?w.map(x=>({symbol:x.symbol,reason:x.reason,...(x.cause?{cause:x.cause}:{}),earliestCheck:x.earliestCheck,holdsResearch:x.holdsResearch})):w],
  ['pendingDecisions',p=>Array.isArray(p)?p.map(x=>({symbol:x.symbol,action:x.action,quantity:x.quantity,market:x.market,since:x.since,...(x.invalidation?{invalidation:clipBytes(x.invalidation,160)}:{}),...(x.proposalId?{proposalId:x.proposalId}:{})})):p],
  // Last (audit 2026-11-04): price-watch reasons and desk note text, after the assessments. The levels, stops and
  // triggers themselves are never shortened.
  ['reviewWatches',w=>Array.isArray(w)?w.map(x=>({...x,...(x.reason?{reason:clipBytes(x.reason,100)}:{})})):w],
  ['agentDesk',d=>d&&Array.isArray(d.notes)?{...d,notes:d.notes.map(n=>({...n,note:clipBytes(n.note,200)}))}:d],
];
// The step's name in the "Review size" log, in words: the other steps shorten, this one does not.
const TABLE_STEP='written as a table, nothing left out',PAGE_STEP='first page, the rest readable',SMALL_STEP='shorter first page, the rest readable',LAST_STEP='one-share costs of the stocks that matter now, the rest readable';
const getPath=(o,p)=>p.split('.').reduce((v,k)=>v?.[k],o);
const setPath=(o,p,v)=>{const [k,...rest]=p.split('.');return rest.length?{...o,[k]:setPath(o[k]??{},rest.join('.'),v)}:{...o,[k]:v};};
// Every section a review context may hold, with its JSON type (null always allowed). Audit 2026-11-04: agentDesk,
// reviewWatches, sectorLeads and discovery had no compressor, so a review whose mandatory part was 24.5 KB failed at
// 70.2 KB. Each section is now one of:
// - mandatory (MANDATORY): never shortened; trading-cost rows only by COST_ROWS.
// - protective (PROTECTIVE): holds protection, execution or research-gating state. Shortened like background, but its
//   reference keeps that state whole (KEEP): armed and rejected stops, triggers, price levels, waits, pending decisions,
//   order follow-up, research-gap status and retry limits.
// - background: shortened by the steps above, then replaced by a reference if the request is still over its target.
// References are made in REFERENCE_ORDER, lowest first. The order is a default, not a claim that a section never matters:
// every reference keeps the section's timestamps, short summary and stale or conflict flags, every row about a focus
// symbol (held, in the trigger evidence, in an order, a pending decision or an armed conditional order) and where the
// full section is (get_context_detail). A section not registered here is treated as background and, once over
// UNREGISTERED_BYTES, given as a reference from the start and named in the size report (unregistered).
const TYPES={environment:'string',market:'string',currency:'string',baseCurrency:'string',equity:'number',cash:'number|object',reportedCash:'number',cashBasis:'string',depositCash:'number',pendingSaleProceeds:'number',unsettledKRW:'number',
  unsettledUncertainKRW:'number',unsettledUSBuysKRW:'number',positions:'object',orders:'array',orderReconciliation:'array|object',equityReliability:'object',equityUncertainty:'object',markets:'array',risk:'object',
  emergency:'object',marketSession:'object',executionEnabled:'boolean',automaticExecutionEnabled:'boolean',buyingPower:'object',productRisk:'object',quotes:'array',universe:'array',triggerEvidence:'object',fx:'object',
  tradingCosts:'object',userGuidelines:'string',objective:'string',paperVersion:'number|string',
  agentDesk:'object',orderFollowUp:'object',pendingDecisions:'array',waits:'array',reviewWatches:'array',researchGaps:'array',
  sectorLeads:'object',discovery:'object',topStories:'array',similarEpisodes:'array',eventCalendar:'array',macro:'object|array',marketRegime:'object',portfolioExposure:'object',marketNarrative:'object',
  decisionScoreboard:'object',reviewInterval:'object',extendedSessions:'array',performance:'object',scoutBrief:'object',news:'array',scoutPlan:'object',planGap:'object',planByTime:'object',lending:'object',positionSizing:'object',previousReview:'object',reviewedLessons:'array',
  lessonConflicts:'array',assessments:'array',positionMemory:'array',orderBooks:'object',reviewScope:'object',ordersPerReview:'number',notHeldPriceReviews:'string',
  ordersMadeOutsideApp:'object',buybackBlocked:'object',openOrdersOutsideApp:'array',appBuysWait:'object',sourcesDown:'array'};
const EXTRA_MANDATORY=['depositCash','reportedCash','cashBasis','pendingSaleProceeds','unsettledKRW','unsettledUncertainKRW','unsettledUSBuysKRW','paperVersion','extendedSessions','notHeldPriceReviews'];
// Orders made outside the app (outside-context.cjs): the block and the open orders are kept whole (bounded at 20 rows);
// the trades are background.
const PROTECTIVE=['agentDesk','orderFollowUp','pendingDecisions','waits','reviewWatches','researchGaps','buybackBlocked','openOrdersOutsideApp','appBuysWait','sourcesDown'];
const REFERENCE_ORDER=['sectorLeads','lending','discovery','topStories','similarEpisodes','eventCalendar','macro','marketRegime','portfolioExposure','marketNarrative','decisionScoreboard','reviewInterval','performance',
  'researchGaps','scoutBrief','news','scoutPlan','planGap','planByTime','positionSizing','reviewWatches','previousReview','reviewedLessons','lessonConflicts','assessments','ordersMadeOutsideApp','positionMemory','orderBooks','reviewScope','waits','pendingDecisions',
  'sourcesDown','appBuysWait','openOrdersOutsideApp','buybackBlocked','orderFollowUp','agentDesk'];
const UNREGISTERED_BYTES=2000;
// The version of these rules, saved with every size-failure record (electron/context-failures.cjs).
const SCHEMA='review-context 2026-11-04';
const classOf=key=>MANDATORY.includes(key)||EXTRA_MANDATORY.includes(key)?'mandatory':PROTECTIVE.includes(key)?'protective':REFERENCE_ORDER.includes(key)?'background':null;
const typeOf=v=>Array.isArray(v)?'array':typeof v;
// Symbols the decision is about now: held, named by the trigger evidence, ordered, pending or under an armed conditional order.
function focusSymbols(context){
  const out=new Set(Object.entries(context.positions??{}).filter(([,p])=>!(p?.quantity<=0)).map(([s])=>s));const add=s=>{if(typeof s==='string'&&s)out.add(s);};
  const t=context.triggerEvidence;add(t?.symbol);(t?.symbols??[]).forEach(add);(t?.events??[]).forEach(e=>{add(e?.symbol);(e?.symbols??[]).forEach(add);});(t?.results??[]).forEach(r=>String(r?.expr??'').replace(/"([^"]+)"/g,(m,s)=>{add(s);return m;}));
  for(const o of [...(context.orders??[]),...(context.orderFollowUp?.orders??[]),...(context.pendingDecisions??[]),...(context.agentDesk?.conditionalOrders?.armed??[])])add(o?.symbol);
  return out;
}
const about=(row,focus)=>Boolean(row&&typeof row==='object'&&(focus.has(row.symbol)||Array.isArray(row.symbols)&&row.symbols.some(s=>focus.has(s))));
const symbolsIn=value=>{const out=new Set();const visit=(x,d)=>{if(!x||typeof x!=='object'||d>4)return;if(typeof x.symbol==='string')out.add(x.symbol);for(const y of Array.isArray(x)?x:Object.values(x))visit(y,d+1);};visit(value,0);return [...out];};
const META=/^(asOf|updated|updatedAt|since|at|date|day|readAt|staleAfterSeconds|stale|staleBecause|conflict|incomplete|partial|complete|status|enabled|auto|regime|score|kind|minutes)$/;
const flagged=rows=>rows.filter(r=>r&&typeof r==='object'&&(r.stale===true||Array.isArray(r.stale)&&r.stale.length||r.conflict)).map(r=>({symbol:r.symbol??null,...(r.stale?{stale:r.stale}:{}),...(r.conflict?{conflict:r.conflict}:{})}));
// What protective and control parts a reference keeps, by section: the client also reads discovery.enabled,
// reviewInterval.auto, scoutBrief and the scout plan's targets to decide the tools and the decision schema.
const fields=(v,keys)=>Object.fromEntries(keys.filter(k=>v[k]!==undefined).map(k=>[k,v[k]]));
const tightWait=TIGHT.find(([k])=>k==='waits')[1],tightPending=TIGHT.find(([k])=>k==='pendingDecisions')[1];
const KEEP={
  agentDesk:(d,focus,pick)=>({triggers:d.triggers,conditionalOrders:d.conditionalOrders,notes:{count:(d.notes??[]).length,index:(d.notes??[]).map(n=>({symbol:n.symbol??null,updated:n.updated??n.updatedAt??null})),...((d.notes??[]).some(n=>about(n,focus))?{focusNotes:pick(d.notes.filter(n=>about(n,focus)))}:{})}}),
  // Stage L3 (review): a reference of the lending facts keeps their time, age note, counts and tradable.
  lending:l=>({listReadAt:l.listReadAt??null,...(l.note?{note:l.note}:{}),stocks:l.stocks,withShares:l.withShares,tradable:l.tradable}),
  orderFollowUp:f=>({orders:f.orders}),
  // At most 5 short rows (source-health.cjs context): kept whole.
  sourcesDown:d=>({rows:d}),
  pendingDecisions:p=>({rows:tightPending(p)}),waits:w=>({rows:tightWait(w)}),
  reviewWatches:w=>({levels:w.map(x=>({symbol:x.symbol,direction:x.direction,price:x.price,percent:x.percent,...(x.priceFired?{priceFired:true}:{})}))}),
  researchGaps:g=>({gaps:g.map(x=>({id:x.id,symbol:x.symbol,...(x.metric?{metric:x.metric,period:x.period}:{}),reviews:x.reviews,since:x.since,status:x.status,cause:x.cause,...(x.symbolWait?{symbolWait:{dataReviews:x.symbolWait.dataReviews,since:x.symbolWait.since}}:{})}))}),
  sectorLeads:l=>Object.fromEntries(Object.entries(l).filter(([,v])=>v&&typeof v==='object'&&!Array.isArray(v)).map(([m,v])=>[m,{asOf:v.asOf,...(Array.isArray(v.sectors)?{strongest:v.sectors.slice(0,2),weakest:v.sectors.slice(-2)}:{})}])),
  discovery:d=>({enabled:d.enabled}),reviewInterval:r=>({auto:r.auto,minutes:r.minutes,...(r.auto?{normal:r.normal,shortest:r.shortest,longest:r.longest,...(r.range?{range:true}:{})}:{})}),
  scoutBrief:b=>({runAllowed:b.runAllowed,remainingRunsToday:b.remainingRunsToday,openBriefs:(b.openBriefs??[]).map(x=>({id:x.id,asOf:x.asOf}))}),
  scoutPlan:(s,focus,pick,n)=>({cashTargetPct:s.cashTargetPct,...(s.weightBasis?{weightBasis:s.weightBasis}:{}),targets:(s.targets??[]).map(t=>({symbol:t.symbol,role:t.role,targetWeightPct:t.targetWeightPct,...(t.weightBasis?{weightBasis:t.weightBasis}:{}),...(t.weightDropped?{weightDropped:true}:{}),...(t.needsReassessment?{needsReassessment:t.needsReassessment}:{}),...(focus.has(t.symbol)&&t.thesis?{thesis:clipBytes(t.thesis,n)}:{})}))}),
  performance:p=>Object.fromEntries(Object.entries(p).filter(([k])=>k!=='history')),
  previousReview:(r,focus,pick,n)=>({action:r.action,...(r.symbol?{symbol:r.symbol,quantity:r.quantity}:{}),verdicts:r.verdicts,explanation:clipBytes(r.explanation,n),...(Array.isArray(r.moreOrders)?{moreOrders:r.moreOrders}:{})}),
  news:(n,focus)=>({important:n.filter(x=>x?.importance==='high'&&!about(x,focus))}),
  reviewedLessons:(l,focus,pick,n)=>({lessons:l.map(x=>clipBytes(x,n))}),lessonConflicts:c=>({conflicts:c}),reviewScope:s=>({kind:s.kind,changes:s.changes}),
  positionSizing:s=>Object.fromEntries(Object.entries(s).filter(([,v])=>v==null||typeof v!=='object')),
  // R1 (2026-12-16): the whole-account totals have no symbol, so the focus rows alone dropped them and the cash share left
  // was performance's (cash alone). targets and holdings stay focus rows; a list kept here is not also a focus row.
  planGap:g=>fields(g,['planCashTargetPct','cashPct','markets','basis','notInPlan']),
  planByTime:p=>fields(p,['groups','notInAGroup','cash','plannedOver100','basis']),
  // movesTogether: the first 4 groups and any later one about a focus symbol (a focus row before R1).
  portfolioExposure:(e,focus)=>({...fields(e,['investedPct','cashPct','largest','top3WeightPct','effectiveHoldings','markets','portfolioBeta','betaCoveragePct']),
    ...(Array.isArray(e.sectors)?{sectors:e.sectors.slice(0,6)}:{}),...(Array.isArray(e.movesTogether)?{movesTogether:e.movesTogether.filter((g,i)=>i<4||about(g,focus)).map(g=>({symbols:g?.symbols,weightPct:g?.weightPct}))}:{})}),
};
// A row in brief: every text in it (two levels down) clipped to 120 bytes; numbers, dates, flags and ids stay.
const brief=row=>{const cut=(v,d)=>typeof v==='string'?clipBytes(v,120):d<2&&Array.isArray(v)?v.map(x=>cut(x,d+1)):d<2&&v&&typeof v==='object'?Object.fromEntries(Object.entries(v).map(([k,x])=>[k,cut(x,d+1)])):v;return cut(row,0);};
// A section given as a reference: where it is in full, what it held, its timestamps, summary and flags, the rows about
// focus symbols, and what KEEP preserves for it. short, the last step: focus rows (and desk notes) in brief, and none
// for a section whose KEEP already lists the state of every row (LISTS_ALL); their texts stay in the full section.
const LISTS_ALL=new Set(['reviewWatches','researchGaps','waits','pendingDecisions']);
function reference(key,value,focus,{short=false}={}){const pick=rows=>!short?rows:LISTS_ALL.has(key)?[]:rows.map(brief);
  const head={reference:`Shortened to fit the request; the full section: get_context_detail section ${key}.`,incomplete:true};const keep=value&&typeof value==='object'&&KEEP[key]?KEEP[key](value,focus,pick,short?120:240):{};
  if(Array.isArray(value)){const rows=pick(value.filter(r=>about(r,focus))),flags=flagged(value.filter(r=>!about(r,focus)));const others=symbolsIn(value.filter(r=>!about(r,focus)));
    return {...head,items:value.length,...(rows.length?{focusRows:rows}:{}),...(others.length?{otherSymbols:others.slice(0,40),...(others.length>40?{moreSymbols:others.length-40}:{})}:{}),...(flags.length?{flagged:flags}:{}),...keep};}
  if(value&&typeof value==='object'){const meta=Object.fromEntries(Object.entries(value).filter(([k,v])=>META.test(k)&&(v==null||typeof v!=='object'||Array.isArray(v)&&v.every(x=>typeof x!=='object'))));
    const rows=Object.fromEntries(Object.entries(value).filter(([k,v])=>Array.isArray(v)&&!(k in keep)).map(([k,v])=>[k,pick(v.filter(r=>about(r,focus)))]).filter(([,v])=>v.length));
    const flags=Object.values(value).filter(Array.isArray).flatMap(flagged);
    return {...head,...meta,...(typeof value.summary==='string'?{summary:clipBytes(value.summary,240)}:{}),...(Object.keys(rows).length?{focusRows:rows}:{}),...(flags.length?{flagged:flags.slice(0,20)}:{}),...keep};}
  return {...head,bytes:bytes(value),...(typeof value==='string'?{start:clipBytes(value,200)}:{})};
}
// limit: the shaping limit for the first request; target leaves room below it for the research rounds (follow-up limit
// 140,000; the first request may be sent up to the refusal limit, and research-review.cjs then keeps less room per call).
// refuse: the refusal limit (ai-models.cjs reviewRefusalLimit), at or above limit; default limit, the one number as
// before. Shaping uses only limit, so a request that fits today is shortened step for step as before; fits says whether
// the request is at or under refuse. A request sent over limit says so in its report (overShaping).
// tables (Claude, ai-models.cjs contextTables): first the lists of context-tables.cjs are written as tables, which loses
// nothing; a later step works on the rows and its result is written as tables again. After the cost rows, the long lists
// keep a first page (context-pages.cjs), and after every reference the one-share costs of other stocks are left out, each
// with where to read the rest. Without it, today's shaping, step for step.
// keep: sections never shortened (no summary, compress or reference step), by model (ai-models.cjs contextKeep: on
// Claude, performance). Empty (every model but Claude): today's shaping, step for step.
function shape(context,{limit=require('./ai-models.cjs').reviewByteLimit({}),refuse=limit,target=0.92,keep=[],tables=false}={}){
  let out=context;const detail={},steps=[];const focus=focusSymbols(context);const kept=k=>keep.includes(String(k).split('.')[0]);
  // The contract: unregistered sections and values of an unexpected type are reported; a large unregistered section is a
  // reference from the start, so it cannot grow the request unchecked.
  const unregistered=Object.keys(context).filter(k=>k!=='detailAvailable'&&!classOf(k)),issues=Object.entries(context).filter(([k,v])=>v!=null&&TYPES[k]&&!TYPES[k].split('|').includes(typeOf(v))).map(([k,v])=>`${k}: ${typeOf(v)}, not ${TYPES[k]}`);
  for(const key of unregistered)if(bytes(context[key])>UNREGISTERED_BYTES){detail[key]=context[key];out={...out,[key]:reference(key,context[key],focus)};steps.push({section:key,kind:'unregistered',bytesSaved:bytes(context[key])-bytes(out[key])});}
  for(const [path,fn] of Object.entries(SUMMARIES)){if(kept(path))continue;const value=getPath(out,path);if(value==null)continue;const next=fn(value);if(bytes(next)<bytes(value)){detail[path]=value;out=setPath(out,path,next);steps.push({section:path,kind:'summary',bytesSaved:bytes(value)-bytes(next)});}}
  // Background sections, then trading-cost rows, then the tighter step, then references; the size is measured before
  // every section and shaping stops as soon as the request, with its list of readable sections, is within the target.
  const measured=()=>wire(Object.keys(detail).length?{...out,detailAvailable:Object.keys(detail)}:out);
  // References, in order; then, only if still over, the same references with their focus rows in brief (built from the
  // section as it was before its first reference).
  const before={},order=[...unregistered.filter(k=>!(k in detail)),...REFERENCE_ORDER];
  const REFERENCES=order.map(key=>[key,value=>{before[key]=value;return reference(key,value,focus);}]),BRIEF=order.map(key=>[key,value=>reference(key,before[key]??value,focus,{short:true})]);
  const TABLED=tables?CT.STEPS.map(key=>[key,value=>CT.tabled(key,value)]):[];let tabling=false;
  // Pages (context-pages.cjs), on Claude only: each built from the section as it was before its first page, as the references are.
  const unpaged={},compare=tables?CP.ranking(context):null,PAGED=tables?CP.PAGES.map(([key])=>[key,null]):[],LAST=tables?[['tradingCosts',null]]:[];
  const cut=(key,kind)=>{const value=unpaged[key]??CT.plainSection(key,out[key]),whole=getPath(context,key);
    const r=kind===LAST_STEP?CP.costsOfNow(value,whole,new Set([...focus,...(Array.isArray(context.scoutPlan?.targets)?context.scoutPlan.targets.map(t=>t?.symbol):[])])):CP.page(key,value,whole,compare,kind===PAGE_STEP?0:1);if(!r)return;
    const next=CT.tabled(key,r.value),saved=bytes(out[key])-bytes(next);if(saved<=0)return;unpaged[key]??=value;detail[key]=r.detail;out={...out,[key]:next};steps.push({section:key,kind,bytesSaved:saved,...(r.of?{shown:r.rows,of:r.of}:{})});};
  for(const [list,kind] of [[TABLED,TABLE_STEP],[COMPRESS,'compressed'],[COST_ROWS,'compacted'],[PAGED,PAGE_STEP],[PAGED,SMALL_STEP],[TIGHT,'tightened'],[REFERENCES,'referenced'],[BRIEF,'referenced in brief'],[LAST,LAST_STEP]])for(const [key,fn] of list){if(measured()<=limit*target)break;
    if(fn===null){if(out[key]!=null&&!kept(key))cut(key,kind);continue;}
    if(kind===TABLE_STEP){tabling=true;if(out[key]==null)continue;const value=out[key],next=fn(value);if(bytes(next)<bytes(value)){out={...out,[key]:next};steps.push({section:key,kind,bytesSaved:bytes(value)-bytes(next)});}continue;}
    if(kind!=='compacted'&&classOf(key)==='mandatory'||out[key]==null||kept(key))continue;const value=out[key],next=tabling?CT.tabled(key,fn(unpaged[key]??CT.plainSection(key,value))):fn(value);
    if(bytes(next)<bytes(value)){detail[key]??=getPath(context,key);out={...out,[key]:next};steps.push({section:key,kind,bytesSaved:bytes(value)-bytes(next)});}}
  const available=Object.keys(detail);if(available.length)out={...out,detailAvailable:available};
  const mandatory=Object.fromEntries(Object.keys(out).filter(k=>classOf(k)==='mandatory').map(k=>[k,out[k]]));
  // With tables, every armed order is sent whole at every size, so it counts as part of what a decision must always see.
  if(tables&&out.agentDesk?.conditionalOrders)mandatory.agentDesk={conditionalOrders:out.agentDesk.conditionalOrders};
  // The list of data sources that do not answer is never the reason a review is refused: left out first.
  if(context.sourcesDown!=null&&wire(out)>refuse){const {sourcesDown,...rest}=context;const r=shape(rest,{limit,refuse,target,keep,tables});return {...r,steps:[...r.steps,{section:'sourcesDown',kind:'left out',bytesSaved:bytes(sourcesDown)}]};}
  const sent=wire(out),over=refuse>limit&&sent>limit&&sent<=refuse?{shapingLimitBytes:limit,overShaping:`over the shaping size after every step: ${sent.toLocaleString('en-US')} of ${limit.toLocaleString('en-US')} (sent; refusal limit ${refuse.toLocaleString('en-US')})`}:refuse>limit?{shapingLimitBytes:limit}:{};
  return {context:out,detail,steps,fits:sent<=refuse,report:{...report(out,refuse),...over,...(unregistered.length?{unregistered}:{}),...(issues.length?{typeIssues:issues}:{})},mandatoryBytes:wire(mandatory),unregistered,issues};
}
// The symbols a decision may name (review size Part B, 2027-01-01): exactly the universe in this context, which must be the
// one that was sent. Both clients read it here from their own request, so the list is never wider than what the AI was
// shown. A universe written as a table gives exactly the symbols of its rows; one in a form this does not know is an explicit
// failure, never an empty or a guessed list.
function shownSymbols(context){let rows=context?.universe;if(CT.isTable(rows))try{rows=CT.untable(rows,'symbol');}catch{rows=null;}
  if(!Array.isArray(rows))throw Object.assign(new Error('VALIDATION_STATE_INVALID'),{detail:'the stocks shown in this request cannot be read'});
  return rows.map(row=>row.symbol);}
// What a request consists of: total wire bytes against the limit and the largest sections.
// The failure for a first request that does not fit: CONTEXT_MANDATORY_TOO_LARGE when the snapshot a decision must always
// see is over the (refusal) limit on its own, CONTEXT_OVER_BUDGET when everything that could be shortened was and the whole is still
// over. Both are local: nothing was sent to the provider.
// shortened: each section that lost something, once; a list written as a table lost nothing and is not one.
function sizeFailure(shaped,{stage='first request'}={}){const r=shaped.report;const code=shaped.mandatoryBytes>r.limitBytes?'CONTEXT_MANDATORY_TOO_LARGE':'CONTEXT_OVER_BUDGET';
  return Object.assign(new Error(code),{detail:{limit:'app bytes',stage,wireBytes:r.wireBytes,limitBytes:r.limitBytes,mandatoryBytes:shaped.mandatoryBytes,largest:r.largest,shortened:[...new Set(shaped.steps.filter(s=>s.kind!==TABLE_STEP).map(s=>s.section))]}});}
function report(context,limit){return {wireBytes:wire(context),limitBytes:limit,largest:Object.entries(context).map(([k,v])=>[k,bytes(v)]).sort((a,b)=>b[1]-a[1]).slice(0,10).map(([k,b])=>`${k}:${b}`)};}
const DETAIL_TOOL={type:'function',name:'get_context_detail',description:'Read a context section that was given as a summary (listed in detailAvailable), or a tool result that was shortened or had parts left out (its fullResult.section, result-N), in bounded parts. A research section whose provenance says complete false has its original at the path in provenance.original, inside that result. part: empty for the whole section, or a path of names, list indexes and symbols separated by / (for example rows/3/thesis, or NASD:NVDA/0/notes where a symbol selects the rows about it), as given in an earlier reply. from: 0 to start; for a long list or text, a reply that does not reach the end gives next.from, and reading the same part from there continues exactly where it stopped. A reply with last true ends that list or text; complete false otherwise means omittedParts or rows given by path name what is still to read.',strict:true,
  parameters:{type:'object',properties:{section:{type:'string'},part:{type:'string'},from:{type:'integer'}},required:['section','part','from'],additionalProperties:false}};
// Size of a value once it is a tool result in the request: the result travels as a JSON string inside the JSON
// request, so every quote, backslash and control character is escaped twice. All tool budgets are in these bytes.
const outBytes=value=>Buffer.byteLength(JSON.stringify(JSON.stringify(value??null)));
// A long text in pieces of at most limit bytes each (as sent), split between characters.
function chunks(text,limit){
  const out=[];let cur='',size=0;for(const ch of text){const c=outBytes(ch)-6;if(cur&&size+c>limit){out.push(cur);cur='';size=0;}cur+=ch;size+=c;}
  out.push(cur);return out;
}
// One bounded piece of a stored section. part is a path of names, list indexes and symbols separated by '/'
// (for example "rows/3/thesis" or "NASD:NVDA/0/notes"; a symbol selects the rows about it). A long list or text is read
// from a position: from is a row index or a character offset, and a reply that stops before the end gives next.from.
// Positions belong to the value, not to the reply's size, so consecutive reads continue exactly where the last one
// ended whatever room each read had: nothing is skipped or repeated. A row, field or text too large for one reply is
// replaced by its path, so everything can be read, and complete is true only when this reply holds all of the part.
// A name inside a path: '/' is written ~1 and '~' is written ~0 (as in a JSON pointer), so a name such as "P/E" is
// one step.
const segment=k=>String(k).replaceAll('~','~0').replaceAll('/','~1'),unsegment=s=>s.replaceAll('~1','/').replaceAll('~0','~');
function detailPart(detail,{section,part='',from=0},limit=8000){
  if(!detail||!Object.hasOwn(detail,section))return {status:'rejected',reason:`No detail for ${JSON.stringify(section)}; available: ${Object.keys(detail??{}).join(', ')||'none'}.`};
  let value=detail[section];const at=[];
  for(const written of String(part??'').split('/').filter(Boolean)){const step=unsegment(written);
    // A six-digit step names a Korean listing when rows have that symbol (000100 is Yuhan, not row 100).
    if(Array.isArray(value)&&/^\d{6}$/.test(step)){const rows=value.filter(r=>r?.symbol===step);if(rows.length){value=rows;at.push(written);continue;}}
    if(Array.isArray(value)&&/^\d+$/.test(step)&&Number(step)<value.length){value=value[Number(step)];at.push(written);continue;}
    if(value&&typeof value==='object'&&!Array.isArray(value)&&Object.hasOwn(value,step)){value=value[step];at.push(written);continue;}
    const rows=Array.isArray(value)?value:value&&typeof value==='object'?value.rows??value.books??value.targets??null:null;const matched=Array.isArray(rows)?rows.filter(r=>r?.symbol===step):[];
    if(matched.length){value=matched;at.push(written);continue;}
    return {status:'rejected',reason:`No part, index or symbol ${JSON.stringify(step)} in ${[section,...at].join('/')}.`,...(value&&typeof value==='object'?{parts:Array.isArray(value)?`indexes 0 to ${value.length-1}`:Object.keys(value).map(segment)}:{})};
  }
  const path=at.join('/'),head={section,...(path?{part:path}:{})},sub=k=>path?`${path}/${segment(k)}`:segment(k),room=limit-500;
  const start=Number.isInteger(from)&&from>0?from:0;
  if(start===0&&outBytes(value)<=limit)return {...head,data:value,complete:true};
  if(start>0&&typeof value!=='string'&&!Array.isArray(value))return {...head,status:'rejected',reason:'from applies to long lists and texts only; read this part from 0.'};
  const position=(end,total,unit)=>({from:start,to:end,[unit]:total,...(end<total?{next:{from:end}}:{last:true})});
  if(typeof value==='string'){
    const chars=Array.from(value);if(start>=chars.length)return {...head,status:'rejected',reason:`from ${start} is past the end of this text (${chars.length} characters).`};
    // Characters from start while they fit, and at least one.
    let end=start,size=0;while(end<chars.length){const c=outBytes(chars[end])-6;if(end>start&&size+c>room)break;size+=c;end++;}
    return {...head,...position(end,chars.length,'totalChars'),text:chars.slice(start,end).join(''),complete:start===0&&end===chars.length,...(end<chars.length?{note:'Long text: read the same part from next.from to continue.'}:{})};
  }
  if(Array.isArray(value)){
    if(start>=value.length)return {...head,status:'rejected',reason:`from ${start} is past the end of this list (${value.length} items).`};
    const data=[];let end=start;
    while(end<value.length){const row=value[end];const item=outBytes(row)>room-200?{omitted:true,path:sub(end),bytes:outBytes(row),...(row?.symbol?{symbol:row.symbol}:{})}:row;
      if(data.length&&outBytes([...data,item])>room)break;data.push(item);end++;}
    const omitted=data.filter(r=>r?.omitted===true&&typeof r.path==='string').map(r=>r.path);
    return {...head,...position(end,value.length,'totalItems'),data,complete:start===0&&end===value.length&&!omitted.length,
      ...(omitted.length?{note:'Rows too large for one reply are given by path: read each with that path as part.'}:end<value.length?{note:'Long list: read the same part from next.from to continue.'}:{})};}
  if(value&&typeof value==='object'){
    const data={},omittedParts=[];for(const [k,v] of Object.entries(value)){if(outBytes({...data,[k]:v})+120*(omittedParts.length+1)<=room)data[k]=v;else omittedParts.push({part:sub(k),bytes:outBytes(v)});}
    return {...head,data,omittedParts,complete:false,note:'Parts too large for this reply are listed by path: read each with that path as part.'};}
  return {...head,status:'too_large',bytes:outBytes(value),complete:false};
}
// Bounds a tool response before it joins the conversation, in bytes as sent (outBytes): whole top-level parts are
// kept in order while they fit. 16 KB each: four responses in a round plus the review's first request stay within the
// follow-up limit. ref, when given, is the get_context_detail section that holds the full response: everything cut or
// left out is listed by path in it, so the agent can read exactly that, continuing from each reply's next.from.
// always: name the full result even when nothing here is cut (a research reply whose digest left parts out says where
// in it the originals are). Parts in PINNED (identity, the next-session marker, instrument risk and provenance) come
// first and are never shortened or left out, wherever they sat in the reply.
const PINNED=['nextSession','status','symbol','name','market','asOf','instrument','fundData','provenance'];
// strict (reviews on Claude, review-size design 2): the names of the parts left out count too, so a reply is never over
// limit however many parts it had; names that do not fit are counted, and reading the section from its top lists them all.
function bound(value,limit=16000,{ref=null,always=false,strict=false}={}){
  const full=ref?{fullResult:{section:ref,read:'Each path in cuts, omittedParts and provenance originals: get_context_detail with this section, that path as part, from 0, then next.from.'}}:{};
  // A reply that must name its full result counts that reference in its size: when both do not fit, it is shortened.
  const named=always&&ref&&value&&typeof value==='object'&&!Array.isArray(value);
  if(outBytes(named?{...value,...full}:value)<=limit)return named?{...value,...full}:value;
  if(!value||typeof value!=='object'||Array.isArray(value))return {status:'too_large',bytes:outBytes(value),...full,note:ref?'Too large for one reply: read it from fullResult, from 0 and then each reply\'s next.from.':'Ask for a narrower request (fewer sections or one symbol).'};
  // A part that does not fit is shortened to the room left when that room is useful (see shrink), so a section asked for
  // alone still arrives; only what cannot fit at all is left out. Pinned parts go first, so they are the last to give way,
  // but they are bounded like the rest: a reply never grows past its limit because of them.
  const spare=500+outBytes(full),out={},omitted=[],shortened=[],cuts=[];
  const ordered=[...PINNED.filter(k=>Object.hasOwn(value,k)).map(k=>[k,value[k]]),...Object.entries(value).filter(([k])=>!PINNED.includes(k))];
  // The size of out with one more part, from the parts' own sizes (measuring all of out for each part took seconds on a
  // reply with thousands of parts): the braces and quotes are 4 bytes, a comma joins the parts.
  let used=4;const added=(k,v)=>{const n=outBytes({[k]:v})-4;return n?n+(used>4?1:0):0;},put=(k,v)=>{used+=added(k,v);out[k]=v;};
  for(const [k,v] of ordered){
    if(used+added(k,v)<=limit-spare){put(k,v);continue;}
    const room=limit-spare-used-added(k,null);
    if(room>=1200&&v&&typeof v==='object'){const cut=shrink(v,room-200);if(cut&&used+added(k,cut.value)<=limit-spare-200){put(k,cut.value);shortened.push(segment(k));cuts.push(...cut.cuts.map(c=>({...c,path:c.path?`${segment(k)}/${c.path}`:segment(k)})));continue;}}
    omitted.push(segment(k));
  }
  // Every part's list cuts come before its text cuts, so when the list of cuts must give way, the text cuts go first
  // and the count left out is stated; the shortened parts themselves stay readable by name.
  cuts.sort((a,b)=>('items' in a?0:1)-('items' in b?0:1));let unlisted=0,names=omitted.length;
  const result=()=>({...out,...(omitted.length?{omittedParts:names<omitted.length?omitted.slice(0,names):omitted}:{}),...(names<omitted.length?{omittedNotListed:omitted.length-names}:{}),...(shortened.length?{shortenedParts:shortened}:{}),...(cuts.length?{cuts}:{}),...(unlisted?{cutsNotListed:unlisted}:{}),...full,
    note:(omitted.length?'Some parts were left out to fit':'Long texts and lists in some parts were shortened to fit')+(unlisted?` (${unlisted} more cuts inside shortenedParts are not listed)`:'')+(ref?'; read them in full from fullResult.':'; request them separately or a narrower part.')});
  while(cuts.length&&outBytes(result())>limit){cuts.pop();unlisted++;}
  if(strict&&outBytes(result())>limit){let low=0,high=omitted.length;while(low<high){names=Math.ceil((low+high)/2);if(outBytes(result())<=limit)low=names;else high=names-1;}names=low;
    if(outBytes(result())>limit)return {status:'too_large',bytes:outBytes(value),...(ref?{fullResult:{section:ref}}:{}),note:ref?'Too large for one reply: read it with get_context_detail from fullResult.section.':'Ask for a narrower request.'};}
  return result();
}
// Statements kept whole when a response is shortened: a guidance sentence cut in half loses its qualification.
const KEEP_WHOLE=new Set(['guidance','results']);
// A copy of a value cut down to limit bytes as sent, and the cuts made, by path: free text (not a list entry) is halved,
// longest first, to no less than 200 characters, then the longest list loses its last entries, statement lists
// (KEEP_WHOLE) last. A list entry is never cut inside, so each statement left is complete. Null when it cannot fit.
function shrink(value,limit){
  const copy=structuredClone(value),cuts=new Map();
  const largest=kind=>{let best=null;
    const visit=(node,holder,key,path,inList)=>{
      if(kind==='text'&&typeof node==='string'&&!inList&&node.length>400&&(!best||node.length>best.size))best={holder,key,path,size:node.length};
      if(node&&typeof node==='object'){
        if(kind==='list'&&Array.isArray(node)&&node.length>1){const rank=[KEEP_WHOLE.has(key)?0:1,outBytes(node)];if(!best||rank[0]>best.rank[0]||rank[0]===best.rank[0]&&rank[1]>best.rank[1])best={list:node,path,rank};}
        for(const [k,v] of Object.entries(node))visit(v,node,k,path?`${path}/${segment(k)}`:segment(k),Array.isArray(node));}};
    visit(copy,null,null,'',false);return best;};
  for(let i=0;i<400&&outBytes(copy)>limit;i++){
    const text=largest('text');if(text){const s=text.holder[text.key];if(!cuts.has(text.path))cuts.set(text.path,{path:text.path,chars:s.length});
      const kept=s.slice(0,Math.max(200,Math.floor(s.length/2)));text.holder[text.key]=kept+'…';cuts.get(text.path).keptChars=kept.length;continue;}
    const list=largest('list');if(list){if(!cuts.has(list.path))cuts.set(list.path,{path:list.path,items:list.list.length});list.list.pop();cuts.get(list.path).keptItems=list.list.length;continue;}
    break;
  }
  // Lists first: a list that lost entries matters more than a text inside it, and a cut inside an entry that was later
  // removed is no longer in the reply (the list cut covers it).
  const all=[...cuts.values()],lists=all.filter(c=>'items' in c);
  const gone=c=>lists.some(l=>c!==l&&c.path.startsWith(l.path?l.path+'/':'')&&Number(c.path.slice(l.path?l.path.length+1:0).split('/')[0])>=l.keptItems);
  return outBytes(copy)<=limit?{value:copy,cuts:[...lists,...all.filter(c=>!('items' in c))].filter(c=>!gone(c))}:null;
}
// The full results of one run (a trading review or a scout run), read back with get_context_detail. Every tool result
// is section result-N, numbered by result so a repeated call id never overwrites an earlier one; a research reply keeps
// the sections its digest shortened as originalSections. base: the run's summarized context sections, if any.
const TRACE=Symbol.for('fpm.research-trace');
// Results and detail reads are listed by call id in the order they were answered, so a call id used twice keeps both
// (occurrence 0, 1, ... matching the order of their outputs in the conversation).
// strict: every bounded result is within its limit (bound).
function resultStore(base=null,{strict=false}={}){
  const stored={},byCall=new Map();let count=0;
  const details=()=>({...(base??{}),...stored}),originalsOf=value=>{const o=value?.[TRACE]?.originals;return o&&Object.keys(o).length?o:null;};
  const add=(callId,entry)=>{if(!byCall.has(callId))byCall.set(callId,[]);byCall.get(callId).push(entry);};
  const part=(args,limit)=>detailPart(details(),{section:String(args?.section??''),part:String(args?.part??''),from:args?.from},limit);
  return {details,
    // Keeps a result and returns it bounded to limit, naming the section that holds all of it.
    keep(callId,value,limit){const ref=`result-${++count}`,originals=originalsOf(value);
      stored[ref]=originals?{...value,originalSections:originals}:value;add(callId,{value,ref});return bound(value,limit,{ref,always:Boolean(originals),strict});},
    // A call answered without a result ("not run"): it takes its place among that id's answers, so the k-th output of an id
    // stays its k-th answer when the id is used again.
    none(callId){add(callId,{});},
    // An answer given again within a new limit: a kept result bounded from all of it, or a detail read made again from
    // the same position, so its next.from always follows what the reply holds. Null when the call is not listed.
    again(callId,limit,occurrence=0){const e=byCall.get(callId)?.[occurrence];if(!e||!e.read&&!e.ref)return null;
      return e.read?part(e.read,Math.min(8000,limit)):bound(e.value,limit,{ref:e.ref,always:Boolean(originalsOf(e.value)),strict});},
    // call id → the sections holding its kept results, in order (null for a detail read).
    refs:()=>new Map([...byCall].map(([id,list])=>[id,list.map(e=>e.ref??null)])),
    read(args,limit,callId=null){if(callId!=null)add(callId,{read:args});return part(args,limit);}};
}
// Combined reviews: each market's trading costs move out of markets[] into one tradingCosts, with the tax model, fee
// assumption and rule version stated once for both markets. Returns {markets, tradingCosts}.
function combineTradingCosts(markets){
  const per=markets.map(row=>row.tradingCosts??{});const shared=per.find(t=>t.taxModel)??{};
  return {markets:markets.map(({tradingCosts,...row})=>row),tradingCosts:{...(shared.taxModel?{taxModel:shared.taxModel,acquisitionFeeAssumption:shared.acquisitionFeeAssumption,ruleVersion:shared.tax?.ruleVersion}:{}),
    markets:per.map(({taxModel,acquisitionFeeAssumption,...t},i)=>({market:t.market??markets[i].market,...t,...(t.tax?{tax:(({ruleVersion,...x})=>x)(t.tax)}:{})}))}};
}
// Whether a review would repeat inputs that already failed for size: the same structure (holdings, orders, sessions,
// important news) and prices within the tolerance, with cash and trigger evidence exactly equal; any fill,
// cancellation, cash change, important headline, session change or new trigger is a material change that runs again.
function sameInputs(failed,next,tolerancePct){
  const saver=require('./token-saver.cjs');if(!failed||!next||failed.exact!==next.exact)return false;
  return JSON.stringify(failed.cash??null)===JSON.stringify(next.cash??null)&&saver.within(failed.state,next.state,Math.max(0.1,tolerancePct/2));
}
// Compared exactly, beside the fingerprint (which allows a price tolerance and ignores trigger evidence): cash in every
// market and what set this review off (a new agent trigger, news event or price watch is material).
// Item A3 (the planner's ruling, 2026-12-01): the Korean cash the review sizes buys from is the figure the cash check
// applies (FundingLedger.krCash, given to the review as buyingPower {fundingCashKRW, cashBasis} by live.fundingHold),
// less the KRW committed to unsettled U.S. buys as the context's cash already is. Only when that figure is missing or
// lower than the context's cash by more than ₩1 (krCheck's own tolerance): then `cash` is that figure (null when
// missing), `reportedCash` keeps the one it replaced and `cashBasis` says why, and the Korean buyingPower pair is
// dropped (cash now says it). Otherwise, the mock case included, the context is left exactly as it was. Never raises
// the figure. Run once at the review's assembly point only: the engine's own context (armed orders, the scout) is not
// touched. Equity and everything that reports wealth stay as they are.
function sizingCash(context){
  if(!context||typeof context!=='object')return context;
  const apply=(row,setCash)=>{const bp=row?.buyingPower;if(!bp||typeof bp!=='object'||!('fundingCashKRW' in bp)||!bp.cashBasis)return false;
    const cash=row.cash;if(typeof cash!=='number'||!Number.isFinite(cash))return false;
    const f=bp.fundingCashKRW,applied=Number.isFinite(f)?f-(Number(row.unsettledUSBuysKRW)||0):null;
    if(applied!=null&&!(cash-applied>1))return false;
    const next={};for(const [k,v] of Object.entries(row)){if(k==='buyingPower')continue;if(k==='cash'){next.cash=applied;next.reportedCash=cash;next.cashBasis=bp.cashBasis;continue;}next[k]=v;}
    for(const k of Object.keys(row))delete row[k];Object.assign(row,next);setCash?.(applied);return true;};
  if(Array.isArray(context.markets)){const kr=context.markets.find(m=>m?.market==='KR');
    if(kr)apply(kr,v=>{if(context.cash&&typeof context.cash==='object')context.cash.KRW=v;});return context;}
  if((context.market??'KR')==='KR'&&context.currency==='KRW'&&context.environment==='kis')apply(context);
  return context;
}
const cashOf=context=>({cash:context.cash??null,markets:(context.markets??[]).map(m=>[m.market,m.cash]),trigger:context.triggerEvidence??null});
module.exports={untabled:CT.untabled,shownSymbols,KEEP,SCHEMA,TYPES,PROTECTIVE,REFERENCE_ORDER,EXTRA_MANDATORY,UNREGISTERED_BYTES,classOf,focusSymbols,reference,sizeFailure,sameInputs,cashOf,sizingCash,detailPart,chunks,combineTradingCosts,shape,report,bound,resultStore,wire,bytes,outBytes,MANDATORY,SUMMARIES,COMPRESS,PINNED,DETAIL_TOOL};
