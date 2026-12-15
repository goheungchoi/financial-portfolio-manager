import {Row} from './SettingsUI';
import {Note} from './Note';
import {Paged} from './Pager';
// Corrections and days without a return grow with every affected day: 20 a page, order unchanged (planner 2026-12-10).
// The selected series' accounting corrections, days without a return and returns not yet verified, on the Performance
// page, kept apart from the returns above (stage 3.4; settlement clean-up S4a moved it out of the restatement code).
type Point={day:string;correction?:number;correctionItems?:{kind:string;usd:number|null}[];unavailable?:string[];settlement?:string[]};
export function SettlementEffects({points,money}:{points:Point[];money:(v:number)=>string}){
  const corrected=points.filter(p=>p.correction),missing=points.filter(p=>p.unavailable?.length),pending=points.filter(p=>p.settlement?.includes('pending')&&!p.unavailable);const unknown=points.filter(p=>p.settlement?.includes('routeUnknown')&&!p.unavailable);
  if(!corrected.length&&!missing.length&&!pending.length&&!unknown.length)return null;
  return <>{corrected.length>0&&<Row block title="Accounting corrections" hint="Settlement bookkeeping, not investment return. Kept out of returns and P/L."><span>{corrected.length} day{corrected.length>1?'s':''}</span></Row>}
    {corrected.length>0&&<Note summary={`Corrections by day · ${corrected.length}`}><Paged rows={corrected} size={20} label="Accounting correction pages">{shown=><table className="compact-table" aria-label="Accounting corrections"><thead><tr><th>Day</th><th>Correction</th><th>What</th></tr></thead><tbody>{shown.map(p=><tr key={p.day}><td>{p.day}</td><td>{money(p.correction!)}</td><td>{[...new Set((p.correctionItems??[]).map(i=>i.kind))].join(', ')||'settlement change'}</td></tr>)}</tbody></table>}</Paged></Note>}
    {missing.length>0&&<Row block title="Days without a return" hint="Unknown, not zero: returns, drawdowns and gains spanning them are unavailable."><span className="role-tag unverified">{missing.length} day{missing.length>1?'s':''}</span></Row>}
    {missing.length>0&&<Note summary={`Why · ${missing.length}`}><Paged rows={missing} size={20} label="Days without a return pages">{shown=><ul aria-label="Days without a return">{shown.map(p=><li key={p.day}><b>{p.day}</b> {p.unavailable![0]}{p.unavailable!.length>1?` (+${p.unavailable!.length-1} more)`:''}</li>)}</ul>}</Paged></Note>}
    {pending.length>0&&<Row block title="Returns not yet verified" hint="A U.S. buy of these days is still awaiting settlement; the return is an estimate until it settles, by KIS evidence or after 3 business days."><span className="role-tag unverified">{pending.length} day{pending.length>1?'s':''}</span></Row>}
    {unknown.length>0&&<Row block title="Returns that stay estimates" hint="These days have a U.S. buy whose payment KIS never fully showed, so the split between the markets is not known; the returns stay estimates."><span className="role-tag unverified">{unknown.length} day{unknown.length>1?'s':''}</span></Row>}</>;
}
