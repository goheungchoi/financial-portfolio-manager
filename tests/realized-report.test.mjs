// Item 1, step 3: what the realized P&L tiles of both markets say (src/realized-report.mjs). Invented figures only.
import test from 'node:test';import assert from 'node:assert/strict';
import {sideOf,unreadText,combinedReason,reportMeta,usRows} from '../src/realized-report.mjs';
const kr={startDate:'2026-06-01',endDate:'2026-06-15',retrievedAt:'2026-06-15T03:00:00Z',environment:'live',records:[],summary:{realized:10000,fee:10,tax:5,returnPct:1}};
const us={startDate:'2026-06-01',endDate:'2026-06-15',retrievedAt:'2026-06-15T03:00:05Z',environment:'live',unreadable:0,records:[{tradeDate:'2026-06-10',symbol:'ABCD',name:'Fixture A',realized:4.5,sellCost:0.5,rate:1000,realizedKRW:4500},{tradeDate:'',symbol:'X',realized:1}],summary:{realized:4.5,sellCost:0.5,returnPct:2,realizedKRW:4500}};

test('both markets read: each side its own report, nothing stale',()=>{
  const d={...kr,us,combined:{realizedKRW:14500,reason:null}};
  assert.deepEqual(sideOf(d,'KR'),{report:d,staleAt:null,error:null});assert.deepEqual(sideOf(d,'US'),{report:us,staleAt:null,error:null});
  assert.equal(usRows(us).length,1,'a row without its U.S. trade date is not listed');
});
test('a side not read is never shown as zero: its code, or "Not read yet" on an opening with one market kept',()=>{
  const usOnly={us,usSavedAt:111,combined:{realizedKRW:null,reason:'KR_UNREAD'}};
  assert.deepEqual(sideOf(usOnly,'KR'),{report:null,staleAt:null,error:null});assert.equal(unreadText('KR',null),'Not read yet');
  const krFailed={krError:'RATE_LIMITED',us,combined:{realizedKRW:null,reason:'KR_UNREAD'}};assert.equal(sideOf(krFailed,'KR').report,null);assert.equal(unreadText('KR','RATE_LIMITED'),'KIS asked to wait; try again shortly');
  assert.equal(unreadText('KR','SOMETHING_ELSE'),'Could not be read');
});
test('a failed side with a stored read shows that read with its time',()=>{
  const d={...kr,usError:'REQUEST_FAILED',usStale:{data:us,savedAt:222},combined:{realizedKRW:null,reason:'US_UNREAD'}};
  assert.deepEqual(sideOf(d,'US'),{report:us,staleAt:222,error:'REQUEST_FAILED'});
  const k={krError:'INCOMPLETE_HISTORY',krStale:{data:kr,savedAt:333},us};assert.deepEqual(sideOf(k,'KR'),{report:kr,staleAt:333,error:'INCOMPLETE_HISTORY'});
});
test('calm words for the U.S. side: a mock account, a refusal, too many rows',()=>{
  assert.equal(unreadText('US','FEATURE_UNAVAILABLE'),'Live accounts only');assert.equal(unreadText('US','BROKER_REJECTED'),'KIS gave no U.S. report');
  assert.equal(unreadText('US','INCOMPLETE_BALANCE'),'Too many rows; choose fewer days');assert.equal(unreadText('US','REQUEST_FAILED'),'Could not be read');
});
test('the combined total\'s reason in plain words',()=>{
  assert.equal(combinedReason('KR_UNREAD'),'Korea was not read');assert.equal(combinedReason('US_UNREAD'),'U.S. was not read');
  assert.equal(combinedReason('RATE_MISSING'),'A U.S. sale has no KIS exchange rate');assert.equal(combinedReason('UNREADABLE_ROWS',1),'1 U.S. row could not be read');assert.equal(combinedReason('UNREADABLE_ROWS',3),'3 U.S. rows could not be read');
  assert.equal(combinedReason(undefined),'Not available');
});
test('the period and read time come from Korea, or from the U.S. when Korea was not read',()=>{
  assert.equal(reportMeta({...kr,us}).retrievedAt,kr.retrievedAt);assert.equal(reportMeta({krError:'X',us}).retrievedAt,us.retrievedAt);assert.equal(reportMeta({krError:'X',us}).startDate,'2026-06-01');
  assert.equal(reportMeta({usStale:{data:us,savedAt:1},krError:'X'}).endDate,'2026-06-15');assert.equal(reportMeta(null).retrievedAt,null);
});
