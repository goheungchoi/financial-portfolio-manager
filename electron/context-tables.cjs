// Lists of like rows in a review's first request, written as tables (review size Part B, commit 2, 2027-01-01;
// artifacts/reviews/2027-01-01-review-size-limit). Most bytes of such a list are its field names, repeated on every row.
// A table says them once and keeps every value: {same, columns, rows}, where same holds the fields equal on every row, a
// dotted column is a nested field, and "-" means the row does not have the field. More than MAX_COLUMNS columns become
// {tables: [...]}, each keyed by the same first column. A list is written as a table only when reading the table back gives
// exactly the same rows and it is smaller; otherwise it stays a list. Only the lists named in TABLES are ever tables.
// Rows read back hold the same fields and values, but a row's fields can stand in another order: compare them with
// isDeepStrictEqual, never as JSON text.
// Used on Claude only (ai-models.cjs contextTables), which is told how to read them (review-instructions.cjs TABLES_TEXT).
const {isDeepStrictEqual}=require('node:util');
const NONE='-',MAX_COLUMNS=10;
const bytes=value=>Buffer.byteLength(JSON.stringify(value??null));
const plain=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
// The lists that may be tables, by section: [path in the section, the field that names a row]. '*' is every list entry.
const TABLES={quotes:[['','symbol']],universe:[['','symbol']],
  tradingCosts:[['heldSale','symbol'],['oneShare','symbol'],['markets/*/heldSale','symbol'],['markets/*/oneShare','symbol']],
  agentDesk:[['conditionalOrders/armed','id']],planByTime:[['holdings','symbol'],['focusRows/holdings','symbol']],
  scoutPlan:[['targets','symbol']],reviewWatches:[['','symbol'],['levels','symbol']],
  positionSizing:[['rows','symbol']],planGap:[['targets','symbol']],discovery:[['watchlist','symbol']],positionMemory:[['','symbol'],['facts','symbol']]};
const isTable=v=>plain(v)&&(Array.isArray(v.columns)&&Array.isArray(v.rows)||Array.isArray(v.tables));
// A row as [dotted name, value] pairs. Null when it holds something a table could not give back. A nested object opens into
// columns when most rows have it; one that few rows have (an armed order's trail) stays whole in one column.
function flat(row,open,at=''){const out=[];
  for(const [k,v] of Object.entries(row)){if(k.includes('.')||k==='__proto__'||v===NONE)return null;
    if(plain(v)&&Object.keys(v).length&&(at||open.has(k))){const inner=flat(v,open,at+k+'.');if(!inner)return null;out.push(...inner);}else out.push([at+k,v]);}
  return out;}
