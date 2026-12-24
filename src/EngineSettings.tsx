import {useEffect,useState} from 'react';
import type {RuntimeConfig,RuntimeState} from './RuntimeSettings';
import {Card,Row,Switch,NumberField,Limit} from './SettingsUI';
import * as PR from './price-review-rows';
import {Note} from './Note';
import {Guardrails} from './Guardrails';
import {KeepWorking} from './KeepWorking';
import {TokenSaving} from './TokenSaving';
import {PhoneControl} from './PhoneControl';
import {useDraftState,setDraft} from './useDraftState';
import {AGENT_KEYS as DRAFT_KEYS,claudeGateText,effortOptions} from './agentDraft.mjs';
import {isClaudeModel,modelName,CLAUDE_TRADING,claudeModelsFor} from './model-company.mjs';
type Edit=(key:keyof RuntimeConfig,value:string|number|boolean)=>void;
type Props={state:RuntimeState;config:RuntimeConfig;busy:boolean;dirty:boolean;edit:Edit;setModel(model:string):void;onReview():void;onState(state:RuntimeState):void;onNavigate?(tab:string):void};
const usd=(micro:number)=>`$${(micro/1e6).toFixed(2)}`;
// Engine settings in four tabs (step A3, artifacts/reviews/2026-11-12-engine-settings/plan.md). Only the open tab is
// rendered; the draft lives in RuntimeSettings, so switching tabs keeps unsaved changes, and the open tab is kept for
// the session like Journal's.
export const ENGINE_TABS=['Trading','Agents','Schedule and triggers','Alerts'] as const;
type Tab=typeof ENGINE_TABS[number];
const cap=(v:string)=>v[0].toUpperCase()+v.slice(1);
const hourLabel=(h:number)=>String(h).padStart(2,'0')+':00 KST';
// Scheduled scout runs by market event (step A4, electron/scout-timing.cjs): key, title, hint.
const SCOUT_SLOTS:['scoutBeforeKrOpen'|'scoutAfterKrOpen'|'scoutKrMidday'|'scoutBeforeUsOpen',string,string][]=[
  ['scoutBeforeKrOpen','Before Korea opens','20 minutes before the open. The plan is ready at the open, without the day\'s market data.'],
  ['scoutAfterKrOpen','After Korea opens','Once the day\'s breadth and investor flows are in. Researches Korea.'],
  ['scoutKrMidday','Korea midday','4 hours after the open. Researches Korea.'],
  ['scoutBeforeUsOpen','Before the U.S. opens','30 minutes before the U.S. open. Researches the U.S.']];
export function EngineSettings(props:Props){
  const {state,busy,dirty,onReview}=props;
  const [saved,setTab]=useDraftState<string>('engine:tab','Trading');const tab:Tab=(ENGINE_TABS as readonly string[]).includes(saved)?saved as Tab:'Trading';
  return <div className="engine-settings" aria-label="Engine settings">
    <div className="settings-jump"><div className="segmented engine-tabs" role="tablist" aria-label="Engine sections">{ENGINE_TABS.map(t=><button key={t} role="tab" aria-selected={tab===t} onClick={()=>setTab(t)}>{t}</button>)}</div>
      <button className="primary" disabled={busy||state.busy||dirty} title={dirty?'Save or discard your changes before reviewing':'Run one review now with the saved settings'} onClick={onReview}>{state.busy?'Reviewing…':'Run portfolio review'}</button></div>
    <div className="engine-panel" role="tabpanel" aria-label={tab}>
      {tab==='Trading'&&<TradingTab {...props}/>}
      {tab==='Agents'&&<AgentsTab {...props}/>}
      {tab==='Schedule and triggers'&&<ScheduleTab {...props}/>}
      {tab==='Alerts'&&<AlertsTab {...props}/>}
    </div>
  </div>;
}

// M-6 (artifacts/reviews/2026-11-16-multi-order/m6-plan.md sections 1-2; the user's "A switch in settings"): several open
// orders, off by default, turned on only through its confirmation and off at once; and "Orders per review", which needs
// it. The ceiling is the trading model's (state.orderLimits, from ai-models.cjs orderCeiling); a saved number above it is
// kept and the ceiling used.
export const SEVERAL_OPEN_CONFIRM={title:'Turn on several open orders?',
  body:'Orders can be open for different stocks at the same time. This applies even at one order per review: an open order no longer blocks every other order. KIS\'s handling of several open orders has not yet been seen on your live account. You can turn it off again at any time.',
  more:['An unclear order blocks only its own stock and counts in full until it is resolved.','Funding and the deposit and withdrawal checks count every open order.','"Orders per review" is a separate setting, 1 unless you change it.']};
// ceiling: the smaller of the model's ceiling and the stocks a review is shown (state.orderLimits, automation.cjs
// universeLimit: 20 per market, holdings included; both markets 40). The planner's wording, 2026-11-17.
export function ordersHint({on,ceiling,model,saved}:{on:boolean;ceiling:number;model:string;saved:number}):string{
  if(!on)return 'Needs several open orders turned on.';
  if(ceiling<=1)return `${model} answers one order per review.`;
  return `Up to ${ceiling} with ${model}.${saved>ceiling?` Using ${ceiling}.`:''}`;}
// The More line on what a review can trade, for the account's scope.
export function universeLine(scope?:string):string{
  return scope==='both'?'A review can trade the stocks it is shown: at most 20 Korean and 20 U.S. stocks, your holdings included.'
    :scope==='us'?'A review can trade the stocks it is shown: at most 20 U.S. stocks, your holdings included.'
    :'A review can trade the stocks it is shown: at most 20 Korean stocks, your holdings included.';}
