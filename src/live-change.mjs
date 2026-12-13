// Whether a new value is a change to show (tick color, delta) or a settling of where the value comes from. basis names
// the value's sources (for example each holding priced from the account balance or from a live quote); when it changes,
// the value moves to the new source silently, so loading never looks like a market move.
// provisional: the value is built on a KIS reading taken while KIS moves a settlement (settlement-check.cjs), which can be
// off by a whole trade. No move is shown into, within or out of such values: the first consistent one is the new base.
export function nextChange(previous,value,basis='',provisional=false){
  if(provisional||previous?.provisional)return {state:{value,basis,...(provisional?{provisional:true}:{})},delta:null};
  if(previous==null||basis!==previous.basis)return {state:{value,basis},delta:null};
  if(value===previous.value)return {state:previous,delta:0};
  return {state:{value,basis},delta:value-previous.value};
}
// Whether a market's total is built on a provisional reading (state.provisional, electron/main.cjs). The U.S. total uses
// the U.S. reading only; the Korean one also deducts KRW the U.S. reading reports, so it and the sum use both.
export function provisionalFor(provisional,market='all'){return Boolean(provisional&&(provisional.US||market!=='US'&&provisional.KR));}
// The line under a total built on a provisional reading (Home, Portfolio); the phone uses the same words
// (PROVISIONAL_NOTE, electron/phone-snapshot.cjs).
export const PROVISIONAL_NOTE='KIS is still updating recent trades, so this value may be off for now.';
// The source basis for the Home totals: which markets are included and how each holding is priced.
export function priceBasis(rows,{krLoaded,withUS}){
  return `${krLoaded?'KR':''}${withUS?'+US':''}|`+rows.map(r=>`${r.symbol}:${r.priceSource??''}`).sort().join(',');
}
