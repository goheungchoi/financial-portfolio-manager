'use strict';
// Dividends D1 (artifacts/reviews/2026-12-02-agent-review/dividends-design.md, accepted by the planner): KIS's own record of
// the rights an account received (기간별계좌권리현황조회, CTRGA011R: cash dividends, fund distributions, stock dividends and
// other rights, with the cash pay date, KIS's amount and the tax), read once each Korean trading day after the close and
// stored as KIS returned it. Nothing here converts a row into income or touches a deposit, a flow or a return: the
// conversion rule is built when the first real rows exist and the user has seen them (a preview). Live account only.
// The read: inquiry kinds 01, 02 and 03 (KIS refuses 04), a rolling 365 days to today (KIS refuses a period over a year: "1회 최대
// 조회기간은 1년입니다", found in live use; the first design asked 13 months; a year still holds a right recorded at the year end
// and paid months later, and the Dividend form matches only recent payments), every page (CTX_AREA_FK100/NK100 with tr_cont), at most
// 10 pages per kind within a 3-minute bound; a cut read stays partial and keeps what it read (the store upserts).
// Each page is its own request in the KIS line behind orders and stops, with the lending list's discipline: a 5 s bound, no
// retry, never signing in (no valid token: the try ends at once), at least 2 s between pages; a request-limit refusal ends
// the day's tries. At most 3 tries a day, 10 minutes apart, from 16:00 KST on a Korean trading day, never in the quiet
// minutes around the open (08:55 to 09:10). A try that ends early keeps the rows it read (each row is KIS's as returned).
const KINDS=['01','02','03'],START_MIN=16*60,QUIET_FROM=8*60+55,QUIET_TO=9*60+10,TRIES_PER_DAY=3,RETRY_MS=10*60000,PAGE_GAP_MS=2000,PAGE_CAP=10,TIME_CAP_MS=3*60000;
// The first day of the period: 364 days before the Seoul date, so the period with both ends counted is 365 days, within a
// year however KIS counts one that holds 29 February.
const periodStart=day=>{const [y,m,d]=day.split('-').map(Number);const from=new Date(Date.UTC(y,m-1,d-364));
  return from.getUTCFullYear()+String(from.getUTCMonth()+1).padStart(2,'0')+String(from.getUTCDate()).padStart(2,'0');};
const kstDay=t=>new Date(t+9*3600000).toISOString().slice(0,10),kstMinute=t=>{const d=new Date(t+9*3600000);return d.getUTCHours()*60+d.getUTCMinutes();};
const str=v=>typeof v==='string'?v:v==null?'':String(v);
// A row as KIS returned it: its scalar fields only (strings and numbers, at most 60, short), nothing else kept.
const clean=row=>{const out={};if(!row||typeof row!=='object')return null;for(const [k,v] of Object.entries(row)){if(Object.keys(out).length>=60)break;if(!/^[a-z0-9_]{1,40}$/.test(k))continue;
  if(typeof v==='string'||typeof v==='number')out[k]=String(v).slice(0,80);}return out;};
