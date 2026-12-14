/**
 * Clearway — bootstrap and controller.
 */
import { zonedToUtc, formatInZone, isNight, nextLocalMorning } from './domain.js';
import { loadAirports, Breakers } from './data-sources.js';
import { trainLogistic } from './precedent.js';
import { runRelease, verifyTrace } from './orchestrator.js';
import { diffTraces } from './trace-diff.js';
import { parseIntent, narrate, llmState } from './llm.js';
import {
  fillAirports, renderDefects, renderVerdict, renderBriefing, renderAgents,
  renderFindings, renderEvidence, renderTrace, renderMethod, renderPath, renderDiff, stripRaw, el,
} from './ui.js';

const $ = (sel) => document.querySelector(sel);
const state = {
  airports: {}, policy: null, operator: null, model: null,
  agentState: {}, lastRun: null, running: false, timeZone: 'America/Los_Angeles',
};

// Shared across runs, on purpose: the 2-minute tool cache and the per-host breaker should
// survive a second press of Run, and the trace records a cache hit as a cache hit.
const session = { cache: new Map(), breakers: new Breakers() };


async function boot() {
  const [airportsData, policy, operator, precedents] = await Promise.all([
    loadAirports(),
    fetchJson('app/data/policy-pack.json'),
    fetchJson('app/data/operator.json'),
    fetchJson('app/data/precedents.json'),
  ]);
  state.airports = airportsData.airports;
  state.policy = policy;
  state.operator = JSON.parse(JSON.stringify(operator));
  state.timeZone = operator.operator.baseTimezone || state.timeZone;
  state.model = trainLogistic(precedents.rows);

  $('#operatorName').textContent = `${operator.operator.name} · demo operator`;

  const dm = operator.defaultMission;
  fillAirports([$('#origin'), $('#destination'), $('#alternate')], state.airports, dm.origin);
  $('#destination').value = dm.destination;
  $('#alternate').value = dm.alternate;
  $('#tail').innerHTML = '';
  for (const a of operator.aircraft) $('#tail').append(el('option', { value: a.tail, text: `${a.tail} — ${a.type}` }));
  $('#tail').value = dm.tail;
  $('#operation').value = dm.operation || 'ifr';
  $('#cargoLb').value = dm.cargoLb;
  $('#fuelGal').value = dm.fuelOnBoardGal;
  $('#nightLandings').value = (operator.crew.find((c) => c.id === dm.crewId) || operator.crew[0]).nightLandings90d ?? 0;

  state.defects = operator.defects.map((d) => ({ ...d, enabled: true }));
  refreshDefects();

  // Default departure: 90 minutes from now on the operator's clock — unless that lands at
  // night at the origin, in which case the desk opens on the first morning departure,
  // which is what a release desk does after dark.
  const soon = new Date(Date.now() + (dm.etdOffsetMin || 90) * 60e3);
  const originAp = state.airports[dm.origin];
  let etd = soon;
  if (originAp && isNight(soon, originAp.lat, originAp.lon, 15)) {
    etd = nextLocalMorning(soon, state.timeZone, 9);
  }
  $('#etd').value = formatInZone(etd, state.timeZone).replace(' ', 'T');

  renderMethod($('#panel-method'), { policy, operator, model: state.model, airports: state.airports });
  renderFindings($('#panel-findings'), [], { ran: false });
  renderAgents($('#panel-agents'), {});
  renderEvidence($('#panel-evidence'), null);
  renderTrace($('#panel-trace'), null, traceHandlers());
  renderPath($('#releasePath'), null);
  updateModelState();

  wire();
  if (!/autorun=0/.test(location.search)) {
    run();
  }
}

function refreshDefects() {
  renderDefects($('#defects'), state.defects, (id, on) => {
    const d = state.defects.find((x) => x.id === id);
    if (d) d.enabled = on;
    refreshDefects();
  });
}

async function fetchJson(path) {
  const res = await fetch(path);
  if (!res.ok) throw new Error(`${path}: ${res.status}`);
  return res.json();
}