function SeveralOrders({state,config,busy,edit}:{state:RuntimeState;config:RuntimeConfig;busy:boolean;edit:Edit}){
  const [asking,setAsking]=useState(false);const lim=state.orderLimits;const model=lim?.model?modelName(lim.model):'The trading model';
  const on=config.severalOpenOrders===true,ceiling=Math.max(1,lim?.ceiling??1),saved=Number.isInteger(config.ordersPerReview)?config.ordersPerReview:1;
  return <>
    <Row title="Several open orders" hint={on?'Orders can be open for different stocks at the same time.':'One open order at a time. Off by default.'}><Switch label="Several open orders" disabled={busy||asking} checked={on} onChange={v=>v?setAsking(true):edit('severalOpenOrders',false)}/></Row>
    {asking&&<div className="notice" role="dialog" aria-label={SEVERAL_OPEN_CONFIRM.title}>
      <p><b>{SEVERAL_OPEN_CONFIRM.title}</b></p><p>{SEVERAL_OPEN_CONFIRM.body}</p>
      <details className="inline-help"><summary>More</summary><ul>{SEVERAL_OPEN_CONFIRM.more.map(t=><li key={t}>{t}</li>)}</ul></details>
      <div className="actions"><button className="primary" disabled={busy} onClick={()=>{edit('severalOpenOrders',true);setAsking(false);}}>Turn on</button><button disabled={busy} onClick={()=>setAsking(false)}>Cancel</button></div>
    </div>}
    <Row title="Orders per review" hint={ordersHint({on,ceiling,model,saved})}><NumberField label="Orders per review" min={1} max={Math.max(ceiling,saved)} value={saved} disabled={busy||!on||ceiling<=1} onChange={v=>edit('ordersPerReview',v)}/></Row>
    {on&&ceiling>1&&<details className="inline-help"><summary>More</summary><ul>
      <li>Closing orders (sales, repayments, covers) go first, then the others in the AI's order.</li>
      <li>Every order passes every check a single order passes; one that fails is skipped and the others go.</li>
      <li>An order not started within five minutes of the decision is not sent.</li>
      <li>{universeLine(lim?.scope)}</li></ul></details>}
  </>;
}
function TradingTab({state,config,busy,edit,onNavigate,onState}:Props){
  return <>
    <Card id="eng-guidelines" title="Agent guidelines" label="Guidelines" hint="Your goals in plain language. The AI reads them on every review.">
      <label className="guidelines-editor"><textarea aria-label="Agent guidelines" rows={4} maxLength={6000} value={config.guidelines??''} placeholder="Example: Concentrated positions are fine; protect gains when the outlook weakens." onChange={e=>edit('guidelines',e.target.value)}/></label>
    </Card>
    <Card id="eng-trading" title="Trading">
      <Row title="Portfolio" hint="Which account the AI manages"><select disabled={busy} aria-label="Portfolio scope" value={config.scope} onChange={e=>edit('scope',e.target.value)}><option value="paper">Paper (simulated)</option><option value="kis">Korea · KIS</option><option value="us">U.S. · KIS</option><option value="both">Korea + U.S. · KIS</option></select></Row>
      <Row title="Decision maker"><select disabled={busy} aria-label="Decision provider" value={config.provider} onChange={e=>edit('provider',e.target.value)}><option value="local" disabled={config.scope!=='paper'}>Rules only (no AI, paper)</option><option value="openai">AI model</option><option value="external">External agent</option></select></Row>
      <Row title="Scheduled reviews" hint={state.launch?.running?'Review on a timer and when prices move':'Takes effect when you press Start auto trading.'}><Switch label="Scheduled reviews" disabled={busy} checked={config.enabled} onChange={v=>edit('enabled',v)}/></Row>
      <Row title="Place orders automatically" hint={config.autoSubmit?'Orders that pass your limits are sent without asking':'Every AI order waits for your approval'}><Switch label="Place orders automatically" disabled={busy} checked={config.autoSubmit} onChange={v=>edit('autoSubmit',v)}/></Row>
      <Row title="Risk per trade" hint="Largest loss at the stop, as a share of equity. Sets the AI's position-size ceiling."><NumberField label="Risk per trade" min={0.1} max={20} step={0.1} unit="%" value={config.sizingRiskPct} disabled={busy} onChange={v=>edit('sizingRiskPct',v)}/></Row>
      <Row title="Stop distance" hint="Multiple of the daily average true range (ATR)."><NumberField label="Stop distance in ATR" min={0.5} max={5} step={0.5} unit="× ATR" value={config.sizingAtrMultiple} disabled={busy} onChange={v=>edit('sizingAtrMultiple',v)}/></Row>
      {/* B1: data sharing is per provider, on each provider's card in Connections. */}
      <Row block title="Data sharing" hint={`Per provider, in Connections · OpenAI ${config.shareKisWithOpenAI?'on':'off'}, Anthropic ${config.shareKisWithAnthropic?'on':'off'}`}><button className="link-button" onClick={()=>{setDraft('connections:ai-providers',true);onNavigate?.('Connections');}}>Open Connections</button></Row>
      <StartWithWindows/>
    </Card>
    <ExtendedSessions config={config} busy={busy} edit={edit} live={state.accountEnvironment==='live'}/>
    <Guardrails id="eng-guardrails" state={state} config={config} busy={busy} edit={edit}/>
    <Card id="eng-execution" title="Order execution" hint="How KIS orders are placed and kept until they fill.">
      <Row title="Follow the best price" hint={config.orderTracking?'Orders go in at the best bid (sell) or ask (buy) and move with it every 3 seconds until filled, within any bound the AI set. Orders you change in KIS are left to you.':'Orders stay at the price they were placed at.'}><Switch label="Follow the best price" disabled={busy} checked={config.orderTracking} onChange={v=>edit('orderTracking',v)}/></Row>
      <SeveralOrders state={state} config={config} busy={busy} edit={edit}/>
    </Card>
    <Card id="eng-conditional" title="Conditional orders" label="Conditional order settings" hint="Stop-loss, take-profit and entry orders the AI arms with conditions. They fire while auto trading is on (or stopped, if you keep them working) and the market is open, and still pass every risk check.">
      <Row title="Let the AI set conditional orders" hint="Off by default."><Switch label="Let the AI set conditional orders" disabled={busy} checked={config.conditionalOrders} onChange={v=>edit('conditionalOrders',v)}/></Row>
      {config.conditionalOrders&&<>
        <Row title="Submit them automatically" hint={config.autoSubmit?'Otherwise each one waits for your approval.':'Needs automatic submission in Trading. Until then each one waits for approval.'}><Switch label="Submit conditional orders automatically" disabled={busy} checked={config.conditionalAutoSubmit} onChange={v=>edit('conditionalAutoSubmit',v)}/></Row>
        <KeepWorking state={state} busy={busy} onState={onState}/>
        <Row title="Let stops trail" hint={config.trailingStops?'Stops the AI sets may follow the price up. Checked only while the app runs.':'Off by default.'}><Switch label="Let stops trail" disabled={busy} checked={config.trailingStops===true} onChange={v=>edit('trailingStops',v)}/></Row>
        <Row title="Largest order" hint="Share of account equity for one buy."><NumberField label="Largest conditional order" min={1} max={50} step={1} unit="%" value={config.conditionalMaxOrderPct} disabled={busy} onChange={v=>edit('conditionalMaxOrderPct',v)}/></Row>
        <Row title="Price drift allowed" hint="How far the limit may sit from the price when it fires."><NumberField label="Conditional order price drift" min={0.1} max={10} step={0.1} unit="%" value={config.conditionalMaxSlippagePct} disabled={busy} onChange={v=>edit('conditionalMaxSlippagePct',v)}/></Row>
        <Row title="Longest life" hint="Orders expire after this many hours."><NumberField label="Conditional order lifetime" min={1} max={336} unit="h" value={config.conditionalMaxHours} disabled={busy} onChange={v=>edit('conditionalMaxHours',v)}/></Row>
      </>}
    </Card>
  </>;
}

