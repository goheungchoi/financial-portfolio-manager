// The first page of a long list in a review's first request (review size Part B, commit 3, 2027-01-01; Claude only, with
// context-tables.cjs). Used only while the request is still over its target after everything was written as tables and the
// background was compressed. What is left out stays readable: the section is kept whole for get_context_detail in the same
// order as shown, and `more` says how many records were left out, whose they are, and where the next one is.
// Never paged: holdings, cash, open orders, limits, guidelines, quotes, the universe, sale estimates of holdings, armed
// orders, and the facts of position memory (ids, fills, prices, dates) and of the plan's targets (role, weight).
const plain=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const bytes=value=>Buffer.byteLength(JSON.stringify(value??null));
const MIN_SAVED=300;
// What matters now, first: named by the trigger, in an open or pending order, under an armed order (nearest to its level
// first), just sold, then the other holdings by value, then the rest. Ties by symbol, so the order is the same each time.
function ranking(context){
  const price=new Map((context.quotes??[]).filter(q=>q?.price>0).map(q=>[q.symbol,q.price])),t=context.triggerEvidence,named=new Set(),ordered=new Set(),near=new Map();const add=(set,s)=>{if(typeof s==='string'&&s)set.add(s);};
  add(named,t?.symbol);for(const s of t?.symbols??[])add(named,s);for(const e of t?.events??[]){add(named,e?.symbol);for(const s of e?.symbols??[])add(named,s);}
  for(const r of t?.results??[])for(const m of String(r?.expr??'').matchAll(/"([^"]+)"/g))add(named,m[1]);
  for(const o of [...(context.orders??[]),...(context.orderFollowUp?.orders??[]),...(Array.isArray(context.pendingDecisions)?context.pendingDecisions:[])])add(ordered,o?.symbol);
  for(const o of context.agentDesk?.conditionalOrders?.armed??[]){let gap=Infinity;for(const c of o?.conditions??[]){const p=price.get(o.symbol);if(c?.expr===`price("${o.symbol}")`&&p>0&&c.value>0)gap=Math.min(gap,Math.abs(c.value/p-1));}
    if(typeof o?.symbol==='string')near.set(o.symbol,Math.min(near.get(o.symbol)??Infinity,gap));}
  const sold=new Set((Array.isArray(context.positionMemory)?context.positionMemory:[]).filter(r=>r?.lastExit&&!(context.positions?.[r.symbol]?.quantity>0)).map(r=>r.symbol));
  const fx=context.fx?.usdKRW,several=(context.markets??[]).length>1,value=s=>{const p=context.positions?.[s];if(!(p?.quantity>0))return 0;const v=p.quantity*(price.get(s)??p.averagePrice??0);return several&&s.includes(':')?v*(fx>0?fx:1000):v;};
  const rank=s=>named.has(s)?[0,0]:ordered.has(s)?[1,0]:near.has(s)?[2,near.get(s)]:sold.has(s)?[3,0]:value(s)>0?[4,-value(s)]:[5,0];
  const memo=new Map(),of=s=>{if(!memo.has(s))memo.set(s,rank(s));return memo.get(s);};
  const less=(x,y)=>x===y?0:x<y?-1:1;
  return (a,b)=>{const x=of(a),y=of(b);return less(x[0],y[0])||less(x[1],y[1])||less(a,b);};
}
// texts: every record stays, without these fields, which move to a list of their own that is paged. A name with a dot is a
// field inside another. first: what comes before the ranking. ranked false: the list's own order.
const PAGES=[
  ['positionMemory',{at:'',budgets:[5000,2500],texts:['lastEntry.rationale','lastEntry.thesis','lastEntry.invalidation','lastExit.rationale','lastExit.thesis','lastExit.invalidation']}],
  ['agentDesk',{at:'notes',budgets:[2500,1200]}],
  ['scoutPlan',{at:'targets',budgets:[2500,1200],texts:['thesis','watch']}],
  ['planGap',{at:'targets',budgets:[1500,700],first:r=>-Math.abs(Number(r.gapPct)||0)}],
  ['positionSizing',{at:'rows',budgets:[1500,700]}],
  ['discovery',{at:'watchlist',budgets:[900,900],ranked:false}],
];
const RULES=Object.fromEntries(PAGES);
const listOf=(section,value)=>{const {at}=RULES[section];return at?value?.[at]:value;};
const inOrder=(section,list,compare)=>{const {first,ranked=true}=RULES[section];if(!ranked)return list;
  return list.map((r,i)=>[r,i]).sort(([a,i],[b,j])=>(first?first(a)-first(b):0)||compare(String(a?.symbol??''),String(b?.symbol??''))||i-j).map(([r])=>r);};
