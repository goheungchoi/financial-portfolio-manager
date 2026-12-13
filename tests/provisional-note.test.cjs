'use strict';
// While an account total is built on a reading KIS is still settling, Home, Portfolio and the phone say so in one sentence.
const test=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs'),path=require('node:path');
const ts=require('typescript');const React=require('react');const {renderToStaticMarkup}=require('react-dom/server');
const P=require('../electron/phone-snapshot.cjs'),C=require('../electron/phone-commands.cjs');const root=path.join(__dirname,'..');
const NOTE='KIS is still updating recent trades, so this value may be off for now.';
// A screen with its own helpers (.mjs) real and the parts it does not need here empty. React.useState is given per test.
async function screen(file,react=React){const live=await import('../src/live-change.mjs');
  const js=ts.transpileModule(fs.readFileSync(path.join(root,file),'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX,target:ts.ScriptTarget.ES2022,esModuleInterop:true}}).outputText;
  const stubs={'./live-change.mjs':live,'./pending':{pendingKRW:()=>0},'./useDraftState':{useDraftState:(k,v)=>react.useState(v)},'./LiveValue':{LiveValue:p=>String(p.value),TickDelta:()=>null}};
  const local=n=>stubs[n]??new Proxy({},{get:(_,k)=>k==='__esModule'?true:()=>null});const m={exports:{}};
  new Function('require','module','exports',js)(n=>n==='react'?react:n.startsWith('.')?local(n):require(n),m,m.exports);return m.exports;}
const state=(KR,US,x={})=>({rows:[],cash:{KRW:1000000,USD:0},totals:{KRW:1000000,USD:0,equityKRW:1000000},fx:{usdKRW:1300,source:'x'},timestamps:{KR:'2026-12-10T00:00:00Z',US:'2026-12-10T00:00:00Z'},complete:true,sessions:{KR:false,US:false},warnings:[],provisional:{KR,US},...x});
const count=html=>html.split(NOTE).length-1;
test('Home: the line under the account value only while a reading is provisional, once, and not in the Cash tile',async()=>{const {HomeMetrics}=await screen('src/Home.tsx');const html=s=>renderToStaticMarkup(React.createElement(HomeMetrics,{state:s}));
  assert.equal(count(html(state(false,false))),0);assert.equal(count(html({...state(false,false),provisional:undefined})),0,'an older state without the field');
  for(const s of [state(true,false),state(false,true),state(true,true)]){const h=html(s);assert.equal(count(h),1);const [value,cash]=[h.indexOf(NOTE),h.indexOf('aria-label="Cash"')];assert.ok(value>h.indexOf('aria-label="Combined equity"')&&value<cash,'inside the account value tile');}
  assert.equal(count(html(state(true,false,{totals:{KRW:null,USD:null,equityKRW:null},cash:{KRW:null,USD:null},timestamps:{KR:null,US:null}}))),0,'no value, no line');});
test('Portfolio: the same line under its total, by the market shown',async()=>{
  const html=async(s,market)=>{const react={...React,useState:v=>v===null?[s,()=>{}]:v==='all'?[market,()=>{}]:React.useState(v),useEffect:()=>{}};const {UnifiedPortfolio}=await screen('src/UnifiedPortfolio.tsx',react);return count(renderToStaticMarkup(React.createElement(UnifiedPortfolio,{})));};
  for(const m of ['all','KR','US'])assert.equal(await html(state(false,false),m),0);
  assert.deepEqual([await html(state(true,false),'all'),await html(state(true,false),'KR'),await html(state(true,false),'US')],[1,1,0]);assert.equal(await html(state(false,true),'US'),1);});
test('the phone says it with the value, in the snapshot and in Status, only while provisional',async()=>{
  assert.equal(P.PROVISIONAL_NOTE,NOTE);assert.equal((await import('../src/live-change.mjs')).PROVISIONAL_NOTE,NOTE,'the same words on every screen');
  for(const amounts of [true,false]){const f=x=>P.portfolioFigures({portfolio:{...state(false,false),...x},daily:[{day:'2026-12-09',value:990000}],amounts,today:'2026-12-10'}).fields;
    const plain=f({}),marked=f({provisional:{KR:true,US:false}});assert.ok(!plain.some(x=>x.value.includes(NOTE)));assert.equal(marked[0].value,plain[0].value+'\n'+NOTE);assert.deepEqual(marked.slice(1),plain.slice(1),'nothing else changes');}
  assert.ok(!P.portfolioFigures({portfolio:{totals:{},provisional:{KR:true,US:true}}}).fields[0].value.includes(NOTE),'no value, no line');
  const a={config:{phoneAmounts:true}},line=o=>C.statusText(a,{equity:()=>1000000,...o}).split('\n').find(x=>x.startsWith('Account value'));
  assert.equal(line({}),'Account value: ₩1,000,000.');assert.equal(line({provisional:()=>true}),'Account value: ₩1,000,000. '+NOTE);assert.equal(line({provisional:()=>{throw new Error('x');}}),'Account value: ₩1,000,000.');
  assert.ok(!C.statusText(a,{equity:()=>null,provisional:()=>true}).includes(NOTE));assert.ok(!C.statusText({config:{}},{equity:()=>1,provisional:()=>true}).includes(NOTE),'amounts off');
  assert.match(await C.createExecutor({automation:a,equity:()=>1000000,provisional:()=>true}).run({command:'status'}),/may be off for now/);
  assert.match(fs.readFileSync(path.join(root,'electron/main.cjs'),'utf8'),/provisional:\(\)=>require\('\.\/phone-snapshot\.cjs'\)\.isProvisional\(portfolioState\(\)\)/);});
