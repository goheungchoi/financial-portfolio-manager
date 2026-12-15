// R4: the next review is told the previous review's time in Korean time (+09:00), the same instant as the stored one;
// the AI copied the UTC text ("20:21Z") into its explanations. Nothing else of previousReview changes.
const test=require('node:test');const assert=require('node:assert/strict');
const {MockKis}=require('./helpers/mock-kis.cjs');const {appHarness}=require('./helpers/app-harness.cjs');

test('previousReview.at is written with the Korean offset and parses to the stored time',async()=>{
  const m=new MockKis({kr:{cash:10000000},prices:{'005930':70000}});const h=appHarness({mock:m}).enable();const a=h.automation();a.requestReview=()=>{};
  h.decide({action:'Hold',symbol:'',quantity:0,explanation:'first'});await a.review('User request').catch(()=>{});
  const stored=JSON.parse(h.db.prepare('SELECT payload FROM reviews').get().payload).timestamp;
  let ctx=null;const provider=a.provider;a.provider={...provider,request:async(op,p)=>{if(op==='decision')ctx??=p.context;return provider.request(op,p);}};
  h.decide({action:'Hold',symbol:'',quantity:0,explanation:'second'});await a.review('User request').catch(()=>{});
  assert.match(ctx.previousReview.at,/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}\+09:00$/);assert.equal(Date.parse(ctx.previousReview.at),stored,'the same instant');
  const seoul=new Date(stored).toLocaleString('sv-SE',{timeZone:'Asia/Seoul'}).replace(' ','T');assert.equal(ctx.previousReview.at.slice(0,19),seoul,'the clock time a Korean reader sees');
  assert.equal(ctx.previousReview.action,'Hold');
});