function readMission() {
  const etdLocal = $('#etd').value;
  const etd = etdLocal ? zonedToUtc(etdLocal, state.timeZone) : new Date(Date.now() + 90 * 60e3);
  return {
    origin: $('#origin').value,
    destination: $('#destination').value,
    alternate: $('#alternate').value || null,
    etd,
    operation: $('#operation').value,
    tail: $('#tail').value,
    crewId: state.operator.defaultMission.crewId,
    cargoLb: Number($('#cargoLb').value) || 0,
    fuelOnBoardGal: Number($('#fuelGal').value) || 0,
    request: $('#requestText').value,
    intent: state.intent ? { ...state.intent } : null,
  };
}

function operatorForRun() {
  const op = JSON.parse(JSON.stringify(state.operator));
  op.defects = state.defects.filter((d) => d.enabled).map(({ enabled, ...rest }) => rest);
  const night = Number($('#nightLandings').value);
  for (const c of op.crew) if (c.id === op.defaultMission.crewId) c.nightLandings90d = Number.isFinite(night) ? night : c.nightLandings90d;
  return op;
}

async function run() {
  if (state.running) return;
  state.running = true;
  const btn = $('#runBtn');
  btn.disabled = true;
  btn.textContent = 'Running…';

  const mission = readMission();
  if (mission.origin === mission.destination) {
    btn.disabled = false;
    btn.textContent = 'Run release';
    state.running = false;
    $('#verdictSub').textContent = 'Origin and destination are the same airport.';
    return;
  }
  if (mission.alternate === mission.origin || mission.alternate === mission.destination) mission.alternate = null;

  state.agentState = Object.fromEntries(
    ['weatherObs', 'route', 'forecast', 'runway', 'performance', 'fuel', 'crew', 'aircraft', 'hazard', 'precedent']
      .map((id) => [id, { status: 'pending', summary: '', findings: [] }]),
  );
  renderAgents($('#panel-agents'), state.agentState);
  // A new run must not be read against the old run's findings: clear what the last run rendered
  // (the trace stays downloadable through the Download button until this run replaces it).
  $('#briefing').hidden = true;
  $('#releasePath').hidden = true;
  $('#panel-findings').innerHTML = '<div class="empty">Dispatching — findings appear here as each agent finishes.</div>';
  $('#panel-evidence').innerHTML = '<div class="empty">Dispatching — evidence is recorded per agent.</div>';
  $('#panel-trace').innerHTML = '<div class="empty">Dispatching — the trace is written when the verdict is joined.</div>';
  $('#verdictLevel').textContent = 'Dispatching…';
  $('#verdictSub').textContent = 'Agents are reading live sources.';
  $('#verdictCard').className = 'verdict idle';
  $('#verdictStats').innerHTML = '';
  btn.setAttribute('aria-busy', 'true');

  try {
    const runDoc = await runRelease({
      mission,
      airports: state.airports,
      policy: state.policy,
      operator: operatorForRun(),
      precedentModel: state.model,
      timeZone: state.timeZone,
      fetchImpl: globalThis.fetch,
      cache: session.cache,
      breakers: session.breakers,
      onEvent: (e) => {
        if (e.type === 'task:start') {
          state.agentState[e.id] = { ...(state.agentState[e.id] || {}), status: 'running', summary: '', findings: [] };
          renderAgents($('#panel-agents'), state.agentState);
        } else if (e.type === 'task:done' || e.type === 'task:failed') {
          state.agentState[e.id] = { status: e.status, summary: e.summary, findings: e.findings, ms: e.ms };
          renderAgents($('#panel-agents'), state.agentState);
        }
      },
      narrate: (args) => narrate(args),
    });

    state.lastRun = runDoc;
    renderVerdict(runDoc);
    renderBriefing(runDoc.narration);
    renderPath($('#releasePath'), runDoc, { onApply: applyMove });
    renderFindings($('#panel-findings'), runDoc.findings);
    renderEvidence($('#panel-evidence'), runDoc);
    renderTrace($('#panel-trace'), runDoc, traceHandlers());
    renderMethod($('#panel-method'), { policy: state.policy, operator: state.operator, model: state.model, airports: state.airports });
    updateModelState();
    if (runDoc.verdict.level !== 'CLEARED') selectTab('findings');
  } catch (err) {
    $('#verdictLevel').textContent = 'Run failed';
    $('#verdictSub').textContent = String(err?.message || err);
    $('#panel-findings').innerHTML = `<div class="empty">The run did not finish: ${String(err?.message || err)}</div>`;
  } finally {
    state.running = false;
    btn.disabled = false;
    btn.textContent = 'Run release';
    btn.removeAttribute('aria-busy');
  }
}

