// Company research shared by the agents and the Company page: sections fetched on demand, cached in SQLite,
// composed from KIS (quotes, analysts, estimates, KSD dividends and meetings), OpenDART (filings, financial statements, annual dividend table)
// and, for U.S. stocks, SEC EDGAR (annual financials, dividends, filings).
const {seoulDate}=require('./kis-activity.cjs');
const {AsyncLocalStorage}=require('node:async_hooks');
const HOUR=3600000;
// The source reads behind the agent reply being built, so concurrent replies never mix theirs.
const reads=new AsyncLocalStorage();
// An agent reply carries, under this key, each section's data before the agent digest and the source reads behind it.
// A symbol key never reaches the model (JSON leaves it out) but survives spreading, so the research loops can keep
// the originals for get_context_detail and count cache use (electron/research-meter.cjs).
const TRACE=Symbol.for('fpm.research-trace');
// Filings that change what a holding or candidate is: listing status, trading halts, insolvency, audit opinions, fraud.
const MATERIAL_FILING=/상장폐지|거래정지|관리종목|회생|파산|부도|감사의견|횡령|배임|불성실공시/;
const SECTIONS=['overview','about','analysts','estimates','financials','dividends','events','release','flows','risk','valuation','peers','fund','holdings','factors','fairvalue'];
const FUND_TYPES=new Set(['etf','etn']),STOCK_ONLY=new Set(['about','analysts','estimates','financials','events','release','valuation','peers','factors','fairvalue']),FUND_DEFAULT=['overview','fund','holdings','risk'];
const AGENT_DEFAULT=['overview','analysts','estimates','dividends'];
const US_SECTIONS=['overview','about','risk','financials','dividends','events','release'],US_DEFAULT=['overview','financials','risk'];
const US=/^(NASD|NYSE|AMEX):[A-Z][A-Z0-9.-]{0,14}$/;
// Raw sources and how long each stays fresh.
const SOURCES={overview:{ttl:HOUR/4,from:'kis'},analysts:{ttl:6*HOUR,from:'kis'},estimates:{ttl:12*HOUR,from:'kis'},financials:{ttl:24*HOUR,from:'dart-financials'},
  dividends:{ttl:24*HOUR,from:'kis'},meetings:{ttl:24*HOUR,from:'kis'},dart:{ttl:12*HOUR,from:'dart'},flows:{ttl:2*HOUR,from:'kis'},valuation:{ttl:24*HOUR,from:'kis'},daily:{ttl:6*HOUR,from:'kis'},'index-daily':{ttl:6*HOUR,from:'kis'},fund:{ttl:HOUR/2,from:'kis'},holdings:{ttl:24*HOUR,from:'kis'},sec:{ttl:24*HOUR,from:'sec'},'sec-filings':{ttl:20*HOUR,from:'sec-filings'},'sec-earnings':{ttl:6*HOUR,from:'sec-earnings'},'sec-about':{ttl:7*24*HOUR,from:'sec-about'},'dart-about':{ttl:7*24*HOUR,from:'dart-about'},market:{ttl:10*60000,from:'kis'},'us-market':{ttl:5*60000,from:'kis'}};
const MARKET_INDEX={KOSPI:['0001','KOSPI'],KOSDAQ:['1001','KOSDAQ']};
const NEEDS={overview:['overview'],analysts:['analysts'],estimates:['estimates'],financials:['financials'],dividends:['dividends','dart'],events:['meetings','dart','dividends'],release:['dart'],about:['dart-about'],flows:['flows'],risk:['daily'],valuation:['valuation','overview','financials','dart','estimates'],peers:['overview'],fund:['fund','daily'],holdings:['holdings'],factors:['overview'],fairvalue:['overview','analysts','estimates','valuation','financials','dart']};
// Where else the figures of a section that could not be read may be. Only sections valid for the instrument are named.
const ALTERNATIVES={financials:[['release','latest quarter as filed'],['estimates','past years and consensus'],['events','the latest earnings filing']],valuation:[['overview','current PER, PBR'],['estimates','past years and consensus']],
  estimates:[['analysts','target prices','KR'],['financials','reported years','KR']],release:[['events','the latest earnings filing'],['financials','reported periods']]};
