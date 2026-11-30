// The review's context says when the app stops tracking and revising orders today (ordersTrackedUntil, next to the
// session's endsAt; the regular session only), so a stop time can be chosen against it (review of item 5, 2026-12-01:
// a stop time from that moment up to the close is acted on up to 90 seconds before it). Context data only: the
// instruction texts, versions and fingerprints are unchanged.
const test=require('node:test'),assert=require('node:assert/strict');
const MS=require('../electron/market-sessions.cjs');const {OverseasClient}=require('../electron/kis-overseas.cjs');
const kst=s=>Date.parse(s+':00+09:00');

test('the regular session carries the moment the app stops tracking orders; an extended session does not',()=>{
  const kr=MS.tradableNow('KR',kst('2026-11-25T10:00'),{environment:'mock'});
  assert.equal(kr.id,'krx-regular');assert.equal(kr.appEndAt,kst('2026-11-25T15:20'));assert.equal(kr.endAt,kst('2026-11-25T15:30'));
  const us=MS.tradableNow('US',kst('2026-11-26T01:00'),{environment:'mock'});// 11:00 in New York, a Wednesday
  assert.equal(us.id,'us-regular');assert.equal(us.endAt-us.appEndAt,10*60000,'10 minutes before the U.S. close');
  assert.equal(us.appEndAt,MS.marketStatus('US',kst('2026-11-26T01:00'),{environment:'mock'}).regular.appEndAt,'the tracker\'s own value');
  const nxt=MS.tradableNow('KR',kst('2026-10-13T19:00'),{environment:'live',enabled:{krNxt:true}});
  assert.equal(nxt.id,'nxt-after');assert.equal('appEndAt' in nxt,false,'no field for an extended session');
});

test('both markets\' review context put it next to endsAt',async()=>{
  // The U.S.: through the client's own context, regular and extended.
  const sess=MS.tradableNow('US',kst('2026-11-26T01:00'),{environment:'mock'});
  const self={balance:async()=>({holdings:[]}),clock:()=>new Date(kst('2026-11-26T01:00'))};
  const ctx=await OverseasClient.prototype.context.call(self,[],sess);
  assert.deepEqual(ctx.marketSession.session,{id:'us-regular',label:sess.label,regular:true,endsAt:sess.endAt,ordersTrackedUntil:sess.appEndAt});
  const ext=await OverseasClient.prototype.context.call(self,[],{id:'us-pre',label:'Pre-market',regular:false,endAt:1});
  assert.equal('ordersTrackedUntil' in ext.marketSession.session,false);
  // Korea: the worker builds the session from the same tradableNow (kis-worker.cjs, live-context).
  const src=require('node:fs').readFileSync(require.resolve('../electron/kis-worker.cjs'),'utf8');
  assert.match(src,/session:\{id:sess\.id,label:sess\.label,regular:sess\.regular,endsAt:sess\.endAt,\.\.\.\(sess\.regular&&Number\.isFinite\(sess\.appEndAt\)\?\{ordersTrackedUntil:sess\.appEndAt\}:\{\}\)\}/);
});

test('no instruction change: the versions and fingerprints are as before',()=>{
  const RI=require('../electron/review-instructions.cjs');
  assert.equal(RI.INSTRUCTIONS_VERSION,'review 2026-11-25.5');assert.equal(RI.fingerprint(),'1004c642ceabd60d');assert.equal(RI.fingerprint('proposed'),'4125be8df9bf2e10');
  assert.doesNotMatch(require('node:fs').readFileSync(require.resolve('../electron/review-instructions.cjs'),'utf8'),/ordersTrackedUntil/);
});