/** Apply a planner move to the form and run again — the loop the desk is built around. */
function applyMove(action) {
  if (!action) return;
  if (action.type === 'fuel') $('#fuelGal').value = action.value;
  if (action.type === 'cargo') $('#cargoLb').value = action.value;
  if (action.type === 'etd') $('#etd').value = formatInZone(new Date(action.value), state.timeZone).replace(' ', 'T');
  if (action.type === 'alternate') $('#alternate').value = action.value;
  if (action.type === 'nightLandings') $('#nightLandings').value = action.value;
  if (action.type === 'defect') {
    const d = state.defects.find((x) => x.id === action.value);
    if (d) d.enabled = false;
    refreshDefects();
  }
  run();
}

/** Tell the operator what the language layer is doing: answered, cooling down, or out of reach. */
function updateModelState() {
  const node = $('#modelState');
  if (!node) return;
  const s = llmState();
  if (s.coolingDown) {
    node.textContent = `model cooling down ${s.retryInS} s`;
    node.className = 'model-state warn';
  } else if (s.lastStatus === null) {
    node.textContent = 'model ready';
    node.className = 'model-state';
  } else if (s.lastReason) {
    node.textContent = 'model unavailable';
    node.className = 'model-state warn';
  } else {
    node.textContent = `model ok (${s.lastTransport})`;
    node.className = 'model-state ok';
  }
}

function traceHandlers() {
  const showResult = async (trace, resultNode) => {
    try {
      const res = await verifyTrace(trace);
      resultNode.innerHTML = '';
      resultNode.append(el('b', { text: res.hashOk && res.verdictOk ? 'Intact. ' : 'Changed. ' }));
      resultNode.append(res.note + ' ');
      resultNode.append(el('span', { class: 'hash', text: `recomputed ${res.hash.slice(0, 16)}…` }));
      if (!res.verdictOk) {
        resultNode.append(el('div', { text: `recorded verdict ${res.recordedVerdict?.level}, recomputed ${res.recomputedVerdict.level}` }));
      }
    } catch (err) {
      resultNode.textContent = `Not a trace file: ${err?.message || err}`;
    }
  };

  return {
    onDownload: () => {
      if (!state.lastRun) return;
      const blob = new Blob([JSON.stringify(stripRaw(state.lastRun), null, 1)], { type: 'application/json' });
      const a = el('a', { href: URL.createObjectURL(blob), download: `clearway-trace-${state.lastRun.hash.slice(0, 12)}.json` });
      document.body.append(a);
      a.click();
      a.remove();
    },
    onVerify: async (text, resultNode) => {
      try {
        await showResult(JSON.parse(text), resultNode);
      } catch (err) {
        resultNode.textContent = `Not a trace file: ${err?.message || err}`;
      }
    },
    onVerifyCurrent: async (box, resultNode) => {
      if (!state.lastRun) return;
      const trace = JSON.parse(JSON.stringify(stripRaw(state.lastRun)));
      box.value = JSON.stringify(trace);
      await showResult(trace, resultNode);
    },
    onVerifyTampered: async (box, resultNode) => {
      if (!state.lastRun) return;
      const trace = JSON.parse(JSON.stringify(stripRaw(state.lastRun)));
      const target = trace.findings.find((f) => f.severity !== 'ADVISORY') || trace.findings[0];
      if (target) target.severity = 'ADVISORY';
      box.value = JSON.stringify(trace);
      await showResult(trace, resultNode);
    },
    onCompare: (text, resultNode) => {
      if (!state.lastRun) return;
      try {
        const baseline = JSON.parse(text);
        renderDiff(resultNode, diffTraces(baseline, stripRaw(state.lastRun)));
      } catch (err) {
        resultNode.textContent = `Not a trace file: ${err?.message || err}`;
      }
    },
  };
}

