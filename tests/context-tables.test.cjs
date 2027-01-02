// Review size Part B, commit 2 (2027-01-01): lists of like rows in a Claude review's first request are written as tables.
// Made-up accounts only (fixtures/review-account.cjs).
const test=require('node:test'),assert=require('node:assert/strict');const {DatabaseSync}=require('node:sqlite');
const CT=require('../electron/context-tables.cjs'),RC=require('../electron/review-context.cjs'),M=require('../electron/ai-models.cjs'),RI=require('../electron/review-instructions.cjs'),saver=require('../electron/token-saver.cjs'),replay=require('../electron/replay.cjs');
const {AnthropicClient}=require('../electron/anthropic-client.cjs'),{AiClient}=require('../electron/ai-client.cjs'),{adapt}=require('./fixtures/claude-flat.cjs'),{account,sorted,SIZES}=require('./fixtures/review-account.cjs');
const CP=require('../electron/context-pages.cjs'),TABLED='written as a table, nothing left out';
const CLAUDE={openaiModel:'claude-opus-5-6',reasoningEffort:'medium'},GPT={openaiModel:'gpt-6-sol',reasoningEffort:'medium'};
const shaped=(c,model=CLAUDE,over={})=>RC.shape(c,{limit:M.reviewByteLimit({},model),refuse:M.reviewRefusalLimit({},model),keep:M.contextKeep(model),tables:M.contextTables(model),...over});
// Compared as sent: JSON writes -0 as 0 and leaves an undefined field out.
const same=(a,b,why)=>assert.deepEqual(sorted(json(a)),sorted(json(b)),why);
const json=v=>JSON.parse(JSON.stringify(v));

