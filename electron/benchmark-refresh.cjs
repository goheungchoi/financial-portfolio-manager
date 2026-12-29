// Which benchmark indexes to read, and reading them. An index KIS answers wrongly or with an empty newest page does not
// hold back the others: it is noted in `bad` (index -> {code, at}) and read again on its own after an hour, while the
// others keep their six-hour period. Any other failure (the connection, a rate limit) ends the round, as before.
const HOUR=3600000,PERIOD=6*HOUR,RETRY=HOUR;
const BAD=new Set(['EMPTY_REPLY','INVALID_RESPONSE']);
// The indexes due now: all of them, those whose retry is due, or none ([]). at: when the last whole round ended.
function dueIndexes({indexes,at,bad,now=Date.now(),closedSince}){
  if(now-at>PERIOD||closedSince(at,now))return [...indexes];return indexes.filter(i=>bad.has(i)&&now-bad.get(i).at>=RETRY);}
// One round, one index after another. Returns nothing; `bad` says what failed.
// health: which sources answer (source-health.cjs), one row per index.
async function readIndexes({indexes,startOf,end,request,save,current=()=>true,bad,clock=Date.now,health=null}){
  for(const index of indexes){let rows;
    try{rows=await request({index,start:startOf(index),end});}
    catch(error){const code=error?.code??error?.message;health?.fail('INDEX',index,error);if(!BAD.has(code))throw error;bad.set(index,{code,at:clock()});continue;}
    if(!current())throw new Error('ACCOUNT_CHANGED');save(index,rows);bad.delete(index);health?.ok('INDEX',index);}}
module.exports={dueIndexes,readIndexes,PERIOD,RETRY};
