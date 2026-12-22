// Order ticket, part 2 (artifacts/reviews/2026-12-22-order-ticket): the U.S. tab's new order form on a stand-in KIS.
// Buy/Sell buttons; Fixed price by default (also after reopening the tab); the summary line; Review order sends a fixed
// order; Follow the market asks for its limit, starts at the best bid held at it, and shows on the row; with no book
// nothing is sent; the engine refuses follow without a limit; with order tracking off follow is not offered. Fake data only.
const {app,dialog}=require('electron');const assert=require('node:assert/strict');const path=require('node:path');const fs=require('node:fs');
app.setPath('userData',process.env.PORTFOLIO_SMOKE_DATA);let bookOn=true,bookReads=0,open=true;const readTimes=[];
// The stand-in market session: open unless a step closes it (the real clock would make the test depend on the hour).
require('../electron/automation.cjs').Automation.prototype.sessionOpen=function(){return open;};
const domestic={accountKey:'ticket-fixture',source:'kis',environment:'mock',timestamp:new Date().toISOString(),cash:10000000,reportedTotal:10000000,holdings:[]};
const balance={accountKey:'ticket-fixture:US',source:'kis-us',environment:'mock',currency:'USD',timestamp:new Date().toISOString(),cash:1000,reportedTotal:3000,holdings:[{symbol:'NASD:AAPL',name:'Apple',quantity:10,cost:150,price:200,marketValue:2000,availableQuantity:10}]};
dialog.showOpenDialog=async()=>({canceled:false,filePaths:[path.join(process.env.PORTFOLIO_SMOKE_DATA,'fake-never-read.json')]});
require('../electron/kis-service.cjs').KisService.prototype.request=async function(operation){
  if(operation==='live-context')return {balance:domestic,quotes:[],marketSession:{open:false,status:'closed'}};
  if(operation==='us-context')return {balance:{...balance,timestamp:new Date().toISOString()},quotes:[{symbol:'NASD:AAPL',price:200,retrievedAt:Date.now()}],marketSession:{open:true,status:'open'}};
  if(operation==='market-evidence'){bookReads++;readTimes.push(Date.now());}if(operation==='market-evidence')return bookOn?{status:'available',retrievedAt:Date.now(),data:{bid:200,ask:200.1}}:{status:'unavailable'};
  if(operation==='us-orders'||operation==='orders')return {orders:[]};
  if(operation==='quotes')return [];
  if(operation==='import'||operation==='refresh')return domestic;
  throw new Error('UNEXPECTED_FIXTURE_OPERATION '+operation);
};
const timer=setTimeout(()=>{console.error('Order ticket desktop timed out');app.exit(1);},90000);
app.once('browser-window-created',(_event,win)=>{win.webContents.setBackgroundThrottling(false);win.hide();win.webContents.once('did-finish-load',async()=>{try{
  const run=code=>win.webContents.executeJavaScript(code),wait=(ms=180)=>new Promise(resolve=>setTimeout(resolve,ms));
  const navigate=async name=>{await run(`(name=>(name==='Home'?document.querySelector('.brand'):Array.from(document.querySelectorAll('.nav')).find(b=>b.dataset.tab===name)))(${JSON.stringify(name)}).click()`);await wait();};
  const input=async(selector,value)=>{await run(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,${JSON.stringify(value)});el.dispatchEvent(new Event('input',{bubbles:true}));})()`);await wait();};
  const press=async(group,text)=>{await run(`Array.from(document.querySelectorAll('[aria-label=${JSON.stringify(group)}] button')).find(b=>b.textContent===${JSON.stringify(text)}).click()`);await wait();};
  const pressed=group=>run(`Array.from(document.querySelectorAll('[aria-label=${JSON.stringify(group)}] button')).filter(b=>b.getAttribute('aria-pressed')==='true').map(b=>b.textContent).join()`);
  const text=sel=>run(`document.querySelector(${JSON.stringify(sel)})?.textContent??null`);
  const button=label=>run(`Array.from(document.querySelectorAll('button')).find(b=>b.textContent===${JSON.stringify(label)}).click()`);
  const until=async(code,what)=>{for(let i=0;i<30;i++){if(await run(code))return;await wait();}throw new Error(what);};
  const orders=async()=>(await run("window.portfolio.usAction('get')")).state.orders;
  const shot=async name=>{try{await run(`document.querySelector('[aria-label="New order"]').scrollIntoView()`);await wait();fs.writeFileSync(path.join(__dirname,'../artifacts/ui-tests',name),(await win.webContents.capturePage(undefined,{stayHidden:true,stayAwake:true})).toPNG());}catch{}};
  // The window is hidden in tests: the page is told it is visible unless a step says otherwise (window.__vis).
  await run("Object.defineProperty(document,'visibilityState',{configurable:true,get:()=>window.__vis??'visible'});0");
  await run('window.portfolio.importKis()');await navigate('U.S. stocks');
  await run("document.querySelector('.activation-consent input').click()");await wait();await button('Activate for this session');await wait();assert.equal((await run("window.portfolio.usAction('get')")).state.enabled,true);
  // The form: Buy/Sell buttons, Fixed price by default, Review order; no "Limit price" label, no "Create proposal".
  assert.equal(await pressed('Side'),'Buy');assert.equal(await pressed('Price'),'Fixed price');
  const form=await text('[aria-label="New order"]');assert.ok(!form.includes('Create proposal')&&!form.includes('Limit price')&&form.includes('Review order'),form);
  await input('[aria-label="KIS order symbol"]','NASD:AAPL');await until(`/ask \\$200\\.10 · bid \\$200\\.00/.test(document.querySelector('[aria-label="Ask and bid"]')?.textContent??'')`,'the ask and bid in the quote line');assert.equal(await text('[aria-label="Order quote"]'),'ask $200.10 · bid $200.00','a book and no last price: only the ask and bid');
  await press('Side','Sell');assert.equal(await pressed('Side'),'Sell');
  await run("(()=>{const el=Array.from(document.querySelectorAll('label')).find(label=>label.textContent.startsWith('Shares')).querySelector('input');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,'2');el.dispatchEvent(new Event('input',{bubbles:true}));})()");await wait();
  assert.equal(await text('[aria-label="Order summary"]'),'Enter a price.');
  await input('[aria-label="Limit price"]','200.01');assert.equal(await text('[aria-label="Order summary"]'),'Sell 2 shares at $200.01, fixed · $400.02 before fees');
  assert.ok((await text('[aria-label="New order"]')).includes('Stays at this price until it fills or you cancel.'));await shot('order-ticket-fixed.png');
  await button('Review order');await wait();let o=await orders();assert.equal(o.length,1);assert.equal(o[0].priceMode,'fixed');assert.equal(o[0].limitPrice,200.01);assert.equal(o[0].tracking,undefined);
  assert.equal(await text('[aria-label="Price mode"]'),'Fixed price','the row says so');
  // Follow the market: its limit, the start at the best bid, the row.
  await press('Price','Follow the market');assert.equal(await text('[aria-label="Order summary"]'),'Enter the least you will accept.');
  assert.ok((await text('[aria-label="New order"]')).includes('Starts at the best bid and moves with it, never past this.'));
  await button('Review order');await wait();assert.equal((await orders()).length,1,'no limit: nothing made');assert.equal(await text('[aria-label="Order form message"]'),'Enter the least you will accept.','said beside the button');
  await input('[aria-label="Accept at least"]','199.5');assert.equal(await text('[aria-label="Order form message"]'),null,'the check line clears once the field is filled');assert.equal(await text('[aria-label="Order summary"]'),'Sell 2 shares, following the bid down to $199.50 (0.3% below the bid) · fees shown at review');await shot('order-ticket-follow.png');
  await button('Review order');await wait(400);o=await orders();assert.equal(o.length,2);const f=o.find(x=>x.priceMode==='follow');assert.ok(f,'a follow order');assert.equal(f.limitPrice,200,'starts at the best bid');assert.deepEqual(f.tracking,{bound:199.5});
  await until(`Array.from(document.querySelectorAll('[aria-label="Price mode"]')).some(e=>e.textContent==='Follows the best bid · at least $199.50')`,'the follow row');
  // No book: nothing is sent, and the form says so.
  bookOn=false;await wait(3300);await button('Review order');await wait(400);assert.equal((await orders()).length,2);assert.equal(await text('[aria-label="Order form message"]'),'The best bid could not be read, so nothing was sent. Try again, or use a fixed price.');
  await until(`document.querySelector('[aria-label="Ask and bid"]')?.textContent==='no ask or bid right now'`,'a failed read says so');
  await press('Price','Fixed price');await button('Review order');await wait(400);assert.equal((await orders()).length,3,'a failed read blocks nothing in Fixed mode');bookOn=true;
  // Limits: at most one KIS read every 3 seconds (a burst of five asks makes one read), the form's own reads every 5 seconds,
  // none while the window is hidden, none while the market is closed.
  await wait(3300);let before=bookReads;await run("Promise.all([1,2,3,4,5].map(()=>window.portfolio.orderBook('NASD:AAPL')))");assert.ok(bookReads-before<=1,'a burst: at most one read');
  before=bookReads;await wait(10500);assert.ok(bookReads-before>=1&&bookReads-before<=3,'the open form reads about every 5 seconds: '+(bookReads-before));
  await run("window.__vis='hidden'");before=bookReads;await wait(6000);assert.equal(bookReads-before,0,'none while hidden');await run("window.__vis='visible';document.dispatchEvent(new Event('visibilitychange'))");await wait(400);
  open=false;await wait(3300);before=bookReads;await wait(5500);assert.equal(bookReads-before,0,'none while the market is closed');
  await press('Price','Follow the market');await button('Review order');await wait(400);assert.equal(await text('[aria-label="Order form message"]'),'The market is closed, so the market price cannot be followed now; nothing was sent. Use a fixed price.');assert.equal((await orders()).length,3);open=true;
  // The engine refuses follow without a limit, whatever the form does.
  await press('Price','Fixed price');const refused=await run("window.portfolio.usAction('propose',{symbol:'NASD:AAPL',side:'Sell',quantity:1,limitPrice:200,priceMode:'follow'})");assert.equal(refused.ok,false);assert.equal(refused.error,'PRICE_BOUND_REQUIRED');
  // A refusal of the ticket is said beside the button, in its sentence (part 1 review 1, point 5): Shares 0 is refused.
  await run("(()=>{const el=Array.from(document.querySelectorAll('label')).find(label=>label.textContent.startsWith('Shares')).querySelector('input');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,'0');el.dispatchEvent(new Event('input',{bubbles:true}));})()");await wait();
  await button('Review order');await wait(400);assert.equal(await text('[aria-label="Order form message"]'),'The order is not valid: check the quantity and price.');
  await run("(()=>{const el=Array.from(document.querySelectorAll('label')).find(label=>label.textContent.startsWith('Shares')).querySelector('input');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,'2');el.dispatchEvent(new Event('input',{bubbles:true}));})()");await wait();assert.equal(await text('[aria-label="Order form message"]'),null,'a refusal clears when its field changes');
  // Reopened: Fixed price again (follow is never remembered).
  await navigate('Home');await navigate('U.S. stocks');await wait();assert.equal(await pressed('Price'),'Fixed price');
  // Order tracking off: follow is not offered.
  const config=(await run('window.portfolio.getRuntime()')).config;const saved=await run(`window.portfolio.configureRuntime(${JSON.stringify({...config,orderTracking:false})})`);assert.notEqual(saved?.ok,false,JSON.stringify(saved));
  await navigate('Home');await navigate('U.S. stocks');await until(`document.querySelector('[aria-label="Follow unavailable"]')!=null`,'the tracking-off line');
  assert.equal(await run(`Array.from(document.querySelectorAll('[aria-label="Price"] button')).find(b=>b.textContent==='Follow the market').disabled`),true);await shot('order-ticket-tracking-off.png');
  const gaps=readTimes.slice(1).map((t,i)=>t-readTimes[i]);assert.ok(gaps.every(g=>g>=2900),'never two reads within 3 seconds: '+JSON.stringify(gaps));
  console.log(`Order ticket desktop passed (${readTimes.length} book reads, smallest gap ${Math.min(...gaps)} ms): Buy/Sell buttons, fixed by default and after reopening, the summary, a fixed order, a follow order from the best bid held at its limit, no book sends nothing, a failed read blocks nothing, the read limits, the engine refusal, tracking off.`);clearTimeout(timer);app.quit();
}catch(error){console.error(error);clearTimeout(timer);app.exit(1);}});});require('../electron/main.cjs');
