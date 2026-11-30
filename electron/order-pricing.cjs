// Where an order is placed and kept: at the best bid for a sale and the best ask for a purchase, so it fills as the
// agent decided, never past the agent's bound (the lowest price a sale may take, the highest a purchase may pay).
// A U.S. sell once went in from a pre-open quote, above the book's best bid; it never
// filled and the price kept falling.
const {krTick}=require('./agent-desk.cjs');
const MAX_BOOK_AGE_MS=10000,REVISE_PCT=0.2;
// The most price revisions the tracker makes for one order (orders are day orders, so this is per day). Past it the order
// stays at its price; its stop time and cancel conditions still act. Proposed with the one-a-minute move (2026-12-01):
// without it a creeping price could revise one order about 380 times in a Korean session.
const MAX_REVISIONS_PER_ORDER=60;
// A usable book from a market-evidence order_book reply: read within the last 10 seconds (by the app; a quiet stock's
// book can stay unchanged for minutes) and two-sided.
// Prices must be finite numbers (a string or NaN is not a price), and in Korea whole won (review of item 5: a half-won or
// string price looped refused revisions).
function usableBook(reply,now=Date.now(),market=null){const d=reply?.data;if(reply?.status!=='available'||!d)return null;const at=Number(reply.retrievedAt);
  const price=v=>typeof v==='number'&&Number.isFinite(v)&&v>0&&(market!=='KR'||Number.isInteger(v));
  if(!Number.isFinite(at)||now-at>MAX_BOOK_AGE_MS||at>now+1000||!price(d.bid)||!price(d.ask)||d.ask<d.bid)return null;return {bid:d.bid,ask:d.ask,retrievedAt:at,quoteAt:d.quoteAt??null};}
// A price on the market's grid, rounded up (dir 1) or down (dir -1): cents in the U.S., the exchange tick in Korea.
// Float noise is removed first (279.5*100 is 27950.000000000004).
function onGrid(price,dir,market){const round=dir>0?Math.ceil:Math.floor;
  if(market==='US')return round(Math.round(price*1e6)/1e4)/100;const t=krTick(price);return round(Math.round(price/t*1e6)/1e6)*t;}
// The limit for a side: the best bid (Sell) or ask (Buy), held at the bound when the market is beyond it. The best
// price is KIS's own book price, already on the instrument's grid, and is used as it is. Only a bound is rounded, so it
// is never crossed (a sale's up, a purchase's down). Found in live use: a Korean ETF's ask lay between the order's price
// and its bound, but on a finer tick than the stock table (krTick) knows; compared with the bound rounded down to that
// table, the ask looked beyond the bound, and the order was "held at your bound" below the ask all day. The best price is
// therefore compared with the bound itself.
// In the U.S. a quote can carry fractions of a cent, so the best price is rounded to the cent (a sale's down, a purchase's
// up); in Korea KIS's book price is whole won on the instrument's own tick and is used as it is. Rounding never takes a
// price past the bound.
function target({side,book,bound=null,market}){const sell=side==='Sell',best=sell?book.bid:book.ask,dir=sell?-1:1;
  const atBound=bound>0&&(sell?best<bound:best>bound);if(atBound)return {price:onGrid(bound,-dir,market),best,atBound};
  let price=market==='US'?onGrid(best,dir,market):best;if(bound>0&&(sell?price<bound:price>bound))price=onGrid(bound,-dir,market);
  return {price,best,atBound:false};}
// Whether an order at `current` should move to `next`: a change of at least 0.2% of the order's price.
const shouldRevise=(current,next)=>current>0&&next>0&&Math.abs(next-current)/current*100>=REVISE_PCT-1e-9;
module.exports={usableBook,target,onGrid,shouldRevise,MAX_BOOK_AGE_MS,REVISE_PCT,MAX_REVISIONS_PER_ORDER};