function table(list,key){
  if(!Array.isArray(list)||list.length<3)return list;const rows=JSON.parse(JSON.stringify(list));
  if(!rows.every(r=>plain(r)&&typeof r[key]==='string'))return list;
  const count=new Map();for(const r of rows)for(const [k,v] of Object.entries(r))if(plain(v))count.set(k,(count.get(k)??0)+1);
  const open=new Set([...count].filter(([,n])=>n*2>=rows.length).map(([k])=>k)),cells=[];
  for(const r of rows){const pairs=flat(r,open);if(!pairs)return list;cells.push(new Map(pairs));}
  const names=[...new Set(cells.flatMap(m=>[...m.keys()]))],text=(m,c)=>JSON.stringify(m.get(c));
  const equal=names.filter(c=>c!==key&&cells.every(m=>m.has(c)&&text(m,c)===text(cells[0],c))),others=names.filter(c=>c!==key&&!equal.includes(c));
  const same=equal.length?{same:Object.fromEntries(equal.map(c=>[c,cells[0].get(c)]))}:{};
  const part=columns=>({columns,rows:cells.map(m=>columns.map(c=>m.has(c)?m.get(c):NONE))});
  let out;if(others.length<MAX_COLUMNS)out={...same,...part([key,...others])};
  else{if(new Set(rows.map(r=>r[key])).size!==rows.length)return list;
    const parts=[];for(let i=0;i<others.length;i+=MAX_COLUMNS-1)parts.push(part([key,...others.slice(i,i+MAX_COLUMNS-1)]));out={tables:[{...same,...parts[0]},...parts.slice(1)]};}
  let back=null;try{back=untable(out,key);}catch{}
  return isDeepStrictEqual(back,rows)&&bytes(out)<bytes(rows)?out:list;
}
const bad=why=>{throw Object.assign(new Error('CONTEXT_TABLE_INVALID'),{detail:why});};
// The rows a table came from. Anything that is not exactly a table this file writes is an explicit failure, never an
// empty or a partial list.
function untable(value,key){
  if(!isTable(value))bad('not a table');const tables=Array.isArray(value.tables)?value.tables:[value];
  if(Array.isArray(value.tables)&&(value.tables.length<2||Object.keys(value).length!==1))bad('tables');
  const rows=[];
  tables.forEach((t,n)=>{
    if(!plain(t)||!Array.isArray(t.columns)||!Array.isArray(t.rows)||!t.rows.length||Object.keys(t).some(k=>!['same','columns','rows'].includes(k)))bad('table fields');
    const columns=t.columns,fixed=Object.entries(t.same??{}),seen=new Set([...columns,...fixed.map(([k])=>k)]);
    if(columns[0]!==key||!columns.every(c=>typeof c==='string')||seen.size!==columns.length+fixed.length)bad('columns');
    if(n&&t.rows.length!==rows.length)bad('tables of different lengths');
    t.rows.forEach((cells,i)=>{if(!Array.isArray(cells)||cells.length!==columns.length||typeof cells[0]!=='string'||cells[0]===NONE)bad('row');
      if(n&&rows[i][key]!==cells[0])bad('tables about different rows');
      const row=rows[i]??={};const set=(name,v)=>{const path=name.split('.');let at=row;for(const step of path.slice(0,-1)){if(!Object.hasOwn(at,step))at[step]={};at=at[step];if(!plain(at))bad('nested column');}at[path.at(-1)]=v;};
      for(const [k,v] of fixed)set(k,structuredClone(v));columns.forEach((c,j)=>{if(cells[j]!==NONE)set(c,cells[j]);});});});
  return rows;
}
const at=(value,path,fn)=>{if(!path.length)return fn(value);if(value===null||typeof value!=='object')return value;const [step,...rest]=path;
  if(step==='*'){if(!Array.isArray(value))return value;const next=value.map(v=>at(v,rest,fn));return next.every((v,i)=>v===value[i])?value:next;}
  if(Array.isArray(value)||!Object.hasOwn(value,step))return value;const next=at(value[step],rest,fn);return next===value[step]?value:{...value,[step]:next};};
const each=(section,value,fn)=>(TABLES[section]??[]).reduce((v,[path,key])=>at(v,path?path.split('/'):[],x=>fn(x,key)),value);
// performance: the note that stands word for word under several markets is said once, with the markets it is about.
function shareNote(p){if(!plain(p?.history)||Object.hasOwn(p,'sharedNote'))return p;
  const groups=new Map();for(const [m,h] of Object.entries(p.history))if(plain(h)&&typeof h.note==='string'&&h.note.length>200)groups.set(h.note,[...(groups.get(h.note)??[]),m]);
  const found=[...groups].find(([,markets])=>markets.length>1);if(!found)return p;const [note,markets]=found;
  return {...p,history:Object.fromEntries(Object.entries(p.history).map(([m,h])=>markets.includes(m)?[m,(({note:_,...rest})=>rest)(h)]:[m,h])),sharedNote:{markets,note}};}
function unshareNote(p){if(!plain(p?.sharedNote)||!Array.isArray(p.sharedNote.markets)||!plain(p.history))return p;const {sharedNote,...rest}=p;
  return {...rest,history:Object.fromEntries(Object.entries(p.history).map(([m,h])=>[m,sharedNote.markets.includes(m)?{...h,note:sharedNote.note}:h]))};}
// One section written with tables, and back. Both return the value they were given when there is nothing to change.
const tabled=(section,value)=>section==='performance'?shareNote(value):each(section,value,table);
// A paged section (context-pages.cjs) also gets its texts back into its records.
const plainSection=(section,value)=>section==='performance'?unshareNote(value):require('./context-pages.cjs').unpage(section,each(section,value,(v,key)=>isTable(v)?untable(v,key):v));
// The order the sections are written as tables in, once a request is over its target.
const STEPS=['performance','quotes','universe','tradingCosts','agentDesk','planByTime','scoutPlan','reviewWatches','positionSizing','planGap','discovery','positionMemory'];
// A whole context with rows only, for everything in the app that reads one; the same object when it holds no table.
function untabled(context){if(!plain(context))return context;let out=context;
  for(const section of STEPS)if(out[section]!=null){const next=plainSection(section,out[section]);if(next!==out[section])out={...out,[section]:next};}return out;}
module.exports={NONE,MAX_COLUMNS,TABLES,STEPS,isTable,table,untable,tabled,plainSection,untabled,shareNote,unshareNote};
