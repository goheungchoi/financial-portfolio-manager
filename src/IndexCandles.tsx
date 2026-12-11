import {useEffect,useRef,useState} from 'react';
import {useDraftState} from './useDraftState';
import {Frame,End,scale,useHover,useWidth,L,R} from './PerfCharts';
import {INDICES,PERIODS,AVERAGES,movingAverage,changeAt,tileFigures,periodLabel,axisLabel,level,signed,volume,sparkPath,askChartAgain} from './index-candles.mjs';
// Discover's Indices section (2026-12-12, artifacts/reviews/2026-12-12-index-charts): a tile per index and the chosen
// index's Day / Week / Month candles, read-only from KIS through the main process's cache. Nothing reaches the AI.
export type IndexCandle={day:string;open:number;high:number;low:number;close:number;volume:number|null};
export type IndexCandleReply={index:string;period:'D'|'W'|'M';rows:IndexCandle[];earlier?:number[];dropped:number;calls:number;market:'KR'|'US';at:number;cached:boolean;open:boolean};
type Period='D'|'W'|'M';
type Load={reply?:IndexCandleReply;error?:string;loading?:boolean};
const NOT_CONNECTED='Connect your KIS account to see index charts.';
const why=(error?:string)=>error==='KIS_NOT_CONNECTED'?NOT_CONNECTED:error==='RATE_LIMITED'?'KIS is rate limiting requests. Try again shortly.':'Not available from KIS right now.';
const kst=(at:number)=>new Date(at).toLocaleTimeString('en-GB',{timeZone:'Asia/Seoul',hour:'2-digit',minute:'2-digit'});
const tone=(v:number|null|undefined)=>v==null||v===0?'':v>0?'positive':'negative';
async function fetchCandles(index:string,period:Period,refresh:boolean):Promise<Load>{
  try{const reply=await window.portfolio?.indexCandles?.(index,period,refresh);if(!reply)return {error:'UNAVAILABLE'};return reply.ok?{reply:reply.data as IndexCandleReply}:{error:reply.error};}catch{return {error:'UNAVAILABLE'};}}
