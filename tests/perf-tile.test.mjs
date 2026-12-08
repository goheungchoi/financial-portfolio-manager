import test from 'node:test';
import assert from 'node:assert/strict';
import {startLine,SIDE_NOTE} from '../src/perf-tile.mjs';

const fmt=v=>`₩${Math.round(v).toLocaleString('en-US')}`;
const points=[{day:'2026-06-01',value:1000},{day:'2026-06-02',value:1500},{day:'2026-06-03',value:1800}];

test('whole account: start value, deposits less withdrawals, no corrections part when zero', () => {
  assert.equal(startLine({kind:'COMBINED',start:'2026-06-01',points,flows:500,corrections:0},fmt),'Started with ₩1,000 on 2026-06-01 · deposits less withdrawals ₩500');
});

test('whole account with more taken out than put in reads withdrawals less deposits', () => {
  assert.equal(startLine({kind:'COMBINED',start:'2026-06-01',points,flows:-200,corrections:0},fmt),'Started with ₩1,000 on 2026-06-01 · withdrawals less deposits ₩200');
});

test('a market series reads net money in or out, and corrections when not zero', () => {
  assert.equal(startLine({kind:'KRW',start:'2026-06-02',points,flows:300,corrections:-40},fmt),'Started with ₩1,500 on 2026-06-02 · net money in ₩300 · corrections ₩-40');
  assert.equal(startLine({kind:'USD',start:'2026-06-02',points,flows:-300,corrections:0},fmt),'Started with ₩1,500 on 2026-06-02 · net money out ₩300');
  assert.match(SIDE_NOTE,/Korean and U\.S\. sides/);
});

test('a series that starts at zero says so; the parts show whatever the P/L is', () => {
  const zero=[{day:'2026-06-05',value:0},{day:'2026-06-06',value:90}];
  assert.equal(startLine({kind:'USD',start:'2026-06-05',points:zero,flows:100,corrections:0},fmt),'Started with ₩0 on 2026-06-05 · net money in ₩100');
});

test('no start point or start day: the start part is left out, never a made-up value', () => {
  assert.equal(startLine({kind:'COMBINED',start:'2026-05-01',points,flows:0,corrections:0},fmt),'deposits less withdrawals ₩0');
  assert.equal(startLine({kind:'KRW',start:null,points:undefined,flows:undefined,corrections:undefined},fmt),'net money in ₩0');
});