// The sections read from company filings (OpenDART's filing list, SEC): no alternative to each other when that source is
// the failure.
const FROM_FILINGS=new Set(['financials','release','events']);
const {CONFIRMED}=require('./dart-financials.cjs');
const FAILURE_TTL=10*60000;
// The one field per KIS source that says whether an answer is empty. An empty answer never replaces a saved one that was
// not: the saved copy stays, marked stale, until a second empty answer on a later Korean day and at least 12 hours after
// the first (whose time is kept with the row, so it survives a restart). With nothing better saved, an empty answer is an answer.
const list=key=>v=>!v?.[key]?.length;
const EMPTY={overview:v=>v?.price==null,analysts:v=>!v?.brokerages,estimates:list('years'),dividends:list('payments'),holdings:list('holdings'),daily:list('closes'),'index-daily':list('closes'),meetings:list('meetings'),valuation:list('monthly')};
// Price histories: every listing has one, so an empty one with nothing saved is asked for again after an hour.
const ALWAYS=new Set(['daily','index-daily']);
// Where a stock may have none, so an empty list is an answer.
const MAY_BE_NONE=new Set(['analysts','estimates','dividends','meetings','holdings']);
// A bad or empty reply while a saved copy is shown, or for a price history: asked again after an hour, not ten minutes.
const BAD_REPLY=new Set(['INVALID_RESPONSE','EMPTY_REPLY']);
const failureTtl=(reason,source,hit)=>BAD_REPLY.has(reason)&&(hit||ALWAYS.has(source)||source==='valuation')?HOUR:FAILURE_TTL;
const code=error=>/^[A-Z_]{3,40}$/.test(error?.code??error?.message??'')?(error.code??error.message):'DATA_SOURCE_UNAVAILABLE';
// Null, empty and "not applicable" values are dropped so the agents only read what exists.
function prune(value){
  if(Array.isArray(value)){const out=value.map(prune).filter(v=>v!==undefined);return out.length?out:undefined;}
  if(value&&typeof value==='object'){const out={};for(const [k,v] of Object.entries(value)){const p=prune(v);if(p!==undefined)out[k]=p;}return Object.keys(out).length?out:undefined;}
  return value===null||value===''?undefined:value;
}
// A saved copy shown because its source failed says so, with the cause.
const staleOf=main=>main.stale?{stale:true,...(main.staleReason?{staleReason:main.staleReason}:{})}:{};
class ResearchService {
  // classify(symbol, name): the product classification the order checks use (exposure.cjs Exposure.classify, with your
  // overrides and the English names of U.S. listings); by default one on the same database.
  constructor({db,master,kis,provider,kisReady=()=>true,dartReady=()=>false,secReady=()=>false,clock=Date.now,classify=null,health=null,badReply=null}){
    // health: which sources answer (source-health.cjs); only a request really made is noted. badReply: a KIS answer this
    // class judged bad or empty after the request itself succeeded, for the KIS failure log.
    this.health=health;this.badReply=badReply;
    this.db=db;this.master=master;this.kis=kis;this.provider=provider;this.kisReady=kisReady;this.dartReady=dartReady;this.secReady=secReady;this.clock=clock;this.inflight=new Map();this.failures=new Map();
    this.classify=classify??((symbol,name,known)=>(this.exposure??=new (require('./exposure.cjs').Exposure)(db)).classify(symbol,name,known));
    db.exec('CREATE TABLE IF NOT EXISTS research_cache(symbol TEXT NOT NULL,source TEXT NOT NULL,at INTEGER NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(symbol,source));CREATE TABLE IF NOT EXISTS research_snapshots(symbol TEXT NOT NULL,day TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(symbol,day))');
  }
  cached(symbol,source){const row=this.db.prepare('SELECT at,payload FROM research_cache WHERE symbol=? AND source=?').get(symbol,source);if(!row)return null;const saved=JSON.parse(row.payload);if(!saved?.emptyReplyAt)return {at:row.at,value:saved};const {emptyReplyAt,...value}=saved;return {at:row.at,value,emptyReplyAt};}
  // One raw source: fresh cache, a recent failure, or a new fetch (shared by concurrent callers).
  async source(symbol,source,refresh=false){
    const spec=SOURCES[source];let hit=this.cached(symbol,source);
    // Each read is noted for the agent reply being built (see agent): from the cache, a first fetch, a refresh of
    // expired data, stale data kept because the source failed, or unavailable.
    const note=cache=>{reads.getStore()?.push({source,origin:spec.from.startsWith('dart')?'OpenDART':spec.from.startsWith('sec')?'SEC EDGAR':'KIS',cache});};
    // OpenDART results saved before the current format (the periodic reports and each year's EPS kept on their own) are refetched once.
    if(hit&&source==='dart'&&(hit.value?.version??1)<3)hit={...hit,at:0};
    // Statements and valuation history kept from KIS's ended service have another shape and basis: never shown again.
    if(hit&&((source==='financials'&&hit.value?.version!==2)||(source==='valuation'&&(hit.value?.version??1)<3)))hit=null;
    // SEC releases saved with only the first 12,000 characters and the first few statements are fetched again in full.
    if(hit&&source==='sec-earnings'&&hit.value&&!hit.value.status&&(hit.value.version??1)<2)hit={...hit,at:0};
    // Statements or price history with a part that could not be read (not one confirmed absent) are read again after an
    // hour, three times, then once a day until a new or corrected report is filed (see TRIES).
    // Any other answer with a part missing is read again after an hour at most.
    // A description that could not be found in the filing is tried again after a day, not after the full week.
    if(hit&&!refresh&&this.clock()-hit.at<(hit.value?.overviewUnavailable?Math.min(spec.ttl,24*HOUR):(source==='financials'||source==='valuation')&&unread(hit.value)?again(hit.value.tries):unread(hit.value)||(ALWAYS.has(source)&&EMPTY[source](hit.value))?Math.min(spec.ttl,HOUR):spec.ttl)){note('hit');return {status:'ok',retrievedAt:hit.at,data:hit.value};}
    const failed=this.failures.get(symbol+source);if(failed&&!refresh&&this.clock()-failed.at<(failed.ttl??FAILURE_TTL)){note(hit?'stale':'unavailable');return hit?{status:'ok',retrievedAt:hit.at,data:hit.value,stale:true,staleReason:failed.reason}:{status:'unavailable',reason:failed.reason};}
    // A read that joins one in flight is labelled by how that read ended: shared when it answered, stale or unavailable when not.
    const key=symbol+'|'+source;if(this.inflight.has(key))return this.inflight.get(key).then(r=>{note(r.status!=='ok'?'unavailable':r.stale?'stale':'shared');return r;});
    const vendor=spec.from==='kis'?'KIS':spec.from.startsWith('dart')?'DART':'SEC';let asked=true,absent=false;
    const task=(async()=>{
      try{
        let value,mark='';
        if(spec.from==='dart'||spec.from==='dart-about'){if(!this.dartReady())return {status:'unavailable',reason:'DART_KEY_MISSING'};value=await this.provider(spec.from==='dart'?'dart-company':'dart-about',{symbol});if(value?.status==='unavailable'){this.health?.fail(vendor,source,value.reason,symbol);return {status:'unavailable',reason:value.reason};}if(source==='dart'){this.noteParts(value,symbol);value=keepFiled(value,hit);}}
        else if(spec.from==='dart-financials'){
          // The reports to read are chosen from the filing list, so that is read first (its own cache answers as a rule).
          if(!this.dartReady())return {status:'unavailable',reason:'DART_KEY_MISSING'};asked=false;const list=await this.source(symbol,'dart');if(list.status!=='ok')throw new Error(list.reason);asked=true;
          const periodic=list.data?.periodic??(list.data?.filings??[]).filter(f=>f.kind==='periodic').map(({date,title})=>({date,title}));mark=JSON.stringify(periodic.slice(0,2));
          value=await this.provider('dart-financials',{symbol,periodic,...(hit?{previous:{version:hit.value.version,parts:hit.value.parts}}:{})});
          // No report with statements: the same answer for an hour, without asking again; after three times, for a day.
          if(value?.status==='unavailable'){this.health?.fail(vendor,source,value.reason,symbol);const before=this.failures.get(symbol+source),tries=(before?.mark===mark?before.tries:0)+1;this.failures.set(symbol+source,{at:this.clock(),reason:value.reason,ttl:again(tries),tries,mark});return hit?{status:'ok',retrievedAt:hit.at,data:hit.value,stale:true}:{status:'unavailable',reason:value.reason};}
          if(!value?.periods?.length)throw new Error('DART_INVALID_RESPONSE');value=keepStored(value,hit);}
        else if(['sec','sec-filings','sec-earnings','sec-about'].includes(spec.from)){if(!this.secReady())return {status:'unavailable',reason:'SEC_CONTACT_MISSING'};value=await this.provider(spec.from==='sec'?'sec-company':spec.from,{symbol});if(value?.status==='unavailable'){this.health?.fail(vendor,source,value.reason,symbol);return {status:'unavailable',reason:value.reason};}}
        else{if(!this.kisReady())throw new Error('KIS_NOT_CONNECTED');value=await this.kis('research-section',{symbol,section:source});
          absent=value==null||value.listAbsent===true;if(value?.listAbsent!==undefined){const {listAbsent,...rest}=value;value=rest;}
          if(EMPTY[source]?.(value)&&hit&&!EMPTY[source](hit.value)){
            // A list left out of the reply can mean "none", and is also how an ended service looks: with something saved, a
            // bad reply, on every day.
            if(absent){this.badReply?.({section:source,symbol,code:'INVALID_RESPONSE'});throw new Error('INVALID_RESPONSE');}
            const now=this.clock(),first=hit.emptyReplyAt;
            if(!(first&&now-first>=12*HOUR&&seoulDate(first)<seoulDate(now))){if(!first)this.db.prepare('UPDATE research_cache SET payload=? WHERE symbol=? AND source=?').run(JSON.stringify({...hit.value,emptyReplyAt:now}),symbol,source);
              this.health?.fail(vendor,source,'EMPTY_REPLY',symbol);this.badReply?.({section:source,symbol,code:'EMPTY_REPLY'});
              this.failures.set(symbol+source,{at:this.clock(),reason:'EMPTY_REPLY',ttl:Math.max(spec.ttl,HOUR)});return {status:'ok',retrievedAt:hit.at,data:hit.value,stale:true,staleReason:'EMPTY_REPLY'};}}}
        if((source==='financials'||source==='valuation')&&unread(value))value={...value,tries:(hit&&unread(hit.value)&&hit.value.triedFor===mark?hit.value.tries??0:0)+1,triedFor:mark};
        const at=this.clock();this.db.prepare('INSERT INTO research_cache VALUES(?,?,?,?) ON CONFLICT(symbol,source) DO UPDATE SET at=excluded.at,payload=excluded.payload').run(symbol,source,at,JSON.stringify(value));this.failures.delete(symbol+source);this.snapshot(symbol,source,value);
        // An empty list is the answer "none" where a stock may have none: the source works. The list left out proves nothing
        // either way. A source that always has something and gave nothing did not answer.
        if(!EMPTY[source]?.(value)||(MAY_BE_NONE.has(source)&&!absent))this.health?.ok(vendor,source);else if(ALWAYS.has(source))this.health?.fail(vendor,source,'EMPTY_REPLY',symbol);
        return {status:'ok',retrievedAt:at,data:value};
      }catch(error){let reason=code(error);if(reason==='NOT_AN_ETF'&&this.identity(symbol).type!=='etn')reason='INVALID_RESPONSE';// an ETF always has a NAV
        // An error without a code of its own is the app's, not the source's.
        if(asked&&(reason!=='DATA_SOURCE_UNAVAILABLE'||(error?.code??error?.message)===reason))this.health?.fail(vendor,source,error?.notSent===true?error:reason,symbol);
        this.failures.set(symbol+source,{at:this.clock(),reason,ttl:failureTtl(reason,source,hit)});return hit?{status:'ok',retrievedAt:hit.at,data:hit.value,stale:true,staleReason:reason}:{status:'unavailable',reason};}
    })();
    // Registered before it settles and removed after, even when the task finished without waiting.
    this.inflight.set(key,task);void task.finally(()=>{if(this.inflight.get(key)===task)this.inflight.delete(key);});
    return task.then(r=>{note(r.status!=='ok'?'unavailable':r.stale?'stale':hit?'refreshed':'fetched');return r;});
  }
  // The parts of an OpenDART answer that are requests of their own.
  noteParts(value,symbol){if(!this.health)return;for(const [section,part,read] of [['dividends','dividend table',value?.dividends],['preliminary','preliminary earnings',value?.preliminary&&!value.preliminary.unavailable]]){
    const failed=value?.missing?.find(m=>m.part===part);if(failed)this.health.fail('DART',section,failed.code,symbol);else if(read)this.health.ok('DART',section);}}
  // A public section built from its sources; sources are fetched one after another (KIS calls are paced anyway).
  async section(symbol,name,refresh=false){
    if(!SECTIONS.includes(name))return {status:'unavailable',reason:'UNKNOWN_SECTION'};
    if(US.test(symbol))return this.usSection(symbol,name,refresh);
    if(!/^\d{6}$/.test(symbol))return {status:'unavailable',reason:'KOREAN_LISTINGS_ONLY'};
    // Funds have no analysts, statements or filings of their own; fund facts and holdings exist only for ETFs and ETNs.
    const fund=FUND_TYPES.has(this.identity(symbol).type);if(fund&&STOCK_ONLY.has(name))return {status:'unavailable',reason:'NOT_FOR_FUNDS'};if(!fund&&['fund','holdings'].includes(name))return {status:'unavailable',reason:'FUNDS_ONLY'};
    const parts={};for(const source of NEEDS[name])parts[source]=await this.source(symbol,source,refresh);
    const ok=s=>parts[s]?.status==='ok'?parts[s].data:null;const at=Math.min(...Object.values(parts).filter(p=>p.status==='ok').map(p=>p.retrievedAt));
    const main=parts[NEEDS[name][0]];
    if(name==='financials'){if(main.status!=='ok')return main;
      // EPS as the income statement gives it, else from the annual report's dividend table; the payout ratio from that
      // table. EV/EBITDA is the vendor's, from the past years of the KIS estimates when they can be read.
      const table=this.cached(symbol,'dart')?.value,eps=new Map(epsOf(table).map(r=>[r.end,r.eps])),year=/^\d{4}\D?(\d{2})/.exec(table?.dividends?.fiscalYearEnd??'')?.[1];
      const payout=new Map((table?.dividends?.years??[]).filter(r=>r.payoutRatioPct!=null).map(r=>[`${r.year}-${year}`,r.payoutRatioPct]));
      const e=await this.source(symbol,'estimates'),ev=new Map(e.status==='ok'?(e.data?.years??[]).map((y,i)=>[/^\d{4}$/.test(y)?y+'-12':y,e.data.evToEbitda?.[i]]).filter(([y,v])=>/^\d{4}-\d{2}$/.test(y)&&v!=null):[]);
      const {parts:_kept,tries:_tries,triedFor:_for,...shown}=main.data,add=(p,k,m)=>p[k]==null&&m.has(p.end)?{[k]:m.get(p.end)}:{},periods=shown.periods.map(p=>p.yearEnd?{...p,...add(p,'eps',eps),...add(p,'payoutRatioPct',payout),...add(p,'evToEbitda',ev)}:p);
      return {status:'ok',retrievedAt:main.retrievedAt,data:{...shown,periods,...(periods.some(p=>p.evToEbitda!=null)?{vendorFigures:{evToEbitda:'KIS estimates (the broker\'s own figure)'}}:{})},...staleOf(main)};}
    if(name==='dividends'){if(main.status!=='ok')return main;return {status:'ok',retrievedAt:at,data:{...main.data,annualReport:ok('dart')?.dividends??null,...(parts.dart.status!=='ok'?{annualReportUnavailable:parts.dart.reason}:!ok('dart')?.dividends&&unreadPart(ok('dart'),'dividend table')?{annualReportUnavailable:unreadPart(ok('dart'),'dividend table')}:{})}};}
    if(name==='events'){
      const dart=ok('dart'),meetings=ok('meetings')?.meetings??[],dividends=ok('dividends');if(!dart&&!ok('meetings'))return {status:'unavailable',reason:parts.dart.reason??parts.meetings.reason};
      const today=seoulDate(this.clock());
      const upcoming=[...meetings.filter(m=>m.date>=today).map(m=>({date:m.date,kind:'meeting',title:(m.type??'Shareholder meeting')+(m.agenda.length?': '+m.agenda.slice(0,3).join(', '):'')})),
        ...(dividends?.upcoming??[]).filter(p=>p.recordDate>=today).map(p=>({date:p.recordDate,kind:'dividend',title:`Dividend record date (${({'결산':'year-end','분기':'quarterly','중간':'interim'})[p.kind]??p.kind??'cash'})${p.perShare?` · ${p.perShare.toLocaleString()} KRW`:' · amount not set'}`})),
        // An announced results date replaces the estimate.
        ...(dart?.earnings?.announced?.date>=today?[{date:dart.earnings.announced.date,kind:'earnings',title:`Results announcement (IR notice): ${dart.earnings.announced.purpose}${dart.earnings.announced.time?' at '+dart.earnings.announced.time+' KST':''}`,announced:true}]
          :dart?.earnings?.nextExpected?[{date:dart.earnings.nextExpected,kind:'earnings',title:'Preliminary earnings (estimated date)',estimated:true}]:[])].sort((a,b)=>a.date.localeCompare(b.date));
      return {status:'ok',retrievedAt:Number.isFinite(at)?at:this.clock(),data:{upcoming,earnings:dart?.earnings??null,preliminaryEarnings:dart?.preliminary??null,filings:dart?.filings??[],meetings,...(parts.dart.status!=='ok'?{filingsUnavailable:parts.dart.reason}:{}),...(parts.meetings.status!=='ok'?{meetingsUnavailable:parts.meetings.reason}:{}),...(parts.dividends.status!=='ok'?{dividendsUnavailable:parts.dividends.reason}:{})}};
    }
    // The latest earnings disclosure as filed: for Korean stocks the preliminary-earnings filing read from DART.
    if(name==='release'){const dart=ok('dart');if(!dart)return main;if(!dart.preliminary||dart.preliminary.unavailable)return {status:'unavailable',reason:dart.preliminary?.unavailable??'NO_EARNINGS_RELEASE'};
      return {status:'ok',retrievedAt:main.retrievedAt,data:{source:dart.preliminary.source??'DART preliminary earnings filing',...dart.preliminary,earnings:dart.earnings??null}};}
    if(name==='fund'){
      if(main.status!=='ok')return main;const d=main.data;const closes=ok('daily')?.closes??[];let leverage=null;
      // Daily-reset products lose value in choppy markets: annual drag ≈ (L²−L)/2 × σ² of the underlying, with σ estimated from the fund's own volatility.
      if(d.leverageFactor!=null&&d.leverageFactor!==1&&closes.length>=21){const r=closes.slice(1).map((c,i)=>Math.log(c.close/closes[i].close));const m=r.reduce((a,b)=>a+b,0)/r.length;const sd=Math.sqrt(r.reduce((a,b)=>a+(b-m)**2,0)/(r.length-1))*Math.sqrt(252);const L=d.leverageFactor,under=sd/Math.abs(L);
        leverage={factor:L,dailyReset:true,fundVolatilityPct:Math.round(sd*1000)/10,underlyingVolatilityPct:Math.round(under*1000)/10,estimatedAnnualDragPct:Math.round((L*L-L)/2*under*under*1000)/10,note:'Returns compound daily, so over weeks they drift from the multiple of the index; the drag grows with volatility. Suited to short holding periods.'};}
      return {status:'ok',retrievedAt:main.retrievedAt,data:{...d,...(leverage?{leverage}:{})}};
    }
    if(name==='holdings'&&main.status==='ok'){
      // Sector names come from the market overview (KOSPI sector indices); load it once if it is not cached yet.
      if(!this.cached('MARKET','market'))await this.market();
      const names=new Map((this.cached('MARKET','market')?.value?.kospiSectors??[]).map(r=>[r.code,r.name]));const mix=new Map();
      for(const h of main.data.holdings??[]){const sector=this.master?.get?.(h.symbol)?.sector??null;const key=sector??'other';mix.set(key,(mix.get(key)??0)+h.weightPct);}
      const sectors=[...mix.entries()].map(([code,weightPct])=>({code:code==='other'?null:code,name:code==='other'?'Other or unlisted':names.get(code)??`Sector ${code}`,weightPct:Math.round(weightPct*10)/10})).sort((a,b)=>b.weightPct-a.weightPct);
      return {status:'ok',retrievedAt:main.retrievedAt,data:{...main.data,sectors:main.data.holdings?.length?sectors:[]}};
    }
    if(name==='risk'){
      if(main.status!=='ok')return main;const id=this.identity(symbol);const [code,label]=MARKET_INDEX[id.market]??MARKET_INDEX.KOSPI;
      const market=await this.source(code,'index-daily',refresh);const sector=id.sector&&id.sector!==code?await this.source(id.sector,'index-daily',refresh):null;
      const metrics=require('./kis-insights.cjs').riskMetrics(main.data.closes,market.status==='ok'?market.data.closes:[],sector?.status==='ok'?sector.data.closes:[]);
      if(!metrics)return tooShort(main.data.closes);
      return {status:'ok',retrievedAt:main.retrievedAt,data:{...metrics,marketIndex:label,sectorIndex:sector?.status==='ok'?id.sector:null,technicals:require('./indicators.cjs').technicals(main.data.closes),closes:main.data.closes.slice(-120).map(({date,close})=>({date,close}))}};
    }
    if(name==='valuation'){
      if(main.status!=='ok')return main;const o=ok('overview');const current={price:o?.price??null,per:o?.per??null,pbr:o?.pbr??null};
      const vs=(value,range)=>value&&range?.median?Math.round((value/range.median-1)*1000)/10:null;
      const history=this.valuationOf(parts);
      return {status:'ok',retrievedAt:main.retrievedAt,data:{...history,current,perVsMedianPct:vs(current.per,history.perRange),pbrVsMedianPct:vs(current.pbr,history.pbrRange)},...staleOf(main)};
    }
    if(name==='peers'){
      const id=this.identity(symbol);const list=this.master?.peers?.(symbol,5)??[];if(!list.length)return {status:'unavailable',reason:'NO_PEERS'};
      const rows=[];for(const peer of [{symbol,name:id.name,marketCap:id.marketCapKRW},...list]){const o=peer.symbol===symbol?main:await this.source(peer.symbol,'overview',refresh);const d=o.status==='ok'?o.data:{};
        rows.push({symbol:peer.symbol,name:peer.name,self:peer.symbol===symbol,marketCapKRW:d.marketCapKRW??peer.marketCap??null,per:d.per??null,pbr:d.pbr??null,changePct:d.changePct??null});}
      const median=key=>{const v=rows.filter(r=>!r.self&&r[key]!=null).map(r=>r[key]).sort((a,b)=>a-b);return v.length?v[Math.floor((v.length-1)/2)]:null;};const self=rows[0];
      const prem=(key,m)=>self[key]!=null&&m?Math.round((self[key]/m-1)*1000)/10:null;const perMedian=median('per'),pbrMedian=median('pbr');
      return {status:'ok',retrievedAt:main.status==='ok'?main.retrievedAt:this.clock(),data:{sector:id.sector,sectorName:main.status==='ok'?main.data.sectorName:null,rows,peerMedianPer:perMedian,peerMedianPbr:pbrMedian,perVsPeersPct:prem('per',perMedian),pbrVsPeersPct:prem('pbr',pbrMedian),note:'Peers are the largest listed stocks in the same KRX index sector.'}};
    }
    if(name==='factors')return this.factors(symbol,refresh);
    if(name==='fairvalue')return this.fairValue(symbol,parts,refresh);
    if((name==='analysts'||name==='estimates')&&main.status==='ok'){const trend=this.consensusTrend(symbol);return {status:'ok',retrievedAt:main.retrievedAt,data:{...main.data,...(trend?{consensusTrend:trend}:{})},...staleOf(main)};}
    return main.status==='ok'?{status:'ok',retrievedAt:main.retrievedAt,data:main.data,...staleOf(main)}:main;
  }
  // Year-end PER history: KIS month-end prices with the EPS of the annual reports, then of the estimates' past years.
  valuationOf(parts){const ok=s=>parts[s]?.status==='ok'?parts[s].data:null;const december=r=>/-12$/.test(r.end);const e=ok('estimates');
    const past=(e?.years??[]).map((y,i)=>({end:/^\d{4}$/.test(y)?y+'-12':y,eps:e.eps?.[i]??null})).filter(r=>/^\d{4}-\d{2}$/.test(r.end));
    const year=r=>({year:r.end.slice(0,4),eps:r.eps,bps:r.bps}),filed=(ok('financials')?.periods??[]).filter(r=>r.yearEnd);
    return ok('valuation')?require('./kis-insights.cjs').valuationHistory(ok('valuation'),[...epsOf(ok('dart')),...filed.filter(r=>r.eps!=null)].filter(december).map(year),past.filter(december).map(year),filed.filter(december).map(year)):null;}
  // U.S. stocks: KIS quote and price history, SEC annual facts and filings.
  async usSection(symbol,name,refresh){
    if(!US_SECTIONS.includes(name))return {status:'unavailable',reason:'KOREAN_LISTINGS_ONLY'};
    if(name==='overview')return this.source(symbol,'overview',refresh);
    if(name==='risk'){
      const daily=await this.source(symbol,'daily',refresh);if(daily.status!=='ok')return daily;const market=await this.source('SPX','index-daily',refresh);
      const metrics=require('./kis-insights.cjs').riskMetrics(daily.data.closes,market.status==='ok'?market.data.closes:[],[]);if(!metrics)return tooShort(daily.data.closes);
      return {status:'ok',retrievedAt:daily.retrievedAt,data:{...metrics,marketIndex:'S&P 500',sectorIndex:null,currency:'USD',technicals:require('./indicators.cjs').technicals(daily.data.closes),closes:daily.data.closes.slice(-120).map(({date,close})=>({date,close}))}};
    }
    // The latest earnings release read from its 8-K exhibit: results and guidance in the company's words, with the source.
    if(name==='release')return this.source(symbol,'sec-earnings',refresh);
    // What the company does, from its latest 10-K (or 20-F) business section.
    if(name==='about')return this.source(symbol,'sec-about',refresh);
    const sec=await this.source(symbol,'sec',refresh);if(sec.status!=='ok')return sec;const d=sec.data;
    if(name==='financials')return {status:'ok',retrievedAt:sec.retrievedAt,data:{currency:'USD',source:'SEC 10-K filings',periods:d.annual.map(r=>({...r,period:'FY'+r.fiscalYearEnd.slice(0,4)+(r.fiscalYearEnd.slice(5,7)!=='12'?` (to ${r.fiscalYearEnd.slice(0,7)})`:'')}))}};
    if(name==='dividends'){
      const overview=await this.source(symbol,'overview');const price=overview.status==='ok'?overview.data.price:null;const latest=d.dividends.years[0];
      return {status:'ok',retrievedAt:sec.retrievedAt,data:{currency:'USD',payments:[],frequency:d.dividends.years.length?'reported':'none',trailing12mPerShare:null,trailingYieldPct:latest&&price?Math.round(latest.perShare/price*10000)/100:null,yieldBasis:latest?'Last fiscal year dividends per share over the current price':null,annualReport:{source:'SEC 10-K',years:d.dividends.years}}};
    }
    // A report date listed on the U.S. earnings calendar wins over the estimate from past filings.
    const today=seoulDate(this.clock());const listed=this.listedEarnings?.(symbol)??null;
    const upcoming=listed?[{date:listed.date,kind:'earnings',title:`Quarterly earnings (scheduled${listed.time==='after-close'?', after the U.S. close':listed.time==='before-open'?', before the U.S. open':''}; ${listed.source})`,estimated:false,...(listed.epsForecast!=null?{epsForecast:listed.epsForecast}:{})}]:d.earnings?.nextExpected&&d.earnings.nextExpected>=today?[{date:d.earnings.nextExpected,kind:'earnings',title:'Quarterly earnings (estimated date)',estimated:true}]:[];
    return {status:'ok',retrievedAt:sec.retrievedAt,data:{upcoming,earnings:d.earnings,filings:d.filings,meetings:[]}};
  }
  // Korean market overview: breadth, sector moves and the day's largest foreign and institutional buying.
  async market(refresh=false){return this.source('MARKET','market',refresh);}
  async usMarket(refresh=false){return this.source('MARKET','us-market',refresh);}
  // Factor ranks within the largest same-sector stocks: value, momentum, quality, growth and low volatility, as percentiles.
  async factors(symbol,refresh){
    const id=this.identity(symbol);const peers=this.master?.peers?.(symbol,8)??[];if(!peers.length)return {status:'unavailable',reason:'NO_PEERS'};
    const group=[];
    for(const p of [{symbol,name:id.name},...peers]){
      const [o,d,e]=[await this.source(p.symbol,'overview',refresh),await this.source(p.symbol,'daily',refresh),await this.source(p.symbol,'estimates',refresh)];
      const ov=(o.status==='ok'?o.data:null)??{},closes=(d.status==='ok'?d.data?.closes:null)??[],est=(e.status==='ok'?e.data:null)??{};
      const ret=k=>closes.length>k?(closes.at(-1).close/closes.at(-1-k).close-1)*100:null;
      const lr=closes.slice(1).map((c,i)=>Math.log(c.close/closes[i].close));const mean=lr.reduce((a,b)=>a+b,0)/(lr.length||1);const vol=lr.length>20?Math.sqrt(lr.reduce((a,b)=>a+(b-mean)**2,0)/(lr.length-1))*Math.sqrt(252)*100:null;
      const years=est.years??[],actual=years.map((y,i)=>[y,i]).filter(([y])=>!/E$/.test(y)).map(([,i])=>i).at(-1),next=years.findIndex(y=>/E$/.test(y));
      const at=(k,i)=>i!=null&&i>=0?est[k]?.[i]??null:null;
      group.push({symbol:p.symbol,name:p.name,self:p.symbol===symbol,metrics:{earningsYieldPct:ov.per>0?100/ov.per:null,bookYieldPct:ov.pbr>0?100/ov.pbr:null,return3mPct:ret(63),return1mPct:ret(21),roePct:at('roePct',actual),operatingMarginPct:at('revenue',actual)?at('operatingProfit',actual)/at('revenue',actual)*100:null,epsGrowthNextPct:at('epsGrowthPct',next),revenueGrowthNextPct:at('revenueGrowthPct',next),volatilityPct:vol}});
    }
    // Percentile of each metric among stocks that have it (higher is better; volatility is inverted), averaged per factor.
    const FACTORS={value:['earningsYieldPct','bookYieldPct'],momentum:['return3mPct','return1mPct'],quality:['roePct','operatingMarginPct'],growth:['epsGrowthNextPct','revenueGrowthNextPct'],lowVolatility:['volatilityPct']};
    const pctile=(key,row)=>{const v=row.metrics[key];const others=group.filter(g=>g!==row&&g.metrics[key]!=null);if(v==null||!others.length)return null;const better=key==='volatilityPct'?others.filter(g=>g.metrics[key]>v).length:others.filter(g=>g.metrics[key]<v).length;const ties=others.filter(g=>g.metrics[key]===v).length;return (better+ties/2)/others.length*100;};
    const score=row=>Object.fromEntries(Object.entries(FACTORS).map(([f,keys])=>{const v=keys.map(k=>pctile(k,row)).filter(x=>x!=null);return [f,v.length?Math.round(v.reduce((a,b)=>a+b,0)/v.length):null];}));
    const round=v=>v==null?null:Math.round(v*10)/10;
    const rows=group.map(g=>({symbol:g.symbol,name:g.name,self:g.self||undefined,scores:score(g),metrics:Object.fromEntries(Object.entries(g.metrics).map(([k,v])=>[k,round(v)]))}));
    return {status:'ok',retrievedAt:this.clock(),data:{sector:id.sector,peers:rows.length-1,self:rows[0].scores,rows,note:'Scores are percentiles (0–100, higher is better) against the largest stocks in the same KRX sector: value from earnings and book yield, momentum from 1- and 3-month returns, quality from ROE and operating margin, growth from next-year EPS and revenue growth estimates, low volatility from daily price swings.'}};
  }
  // Fair value range from several simple methods; their spread is the uncertainty.
  async fairValue(symbol,parts,refresh){
    const ok=s=>parts[s]?.status==='ok'?parts[s].data:null;const o=ok('overview'),a=ok('analysts'),e=ok('estimates'),v=this.valuationOf(parts);if(!o?.price)return {status:'unavailable',reason:parts.overview?.reason??'NO_PRICE'};
    const next=e?.years?.findIndex(y=>/E$/.test(y))??-1;const eps=next>=0?e.eps?.[next]:null;const bps=o.bps>0?o.bps:null;
    const peers=await this.section(symbol,'peers',refresh);const pm=peers.status==='ok'?peers.data:{};
    const all=[['Analyst median target',a?.medianTarget,a?`${a.brokerages} brokerages`:null],['Peer median PER × next-year EPS',pm.peerMedianPer&&eps>0?pm.peerMedianPer*eps:null,pm.peerMedianPer?`PER ${pm.peerMedianPer} × EPS ${eps}`:null],
      ['Own median PER × next-year EPS',v?.perRange?.median&&eps>0?v.perRange.median*eps:null,v?.perRange?`PER ${v.perRange.median} over ${v.perRange.years} years`:null],['Peer median PBR × book value',pm.peerMedianPbr&&bps?pm.peerMedianPbr*bps:null,pm.peerMedianPbr?`PBR ${pm.peerMedianPbr}`:null],
      ['Own median PBR × book value',v?.pbrRange?.median&&bps?v.pbrRange.median*bps:null,v?.pbrRange?`PBR ${v.pbrRange.median} over ${v.pbrRange.years} years`:null]];
    const usable=([,val])=>Number.isFinite(val)&&val>0;const methods=all.filter(usable).map(([method,val,basis])=>({method,value:Math.round(val),upsidePct:Math.round((val/o.price-1)*1000)/10,basis}));
    if(methods.length<2)return {status:'unavailable',reason:'NOT_ENOUGH_INPUTS'};
    const vals=methods.map(m=>m.value).sort((x,y)=>x-y);const mid=vals.length%2?vals[(vals.length-1)/2]:(vals[vals.length/2-1]+vals[vals.length/2])/2;const spread=(vals.at(-1)-vals[0])/mid;
    return {status:'ok',retrievedAt:this.clock(),data:{price:o.price,fairValue:Math.round(mid),upsidePct:Math.round((mid/o.price-1)*1000)/10,low:vals[0],high:vals.at(-1),uncertainty:spread<0.3?'low':spread<0.6?'medium':'high',spreadPct:Math.round(spread*1000)/10,methods,methodsUsed:`${methods.length} of ${all.length}`,...(methods.length<all.length?{methodsLeftOut:all.filter(m=>!usable(m)).map(([m])=>m)}:{}),
      note:'The middle of simple valuation methods, not a forecast. A wide spread between methods means high uncertainty; analyst targets tend to run optimistic.'}};
  }
  // Daily consensus snapshots, so target and estimate revisions can be measured over weeks.
  snapshot(symbol,source,value){
    let fields=null;
    if(source==='analysts'&&value?.medianTarget)fields={medianTarget:value.medianTarget,brokerages:value.brokerages};
    if(source==='estimates'&&value?.forecastYears?.length){const i=value.years.indexOf(value.forecastYears[0]);if(i>=0)fields={estimateYear:value.forecastYears[0],eps:value.eps?.[i]??null,operatingProfit:value.operatingProfit?.[i]??null};}
    if(!fields)return;const day=seoulDate(this.clock());const old=this.db.prepare('SELECT payload FROM research_snapshots WHERE symbol=? AND day=?').get(symbol,day);
    this.db.prepare('INSERT INTO research_snapshots VALUES(?,?,?) ON CONFLICT(symbol,day) DO UPDATE SET payload=excluded.payload').run(symbol,day,JSON.stringify({...(old?JSON.parse(old.payload):{}),...fields}));
  }
  consensusTrend(symbol){
    const rows=this.db.prepare('SELECT day,payload FROM research_snapshots WHERE symbol=? ORDER BY day').all(symbol).map(r=>({day:r.day,...JSON.parse(r.payload)}));if(rows.length<2)return null;
    const today=rows.at(-1);const at=days=>{const target=new Date(Date.parse(today.day+'T00:00:00Z')-days*86400000).toISOString().slice(0,10);return rows.filter(r=>r.day<=target).at(-1)??null;};
    const change=(from,key)=>from&&from[key]&&today[key]!=null&&(key!=='eps'&&key!=='operatingProfit'||from.estimateYear===today.estimateYear)?Math.round((today[key]/from[key]-1)*1000)/10:null;
    const out={};for(const [label,days] of [['1m',28],['3m',85]]){const from=at(days);if(!from||from.day===today.day)continue;out[label]={since:from.day,medianTargetChangePct:change(from,'medianTarget'),epsChangePct:change(from,'eps'),operatingProfitChangePct:change(from,'operatingProfit'),...(today.estimateYear?{estimateYear:today.estimateYear}:{})};}
    return Object.keys(out).length?out:{buildingSince:rows[0].day,note:'Revisions are measured from daily snapshots; a month of history is needed.'};
  }
  identity(symbol){const row=this.master?.get?.(symbol);return row?{name:row.name,market:row.market,type:row.type,sector:row.sector??null,marketCapKRW:row.marketCap??null}:{name:null};}
  async profile(symbol,{sections=SECTIONS,refresh=false}={}){
    const out={symbol,...this.identity(symbol),asOf:seoulDate(this.clock()),sections:{}};
    for(const name of sections.filter(s=>SECTIONS.includes(s)))out.sections[name]=await this.section(symbol,name,refresh);
    return out;
  }
  // Compact research for the agents: requested sections only, nulls removed, long lists shortened.
  async agent(args){
    const symbol=String(args?.symbol??'').trim().toUpperCase();
    const us=US.test(symbol);if(!us&&!/^\d{6}$/.test(symbol))return {status:'unavailable',reason:'INVALID_SYMBOL'};
    if(this.master?.status?.().total&&!this.master.get(symbol))return {status:'unavailable',reason:'UNKNOWN_SYMBOL'};
    const asked=Array.isArray(args?.sections)?args.sections.filter(s=>SECTIONS.includes(s)):[];const sections=asked.length?[...new Set(asked)]:us?US_DEFAULT:FUND_TYPES.has(this.identity(symbol).type)?FUND_DEFAULT:AGENT_DEFAULT;
    const id=this.identity(symbol),out={symbol,name:id.name,market:id.market,asOf:seoulDate(this.clock())},provenance={},originals={},trace={},gaps=[];let filings=[],eventsRead=false;
    // Every section says where it came from, when it was retrieved and whether the app's cache answered (reused), and,
    // when the agent digest below left something out, where its original can be read (with get_context_detail).
    for(const name of sections){
      const seen=[];const section=await reads.run(seen,()=>this.section(symbol,name));trace[name]=seen;
      // Only sources that answered are named and labelled; a section that came back unavailable is unavailable whatever
      // its sources did, and one computed without reading any source is derived.
      const answered=seen.filter(r=>r.cache!=='unavailable'),missing=[...new Set(seen.filter(r=>r.cache==='unavailable').map(r=>r.origin))];
      const p={from:[...new Set(answered.map(r=>r.origin))].join(' + ')||null,cache:section.status!=='ok'?'unavailable':answered.some(r=>r.cache==='stale')?'stale':!answered.length?'derived':answered.every(r=>r.cache==='hit'||r.cache==='shared')?'reused':'fetched',
        ...(section.status==='ok'&&missing.length?{unavailableFrom:missing.join(' + ')}:{})};
      if(section.status!=='ok'){out[name]={unavailable:section.reason};gaps.push([name,`${name} unavailable (${section.reason})`]);provenance[name]=p;continue;}
      if(name==='events'){filings=section.data?.filings??[];eventsRead=!section.data?.filingsUnavailable;}
      if(name==='financials'&&section.data?.missing?.length)gaps.push([name,`financials partly unavailable (${section.data.missing.map(m=>`${m.part}: ${m.code}`).join(', ')})`]);
      out[name]=digest(name,section.data);provenance[name]={...p,retrievedAt:new Date(section.retrievedAt).toISOString(),...(section.stale?{stale:true}:{})};
      if(JSON.stringify(prune(out[name]))!==JSON.stringify(prune(section.data))){originals[name]=section.data;Object.assign(provenance[name],{complete:false,original:`originalSections/${name}`});}
    }
    // A section that could not be read says where else its figures may be: sections valid for this instrument, not ones
    // this same reply shows as unavailable, and none read from the company's filings when those were the failure.
    for(const [name,text] of gaps){const fund=FUND_TYPES.has(id.type),valid=us?US_SECTIONS:SECTIONS.filter(s=>s!=='fund'&&s!=='holdings');if(fund)continue;
      const noFilings=us?/^(SEC_|NOT_IN_SEC)/.test(out[name].unavailable??''):!this.dartReady()||Object.values(trace).flat().some(r=>r.source==='dart'&&r.cache==='unavailable');
      const names=(ALTERNATIVES[name]??[]).filter(([s,,only])=>valid.includes(s)&&!(only==='KR'&&us)&&!out[s]?.unavailable&&!(noFilings&&FROM_FILINGS.has(s))).map(([s,what])=>`${s} (${what})`);
      if(names.length)out[name]={...out[name],alternatives:`${text}. The same figures may be in: ${names.join(', ')}.`};}
    if(us&&sections.some(s=>s==='fund'||s==='holdings'))out.fundData='Fund details and holdings are available for Korean-listed funds only: for this U.S. listing the leverage factor, holdings and weights cannot be read here, so treat them as unverified.';
    // What the instrument is, stated on its own so it never depends on which sections were read or kept: type, the daily
    // multiple and material risks. The multiple is your setting when you made one, then the fund data when read, then
    // the classification the order checks use (known U.S. tickers, the English name of a U.S. listing, the master name).
    let product=null;try{const row=this.master?.get?.(symbol);product=this.classify?.(symbol,id.name,row?{englishName:row.englishName??'',type:row.type??null}:null)??null;}catch{}
    const fundFactor=Number.isFinite(out.fund?.leverageFactor)?out.fund.leverageFactor:null,yours=product?.source==='Your setting';
    const factor=yours?product.factor:fundFactor??product?.factor??1,basis=yours?'your setting':fundFactor!=null?'fund data':product?.source?.toLowerCase()??'unknown',flags=[];
    if(factor<0)flags.push(`inverse: ${factor}x the daily move, reset daily`);else if(factor>1)flags.push(`leveraged: ${factor}x the daily move, reset daily`);
    if(fundFactor!=null&&product&&product.source!=='Unknown product'&&product.factor!==fundFactor)flags.push(`leverage sources disagree: ${basis} ${factor}x, ${yours?'fund data '+fundFactor:product.source.toLowerCase()+' '+product.factor}x`);
    if(id.type==='etn')flags.push('ETN: carries the issuer\'s credit risk');
    if(us&&fundFactor==null&&sections.some(s=>s==='fund'||s==='holdings'))flags.push('leverage and holdings unverified (U.S. listing)');
    if(Object.values(provenance).some(p=>p.cache==='stale'||p.stale))flags.push('stale data: a source failed and older data was kept (see provenance)');
    // Material filings are checked for every Korean stock, not only when events were asked for: from the OpenDART
    // filings the app keeps (fetched when there are none), and the reply says when they could not be checked.
    let filingsChecked=eventsRead||us||FUND_TYPES.has(id.type);
    if(!filingsChecked&&this.dartReady?.()){try{const dart=await this.source(symbol,'dart');if(dart?.status==='ok'){filings=dart.data?.filings??[];filingsChecked=true;}}catch{}}
    if(!filingsChecked)flags.push('material filings not checked: OpenDART filings unavailable');
    const since=new Date(this.clock()-90*86400000).toISOString().slice(0,10);
    for(const f of filings.filter(f=>String(f?.date??'')>=since&&MATERIAL_FILING.test(String(f?.title??''))).slice(0,3))flags.push(`material filing ${f.date}: ${String(f.title).slice(0,80)}`);
    out.instrument={type:id.type??null,leverageFactor:factor,leverageBasis:basis,...(flags.length?{riskFlags:flags}:{})};
    out.provenance=provenance;
    out.note='Third-party and broker data; check dates. Analyst targets and estimates are opinions. Null fields were left out.';
    const result=prune(out);result[TRACE]={originals,reads:trace};return result;
  }
}
// A part that could not be read is asked for again hourly this many times, then daily.
const TRIES=3,again=tries=>tries>TRIES?24*HOUR:HOUR,unread=value=>Boolean(value?.missing?.some(m=>!CONFIRMED.has(m.code)));
const unreadPart=(value,part)=>value?.missing?.find(m=>m.part===part)?.code??null;
// No prices at all is an empty reply (temporary); a short history is a fact about the listing.
const tooShort=closes=>({status:'unavailable',reason:closes?.length?'INSUFFICIENT_HISTORY':'EMPTY_REPLY'});
// Filings read while the dividend table or the newest preliminary figures could not be: what was saved of those stays,
// the preliminary figures only when they are of the same filing. The part stays named in missing, so it is read again.
function keepFiled(value,hit){
  const old=hit?.value;if(!old||!value?.missing?.length)return value;const out={...value};
  if(unreadPart(value,'dividend table')&&!value.dividends&&old.dividends)out.dividends=old.dividends;
  if(unreadPart(value,'preliminary earnings')&&old.preliminary&&!old.preliminary.unavailable&&old.preliminary.source?.rceptNo===value.preliminary?.source?.rceptNo)out.preliminary=old.preliminary;
  return out;}
