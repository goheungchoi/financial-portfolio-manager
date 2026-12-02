// The plan by time, stage (b) (item 8; the user, 2026-12-01: "no let the scout agent decide them. The app takes its output
// and process it."): facts for the trading review and the scout, no instruction text. Per holding, both periods, each named
// for what it is, never one picked over the other and never called a conflict:
// - atPurchase {plannedDays, heldDays, daysLeft}, from the trade plan of the purchases the app filled (trade_outcomes):
//   plannedDays is the horizonDays of the most recent filled purchase of the holding that carried a trade plan; heldDays
//   counts from the first fill since the holding was last at zero; daysLeft counts from the fill of the purchase
//   plannedDays came from. A holding bought only outside the app, or with no plan, reads "not set" for plannedDays and
//   daysLeft, and heldDays from the first fill the app knows, else "not set".
// - scoutNow {horizonDays, statedAt, daysLeft, group}, from the latest plan's target for that stock: horizonDays as the scout
//   stated it, statedAt the run that stated it (carriedFrom for a carried or not-restated target), daysLeft from statedAt,
//   group when the plan in force lists it, else "not stated".
// Per group, the scout's planned share beside the share held now, cash and what no group claims apart. Shares are of the
// whole account the plan covers, in won at the context's rate (a target's own targetWeightPct stays "of total equity in
// its native market"; the two bases are never added together). Days are Seoul calendar days. The app adds up shares and
// counts days; it never renames, merges or grades the scout's groups.
const NOT='not set',DAY=86400000;
const kstDay=t=>Math.floor((t+9*3600000)/DAY);const daysSince=(t,now)=>kstDay(now)-kstDay(t);
const r1=v=>Number.isFinite(v)?Math.round(v*10)/10:null;

// fills: this holding's filled cash long outcomes (OPEN_LONG, CLOSE_LONG), any order.
function atPurchase(fills,now){const sorted=[...fills].filter(o=>Number.isFinite(o.timestamp)&&o.quantity>0).sort((a,b)=>a.timestamp-b.timestamp);
  let qty=0,since=null,opens=[];for(const o of sorted){if(o.effect==='OPEN_LONG'){if(qty<=0){since=o.timestamp;opens=[];}qty+=o.quantity;opens.push(o);}else if(o.effect==='CLOSE_LONG'){qty-=o.quantity;if(qty<=0){qty=0;since=null;opens=[];}}}
  const planned=[...opens].reverse().find(o=>Number.isInteger(o.decision?.plan?.horizonDays)&&o.decision.plan.horizonDays>0);
  return {plannedDays:planned?planned.decision.plan.horizonDays:NOT,heldDays:since!=null?daysSince(since,now):NOT,daysLeft:planned?planned.decision.plan.horizonDays-daysSince(planned.timestamp,now):NOT};}

function scoutNow(target,plan,planAt,now){if(!target)return {horizonDays:NOT,statedAt:NOT,daysLeft:NOT,group:NOT};
  const at=Date.parse(target.carriedFrom??'')||planAt,days=Number.isInteger(target.horizonDays)&&target.horizonDays>0?target.horizonDays:null;
  const listed=new Set((plan.horizonGroups??[]).map(g=>g.name));
  return {horizonDays:days??NOT,statedAt:Number.isFinite(at)?new Date(at).toISOString():NOT,daysLeft:days!=null&&Number.isFinite(at)?days-daysSince(at,now):NOT,group:target.horizonGroup&&listed.has(target.horizonGroup)?target.horizonGroup:'not stated'};}

