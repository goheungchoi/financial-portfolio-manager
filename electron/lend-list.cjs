'use strict';
// Item 7c, stage L1 (the user, 2026-12-01: "Reads the whole list once a day and update per stock when needed. Combine 1
// and 2." and "Lending list first"; artifacts/reviews/2026-12-01-phone-and-live-issues/item7c-design.md): KIS's whole
// lending list (CTSC2702R), read once each Korean trading day, stored locally. It is read and stored only: nothing in the
// order path reads it (short-rules.borrowable still reads KIS live before every short), and it never sends, blocks or
// sizes an order. bass_dt and output2 are stored as KIS gave them and shown to no one until their meaning is known.
//
// The read: one page at a time, each page its own queued KIS request (page(): the caller's kisService.request, so a stop
// or an order waits at most for the page in flight, and an order's check-to-placement holds the line), at most one page
// a second; following KIS's continuation keys (whichever ctx_area_fk*/ctx_area_nk* the body carries, sent back as
// CTX_AREA_FK200/CTX_AREA_NK100). It ends partial when KIS says more but gives no keys, when the keys do not change
// between two pages, when a page fails, or past 100 pages or 5 minutes. Rows are parsed by short-rules.parseBorrowable
// (the per-stock read's parser); a row that does not parse is counted and skipped. A repeated symbol: the last wins, and
// the read records how many repeated. Stored once, in one transaction, when the read ends: a complete read replaces the
// whole list; a partial one updates only the rows it got. A read the app's close or a disconnect cut short stays marked
// partial ("interrupted"), with nothing half-written.
// Review of L1: no try starts in the opening rush (08:55 to 09:10 KST), when stops are busiest; a page KIS refused for
// its request limit ends the day's tries (the limit's cooldown holds every request, stops included, so the list never
// risks a second one); pages at least 2 seconds apart in the app (PAGE_GAP_MS, beside the client's own spacing).
const PAGE_CAP=100,TIME_CAP_MS=5*60000,PAGE_GAP_MS=2000,RETRY_MS=10*60000,TRIES_PER_DAY=3,START_MIN=8*60+40,QUIET_FROM=8*60+55,QUIET_TO=9*60+10;
// Stage L2 (the user, 2026-12-01: "Yes, whole list"): a refresh re-reads the whole list (2 requests on the first live
// read) when a short may be needed, during the Korean regular session after the quiet time (09:10 to 15:30 KST), at most
// REFRESHES_PER_DAY a day, never within 10 minutes of the last read's start (daily or refresh, whatever its outcome).
const REFRESHES_PER_DAY=12,REFRESH_FROM=QUIET_TO,REFRESH_TO=15*60+30;
// Stage L4: whether "Read now" may read outside 09:10 to 15:30 KST and on days the Korean market is closed (the user: "Yes,
// any time", 2026-12-01). The button only: the automatic refresh keeps 09:10 to 15:30 on a trading day, the daily read its
// own schedule. Every other gate holds: short selling on, connected, no read running, never 08:55 to 09:10, 10 minutes after
// the last read of any kind, the day's 12 refreshes (counted by the Seoul date), none after a request-limit refusal that day.
const READ_NOW_ANY_TIME=true;
const kstDay=t=>new Date(t+9*3600000).toISOString().slice(0,10),kstMinute=t=>{const d=new Date(t+9*3600000);return d.getUTCHours()*60+d.getUTCMinutes();};
const str=v=>typeof v==='string'?v:v==null?'':String(v);
const sane=q=>q==null||Number.isSafeInteger(q)&&q>=0&&q<=1e12;// review of L1: odd quantities are skipped, never stored
class LendList{
  constructor(db,{clock=Date.now}={}){this.db=db;this.clock=clock;this.running=false;
    db.exec('CREATE TABLE IF NOT EXISTS lend_list(symbol TEXT PRIMARY KEY,payload TEXT NOT NULL);CREATE TABLE IF NOT EXISTS lend_list_reads(id INTEGER PRIMARY KEY AUTOINCREMENT,day TEXT NOT NULL,startedAt INTEGER NOT NULL,payload TEXT NOT NULL)');
    // A read left running by a previous run of the app was cut short: partial, nothing of it stored.
    for(const r of this.reads(50))if(r.state==='running')this.finishRow(r.id,{...r,state:'partial',complete:false,reason:'interrupted',finishedAt:r.startedAt});}
  reads(limit=20){return this.db.prepare('SELECT id,payload FROM lend_list_reads ORDER BY id DESC LIMIT ?').all(limit).map(r=>({id:r.id,...JSON.parse(r.payload)}));}
  readsOn(day){return this.db.prepare('SELECT id,payload FROM lend_list_reads WHERE day=? ORDER BY id').all(day).map(r=>({id:r.id,...JSON.parse(r.payload)}));}
  rows(){return this.db.prepare('SELECT payload FROM lend_list ORDER BY symbol').all().map(r=>JSON.parse(r.payload));}
  finishRow(id,payload){this.db.prepare('UPDATE lend_list_reads SET payload=? WHERE id=?').run(JSON.stringify(payload),id);}
  // Whether today's whole read is due: short selling on, connected, a Korean trading day, at or after 08:40 KST, no complete
  // read today, fewer than 3 tries today, the last one at least 10 minutes ago, none running.
  // limited: KIS refused a request of the other daily read (the rights records) for its limit today: one shared mark ends
  // both reads for the day (KIS's limit is shared; the planner's ruling).
  rateLimitedOn(day){return this.readsOn(day).some(r=>r.error==='RATE_LIMITED');}
  due({now=this.clock(),shortsOn=false,connected=false,tradingDay=false,limited=false}={}){
    const m=kstMinute(now);if(!shortsOn||!connected||!tradingDay||limited||this.running||m<START_MIN||m>=QUIET_FROM&&m<QUIET_TO)return false;const today=this.readsOn(kstDay(now));
    const daily=today.filter(r=>r.kind!=='refresh');if(today.some(r=>r.complete||r.error==='RATE_LIMITED')||daily.length>=TRIES_PER_DAY)return false;const last=daily.at(-1),any=this.reads(1)[0];
    return (!last||now-last.startedAt>=RETRY_MS)&&(!any||now-any.startedAt>=RETRY_MS);}
  // Stage L2: whether a refresh may start now that one is needed (a short candidate in a review's context, or the ticket
  // opened for a short sale). The same gates as the daily read; Korean regular session after the quiet time only (outside
  // it no short can be sent, and the 08:40 daily read covers the scout's pre-open run); the last read of any kind began
  // 10 minutes ago or more; at most REFRESHES_PER_DAY refreshes today; none after a request-limit refusal today.
  refreshDue({needed=false,...g}={}){return needed&&this.refreshWhy(g)===null;}
  // Why a refresh (or Read now) may not start now, in plain words, or null. anyTime: Read now with READ_NOW_ANY_TIME on.
  refreshWhy({now=this.clock(),shortsOn=false,connected=false,tradingDay=false,anyTime=false,limited=false}={}){const m=kstMinute(now);
    if(!shortsOn)return 'short selling is off';if(!connected)return 'not connected';if(this.running)return 'a read is running';
    if(m>=QUIET_FROM&&m<QUIET_TO)return 'the market is opening (08:55 to 09:10)';if(!anyTime&&(!tradingDay||m<REFRESH_FROM||m>=REFRESH_TO))return 'outside 09:10 to 15:30 on a trading day';
    const today=this.readsOn(kstDay(now));if(limited||today.some(r=>r.error==='RATE_LIMITED'))return 'KIS\'s request limit was reached today';
    if(today.filter(r=>r.kind==='refresh').length>=REFRESHES_PER_DAY)return 'the day\'s limit is reached';
    const last=this.reads(1)[0];if(last&&now-last.startedAt<RETRY_MS)return 'read less than 10 minutes ago';return null;}
  // Stage L4: what Short & leverage shows: the state of the list, KIS's industry groups with their stocks (most shares
  // first), and the rows from a short's own check apart with their time.
  screenView({industryOf=()=>null,nameOf=()=>null,now=this.clock(),shortsOn=true}={}){
    const all=this.rows(),list=all.filter(r=>r.from!=='order check'),reads=this.reads(50),lastComplete=reads.find(r=>r.complete)??null;
    const state=!shortsOn?'off':!list.length&&!lastComplete?'none':!lastComplete?'partial':kstDay(lastComplete.startedAt)!==kstDay(now)?'old':'today';
    const groups=new Map();for(const r of list){let g=null;try{g=industryOf(r.symbol);}catch{g=null;}const k=typeof g==='string'&&g.trim()?g.trim().slice(0,30):'Unclassified';
      const e=groups.get(k)??{name:k,stocks:0,withShares:0,items:[]};e.stocks++;if(r.tradable>0)e.withShares++;let nm=null;try{nm=nameOf(r.symbol);}catch{nm=null;}e.items.push({symbol:r.symbol,name:nm??r.name??null,tradable:r.tradable});groups.set(k,e);}
    for(const g of groups.values())g.items.sort((a,b)=>(b.tradable??-1)-(a.tradable??-1)||(a.symbol<b.symbol?-1:1));
    const newest=list.reduce((m,r)=>Number.isFinite(r.readAt)&&r.readAt>m?r.readAt:m,0);
    return {state,listReadAt:lastComplete?.startedAt??(newest||null),stocks:list.length,withShares:list.filter(r=>r.tradable>0).length,
      groups:[...groups.values()].sort((a,b)=>b.stocks-a.stocks||(a.name<b.name?-1:1)),
      orderCheck:all.filter(r=>r.from==='order check').map(r=>{let nm=null;try{nm=nameOf(r.symbol);}catch{}return {symbol:r.symbol,name:nm??r.name??null,tradable:r.tradable,readAt:r.readAt};})};}
  // Stage L2: a short's own exact read before it is sent (the per-stock CTSC2702R in prepare) writes that stock's row.
  // A refused exact read (not lendable, or too few shares) carries no figures and writes nothing: the stored row may still
  // say lendable until the next whole read. Nothing is written while a whole read runs (it would overwrite it).
  putOne(symbol,{tradable,limit=null,used=null}={},at=this.clock()){if(this.running||!/^[0-9A-Z]{6}$/.test(String(symbol??''))||!Number.isSafeInteger(tradable)||!sane(tradable)||!sane(limit)||!sane(used))return false;
    const prev=this.db.prepare('SELECT payload FROM lend_list WHERE symbol=?').get(symbol);const old=prev?JSON.parse(prev.payload):{};
    this.db.prepare('INSERT INTO lend_list(symbol,payload) VALUES(?,?) ON CONFLICT(symbol) DO UPDATE SET payload=excluded.payload').run(symbol,JSON.stringify({symbol,name:old.name??null,tradable,limit,used,open:true,baseDate:null,readAt:at,from:'order check'}));return true;}
  // stillOk(): null, or why the read must stop now (short selling off, disconnected, not a trading day): checked before
  // every page, with the quiet time (08:55 to 09:10 KST), so a read that reaches them ends partial.
  async readWhole({page,log=()=>{},wait=ms=>new Promise(r=>setTimeout(r,ms)),gapMs=PAGE_GAP_MS,pageCap=PAGE_CAP,timeCapMs=TIME_CAP_MS,stillOk=()=>null,kind='daily'}={}){
    if(this.running)return {started:false,reason:'running'};this.running=true;const R=require('./short-rules.cjs');
    const startedAt=this.clock(),day=kstDay(startedAt);let id=null;
    const got=new Map();const seenKeys=new Set();let pages=0,repeats=0,skipped=0,output2=null,reason=null,complete=false,keyNames=null,fk='',nk='',error=null,emptyRun=0;
    try{id=Number(this.db.prepare('INSERT INTO lend_list_reads(day,startedAt,payload) VALUES(?,?,?)').run(day,startedAt,JSON.stringify({day,startedAt,kind,state:'running',complete:false})).lastInsertRowid);
      for(;;){if(pages>=pageCap){reason='page cap';break;}if(this.clock()-startedAt>timeCapMs){reason='time cap';break;}if(pages)await wait(gapMs);
        {const m=kstMinute(this.clock());if(m>=QUIET_FROM&&m<QUIET_TO){reason='quiet time';break;}let why=null;try{why=stillOk();}catch{why='check failed';}if(why){reason=String(why).slice(0,80);break;}}
        let res;try{res=await page({fk,nk,continuation:pages?'N':''});}catch(e){reason='page failed';error=/^[A-Z][A-Z0-9_]{2,63}$/.test(e?.message??'')?e.message:'READ_FAILED';break;}
        pages++;if(pages===1)output2=res?.output2??null;
        if(!keyNames&&Array.isArray(res?.keyNames)&&res.keyNames.length){keyNames=res.keyNames.map(str).slice(0,4);log('Lending list',`KIS's continuation keys: ${keyNames.join(', ')}`);}
        const list=Array.isArray(res?.rows)?res.rows:[];emptyRun=list.length?0:emptyRun+1;
        const at=this.clock();for(const row of list){const p=R.parseBorrowable(row,at,'00');
          if(!p||!/^[0-9A-Z]{6}$/.test(p.symbol)||![p.tradable,p.limit,p.used].every(sane)||[['trad_psbl_qty2',p.tradable],['lmt_qty1',p.limit],['use_qty1',p.used]].some(([k,v])=>str(row?.[k]).trim()!==''&&v==null)){skipped++;continue;}if(got.has(p.symbol))repeats++;
          got.set(p.symbol,{symbol:p.symbol,name:str(row?.prdt_name).trim().slice(0,80)||null,tradable:p.tradable,limit:p.limit,used:p.used,open:p.open,baseDate:str(row?.bass_dt).trim()||null,readAt:at});}
        if(!res?.more){if(got.size)complete=true;else reason='empty';break;}
        if(emptyRun>=2){reason='empty pages';break;}
        // Keys that repeat any earlier pair of this read (A, B, A): partial at once, never a loop.
        const keys=`${str(res.fk)}|${str(res.nk)}`;if(!str(res.fk)&&!str(res.nk)){reason='more without keys';break;}if(seenKeys.has(keys)){reason='keys repeated';break;}
        seenKeys.add(keys);fk=str(res.fk);nk=str(res.nk);}
      const finishedAt=this.clock();this.beforeCount=this.db.prepare('SELECT COUNT(*) n FROM lend_list').get().n;this.db.exec('SAVEPOINT lend_list_store');
      try{if(complete)this.db.exec('DELETE FROM lend_list');const put=this.db.prepare('INSERT INTO lend_list(symbol,payload) VALUES(?,?) ON CONFLICT(symbol) DO UPDATE SET payload=excluded.payload');
        for(const r of got.values())put.run(r.symbol,JSON.stringify(r));
        this.finishRow(id,{day,startedAt,kind,finishedAt,state:complete?'complete':'partial',complete,pages,rows:got.size,repeats,skipped,...(reason?{reason}:{}),...(error?{error}:{}),...(keyNames?{keyNames}:{}),output2});
        this.db.exec('RELEASE lend_list_store');}catch(e){this.db.exec('ROLLBACK TO lend_list_store');this.db.exec('RELEASE lend_list_store');
        try{this.finishRow(id,{day,startedAt,finishedAt,state:'partial',complete:false,pages,rows:0,reason:'store failed'});}catch{}throw e;}
      if(complete){const before=this.beforeCount??null;log('Lending list',`Read: ${got.size} stocks from ${pages} page${pages===1?'':'s'}${before!=null?`; ${before} were stored before`:''}.`);}
      if(!complete)log('Lending list',`Read partly: ${reason}${error?` (${error})`:''}; ${got.size} stocks from ${pages} page${pages===1?'':'s'} kept.`);
      if(skipped)log('Lending list',`${skipped} row${skipped===1?'':'s'} of KIS's list could not be read and were skipped.`);
      return {started:true,id,complete,pages,rows:got.size,repeats,skipped,reason,error,keyNames};
    }finally{this.running=false;}}
}
// Stage L3: the facts for the trading review and the scout (context key `lending`, Korea only, with short selling on).
// Compact (planner's ruling): one shared listReadAt; tradable only for stocks in that context and on the list; notOnList
// for stocks in it that KIS's list does not have; orderCheck apart (a short's own exact read, with its own time);
// byKisIndustry: [KIS's own index-industry name, stocks listed, with shares] by size (most stocks first), from the KIS
// master the app downloads (not the app's 11 sectors), ETFs and ETNs as "ETF/ETN", the rest "Unclassified". The age of
// the list is said, never hidden. industryOf(symbol): the KIS name, "ETF/ETN" or null.
const LENDING_BASIS='KIS\'s lending list (CTSC2702R). tradable: KIS\'s tradable shares when the list was read (listReadAt), not a promise; a short is checked again with KIS before it is sent. byKisIndustry: [KIS index-industry group, stocks listed, with shares], KIS\'s own groups, not the app\'s sectors. orderCheck: a short\'s own exact read, [shares, time].';
function lendingFacts(L,{symbols=[],industryOf=()=>null,now=Date.now()}={}){
  const all=L.rows(),list=all.filter(r=>r.from!=='order check'),lastComplete=L.db.prepare("SELECT payload FROM lend_list_reads ORDER BY id DESC").all().map(r=>JSON.parse(r.payload)).find(r=>r.complete)??null;
  const iso=t=>Number.isFinite(t)?new Date(t).toISOString():null;const base={basis:LENDING_BASIS,listReadAt:iso(lastComplete?.startedAt),complete:Boolean(lastComplete)};
  if(!list.length&&!lastComplete)return {...base,note:'no lending list stored yet'};const ageH=lastComplete?(now-lastComplete.startedAt)/3600000:null;
  const newest=list.reduce((m,r)=>Number.isFinite(r.readAt)&&r.readAt>m?r.readAt:m,0);
  const out={...base,...(!lastComplete?{note:`no complete read yet; the stored rows were read up to ${iso(newest)}`}:ageH>24?{note:`the last complete read was ${Math.floor(ageH/24)} day${Math.floor(ageH/24)===1?'':'s'} ago`}:{}),stocks:list.length,withShares:list.filter(r=>r.tradable>0).length};
  const groups=new Map();for(const r of list){let g=null;try{g=industryOf(r.symbol);}catch{g=null;}const k=typeof g==='string'&&g.trim()?g.trim().slice(0,30):'Unclassified';const e=groups.get(k)??[k,0,0];e[1]++;if(r.tradable>0)e[2]++;groups.set(k,e);}
  out.byKisIndustry=[...groups.values()].sort((a,b)=>b[1]-a[1]||(a[0]<b[0]?-1:1));
  const bySym=new Map(all.map(r=>[r.symbol,r]));const want=[...new Set(symbols.filter(s=>/^[0-9A-Z]{6}$/.test(String(s))))];
  const tradable={},orderCheck={},notOnList=[];// A stock not on the list is said only when a complete read exists (the app knows KIS's whole list then; a later partial
  // read only gives some newer figures to that list, so notOnList stays valid). With partial rows only, it is just absent.
  for(const s of want){const r=bySym.get(s);if(!r){if(lastComplete)notOnList.push(s);continue;}if(r.from==='order check')orderCheck[s]=[r.tradable,iso(r.readAt)];else tradable[s]=r.tradable;}
  out.tradable=tradable;if(notOnList.length)out.notOnList=notOnList;if(Object.keys(orderCheck).length)out.orderCheck=orderCheck;return out;}