const split=(row,texts)=>{const facts=structuredClone(row),words={symbol:row.symbol};let any=false;
  for(const path of texts){const [a,b]=path.split('.'),from=b?facts[a]:facts,k=b??a;if(!plain(from)||!Object.hasOwn(from,k))continue;if(b)(words[a]??={})[k]=from[k];else words[k]=from[k];delete from[k];any=true;}
  return {facts,words:any?words:null};};
// One section with its first page, and the whole section in the same order for get_context_detail. Null when there is
// nothing to page: not the form this file knows, a list that fits, or too little saved. step: 0 normal, 1 smaller.
function page(section,value,whole,compare,step){
  const rule=RULES[section],list=listOf(section,value),all=listOf(section,whole);
  if(!Array.isArray(list)||!Array.isArray(all)||all.length!==list.length||list.length<2||!list.every(r=>plain(r)&&typeof r.symbol==='string'))return null;
  // The shown list and the whole one hold the same records in the same order, so one order sorts both.
  const pairs=inOrder(section,list.map((r,i)=>({symbol:r.symbol,gapPct:r.gapPct,r,i})),compare);
  let rows=pairs.map(p=>p.r),full=pairs.map(p=>all[p.i]),facts=null;
  if(full.some((r,i)=>r?.symbol!==rows[i].symbol))return null;
  if(rule.texts){const parts=rows.map((r,i)=>({...split(r,rule.texts),full:full[i]})),sorted=[...parts.filter(p=>p.words),...parts.filter(p=>!p.words)];facts=sorted.map(p=>p.facts);full=sorted.map(p=>p.full);rows=sorted.filter(p=>p.words).map(p=>p.words);}
  let n=0,size=2;while(n<rows.length){const b=bytes(rows[n])+1;if(n&&size+b>rule.budgets[step])break;size+=b;n++;}
  if(n>=rows.length)return null;
  const left=rows.slice(n),more={rows:left.length,of:rows.length,symbols:[...new Set(left.map(r=>r.symbol))],read:{section,part:rule.at,from:n}};
  const shown=rows.slice(0,n),next=rule.texts?(rule.at?{...value,[rule.at]:facts,texts:shown,more}:{facts,texts:shown,more}):{...value,[rule.at]:shown,more};
  return bytes(value)-bytes(next)<MIN_SAVED?null:{value:next,detail:rule.at?{...whole,[rule.at]:full}:full,rows:n,of:rows.length};
}
// A paged section as the list the app reads: the texts go back to their records, and a record whose texts were left out says
// so. Other paged lists stay the shown records with `more`. The value itself when it is not paged.
function unpage(section,value){
  if(!plain(value)||!Array.isArray(value.texts)||!plain(value.more)||!RULES[section]?.texts)return value;
  const at=RULES[section].at,facts=at?value[at]:value.facts;if(!Array.isArray(facts))return value;
  const words=new Map(value.texts.map(t=>[t.symbol,t])),left=new Set(value.more.symbols??[]);
  const rows=facts.map(r=>{const t=words.get(r.symbol);if(!t)return left.has(r.symbol)?{...r,textsLeftOut:true}:r;const out=structuredClone(r);for(const [k,v] of Object.entries(t))if(k!=='symbol')out[k]=plain(v)?{...out[k],...v}:v;return out;});
  if(!at)return rows;const {texts,more,...rest}=value;return {...rest,[at]:rows};
}
// The last step: the cost of one share only for stocks held, ordered, triggered, pending or planned. The others keep their
// quote and stay tradable; their estimates are read from `more`.
function costsOfNow(value,whole,keep){
  const cut=(market,full,part)=>{const list=market?.oneShare,all=full?.oneShare;if(!Array.isArray(list)||!Array.isArray(all)||list.length!==all.length||list.some((r,i)=>r?.symbol!==all[i]?.symbol))return null;
    const now=list.filter(r=>keep.has(r.symbol)),left=list.filter(r=>!keep.has(r.symbol));if(!left.length)return null;
    return {market:{...market,oneShare:now,more:{rows:left.length,of:list.length,symbols:left.map(r=>r.symbol),read:{section:'tradingCosts',part,from:now.length}}},full:{...full,oneShare:[...all.filter(r=>keep.has(r.symbol)),...all.filter(r=>!keep.has(r.symbol))]}};};
  if(!plain(value))return null;const single=cut(value,whole,'oneShare');if(single)return {value:single.market,detail:single.full};
  if(!Array.isArray(value.markets)||!Array.isArray(whole?.markets)||value.markets.length!==whole.markets.length)return null;
  const parts=value.markets.map((m,i)=>cut(m,whole.markets[i],`markets/${i}/oneShare`));if(!parts.some(Boolean))return null;
  return {value:{...value,markets:value.markets.map((m,i)=>parts[i]?.market??m)},detail:{...whole,markets:whole.markets.map((m,i)=>parts[i]?.full??m)}};
}
module.exports={PAGES,MIN_SAVED,ranking,page,unpage,costsOfNow};
