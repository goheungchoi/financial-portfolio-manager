// The scout's current core as it was before item 8 stage (a) (scout 2026-11-25b, 9,726 characters): its edits undone, so
// tests that rebuild an earlier text (tests/review-instructions.test.cjs) keep their pinned values.
const ADDED=' horizonDays is how many days from now you plan to hold the target, or null when you do not plan a period. horizonGroups lists your own groups of targets by holding period, at most six: each has a short name of your choosing (at most 24 characters) and plannedPct, the share of the whole account\'s total equity that you intend for it (every market in the plan, not only the markets this run studied), or null. Cash is cashTargetPct, not a group. horizonGroup is the name of the group in horizonGroups that the target belongs to, or null. A target\'s name is at most about 60 characters, its thesis at most about 400 and its risks at most about 300; longer text is cut.';
const CHANGED=[
  ['summary explains the overall view in a few sentences, at most about 900 characters; focus tells the trading reviews what to watch next (prices, events, conditions), at most about 400 characters.','summary explains the overall view in a few sentences; focus tells the trading reviews what to watch next (prices, events, conditions).'],
  ['in briefAnswers, at most about 400 characters each: what you found','in briefAnswers: what you found'],
  ['in substitutions (why at most about 200 characters; each alternative\'s exposure about 160 and reason about 240), including','in substitutions, including'],
  ['Write retrospective, at most about 500 characters: one to three sentences','Write retrospective: one to three sentences']];
function beforeItem8(core){let s=core;const once=(a,b)=>{if(s.split(a).length!==2)throw new Error('item 8 text not found once: '+a.slice(0,50));s=s.replace(a,()=>b);};
  once(ADDED,'');for(const [now,before] of CHANGED)once(now,before);return s;}
module.exports={beforeItem8};