// One agent's Model and Effort rows (step A2 settings). "Same as the trading agent" follows the Trading review card.
// The hint shows what the agent runs on with the saved settings. Effort "None" is not offered where the engine refuses
// it: for the scout and the market narrative (they run with at least Low) and with GPT-6 Astra. Every draft edit runs
// through correctAgents (src/agentDraft.mjs, called by RuntimeSettings' edit), so an agent never stays on Astra with None.
// The select always shows the draft's value: a value the list would not offer is shown, marked, and cannot be picked.
type AgentKey='scout'|'narrative'|'compacting'|'reflection';
const AGENT_KEYS=DRAFT_KEYS as Record<AgentKey,[keyof RuntimeConfig,keyof RuntimeConfig]>;
function AgentModelRows({agent,name,state,config,busy,edit}:{agent:AgentKey;name:string}&Props){
  const [mk,ek]=AGENT_KEYS[agent];const model=String(config[mk]??'same'),effort=String(config[ek]??'same');
  const efforts=effortOptions(config,agent);
  const now=state.agentModels?.[agent];
  const pickModel=(v:string)=>edit(mk,v);
  // B3: a Claude model for these agents once a Claude dry run has completed on this account and the key is loaded.
  const anthropicKey=Boolean(state.providerStatus.anthropicConnected),measured=Boolean(state.claudeDryRun);const claudeOpen=anthropicKey&&measured;
  const claudeLabel=(id:string)=>modelName(id)+(claudeOpen?'':!anthropicKey?' · needs the Anthropic key in Connections':' · after a measured dry run');
  const resolvedModel=model==='same'?config.openaiModel:model,onClaude=isClaudeModel(resolvedModel);
  const blocked=onClaude?(!anthropicKey?'The Anthropic key is not loaded: this agent will not run.':!measured?claudeGateText(agent,resolvedModel):agent!=='narrative'&&!config.shareKisWithAnthropic?'Sharing KIS data with Anthropic is off: this agent will not run.':null):null;
  return <>
    <Row title="Model" hint={now?`Now ${modelName(now.openaiModel)} · ${cap(now.reasoningEffort)}`:undefined}><select aria-label={`${name} model`} disabled={busy} value={model} onChange={e=>pickModel(e.target.value)}><option value="same">Same as the trading agent</option><option value="gpt-6-luna">GPT-6 Luna</option><option value="gpt-6-sol">GPT-6 Sol</option><option value="gpt-6-astra">GPT-6 Astra</option><optgroup label="Anthropic">{claudeModelsFor(agent).map(id=><option key={id} value={id} disabled={!claudeOpen&&model!==id}>{claudeLabel(id)}</option>)}</optgroup></select></Row>
    {onClaude&&<p className={blocked?'notice':'muted'} aria-label={`${name} on Claude`}>{blocked??`Requests go to Anthropic and count against its limit${agent!=='narrative'?'; needs sharing KIS data with Anthropic':''}.`}{agent==='compacting'&&state.claudeReservation?.compactUpToUSD!=null?` One condensing can reserve up to $${state.claudeReservation.compactUpToUSD.toFixed(2)}.`:''}{resolvedModel==='claude-haiku-5-5'?' A wait Anthropic starts holds Claude reviews. Prompts over 100,000 tokens cost 5× more.':''}</p>}
    <Row title="Effort"><select aria-label={`${name} effort`} disabled={busy} value={effort} onChange={e=>edit(ek,e.target.value)}>{!efforts.includes(effort)&&<option value={effort} disabled>{cap(effort)} · not allowed with this model</option>}{efforts.map(v=><option key={v} value={v}>{v==='same'?'Same as the trading agent':cap(v)}</option>)}</select></Row>
  </>;
}

