// B (2026-12-09, artifacts/reviews/2026-12-09-review-size/design.md): a Sell order for a stock with no shares held,
// none being bought under a link and none covered is refused with a sentence that says what the app does instead
// ("Cancel one first" was wrong advice there). Every other refusal of the cover check keeps today's sentence.
// Invented codes and prices only.
const test=require('node:test');const assert=require('node:assert/strict');const {DatabaseSync}=require('node:sqlite');
const {AgentDesk,COND_DEFAULTS}=require('../electron/agent-desk.cjs');
const S='kr:TEST',SYM='990101';
const CONFIG={...COND_DEFAULTS,conditionalOrders:true,conditionalAutoSubmit:true,autoSubmit:true};
const QUOTES=[{symbol:SYM,price:10000}];
const order=(extra={})=>({action:'add',id:'',symbol:SYM,side:'Sell',quantity:3,limitPrice:null,conditions:[{expr:`price("${SYM}")`,op:'<=',value:9000}],combine:'all',purpose:'stop_loss',expiresInHours:120,reason:'protect',replaces:null,credit:null,...extra});
function world(){const desk=new AgentDesk(new DatabaseSync(':memory:'),()=>Date.parse('2026-12-09T01:00:00Z'));
  return (args,{held=0,link=null}={})=>desk.setOrder(S,args,{config:CONFIG,universe:[SYM],quotes:QUOTES,reviewId:'r',positions:held?{[SYM]:{quantity:held}}:{},link});}
const STOP=`No shares of ${SYM} are held yet, so there is nothing for this order to cover. If you buy ${SYM} in cash in this review, its plan's stopPrice is the stop: the app arms a stop loss for the bought quantity when the purchase is proposed (not in the local paper account), and the next review lists it, or lists why it could not be armed. Do not report the position as unprotected because of this refusal.`;

test('a stop loss with nothing held, bought or covered: the new sentence, no "Cancel one first"',()=>{
  const r=world()(order());assert.equal(r.status,'rejected');assert.equal(r.reason,STOP);assert.doesNotMatch(r.reason,/Cancel one first/);
});
test('take_profit and exit in the same case: nothing to cover, armed once held; the app arms only a stop loss by itself',()=>{
  for(const purpose of ['take_profit','exit']){const r=world()(order({purpose,conditions:[{expr:`price("${SYM}")`,op:'>=',value:11000}]}));assert.equal(r.status,'rejected');
    assert.equal(r.reason,`No shares of ${SYM} are held yet, so there is nothing for this ${purpose} order to cover; it can be armed once shares are held. The app arms only a stop loss by itself, from a cash Buy's plan stopPrice, when the purchase is proposed.`);}
});
test('other cases keep today\'s sentence: some held, or some covered',()=>{
  // Shares held, request beyond them.
  const held=world()(order({quantity:5}),{held:2});assert.equal(held.reason,`2 shares of ${SYM} are held, and armed stop_loss orders already cover 0 (none); this would cover 5. Cancel one first, or send the identical order again to extend it.`);
  // Some covered: a stop for the 2 held is armed, then another for 2 more.
  const arm=world();const first=arm(order({quantity:2}),{held:2});assert.equal(first.status,'armed');
  const second=arm(order({quantity:2,conditions:[{expr:`price("${SYM}")`,op:'<=',value:8800}]}),{held:2});assert.match(second.reason,/^2 shares of 990101 are held, and armed stop_loss orders already cover 2 \(C-[0-9a-f]{6}\); this would cover 4\. Cancel one first/);
});
test('a stop linked to an open purchase with nothing held is armed, not refused (the plan stop path)',()=>{
  const r=world()(order(),{link:{id:'P-1',market:'KR',quantity:3}});assert.equal(r.status,'armed');
});
