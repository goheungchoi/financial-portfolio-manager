const TOOL={type:'function',name:'set_review_interval',description:'In Auto interval mode, choose the normal review interval from 1 to 60 minutes based on volatility, market hours and evidence. Explain the reason. An interval shorter than the user\'s needs a holding in an open session that has moved at least the price-movement threshold today, is at least 5 minutes, and lasts an hour. Waiting for a filing, results or the next session is not a reason to shorten: those start their own reviews. Does not enable automation, alter budgets, or delay emergency reviews.',strict:true,parameters:{type:'object',properties:{minutes:{type:'integer'},reason:{type:'string'}},required:['minutes','reason'],additionalProperties:false}};
// The same tool once the user saved a range (2026-12-17): only the description differs, the parameters are the same.
const TOOL_RANGE=Object.freeze({...TOOL,description:'In Auto interval mode, choose the review interval within the user\'s range in reviewInterval (shortest to longest minutes; normal is the user\'s own) based on volatility, market hours and evidence. Explain the reason. An interval shorter than normal needs a holding in an open session that has moved at least the price-movement threshold today, and lasts an hour, or until the review it gives if that is later; one longer than normal lasts until the next market open. Waiting for a filing, results or the next session is not a reason to shorten: those start their own reviews. Does not enable automation, alter budgets, or delay emergency reviews.'});
// A shorter interval than the user's lasts this long, and is never under SHORTEST minutes.
const SHORT_FOR_MS=60*60000,SHORTEST=5,LONGEST=1440,LONGER_FOR_MS=24*3600000;
// The user's range (2026-12-17, the user: "so that I can set the ai review interval more flexibly"): normal (intervalMinutes),
// shortest (intervalShortest) and longest (intervalLongest). Settings saved before have no shortest or longest (legacy):
// normal is intervalMinutes up to 60, shortest min(5, normal), longest 60, and the agent's choices behave exactly as
// before (a shorter one is judged against intervalMinutes, a longer one has no end) until the user edits a number.
function intervalRange(config){const legacy=!Number.isInteger(config?.intervalShortest)||!Number.isInteger(config?.intervalLongest);
  if(legacy){const normal=config?.autoReviewInterval?Math.min(60,config.intervalMinutes):config?.intervalMinutes;return {normal,shortest:Math.min(SHORTEST,normal),longest:60,shorterBelow:config?.intervalMinutes,legacy:true};}
  return {normal:config.intervalMinutes,shortest:config.intervalShortest,longest:config.intervalLongest,shorterBelow:config.intervalMinutes,legacy:false};}
// The save check, auto on with a range: 5 <= shortest <= normal <= longest <= 1440, or shortest = normal under 5.
function rangeError(config){if(config.intervalShortest==null&&config.intervalLongest==null)return null;const {intervalShortest:s,intervalLongest:l,intervalMinutes:n}=config;
  if(!Number.isInteger(s)||!Number.isInteger(l)||s<1||l<1||s>LONGEST||l>LONGEST)return 'INTERVAL_RANGE_INVALID';if(!config.autoReviewInterval)return null;
  return (n<SHORTEST?s===n:s>=SHORTEST&&s<=n)&&n<=l?null:'INTERVAL_RANGE_INVALID';}