// holdings: [{symbol, quantity, price, market}]; markets: [{market, equity, cash}] in each market's own currency; usdKRW.
// record: the plan in force {timestamp, plan} or null. fills: filled outcomes of this account (any symbols).
function build({holdings=[],markets=[],usdKRW=null,record=null,fills=[],now=Date.now()}){
  const held=holdings.filter(h=>h&&typeof h.symbol==='string'&&h.quantity>0).slice(0,30);if(!held.length&&!record?.plan)return null;
  const won=(v,market)=>!Number.isFinite(v)?null:market==='US'?(Number.isFinite(usdKRW)?v*usdKRW:null):v;
  const plan=record?.plan??null,planAt=Number.isFinite(record?.timestamp)?record.timestamp:null,targets=new Map((plan?.targets??[]).map(t=>[t.symbol,t]));
  const rows=held.map(h=>({symbol:h.symbol,atPurchase:atPurchase(fills.filter(o=>o.symbol===h.symbol&&/^(OPEN|CLOSE)_LONG$/.test(o.effect??'')),now),scoutNow:plan?scoutNow(targets.get(h.symbol),plan,planAt,now):{horizonDays:NOT,statedAt:NOT,daysLeft:NOT,group:NOT}}));
  const marketOf=h=>h.market??(h.symbol.includes(':')?'US':'KR'),valueOf=h=>won(h.quantity*Number(h.price),marketOf(h));
  // Cash is each market's equity less the value of its holdings (found in live use: KIS's deposit still holds the money of
  // the day's purchases, already counted in the groups, so the shares added to well over 100%). So cash, the groups and
  // "not in a group" add to 100% (rounding aside) on every day; a market's `cash` as given is not used here.
  const all=holdings.filter(h=>h&&typeof h.symbol==='string'&&h.quantity>0);
  const equity=markets.reduce((n,m)=>{const v=won(Number(m.equity),m.market);return n==null||v==null?null:n+v;},0);
  const cash=markets.reduce((n,m)=>{const eq=won(Number(m.equity),m.market),inv=all.filter(h=>marketOf(h)===m.market).reduce((s,h)=>{const v=valueOf(h);return s==null||v==null?null:s+v;},0);return n==null||eq==null||inv==null?null:n+eq-inv;},0);
  const pct=v=>equity>0&&v!=null?r1(v/equity*100):null;
  const out={asOf:new Date(now).toISOString(),...(planAt?{planFrom:new Date(planAt).toISOString()}:{}),
    basis:'Shares are of the whole account the plan covers, in won at the context\'s rate (a target\'s own targetWeightPct is of total equity in its native market; the two are not added together). Days are Seoul calendar days.',holdings:rows};
  if(!plan){out.groups='not stated';return out;}
  const groups=Array.isArray(plan.horizonGroups)?plan.horizonGroups:null;
  if(!groups){out.groups='not stated';}else{const claimed=new Map();for(const h of held){const g=targets.get(h.symbol)?.horizonGroup;if(g&&groups.some(x=>x.name===g)){const v=valueOf(h);claimed.set(g,claimed.get(g)===null||v==null?null:(claimed.get(g)??0)+v);}}
    out.groups=groups.map(g=>({name:g.name,plannedPct:g.plannedPct??NOT,actualPct:!(equity>0)?'not known':claimed.has(g.name)?pct(claimed.get(g.name))??'not known':0}));// never 0 for an unknown equity (review of stage (c), 2026-12-01)
    const inGroups=held.filter(h=>{const g=targets.get(h.symbol)?.horizonGroup;return g&&groups.some(x=>x.name===g);});const free=held.filter(h=>!inGroups.includes(h)).reduce((n,h)=>{const v=valueOf(h);return n==null||v==null?null:n+v;},0);
    out.notInAGroup={actualPct:pct(free)??'not known'};if(plan.sharesOver100)out.plannedOver100=true;}
  out.cash={plannedPct:plan.cashTargetPct??NOT,actualPct:pct(cash)??'not known'};return out;}

// From a trading review's context: positions, quotes or universe prices, markets (combined) or the one market, fx.
function fromReviewContext(context,{record,fills,now}){const price=s=>(context.quotes??[]).find(q=>q.symbol===s)?.price??(context.universe??[]).find(u=>u.symbol===s)?.price??null;
  const holdings=Object.entries(context.positions??{}).map(([symbol,p])=>({symbol,quantity:p?.quantity,price:price(symbol),market:symbol.includes(':')?'US':'KR'}));
  // Item A3: wealth, not sizing: the cash KIS reports (reportedCash) when the check's figure replaced it for the review.
  const markets=Array.isArray(context.markets)&&context.markets.length?context.markets.map(m=>({market:m.market,equity:m.equity,cash:Number.isFinite(m.reportedCash)?m.reportedCash:typeof m.cash==='number'?m.cash:m.cash?.[m.currency]??null})):[{market:context.market??'KR',equity:context.equity,cash:Number.isFinite(context.reportedCash)?context.reportedCash:typeof context.cash==='number'?context.cash:context.cash?.[context.currency??'KRW']??null}];
  return build({holdings,markets,usdKRW:context.fx?.usdKRW??null,record,fills,now});}
// From the scout's accounts: [{market, equity, cash, positions:[{symbol, quantity, price}]}].
function fromScoutAccounts(accounts,{usdKRW,record,fills,now}){const live=(accounts??[]).filter(a=>a&&a.status!=='unavailable');
  return build({holdings:live.flatMap(a=>(a.positions??[]).map(p=>({symbol:p.symbol,quantity:p.quantity,price:p.price,market:a.market??'KR'}))),markets:live.map(a=>({market:a.market??'KR',equity:a.equity,cash:a.cash})),usdKRW,record,fills,now});}
module.exports={build,atPurchase,scoutNow,fromReviewContext,fromScoutAccounts,NOT};