// One right is one row: its stock, record date, right type and balance type. The pay date is not in the key (KIS leaves it
// blank until it sets it; the review of D1 found the same right stored twice), so a later read replaces the row's fields.
// Read under more than one inquiry kind it is still one row, with every kind seen kept.
const keyOf=r=>[r.pdno,r.bass_dt,r.rght_type_cd,r.rght_cblc_type_cd].map(x=>str(x).trim()).join('|');
class KisRights{
  constructor(db,{clock=Date.now}={}){this.db=db;this.clock=clock;this.running=false;
    db.exec('CREATE TABLE IF NOT EXISTS kis_rights(account TEXT NOT NULL,key TEXT NOT NULL,payload TEXT NOT NULL,readAt INTEGER NOT NULL,PRIMARY KEY(account,key));CREATE TABLE IF NOT EXISTS kis_rights_reads(id INTEGER PRIMARY KEY AUTOINCREMENT,day TEXT NOT NULL,startedAt INTEGER NOT NULL,payload TEXT NOT NULL)');
    for(const r of this.reads(20))if(r.state==='running')this.finish(r.id,{...r,state:'partial',complete:false,reason:'interrupted',finishedAt:r.startedAt});}
  reads(limit=20){return this.db.prepare('SELECT id,payload FROM kis_rights_reads ORDER BY id DESC LIMIT ?').all(limit).map(r=>({id:r.id,...JSON.parse(r.payload)}));}
  readsOn(day){return this.db.prepare('SELECT id,payload FROM kis_rights_reads WHERE day=? ORDER BY id').all(day).map(r=>({id:r.id,...JSON.parse(r.payload)}));}
  finish(id,payload){this.db.prepare('UPDATE kis_rights_reads SET payload=? WHERE id=?').run(JSON.stringify(payload),id);}
  rows(account){return this.db.prepare('SELECT key,payload,readAt FROM kis_rights WHERE account=? ORDER BY key').all(account).map(r=>({key:r.key,readAt:r.readAt,...JSON.parse(r.payload)}));}
  // Whether today's read is due: connected to the live account, a Korean trading day, from 16:00 KST, no complete read and
  // no request-limit refusal today, fewer than 3 tries, the last at least 10 minutes ago, none running.
  // limited: KIS refused a request of the other daily read (the lending list) for its limit today: KIS's limit is shared, so
  // one mark ends both reads for the day (the planner's ruling).
  rateLimitedOn(day){return this.readsOn(day).some(r=>r.error==='RATE_LIMITED');}
  due({now=this.clock(),connected=false,tradingDay=false,limited=false}={}){const m=kstMinute(now);
    if(!connected||!tradingDay||limited||this.running||m<START_MIN||m>=QUIET_FROM&&m<QUIET_TO)return false;const today=this.readsOn(kstDay(now));
    if(today.some(r=>r.complete||r.error==='RATE_LIMITED')||today.length>=TRIES_PER_DAY)return false;const last=today.at(-1);return !last||now-last.startedAt>=RETRY_MS;}
  // page({kind, start, end, fk, nk, continuation}) -> {rows, more, fk, nk}: one KIS page (the client's rightsPage).
  // stillOk(): null, or why the read must stop now (disconnected, another account), checked before every page.
  async readAll({account,page,log=()=>{},wait=ms=>new Promise(r=>setTimeout(r,ms)),gapMs=PAGE_GAP_MS,stillOk=()=>null,pageCap=PAGE_CAP,timeCapMs=TIME_CAP_MS}={}){
    if(this.running)return {started:false,reason:'running'};if(typeof account!=='string'||!account)return {started:false,reason:'no account'};this.running=true;
    const startedAt=this.clock(),day=kstDay(startedAt),start=periodStart(day),end=day.replaceAll('-','');let id=null;
    const got=new Map(),kindsDone=[];let pages=0,reason=null,error=null,skipped=0;
    try{id=Number(this.db.prepare('INSERT INTO kis_rights_reads(day,startedAt,payload) VALUES(?,?,?)').run(day,startedAt,JSON.stringify({day,startedAt,state:'running',complete:false})).lastInsertRowid);
      outer:for(const kind of KINDS){let fk='',nk='',p=0;const seen=new Set();
        for(;;){if(p>=pageCap){reason='page cap';break outer;}if(this.clock()-startedAt>timeCapMs){reason='time cap';break outer;}if(pages)await wait(gapMs);
          {const m=kstMinute(this.clock());if(m>=QUIET_FROM&&m<QUIET_TO){reason='quiet time';break outer;}let why=null;try{why=stillOk();}catch{why='check failed';}if(why){reason=String(why).slice(0,80);break outer;}}
          let res;try{res=await page({kind,start,end,fk,nk,continuation:p?'N':''});}catch(e){reason='page failed';error=/^[A-Z][A-Z0-9_]{2,63}$/.test(e?.message??'')?e.message:'READ_FAILED';break outer;}
          // A page must be KIS's answer (rows, possibly none, with KIS's own "no data"); anything else is a failed page.
          if(!res||typeof res!=='object'||!Array.isArray(res.rows)){reason='page failed';error='INVALID_RESPONSE';break outer;}
          pages++;p++;const at=this.clock();
          for(const row of Array.isArray(res?.rows)?res.rows:[]){const r=clean(row);if(!r||!str(r.pdno).trim()){skipped++;continue;}const k=keyOf(r);const prev=got.get(k);got.set(k,{...r,kinds:[...new Set([...(prev?.kinds??[]),kind])],readAt:at});}
          if(!res?.more)break;const keys=`${str(res.fk)}|${str(res.nk)}`;if(!str(res.fk)&&!str(res.nk)){reason='more without keys';break outer;}if(seen.has(keys)){reason='keys repeated';break outer;}
          seen.add(keys);fk=str(res.fk);nk=str(res.nk);}
        kindsDone.push(kind);}
      const complete=kindsDone.length===KINDS.length,finishedAt=this.clock();this.db.exec('SAVEPOINT kis_rights_store');
      try{const put=this.db.prepare('INSERT INTO kis_rights(account,key,payload,readAt) VALUES(?,?,?,?) ON CONFLICT(account,key) DO UPDATE SET payload=excluded.payload,readAt=excluded.readAt');
        const before=this.db.prepare('SELECT COUNT(*) n FROM kis_rights WHERE account=?').get(account).n;
        const stored=this.db.prepare('SELECT payload FROM kis_rights WHERE account=? AND key=?');
        // The latest fields, every kind ever seen for the right kept (a revised row returned under one kind keeps the others).
        for(const [k,r] of got){const {readAt,...rest}=r;const old=stored.get(account,k);const kinds=[...new Set([...(old?JSON.parse(old.payload).kinds??[]:[]),...(rest.kinds??[])])].sort();put.run(account,k,JSON.stringify({...rest,kinds}),readAt);}
        const added=this.db.prepare('SELECT COUNT(*) n FROM kis_rights WHERE account=?').get(account).n-before;
        this.finish(id,{day,startedAt,finishedAt,state:complete?'complete':'partial',complete,pages,rows:got.size,added,kinds:kindsDone,skipped,...(reason?{reason}:{}),...(error?{error}:{})});
        this.db.exec('RELEASE kis_rights_store');
        if(added>0)log('KIS rights records',`KIS shows ${added} new rights record${added===1?'':'s'} (dividends or other rights); see Fees & taxes. Nothing is recorded as income yet.`);
        // A try that read no page says it failed when KIS refused or garbled the page, or that it stopped (disconnected,
        // another account, the time bounds); "Read partly" only when a page was read (found in live use: "Read partly"
        // with nothing read).
        if(!complete)log('KIS rights records',`${pages?'Read partly':reason==='page failed'?'Read failed':'Read stopped'}: ${reason}${error?` (${error})`:''}; ${got.size} record${got.size===1?'':'s'} kept.`);
        return {started:true,id,complete,pages,rows:got.size,added,skipped,reason,error};}
      catch(e){this.db.exec('ROLLBACK TO kis_rights_store');this.db.exec('RELEASE kis_rights_store');try{this.finish(id,{day,startedAt,finishedAt,state:'partial',complete:false,pages,rows:0,reason:'store failed'});}catch{}throw e;}
    }finally{this.running=false;}}
  // What Fees & taxes shows: the stored records (newest pay date first, then those with no pay date by record date) with KIS's fields, and the last read.
  view(account){const rows=this.rows(account).map(r=>({key:r.key,symbol:str(r.pdno).trim(),name:str(r.prdt_name).trim()||null,type:str(r.rght_type_cd).trim()||null,balanceType:str(r.rght_cblc_type_cd).trim()||null,
      recordDate:str(r.bass_dt).trim()||null,payDate:str(r.cash_dfrm_dt).trim()||null,amount:Number.isFinite(Number(r.last_alct_amt))&&str(r.last_alct_amt).trim()!==''?Number(r.last_alct_amt):null,
      tax:Number.isFinite(Number(r.tax_amt))&&str(r.tax_amt).trim()!==''?Number(r.tax_amt):null,quantity:Number.isFinite(Number(r.cblc_qty))&&str(r.cblc_qty).trim()!==''?Number(r.cblc_qty):null,kinds:r.kinds??[],readAt:r.readAt}))
      .sort((a,b)=>(b.payDate?'1'+b.payDate:'0'+str(b.recordDate)).localeCompare(a.payDate?'1'+a.payDate:'0'+str(a.recordDate))||a.key.localeCompare(b.key));// paid first, newest first; then those with no pay date yet
    const last=this.reads(1)[0]??null;return {rows,lastRead:last?{at:last.startedAt,complete:Boolean(last.complete),state:last.state,...(last.reason?{reason:last.reason}:{})}:null};}
}
// Dividends D2: suggestions for the "Dividend" button on a detected Korean deposit. No real Korean row has been seen yet,
// so whether KIS's amount (last_alct_amt) is before or after tax is not known: a row is offered when its pay date is within
// SUGGEST_DAYS Korean business days of the flow's day and the flow's amount equals the row's amount less its tax (the
// amount read as gross) or the row's amount itself (read as net), to the won (₩1, the income ledger's own reconciliation
// tolerance); the reading that matched is said. A row already recorded as income (its key on an income record) is never
// offered again. Only KIS's own figures, offered for the user to check and edit; nothing is filled in or submitted by
// itself. At most 3, closest pay date first. A U.S. flow gets none (U.S. estimates are stage D3).
const SUGGEST_DAYS=3,SUGGEST_WON=1;
function suggestFor(flow,view,{closedDays=new Set(),usedKeys=new Set()}={}){if(!flow||flow.market!=='KR'||!(flow.amount>0)||!/^\d{4}-\d{2}-\d{2}$/.test(String(flow.day??'')))return [];const B=require('./business-days.cjs');
  const iso=d=>/^\d{8}$/.test(String(d??''))?`${d.slice(0,4)}-${d.slice(4,6)}-${d.slice(6)}`:null;const opts={krOpen:d=>closedDays.has(d)?false:null};
  const gap=(a,b)=>a<=b?B.businessDaysBetween('KR',a,b,opts):B.businessDaysBetween('KR',b,a,opts);const out=[];
  for(const r of view?.rows??[]){const pay=iso(r.payDate);if(!pay||usedKeys.has(r.key)||!Number.isFinite(r.amount)||!/^[0-9A-Z]{6}$/.test(String(r.symbol??'')))continue;const days=gap(pay,flow.day);if(days>SUGGEST_DAYS)continue;const tax=Number.isFinite(r.tax)?r.tax:0;
    const reading=Math.abs(flow.amount-(r.amount-tax))<=SUGGEST_WON?'gross':Math.abs(flow.amount-r.amount)<=SUGGEST_WON?'net':null;if(!reading)continue;
    out.push({key:r.key,symbol:r.symbol,name:r.name,type:r.type,payDate:pay,amount:r.amount,tax,reading,gross:reading==='gross'?r.amount:r.amount+tax,days});}
  return out.sort((a,b)=>a.days-b.days||a.key.localeCompare(b.key)).slice(0,3);}
