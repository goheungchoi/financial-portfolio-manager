import test from 'node:test';
import assert from 'node:assert/strict';
import {pageOf,rangeText,flowOrder} from '../src/page-slice.mjs';

test('pageOf: slices of 10, last page partial, range text as Discover showed it', () => {
  assert.deepEqual(pageOf(52,10,0),{page:0,pages:6,start:0,end:10});
  assert.deepEqual(pageOf(52,10,5),{page:5,pages:6,start:50,end:52});
  assert.equal(rangeText(pageOf(52,10,1),52),'11–20 of 52');
  assert.equal(rangeText(pageOf(52,20,2),52),'41–52 of 52');
});

test('pageOf: clamped when rows disappear, so a removal on the last page never leaves an empty page', () => {
  assert.deepEqual(pageOf(20,10,2),{page:1,pages:2,start:10,end:20},'asked past the end: the last page');
  assert.deepEqual(pageOf(21,10,2),{page:2,pages:3,start:20,end:21});
  assert.deepEqual(pageOf(20,10,2).page,1,'the one row on page 3 removed: page 2 shown');
  assert.deepEqual(pageOf(0,10,3),{page:0,pages:1,start:0,end:0},'nothing left: one empty page');
  assert.deepEqual(pageOf(5,10,-1),{page:0,pages:1,start:0,end:5},'never below the first page');
  assert.equal(pageOf(30,10,NaN).page,0);
});

test('flowOrder: newest first, rows waiting for Confirm on top, the engine list left as it was', () => {
  // The engine's order: oldest first by day, then by when recorded.
  const flows=[{id:'a',day:'2026-01-02'},{id:'b',day:'2026-01-05',detected:true},{id:'c',day:'2026-01-05'},{id:'d',day:'2026-01-09'},{id:'e',day:'2026-01-10',detected:true}];
  const before=JSON.stringify(flows);
  assert.deepEqual(flowOrder(flows).map(f=>f.id),['e','b','d','c','a']);
  assert.equal(JSON.stringify(flows),before,'not sorted in place');
  // 25 records, two detected (old ones): both on page 1, the rest newest first.
  const many=Array.from({length:25},(_,i)=>({id:String(i),day:`2026-02-${String(i+1).padStart(2,'0')}`,detected:i===1||i===3}));
  const first=flowOrder(many).slice(...Object.values(pageOf(25,10,0)).slice(2,4));
  assert.deepEqual(first.map(f=>f.id),['3','1','24','23','22','21','20','19','18','17']);
});

test('pageOf: Infinity asks for the last page (a table opened on its newest rows), however many rows', () => {
  assert.deepEqual(pageOf(45,20,Infinity),{page:2,pages:3,start:40,end:45});
  assert.deepEqual(pageOf(20,20,Infinity),{page:0,pages:1,start:0,end:20});
  assert.deepEqual(pageOf(0,20,Infinity),{page:0,pages:1,start:0,end:0});
});