// Claude trading D-3: the trading model row's hint for Claude, by state (gate, dry run, first review).
// Each Claude model needs its own dry run (new Claude models M4), so a chosen one without it says so before the save.
function claudeHint(state:Props['state'],config:Props['config']){const t=state.claudeTrading;
  if(!t?.enabled)return 'Claude: dry run only for now (Dashboard → Dry run)';
  const chosen=config.openaiModel,open=CLAUDE_TRADING.filter(id=>t.ready?.[id]);
  if(isClaudeModel(chosen)&&chosen!==state.config.openaiModel&&!t.ready?.[chosen])return `${modelName(chosen)} needs a dry run on this version first (Dashboard → Dry run)`;
  // The saved model, not the draft: before the confirmed save, a Claude draft is not trading yet.
  if(isClaudeModel(state.config.openaiModel))return t.firstReview==='pending'?'Trades on Claude: no fallback. The first review waits for you on Home.':'Trades on Claude: no fallback. Reviews wait when Claude cannot answer.';
  return open.length?`${open.map(modelName).join(' and ')}: you confirm before it trades`:'A Claude model needs a dry run on this version first (Dashboard → Dry run)';}
function AgentsTab(props:Props){
  const {state,config,busy,edit,setModel}=props;
  const efforts=config.openaiModel==='gpt-6-astra'||isClaudeModel(config.openaiModel)?['low','medium','high']:['none','low','medium','high'];
  return <>
    <Card id="eng-model" title="Trading review" label="AI model" hint={state.providerStatus.aiConnected||state.providerStatus.anthropicConnected?'Decides Buy, Sell or Hold. The other agents can follow it.':'No AI key loaded. Add one in Connections.'}>
      <Row title="Model" hint={claudeHint(state,config)}><select aria-label="Trading model" disabled={busy} value={config.openaiModel} onChange={e=>setModel(e.target.value)}><optgroup label="OpenAI"><option value="gpt-6-luna">GPT-6 Luna</option><option value="gpt-6-sol">GPT-6 Sol</option><option value="gpt-6-astra">GPT-6 Astra</option></optgroup><optgroup label="Anthropic">{CLAUDE_TRADING.map(id=><option key={id} value={id} disabled={!state.claudeTrading?.enabled&&!isClaudeModel(config.openaiModel)}>{modelName(id)}{state.claudeTrading?.enabled?'':' · dry run only'}</option>)}</optgroup></select></Row>
      <Row title="Reasoning effort" hint="Higher is slower and costs more"><select aria-label="Reasoning effort" disabled={busy} value={config.reasoningEffort} onChange={e=>edit('reasoningEffort',e.target.value)}>{efforts.map(v=><option key={v} value={v}>{cap(v)}</option>)}</select></Row>
    </Card>
    <Card id="eng-scout-agent" title="AI scout" label="Scout agent" hint="Researches the market and writes the plan for the trading reviews. It never trades. When it runs: Schedule and triggers.">
      <AgentModelRows agent="scout" name="Scout" {...props}/>
    </Card>
    <Card id="eng-narrative" title="Market narrative" label="Narrative agent" hint="Summarises what is driving the market for the reviews. It never trades.">
      <Row title="Scheduled narrative" hint="Weekdays 08:30 and 16:30. Update now on Discover works either way."><Switch label="Scheduled market narrative" disabled={busy} checked={config.narrativeEnabled} onChange={v=>edit('narrativeEnabled',v)}/></Row>
      <AgentModelRows agent="narrative" name="Market narrative" {...props}/>
    </Card>
    <Card id="eng-compacting" title="Context compacting" hint="Shrinks research results that grow too large for a review.">
      <AgentModelRows agent="compacting" name="Context compacting" {...props}/>
    </Card>
    <Card id="eng-reflection" title="Reflection" label="Reflection agent" hint="After a trade closes, the AI drafts a lesson for you to approve.">
      <Row title="Post-trade reflection"><Switch label="Post-trade reflection" disabled={busy} checked={config.reflectionEnabled} onChange={v=>edit('reflectionEnabled',v)}/></Row>
      <AgentModelRows agent="reflection" name="Reflection" {...props}/>
      <Row block title="Reflection calls"><Limit label="Reflection calls per day" min={1} max={200} disabled={busy} unlimited={config.reflectionUnlimitedCalls} value={config.reflectionCallsPerDay} onUnlimited={v=>edit('reflectionUnlimitedCalls',v)} onValue={v=>edit('reflectionCallsPerDay',v)}/></Row>
      <Row block title="Reflection spending"><Limit label="Daily reflection budget (USD)" currency="USD" min={.01} max={100} step={.01} unit="USD" disabled={busy} unlimited={config.reflectionUnlimitedBudget} value={config.reflectionUSDPerDay} onUnlimited={v=>edit('reflectionUnlimitedBudget',v)} onValue={v=>edit('reflectionUSDPerDay',v)}/></Row>
    </Card>
    {/* B1: the daily limits are per provider and set in Connections; this card shows today's use. */}
    <Card id="eng-budget" title="Daily AI budget" aside={<span className="badge">Today {state.usage.calls} calls · {usd(state.usage.reservedMicro)}</span>} hint="A local estimate from reported tokens. Limits are per provider, in Connections.">
      {(['openai','anthropic'] as const).map(v=>{const u=state.usageByVendor?.[v]??{calls:0,reservedMicro:0};const name=v==='openai'?'OpenAI':'Anthropic';const lim=v==='openai'?{c:config.unlimitedCalls?null:config.maxCallsPerDay,d:config.unlimitedBudget?null:config.maxUSDPerDay}:{c:config.anthropicUnlimitedCalls?null:config.anthropicCallsPerDay,d:config.anthropicUnlimitedBudget?null:config.anthropicUSDPerDay};
        return <Row block key={v} title={name}><span className="muted" aria-label={`${name} usage today`}>{u.calls} of {lim.c??'no limit'} calls · {usd(u.reservedMicro)} of {lim.d==null?'no limit':`$${lim.d.toFixed(2)}`}</span></Row>;})}
      <details className="inline-help"><summary>Recent API calls</summary>{state.aiCalls?.length?<table className="compact-table" aria-label="Recent API calls"><thead><tr><th>Time</th><th>Model</th><th>Status</th><th>Tokens in / out</th><th>Cost</th></tr></thead><tbody>{state.aiCalls.map((c,i)=><tr key={i}><td>{new Date(c.timestamp).toLocaleTimeString()}</td><td>{c.model}{c.kind==='keep-alive'?' · kept instructions':''}</td><td>{c.status}</td><td>{c.usage?`${c.usage.inputTokens.toLocaleString()} / ${c.usage.outputTokens.toLocaleString()}`:'—'}</td><td>{c.estimatedMicro==null?`${usd(c.reservedMicro)} reserved`:`$${(c.estimatedMicro/1e6).toFixed(4)}`}</td></tr>)}</tbody></table>:<p className="muted">No calls yet.</p>}</details>
    </Card>
  </>;
}

