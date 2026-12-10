import {useEffect,useRef,useState,type ReactNode} from 'react';
import {pageOf,rangeText} from './page-slice.mjs';
// One pager for the app's long tables (planner 2026-12-10): Discover's search results, Deposits & withdrawals, Activity
// orders, and the other tables listed in docs/spec/1-ui.md. Paging is in the window only.

export type PageSlice={page:number;pages:number;start:number;end:number;total:number;setPage(page:number):void};
// The page is clamped when rows disappear and goes back to the first page whenever resetKey changes (a filter, the search
// text, a tab or the account). from 'last' opens, and resets, on the last page instead: for a table kept oldest first whose
// newest rows are the ones to see (Cumulative return data, planner 2026-12-10).
export function usePage(total:number,size:number,resetKey:unknown='',from:'first'|'last'='first'):PageSlice{
  const home=from==='last'?Number.POSITIVE_INFINITY:0;
  const [asked,setAsked]=useState(home);const key=JSON.stringify(resetKey??'');const seen=useRef(key);
  useEffect(()=>{if(seen.current!==key){seen.current=key;setAsked(home);}},[key,home]);
  const at=pageOf(total,size,seen.current===key?asked:home);
  return {...at,total,setPage:(page:number)=>setAsked(pageOf(total,size,page).page)};
}
// Nothing for one page; otherwise "‹ Previous", "11–20 of 52", "Next ›".
export function Pager({slice,label}:{slice:PageSlice;label:string}){
  if(slice.pages<=1)return null;
  return <nav className="pager" aria-label={label}><button disabled={slice.page===0} onClick={()=>slice.setPage(slice.page-1)} aria-label="Previous page">‹ Previous</button><span className="muted">{rangeText(slice,slice.total)}</span><button disabled={slice.page>=slice.pages-1} onClick={()=>slice.setPage(slice.page+1)} aria-label="Next page">Next ›</button></nav>;
}
// A table whose rows are paged, for screens that return early before their hooks would run: children render the rows
// of the page shown, and the pager follows them.
export function Paged<T>({rows,size,resetKey,from,label,children}:{rows:T[];size:number;resetKey?:unknown;from?:'first'|'last';label:string;children:(shown:T[])=>ReactNode}){
  const slice=usePage(rows.length,size,resetKey,from);return <>{children(rows.slice(slice.start,slice.end))}<Pager slice={slice} label={label}/></>;
}
