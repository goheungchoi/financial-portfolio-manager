// Dividends D1: Fees & taxes → "KIS's rights records", the account's rights KIS records (dividends, fund distributions and
// other rights; electron/kis-rights.cjs, read once each Korean trading day after the close). Shown only once KIS has
// returned a record; with none, nothing is shown (no empty card). KIS's own fields as read, with its codes; nothing here is
// recorded as income: that rule is set with the user when the first real records are seen.
import {useEffect,useState} from 'react';
export type RightsRow={key:string;symbol:string;name:string|null;type:string|null;balanceType:string|null;recordDate:string|null;payDate:string|null;amount:number|null;tax:number|null;quantity:number|null;kinds:string[];readAt:number};
export type RightsView={rows:RightsRow[];lastRead:{at:number;complete:boolean;state:string;reason?:string}|null};
const day=(d:string|null)=>d&&/^\d{8}$/.test(d)?`${d.slice(0,4)}-${d.slice(4,6)}-${d.slice(6)}`:'—';
const won=(n:number|null)=>n==null?'—':'₩'+n.toLocaleString('en-US');
const kst=(ms:number)=>new Date(ms).toLocaleString('en-GB',{timeZone:'Asia/Seoul',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'}).replace(',','');
export function RightsSection(){
  const [view,setView]=useState<RightsView|null>(null);
  useEffect(()=>{void window.portfolio?.getRights?.().then(setView).catch(()=>{});},[]);
  if(!view||!view.rows.length)return null;
  return <section aria-label="KIS's rights records"><div className="section-head"><div><h2>KIS's rights records</h2><small>KIS's record of dividends and other rights for this account · {view.rows.length} record{view.rows.length===1?'':'s'}{view.lastRead?` · read ${kst(view.lastRead.at)} KST${view.lastRead.complete?'':' (in part)'}`:''}</small></div></div>
    <table className="compact-table" aria-label="Rights records"><thead><tr><th>Stock</th><th>Type</th><th>Record date</th><th>Paid</th><th>Amount</th><th>Tax</th></tr></thead><tbody>
      {view.rows.map(r=><tr key={r.key}><td>{r.name?<>{r.name}<small className="muted"> {r.symbol}</small></>:r.symbol}</td><td>{r.type??'—'}{r.balanceType?<small className="muted"> {r.balanceType}</small>:null}</td><td>{day(r.recordDate)}</td><td>{day(r.payDate)}</td><td>{won(r.amount)}</td><td>{won(r.tax)}</td></tr>)}
    </tbody></table>
    <p className="muted small-line">KIS's figures and codes as read. Not recorded as income yet: the first records are shown to you before the app records any.</p>
  </section>;}
