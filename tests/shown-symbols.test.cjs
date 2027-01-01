// Review size Part B, commit 1 (2027-01-01): a decision may name exactly the stocks shown in the request that was sent.
// Made-up stocks only.
const test=require('node:test'),assert=require('node:assert/strict');
const RC=require('../electron/review-context.cjs'),M=require('../electron/ai-models.cjs'),{AnthropicClient}=require('../electron/anthropic-client.cjs'),{AiClient}=require('../electron/ai-client.cjs'),saver=require('../electron/token-saver.cjs');
const {adapt}=require('./fixtures/claude-flat.cjs');// a nested made-up answer in the enforced Claude form
const sym=i=>i%2?'NASD:Z'+(100+i):String(990001+i);
// held, universe and armed-order counts; one holding, one quote, one watched stock and one armed order are outside the universe.
function account(h,u,a){const all=Array.from({length:u},(_,i)=>sym(i)),note=n=>'made up '.repeat(n);
  return {environment:'kis-combined',currency:'MULTI',cash:1000000,equity:9000000,orders:[],universe:all.map(s=>({symbol:s,name:'Stock '+s,market:s.includes(':')?'US':'KR'})),
    quotes:[...all,'990901'].map(s=>({symbol:s,price:1000,stale:false})),positions:Object.fromEntries([...all.slice(0,h),'990902'].map(s=>[s,{quantity:3,averagePrice:900}])),
    discovery:{enabled:true,watchlist:[{symbol:'990903',reason:note(20)}]},agentDesk:{conditionalOrders:{allowed:true,armed:[...Array.from({length:a},(_,i)=>all[i%h]),'990904'].map((s,i)=>({id:'o'+i,symbol:s,side:'Sell',quantity:1}))}},
    positionMemory:all.slice(0,h).map(s=>({symbol:s,holding:3,lastEntry:{rationale:note(60),filled:3}})),news:Array.from({length:40},(_,i)=>({title:note(30)+i,symbols:[sym(i)]}))};}
const OUTSIDE=['990901','990902','990903','990904','990999',''];
const answer=symbol=>({action:'Sell',symbol,quantity:1,credit:'none',loanDate:'',explanation:'Made-up sale.'});
const MODELS={claude:{openaiModel:'claude-opus-5-6',reasoningEffort:'medium'},openai:{openaiModel:'gpt-6-sol',reasoningEffort:'medium'}};
// One decision through a client: what was sent, and whether the symbol was accepted.
async function ask(kind,context,symbol,options={}){let sent=null;const text=JSON.stringify(answer(symbol));
  const fetch=async(url,init)=>{sent=JSON.parse(init.body);const body=kind==='claude'?adapt({id:'m',type:'message',role:'assistant',model:MODELS.claude.openaiModel,content:[{type:'text',text}],stop_reason:'end_turn',stop_details:null,usage:{input_tokens:1,output_tokens:1},input_transformations:[]},sent)
    :{id:'r',status:'completed',model:MODELS.openai.openaiModel,output:[{type:'message',content:[{type:'output_text',text}]}],usage:{input_tokens:1,output_tokens:1}};
    return new Response(JSON.stringify(body),{status:200,headers:{'content-type':'application/json'}});};
  const client=kind==='claude'?new AnthropicClient('sk-ant-api03-'+'k'.repeat(40),fetch):new AiClient('fixture_key_123',fetch);
  const r=await client.decide(context,{...MODELS[kind],...options}).then(x=>({decision:x.decision}),e=>({error:e}));
  const content=kind==='claude'?sent.messages[0].content:sent.input[0].content;return {...r,shown:JSON.parse(typeof content==='string'?content:content[0].text).universe.map(x=>x.symbol)};}
const shaped=(kind,c)=>RC.shape(saver.compact(c),{limit:M.reviewByteLimit({},MODELS[kind]),refuse:M.reviewRefusalLimit({},MODELS[kind]),keep:M.contextKeep(MODELS[kind])}).context;

test('shaping never drops a stock from the universe, at 20/50/30, 30/60/40 and 50/100/80',()=>{
  for(const kind of ['claude','openai'])for(const z of [[20,50,30],[30,60,40],[50,100,80]]){const c=account(...z),s=shaped(kind,c);
    assert.deepEqual(RC.shownSymbols(s),c.universe.map(x=>x.symbol),kind+' '+z);assert.equal(RC.shownSymbols(s).length,z[1]);}
});
test('both clients accept every stock in the request they sent and refuse every other one, whatever the quotes, holdings, watchlist, armed orders or validation data name',async()=>{
  const c=account(6,12,4),validation={positionMemory:c.positionMemory,quotes:c.quotes};
  for(const kind of ['claude','openai']){const s=shaped(kind,c);
    for(const options of [{},{validation}]){
      for(const symbol of c.universe.map(x=>x.symbol)){const r=await ask(kind,s,symbol,options);assert.ok(r.shown.includes(symbol));assert.equal(r.decision?.symbol,symbol,kind+' '+symbol+': '+r.error?.message+' '+JSON.stringify(r.error?.detail));}
      for(const symbol of OUTSIDE){const r=await ask(kind,s,symbol,options);assert.ok(!r.shown.includes(symbol));assert.equal(r.error?.message,'INVALID_AI_RESPONSE',kind+' '+symbol);assert.match(r.error.detail.rule,/outside this review's tradable list \(12 symbols\)/);}}}
});
test('a stock left out of the request cannot be traded, even when the app knows it',async()=>{
  const c=account(6,12,4),gone=c.universe[3].symbol,validation={positionMemory:c.positionMemory,quotes:c.quotes};
  for(const kind of ['claude','openai']){const s=shaped(kind,c),less={...s,universe:s.universe.filter(x=>x.symbol!==gone)};
    const r=await ask(kind,less,gone,{validation});assert.ok(!r.shown.includes(gone));assert.match(r.error?.detail?.rule??'',/outside this review's tradable list \(11 symbols\)/,kind);}
});
test('a universe that cannot be read is an explicit failure, never an empty list',()=>{
  for(const universe of [undefined,null,{},{rows:[]},'x'])assert.throws(()=>RC.shownSymbols({universe}),e=>e.message==='VALIDATION_STATE_INVALID');
  assert.throws(()=>RC.shownSymbols(null),/VALIDATION_STATE_INVALID/);assert.deepEqual(RC.shownSymbols({universe:[]}),[]);
});