// The review interval (2026-12-17): Fixed, or the AI within the user's range. Settings saved before the range show it as
// the engine reads them (normal up to 60, shortest min(5, normal), longest 60); editing one of the three numbers saves all three.
function intervalRange(c:RuntimeConfig){const legacy=!Number.isInteger(c.intervalShortest)||!Number.isInteger(c.intervalLongest);const normal=legacy?Math.min(60,c.intervalMinutes):c.intervalMinutes;
  return legacy?{normal,shortest:Math.min(5,normal),longest:60}:{normal,shortest:c.intervalShortest as number,longest:c.intervalLongest as number};}
function IntervalRows({state,config,busy,edit}:{state:RuntimeState;config:RuntimeConfig;busy:boolean;edit:Edit}){
  const auto=config.autoReviewInterval,r=intervalRange(config);
  const setRange=(k:'normal'|'shortest'|'longest',v:number)=>{const next={...r,[k]:v};edit('intervalMinutes',next.normal);edit('intervalShortest',next.shortest);edit('intervalLongest',next.longest);};
  // Turning AI adjusts on from Fixed is an edit of the range (the planner's ruling): Normal is the fixed number, Shortest
  // min(5, Normal), Longest max(60, Normal), so a fixed 90 stays 90. A saved range that still fits the number is kept.
  const toAuto=(on:boolean)=>{edit('autoReviewInterval',on);if(!on)return;const n=config.intervalMinutes,s=config.intervalShortest,l=config.intervalLongest;
    const fits=Number.isInteger(s)&&Number.isInteger(l)&&(n<5?s===n:(s as number)>=5&&(s as number)<=n)&&n<=(l as number);if(!fits){edit('intervalShortest',Math.min(5,n));edit('intervalLongest',Math.max(60,n));}};
  const over=(auto?Math.max(r.normal,r.longest):config.intervalMinutes)>60&&isClaudeModel(config.openaiModel);
  return <>
    <Row title="Review interval" hint={auto&&state.reviewInterval?.auto?`Now every ${state.reviewInterval.minutes} min. ${state.reviewInterval.reason}`:undefined}><select aria-label="Review interval mode" disabled={busy} value={auto?'auto':'fixed'} onChange={e=>toAuto(e.target.value==='auto')}><option value="fixed">Fixed</option><option value="auto">AI adjusts it within my range</option></select></Row>
    {!auto&&<Row title="Every"><NumberField label="Review interval" min={1} max={1440} unit="min" disabled={busy} value={config.intervalMinutes} onChange={v=>edit('intervalMinutes',v)}/></Row>}
    {auto&&<>
      <Row title="Normal" hint="Used until the AI changes it, and returned to afterwards"><NumberField label="Normal review interval" min={1} max={1440} unit="min" disabled={busy} value={r.normal} onChange={v=>setRange('normal',v)}/></Row>
      <Row title="Shortest" hint="Only while a holding is moving, for an hour or until its first review"><NumberField label="Shortest review interval" min={1} max={1440} unit="min" disabled={busy} value={r.shortest} onChange={v=>setRange('shortest',v)}/></Row>
      <Row title="Longest" hint="When little is happening"><NumberField label="Longest review interval" min={1} max={1440} unit="min" disabled={busy} value={r.longest} onChange={v=>setRange('longest',v)}/></Row>
      <details className="inline-help"><summary>More</summary><ul><li>Shortest equal to Normal: the AI never goes shorter. Longest equal to Normal: never longer.</li><li>A longer interval ends at the next market open.</li><li>Near the daily AI budget, scheduled reviews run at twice the interval, which can pass Longest.</li></ul></details>
    </>}
    {over&&<p className="muted small-line" aria-label="Interval cost note">Above 60 minutes, reviews lose the hourly cache discount, so each one costs more.</p>}
  </>;
}

