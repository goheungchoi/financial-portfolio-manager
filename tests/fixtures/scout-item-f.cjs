// Item F (scout 2026-12-03): the target-weight sentence of the scout core, before and after. beforeF(core) gives the core
// as it was at 'scout 2026-12-01b', so the older text checks still apply byte for byte.
const OLD="targetWeightPct is the intended share of total equity in the native market, or null when unsure. cashTargetPct is the intended cash share or null.";
const NEW="targetWeightPct is the intended share of the whole account's total equity (every market in the plan, in won at the context's rate), or null when unsure; the targets and cashTargetPct are shares of the same whole, so with the groups they should not add to more than 100. cashTargetPct is the intended cash share of the whole account, or null.";
function beforeF(core){if(core.split(NEW).length!==2)throw new Error('item F sentence not found once');return core.replace(NEW,()=>OLD);}
module.exports={OLD,NEW,beforeF};