// Before, reviews could run every 5 to 10 minutes all day, each waiting on the same results presentation and the next U.S.
// quote. Neither arrives sooner with more reviews; filings, news, price moves, triggers, orders and session changes
// already start reviews of their own. So the agent may shorten the user's interval only for a holding that is moving.
class ReviewInterval{
  constructor(db,clock=Date.now){this.db=db;this.clock=clock;db.exec('CREATE TABLE IF NOT EXISTS review_intervals(scope TEXT PRIMARY KEY,payload TEXT NOT NULL)');}
  // lastStart: the engine's last review start (ran, skipped or failed). With a range saved, a shorter choice ends once its hour
  // has passed AND a review started after it was set (review 3), so it always gives its first review; absent: the hour alone.
  get(scope,config,{lastStart}={}){const row=this.db.prepare('SELECT payload FROM review_intervals WHERE scope=?').get(scope);let selected=row?JSON.parse(row.payload):null;
    const range=intervalRange(config),base=range.normal;const pastMark=Boolean(config.autoReviewInterval&&selected?.until&&this.clock()>=selected.until);
    const waitsForReview=pastMark&&!range.legacy&&!selected.longer&&selected.minutes<base&&Number.isFinite(lastStart)&&!(lastStart>(selected.updatedAt??0));const ended=pastMark&&!waitsForReview;
    const byReview=ended&&!range.legacy&&!selected.longer&&Number.isFinite(lastStart)&&lastStart>=selected.until;
    if(ended)selected={minutes:base,reason:selected.longer==='day'?'The longer interval ended after 24 hours; back to your interval until the AI sets another.':selected.longer?'The longer interval ended at the market open; back to your interval until the agent sets another.':(byReview?'The shorter interval ended after its review; back to your interval until the AI sets another.':'The shorter interval ended after an hour; back to your interval until the agent sets another.'),updatedAt:selected.until};
    // A shorter interval saved without an end (before the rule above, or before the user raised their interval) never
    // passed the moving-holding check: the user's interval applies until the agent sets one that does.
    else if(config.autoReviewInterval&&selected&&!selected.until&&selected.minutes<base)selected={minutes:base,reason:'An earlier shorter interval no longer applies; back to your interval until the agent sets another.',updatedAt:selected.updatedAt};
    // A choice outside the range the user saved since applies at once within it (rule 5).
    // Range saved (review 1, item 3): a choice above normal with no end (made under the old rules, or equal to a normal the
    // user lowered since) has ended: normal applies.
    else if(config.autoReviewInterval&&!range.legacy&&selected&&!selected.until&&selected.minutes>base)selected={minutes:base,reason:'An earlier longer interval has no end under your range; back to your interval until the AI sets another.',updatedAt:selected.updatedAt};
    // A choice outside the range the user saved since applies at once within it (rule 5).
    else if(config.autoReviewInterval&&selected&&(selected.minutes<range.shortest||selected.minutes>range.longest))selected={...selected,minutes:Math.min(range.longest,Math.max(range.shortest,selected.minutes)),reason:`${selected.reason} (kept within your range of ${range.shortest} to ${range.longest} minutes)`};
    // Range saved (review 1, item 2): a longer choice now under a normal the user raised (or clamped under it) ends.
    if(config.autoReviewInterval&&!range.legacy&&!ended&&selected?.longer&&selected.minutes<base)selected={minutes:base,reason:'Your normal interval is now longer than the AI\'s choice; back to your interval until the AI sets another.',updatedAt:selected.updatedAt};
    // Settings saved before the range (review 1, item 6): the answer, and so the review context, as before.
    return {auto:config.autoReviewInterval===true,minutes:config.autoReviewInterval?selected?.minutes??base:config.intervalMinutes,...(config.autoReviewInterval&&!range.legacy?{normal:range.normal,shortest:range.shortest,longest:range.longest,range:true}:{}),reason:config.autoReviewInterval?selected?.reason??'Using your interval until the agent selects one.':'Fixed interval',updatedAt:selected?.updatedAt??null,...(config.autoReviewInterval&&selected?.until&&!pastMark?{until:new Date(selected.until).toISOString(),...(selected.longer?{longer:true}:{})}:{})};}
  // heldMoves: today's change of each holding whose market has a session open, [{symbol, changePct}]. nextOpenAt: the next
  // regular-session open of a market in scope after now, where a choice longer than normal ends (none: no end).
  set(scope,value,config,{heldMoves=[],nextOpenAt=null,lastStart}={}){if(!config.autoReviewInterval)return {status:'rejected',reason:'AUTO_INTERVAL_DISABLED'};const range=intervalRange(config);
    const outside=`The user's range is ${range.shortest} to ${range.longest} minutes.`;
    if(!value||Object.keys(value).sort().join()!=='minutes,reason'||!Number.isInteger(value.minutes)||value.minutes<1)return {status:'rejected',reason:'INVALID_INTERVAL'};if(value.minutes>range.longest)return {status:'rejected',reason:'INVALID_INTERVAL',...(range.legacy?{}:{note:outside})};
    if(typeof value.reason!=='string'||!value.reason.trim()||value.reason.length>500)return {status:'rejected',reason:'INVALID_INTERVAL'};
    const now=this.clock();let extra={};
    if(value.minutes<range.shorterBelow){const tolerance=config.eventTolerancePct??3;const moving=heldMoves.filter(m=>Math.abs(m.changePct)>=tolerance);
      if(!moving.length)return {status:'rejected',reason:'SHORTER_NEEDS_A_MOVING_HOLDING',note:`An interval under the user's ${range.shorterBelow} minutes needs a holding in an open session that has moved ${tolerance}% or more today; none has. More reviews do not bring a filing, results or the next session sooner: important filings and news, price moves of ${tolerance}% since the last review, your review triggers, order changes and market opens and closes each start a review. Set a review trigger for a price level, and give an awaited event's date as the verdict's recheck.`};
      if(value.minutes<(range.legacy?SHORTEST:range.shortest))return {status:'rejected',reason:'INVALID_INTERVAL',note:range.legacy?`A shorter interval is at least ${SHORTEST} minutes.`:outside};
      // The hour mark; with a range saved the choice also waits for a review started after it (get, review 3).
      extra={until:now+SHORT_FOR_MS,moving:moving.slice(0,5)};}
    // Longer than normal (not for settings saved before the range): until the next market open (rule 6).
    // With no open found (paper, or a closure of over a week): after LONGER_FOR_MS (review 1, item 4).
    else if(!range.legacy&&value.minutes>range.normal)extra={until:Number.isFinite(nextOpenAt)&&nextOpenAt>now?nextOpenAt:now+LONGER_FOR_MS,longer:Number.isFinite(nextOpenAt)&&nextOpenAt>now?true:'day'};
    this.db.prepare('INSERT OR REPLACE INTO review_intervals VALUES(?,?)').run(scope,JSON.stringify({...value,...extra,updatedAt:now}));return {status:'saved',...this.get(scope,config,{lastStart})};}
}
module.exports={ReviewInterval,TOOL,TOOL_RANGE,SHORT_FOR_MS,LONGER_FOR_MS,SHORTEST,intervalRange,rangeError};
