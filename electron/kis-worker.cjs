const fs=require('node:fs/promises');
const {KisReadOnlyClient}=require('./kis-client.cjs');
const {KisQuoteStream,aggregateFiveMinutes}=require('./kis-stream.cjs');
let client; let stream; let busy=false; let symbols=new Set();let chartSymbols=[];
// The stream follows holdings first, then the Korean symbols open on Charts, within the 20-symbol limit.
const streamSymbols=()=>[...new Set([...symbols,...chartSymbols])].slice(0,20);const prepared=new Map();
process.parentPort.on('message',async ({data})=>{
  const {id,operation}=data;
  if(busy) {process.parentPort.postMessage({id,ok:false,code:'BUSY'});return;}
  busy=true;
  try {
    if(operation==='import') {
      const handle=await fs.open(data.path,'r');
      let text;
      try {
        const stat=await handle.stat();
        if(!stat.isFile() || stat.size>65536) throw new Error();
        text=await handle.readFile('utf8');
        if(text.length>65536) throw new Error();
      } finally {await handle.close();}
      const {parseCredentials}=require('./kis-client.cjs');
      stream?.stop();
      client=new KisReadOnlyClient(parseCredentials(text));text=null;
      // The token fix: when a sign-in has to wait for KIS's one-a-minute rule, the screen says so.
      client.onSignInWait=waitMs=>process.parentPort.postMessage({type:'signin',waitMs});
      stream=new KisQuoteStream(client,quote=>process.parentPort.postMessage({type:'quote',quote}),state=>process.parentPort.postMessage({type:'stream',state}));
    } else if(!client) throw new Error('KIS_NOT_CONNECTED');
    if(operation==='chart-bars'){const snapshot=await require('./kis-evidence.cjs').fetchBars(client,data.request);process.parentPort.postMessage({id,ok:true,snapshot});return;}
    if(operation==='company-chart'){const snapshot=await require('./kis-evidence.cjs').fetchEvidence(client,data.request,true);process.parentPort.postMessage({id,ok:true,snapshot});return;}
    if(operation==='market-evidence'){const snapshot=await require('./kis-evidence.cjs').fetchEvidence(client,data.request);process.parentPort.postMessage({id,ok:true,snapshot});return;}
    if(operation.startsWith('us-')) {
      const us=new (require('./kis-overseas.cjs').OverseasClient)(client);let snapshot;const sessions=require('./market-sessions.cjs');const sess=sessions.tradableNow('US',Date.now(),{environment:client.overseasIdentity().environment,enabled:data.sessions??{}});
      if(operation==='us-context')snapshot=await us.context(data.symbols??[],sess);
      else if(operation==='us-quote')snapshot={...await us.quote(data.symbol,sess?.id==='us-daytime'?'daytime':'regular'),session:sess?.id??null};
      else if(operation==='us-orders')snapshot=await us.orders(data.startDate);
      else if(operation==='us-charges')snapshot=await us.trades(data.start,data.end,{maxPages:data.maxPages});
      else if(operation==='us-order-history')snapshot=await us.orderHistory(data.startDate,data.endDate);
      else if(operation==='us-profit')snapshot=await us.profit(data.startDate,data.endDate);
      else if(operation==='us-revise-order')snapshot=await us.revise(data.command??{});
      else if(operation==='us-prepare-order'){const check=await us.prepare(data.command,sess,{severalOpen:data.severalOpen===true});const ticket=require('node:crypto').randomUUID();prepared.set(ticket,{command:data.command,market:'US',session:sess,expiresAt:Date.now()+15000});snapshot={...check,ticket,session:sess};}
      else if(operation==='us-place-order'){const entry=require('./order-tickets.cjs').takeTicket(prepared,data.ticket,'US');if(entry.session&&!entry.session.regular){const again=sessions.tradableNow('US',Date.now(),{environment:client.overseasIdentity().environment,enabled:{[sessions.TOGGLES[entry.session.id]]:true}});if(again?.id!==entry.session.id)throw new Error('SESSION_CLOSED');}snapshot={...await us.place(entry.command,entry.session),ticketAgeMs:entry.ageMs};}
      // F2 (2026-11-18 order not sent): the U.S. balance alone, for the funding check of a Korean buy; no quotes.
      else if(operation==='us-balance')snapshot=await us.balance();
      else throw new Error();
      process.parentPort.postMessage({id,ok:true,snapshot});return;
    }
    if(data.operation==='live-context') {
      if(!Array.isArray(data.symbols)||data.symbols.length>20||data.symbols.some(symbol=>typeof symbol!=='string'||!/^\d{6}$/.test(symbol)))throw 0;
      const extra=data.extra??[];if(!Array.isArray(extra)||extra.length>20||extra.some(symbol=>typeof symbol!=='string'||!/^\d{6}$/.test(symbol)))throw 0;
      // The tradable session now (regular, or an extended one you switched on); quotes come from its market.
      const sess=require('./market-sessions.cjs').tradableNow('KR',Date.now(),{environment:client.overseasIdentity().environment,enabled:data.sessions??{}});
      let marketSession;try{const session=await client.checkSession(sess);marketSession={open:true,status:'open',...(session?.basis?{basis:session.basis}:{}),...(sess?{session:{id:sess.id,label:sess.label,regular:sess.regular,endsAt:sess.endAt,...(sess.regular&&Number.isFinite(sess.appEndAt)?{ordersTrackedUntil:sess.appEndAt}:{})}}:{})};}catch(error){marketSession={open:false,status:error.code==='SESSION_CLOSED'?'closed':'unverified'};}
      const balance=await client.getBalance();const quotes=[];
      for(const symbol of [...new Set([...(data.symbols.length?data.symbols:balance.holdings.map(row=>row.symbol).filter(symbol=>/^\d{6}$/.test(symbol))),...extra])].slice(0,20)){let q;if(sess?.route?.quote==='NX'&&marketSession.open){try{q={...await client.getQuote(symbol,'NX'),market:'NX'};}catch{}}quotes.push(q??await client.getQuote(symbol));}
      process.parentPort.postMessage({id,ok:true,snapshot:{balance,quotes,marketSession}});return;
    }
    if(data.operation==='prepare-order') {
      for(const [key,entry] of prepared)if(entry.expiresAt<Date.now())prepared.delete(key);
      const sess=require('./market-sessions.cjs').tradableNow('KR',Date.now(),{environment:client.overseasIdentity().environment,enabled:data.sessions??{}});
      const check=await client.prepareOrder(data.command,sess,{severalOpen:data.severalOpen===true});const ticket=require('node:crypto').randomUUID();// Shorts on, stage 1b: a cover's plan as the preparation checked it against the balance (its alternate dropped when
      // it names another lot) is the one placed.
      prepared.set(ticket,{command:check.sendPlan&&data.command?.credit?{...data.command,credit:{...data.command.credit,send:check.sendPlan}}:data.command,session:sess,expiresAt:Date.now()+15000});
      process.parentPort.postMessage({id,ok:true,snapshot:{...check,ticket,session:sess}});return;
    }
    if(data.operation==='place-order') {
      const entry=require('./order-tickets.cjs').takeTicket(prepared,data.ticket,'KR');
      // The session must still be open at placement (the same one the order was prepared for).
      if(entry.session&&!entry.session.regular){const now=require('./market-sessions.cjs').tradableNow('KR',Date.now(),{environment:client.overseasIdentity().environment,enabled:{[require('./market-sessions.cjs').TOGGLES[entry.session.id]]:true}});if(now?.id!==entry.session.id)throw new Error('SESSION_CLOSED');}
      process.parentPort.postMessage({id,ok:true,snapshot:{...await client.placeOrder(entry.command,entry.session),ticketAgeMs:entry.ageMs}});return;
    }
    if(operation==='revise-order') {
      process.parentPort.postMessage({id,ok:true,snapshot:await client.reviseOrder(data.command??{})});return;
    }
    if(operation==='charges') {
      process.parentPort.postMessage({id,ok:true,snapshot:await client.getOrderCharges(data.day,data.orderId)});return;
    }
    if(['orders','profit'].includes(operation)) {
      process.parentPort.postMessage({id,ok:true,snapshot:await client.getActivity(operation,data.startDate,data.endDate)});return;
    }
    if(operation==='rights-page') {
      process.parentPort.postMessage({id,ok:true,snapshot:await client.rightsPage({kind:data.kind,start:data.start,end:data.end,fk:data.fk,nk:data.nk,continuation:data.continuation})});return;
    }
    if(operation==='lend-list-page') {
      process.parentPort.postMessage({id,ok:true,snapshot:await client.lendListPage({fk:data.fk,nk:data.nk,continuation:data.continuation})});return;
    }
    if(operation==='index-history') {
      process.parentPort.postMessage({id,ok:true,snapshot:await require('./kis-index.cjs').indexHistory(client,data.request)});return;
    }
    if(operation==='index-candles') {
      process.parentPort.postMessage({id,ok:true,snapshot:await require('./kis-index.cjs').indexCandles(client,data.request)});return;
    }
    if(operation==='news') {
      const body=await client.quotation('news-title','FHKST01011800',{FID_NEWS_OFER_ENTP_CODE:'',FID_COND_MRKT_CLS_CODE:'',FID_INPUT_ISCD:typeof data.symbol==='string'&&/^\d{6}$/.test(data.symbol)?data.symbol:'',FID_TITL_CNTT:'',FID_INPUT_DATE_1:'',FID_INPUT_HOUR_1:'',FID_RANK_SORT_CLS_CODE:'',FID_INPUT_SRNO:''});
      process.parentPort.postMessage({id,ok:true,snapshot:require('./news.cjs').kisNews(body.output)});return;
    }
    if(operation==='research-section') {
      if(typeof data.symbol!=='string'||typeof data.section!=='string')throw 0;
      process.parentPort.postMessage({id,ok:true,snapshot:await require('./kis-insights.cjs').fetchSection(client,data.symbol,data.section,require('./kis-activity.cjs').seoulDate(),data.context??{})});return;
    }
    if(operation==='history-page') {
      if(typeof data.symbol!=='string'||!/^(\d{6}|(NASD|NYSE|AMEX):[A-Z][A-Z0-9.-]{0,14})$/.test(data.symbol)||typeof data.end!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(data.end))throw new Error('INVALID_REQUEST');
      process.parentPort.postMessage({id,ok:true,snapshot:await require('./kis-insights.cjs').historyPage(client,data.symbol,data.end,require('./kis-activity.cjs').seoulDate())});return;
    }
    if(operation==='quotes-multi') {
      if(!Array.isArray(data.symbols)||!data.symbols.length||data.symbols.length>30||data.symbols.some(s=>typeof s!=='string'||!/^\d{6}$/.test(s)))throw new Error('INVALID_REQUEST');
      process.parentPort.postMessage({id,ok:true,snapshot:await require('./kis-insights.cjs').multiQuote(client,data.symbols)});return;
    }
    if(operation==='screen') {
      process.parentPort.postMessage({id,ok:true,snapshot:await require('./kis-rankings.cjs').rankings(client,data.request)});return;
    }
    if(operation==='chart-stream') {
      if(!Array.isArray(data.symbols)||data.symbols.length>5||data.symbols.some(symbol=>!/^\d{6}$/.test(symbol)))throw new Error('INVALID_REQUEST');
      chartSymbols=[...data.symbols];stream.setSymbols(streamSymbols());process.parentPort.postMessage({id,ok:true,snapshot:{subscribed:streamSymbols()}});return;
    }
    if(operation==='quotes') {
      const quotes=[];
      const requested=data.symbols??[...symbols];if(!Array.isArray(requested)||requested.length>20||requested.some(symbol=>!/^\d{6}$/.test(symbol)))throw new Error('INVALID_REQUEST');
      for(const symbol of requested) quotes.push(await client.getQuote(symbol));
      process.parentPort.postMessage({id,ok:true,snapshot:quotes});return;
    }
    if(operation==='history') {
      if(!symbols.has(data.symbol))throw new Error();
      if(!['1d','1m','5m'].includes(data.interval))throw new Error();
      const candles=data.interval==='1d'?await client.getDailyHistory(data.symbol):await client.getMinuteHistory(data.symbol);
      process.parentPort.postMessage({id,ok:true,snapshot:data.interval==='5m'?aggregateFiveMinutes(candles):candles});return;
    }
    if(!['import','refresh'].includes(operation))throw new Error();
    const snapshot=await client.getBalance();
    symbols=new Set(snapshot.holdings.map(row=>row.symbol));
    stream.setSymbols(streamSymbols());
    process.parentPort.postMessage({id,ok:true,snapshot});
  } catch(error) {
    // The code the app receives (worker-codes.cjs: not-sent orders, Korea's allowed codes, the U.S. public codes).
    process.parentPort.postMessage(require('./worker-codes.cjs').errorReply(id,operation,error));
  } finally {busy=false;}
});