test('a table gives back exactly its rows: missing, null, zero, false, nested, equal and wide rows',()=>{
  const rows=Array.from({length:6},(_,i)=>({symbol:'99000'+i,market:'KR',zero:0,...(i%2?{gone:null}:{}),...(i%3?{flag:false}:{}),sell:{netCash:i,tax:{status:i?'estimated':'incomplete',list:i?[]:['date']}},...(i===1?{trail:{high:5,at:{day:1}}}:{})}));
  const t=CT.table(rows,'symbol');assert.ok(CT.isTable(t));assert.equal(t.columns[0],'symbol');assert.deepEqual(t.same,{market:'KR',zero:0});
  assert.ok(t.columns.includes('sell.netCash')&&t.columns.includes('sell.tax.status'));assert.ok(t.columns.includes('trail'),'an object few rows have stays whole');
  assert.equal(t.rows[0][t.columns.indexOf('gone')],'-');assert.equal(t.rows[1][t.columns.indexOf('gone')],null);assert.deepEqual(CT.untable(t,'symbol'),rows);
  const wide=Array.from({length:5},(_,i)=>({symbol:'99000'+i,...Object.fromEntries(Array.from({length:23},(_,k)=>['field'+k,i*k+1]))})),w=CT.table(wide,'symbol');
  assert.ok(w.tables.length>1);for(const p of w.tables){assert.ok(p.columns.length<=CT.MAX_COLUMNS);assert.equal(p.columns[0],'symbol');assert.deepEqual(p.rows.map(r=>r[0]),wide.map(r=>r.symbol));}
  assert.deepEqual(CT.untable(w,'symbol'),wide);
});
test('random rows: whatever is written as a table reads back the same, and the rest stays a list',()=>{
  let seed=11,tables=0;const rnd=n=>(seed=(seed*1103515245+12345)&0x7fffffff)%n,value=d=>[()=>rnd(50),()=>-rnd(9)/8,()=>'t"\\'+rnd(4),()=>null,()=>false,()=>[],()=>[rnd(3),{a:1}],()=>({}),()=>'한글',()=>d?{x:value(d-1),y:value(d-1)}:1,()=>rnd(40)?0:'-'][rnd(11)]();
  for(let n=0;n<3000;n++){const names=Array.from({length:1+rnd(14)},(_,i)=>rnd(60)?'f'+i:'f.'+i),rows=Array.from({length:1+rnd(9)},(_,i)=>{const r={symbol:rnd(30)?'S'+i:'S0'};for(const k of names)if(rnd(4))r[k]=value(2);return r;});
    const t=CT.table(rows,'symbol');if(Array.isArray(t)){assert.equal(t,rows);continue;}tables++;same(CT.untable(json(t),'symbol'),rows);assert.ok(RC.bytes(t)<RC.bytes(rows));}
  assert.ok(tables>800,String(tables));
});
test('a list a table could not give back stays a list: the mark as a value, a dotted name, no key, wide rows with one key twice, under 3 rows',()=>{
  const base=i=>({symbol:'S'+i,longFieldName:i,otherFieldName:i});const list=f=>Array.from({length:5},(_,i)=>f(base(i),i));
  for(const rows of [list((r,i)=>({...r,mark:i?1:'-'})),list(r=>({...r,'a.b':1})),list((r,i)=>i?r:{longFieldName:1}),list((r,i)=>i?r:'text'),list(r=>({...r,symbol:'S',...Object.fromEntries(Array.from({length:12},(_,k)=>['field'+k,Number(r.symbol.slice(1))+k]))})),[base(1),base(2)]])assert.equal(CT.table(rows,'symbol'),rows);
});
test('a broken table is an explicit failure, never a shorter list',()=>{
  const good=json(CT.table(Array.from({length:4},(_,i)=>({symbol:'S'+i,price:i,name:'n'+i})),'symbol'));assert.equal(CT.untable(good,'symbol').length,4);
  const broken=[{...good,rows:[]},{...good,rows:[...good.rows,['S9']]},{...good,rows:[...good.rows,['-',1,'n']]},{...good,rows:[...good.rows,null]},{...good,columns:['price','symbol','name']},{...good,columns:['symbol','price','price']},{...good,more:{rows:3}},{tables:[good]},{tables:[good,{...good,rows:good.rows.slice(1)}]},{tables:[good,{columns:['symbol','x'],rows:[...good.rows].reverse().map(r=>[r[0],1])}]}];
  for(const t of broken){assert.throws(()=>CT.untable(t,'symbol'),/CONTEXT_TABLE_INVALID/,JSON.stringify(t));assert.throws(()=>RC.shownSymbols({universe:t}),e=>e.message==='VALIDATION_STATE_INVALID');}
});
test('at 20/50/30, 30/60/40 and 50/100/80 the tables lose nothing and every armed order, quote, stock and holding is in the request',()=>{
  for(const z of SIZES){const c=saver.compact(account(...z)),s=shaped(c),back=RC.untabled(s.context),kinds=s.steps.filter(x=>x.kind===TABLED).map(x=>x.section);
    assert.deepEqual(kinds,CT.STEPS);assert.ok(CT.isTable(s.context.quotes)&&CT.isTable(s.context.universe)&&CT.isTable(s.context.agentDesk.conditionalOrders.armed));
    for(const k of ['quotes','universe','positions','orders','performance'])same(back[k],c[k],k);same(back.agentDesk.conditionalOrders,c.agentDesk.conditionalOrders);
    // Nothing is lost by the table step itself: with room for the tables alone, every section reads back as it was.
    const only=shaped(c,CLAUDE,{limit:1e9,target:0});for(const k of CT.STEPS)same(CT.plainSection(k,CT.tabled(k,c[k])),c[k],k);assert.ok(only.fits);
    same(back.tradingCosts.markets.map(m=>m.heldSale),c.tradingCosts.markets.map(m=>m.heldSale));
    assert.deepEqual(RC.shownSymbols(s.context),c.universe.map(x=>x.symbol));assert.equal(back.agentDesk.conditionalOrders.armed.length,z[2]);
    assert.ok(s.report.wireBytes<shaped(c,CLAUDE,{tables:false}).report.wireBytes*.85,z.join('/'));
    assert.ok(s.mandatoryBytes>=RC.bytes(s.context.agentDesk.conditionalOrders),'armed orders count as part of what is always sent');}
});
test('a request within its target keeps every byte, and without tables the shaping is as before',()=>{
  const small=saver.compact(account(4,8,3)),a=shaped(small),b=shaped(small,CLAUDE,{tables:false});assert.equal(JSON.stringify(a.context),JSON.stringify(b.context));assert.equal(a.steps.some(s=>s.kind===TABLED),false);assert.equal(RC.untabled(small),small,'nothing to read back: the same object');
  const big=saver.compact(account(20,50,30)),g=shaped(big,GPT);assert.equal(M.contextTables(GPT),false);assert.equal(g.steps.some(s=>s.kind===TABLED),false);assert.equal(RC.untabled(g.context),g.context);
});
const answer=symbol=>({action:'Sell',symbol,quantity:1,credit:'none',loanDate:'',explanation:'Made-up sale.'});
async function ask(kind,context,decision,options={}){let sent=null;const text=JSON.stringify(decision),model=kind==='claude'?CLAUDE:GPT;
  const fetch=async(url,init)=>{sent=JSON.parse(init.body);const body=kind==='claude'?adapt({id:'m',type:'message',role:'assistant',model:model.openaiModel,content:[{type:'text',text}],stop_reason:'end_turn',stop_details:null,usage:{input_tokens:1,output_tokens:1},input_transformations:[]},sent):{id:'r',status:'completed',model:model.openaiModel,output:[{type:'message',content:[{type:'output_text',text}]}],usage:{input_tokens:1,output_tokens:1}};
    return new Response(JSON.stringify(body),{status:200,headers:{'content-type':'application/json'}});};
  const r=await (kind==='claude'?new AnthropicClient('sk-ant-api03-'+'k'.repeat(40),fetch):new AiClient('fixture_key_123',fetch)).decide(context,{...model,...options}).then(x=>({decision:x.decision}),e=>({error:e}));return {...r,sent};}
