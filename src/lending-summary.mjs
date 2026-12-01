// Item 7c, stage L4: the summary line of Short & leverage's "Stocks KIS lends": how many stocks have shares and when the
// list was read, or why there is none. KST times as MM-DD HH:MM.
const kst=t=>{if(!t)return '—';const k=new Date(t+9*3600000).toISOString();return `${k.slice(5,10)} ${k.slice(11,16)}`;};
export function lendingSummary(v){
  if(v.state==='off')return 'Stocks KIS lends · short selling is off';if(v.state==='none')return 'Stocks KIS lends · not read yet';
  const base=`Stocks KIS lends · ${v.withShares} with shares`;
  return v.state==='partial'?`${base}, read only in part`:v.state==='old'?`${base}, not read today (last ${kst(v.listReadAt)})`:`${base}, read ${kst(v.listReadAt)}`;}
export {kst};
