// Item 7c, stage L4: Short & leverage → Korea → Short selling: "Stocks KIS lends", the lending list the app reads from KIS
// (electron/lend-list.cjs), grouped by KIS's own industry (from the KIS master, not the app's sectors), each group opening
// to its stocks and their tradable shares; rows from a short's own check shown apart with their time; "Read now" through
// the same refresh limits, saying why when it does not start. Read-only facts: nothing here sends, blocks or sizes an
// order. No setting.
import {useEffect,useState} from 'react';
import {Note} from './Note';
import {lendingSummary,kst} from './lending-summary.mjs';
export type LendingItem={symbol:string;name:string|null;tradable:number|null};
export type LendingView={state:'off'|'none'|'partial'|'old'|'today';listReadAt:number|null;stocks:number;withShares:number;running:boolean;
  groups:{name:string;stocks:number;withShares:number;items:LendingItem[]}[];orderCheck:(LendingItem&{readAt:number})[];readNow:{why:string|null}};
const shares=(n:number|null)=>n==null?'—':n.toLocaleString('en-US');
export function LendingSection(){
  const [view,setView]=useState<LendingView|null>(null);const [note,setNote]=useState('');
  const load=()=>window.portfolio?.getLending?.().then(v=>setView(v)).catch(()=>{});
  useEffect(()=>{void load();},[]);
  // While a read runs, look again every 3 seconds (a whole read takes a few seconds).
  useEffect(()=>{if(!view?.running)return;const t=setTimeout(()=>void load(),3000);return()=>clearTimeout(t);},[view]);
  if(!window.portfolio?.getLending||!view)return null;
  const readNow=async()=>{setNote('');try{const r=await window.portfolio!.lendingReadNow!();setView(r.view);setNote(r.started?'':`Not read: ${r.why}.`);if(r.started&&!r.view.running)void load();}catch{setNote('Could not reach the engine.');}};
  return <details className="inline-help lending-section" aria-label="Stocks KIS lends"><summary>{lendingSummary(view)}</summary>
    {view.groups.length>0&&<><p className="muted small-line">By KIS industry · KIS's own groups, not the app's sectors.</p>
      <ul className="compact-rows" aria-label="Lending list by KIS industry">{view.groups.map(g=><li key={g.name}><details><summary>{g.name} · {g.withShares} with shares of {g.stocks}</summary>
        <table className="compact-table" aria-label={`Stocks KIS lends in ${g.name}`}><thead><tr><th>Stock</th><th>Tradable shares</th></tr></thead><tbody>
          {g.items.map(i=><tr key={i.symbol}><td>{i.name?<>{i.name}<small className="muted"> {i.symbol}</small></>:i.symbol}</td><td>{shares(i.tradable)}</td></tr>)}</tbody></table></details></li>)}</ul></>}
    {view.orderCheck.length>0&&<table className="compact-table" aria-label="From a short's own check"><thead><tr><th>From a short's own check</th><th>Tradable shares</th><th>Read</th></tr></thead><tbody>
      {view.orderCheck.map(i=><tr key={i.symbol}><td>{i.name?<>{i.name}<small className="muted"> {i.symbol}</small></>:i.symbol}</td><td>{shares(i.tradable)}</td><td>{kst(i.readAt)}</td></tr>)}</tbody></table>}
    <div className="card-actions"><button disabled={view.running||Boolean(view.readNow.why)} title={view.readNow.why?`Not now: ${view.readNow.why}`:'Read KIS\'s lending list now'} onClick={()=>void readNow()}>{view.running?'Reading…':'Read now'}</button>
      {view.readNow.why&&!view.running&&<small className="muted" aria-label="Why Read now is not available">Not now: {view.readNow.why}.</small>}</div>
    {note&&<p className="muted small-line" role="status">{note}</p>}
    <Note summary="When the list is read">Read from KIS once each trading day from 08:40, and again when a review considers a short or you choose Short sell during 09:10 to 15:30. Read now works at any time, also on days the market is closed (the list is KIS's as it stands then), except 08:55 to 09:10. Reads are at least 10 minutes apart, 12 a day. Tradable shares are KIS's figure when read, not a promise: every short is checked with KIS again just before it is sent. Groups are KIS's own industries from its stock list.</Note>
  </details>;}
