// Which data sources answer (design 3b). One row per source and section: when it last answered, and since when, how often
// and for how many stocks it did not. A source is down when every answer over at least 3 Korean calendar days was a
// failure (see isDown). Kept in the database, so a restart does not lose it; counting starts with the first run of the
// version that has this table, so nothing is reported at an update. Stocks are kept only as short hashes, and a news
// source only by its host name: never an address, a query, a key or an account.
const {createHash}=require('node:crypto');
const {seoulDate}=require('./kis-activity.cjs');
const DAY=86400000,DOWN_DAYS=3,QUIET_MS=3*DAY,MAX_ROWS=5,FOMC_DAYS=45;
// Causes on this side (no connection, no network, a worker that ended, a key or its daily limit): nothing is learned about
// the source, so nothing is counted.
const LOCAL=new Set(['KIS_NOT_CONNECTED','NOT_CONNECTED','BROKER_UNAVAILABLE','AUTH_FAILED','TOKEN_FAILED','NOT_SIGNED_IN','DART_KEY_MISSING','SEC_CONTACT_MISSING','ACCOUNT_CHANGED','INVALID_FEED_URL','NETWORK_UNAVAILABLE','WORKER_EXITED','DART_KEY_INVALID','DART_LIMIT','DART_RATE_LIMITED']);
// The source answered that there is none: neither a failure nor a proof that it works.
const ABSENT=new Set([...require('./dart-financials.cjs').CONFIRMED,'NOT_IN_DART','NOT_IN_SEC','NO_ANNUAL_REPORT','NO_EARNINGS_RELEASE','NO_RELEASE_EXHIBIT','NOT_AN_ETF','INSUFFICIENT_HISTORY','INVALID_INSTRUMENT']);
// single: one request for everything, so failures alone count (3), not stocks.
const SOURCES={
  KIS:{name:'KIS company research',prefix:'KIS',sections:{overview:'stock overviews',analysts:'analyst reports',estimates:'earnings estimates',dividends:'dividend dates',meetings:'shareholder meetings',flows:'investor flows',valuation:'month-end prices',daily:'daily prices','index-daily':'index price history',fund:'fund facts',holdings:'fund holdings',market:'Korean market overview','us-market':'U.S. market overview',news:'market headlines'}},
  DART:{name:'OpenDART',prefix:'OpenDART',sections:{dart:'company filings',financials:'financial statements','dart-about':'company descriptions',dividends:'dividend tables',preliminary:'preliminary earnings',disclosures:'daily disclosures'}},
  SEC:{name:'SEC EDGAR',prefix:'SEC EDGAR',sections:{sec:'company facts','sec-filings':'company filings','sec-earnings':'earnings releases','sec-about':'business descriptions'}},
  FRED:{name:'FRED release calendar',prefix:'FRED',single:true,sections:{calendar:'release calendar'}},
  NASDAQ:{name:'U.S. earnings calendar',prefix:'Nasdaq',single:true,sections:{calendar:'U.S. earnings calendar'}},
  HISTORY:{name:'Nightly price history',prefix:'KIS',single:true,sections:{KR:'nightly prices of Korean stocks',US:'nightly prices of U.S. stocks'}},
  INDEX:{name:'Index prices',prefix:'KIS index prices:',single:true,sections:Object.fromEntries(Object.entries(require('./performance.cjs').INDEXES).map(([id,i])=>[id,i.label]))},
  NEWS:{name:'News feeds',prefix:'News:',sections:{tickers:'per-stock headlines'}},
};
const sectionName=(source,section)=>SOURCES[source]?.sections[section]??section;
const plainName=(source,sections)=>`${SOURCES[source].prefix} ${sections.map(s=>sectionName(source,s)).join(', ')}`;
const dayNumber=t=>Date.parse(seoulDate(t)+'T00:00:00Z')/DAY;
const said=t=>new Date(t).toLocaleDateString('en-GB',{day:'numeric',month:'short',timeZone:'Asia/Seoul'});
// Only failures between the first and the last one (a success clears them), those at least 3 calendar days apart, failures
// on at least 3 different days, and from 3 stocks or 10 failures. A source not asked for 3 days is no longer reported: nobody knows whether it answers.
function isDown(row,now){if(!row?.firstFailAt||!row.lastFailAt||now-row.lastFailAt>QUIET_MS)return false;
  return dayNumber(row.lastFailAt)-dayNumber(row.firstFailAt)>=DOWN_DAYS&&row.failDays>=DOWN_DAYS&&(SOURCES[row.source]?.single?row.failures>=3:row.symbols>=3||row.failures>=10);}