function ScheduleTab({state,config,busy,edit}:Props){
  return <>
    <Card id="eng-schedule" title="Schedule">
      <IntervalRows state={state} config={config} busy={busy} edit={edit}/>
      <Row title="When markets are closed" hint={config.closedMarketReviews==='keep'?'Reviews follow the interval around the clock':config.closedMarketReviews==='off'?'No scheduled reviews until a market opens':'One review 10 minutes before the next open'}><select aria-label="Reviews while markets are closed" disabled={busy} value={config.closedMarketReviews} onChange={e=>edit('closedMarketReviews',e.target.value)}><option value="pre-open">Review once before the open</option><option value="off">Wait for the open</option><option value="keep">Keep the schedule</option></select></Row>
      <Row title="Holdings: price move trigger" hint="Review early when a holding moves this much"><NumberField label="Holdings price move trigger" min={.1} max={50} step={.1} unit="%" disabled={busy} value={config.eventTolerancePct} onChange={v=>edit('eventTolerancePct',v)}/></Row>
      <NotHeldRow state={state} config={config} busy={busy} edit={edit}/>
      <Row title="Review after an order update" hint={config.orderUpdateReviews?'A fill, cancellation or rejection starts a review':'Updates are seen at the next review'}><Switch label="Review after an order update" disabled={busy} checked={config.orderUpdateReviews===true} onChange={v=>edit('orderUpdateReviews',v)}/></Row>
    </Card>
    <Card id="eng-scout" title="AI scout runs" label="Scout settings" hint={state.scout?.blocked??(state.scout?.times.length?`Next: ${state.scout.times.join(', ')} KST. Its model is on the Agents tab.`:'When the scout researches the market. Its model is on the Agents tab.')}>
      <Row title="Scheduled scout runs" hint="On each market's trading days. Uses the daily AI budget."><Switch label="Scheduled scout runs" disabled={busy} checked={config.scoutEnabled} onChange={v=>edit('scoutEnabled',v)}/></Row>
      <Row title="Reviews can ask for a scout run" hint="When the plan looks stale. Up to 3 a day, at least 2 hours apart."><Switch label="Reviews can request a scout run" disabled={busy} checked={config.scoutAiRequests} onChange={v=>edit('scoutAiRequests',v)}/></Row>
      {config.scoutEnabled&&<>
        {SCOUT_SLOTS.map(([key,title,hint])=><Row key={key} title={title} hint={hint}><Switch label={title} disabled={busy} checked={config[key]} onChange={v=>edit(key,v)}/></Row>)}
        <details className="inline-help"><summary>More</summary>
          <Row title="After Korea opens: minutes after the open" hint="Default 60. The investor-flow lists are empty until about 09:20; the institution list fills by about 10:00."><NumberField label="Minutes after the Korean open" min={10} max={240} unit="min" disabled={busy} value={config.scoutAfterOpenMinutes} onChange={v=>edit('scoutAfterOpenMinutes',v)}/></Row>
          <Row title="Stocks per exchange for screens" hint="The largest by market value on each exchange get their daily history read each night, outside market hours. Default 300."><NumberField label="Stocks per exchange for screens" min={50} max={400} step={50} disabled={busy} value={config.screenStocksPerExchange} onChange={v=>edit('screenStocksPerExchange',v)}/></Row>
          <Row title="Include ETFs in screens" hint="Korean ETFs, by size. U.S. ETFs have no size list."><Switch label="Include ETFs in screens" disabled={busy} checked={config.screenEtfs} onChange={v=>edit('screenEtfs',v)}/></Row>
          <p className="muted">Times follow each exchange's calendar, including daylight saving and holidays. A run the app misses by more than 30 minutes is dropped, except that After Korea opens and Korea midday still run until the Korean close. A run within an hour of another scout run that researched the same market is skipped unless that market opened in between. The console says why.</p>
        </details>
      </>}
    </Card>
    <TokenSaving id="eng-saving" state={state} config={config} busy={busy} edit={edit}/>
  </>;
}

