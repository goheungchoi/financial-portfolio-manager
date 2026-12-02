// Item 8 stage (c): the Scout panel's Plan overview (the user, 2026-12-01: "no setting, but it just shows the scout agent's
// plan."). By time: the scout's own groups, planned beside held, cash and what no group claims apart (shares of the whole
// account, in won). By stock: role, planned share (of the whole account in won; an older plan's of the stock's own market) beside held, group, the scout's current period
// with when it was stated; the period planned at purchase behind More. How it changed over the last runs behind More. The app
// adds up and compares; it never renames, merges or grades the scout's groups.
import type {PlanOverview as Overview} from './RuntimeSettings';

// A share not known or not set shows a dash, as Home's line does ("Cash — of 30%").
const pct=(v:number|string|null|undefined)=>typeof v==='number'?`${v}%`:'—';
const days=(v:number|string|null|undefined)=>typeof v==='number'?`${v} days`:v==null?'not stated':String(v);
// "MM-DD HH:MM" in Korea time, as the Scout panel's other lines.
const kst=(t:string|number|null|undefined)=>{const d=typeof t==='number'?t:Date.parse(String(t??''));if(!Number.isFinite(d))return '—';const k=new Date(d+9*3600000).toISOString();return `${k.slice(5,10)} ${k.slice(11,16)}`;};

export function PlanOverview({overview}:{overview:Overview|null|undefined}){
  if(!overview)return null;const b=overview.block,groups=Array.isArray(b?.groups)?b!.groups:null;
  const change=(c:{symbol:string;field:string;from:number|string|null;to:number|string|null})=>c.field==='period'?`${c.symbol} period ${days(c.from)} → ${days(c.to)}`:`${c.symbol} group ${c.from??'none'} → ${c.to??'none'}`;
  return <section className="plan-overview" aria-label="Plan overview"><h3>Plan overview</h3>
    {groups?<p className="small-line" aria-label="Plan by time">{[...groups.map(g=>`${g.name} ${pct(g.actualPct)} of ${pct(g.plannedPct)}`),b?.cash?`Cash ${pct(b.cash.actualPct)} of ${pct(b.cash.plannedPct)}`:null,b?.notInAGroup?`Not in a group ${pct(b.notInAGroup.actualPct)}`:null].filter(Boolean).join(' · ')}{b?.plannedOver100?' · the scout\'s shares add to more than 100%':''}</p>
      :<p className="muted small-line">The scout did not state holding periods in this plan.</p>}
    {overview.byStock.length>0&&<table className="compact-table" aria-label="Plan by stock"><thead><tr><th>Stock</th><th>Role</th><th>Planned</th><th>Held</th><th>Period</th></tr></thead><tbody>
      {overview.byStock.map(s=><tr key={s.symbol}><td>{s.name||s.symbol}<small> {s.symbol}</small></td><td>{s.role?s.role[0].toUpperCase()+s.role.slice(1):'—'}{s.notRestated?' · not restated':''}</td><td title={s.weightDropped?'Carried from an older plan, whose weight was of its own market':undefined}>{pct(s.plannedPct)}{s.basis==='market'&&s.plannedPct!=null?<small> own market</small>:null}</td><td>{pct(s.heldPct)}</td>
        <td>{typeof s.scoutNow.horizonDays==='number'?`${s.scoutNow.horizonDays} days · stated ${kst(s.scoutNow.statedAt)}`:'not stated'}{s.scoutNow.group&&!['not stated','not set'].includes(s.scoutNow.group)?` · ${s.scoutNow.group}`:''}</td></tr>)}</tbody></table>}
    <details className="inline-help"><summary>More</summary>
      <p className="muted small-line">Shares are of the whole account, in won; a stock marked 'own market' is from an older plan, its planned and held shares of its own market. Days are Korea calendar days.</p>
      {overview.byStock.some(s=>s.atPurchase)&&<ul className="compact-rows" aria-label="Period at purchase">{overview.byStock.filter(s=>s.atPurchase).map(s=><li key={s.symbol}>{s.symbol}: {days(s.atPurchase!.plannedDays)} planned at purchase, held {days(s.atPurchase!.heldDays)}, {typeof s.atPurchase!.daysLeft==='number'?`${s.atPurchase!.daysLeft} days left`:'days left not set'}</li>)}</ul>}
      {overview.changes.length>0&&<><h4>How it changed</h4><ul className="compact-rows" aria-label="How the plan changed">{overview.changes.map(c=><li key={c.at}>{kst(c.at)}: {c.groups?c.groups.map(g=>`${g.name} ${pct(g.plannedPct)}`).join(', '):'no groups stated'}
        {c.added.length?` · added ${c.added.join(', ')}`:''}{c.dropped.length?` · dropped ${c.dropped.join(', ')}`:''}{c.changed.length?` · ${c.changed.map(change).join('; ')}`:''}</li>)}</ul></>}
    </details></section>;}
