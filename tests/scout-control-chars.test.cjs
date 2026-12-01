// Control characters (other than tab and newline) are removed from every scout text field and from the phone's replies
// (found 2026-12-01: a stored target's risks ended in a NUL from the model's answer). Made-up stocks and texts.
const test=require('node:test'),assert=require('node:assert/strict');
const S=require('../electron/scout.cjs');const C=require('../electron/phone-commands.cjs');
const BAD=/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
const dirty=t=>`${t}\u0000 with\u0007 bell\u001b and\u007f del`;

test('validatePlan: no control character survives in any text field; tab and newline are kept',()=>{
  const plan=S.validatePlan({summary:dirty('Summary.')+'\nLine two.\tTabbed.',cashTargetPct:10,focus:dirty('Focus.'),
    targets:[{symbol:'990001',name:dirty('Fixture'),role:'hold',targetWeightPct:5,thesis:dirty('Thesis.'),risks:'Risks.\u0000'}],
    briefAnswers:[{briefId:'b1',answer:dirty('Answer.')}],retrospective:dirty('Retro.'),
    substitutions:[{forSymbol:'990002',why:dirty('Why.'),alternatives:[{symbol:'990003',exposure:dirty('Exposure.'),verdict:'chosen',reason:dirty('Reason.')}]}]});
  const texts=[plan.summary,plan.focus,plan.retrospective,...plan.targets.flatMap(t=>[t.name,t.thesis,t.risks]),...plan.briefAnswers.map(a=>a.answer),
    ...plan.substitutions.flatMap(s=>[s.why,...s.alternatives.flatMap(a=>[a.exposure,a.reason])])];
  for(const t of texts)assert.ok(!BAD.test(t),JSON.stringify(t));
  assert.equal(plan.targets[0].risks,'Risks.','a NUL at the end');assert.match(plan.summary,/\nLine two\.\tTabbed\./,'tab and newline kept');
});

test('the phone: /scout and /decision replies carry no control character',()=>{
  const plan={summary:dirty('Summary.'),focus:dirty('Focus'),cashTargetPct:10,targets:[{symbol:'990001',name:dirty('Fixture'),role:'hold',targetWeightPct:5,thesis:dirty('Thesis.'),risks:dirty('Risks.')}]};
  const a={watchScope:()=>'kis',scoutStore:{recent:()=>[{timestamp:Date.parse('2026-12-01T00:00:00Z'),plan}]},
    reviewHistory:()=>[{timestamp:Date.parse('2026-12-01T00:00:00Z'),trigger:dirty('Scheduled'),model:'m',decision:{action:'Hold',explanation:dirty('Why.')}}]};
  for(const t of [C.scoutsText(a),C.scoutText(a,1),C.scoutText(a,1,'990001'),C.decisionsText(a),C.decisionText(a,1)])assert.ok(!BAD.test(t),JSON.stringify(t));
});
