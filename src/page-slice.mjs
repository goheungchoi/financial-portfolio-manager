// Paging in the window only (planner 2026-12-10, artifacts/reviews/2026-12-10-pagination): nothing changes in what is read,
// stored or exported, and counts in headings stay the full counts. The pure part of src/Pager.tsx (named apart from it: Windows does not tell pager from Pager).

// The page shown: the one asked for, kept inside the pages there are, so a removal on the last page never leaves an
// empty page. Pages count from 0.
export function pageOf(total,size,page){
  // Infinity asks for the last page (usePage's from 'last').
  const pages=Math.max(1,Math.ceil(Math.max(0,total)/size));const current=Math.min(Math.max(0,page===Number.POSITIVE_INFINITY?pages-1:Math.floor(page)||0),pages-1);
  const start=current*size;return {page:current,pages,start,end:Math.min(start+size,Math.max(0,total))};
}

// "11–20 of 52".
export function rangeText({start,end},total){return `${start+1}–${end} of ${total}`;}

// Deposits & withdrawals: newest first (by day, then by when it was recorded), with the rows that wait for the user's
// Confirm (detected) first, so none hides on a later page. The engine lists them oldest first (by day, then by when each
// was recorded: performance.cjs flows), so this is that list reversed, detected rows moved to the top in the same order.
// Returns a new array.
export function flowOrder(flows){
  const newest=flows.slice().reverse();return [...newest.filter(f=>f.detected),...newest.filter(f=>!f.detected)];
}
