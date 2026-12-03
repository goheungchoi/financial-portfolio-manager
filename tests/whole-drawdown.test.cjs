// The whole account's drawdown as the main drawdown (2026-12-03, the user: "I want the whole account figure shown as the
// main drawdown. Also, I want the agents to see the main drawdown as well."; artifacts/reviews/2026-12-03-whole-drawdown).
// A combined review's performance.history is {ALL, KR, US}: ALL is the COMBINED series (both markets in won, moves
// between the sides not flows), with no benchmark and its drawdown since recording began. No broker, no AI.
const test=require('node:test');const assert=require('node:assert/strict');const {DatabaseSync}=require('node:sqlite');
const fs=require('node:fs');const path=require('node:path');
const P=require('../electron/performance.cjs');const {PerformanceHistory,wholeAccountPerformance,reviewPerformance,WHOLE_ACCOUNT_BASIS}=P;
const at=day=>Date.parse(day+'T06:00:00Z');
// Korea ₩1,000,000; then ₩260,000 moved to the U.S. side ($200 at 1,300); then the U.S. side loses $50.
function world(){let now=at('2026-10-01');const db=new DatabaseSync(':memory:');const perf=new PerformanceHistory(db,()=>now);
  const day=(d,KRW,USD,fx=1300)=>{now=at(d);perf.record('acct',{totals:{KRW,USD,equityKRW:KRW+USD*fx},cash:{KRW,USD},fx:{usdKRW:fx},rows:[]});};
  day('2026-10-01',1000000,0);day('2026-10-02',740000,200);
  perf.addFlow('acct',{day:'2026-10-02',market:'KR',amount:-260000,note:'To U.S.',transfer:true});perf.addFlow('acct',{day:'2026-10-02',market:'US',amount:200,note:'From Korea',transfer:true});
  day('2026-10-05',740000,150);return {db,perf};}
const combined=perf=>perf.summary('acct','COMBINED',null,{unresolved:'exclude'});