function AlertsTab({state,config,busy,dirty,edit,onState}:Props){
  const [preview,setPreview]=useState<string|null>(null);const [phoneNote,setPhoneNote]=useState('');
  const testPhone=async()=>{setPhoneNote('');try{const r=await window.portfolio?.testPhoneSnapshot();setPhoneNote(r?.ok?'Test snapshot queued. It should reach your phone within a few seconds.':r?.error==='NO_WEBHOOK'?'Add a webhook in Connections first.':'Turn on phone alerts and save first.');}catch{setPhoneNote('Could not reach the engine.');}};
  const loadPreview=async()=>{try{const digest=await window.portfolio?.previewDigest();setPreview(digest?.text??'Preview unavailable.');}catch{setPreview('Preview unavailable.');}};
  return <>
    <Card id="eng-alerts" title="Alerts">
      <Row title="Desktop alerts" hint="When orders fill, cancel or stop"><Switch label="Desktop alerts" disabled={busy} checked={config.desktopAlerts} onChange={v=>edit('desktopAlerts',v)}/></Row>
      <Row title="Phone alerts" hint={state.providerStatus.pushConnected?'Sent to your webhook':'Needs a webhook in Connections'}><Switch label="Phone alerts" disabled={busy} checked={config.mobileAlerts} onChange={v=>edit('mobileAlerts',v)}/></Row>
      {config.mobileAlerts&&<Row title="Snapshot on each trade" hint="Portfolio chart and the reason when a buy or sell fills"><Switch label="Snapshot on each trade" disabled={busy} checked={config.phoneSnapshots} onChange={v=>edit('phoneSnapshots',v)}/></Row>}
      {config.mobileAlerts&&config.phoneSnapshots&&<Row title="Show amounts" hint={config.phoneAmounts?'Won amounts and percentages':'Percentages only'}><Switch label="Show amounts in snapshots" disabled={busy} checked={config.phoneAmounts} onChange={v=>edit('phoneAmounts',v)}/></Row>}
      <Row title="Daily digest" hint="A summary of the day's reviews and orders"><Switch label="Send a daily digest" disabled={busy} checked={config.digestEnabled} onChange={v=>edit('digestEnabled',v)}/></Row>
      {config.digestEnabled&&<Row title="Digest time"><select aria-label="Daily digest time" disabled={busy} value={config.digestHour} onChange={e=>edit('digestHour',Number(e.target.value))}>{Array.from({length:24},(_,h)=><option key={h} value={h}>{hourLabel(h)}</option>)}</select></Row>}
      <div className="card-actions"><button disabled={busy} onClick={()=>void loadPreview()}>Preview today's digest</button></div>
      {preview&&<pre aria-label="Digest preview" className="digest-preview">{preview}</pre>}
      {config.mobileAlerts&&state.providerStatus.pushConnected&&<div className="card-actions"><button disabled={busy||dirty} onClick={()=>void testPhone()}>Send a test snapshot</button></div>}
      {phoneNote&&<p className="muted">{phoneNote}</p>}
      {config.mobileAlerts&&!state.providerStatus.pushConnected&&<div className="notice error">Phone alerts are on, but no webhook is set. Alerts are queued, not sent.</div>}
      {state.notifications.length>0&&<details className="inline-help"><summary>Phone alert outbox · {state.notifications.length}</summary>{state.notifications.map(item=><p key={item.id}>{item.delivered?'Delivered':item.attempts>=99?'Expired':item.attempts>=5?'Failed':'Queued'} · {item.message}</p>)}</details>}
    </Card>
    <PhoneControl state={state} config={config} busy={busy} edit={edit} onState={onState}/>
    <Card title="AI review alerts" hint="Price levels and moves the AI asked to be woken up for." aside={<button onClick={async()=>{const value=await window.portfolio?.resetReviewWatches();if(value)onState(value);}}>Reset to default alerts</button>}>
      {state.watches?.length?<ul className="watch-list">{state.watches.map(w=><li key={w.symbol}><b>{w.symbol}</b><span>{w.percent??state.config.eventTolerancePct}% move{w.price!=null?` · ${w.direction} ${w.price.toLocaleString()} ${/^\d{6}$/.test(w.symbol)?'KRW':'USD'}${w.priceFired?' (triggered)':''}`:''}</span><small>{w.reason}</small></li>)}</ul>:<p className="muted">Default movement threshold: {state.config.eventTolerancePct}%</p>}
    </Card>
  </>;
}