// KIS's one tax figure split into national and local as the statutory rule makes them (local = 10% of national, truncated
// to 10 won): the national figure n with n + truncate10(n/10) = tax, nearest the plain 10:1 split; else that plain split.
function splitTax(tax){const t=Math.round(tax),n0=Math.round(t/1.1);for(let d=0;d<=40;d++)for(const n of [n0-d,n0+d])if(n>=0&&n<=t&&n+Math.floor(n/100)*10===t)return {krNational:n,krLocal:t-n};return {krNational:n0,krLocal:t-n0};}
// The income record from the user's confirmed figures for a detected Korean deposit and the KIS row they confirmed (row: a
// current suggestion for this deposit, looked up again by the engine): the net is the deposit; gross and tax must add up to
// it to the won, and the tax may not exceed half the gross; the record carries KIS's pay date (its tax year) and the row's
// key (so the row is not used twice, and a later automatic stage can tell these records apart); no foreign withholding.
function incomeFromDetails(flow,d,row){if(!d||typeof d!=='object')return null;if(!row)throw new Error('INCOME_RECORD_GONE');const sym=String(d.symbol??'').trim().toUpperCase();const gross=Number(d.gross),tax=Number(d.tax);
  if(!/^[0-9A-Z]{6}$/.test(sym)||!Number.isFinite(gross)||!Number.isFinite(tax)||gross<0||tax<0||gross>1e12)throw new Error('INVALID_REQUEST');
  if(sym!==String(row.symbol??'').trim().toUpperCase())throw new Error('INCOME_STOCK_NOT_RECORD');
  if(tax>gross*0.5)throw new Error('INCOME_TAX_TOO_HIGH');if(Math.abs(gross-tax-flow.amount)>SUGGEST_WON)throw new Error('INCOME_FIGURES_DO_NOT_ADD_UP');
  return {symbol:sym,gross:Math.round(gross),...splitTax(tax),foreignWithholding:0,payDate:row.payDate,rightsKey:row.key};}
module.exports={suggestFor,incomeFromDetails,splitTax,SUGGEST_DAYS,SUGGEST_WON,KisRights,KINDS,START_MIN,TRIES_PER_DAY,RETRY_MS,PAGE_GAP_MS,PAGE_CAP,keyOf,kstDay,periodStart};