class SourceHealth{
  // ready(source, section): whether the source is set up and in use now. fomcEnd(): the last listed decision day.
  // agencyEnd(): the last U.S. release date in the agencies' table.
  constructor(db,{clock=Date.now,ready=()=>true,fomcEnd=()=>require('./macro.cjs').FOMC.at(-1),agencyEnd=()=>require('./macro.cjs').AGENCY_END}={}){this.db=db;this.clock=clock;this.ready=ready;this.fomcEnd=fomcEnd;this.agencyEnd=agencyEnd;
    db.exec('CREATE TABLE IF NOT EXISTS source_health(source TEXT NOT NULL,section TEXT NOT NULL,firstFailAt INTEGER,lastFailAt INTEGER,lastOkAt INTEGER,failures INTEGER NOT NULL DEFAULT 0,symbols INTEGER NOT NULL DEFAULT 0,failDays INTEGER NOT NULL DEFAULT 0,lastFailDay TEXT,lastCode TEXT,seen TEXT,alertedAt INTEGER,recoveredAt INTEGER,PRIMARY KEY(source,section))');}
  row(source,section){return this.db.prepare('SELECT * FROM source_health WHERE source=? AND section=?').get(source,section)??null;}
  rows(){return this.db.prepare('SELECT * FROM source_health').all().filter(r=>SOURCES[r.source]);}
  // A success clears the failures; with none to clear, the time is written at most every 10 minutes.
  ok(source,section){try{const now=this.clock(),row=this.row(source,section);if(row&&!row.failures&&now-row.lastOkAt<600000)return;
    this.db.prepare('INSERT INTO source_health(source,section,lastOkAt) VALUES(?,?,?) ON CONFLICT(source,section) DO UPDATE SET lastOkAt=excluded.lastOkAt,firstFailAt=NULL,lastFailAt=NULL,failures=0,symbols=0,failDays=0,lastFailDay=NULL,lastCode=NULL,seen=NULL,recoveredAt=CASE WHEN alertedAt IS NULL THEN recoveredAt ELSE excluded.lastOkAt END,alertedAt=NULL').run(source,section,now);}catch{}}
  // error: an Error or a code. A cause on this side, an answer that there is none, and a request the app held back for
  // the rate limit are not counted.
  fail(source,section,error,symbol=null){try{const raw=typeof error==='string'?error:error?.code??error?.message,code=/^[A-Z][A-Z0-9_]{2,39}$/.test(raw??'')?raw:'REQUEST_FAILED';
    if(LOCAL.has(code)||ABSENT.has(code)||error?.notSent===true)return;const now=this.clock(),row=this.row(source,section),day=seoulDate(now);
    const seen=row?.seen?JSON.parse(row.seen):[],mark=symbol?createHash('sha256').update('source-health|'+symbol).digest('hex').slice(0,8):null;if(mark&&!seen.includes(mark)&&seen.length<200)seen.push(mark);
    this.db.prepare('INSERT INTO source_health(source,section,firstFailAt,lastFailAt,failures,symbols,failDays,lastFailDay,lastCode,seen) VALUES(?,?,?,?,1,?,1,?,?,?) ON CONFLICT(source,section) DO UPDATE SET firstFailAt=COALESCE(firstFailAt,excluded.firstFailAt),lastFailAt=excluded.lastFailAt,failures=failures+1,symbols=excluded.symbols,failDays=failDays+(lastFailDay IS NOT excluded.lastFailDay),lastFailDay=excluded.lastFailDay,lastCode=excluded.lastCode,seen=excluded.seen')
      .run(source,section,now,now,seen.length,day,code,JSON.stringify(seen));}catch{}}
  // The FRED release calendar in a macro reading. Listing none of the tracked releases yet is an answer.
  calendar(result){try{if(result?.calendarAccess!=='key')return;const bad=(result.errors??[]).find(e=>e.id==='CALENDAR');if(bad&&bad.code!=='NO_TRACKED_RELEASES')this.fail('FRED','calendar',bad.code);else this.ok('FRED','calendar');}catch{}}
  // News: one row per host. Hosts the user no longer reads are dropped with their failures.
  news(results,hosts){const by=new Map();for(const r of results)by.set(r.section,(by.get(r.section)??false)||r.ok);
    for(const [section,ok] of by){if(ok)this.ok('NEWS',section);else this.fail('NEWS',section,results.find(r=>r.section===section).error);}
    try{for(const r of this.rows())if(r.source==='NEWS'&&r.section!=='tickers'&&!hosts.includes(r.section))this.db.prepare('DELETE FROM source_health WHERE source=? AND section=?').run('NEWS',r.section);}catch{}}
  down(now=this.clock()){return this.rows().filter(r=>this.ready(r.source,r.section)&&isDown(r,now)).sort((a,b)=>a.firstFailAt-b.firstFailAt||a.source.localeCompare(b.source)||a.section.localeCompare(b.section));}
  // By source, oldest first: what the Home line, the alert and the card say.
  downGroups(now=this.clock(),rows=this.down(now)){const by=new Map();for(const r of rows)(by.get(r.source)??by.set(r.source,[]).get(r.source)).push(r);
    return [...by].map(([source,list])=>({source,sections:list.map(r=>r.section),name:plainName(source,list.map(r=>r.section)),since:list[0].firstFailAt}));}
  // One alert when a source turns down (its sections found together in one message) and one when it answers again. The
  // row is marked before the message goes out, so a restart never repeats it.
  check(notify){const now=this.clock();const back=this.rows().filter(r=>r.recoveredAt);
    for(const g of this.downGroups(now,back.map(r=>({...r,firstFailAt:r.recoveredAt})))){for(const s of g.sections)this.db.prepare('UPDATE source_health SET recoveredAt=NULL WHERE source=? AND section=?').run(g.source,s);notify(`source-back:${g.source}:${now}`,`${g.name} is answering again.`);}
    for(const g of this.downGroups(now,this.down(now).filter(r=>!r.alertedAt))){for(const s of g.sections)this.db.prepare('UPDATE source_health SET alertedAt=? WHERE source=? AND section=?').run(now,g.source,s);notify(`source-down:${g.source}:${now}`,`Data unavailable: ${g.name} since ${said(g.since)}. Reviews run without it.`);}}
  // The Federal Reserve's decision days are a fixed list: said when its last day is under 45 days away.
  // The agencies' release dates end the same way, but FRED usually lists later ones by then, so only the card says it.
  fomc(now=this.clock(),end=this.fomcEnd()){if(!end)return null;const from=Date.parse(end+'T00:00:00Z')/DAY-FOMC_DAYS+1;return dayNumber(now)>=from?{end,since:new Date(from*DAY).toISOString().slice(0,10)}:null;}
  // For the trading review: only what is down, oldest first, at most 5 rows; null when nothing is.
  context(){const now=this.clock(),f=this.fomc(now);
    const rows=[...this.down(now).map(r=>({what:plainName(r.source,[r.section]),since:seoulDate(r.firstFailAt),note:'The app has not been able to read this source since that day; its data is missing or older.'})),
      ...(f?[{what:'Federal Reserve decision days',since:f.since,note:`The app's list ends on ${f.end}; later decision days are not in it.`}]:[])].sort((a,b)=>a.since.localeCompare(b.since));
    if(!rows.length)return null;const more=rows.length-MAX_ROWS;return rows.slice(0,MAX_ROWS).map((r,i)=>more>0&&i===MAX_ROWS-1?{...r,note:`${r.note} ${more} more ${more===1?'source is':'sources are'} not listed.`}:r);}
  // The Data sources card.
  view(){const now=this.clock(),rows=this.rows(),down=this.down(now);
    return {sources:Object.entries(SOURCES).map(([id,s])=>{const mine=rows.filter(r=>r.source===id),bad=down.filter(r=>r.source===id),setUp=id==='NEWS'?mine.some(r=>this.ready(id,r.section)):this.ready(id,null);
      return {id,name:s.name,setUp,downSince:bad[0]?.firstFailAt??null,down:bad.map(r=>sectionName(id,r.section)),lastOkAt:Math.max(0,...mine.map(r=>r.lastOkAt??0))||null,
        sections:mine.map(r=>({name:sectionName(id,r.section),down:bad.some(b=>b.section===r.section),lastOkAt:r.lastOkAt??null,lastFailAt:r.lastFailAt??null,failures:r.failures,symbols:r.symbols,lastCode:r.lastCode??null})).sort((a,b)=>a.name.localeCompare(b.name))};}),fomcEnd:this.fomc(now)?.end??null,agencyEnd:this.ready('FRED',null)?this.fomc(now,this.agencyEnd())?.end??null:null};}
}
module.exports={SourceHealth,SOURCES,isDown,plainName,said};