// Extended-hours trading, one switch per session. Live accounts only (KIS offers none of these sessions on mock accounts).
function ExtendedSessions({config,busy,edit,live}:{config:RuntimeConfig;busy:boolean;edit:Edit;live:boolean}){
  const row=(key:'sessionKrNxt'|'sessionUsPre'|'sessionUsAfter'|'sessionUsDaytime',title:string,hint:string)=><Row title={title} hint={hint}><Switch label={title} disabled={busy} checked={config[key]} onChange={v=>edit(key,v)}/></Row>;
  const any=config.sessionKrNxt||config.sessionUsPre||config.sessionUsAfter||config.sessionUsDaytime;
  return <Card id="eng-extended" title="Extended hours" hint="Trade outside regular sessions. Each session has its own switch; all start off." aside={<span className="badge">{any?'On':'Off'}</span>}>
    {!live&&<div className="notice">The connected account is a mock account, which accepts no extended-session orders. These switches take effect on a live account.</div>}
    {row('sessionKrNxt','Korea · Nextrade (NXT)','Pre-market 08:00–08:50 and after-market 15:30–20:00 KST, limit orders on NXT')}
    {row('sessionUsDaytime','U.S. · KIS daytime session','10:00–18:00 KST (10:00–17:00 in U.S. summer time), limit orders only')}
    {row('sessionUsPre','U.S. · Pre-market','04:00–09:30 New York time; every order waits for your approval')}
    {row('sessionUsAfter','U.S. · After-market','16:00–19:00 New York time (20:00 in summer time), to 09:00 KST; needs KIS after-market extension on your account; every order waits for your approval')}
    <Row title="Largest extended-session order" hint="Share of the market's equity per order"><NumberField label="Largest extended-session order" min={0.5} max={50} step={0.5} unit="%" disabled={busy} value={config.extendedMaxOrderPct} onChange={v=>edit('extendedMaxOrderPct',v)}/></Row>
    <Note summary="How extended orders work">Orders go out only while a session you switched on is open, and stop 5 minutes before it ends. Korean NXT orders are sent to Nextrade with NXT prices. U.S. daytime orders use KIS's daytime endpoint; KIS routes each to Nasdaq or Blue Ocean and cancels what is not filled before pre-market. KIS's documentation does not confirm how U.S. pre- and after-market orders are handled, so those always wait for your approval. KRX closing-price windows (08:30–08:40, 15:40–16:00) are not traded. Credit (margin and short) orders are regular-session only. KRX ended its after-hours single-price auction on 2026-09-14, so the app no longer offers it.</Note>
  </Card>;
}
// Start with Windows (restart part 1, step 3): applies at once (it is Windows' setting, not a saved engine setting) and
// shows Windows' real state, read each time. The hint says the limit on the row itself.
type LoginItemState={available:boolean;on:boolean;reason?:string;error?:string;note?:string};
// "Stocks you don't hold": one choice over the saved keys notHeldPriceReviews and watchlistAlerts (src/price-review-rows.ts;
// artifacts/reviews/2026-11-17-price-review-rows). The wider-move percent, Observe and the trial sit as the mapping says.
function NotHeldRow({state,config,busy,edit}:{state:RuntimeState;config:RuntimeConfig;busy:boolean;edit:Edit}){
  const option=PR.shown(config),observe=PR.observeSwitch(config),wider=PR.widerField(config),trial=option==='trial';
  const choose=(o:PR.PriceRowOption)=>{for(const [key,value] of Object.entries(PR.write(o,config)))edit(key as keyof RuntimeConfig,value as string);};
  const widerField=<NumberField label="Wider move for stocks you don’t hold" min={.1} max={50} step={.1} unit="%" disabled={busy} value={config.watchlistMovePct??2*config.eventTolerancePct} onChange={v=>edit('watchlistMovePct',v)}/>;
  const widerHint=`Default ${2*config.eventTolerancePct}%, twice the holdings trigger`;
  const trialLocked=(config.notHeldPriceReviews??'default')!=='default'&&config.alertTrial!=='on';
  return <>
    <Row title="Stocks you don’t hold" hint={PR.LINE[option]}><select aria-label="Stocks you don’t hold" disabled={busy||trial} value={option} onChange={e=>choose(e.target.value as PR.PriceRowOption)}>
      {PR.CHOOSABLE.map(o=><option key={o} value={o}>{PR.LABEL[o]}</option>)}{trial&&<option value="trial" disabled>{PR.LABEL.trial}</option>}</select></Row>
    {wider==='row'&&<Row title="Wider move" hint={widerHint}>{widerField}</Row>}
    {(observe.shown||config.watchlistAlerts!=='off'&&state.watchlistAlerts?.summary||state.watchlistAlerts?.trial)&&<details className="inline-help" aria-label="Stocks you don’t hold: more"><summary>More</summary>
      {observe.shown&&<Row title="Observe watchlist alerts" hint="Logs what entry levels and wider moves would do. Nothing changes."><Switch label="Observe watchlist alerts" disabled={busy||observe.disabled} checked={observe.on} onChange={v=>{for(const [key,value] of Object.entries(PR.observeWrite(v)))edit(key as keyof RuntimeConfig,value as string);}}/></Row>}
      {wider==='more'&&<Row title="Wider move" hint={widerHint}>{widerField}</Row>}
      {config.watchlistAlerts==='observe'&&<Row title="Watchlist alert trial" hint={trialLocked?'Needs “Stocks you don’t hold” set to Same as holdings':config.alertTrial==='on'?'Price reviews use watchlist alerts; the current rule runs in shadow. Ends by itself on a rollback condition, after $2.50 of added reviews, or after 5 trading days per market':'Off: nothing changes. Only price-move reviews would change; protection and every other trigger stay as they are'}><select aria-label="Watchlist alert trial" disabled={busy||trialLocked} value={config.alertTrial??'off'} onChange={e=>edit('alertTrial',e.target.value)}><option value="off">Off</option><option value="on">On</option></select></Row>}
      {state.watchlistAlerts?.trial&&(()=>{const t=state.watchlistAlerts.trial;return <p className="muted" aria-label="Watchlist alert trial status">Trial {t.status}{t.endReason?` (${t.endReason})`:''}: {t.days.KR} Korean and {t.days.US} U.S. qualifying trading days{t.partialDays.KR.length+t.partialDays.US.length?` (${t.partialDays.KR.length+t.partialDays.US.length} not fully watched, not counted)`:''}, {t.priceReviews} price reviews, {t.addedReviews} the current rule would not have started (${t.addedUSD.toFixed(2)}).{t.endDetail?` ${t.endDetail}`:''}</p>;})()}
      {config.watchlistAlerts!=='off'&&state.watchlistAlerts?.summary&&(()=>{const s=state.watchlistAlerts.summary;return <p className="muted" aria-label="Watchlist alert observation">Last 7 days: {s.reviewsStarted??'?'} price reviews started. Checks that would alert: {s.checks.current} current rule, {s.checks.proposed} watchlist alerts, in {s.episodes.total} episodes ({s.episodes.oldOnly} current rule only, {s.episodes.newOnly} watchlist alerts only, {s.episodes.both} both){s.notHeldAlerts.length?` · ${s.delayed} of ${s.notHeldAlerts.length} alerts on stocks you don’t hold later, ${s.notAlerted} not alerted`:''}.</p>;})()}
    </details>}
  </>;
}
function StartWithWindows(){
  const [state,setState]=useState<LoginItemState|null>(null);const [busy,setBusy]=useState(false);
  useEffect(()=>{let alive=true;void window.portfolio?.getLoginItem?.().then(v=>{if(alive&&v)setState(v);}).catch(()=>{});return()=>{alive=false;};},[]);
  const change=async(on:boolean)=>{setBusy(true);try{const v=await window.portfolio?.setLoginItem?.(on);if(v)setState(v);}catch{}finally{setBusy(false);}};
  const hint=state&&!state.available?(state.reason??'Not available.'):state?.note??'Opens the app when you sign in to Windows. After a restart at night it opens only once you sign in. It starts paused.';
  return <Row title="Start with Windows" hint={state?.error?`${hint} ${state.error}`:hint}><Switch label="Start with Windows" disabled={busy||!state?.available} checked={Boolean(state?.on)} onChange={v=>void change(v)}/></Row>;
}
