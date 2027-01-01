// A made-up combined account of any size for the review-size tests: h holdings, u stocks, a armed orders. Field names are
// the review context's; every value is invented and the same on every run.
const FIELDS=['short','medium','long'];
function account(h,u,a){
  let seed=7;const rnd=n=>(seed=(seed*1103515245+12345)&0x7fffffff)%n;const txt=n=>{let t='';while(t.length<n)t+=rnd(1e9).toString(36)+' ';return t.slice(0,n);};const px=()=>1000+rnd(90000);
  const s=Array.from({length:u},(_,i)=>i%2?'NASD:Z'+(100+i):String(990001+i)),us=x=>x.includes(':'),held=s.slice(0,h),at=d=>`2026-12-${String(d).padStart(2,'0')}T01:02:03.${100+rnd(899)}Z`;
  const plan=(x,i)=>i%9===4?{horizonDays:'not stated',statedAt:at(30),daysLeft:'not stated',group:FIELDS[i%3]}:{horizonDays:20+i,statedAt:at(30),daysLeft:5+i,group:FIELDS[i%3]};
  const tax=(x,i)=>i%3?{status:'estimated'}:{status:'incomplete',missingInputs:['purchase date']},costs=m=>{const of=l=>l.filter(x=>us(x)===(m==='US'));
    return {market:m,currency:m==='US'?'USD':'KRW',settings:{commissionPct:.1},krSaleTaxPct:.2,tax:{classification:Object.fromEntries(of(s).map(x=>[x,{kind:'stock'}]))},
      heldSale:of(held).map((x,i)=>({symbol:x,quantity:1+i,netCash:px(),...(i%2?{annualTaxChangeKRW:0,gainAfterEstimatedTax:-i}:{taxableGainKRW:px()}),incomeTax:tax(x,i)})),
      oneShare:of(s).map((x,i)=>({symbol:x,buy:{gross:px(),commission:3,netCash:-px()},sell:{gross:px(),commission:3,transactionTax:i%4,netCash:px(),gainAfterFees:i,...(i%3===1?{capitalGainsTaxKRW:0,gainAfterEstimatedTax:px()}:{}),incomeTax:tax(x,i)}}))};};
  const note='Returns are shown '+txt(900);
  return {environment:'kis-combined',currency:'MULTI',cash:{KRW:1000000,USD:900},equity:{KRW:9000000,USD:8000},orders:[{id:'open-1',symbol:held[1],side:'Buy',quantity:1,status:'Accepted'}],executionEnabled:true,automaticExecutionEnabled:true,userGuidelines:txt(900),objective:txt(700),extendedSessions:[],
    markets:['KR','US'].map(m=>({market:m,cash:5000,risk:{maxOrderPct:10},marketSession:{open:false},productRisk:{note:txt(1500)}})),
    triggerEvidence:{kind:'price',symbol:held[2],symbols:[held[2]]},positions:Object.fromEntries(held.map((x,i)=>[x,{quantity:1+i,costTotal:px(),averagePrice:px()}])),
    universe:s.map((x,i)=>({symbol:x,name:'Stock "'+x.slice(-3)+'"',price:px(),market:us(x)?'US':'KR',currency:us(x)?'USD':'KRW',sector:['Technology','Health care','Financials'][i%3],region:us(x)?'North America':'Korea'})),
    quotes:s.map((x,i)=>({symbol:x,price:px(),retrievedAt:1798700000000+rnd(9999),...(i%5?{previousClose:px(),changePct:-(i%7)/4,volume:px()}:{}),timestamp:1798700000000+rnd(9999),stale:i%9===0,market:us(x)?'US':'KR',currency:us(x)?'USD':'KRW',...(us(x)?{}:{venue:i%4?'KRX':'NXT',timeBasis:'KST'})})),
    tradingCosts:{taxModel:txt(400),ruleVersion:'made-up',markets:['KR','US'].map(costs)},
    agentDesk:{triggers:[{id:'t1',symbol:held[0],reason:txt(100)}],conditionalOrders:{allowed:true,trailing:{allowed:true},armed:Array.from({length:a},(_,i)=>({id:'armed-'+(10+i),symbol:held[i%h],side:'Sell',quantity:1+i%9,purpose:i%8?'stop_loss':'take_profit',conditions:[{expr:`price("${held[i%h]}")`,op:i%8?'<=':'>=',value:px()}],combine:'all',expires:at(28),
      ...(i%5===2?{trail:{distance:'5%',floor:px(),active:true,high:px(),highAt:at(20),level:px(),tracking:txt(110),untracked:['a. b']}}:{})}))},notes:held.map(x=>({symbol:x,updated:at(21),note:txt(190)}))},
    positionMemory:held.map((x,i)=>({symbol:x,holding:1+i,lastMaterial:'entry',lastEntry:{decisionId:'made-up-decision-'+(100+i),decidedAt:at(20),filledAt:at(20),effect:'OPEN_LONG',filled:1+i,fillPrice:px(),rationale:txt(300),thesis:txt(200),invalidation:txt(150),stopPrice:px(),targetPrice:px()},reviewsSince:i})),
    planByTime:{groups:FIELDS.map(g=>({group:g,weightPct:20})),basis:txt(200),holdings:held.map((x,i)=>({symbol:x,atPurchase:{plannedDays:30+i,heldDays:i,daysLeft:30},scoutNow:plan(x,i)}))},
    scoutPlan:{summary:txt(300),focus:txt(200),cashTargetPct:10,targets:held.map((x,i)=>({symbol:x,role:i%2?'core':'tactical',targetWeightPct:i/4,weightBasis:'whole',...(i%4?{thesis:txt(240)}:{})}))},
    reviewWatches:s.slice(0,Math.ceil(u*.3)).map((x,i)=>({symbol:x,direction:'below',...(i%6?{price:px()}:{percent:5}),reason:txt(90),...(i%2?{priceFired:true}:{})})),
    planGap:{cashPct:9,basis:txt(150),targets:held.map((x,i)=>({symbol:x,name:'Stock '+i,role:'add',targetPct:i/4,heldPct:i/5,gapPct:(rnd(90)-45)/10,minimumPosition:{feasible:true,weightPct:1,text:txt(60)}}))},
    positionSizing:{basis:txt(150),rows:held.map(x=>({symbol:x,maxShares:rnd(90),limitedBy:'weight',suggestedStop:px(),maxWeightPct:9,detail:txt(60)}))},
    discovery:{enabled:true,watchlist:s.slice(h).map(x=>({symbol:x,reason:txt(160)}))},
    performance:{basis:txt(200),history:{ALL:{basis:txt(500),since:'2026-01-02'},KR:{since:'2026-01-02',note,returnPct:1},US:{since:'2026-02-02',note,returnPct:2}}},
    news:Array.from({length:20},(_,i)=>({title:txt(90),symbols:[s[i]],importance:i%5?'normal':'high'})),marketNarrative:{asOf:at(30),regime:'neutral',summary:txt(800),drivers:[]}};
}
// Changes key order only: two values equal apart from it give the same text.
const sorted=v=>v&&typeof v==='object'?Array.isArray(v)?v.map(sorted):Object.fromEntries(Object.keys(v).sort().map(k=>[k,sorted(v[k])])):v;
module.exports={account,sorted,SIZES:[[20,50,30],[30,60,40],[50,100,80]]};
