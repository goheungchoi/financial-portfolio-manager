// Investment P/L tile, sub-line (planner 2026-12-08, "starting value"): names the parts of the sum the tile's figure is
// made of, for the All period: latest value − start value − flows − corrections = P/L (electron/performance.cjs periods).
// The whole account counts deposits and withdrawals; a Korea or U.S. series also counts money moved between the two sides.
export const SIDE_NOTE='Money moved between your Korean and U.S. sides counts here as money in or out, not in the whole-account series.';
export function startLine({kind,start,points,flows,corrections},fmt){
  const point=start?(Array.isArray(points)?points:[]).find(p=>p.day===start):null;
  const f=Number.isFinite(flows)?flows:0;
  const flowPart=kind==='COMBINED'
    ?(f<0?`withdrawals less deposits ${fmt(-f)}`:`deposits less withdrawals ${fmt(f)}`)
    :(f<0?`net money out ${fmt(-f)}`:`net money in ${fmt(f)}`);
  return [point&&Number.isFinite(point.value)?`Started with ${fmt(point.value)} on ${start}`:'',flowPart,corrections?`corrections ${fmt(corrections)}`:''].filter(Boolean).join(' · ');
}
