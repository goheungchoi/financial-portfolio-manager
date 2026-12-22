// Order ticket, part 2: the engine's refusals reach the form in their own sentence (part 1 review 1, point 5). A code reaches
// the renderer only if main lets it through (the allowed lists of live:* and us:*), and the form words it from its map.
const test=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs');const path=require('node:path');
const read=f=>fs.readFileSync(path.join(__dirname,'..',f),'utf8');
test('PRICE_BOUND_REQUIRED passes main and has its sentence on the form; a refused ticket is said beside the button',()=>{
  const main=read('electron/main.cjs');const lists=[...main.matchAll(/const allowed=\[([^\]]+)\]/g)].map(m=>m[1]);
  const order=lists.filter(l=>l.includes("'INVALID_ORDER'"));assert.equal(order.length,2,'live:* and us:*');for(const l of order)assert.ok(l.includes("'PRICE_BOUND_REQUIRED'"),l.slice(0,80));
  const form=read('src/LiveTrading.tsx');
  assert.ok(form.includes("PRICE_BOUND_REQUIRED:'Following the market needs a limit: the most you will pay, or the least you will accept for a sale.'"));
  assert.ok(form.includes("if(name==='propose'&&!reply.ok)setFormMessage(failure);"));
  assert.match(read('electron/activity-today.cjs'),/PRICE_BOUND_REQUIRED:'following the market needs a price limit'/);
});
test('the fixed hint says a short sale is not raised either (the user: "Never move it")',()=>{
  const form=read('src/LiveTrading.tsx');assert.ok(form.includes("SHORT_FIXED_NOTE=' The app does not raise it to the uptick floor either.'"));assert.equal((form.match(/SHORT_FIXED_NOTE/g)??[]).length,2);
});
