'use strict';
// B3 (artifacts/reviews/2026-12-14-value-step/design-b.md; found in live use): while KIS settles last night's Korean trades
// an order's limits are measured on the figure worked out from KIS's own parts, not on its total as read, which a purchase
// not yet netted leaves too high by the whole trade. A closing order is never held to a lower figure than before. The real
// engine, ledger and product rules on the mock broker; invented figures: cash 10,000,000, stock 700,000, a trade of 5,000,000.
const test=require('node:test'),assert=require('node:assert/strict');
const {MockKis}=require('./helpers/mock-kis.cjs'),{appHarness}=require('./helpers/app-harness.cjs'),SC=require('../electron/settlement-check.cjs'),{marketValue}=require('../electron/valuation.cjs');
const X='005930',Y='000660',TRADE=5000000,RAW=10700000,LOW=5700000,SALE=15700000;
function rig({kind='buy',limits={},extra={},parts={}}={}){const m=new MockKis({kr:{cash:10000000,holdings:[{symbol:X,quantity:10,price:70000}]},prices:{[X]:70000,[Y]:10000}}),st={kind},real=m.balance.bind(m);
  m.balance=k=>{const b=real(k);if(k!=='KR'||!st.kind)return b;const raw={dnca_tot_amt:b.cash,nxdy_excc_amt:b.cash,prvs_rcdl_excc_amt:b.cash,bfdy_buy_amt:st.kind==='buy'?TRADE:0,thdt_buy_amt:0,bfdy_sll_amt:st.kind==='sale'?TRADE:0,thdt_sll_amt:0,bfdy_tlex_amt:0,thdt_tlex_amt:0,...parts};return {...b,...extra,raw,settlementCheck:SC.krCheck(raw)};};
  const h=appHarness({mock:m}),e=h.kr;h.ledger.krHold=b=>SC.holdCash({raw:b.raw,account:b.accountKey});e.netEquityOf=s=>marketValue('KR',{korea:s});e.balanceHold=new SC.BalanceHold();h.refresh();h.enable(limits);
  // The reading main.cjs keeps: the accepted one (useKr). A Start in this state opens the day, so orders can be sent.
  const accept=()=>{h.state.kr=e.balanceHold.accept(h.state.kr).balance;};accept();const refresh=h.refresh;h.refresh=()=>{refresh();accept();return h.state;};
  return {h,e,m,st,buy:(q,o)=>send(h,Y,'Buy',q,10000,o),sell:(q,o)=>send(h,X,'Sell',q,70000,o)};}
// An order proposed on the reading in use and sent on KIS's fresh one.
async function send(h,symbol,side,quantity,limitPrice,{automatic=false}={}){const e=h.kr;h.refresh();let o;try{o=e.propose({symbol,side,quantity,limitPrice});}catch(x){return 'propose: '+x.message;}
  try{const r=automatic?await e.autoSubmit(o.id):await e.submit(o.id,'PLACE MOCK ORDER');return r.status;}catch(x){return x.message;}}
const extended=r=>{const real=r.e.broker.request;r.e.broker.request=async(op,p)=>{const x=await real.call(r.e.broker,op,p);return op==='prepare-order'?{...x,session:{id:'pre',regular:false,approval:false}}:x;};return r;};
const leveraged=(r,pct)=>{r.h.exposure.classify=s=>({kind:s===Y?'leveraged':'standard',source:'t',multiple:2});const real=r.h.exposure.policy.bind(r.h.exposure);r.h.exposure.policy=a=>({...real(a),leveragedEtps:{enabled:true,auto:true,singleStock:true,maxPctOfEquity:pct}});return r;};

