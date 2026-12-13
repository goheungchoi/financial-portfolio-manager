import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {nextChange,priceBasis,provisionalFor} from '../src/live-change.mjs';
const require=createRequire(import.meta.url);
test('opening the app: a holding moving from its balance price to a live quote settles silently; later moves still show',()=>{
  // The balance prices a holding at ₩57,900, the live quote a second later at ₩57,400.
  const rows=src=>[{symbol:'990020',priceSource:src}];const at=src=>priceBasis(rows(src),{krLoaded:true,withUS:false});
  let s=nextChange(null,1523470,at('balance'));assert.equal(s.delta,null,'first value');
  s=nextChange(s.state,1521370,at('quote'));assert.equal(s.delta,null,'the ₩2,100 source change is not a red tick');
  s=nextChange(s.state,1521370,at('quote'));assert.equal(s.delta,0);
  s=nextChange(s.state,1519870,at('quote'));assert.equal(s.delta,-1500,'a real later move still shows');
  assert.notEqual(priceBasis(rows('quote'),{krLoaded:true,withUS:false}),priceBasis(rows('quote'),{krLoaded:true,withUS:true}),'a market loading is a new basis');
});
test('holdings are tagged with where their price came from',()=>{
  const {buildKisMarket}=require('../electron/kis-market.cjs');const now=Date.now();
  const state={status:'connected',error:null,snapshot:{environment:'live',timestamp:new Date(now).toISOString(),cash:1,reportedTotal:1,holdings:[{symbol:'990020',name:'H',quantity:3,cost:58700,price:57900},{symbol:'005930',name:'S',quantity:1,cost:1,price:2}]}};
  const m=buildKisMarket(state,new Map([['990020',{price:57400,retrievedAt:now,timestamp:now}]]),now);
  assert.deepEqual(m.snapshot.holdings.map(h=>[h.symbol,h.price,h.priceSource]),[['990020',57400,'quote'],['005930',2,'balance']]);
});
test('the console shows a finished dry run as a dry run, not in progress',async()=>{
  const fs=await import('node:fs');const src=fs.readFileSync(new URL('../src/AiConsole.tsx',import.meta.url),'utf8');
  assert.match(src,/Dry run · inputs checked'\|\|e\.title==='Dry-run review · nothing applied'/);assert.match(src,/dry\?'Dry run'/);
  const auto=fs.readFileSync(new URL('../electron/automation.cjs',import.meta.url),'utf8');assert.match(auto,/'Dry-run review · nothing applied':'Dry run · inputs checked'/,'titles the console matches are the ones dry runs log');
});
test('the console shows standalone notices such as a detected deposit as a Notice, not in progress',async()=>{
  const fs=await import('node:fs');const src=fs.readFileSync(new URL('../src/AiConsole.tsx',import.meta.url),'utf8');
  assert.match(src,/const notice=!dry&&!events\.some\(e=>\['Program','Agent','Context'\]\.includes\(e\.kind\)/);assert.match(src,/notice\?'Notice'/);assert.match(src,/dry\|\|notice\|\|standalone\?'done'/);
});
// Found in live use: the app was restarted while KIS had not yet netted a Korean sale, and the correction that followed
// was shown as a gain. Invented amounts, through the real reading hold and the real totals.
test('a restart during KIS\'s overnight state: the corrected value is a new base, not a move',()=>{
  const {BalanceHold,krCheck}=require('../electron/settlement-check.cjs');const {combinePortfolio}=require('../electron/portfolio-view.cjs');
  const reading=(projected,price=1000,{sale=2000000,purchase=0}={})=>{const raw={dnca_tot_amt:5000000,nxdy_excc_amt:projected,prvs_rcdl_excc_amt:projected,bfdy_buy_amt:purchase,thdt_buy_amt:0,bfdy_sll_amt:sale,thdt_sll_amt:0,bfdy_tlex_amt:0,thdt_tlex_amt:0};const check=krCheck(raw);
    return {accountKey:'a',environment:'live',timestamp:new Date().toISOString(),raw,cash:5000000,settledCash:projected,holdings:[{symbol:'000001',name:'X',quantity:100,price,cost:1000}],...(check?{settlementCheck:check}:{})};};
  let hold=new BalanceHold(),state=null;const seen=[];
  const show=snapshot=>{const r=hold.accept(snapshot);const value=combinePortfolio(r.balance,null,null).totals.KRW;const next=nextChange(state,value,'KR',provisionalFor({KR:r.provisional,US:false}));state=next.state;seen.push([value,r.provisional,next.delta]);};
  show(reading(5000000));show(reading(5000000,1010));show(reading(7000000,1010));show(reading(7000000,1010));show(reading(7000000,1020));
  // The sale's cash is worked out from KIS's own parts (B1), so the value is right at once; still no move until KIS has netted it.
  assert.deepEqual(seen.splice(0),[[7100000,true,null],[7101000,true,null],[7101000,false,null],[7101000,false,0],[7102000,false,1000]]);
  // A purchase KIS had already taken from the deposit: the value was the low end, and the correction is not a move.
  hold=new BalanceHold();state=null;show(reading(5000000,1000,{sale:0,purchase:2000000}));show(reading(5000000,1000,{sale:0}));show(reading(5000000,1010,{sale:0}));
  assert.deepEqual(seen,[[3100000,true,null],[5100000,false,null],[5101000,false,1000]]);
});
test('a value that turns provisional shows no move either way, even at an unchanged value',()=>{
  let s=nextChange({value:100,basis:'b'},80,'b',true);assert.equal(s.delta,null,'into');
  s=nextChange(s.state,85,'b',true);assert.equal(s.delta,null,'within');
  s=nextChange(s.state,85,'b',false);assert.equal(s.delta,null);assert.equal(s.state.provisional,undefined,'the mark ends with the reading');
  s=nextChange(s.state,90,'b',false);assert.equal(s.delta,5,'the next real move shows');
});
test('which totals a provisional reading touches, and every live account total passes it',async()=>{
  assert.deepEqual(['all','KR','US'].map(m=>provisionalFor({KR:true,US:false},m)),[true,true,false]);
  assert.deepEqual(['all','KR','US'].map(m=>provisionalFor({KR:false,US:true},m)),[true,true,true]);
  assert.equal(provisionalFor({KR:false,US:false}),false);assert.equal(provisionalFor(undefined),false,'an older state without the field');
  const fs=await import('node:fs');const read=f=>fs.readFileSync(new URL('../'+f,import.meta.url),'utf8');
  for(const f of ['src/Home.tsx','src/UnifiedPortfolio.tsx','src/LiveTrading.tsx'])for(const tag of read(f).match(/<(?:TickDelta|LiveValue)\b[^>]*>/g))assert.match(tag,/ provisional=/,f+': '+tag);
  assert.match(read('electron/main.cjs'),/provisional:\{KR:Boolean\(kisState\.snapshot\?\.settlementProvisional\),US:Boolean\(usSnapshot\?\.settlementProvisional\)\}/);
});