// For the scout's screen scripts (screen-worker.cjs, a read-only connection): shares by symbol from the stored list, and
// once the reason when there is none (no list stored, or the last complete read is more than a day old).
function screenLendable(db,now=Date.now(),{shortsOff=false}={}){if(shortsOff)return {map:{},stored:false,note:'lendable: short selling is off'};let rows=[],last=null;try{rows=db.prepare('SELECT payload FROM lend_list').all().map(r=>JSON.parse(r.payload)).filter(r=>r.from!=='order check');last=db.prepare('SELECT payload FROM lend_list_reads ORDER BY id DESC').all().map(r=>JSON.parse(r.payload)).find(r=>r.complete)??null;}catch{rows=[];}
  if(!rows.length)return {map:{},stored:false,note:'lendable: no lending list stored'};const map={};for(const r of rows)if(Number.isSafeInteger(r.tradable))map[r.symbol]=r.tradable;
  // 0 for a stock not on the list only when a complete read exists (KIS's whole list is known; a later partial read only
  // updates some figures of it); with partial rows only, a stock not among them is unknown, said once.
  if(!last)return {map,stored:false,note:'lendable: the lending list was read only in part'};
  const old=now-last.startedAt>24*3600000;return {map,stored:true,note:old?'lendable: the lending list is more than a day old':null};}
module.exports={LendList,lendingFacts,screenLendable,LENDING_BASIS,READ_NOW_ANY_TIME,PAGE_CAP,TIME_CAP_MS,PAGE_GAP_MS,RETRY_MS,TRIES_PER_DAY,REFRESHES_PER_DAY,kstDay};
