// Discover's index candles: the screen's pure helpers (2026-12-12). Invented levels.
import test from 'node:test';import assert from 'node:assert/strict';
import {INDICES,movingAverage,changeAt,tileFigures,periodLabel,axisLabel,sparkPath,signed,askChartAgain} from '../src/index-candles.mjs';
import {createRequire} from 'node:module';const require=createRequire(import.meta.url);
test('the tiles are the nine indices the worker knows, with the benchmark labels',()=>{
  const {DOMESTIC,OVERSEAS}=require('../electron/kis-index.cjs'),{INDEXES}=require('../electron/performance.cjs');
  assert.deepEqual(INDICES.KR.map(x=>x.id).sort(),Object.keys(DOMESTIC).sort());assert.deepEqual(INDICES.US.map(x=>x.id).sort(),Object.keys(OVERSEAS).sort());
  for(const x of [...INDICES.KR,...INDICES.US])assert.equal(x.label,INDEXES[x.id].label);});
test('moving averages are null until enough candles',()=>{assert.deepEqual(movingAverage([1,2,3,4,5],3),[null,null,2,3,4]);assert.deepEqual(movingAverage([5],5),[null]);});
test('change against the previous close; tile figures from the last two candles and the last 30 closes',()=>{
  const rows=Array.from({length:40},(_,i)=>({day:`2026-10-${String(i+1).padStart(2,'0')}`,open:100,high:110,low:90,close:100+i}));
  assert.equal(changeAt(rows,0),null);const c=changeAt(rows,1);assert.equal(c.abs,1);assert.equal(c.pct,1);
  const f=tileFigures(rows);assert.equal(f.level,139);assert.equal(f.change,1);assert.equal(f.closes.length,30);assert.equal(tileFigures([]),null);
  assert.equal(tileFigures([rows[0]]).change,null);});
test('candles are named by their period, never by KIS row dates',()=>{
  assert.equal(periodLabel('2026-12-07','W'),'Week of Dec 7, 2026');assert.equal(periodLabel('2026-12-01','M'),'Dec 2026');assert.equal(periodLabel('2026-12-11','D'),'Dec 11, 2026');
  assert.equal(axisLabel('2026-12-01','M',false),'Dec 26');assert.equal(axisLabel('2026-12-07','W',true),'Dec 7, 2026');});
test('sparkline path and signed figures',()=>{assert.equal(sparkPath([1],84,26),null);assert.match(sparkPath([1,3,2],84,26),/^M2\.0,24\.0L42\.0,2\.0L82\.0,13\.0$/);
  assert.equal(signed(-1234.5),'−1,234.50');assert.equal(signed(0),'0.00');assert.equal(signed(null),'—');});
test('the minute timer: a Day chart always, any chart before the open, a Week or Month chart in session not',()=>{
  assert.equal(askChartAgain('D',true),true);assert.equal(askChartAgain('D',false),true);
  for(const p of ['W','M']){assert.equal(askChartAgain(p,false),true,p+' closed: asked, so the open is noticed');assert.equal(askChartAgain(p,true),false,p+' in session');}});