function selectTab(name, { focus = false } = {}) {
  for (const tab of document.querySelectorAll('.tab')) {
    const on = tab.dataset.panel === name;
    tab.classList.toggle('active', on);
    tab.setAttribute('aria-selected', on ? 'true' : 'false');
    tab.setAttribute('tabindex', on ? '0' : '-1');
    if (on && focus) tab.focus();
  }
  for (const panel of document.querySelectorAll('.panel')) {
    const on = panel.id === `panel-${name}`;
    panel.classList.toggle('active', on);
    panel.hidden = !on;
  }
}

function wire() {
  $('#runBtn').addEventListener('click', run);
  for (const tab of document.querySelectorAll('.tab')) {
    tab.addEventListener('click', () => selectTab(tab.dataset.panel));
    tab.addEventListener('keydown', (ev) => {
      const tabs = [...document.querySelectorAll('.tab')];
      const i = tabs.indexOf(tab);
      const next = ev.key === 'ArrowRight' ? tabs[(i + 1) % tabs.length]
        : ev.key === 'ArrowLeft' ? tabs[(i - 1 + tabs.length) % tabs.length]
          : ev.key === 'Home' ? tabs[0]
            : ev.key === 'End' ? tabs[tabs.length - 1]
              : null;
      if (!next) return;
      ev.preventDefault();
      selectTab(next.dataset.panel, { focus: true });
    });
  }
  // R runs the desk when the operator is not typing in a field.
  document.addEventListener('keydown', (ev) => {
    const tag = (ev.target?.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select' || ev.metaKey || ev.ctrlKey || ev.altKey) return;
    if (ev.key === 'r' || ev.key === 'R') { ev.preventDefault(); run(); }
  });
  $('#readBtn').addEventListener('click', async () => {
    const badge = $('#intentBadge');
    badge.textContent = 'reading…';
    badge.className = 'badge quiet';
    const res = await parseIntent($('#requestText').value, { airports: state.airports, timeZone: state.timeZone });
    const m = res.mission;
    if (m.origin) $('#origin').value = m.origin;
    if (m.destination) $('#destination').value = m.destination;
    if (m.alternate) $('#alternate').value = m.alternate;
    if (m.operation) $('#operation').value = m.operation;
    if (Number.isFinite(m.cargoLb) && m.cargoLb !== null) $('#cargoLb').value = m.cargoLb;
    if (m.etdLocal) $('#etd').value = m.etdLocal;
    state.intent = {
      source: res.source,
      model: res.source === 'llm' ? res.model : null,
      unresolved: res.unresolved || [],
      patchedFields: res.patchedFields || [],
      transport: res.meta?.transport ?? null,
      ms: res.meta?.ms ?? null,
      error: res.error || null,
    };
    const parts = [];
    parts.push(res.source === 'llm' ? `read by ${res.model || 'the model'}` : 'read by the rule parser');
    if (res.patchedFields?.length) parts.push(`patched: ${res.patchedFields.join(', ')}`);
    if (res.unresolved?.length) parts.push(`unresolved: ${res.unresolved.join(', ')}`);
    if (res.error) parts.push(res.errorKind === 'rate_limited' ? `model rate-limited (${res.retryAfterS ?? '?'} s) — rule parser used` : `model unavailable (${res.error})`);
    badge.textContent = parts.join(' · ');
    badge.className = 'badge';
    updateModelState();
  });
  for (const sel of ['#origin', '#destination', '#alternate']) {
    $(sel).addEventListener('change', () => {
      if ($('#origin').value === $('#destination').value) {
        $('#verdictSub').textContent = 'Origin and destination are the same airport — pick another destination.';
      }
    });
  }
}

boot().catch((err) => {
  $('#verdictLevel').textContent = 'Could not start';
  $('#verdictSub').textContent = String(err?.message || err);
  console.error(err);
});
