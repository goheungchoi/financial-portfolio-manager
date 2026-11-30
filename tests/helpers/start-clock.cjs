// A test file whose fixtures carry fixed dates (a lesson's expiry, a short's loan date, an episode's day) runs as if the
// day were the one it was written for: Date starts at `iso` and keeps running from there, so elapsed time still passes.
// Called at the top of the file, before anything reads the clock. Timers and performance are untouched.
// Found 2026-12-01: fixtures with fixed dates failed as the real clock passed them (a reversal window, a lesson's expiry,
// a loan's end), while the app was right.
module.exports=function startClock(iso){const target=Date.parse(iso);if(!Number.isFinite(target))throw new Error('startClock needs an ISO time');
  if(globalThis.Date.startClock)return;const RealDate=Date;const delta=target-RealDate.now();
  class StartedDate extends RealDate{constructor(...args){super(...(args.length?args:[RealDate.now()+delta]));}static now(){return RealDate.now()+delta;}}
  StartedDate.startClock=iso;globalThis.Date=StartedDate;};