export function IndexSection({market,connected}:{market:'KR'|'US';connected:boolean}){
  const list=INDICES[market];
  const [selected,setSelected]=useDraftState<string>(`discover:index:${market}`,list[0].id);const chosen=list.some(x=>x.id===selected)?selected:list[0].id;
  const [period,setPeriod]=useDraftState<Period>('discover:index-period','D');
  const [tiles,setTiles]=useState<Record<string,Load>>({});const [chart,setChart]=useState<Load>({});const [busy,setBusy]=useState(false);
  const seq=useRef(0);
  // One index at a time: the chosen one first, then the other tiles (Day candles; the cache serves repeats).
  const loadTiles=async(refresh:boolean,run:number)=>{for(const x of [list.find(i=>i.id===chosen)!,...list.filter(i=>i.id!==chosen)]){if(run!==seq.current)return;
    setTiles(t=>({...t,[x.id]:{...t[x.id],loading:true}}));const r=await fetchCandles(x.id,'D',refresh);if(run!==seq.current)return;setTiles(t=>({...t,[x.id]:r}));}};
  const loadChart=async(refresh:boolean,run:number)=>{setChart(c=>({...c,loading:true}));const r=await fetchCandles(chosen,period,refresh);if(run===seq.current)setChart(r);};
  const loadAll=async(refresh:boolean)=>{const run=++seq.current;setBusy(true);try{await loadChart(refresh,run);await loadTiles(refresh,run);}finally{if(run===seq.current)setBusy(false);}};
  useEffect(()=>{setChart({});if(!connected)return;void loadAll(false);return()=>{seq.current++;};},[market,connected]);// eslint-disable-line react-hooks/exhaustive-deps
  useEffect(()=>{if(!connected)return;const run=seq.current;void loadChart(false,run);},[chosen,period]);// eslint-disable-line react-hooks/exhaustive-deps
  // While the market is in session and this page is open: the chosen Day chart every minute, the tiles every 5 minutes.
  const open=Boolean(chart.reply?.open??Object.values(tiles).find(t=>t.reply)?.reply?.open);
  // Before the open the chart is re-asked every minute too (served from the cache, no KIS call, until its entry expires at
  // the open), so a page left open across the open sees it and starts refreshing.
  useEffect(()=>{if(!connected)return;const a=setInterval(()=>{if(askChartAgain(period,open))void loadChart(false,seq.current);},60000);return()=>clearInterval(a);},[connected,open,chosen,period]);// eslint-disable-line react-hooks/exhaustive-deps
  useEffect(()=>{if(!connected||!open)return;const b=setInterval(()=>void loadTiles(false,seq.current),300000);return()=>clearInterval(b);},[connected,open,chosen,period]);// eslint-disable-line react-hooks/exhaustive-deps
  const name=list.find(x=>x.id===chosen)!.label;const rows=chart.reply?.index===chosen&&chart.reply.period===period?chart.reply.rows:null;
  return <section aria-label="Indices" className="index-section" aria-busy={busy}>
    <div className="section-head"><h2>Indices</h2>{busy&&<small className="loading-label"><span className="spinner" aria-hidden="true"/>Loading…</small>}<button disabled={busy||!connected} onClick={()=>void loadAll(true)}>Refresh</button></div>
    {!connected?<p className="muted">{NOT_CONNECTED}</p>:<>
      <div className="index-tiles" role="tablist" aria-label={`${market==='KR'?'Korean':'U.S.'} indices`}>{list.map(x=>{const t=tiles[x.id],f=tileFigures(t?.reply?.rows??[]),path=f?sparkPath(f.closes,84,26):null;
        return <button key={x.id} role="tab" aria-selected={x.id===chosen} className={`index-tile ${x.id===chosen?'active':''}`} onClick={()=>setSelected(x.id)}>
          <span className="index-name" title={x.label}>{x.label}</span>
          {f?<><b>{level(f.level)}</b><span className={tone(f.change)}>{signed(f.change)} ({signed(f.changePct)}%)</span></>:<span className="muted">{t?.error?'Unavailable':t?.loading?'Loading…':'—'}</span>}
          {path&&<svg className={`index-spark ${tone(f!.change)}`} width="100%" height="22" viewBox="0 0 84 26" preserveAspectRatio="none" aria-hidden="true"><path d={path} vectorEffect="non-scaling-stroke"/></svg>}
        </button>;})}</div>
      <div className="index-chart-head"><h3>{name}</h3><div className="segmented compact" role="group" aria-label="Candle period">{PERIODS.map(p=><button key={p.id} aria-pressed={period===p.id} onClick={()=>setPeriod(p.id as Period)}>{p.label}</button>)}</div></div>
      {rows&&rows.length?<IndexChart rows={rows} earlier={chart.reply?.earlier??[]} period={period} name={name}/>:chart.error&&!chart.loading?<p className="warning-text">{name}: {why(chart.error)}</p>:chart.loading||!chart.reply?<div className="skeleton-chart" aria-label="Loading the chart"/>:<p className="muted">KIS returned no candles for {name}.</p>}
      {rows&&chart.reply&&<p className="muted small-print">Source KIS · as of {kst(chart.reply.at)} KST{chart.reply.open?` · the latest ${period==='D'?'day':period==='W'?'week':'month'}'s candle is still forming`:''}{chart.reply.dropped?` · ${chart.reply.dropped} incomplete row${chart.reply.dropped>1?'s':''} left out`:''}</p>}
    </>}
  </section>;
}
// Candles with 5 / 20 / 60-candle averages, a volume strip when KIS gives volume, and a readout per candle.
// earlier: closes before the drawn candles, read only so the averages start at the left edge.
export function IndexChart({rows,earlier=[],period,name,height=300}:{rows:IndexCandle[];earlier?:number[];period:Period;name:string;height?:number}){
  const [ref,w]=useWidth();const s=scale(w,rows.length,rows.flatMap(r=>[r.low,r.high]),{bars:true,h:height});const {hover,move,leave}=useHover(rows.length,s,true);
  const step=s.ticks.length>1?s.ticks[1]-s.ticks[0]:Math.abs(s.hi-s.lo);const digits=step>=1?0:2;const fmt=(v:number)=>v.toLocaleString('en-US',{minimumFractionDigits:digits,maximumFractionDigits:digits});
  const slot=(s.w-L-R)/Math.max(1,rows.length),bw=Math.max(1,Math.min(10,slot*0.6));
  const closes=rows.map(r=>r.close),avgs=AVERAGES.map(n=>({n,values:movingAverage([...earlier,...closes],n).slice(earlier.length)}));
  const avgPath=(values:(number|null)[])=>{let d='',pen=false;values.forEach((v,i)=>{if(v==null){pen=false;return;}d+=`${pen?'L':'M'}${s.x(i).toFixed(1)},${s.y(v).toFixed(1)}`;pen=true;});return d;};
  const hasVolume=rows.some(r=>r.volume!=null&&r.volume>0),vmax=Math.max(1,...rows.map(r=>r.volume??0)),VH=64;
  const last=rows.at(-1)!,lastChange=changeAt(rows,rows.length-1),h=hover==null?null:rows[hover],hc=hover==null?null:changeAt(rows,hover);
  return <div className="index-chart">
    <Frame boxRef={ref} label={`${name}, ${PERIODS.find(p=>p.id===period)!.label.toLowerCase()} candles from ${periodLabel(rows[0].day,period)} to ${periodLabel(last.day,period)}; last close ${level(last.close)}`} days={rows.map(r=>r.day)} s={s} fmt={fmt} hover={hover} move={move} leave={leave}
      tickLabel={(day,withYear)=>axisLabel(day,period,withYear)}
      legend={<div className="index-legend" aria-label="Moving averages">{avgs.map(a=><span key={a.n} className={`ma-key ma-${a.n}`}><i/>{a.n} avg {a.values.at(-1)==null?'—':level(a.values.at(-1)!)}</span>)}</div>}
      tip={h&&<><b>{periodLabel(h.day,period)}</b><span>Open {level(h.open)} · High {level(h.high)}</span><span>Low {level(h.low)} · Close {level(h.close)}</span>{hc&&<span className={tone(hc.abs)}>{signed(hc.abs)} ({signed(hc.pct)}%) vs the previous close</span>}{h.volume!=null&&hasVolume&&<span className="muted">Volume {volume(h.volume)} (KIS units)</span>}</>}>
      {rows.map((r,i)=>{const x=s.x(i),up=r.close>=r.open,top=s.y(Math.max(r.open,r.close)),bottom=s.y(Math.min(r.open,r.close));
        return <g key={r.day} className={up?'candle-up':'candle-down'}><line x1={x} x2={x} y1={s.y(r.high)} y2={s.y(r.low)}/><rect x={x-bw/2} y={top} width={bw} height={Math.max(1,bottom-top)} rx={bw>4?1:0}/></g>;})}
      {avgs.map(a=><path key={a.n} className={`ma-line ma-${a.n}`} d={avgPath(a.values)}/>)}
      <line className="perf-ref" x1={L} x2={s.w-R} y1={s.y(last.close)} y2={s.y(last.close)}/>
      <End x={s.w-R} y={s.y(last.close)} text={level(last.close)} className={tone(lastChange?.abs)}/>
    </Frame>
    {hasVolume&&<svg className="index-volume" width={s.w} height={VH} viewBox={`0 0 ${s.w} ${VH}`} role="img" aria-label={`${name} volume`}>
      {rows.map((r,i)=>r.volume?<rect key={r.day} className={`${r.close>=r.open?'candle-up':'candle-down'} ${hover===i?'hovered':''}`} x={s.x(i)-bw/2} width={bw} y={VH-4-(r.volume/vmax)*(VH-12)} height={Math.max(1,(r.volume/vmax)*(VH-12))}/>:null)}
      <text className="perf-axis" x={L-10} y={10} textAnchor="end">Vol</text></svg>}
  </div>;
}