test('ALL: the whole account in won; a move between the sides is not a gain or loss; a U.S. loss is a small share of it',()=>{
  const {perf}=world();const w=wholeAccountPerformance(combined(perf));const us=reviewPerformance(perf.summary('acct','USD',P.benchmarkFor('USD'),{unresolved:'exclude'}));
  assert.equal(w.basis,WHOLE_ACCOUNT_BASIS);assert.equal(w.currency,'KRW');assert.equal(w.benchmark,null);
  assert.ok(w.timeWeightedReturns.length>0&&w.timeWeightedReturns.every(p=>p.benchmarkPct===null),'no benchmark for an account of both markets');
  assert.equal(w.drawdownSinceStart.from,'2026-10-01');assert.equal(w.drawdownSinceStart.currentDrawdownPct,-6.5,'−$50 × 1,300 of ₩1,000,000');assert.equal(w.drawdownSinceStart.maxDrawdownPct,-6.5);
  assert.equal(w.risk.currentDrawdownPct,-6.5,'3M risk is the same window here');
  assert.equal(us.risk.currentDrawdownPct,-25,'the U.S. side alone: −$50 of $200');
  const kr=reviewPerformance(perf.summary('acct','KRW',P.benchmarkFor('KRW'),{unresolved:'exclude'}));assert.equal(kr.risk.currentDrawdownPct,0,'the transfer out is not a Korean loss');
});
test('ALL: reliability counts both markets\' unconfirmed money changes; with none it is reliable',()=>{
  const {perf}=world();assert.deepEqual(wholeAccountPerformance(combined(perf)).returnReliability,{reliable:true});
  const w=wholeAccountPerformance(combined(perf),{unconfirmed:[{day:'2026-10-05',amount:12.5,currency:'USD'}]});
  assert.equal(w.returnReliability.reliable,false);assert.match(w.returnReliability.reasons[0],/detected deposit of \$12\.50 on 2026-10-05/);
  assert.ok(!/Korean value may be understated/.test(JSON.stringify(w)),'the Korean uncertain funding is not a reason for the whole account');
});
test('ALL: a broken chain gives no drawdown, with the reason',()=>{
  const {perf}=world();const s=combined(perf);s.analytics.All={...s.analytics.All,currentDrawdownPct:null,maxDrawdownPct:null,chainBrokenFrom:'2026-10-02'};
  assert.deepEqual(wholeAccountPerformance(s).drawdownSinceStart,{from:'2026-10-01',currentDrawdownPct:null,maxDrawdownPct:null,unavailable:'a day without a return on 2026-10-02 breaks the time-weighted chain'});
});
test('compression keeps ALL\'s basis and drawdownSinceStart; an unavailable or empty entry is left as it is',()=>{
  const {COMPRESS}=require('../electron/review-context.cjs');const squeeze=COMPRESS.find(([k])=>k==='performance')[1];
  const {perf}=world();const w=wholeAccountPerformance(combined(perf));
  const out=squeeze({dailyBaseline:1,history:{ALL:w,KR:null,US:{unavailable:'x'}}});
  assert.deepEqual(Object.keys(out.history),['ALL','KR','US'],'ALL first');assert.equal(out.history.ALL.basis,WHOLE_ACCOUNT_BASIS);assert.deepEqual(out.history.ALL.drawdownSinceStart,w.drawdownSinceStart);
  assert.equal(out.history.ALL.risk.currentDrawdownPct,-6.5);assert.equal(out.history.KR,null);assert.deepEqual(out.history.US,{unavailable:'x'});
  const us=reviewPerformance(perf.summary('acct','USD',P.benchmarkFor('USD'),{unresolved:'exclude'}));assert.equal('basis' in squeeze({history:{US:us}}).history.US,false,'a market entry gains no key');
});
test('dry-run summary shows ALL\'s drawdown when the context has it, and no ALL otherwise',()=>{
  const {dryRunSummary}=require('../electron/automation.cjs');const {perf}=world();const w=wholeAccountPerformance(combined(perf));
  const withAll=dryRunSummary({environment:'kis-combined',performance:{history:{ALL:w,KR:null,US:null}}});assert.deepEqual(withAll.performance.ALL.drawdownSinceStart,w.drawdownSinceStart);
  assert.deepEqual(Object.keys(dryRunSummary({environment:'kis-combined',performance:{history:{KR:null,US:null}}}).performance),['KR','US']);
  assert.deepEqual(dryRunSummary({environment:'kis-combined',performance:{history:{ALL:{unavailable:'gone'},KR:null,US:null}}}).performance.ALL,{unavailable:'gone'},'a failed ALL keeps its reason');
});
test('wiring: main reads ALL from the COMBINED series with no benchmark (exclude); a combined review reads it on its own, first',()=>{
  const read=f=>fs.readFileSync(path.join(__dirname,'..',f),'utf8');const main=read('electron/main.cjs'),auto=read('electron/automation.cjs');
  assert.match(main,/if\(market==='ALL'\)\{const w=performance\.summary\(account,'COMBINED',null,\{unresolved:'exclude'\}\);if\(!w\.start\)return null;/);
  assert.match(main,/wholeAccountPerformance\(w,\{unconfirmed:performance\.flows\(account\)\.filter\(f=>f\.detected&&!f\.transfer\)/);
  assert.match(auto,/if\(context\.environment==='kis-combined'&&history&&!history\.unavailable\)\{let all;try\{all=this\.performanceSummary\?\.\('ALL'\)\?\?null;\}catch\{all=\{unavailable:'The whole account\\'s performance could not be read\.'\};\}if\(all\)history=\{ALL:all,\.\.\.history\};\}/);
});
test('screens: Home names the series of its drawdown; the drawdown chart names its series',()=>{
  const read=f=>fs.readFileSync(path.join(__dirname,'..',f),'utf8');const home=read('src/Home.tsx'),page=read('src/AccountPerformance.tsx'),charts=read('src/PerfCharts.tsx');
  assert.match(home,/const peakLabel=summary\.kind==='COMBINED'\?'Whole account from peak':'Korea from peak'/);assert.ok(!home.includes('From return peak'));
  assert.match(page,/<DrawdownChart series=\{kind==='COMBINED'\?'Whole account drawdown':kind==='USD'\?'U\.S\. drawdown':'Korea drawdown'\}/);
  assert.match(charts,/label=\{`\$\{series\} from peak, worst/);
});