test('the company share at the send: an un-netted purchase no longer raises it; after a sale it stays on KIS\'s own lower total; settled: as before',async()=>{
  const limits={maxCompanyPct:10};// 10% of 5,700,000 is 57 shares, of 10,700,000 (KIS's total, right or too low by a sale) is 107
  for(const automatic of [false,true]){
    assert.equal(await rig({limits}).buy(57,{automatic}),'Accepted');assert.equal(await rig({limits}).buy(58,{automatic}),'CONCENTRATION_LIMIT');
    assert.equal(await rig({kind:'sale',limits}).buy(107,{automatic}),'Accepted');assert.equal(await rig({kind:'sale',limits}).buy(108,{automatic}),'CONCENTRATION_LIMIT');
    assert.equal(await rig({kind:null,limits}).buy(107,{automatic}),'Accepted');assert.equal(await rig({kind:null,limits}).buy(108,{automatic}),'CONCENTRATION_LIMIT');}
});
test('the figure could not be worked out (a fee missing): KIS\'s total less the purchase it has not netted; a listed sale: as read',async()=>{
  const limits={maxCompanyPct:10},parts={bfdy_tlex_amt:undefined};
  assert.equal(await rig({limits,parts}).buy(57),'Accepted');assert.equal(await rig({limits,parts}).buy(58),'CONCENTRATION_LIMIT');
  assert.equal(await rig({kind:'sale',limits,parts}).buy(107),'Accepted');assert.equal(await rig({kind:'sale',limits,parts}).buy(108),'CONCENTRATION_LIMIT');
});
test('the extended-session limit: a buy on the low end; a sale never on less than the total as read, so a stop is not refused by this',async()=>{
  assert.equal(await extended(rig()).buy(28),'Accepted');assert.equal(await extended(rig()).buy(29),'EXTENDED_SIZE_LIMIT');// 5% of 5,700,000 is 285,000
  assert.equal(await extended(rig()).sell(7,{automatic:true}),'Accepted');assert.equal(await extended(rig()).sell(8),'EXTENDED_SIZE_LIMIT');// 5% of 10,700,000 is 535,000
  assert.equal(await extended(rig({parts:{bfdy_tlex_amt:undefined}})).sell(7),'Accepted');assert.equal(await extended(rig({kind:'sale'})).sell(10),'Accepted','785,000');
});
test('the leveraged-product limit, at the proposal and at the send',async()=>{
  assert.equal(await leveraged(rig(),10).buy(57),'Accepted');assert.equal(await leveraged(rig(),10).buy(58),'propose: LEVERAGED_EXPOSURE_LIMIT');
  // Proposed on a reading KIS had settled, sent on one it has not.
  const r=leveraged(rig({kind:null}),10);r.h.refresh();const o=r.e.propose({symbol:Y,side:'Buy',quantity:58,limitPrice:10000});r.st.kind='buy';await assert.rejects(r.e.submit(o.id,'PLACE MOCK ORDER'),/LEVERAGED_EXPOSURE_LIMIT/);
  // A reading in use whose figure could not be worked out: the proposal takes the purchase off it too.
  assert.equal(await leveraged(rig({parts:{bfdy_tlex_amt:undefined}}),10).buy(58),'propose: LEVERAGED_EXPOSURE_LIMIT');
});
test('a raise of an open buy is held to the same figure',()=>{
  const order={market:'KR',accountKey:'acct',symbol:Y,side:'Buy',id:'P'};
  for(const [parts,name] of [[{},'worked out'],[{bfdy_tlex_amt:undefined},'not worked out']]){const r=rig({limits:{maxCompanyPct:10},parts});assert.equal(r.e.revisionStop({...order,accountKey:r.e.identity()},{price:10000,remaining:57,notional:570000}),null,name);
    assert.equal(r.e.revisionStop({...order,accountKey:r.e.identity()},{price:10000,remaining:58,notional:580000}),'CONCENTRATION_LIMIT',name);}
});
test('credit orders: the margin-loan and short caps at the send and in the approval check read the same figure; the lots read KIS\'s reading',async()=>{
  for(const kind of ['margin-buy','short']){const extra={},r=rig({extra}),seen=[],id='C';r.h.exposure.checkCredit=x=>{seen.push([x.equity,x.balance.reportedTotal]);return {type:'t',requiresApproval:false};};r.e.creditApproved=()=>true;r.e.shortsOnFor=()=>true;
    extra.environment='live';r.h.refresh();const real=r.e.broker.request;r.e.broker.request=(op,p)=>real.call(r.e.broker,op,op==='prepare-order'?{...p,command:{...p.command,credit:undefined}}:p);r.e.loanDatePlan=()=>null;r.e.save({id,market:'KR',currency:'KRW',accountKey:r.e.identity(),environment:r.h.state.kr.environment,status:'Ready',symbol:kind==='short'?X:Y,side:kind==='short'?'Sell':'Buy',quantity:1,limitPrice:kind==='short'?70000:10000,notional:10000,createdAt:Date.now(),expiresAt:Date.now()+60000,day:r.e.day(),filled:0,credit:{kind,type:'t',loanDate:null}});
    const CP=require('../electron/credit-paths.cjs'),path=CP.pathStatus;CP.pathStatus=()=>({executable:true,automatic:true});try{await r.e.submit(id,'PLACE LIVE ORDER').catch(x=>{r.why=x.stack;});}finally{CP.pathStatus=path;}
    assert.ok(seen.length>=2,kind+' '+seen.length+' '+r.why);for(const [equity] of seen)assert.equal(equity,LOW,kind);assert.equal(seen[0][1],RAW,kind);}
});
test('credit orders at the proposal, and the short cap the review is shown: the same figure when it could not be worked out',()=>{
  const CP=require('../electron/credit-paths.cjs'),path=CP.pathStatus;CP.pathStatus=()=>({executable:true,automatic:true});try{for(const kind of ['margin-buy','short']){const extra={},r=rig({extra,parts:{bfdy_tlex_amt:undefined}}),seen=[];extra.environment='live';r.h.refresh();
    r.h.exposure.checkCredit=x=>{seen.push(x.equity);return {type:'t',requiresApproval:false};};r.e.instrumentOf=()=>({market:'KOSPI',type:'stock'});r.e.shortSession=()=>'regular';
    r.e.propose({symbol:Y,side:kind==='short'?'Sell':'Buy',quantity:1,limitPrice:10000,credit:{kind,loanDate:null}});assert.deepEqual(seen,[LOW],kind);}}finally{CP.pathStatus=path;}
  const r=rig({parts:{bfdy_tlex_amt:undefined}}),R=require('../electron/short-rules.cjs'),use=R.capUse,seen=[];R.capUse=x=>{seen.push(x.value.low);return use(x);};try{r.e.shortFacts({short:{}},{balance:r.h.state.kr,quotes:[]},{short:{coverBeforeDays:5,feePct:1,maxGrossPctOfEquity:10}});}finally{R.capUse=use;}assert.deepEqual(seen,[LOW]);
});
test('an armed buy\'s size cap: the low end, worked out or not; held: the earlier reading; settled: as before',async()=>{
  const run=async(quantity,o={})=>{const r=rig(o);r.e.balanceHold=new SC.BalanceHold();const a=r.h.automation({scope:'kis',conditionalMaxOrderPct:10});a.sessionOpen=()=>true;const real=a.marketQuotes;a.marketQuotes=()=>real();a.placementPrice=async x=>({price:r.m.prices[x.symbol]});
    const set=r.h.arm({symbol:Y,side:'Buy',quantity,purpose:'entry',conditions:[{expr:`price("${Y}")`,op:'>=',value:1}]});assert.equal(set.status,'armed',JSON.stringify(set));const x=await r.h.fire(set.id);return x.status==='submitted'?'submitted':x.outcome;};
  for(const parts of [{},{bfdy_tlex_amt:undefined}]){assert.equal(await run(57,{parts}),'submitted');assert.match(await run(58,{parts}),parts.bfdy_tlex_amt===undefined&&'bfdy_tlex_amt' in parts?/above 10% of the account value the limits use while KIS is updating last night's trades \(570000\)/:/above 10% of equity \(570000\)/);}
  assert.equal(await run(107,{kind:'sale'}),'submitted');assert.match(await run(108,{kind:'sale'}),/the limits use while KIS.*\(1070000\)/);assert.equal(await run(107,{kind:null}),'submitted');assert.match(await run(108,{kind:null}),/of equity \(1070000\)/);
  const e=rig({kind:null}).e;assert.equal(e.capEquity({equity:5}),5);e.getConnection=()=>({snapshot:{accountKey:'a'},heldReading:{settledCash:9,reportedTotal:20,raw:{dnca_tot_amt:9,nxdy_excc_amt:9,prvs_rcdl_excc_amt:9,bfdy_buy_amt:4,thdt_buy_amt:0,bfdy_sll_amt:0,thdt_sll_amt:0},settlementCheck:{overnight:true}}});assert.equal(e.capEquity({equity:20,equityUncertainty:{reasons:[SC.UNESTIMATED_REASON]}}),16);assert.equal(e.capEquity({equity:50}),50,'the earlier reading standing in: the review\'s equity as it is');assert.equal(e.capEquity({equity:3,equityUncertainty:{reasons:[SC.ESTIMATE_REASON]}}),3);e.getConnection=()=>({snapshot:{settledCash:9,reportedTotal:9}});assert.equal(e.capEquity({equity:20,equityUncertainty:{reasons:[]}}),20);
});
test('a figure of 0 or less refuses a buy, as unavailable: a share of it would let any order through; a sale is not refused',async()=>{
  const parts={bfdy_buy_amt:20000000,bfdy_tlex_amt:undefined},r=leveraged(rig({limits:{maxCompanyPct:10},parts}),10);assert.equal(await r.buy(1),'propose: RISK_DATA_UNAVAILABLE');assert.equal(await r.sell(1),'Accepted');
  assert.equal(r.e.exposureBase({reportedTotal:-1,settlementProvisional:'x',holdings:[]}),-1,'only a buy is refused');
  const s=rig({kind:null,parts,limits:{maxCompanyPct:10}});s.h.refresh();const o=s.e.propose({symbol:Y,side:'Buy',quantity:1,limitPrice:10000});s.st.kind='buy';await assert.rejects(s.e.submit(o.id,'PLACE MOCK ORDER'),/RISK_DATA_UNAVAILABLE/);
});
test('limitReading: any other reading is handed back as it is; the raw fields, deposit, holdings and the reading itself are not changed',()=>{
  const m=rig().m,raw=m.balance('KR'),copy=JSON.stringify(raw),L=SC.limitReading;
  const o=L(raw),c=L(raw,{closing:true});assert.deepEqual([o.settledCash,o.reportedTotal,c.settledCash,c.reportedTotal],[5000000,LOW,10000000,RAW]);assert.equal(o.raw,raw.raw);assert.equal(o.cash,raw.cash);assert.equal(o.holdings,raw.holdings);assert.equal(JSON.stringify(raw),copy);
  const used=new SC.BalanceHold().accept(raw).balance;assert.deepEqual([L(used).reportedTotal,L(used,{closing:true}).reportedTotal],[LOW,RAW],'the same from the accepted reading');assert.deepEqual(marketValue('KR',{korea:L(used,{closing:true})}).low,RAW);
  assert.ok(L({...raw,reportedTotal:RAW+50},{closing:true}).reportedTotal>=RAW+50,'never below KIS\'s own total');
  const loan={...raw,loanTotal:1,netAssets:RAW-1,grossTotal:RAW};assert.deepEqual([L(loan).reportedTotal,L(loan).settledCash,L(loan).netAssets,L(loan).grossTotal],[LOW,5000000,LOW-1,LOW]);assert.equal(L(loan,{closing:true}),loan);
  const sale=rig({kind:'sale'}).m.balance('KR');assert.deepEqual([L(sale),L(sale,{closing:true}),L(new SC.BalanceHold().accept(sale).balance)].map(x=>[x.settledCash,x.reportedTotal]),[[10000000,RAW],[15000000,SALE],[10000000,RAW]]);assert.equal(L({...sale,settledCash:null}).settledCash,10000000);
  const both=rig({parts:{bfdy_sll_amt:3000000}}).m.balance('KR');assert.deepEqual([L(both),L(both,{closing:true})].map(x=>[x.settledCash,x.reportedTotal]),[[8000000,8700000],[13000000,13700000]],'a purchase and a sale: the low and the high end');
  const settled={settledCash:1,reportedTotal:2};assert.equal(L(settled),settled);assert.equal(L(null),null);
  const us=rig().h.us,b={reportedTotal:5,settlementProvisional:'x',raw:raw.raw,settledCash:9000000};assert.equal(us.limitReading(b,{side:'Buy'}),b,'a U.S. reading is as it was');
});
test('in every state: what an opening order is measured on is never above, and a closing order never below, the reading as read and the accepted one',()=>{
  let seed=5;const X=()=>(seed=(seed*1103515245+12345)%2147483648)/2147483648,n=m=>Math.floor(X()*m),e=rig().e;let states=0;
  for(let i=0;i<4000;i++){const cash=n(2e7),raw={dnca_tot_amt:cash,nxdy_excc_amt:cash,prvs_rcdl_excc_amt:cash,bfdy_buy_amt:X()<.5?n(1e7):0,thdt_buy_amt:0,bfdy_sll_amt:X()<.5?n(1e7):0,thdt_sll_amt:0,bfdy_tlex_amt:X()<.8?n(X()<.1?1e7:20000):undefined,thdt_tlex_amt:X()<.9?0:undefined};
    const q=n(50),price=n(90000)+1,mv=q*(price+n(200)-100),loan=X()<.2?n(1e6)+1:0,b={accountKey:'acct',raw,cash,settledCash:cash,reportedTotal:cash+mv-loan,holdings:q?[{symbol:Y,quantity:q,price,cost:1,marketValue:mv}]:[],...(loan?{loanTotal:loan,netAssets:cash+mv-loan,grossTotal:cash+mv}:{})};const check=SC.krCheck(raw);if(check)b.settlementCheck=check;
    const used=new SC.BalanceHold().accept(b).balance,base=(r,o)=>{try{return e.exposureBase(r,o);}catch(x){return x.message;}};if(!check?.overnight){assert.equal(SC.limitReading(b),b);continue;}states++;
    for(const r of [b,used])for(const [side,credit] of [['Sell',null],['Sell',{kind:'margin-sell'}],['Buy',{kind:'cover'}]]){const c=e.limitReading(r,{side,credit});assert.ok(c.reportedTotal>=r.reportedTotal,i+' '+side);assert.ok(base(c)>=base(r)&&base(c)>=base(b)-1e-6,i+' '+side+' '+base(c)+' '+base(b));}
    for(const r of [b,used])for(const [side,credit] of [['Buy',null],['Buy',{kind:'margin-buy'}],['Sell',{kind:'short'}]]){const o=e.limitReading(r,{side,credit});assert.ok(o.reportedTotal<=r.reportedTotal&&o.reportedTotal<=b.reportedTotal,i+' '+side);assert.ok(base(o)<=base(r)&&base(o)<=base(b));assert.ok(e.shortCapBase(o)<=e.shortCapBase(b));}}
  assert.ok(states>2000);
});
test('0 or less refuses a buy only for a Korean reading KIS is settling; exactly 0 does; said as what happened, the code\'s other use unchanged',async()=>{
  const h=rig().h,B=x=>({holdings:[],...x}),st={settlementProvisional:'x'};h.kr.netEquityOf=null;
  assert.throws(()=>h.kr.exposureBase(B({reportedTotal:0,...st}),{buy:true}),x=>x.message==='RISK_DATA_UNAVAILABLE'&&x.detail===SC.LIMIT_BASE_REASON);assert.equal(h.kr.exposureBase(B({reportedTotal:1,...st}),{buy:true}),1);
  for(const v of [0,-5])assert.equal(h.kr.exposureBase(B({reportedTotal:v}),{buy:true}),v,'settled: as before');assert.equal(h.us.exposureBase(B({reportedTotal:-5,...st}),{buy:true}),-5,'the U.S.: as before');
  const {reasonText,NOT_SENT}=require('../electron/activity-today.cjs'),{refusalReply}=require('../electron/buyback.cjs'),C='RISK_DATA_UNAVAILABLE',e=(detail)=>Object.assign(new Error(C),{detail});
  assert.equal(reasonText(C,SC.LIMIT_BASE_REASON),SC.LIMIT_BASE_REASON);assert.equal(reasonText(C),NOT_SENT[C]);assert.equal(reasonText(C,'other'),NOT_SENT[C]);
  assert.deepEqual(refusalReply(e(SC.LIMIT_BASE_REASON),()=>false),{error:C,detail:'Not sent: '+SC.LIMIT_BASE_REASON+'.'});assert.deepEqual(refusalReply(e(),()=>false),{error:null});
  // An armed buy refused at the send says it too.
  const r=rig({kind:null}),a=r.h.automation({scope:'kis',conditionalMaxOrderPct:50});a.sessionOpen=()=>true;a.placementPrice=async()=>({price:10000});for(const [detail,re] of [[SC.LIMIT_BASE_REASON,/^Not sent: KIS is still updating last night/],[undefined,/An app order check refused it \(RISK_DATA_UNAVAILABLE\)/]]){
    const set=r.h.arm({symbol:Y,side:'Buy',quantity:1,purpose:'entry',conditions:[{expr:`price("${Y}")`,op:'>=',value:1}]});r.e.autoSubmit=async()=>{throw e(detail);};assert.match((await r.h.fire(set.id)).outcome,re);}
});
test('KIS\'s total not a number: a closing order is measured on exactly what the reading has, as before',()=>{
  for(const kind of ['buy','sale'])for(const bad of [NaN,undefined,null]){const b={...rig({kind}).m.balance('KR'),reportedTotal:bad},used=new SC.BalanceHold().accept(b).balance,e=rig({kind}).e;
    assert.ok(Object.is(SC.limitReading(b,{closing:true}).reportedTotal,bad),'as read: as it was');assert.equal(SC.limitReading(used,{closing:true}).reportedTotal,used.reportedTotal,'accepted: its own figure');assert.equal(e.exposureBase(e.limitReading(used,{side:'Sell'})),kind==='buy'?LOW:SALE);
    assert.throws(()=>e.exposureBase(e.limitReading(used,{side:'Buy'}),{buy:true}),/RISK_DATA_UNAVAILABLE/,'a buy is refused');}
});
