/**
 * Clearway — bootstrap and controller.
 */
import { zonedToUtc, formatInZone, isNight, nextLocalMorning } from './domain.js';
import { loadAirports } from './data-sources.js';
import { trainLogistic } from './precedent.js';
import { runRelease, verifyTrace } from './orchestrator.js';
import { parseIntent, narrate } from './llm.js';
import {
  fillAirports, renderDefects, renderVerdict, renderBriefing, renderAgents,
  renderFindings, renderEvidence, renderTrace, renderMethod, stripRaw, el,
} from './ui.js';

const $ = (sel) => document.querySelector(sel);
const state = {
  airports: {}, policy: null, operator: null, model: null,
  agentState: {}, lastRun: null, running: false, timeZone: 'America/Los_Angeles',
};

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
  const drawDefects = () => renderDefects($('#defects'), state.defects, (id, on) => {
    const d = state.defects.find((x) => x.id === id);
    if (d) d.enabled = on;
    drawDefects();
  });
  drawDefects();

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

  wire();
  if (!/autorun=0/.test(location.search)) {
    run();
  }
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
  $('#briefing').hidden = true;
  $('#verdictLevel').textContent = 'Dispatching…';
  $('#verdictSub').textContent = 'Agents are reading live sources.';
  $('#verdictCard').className = 'verdict idle';
  $('#verdictStats').innerHTML = '';

  try {
    const runDoc = await runRelease({
      mission,
      airports: state.airports,
      policy: state.policy,
      operator: operatorForRun(),
      precedentModel: state.model,
      timeZone: state.timeZone,
      fetchImpl: globalThis.fetch,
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
    renderFindings($('#panel-findings'), runDoc.findings);
    renderEvidence($('#panel-evidence'), runDoc);
    renderTrace($('#panel-trace'), runDoc, traceHandlers());
    renderMethod($('#panel-method'), { policy: state.policy, operator: state.operator, model: state.model, airports: state.airports });
    if (runDoc.verdict.level !== 'CLEARED') selectTab('findings');
  } catch (err) {
    $('#verdictLevel').textContent = 'Run failed';
    $('#verdictSub').textContent = String(err?.message || err);
  } finally {
    state.running = false;
    btn.disabled = false;
    btn.textContent = 'Run release';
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
  };
}

function selectTab(name) {
  for (const tab of document.querySelectorAll('.tab')) tab.classList.toggle('active', tab.dataset.panel === name);
  for (const panel of document.querySelectorAll('.panel')) panel.classList.toggle('active', panel.id === `panel-${name}`);
}

function wire() {
  $('#runBtn').addEventListener('click', run);
  for (const tab of document.querySelectorAll('.tab')) {
    tab.addEventListener('click', () => selectTab(tab.dataset.panel));
  }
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
    const parts = [];
    parts.push(res.source === 'llm' ? `read by ${res.model || 'the model'}` : 'read by the rule parser');
    if (res.patchedFields?.length) parts.push(`patched: ${res.patchedFields.join(', ')}`);
    if (res.unresolved?.length) parts.push(`unresolved: ${res.unresolved.join(', ')}`);
    if (res.error) parts.push(`model unavailable (${res.error})`);
    badge.textContent = parts.join(' · ');
    badge.className = 'badge';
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
