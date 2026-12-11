// Pure helpers for Discover's index candles (2026-12-12, artifacts/reviews/2026-12-12-index-charts).
// The nine indices, by market, in tile order; labels as electron/performance.cjs INDEXES.
export const INDICES={
  KR:[{id:'KOSPI',label:'KOSPI'},{id:'KOSDAQ',label:'KOSDAQ'},{id:'KOSPI200',label:'KOSPI 200'}],
  US:[{id:'SPX',label:'S&P 500'},{id:'COMP',label:'Nasdaq Composite'},{id:'DJI',label:'Dow Jones'},{id:'NDX',label:'Nasdaq 100'},{id:'SOX',label:'Philadelphia Semiconductor'},{id:'VIX',label:'VIX'}]};
export const PERIODS=[{id:'D',label:'Day'},{id:'W',label:'Week'},{id:'M',label:'Month'}];
export const AVERAGES=[5,20,60];
// Simple moving average of the closes: null until n candles are there.
export function movingAverage(closes,n){const out=[];let sum=0;for(let i=0;i<closes.length;i++){sum+=closes[i];if(i>=n)sum-=closes[i-n];out.push(i>=n-1?sum/n:null);}return out;}
// Change of candle i against the previous candle's close; null for the first.
export function changeAt(rows,i){if(i<1||!rows[i]||!rows[i-1])return null;const prev=rows[i-1].close,d=rows[i].close-prev;return {abs:d,pct:prev?d/prev*100:null};}
// The last candle against the one before: a tile's level and change.
export function tileFigures(rows){if(!rows?.length)return null;const last=rows.at(-1),c=changeAt(rows,rows.length-1);return {level:last.close,change:c?.abs??null,changePct:c?.pct??null,closes:rows.slice(-30).map(r=>r.close)};}
const MONTHS=['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
// A candle's name by its period: a day, the week (keyed by its Monday), or the month (keyed by its 1st).
export function periodLabel(day,period,{withYear=true}={}){const y=day.slice(0,4),m=MONTHS[Number(day.slice(5,7))-1],d=Number(day.slice(8,10));
  return period==='M'?`${m} ${y}`:period==='W'?`Week of ${m} ${d}${withYear?`, ${y}`:''}`:`${m} ${d}${withYear?`, ${y}`:''}`;}
// An axis date label: months by month and year, days and weeks by day.
export function axisLabel(day,period,withYear){const y=day.slice(0,4),m=MONTHS[Number(day.slice(5,7))-1];return period==='M'?`${m} ${y.slice(2)}`:`${m} ${Number(day.slice(8,10))}${withYear?`, ${y}`:''}`;}
// Index levels: two decimals; a compact volume.
export const level=v=>v==null?'—':v.toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2});
export const signed=(v,digits=2)=>v==null?'—':`${v>0?'+':v<0?'−':''}${Math.abs(v).toLocaleString('en-US',{minimumFractionDigits:digits,maximumFractionDigits:digits})}`;
export const volume=v=>v==null?'—':new Intl.NumberFormat('en-US',{notation:'compact',maximumFractionDigits:1}).format(v);
// A small close-only sparkline path in a w x h box; null for fewer than two closes.
export function sparkPath(closes,w,h,pad=2){if(!closes||closes.length<2)return null;const lo=Math.min(...closes),hi=Math.max(...closes),span=hi-lo||1;
  return closes.map((c,i)=>`${i?'L':'M'}${(pad+i*(w-2*pad)/(closes.length-1)).toFixed(1)},${(pad+(hi-c)*(h-2*pad)/span).toFixed(1)}`).join('');}
// The minute timer asks for the chart again when it is a Day chart (refreshed while in session) or the market is closed
// (served from the cache until its entry expires at the open, so a page left open across the open notices it). A Week or
// Month chart in session is not asked again until Refresh.
export const askChartAgain=(period,open)=>period==='D'||!open;