// A read with one report missing never takes away what was stored from it: those periods stay, with their read date.
function keepStored(value,hit){
  const lost=(value.missing??[]).flatMap(m=>m.part==='annual'?[true]:m.part==='interim'?[false]:[]);if(!hit||!lost.length)return value;
  const kept=(hit.value.periods??[]).filter(p=>lost.includes(p.yearEnd)&&!value.periods.some(q=>q.end===p.end&&q.yearEnd===p.yearEnd)).map(p=>({...p,retrievedAt:p.retrievedAt??seoulDate(hit.at)}));
  if(!kept.length)return value;const {notAvailable,...rest}=value,old=lost.includes(true)?hit.value.notAvailable:notAvailable;
  return {...rest,periods:[...value.periods,...kept].sort((a,b)=>b.end.localeCompare(a.end)),definitions:{...hit.value.definitions,...value.definitions},...(old?{notAvailable:old}:{})};
}
// EPS by fiscal year end ('2025-12') from the annual report's dividend table; the table gives the last year's end date.
function epsOf(dart){const d=dart?.dividends,m=/^(\d{4})\D?(\d{2})/.exec(d?.fiscalYearEnd??'');return m?(d.epsYears??[]).filter(r=>Number.isFinite(r.eps)).map(r=>({end:`${r.year}-${m[2]}`,eps:r.eps})):[];}
// Per-section shortening for the agents.
function digest(name,d){
  if(name==='analysts')return {...d,latest:d.latest?.slice(0,4),targetRevisions:d.targetRevisions?{...d.targetRevisions,recent:d.targetRevisions.recent.slice(0,3)}:undefined};
  if(name==='dividends')return {trailing12mPerShare:d.trailing12mPerShare,trailingYieldPct:d.trailingYieldPct,frequency:d.frequency,annualTotals:d.annualTotals?.slice(0,4),upcoming:d.upcoming,annualReport:d.annualReport?.years,annualReportUnavailable:d.annualReportUnavailable};
  // Preliminary earnings: only the figures the company disclosed; the rest is listed as not disclosed.
  if(name==='events')return {upcoming:d.upcoming?.slice(0,6),earnings:d.earnings,...(d.preliminaryEarnings?{preliminaryEarnings:d.preliminaryEarnings.unavailable?{source:d.preliminaryEarnings.source,unavailable:d.preliminaryEarnings.unavailable}:{...d.preliminaryEarnings,metrics:Object.fromEntries(Object.entries(d.preliminaryEarnings.metrics??{}).filter(([k])=>(d.preliminaryEarnings.disclosed??[]).includes(k)))}}:{}),filings:d.filings?.filter(f=>!['ownership','periodic'].includes(f.kind)).slice(0,10).map(({date,kind,title})=>({date,kind,title})),filingsUnavailable:d.filingsUnavailable,meetingsUnavailable:d.meetingsUnavailable,dividendsUnavailable:d.dividendsUnavailable};
  if(name==='financials'&&d.currency==='USD')return {periods:(d.periods??[]).slice(0,4).map(({filed,...r})=>r),source:d.source};
  if(name==='financials')return {periods:(d.periods??[]).slice(0,4).map(({end,yearEnd,totalAssetsKRW,totalLiabilitiesKRW,equityKRW,currentAssetsKRW,currentLiabilitiesKRW,...r})=>r),source:d.source,basis:d.basis,reports:d.reports,definitions:d.definitions,vendorFigures:d.vendorFigures,missing:d.missing,unreadable:d.unreadable,pending:d.pending,notAvailable:d.notAvailable,note:'Interim periods are year to date; quarter is the last three months alone.'};
  // The release's own results and guidance sentences in full; its text shortened so the reply stays within one tool response.
  if(name==='about')return {...d,...(typeof d.overview==='string'&&d.overview.length>1200?{overview:d.overview.slice(0,1200),truncated:true}:{})};
  // The text starts the reply and the rest stays readable: provenance.release.original holds every character. The
  // results and guidance statements are all kept.
  if(name==='release')return {...d,...(typeof d.text==='string'&&d.text.length>4000?{text:d.text.slice(0,4000),textTruncated:true,textNote:`The first 4,000 of ${d.text.length.toLocaleString('en-US')} characters; the whole text is at provenance.release.original.`}:{})};
  if(name==='valuation')return {...d,monthly:undefined};
  if(name==='peers')return {...d,rows:d.rows?.map(({symbol,name,self,marketCapKRW,per,pbr})=>({symbol,name,self:self||undefined,marketCapKRW,per,pbr}))};
  if(name==='flows')return {...d,investors:d.investors?{...d.investors,daily:undefined}:undefined,note:'Net buying in KRW; positive streak days mean consecutive net buying, negative mean selling. Short share is the percent of daily volume sold short; margin rate is loans outstanding as a percent of listed shares.'};
  if(name==='risk')return {...d,closes:undefined,technicals:d.technicals?{...d.technicals,note:undefined}:undefined};
  if(name==='factors')return {self:d.self,peers:d.peers,rows:d.rows?.map(({symbol,name,self,scores})=>({symbol,name,self,scores})),note:d.note};
  if(name==='fund')return {...d,premiumHistory:undefined};
  // The first 15 holdings in full; the rest KIS lists (up to 40) as [code or name, weight %], so the weight of a stock
  // further down can still be checked.
  if(name==='holdings'){const rows=d.holdings??[];return {...d,holdings:rows.slice(0,15).map(({symbol,name,weightPct})=>({symbol,name,weightPct})),
    ...(rows.length>15?{moreHoldings:rows.slice(15).map(({symbol,name,weightPct})=>[symbol||name,weightPct]),moreHoldingsNote:`Holdings 16 to ${rows.length} of the ${rows.length} KIS lists, as [code, weight %].`}:{})};}
  return d;
}
// How long a source's answer is kept (reading again sooner returns the same answer), or null when unknown.
const sourceTtl=source=>SOURCES[source]?.ttl??null;
module.exports={ResearchService,SECTIONS,AGENT_DEFAULT,US_SECTIONS,TRACE,prune,digest,sourceTtl};
