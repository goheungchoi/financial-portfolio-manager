// Items A and A2: FUNDING_BALANCE_STALE has three causes, and the plain words say the one that applied (the planner's
// review: "the cash reading was too old" was untrue for a missing figure and for KIS's overnight balance). Through the
// real refusals of the funding check; made-up figures.
const test=require('node:test'),assert=require('node:assert/strict');const {DatabaseSync}=require('node:sqlite');
const {FundingLedger}=require('../electron/funding-ledger.cjs');const SC=require('../electron/settlement-check.cjs');const {reasonText}=require('../electron/activity-today.cjs');
const raw=()=>({dnca_tot_amt:5000000,nxdy_excc_amt:5000000,prvs_rcdl_excc_amt:5000000,bfdy_buy_amt:0,thdt_buy_amt:0,bfdy_sll_amt:0,thdt_sll_amt:0,bfdy_tlex_amt:0,thdt_tlex_amt:0});
async function refusal(kr){const db=new DatabaseSync(':memory:');const L=new FundingLedger(db,{fresh:async m=>m==='KR'?kr:null,fx:()=>({usdKRW:1300,timestamp:Date.now()})});L.init();
  try{await L.admit({order:{id:'K',accountKey:'acct',symbol:'990093',side:'Buy',quantity:1,limitPrice:1000,status:'Ready'},market:'KR',cost:1000,balance:null,environment:'live'});return null;}catch(e){return e;}}
const at=ms=>new Date(ms).toISOString();

test('each cause in its own words, from the refusal itself; the plain line is true for all three',async()=>{
  const missing=raw();delete missing.bfdy_buy_amt;
  let e=await refusal({accountKey:'acct',environment:'live',timestamp:at(Date.now()),cash:5000000,settledCash:5000000,raw:missing});assert.equal(e.message,'FUNDING_BALANCE_STALE');
  assert.equal(reasonText(e.message,e.detail),'KIS\'s balance was missing a figure the cash check needs');
  const night={...raw(),bfdy_buy_amt:2000000};e=await refusal({accountKey:'acct',environment:'live',timestamp:at(Date.now()),cash:5000000,settledCash:5000000,raw:night,settlementCheck:SC.krCheck(night)});
  assert.equal(reasonText(e.message,e.detail),'KIS was netting last night\'s settlement and its balance could not be checked');
  e=await refusal({accountKey:'acct',environment:'live',timestamp:at(Date.now()-5*60000),cash:5000000,settledCash:5000000,raw:raw()});
  // Cash reading retry (2026-12-22): an old reading is read once more; still old, the words give its age.
  assert.match(reasonText(e.message,e.detail),/^the Korean cash reading was 30\d seconds old$/);
  assert.equal(reasonText(e.message,e.detail.split(' — ')[0]),'the cash reading was too old to check its funding','without the cause, as before');
  assert.equal(reasonText('FUNDING_BALANCE_STALE'),'the cash check could not use KIS\'s balance','no detail: the plain line');
  assert.equal(reasonText('FX_STALE','anything'),'the exchange rate was too old','other codes unchanged');
});

test('the Console\'s "Order not sent" line and the batch line pass the refusal\'s detail',()=>{
  const src=require('node:fs').readFileSync(require('node:path').join(__dirname,'../electron/automation.cjs'),'utf8');
  assert.ok(src.includes("return `Not sent: ${what}: ${require('./activity-today.cjs').reasonText(code,error?.detail)}.`;}"));
  assert.ok(src.includes("const words=c=>c?require('./activity-today.cjs').reasonText(c,error?.detail):'an error the app does not know';"));
});
