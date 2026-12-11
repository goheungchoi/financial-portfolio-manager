'use strict';
// Index candles for Discover, cached in the main process (2026-12-12, artifacts/reviews/2026-12-12-index-charts): per
// index and period, kept 60 s while that index's market is in its regular session, otherwise until the market next opens
// (at most a day). Nothing is stored in the database. Refresh bypasses the cache. One load per key at a time.
const {DOMESTIC}=require('./kis-index.cjs');
const OPEN_MS=60000,DAY_MS=86400000;
const marketOf=index=>DOMESTIC[index]?'KR':'US';
// Until when a load at `at` stays fresh: open(market, t) and nextOpen(market, t) from the market clock.
function freshUntil(index,at,{open,nextOpen}){const m=marketOf(index);if(open(m,at))return at+OPEN_MS;const n=nextOpen(m,at);return Number.isFinite(n)&&n>at?Math.min(n,at+DAY_MS):at+OPEN_MS;}
class IndexCandleCache{
  // load(index, period) -> the worker's reply; clock: {open, nextOpen}; now: () => ms.
  constructor(load,clock,now=Date.now){this.load=load;this.clock=clock;this.now=now;this.entries=new Map();this.loading=new Map();}
  async get(index,period,{refresh=false}={}){const key=`${index}:${period}`,t=this.now(),hit=this.entries.get(key);
    if(!refresh&&hit&&t<hit.until)return this.view(hit,true);
    if(this.loading.has(key))return this.loading.get(key);
    const p=(async()=>{try{const reply=await this.load(index,period);const at=this.now();const entry={reply,at,until:freshUntil(index,at,this.clock)};this.entries.set(key,entry);return this.view(entry,false);}finally{this.loading.delete(key);}})();
    this.loading.set(key,p);return p;}
  // What the screen gets: the candles, when they were read, and whether the market is in session now (the last candle is
  // then still forming: Korea's by the session clock, unconfirmed with KIS; the U.S. one was seen moving).
  view(entry,cached){const m=marketOf(entry.reply.index);return {...entry.reply,market:m,at:entry.at,cached,open:Boolean(this.clock.open(m,this.now()))};}
  clear(){this.entries.clear();}
}
module.exports={IndexCandleCache,freshUntil,marketOf,OPEN_MS};