test('Claude: the tables are sent as shaped, with the text that explains them; every stock shown is accepted and no other',async()=>{
  const c=saver.compact(account(20,50,30)),s=shaped(c).context,validation={positionMemory:null,quotes:c.quotes};
  for(const symbol of c.universe.map(x=>x.symbol)){const r=await ask('claude',s,answer(symbol),{validation});assert.equal(r.decision?.symbol,symbol,symbol+' '+r.error?.message+JSON.stringify(r.error?.detail));}
  for(const symbol of ['990999','symbol','-','NASD:Z1','']){const r=await ask('claude',s,answer(symbol),{validation});assert.equal(r.error?.message,'INVALID_AI_RESPONSE',symbol);assert.match(r.error.detail.rule,/outside this review's tradable list \(50 symbols\)/);}
  const r=await ask('claude',s,answer('990001'),{research:true}),rows=await ask('claude',RC.untabled(s),answer('990001'),{research:true});
  assert.equal(r.sent.messages[0].content[0].text,JSON.stringify(s),'byte for byte what shape measured');assert.ok(r.sent.system[0].text.endsWith(RI.TABLES_TEXT));
  // Everything but the context is the same as for the rows: the text, its parts, the tools and the answer form.
  assert.deepEqual({...r.sent,messages:0},{...rows.sent,messages:0});
  const small=await ask('claude',saver.compact(account(4,8,3)),answer('990001'),{research:true});assert.equal(small.sent.system[0].text,r.sent.system[0].text,'the text does not depend on whether a table is used');
  assert.match(RI.TABLES_TEXT,/for texts, the records that have any/);assert.match(RI.TABLES_TEXT,/discovery\.watchlist and tradingCosts keep their own order/);for(const k of ['columns','same','tables','"-"','sharedNote'])assert.ok(RI.TABLES_TEXT.includes(k),k);
});
test('a stored Claude context replayed on an OpenAI model is sent with its rows and no tables text',async()=>{
  const s=shaped(saver.compact(account(8,16,12)),CLAUDE,{limit:20000}).context;assert.ok(CT.isTable(s.universe));const r=await ask('openai',s,answer('990001'),{validation:{positionMemory:null}});
  assert.equal(r.decision?.symbol,'990001',r.error?.message+JSON.stringify(r.error?.detail));same(JSON.parse(r.sent.input[0].content),RC.untabled(s));assert.ok(!r.sent.instructions.includes(RI.TABLES_TEXT));
});
test('replays keep reviews stored with tables and record the text each side was sent',()=>{
  const s=shaped(saver.compact(account(20,50,30))).context,store={context:id=>id==='bad'?{...s,universe:{columns:['x'],rows:[['1']]}}:s};
  const list=replay.candidates({reviews:['a','bad'].map(id=>({id,timestamp:1798700000000,provider:'ai'})),store,events:[],limit:5});assert.deepEqual(list.map(x=>x.review.id),['a']);
  const t=replay.textOf(list[0],{model:GPT},CLAUDE).instructions;assert.match(t.baseline.version,/ tables$/);assert.doesNotMatch(t.variant.version,/tables/);assert.ok(t.baseline.parts.includes('scout-plan'));
});
test('the Claude dry run: tables are sent, while its tools read rows, and the record says which text it proved',async()=>{
  const {Automation}=require('../electron/automation.cjs'),{PaperEngine}=require('../electron/paper-engine.cjs');const db=new DatabaseSync(':memory:'),sent=[];let desk=null;
  const provider={request:async(op,payload)=>{sent.push(payload);return {decision:{action:'Hold',symbol:'',quantity:0,credit:'none',loanDate:'',explanation:'Hold.'},usage:{inputTokens:10,outputTokens:2},provider:'ai',model:CLAUDE.openaiModel,answerForm:'enforced'};}};
  const a=new Automation(db,new PaperEngine(db,[{symbol:'990001',price:100,name:'F'}],()=>[]),provider,()=>{});a.providerStatus={aiConnected:true,openaiConnected:true,anthropicConnected:true};a.evidence={get:async()=>({})};
  a.configure({scope:'kis',provider:'openai',shareKisWithOpenAI:true,shareKisWithAnthropic:true,openaiModel:'gpt-6-sol',reasoningEffort:'medium',anthropicUnlimitedCalls:true,anthropicUnlimitedBudget:true});
  a.live={identity:()=>'acct',context:async()=>({}),getState:()=>({})};a.accountTag=()=>({key:'acct',label:'KIS live'});const context=account(20,50,30);a.assembleReviewContext=async()=>({context});const real=a.deskActions.bind(a);a.deskActions=(scope,c,...rest)=>{desk=c;return real(scope,c,...rest);};
  await a.dryRun('review',{model:CLAUDE});const row=JSON.parse(db.prepare('SELECT payload FROM dry_runs').get().payload);
  assert.ok(CT.isTable(sent[0].context.quotes)&&CT.isTable(sent[0].context.universe));assert.ok(Array.isArray(desk.universe)&&Array.isArray(desk.quotes)&&desk.universe.length===50);
  assert.match(row.review.instructions.version,/ tables$/);assert.ok(row.review.size.steps.some(x=>x.kind===TABLED));
  // A smaller account for OpenAI, which fits its limit: a request is sent.
  const fits=account(8,16,8);a.assembleReviewContext=async()=>({context:fits});sent.length=0;await a.dryRun('review',{model:GPT});
  assert.ok(sent.length>=1,'a request was sent');for(const p of sent){assert.equal(p.context.universe.length,16);assert.equal(RC.untabled(p.context),p.context,'OpenAI: no tables');}
});
test('a review on Claude records the tables text that was sent, also when the reply names a dated model id',async()=>{
  const {Automation}=require('../electron/automation.cjs'),{PaperEngine}=require('../electron/paper-engine.cjs');
  for(const [model,reply,want] of [[CLAUDE.openaiModel,CLAUDE.openaiModel,true],[CLAUDE.openaiModel,CLAUDE.openaiModel+'-20261221',true],[GPT.openaiModel,GPT.openaiModel,false]]){
    const db=new DatabaseSync(':memory:');const paper=new PaperEngine(db,[{symbol:'990001',name:'F',price:50000}],()=>[{symbol:'990001',price:50000,sequence:1,timestamp:Date.now(),volume:10,stale:false}]);let asked=0;
    const a=new Automation(db,paper,{request:async()=>{asked++;return {provider:'openai',vendor:model===GPT.openaiModel?'openai':'anthropic',model:reply,decision:{action:'Hold',symbol:'',quantity:0,explanation:'x'}};}},()=>{});
    a.providerStatus={aiConnected:true,openaiConnected:true,anthropicConnected:true};a.notify=()=>{};a.claudeTradingRefusal=()=>null;a.reviewDryRunMissing=()=>false;a.config={...a.config,provider:'openai',openaiModel:model,reasoningEffort:'medium',skipUnchanged:false,anthropicUnlimitedCalls:true,anthropicUnlimitedBudget:true};
    try{await a.review('User request');assert.equal(asked,1);const r=JSON.parse(db.prepare('SELECT payload FROM reviews').get().payload);assert.equal(r.model,reply);assert.equal(/ tables$/.test(r.instructions.version),want,reply);}finally{db.close();}}
});
test('the tables text is part of every Claude version and fingerprint; the others are unchanged',()=>{
  const ctx={environment:'kis',extendedSessions:[]};assert.deepEqual([{},{orders:true},{short:true},{orders:true,short:true}].map(o=>RI.fingerprint(undefined,{...o,tables:true})),['ce67c27a744c2dd4','22fc170848593fe4','303e9b09dec9340b','7230a83f00bfec6d']);
  assert.equal(RI.fingerprint(),'1004c642ceabd60d');assert.equal(RI.record(ctx).version,RI.INSTRUCTIONS_VERSION);assert.deepEqual(RI.record(ctx,undefined,{tables:true}),{version:RI.INSTRUCTIONS_VERSION+' tables',fingerprint:'ce67c27a744c2dd4',parts:[]});
});
test('tables come before anything is shortened: a request they bring within the target loses nothing',()=>{
  const c=saver.compact(account(14,30,18)),s=shaped(c);assert.ok(s.steps.length);assert.deepEqual([...new Set(s.steps.map(x=>x.kind))],[TABLED]);same(RC.untabled(s.context),c);assert.equal('detailAvailable' in s.context,false);
});
test('one market short, the other long: the short list stays rows beside the table, and both read back',()=>{
  const long=Array.from({length:20},(_,i)=>({symbol:'NASD:Z'+(100+i),quantity:i,netCash:i*3,incomeTax:{status:'estimated'}})),short=[{symbol:'990001',quantity:1,netCash:5,incomeTax:{status:'incomplete'}},{symbol:'990002',quantity:2,netCash:6,incomeTax:{status:'estimated'}}];
  const value={markets:[{market:'KR',heldSale:short},{market:'US',heldSale:long}]},t=CT.tabled('tradingCosts',value);assert.deepEqual(t.markets[0].heldSale,short);assert.ok(CT.isTable(t.markets[1].heldSale));assert.deepEqual(CT.plainSection('tradingCosts',t),value);
});
test('a symbol twice keeps both rows, and a row named by the mark keeps the list as it is',()=>{
  const rows=['A','A','B','C'].map((symbol,i)=>({symbol,price:i,currency:'USD',market:'US'})),t=CT.table(rows,'symbol');assert.ok(CT.isTable(t));assert.deepEqual(CT.untable(t,'symbol'),rows);assert.deepEqual(RC.shownSymbols({universe:t}),RC.shownSymbols({universe:rows}));
  const dash=rows.map((r,i)=>i?r:{...r,symbol:'-'});assert.equal(CT.table(dash,'symbol'),dash);
});
const readAll=(detail,read,total)=>{const got=[];let from=read.from;for(let n=0;n<200;n++){const r=RC.detailPart(detail,{section:read.section,part:read.part,from},8000);assert.ok(Array.isArray(r.data),JSON.stringify(r).slice(0,200));got.push(...r.data);if(r.last||r.complete)break;from=r.next.from;}return got;};
test('50/100/80 is sent, with first pages: what was left out is named, counted and read in order, each record once',()=>{
  for(const z of [[30,60,40],[50,100,80]]){const c=saver.compact(account(...z)),s=shaped(c),x=s.context,held=z[0];assert.equal(s.fits,true,z.join('/'));
    const mem=x.positionMemory,facts=CT.untable(mem.facts,'symbol');assert.equal(facts.length,held);assert.deepEqual(facts.map(r=>r.symbol).sort(),c.positionMemory.map(r=>r.symbol).sort());
    for(const r of facts){const o=c.positionMemory.find(y=>y.symbol===r.symbol).lastEntry;for(const k of ['decisionId','decidedAt','filledAt','filled','fillPrice','stopPrice','targetPrice'])assert.equal(r.lastEntry[k],o[k],k);assert.equal('rationale' in r.lastEntry,false);}
    const pages=[[mem,mem.texts,mem.more],[x.agentDesk,x.agentDesk.notes,x.agentDesk.more]];for(const [k,at] of [['scoutPlan','texts'],['planGap','targets'],['positionSizing','rows']])if(x[k]?.more)pages.push([x[k],CT.isTable(x[k][at])?CT.untable(x[k][at],'symbol'):x[k][at],x[k].more]);
    assert.ok(pages.length>=(held===50?5:2));
    for(const [,shown,more] of pages){assert.equal(shown.length+more.rows,more.of);assert.equal(shown.length,more.read.from);const rest=readAll(s.detail,more.read).slice(0,more.rows);assert.deepEqual(rest.map(r=>r.symbol),more.symbols);assert.equal(new Set([...shown,...rest].map(r=>r.symbol)).size,more.of);assert.ok(x.detailAvailable.includes(more.read.section));}
    assert.equal(mem.more.of,c.positionMemory.filter(r=>r.lastEntry.rationale).length);if(held===50){assert.equal(x.scoutPlan.more.of,c.scoutPlan.targets.filter(r=>r.thesis).length);assert.ok(x.scoutPlan.more.of<held,'targets without a thesis are not counted');}
    // Read back whole, as the review held it before anything was shortened.
    const first=readAll(s.detail,mem.more.read)[0];same(first,c.positionMemory.find(r=>r.symbol===first.symbol));
    if(held===50){assert.ok(CT.untable(x.scoutPlan.targets,'symbol').length===held,'every target, role and weight stays');
      const costs=x.tradingCosts.markets;assert.ok(costs.every(m=>m.more));for(const [i,m] of costs.entries()){const shown=CT.isTable(m.oneShare)?CT.untable(m.oneShare,'symbol'):m.oneShare,rest=readAll(s.detail,m.more.read);assert.deepEqual(rest.map(r=>r.symbol),m.more.symbols);assert.ok(shown.every(r=>c.positions[r.symbol]));same([...shown,...rest].map(r=>r.symbol).sort(),c.tradingCosts.markets[i].oneShare.map(r=>r.symbol).sort());assert.ok(rest.every(r=>'gross' in r.buy),'whole rows');}}
    // Never paged.
    const back=RC.untabled(x);for(const k of ['quotes','universe','positions','orders','markets','cash','userGuidelines','triggerEvidence'])same(back[k],c[k],k);same(back.agentDesk.conditionalOrders,c.agentDesk.conditionalOrders);same(back.tradingCosts.markets.map(m=>m.heldSale),c.tradingCosts.markets.map(m=>m.heldSale));assert.deepEqual(RC.shownSymbols(x),c.universe.map(r=>r.symbol));
    // As the app reads it: a list again, and a record without its texts says so.
    assert.equal(back.positionMemory.length,held);assert.equal(back.positionMemory.filter(r=>r.textsLeftOut).length,mem.more.rows);assert.ok(back.positionMemory.filter(r=>!r.textsLeftOut).every(r=>r.lastEntry.rationale));}
});
test('the first page holds what matters now: triggered, ordered, nearest armed level, just sold, then the largest holdings',()=>{
  const row=s=>({symbol:s,holding:s==='S4'?0:1,lastEntry:{rationale:'r'.repeat(150)},...(s==='S4'?{lastExit:{rationale:'x'.repeat(150)}}:{})});
  const c={quotes:['S1','S2','S3','S5','S6','S7'].map((symbol,i)=>({symbol,price:100*(i+1)})),positions:Object.fromEntries(['S1','S2','S3','S5','S6','S7'].map(s=>[s,{quantity:1}])),triggerEvidence:{symbol:'S3'},orders:[{symbol:'S2'}],
    agentDesk:{conditionalOrders:{armed:[{symbol:'S5',conditions:[{expr:'price("S5")',value:200}]},{symbol:'S1',conditions:[{expr:'price("S1")',value:99}]}]}},positionMemory:['S0','S1','S2','S3','S4','S5','S6','S7'].map(row)};
  assert.deepEqual(['S0','S1','S2','S3','S4','S5','S6','S7'].sort(CP.ranking(c)),['S3','S2','S1','S5','S4','S7','S6','S0']);
  const gap={targets:[1,-9,3].map((gapPct,i)=>({symbol:'S'+i,gapPct,name:'n'.repeat(900)}))},p=CP.page('planGap',gap,gap,CP.ranking(c),0);assert.deepEqual(p.value.targets.map(t=>t.symbol),['S1']);assert.deepEqual(p.value.more,{rows:2,of:3,symbols:['S2','S0'],read:{section:'planGap',part:'targets',from:1}});
  for(const bad of [null,{},{targets:[{symbol:'S0'},null,{symbol:'S1'}]},{targets:[{gapPct:1},{gapPct:2}]}])assert.equal(CP.page('planGap',bad,bad,CP.ranking(c),0),null);
  assert.equal(CP.page('planGap',gap,{targets:[...gap.targets].reverse()},CP.ranking(c),0),null,'never a page whose reading place would point at another record');
});
test('OpenAI requests have no pages at any size',()=>{for(const z of SIZES){const s=shaped(saver.compact(account(...z)),GPT);assert.ok(s.steps.every(x=>!/page|table|one-share/.test(x.kind)));assert.doesNotMatch(JSON.stringify(s.context),/"more":\{"rows"/);}});
test('a review stored with first pages is read by replays as lists, with its position memory whole enough to check a decision',async()=>{
  const s=shaped(saver.compact(account(50,100,80))).context;assert.ok(s.positionMemory.more);const r=await ask('claude',s,{action:'Hold',symbol:'',quantity:0,credit:'none',loanDate:'',explanation:'Made-up hold.'});assert.equal(r.decision?.action,'Hold',r.error?.message+JSON.stringify(r.error?.detail));
  assert.equal(replay.candidates({reviews:[{id:'a',timestamp:1798700000000,provider:'ai'}],store:{context:()=>s},events:[],limit:5}).length,1);
});
test('a request still too large says which limit it met: the whole, or what must always be sent, armed orders included',()=>{
  const c=saver.compact(account(50,100,80)),all=shaped(c),sent=all.report.wireBytes,need=all.mandatoryBytes;assert.ok(RC.bytes(all.context.agentDesk.conditionalOrders)>5000&&need<sent);
  const listed=RC.sizeFailure(all).detail.shortened;assert.equal(new Set(listed).size,listed.length,'each section once');assert.ok(listed.includes('positionMemory')&&!listed.includes('quotes')&&!listed.includes('universe'),'a table is not a shortening');
  const over=shaped(c,CLAUDE,{refuse:sent-1});assert.equal(over.fits,false);assert.equal(RC.sizeFailure(over).message,'CONTEXT_OVER_BUDGET');const tight=shaped(c,CLAUDE,{refuse:need-1});assert.equal(RC.sizeFailure(tight).message,'CONTEXT_MANDATORY_TOO_LARGE');
  assert.match(require('../electron/ai-errors.cjs').messages?.CONTEXT_MANDATORY_TOO_LARGE??'armed orders',/armed orders/);
});
test('the day-replay script reads a review stored with tables as its rows',()=>{
  const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),{execFileSync}=require('node:child_process');const dir=fs.mkdtempSync(path.join(os.tmpdir(),'gate-'));try{
    const c=saver.compact(account(20,50,30)),s=shaped(c).context;assert.ok(CT.isTable(s.quotes));const run=(name,ctx)=>{const file=path.join(dir,name),db=new DatabaseSync(file);db.exec('CREATE TABLE automation_settings(payload TEXT);CREATE TABLE reviews(id TEXT,payload TEXT);CREATE TABLE ai_calls(payload TEXT);CREATE TABLE review_contexts(id TEXT,payload TEXT)');
      db.prepare('INSERT INTO automation_settings VALUES(?)').run(JSON.stringify({scope:'both'}));const at=Date.parse('2026-12-30T03:00:00Z');
      for(const [i,x] of [ctx,ctx].entries()){const y=json(x);if(i){const rows=CT.isTable(y.quotes)?y.quotes.tables?.[0]??y.quotes:null;if(rows)rows.rows[0][rows.columns.indexOf('price')]*=2;else y.quotes[0].price*=2;}db.prepare('INSERT INTO reviews VALUES(?,?)').run('r'+i,JSON.stringify({id:'r'+i,timestamp:at+i*600000,trigger:'Scheduled review',decision:{action:'Hold',symbol:''}}));db.prepare('INSERT INTO review_contexts VALUES(?,?)').run('r'+i,JSON.stringify(y));}
      db.close();return execFileSync(process.execPath,['--no-warnings',path.join(__dirname,'../scripts/replay-review-gate.cjs'),'2026-12-30',file],{encoding:'utf8'});};
    const tables=run('a.sqlite',s),rows=run('b.sqlite',json(RC.untabled(s)));assert.equal(tables,rows);assert.match(rows,/"reviews": 2/);
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
