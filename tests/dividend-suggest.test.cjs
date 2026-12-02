// Dividends D2: the "Dividend" button on a detected Korean deposit offers a matching KIS rights record's own figures for the
// user to check and edit; only their click records it. No real Korean row has been seen yet, so the amount is matched both
// ways (KIS's amount less its tax, or the amount itself) and the reading that matched is said. Made-up figures and stocks.
const test=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs');const path=require('node:path');
const {suggestFor,incomeFromDetails,splitTax,SUGGEST_DAYS,SUGGEST_WON}=require('../electron/kis-rights.cjs');
const rec=(symbol,o={})=>({key:symbol+'|20991231|03|01',symbol,name:'Fixture '+symbol,type:'03',payDate:'20261111',amount:1500,tax:231,...o});
const flow=(o={})=>({id:'f1',market:'KR',day:'2026-11-11',amount:1269,detected:true,...o});

test('a match by date and amount, either reading, the reading said; KIS\'s own figures; the gross the deposit implies',()=>{
  const g=suggestFor(flow(),{rows:[rec('990001')]});assert.equal(g.length,1);assert.deepEqual([g[0].symbol,g[0].reading,g[0].amount,g[0].tax,g[0].gross,g[0].payDate],['990001','gross',1500,231,1500,'2026-11-11']);
  const n=suggestFor(flow({amount:1500}),{rows:[rec('990001')]});assert.deepEqual([n[0].reading,n[0].gross],['net',1731],'the amount read as net: gross = amount + tax');
  assert.equal(SUGGEST_WON,1,'to the won: the income ledger reconciles to ₩1');
  assert.equal(suggestFor(flow({amount:1271}),{rows:[rec('990001')]}).length,0,'₩2 off: no match');assert.equal(suggestFor(flow({amount:1270}),{rows:[rec('990001')]}).length,1,'₩1: a match');
  assert.equal(suggestFor(flow(),{rows:[rec('990001')]},{usedKeys:new Set(['990001|20991231|03|01'])}).length,0,'a KIS record already recorded as income is not offered again');
});
test('the window: within 3 Korean business days of the pay date, either side, closed days not counted; a record not paid yet or of another market is never offered',()=>{
  assert.equal(SUGGEST_DAYS,3);
  assert.equal(suggestFor(flow({day:'2026-11-16'}),{rows:[rec('990001')]}).length,1,'Wed pay, Mon deposit: 3 business days');
  assert.equal(suggestFor(flow({day:'2026-11-17'}),{rows:[rec('990001')]}).length,0,'4 business days');
  assert.equal(suggestFor(flow({day:'2026-11-06'}),{rows:[rec('990001')]}).length,1,'the deposit before the pay date');
  assert.equal(suggestFor(flow({day:'2026-11-17'}),{rows:[rec('990001')]},{closedDays:new Set(['2026-11-13'])}).length,1,'a closed day in between is not counted');
  assert.equal(suggestFor(flow(),{rows:[rec('990001',{payDate:null})]}).length,0,'no pay date yet');
  assert.equal(suggestFor(flow({market:'US'}),{rows:[rec('990001')]}).length,0,'a U.S. deposit: none (stage D3)');
  assert.equal(suggestFor(flow({amount:-1269}),{rows:[rec('990001')]}).length,0,'a withdrawal: none');
});
test('several candidates: at most 3, the closest pay date first',()=>{
  const rows=[rec('990001',{payDate:'20261113'}),rec('990002'),rec('990003',{payDate:'20261112'}),rec('990004',{payDate:'20261110'})];
  assert.deepEqual(suggestFor(flow(),{rows}).map(s=>s.symbol),['990002','990003','990004']);
});
test('the confirmed figures: gross less tax must be the deposit (₩1); tax at most half the gross; the statutory split; KIS\'s pay date and the record\'s key; no foreign withholding',()=>{
  const row={key:'990001|20991231|03|01',symbol:'990001',payDate:'2026-11-12'};
  assert.deepEqual(incomeFromDetails(flow(),{symbol:'990001',gross:1500,tax:231},row),{symbol:'990001',gross:1500,krNational:211,krLocal:20,foreignWithholding:0,payDate:'2026-11-12',rightsKey:'990001|20991231|03|01'});
  assert.equal(incomeFromDetails(flow(),{symbol:' 99000a ',gross:1500,tax:231},{...row,symbol:'99000A'}).symbol,'99000A','trimmed and upper-cased');
  assert.throws(()=>incomeFromDetails(flow(),{symbol:'990002',gross:1500,tax:231},row),/INCOME_STOCK_NOT_RECORD/,'another stock than the KIS record\'s: refused, its key never stored on it');
  assert.equal(incomeFromDetails(flow(),{symbol:'990001',gross:1271,tax:1},row).gross,1271,'₩1 off: accepted');
  assert.throws(()=>incomeFromDetails(flow(),{symbol:'990001',gross:1272,tax:1},row),/INCOME_FIGURES_DO_NOT_ADD_UP/,'₩2 off: refused');
  assert.throws(()=>incomeFromDetails(flow({amount:1}),{symbol:'990001',gross:1e12,tax:1e12-1},row),/INCOME_TAX_TOO_HIGH/,'the reviewer\'s huge figures');
  assert.throws(()=>incomeFromDetails(flow(),{symbol:'990001',gross:1500,tax:231},null),/INCOME_RECORD_GONE/,'no current KIS record');
  for(const bad of [{symbol:'9901',gross:1500,tax:231},{symbol:'990001',gross:-1,tax:0},{symbol:'990001',gross:'x',tax:231}])assert.throws(()=>incomeFromDetails(flow(),bad,row),/INVALID_REQUEST/,JSON.stringify(bad));
  assert.equal(incomeFromDetails(flow(),null,row),null,'no details: as before');
  // The statutory rule: local is 10% of national, truncated to 10 won.
  assert.deepEqual(splitTax(1890),{krNational:1720,krLocal:170});assert.deepEqual(splitTax(15400),{krNational:14000,krLocal:1400});assert.deepEqual(splitTax(0),{krNational:0,krLocal:0});
  for(let t=0;t<=50000;t+=7){const x=splitTax(t);assert.equal(x.krNational+x.krLocal,t);assert.ok(x.krLocal>=0&&x.krNational>=0);}
  // The income ledger keeps the key and reconciles the record.
  const IE=require('../electron/income-events.cjs');const {DatabaseSync}=require('node:sqlite');const ie=new IE.IncomeEvents(new DatabaseSync(':memory:'));
  const g=incomeFromDetails(flow(),{symbol:'990001',gross:1500,tax:231},row);ie.add('A',{category:'dividend',currency:'KRW',country:'KR',net:1269,source:'detected-flow',...g});
  const e=ie.list().at(-1);assert.equal(e.rightsKey,'990001|20991231|03|01');assert.equal(e.payDate,'2026-11-12');
  if(typeof IE.reconcile==='function')assert.equal(IE.reconcile(e).status,'reconciled','foreign withholding 0: complete');
});
test('wiring: the suggestion IPC for a detected Korean deposit on the live account; the action takes the details; the button opens a form and never records by itself',()=>{
  const main=fs.readFileSync(path.join(__dirname,'../electron/main.cjs'),'utf8');
  assert.ok(main.includes("ipcMain.handle('performance:income-suggestions',(event,id)=>{authorize(event);"));
  assert.ok(main.includes("const usedKeys=new Set(costs.income.list(new Set([owner])).map(e=>e.rightsKey).filter(Boolean));"),'used keys of this account\'s owner only');
  assert.ok(main.includes("try{return {suggestions:incomeRows(account,flow)};}catch(error){"),'a failed read is said, not an empty list');
  assert.ok(main.includes("const row=details!=null&&flow.market==='KR'?incomeRows(account,flow).find(s=>s.key===details?.key)??null:null;"),'the row looked up again by its key, the same way');assert.ok(main.includes("const given=details!=null&&flow.market==='KR'?KR.incomeFromDetails(flow,details,row):null;"));
  assert.ok(main.includes("payDate:given?.payDate??flow.day"),'KIS\'s pay date when confirmed');
  assert.ok(main.includes("symbol:given?.symbol??'UNSPECIFIED'"),'without details: UNSPECIFIED as before');
  const ui=fs.readFileSync(path.join(__dirname,'../src/AccountPerformance.tsx'),'utf8');
  assert.ok(ui.includes("if(list.length)pick(f.id,f.amount,list,0);else void act(()=>window.portfolio!.flowIsIncome(f.id));"),'a match opens the form; none records as before');
  assert.ok(ui.includes("window.portfolio!.flowIsIncome(income.id,{key:income.suggestions[income.sel].key,symbol:income.symbol.trim(),gross:Number(income.gross),tax:Number(income.tax)})"),'recorded only from the form\'s button, with the record\'s key');
  assert.ok(ui.includes("if(failed){setNotice("),'a failed suggestion read records nothing');
  assert.ok(ui.indexOf('const [income,setIncome]=useState')<ui.indexOf('if(!window.portfolio)return null;'),'the hook before the early return');
  assert.equal(fs.readFileSync(path.join(__dirname,'../electron/preload.cjs'),'utf8').includes("incomeSuggestions: id => ipcRenderer.invoke('performance:income-suggestions', id),"),true);
});
