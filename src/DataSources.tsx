import {useEffect,useState} from 'react';
import {Card,Row} from './SettingsUI';
// Which data sources answer (electron/source-health.cjs view): one short row per source, counts and codes behind More.
type Section={name:string;down:boolean;lastOkAt:number|null;lastFailAt:number|null;failures:number;symbols:number;lastCode:string|null};
export type SourceHealthView={sources:{id:string;name:string;setUp:boolean;downSince:number|null;down:string[];lastOkAt:number|null;sections:Section[]}[];fomcEnd:string|null;agencyEnd:string|null};
const day=(t:number)=>new Date(t).toLocaleDateString('en-GB',{day:'numeric',month:'short',timeZone:'Asia/Seoul'});
const listEnd=(d:string)=>new Date(d+'T00:00:00Z').toLocaleDateString('en-GB',{day:'numeric',month:'short',year:'numeric',timeZone:'UTC'});
const at=(t:number|null)=>t?new Date(t).toLocaleString('en-GB',{day:'numeric',month:'short',hour:'2-digit',minute:'2-digit',timeZone:'Asia/Seoul'})+' KST':'—';
export function DataSources(){
  const [view,setView]=useState<SourceHealthView|null>(null);
  useEffect(()=>{const api=window.portfolio;if(!api?.getSourceHealth)return;let alive=true;const load=()=>api.getSourceHealth!().then(v=>{if(alive)setView(v);}).catch(()=>{});void load();const timer=setInterval(load,30000);return()=>{alive=false;clearInterval(timer);};},[]);
  if(!view)return null;
  const rows=view.sources.flatMap(s=>s.setUp?s.sections.map(x=>({...x,source:s.name})):[]);
  return <Card title="Data sources" hint="What the app and its AI agents read">
    {view.sources.map(s=>{const [tone,text]=!s.setUp?['off','Not set up']:s.downSince?['error',`Not answering since ${day(s.downSince)}`]:s.lastOkAt?['ok','Working']:['off','Not read yet'];
      return <Row key={s.id} block title={s.name} hint={s.setUp&&s.down.length&&s.down.join()!==s.name?s.down.join(', '):s.setUp&&s.lastOkAt?`Last answer ${at(s.lastOkAt)}`:undefined}><span className={`status-pill ${tone}`}><i aria-hidden="true"/>{text}</span></Row>;})}
    {view.fomcEnd&&<div className="notice">Federal Reserve dates end {listEnd(view.fomcEnd)}; update the app.</div>}
    {view.agencyEnd&&<div className="notice">The agencies' U.S. release dates end {listEnd(view.agencyEnd)}; update the app.</div>}
    <details className="inline-help"><summary>More</summary><p className="muted">A source counts as not answering after 3 days of failures with no answer in between. Failures are counted since the last answer.</p>
      {rows.length>0&&<table className="compact-table" aria-label="Data source details"><thead><tr><th>Source</th><th>Data</th><th>Last answer</th><th>Failures</th><th>Stocks</th><th>Last error</th></tr></thead><tbody>{rows.map(r=><tr key={r.source+r.name}><td>{r.source}</td><td>{r.name}</td><td>{at(r.lastOkAt)}</td><td>{r.failures||'—'}</td><td>{r.symbols||'—'}</td><td>{r.lastCode??'—'}</td></tr>)}</tbody></table>}</details>
  </Card>;
}
