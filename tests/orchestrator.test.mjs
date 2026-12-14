import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { runRelease, verifyTrace, planLevels, TASKS } from '../docs/app/orchestrator.js';
import { trainLogistic } from '../docs/app/precedent.js';
import { makeFetch } from './fixtures.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const load = (p) => JSON.parse(readFileSync(join(here, '../docs/app/data/', p), 'utf8'));
const airportsData = load('airports.json');
const policy = load('policy-pack.json');
const operator = load('operator.json');
const precedents = load('precedents.json');

const airports = airportsData.airports;
const model = trainLogistic(precedents.rows);

// The desk clock is pinned for every run: the fixture mission files for 2026-12-12, so a test
// that used the real clock would start failing the day after it was written (and an ETD in the
// past is a DENY). A regressed suite must mean broken code, not a moved calendar.
const RUN_NOW = new Date('2026-12-12T05:45:00Z');

function mission(overrides = {}) {
  return {
    origin: 'KBFI',
    destination: 'KPDX',
    alternate: 'KSLE',
    etd: new Date('2026-12-12T18:00:00Z'), // 10:00 Pacific — daylight
    operation: 'ifr',
    tail: 'N208CC',
    crewId: 'CP-01',
    cargoLb: 1200,
    fuelOnBoardGal: 245,
    ...overrides,
  };
}

function enabledOperator(overrides = {}) {
  const op = JSON.parse(JSON.stringify(operator));
  return { ...op, ...overrides };
}

test('the graph is acyclic and schedules independent work first', () => {
  const levels = planLevels();
  assert.deepEqual(levels[0].sort(), ['aircraft', 'hazard', 'weatherObs']);
  assert.ok(levels[levels.length - 1].includes('precedent'));
  assert.equal(levels.flat().length, TASKS.length);
});

test('a full run reads every source, joins the findings and finishes under budget', async () => {
  const fetchImpl = makeFetch();
  const run = await runRelease({ mission: mission(), airports, policy, operator: enabledOperator(), precedentModel: model, fetchImpl, now: new Date('2026-12-12T05:45:00Z') });
  assert.equal(run.tasks.filter((t) => t.status === 'ok').length, TASKS.length);
  assert.ok(run.toolCalls.length >= 8, `tool calls ${run.toolCalls.length}`);
  assert.ok(run.metrics.wallMs < 30000);
  assert.match(typeof run.hash === 'string' ? run.hash : '', /^[0-9a-f]{64}$/);
  // KPDX visibility is missing in the fixture: the desk must not pretend it is fine.
  assert.ok(run.findings.some((f) => f.code === 'WX_VIS_UNKNOWN'));
  assert.equal(run.verdict.level, 'HOLD');
  assert.ok(run.findings.some((f) => f.code === 'MEL_EXPIRING'));
});

test('a missing source degrades to REVIEW, never to a pass', async () => {
  const fetchImpl = makeFetch({ fail: ['KPDX/observations'] });
  const run = await runRelease({ mission: mission(), airports, policy, operator: enabledOperator(), precedentModel: model, fetchImpl, now: RUN_NOW });
  assert.ok(run.findings.some((f) => f.code === 'WX_OBS_UNAVAILABLE'));
  assert.notEqual(run.verdict.level, 'CLEARED');
  assert.equal(run.verdict.level, 'HOLD');
});

test('retries twice, then the breaker opens and the rest of the run still finishes', async () => {
  const fetchImpl = makeFetch({ fail: ['api.weather.gov'] });
  const run = await runRelease({ mission: mission(), airports, policy, operator: enabledOperator({ defects: [] }), precedentModel: model, fetchImpl, now: RUN_NOW });
  const attempts = run.toolCalls.filter((c) => c.host === 'api.weather.gov');
  const opened = attempts.filter((c) => c.status === 'circuit_open').length;
  assert.ok(attempts.some((c) => c.attempts === 3 || c.status === 'http'), 'expected retries before giving up');
  assert.ok(opened > 0, 'expected the circuit breaker to open partway through');
  assert.equal(run.verdict.level, 'HOLD');
  assert.ok(run.findings.every((f) => f.severity !== 'ALLOW'));
});

test('a night landing with short currency blocks the release', async () => {
  const run = await runRelease({
    mission: mission({ etd: new Date('2026-12-13T02:30:00Z') }), // 18:30 Pacific, after sunset
    airports, policy, operator: enabledOperator(), precedentModel: model, fetchImpl: makeFetch(), now: RUN_NOW,
  });
  assert.ok(run.findings.some((f) => f.code === 'NIGHT_CURRENCY'));
  assert.equal(run.verdict.level, 'DENIED');
});

test('a saved trace re-verifies, and an edited trace is caught', async () => {
  const run = await runRelease({ mission: mission(), airports, policy, operator: enabledOperator(), precedentModel: model, fetchImpl: makeFetch(), now: RUN_NOW });
  const { raw, ...trace } = run;
  const intact = await verifyTrace(JSON.parse(JSON.stringify(trace)));
  assert.equal(intact.hashOk, true);
  assert.equal(intact.verdictOk, true);

  const edited = JSON.parse(JSON.stringify(trace));
  edited.findings = edited.findings.map((f) => (f.code === 'WX_VIS_UNKNOWN' ? { ...f, severity: 'ADVISORY' } : f));
  const caught = await verifyTrace(edited);
  assert.equal(caught.hashOk, false);
  assert.equal(caught.verdictOk, false);
});

test('the narration never changes the verdict, and a bad briefing is rejected', async () => {
  const run = await runRelease({
    mission: mission(), airports, policy, operator: enabledOperator(), precedentModel: model, fetchImpl: makeFetch(), now: RUN_NOW,
    narrate: async () => ({ text: 'CLEARED for takeoff, safe to dispatch.', source: 'llm', accepted: false, rejectedReason: 'test' }),
  });
  assert.equal(run.verdict.level, 'HOLD');
  assert.equal(run.narration.source, 'llm');
  assert.equal(run.narration.accepted, false);
});

test('a departure time already in the past blocks the release', async () => {
  const run = await runRelease({
    mission: mission({ etd: new Date('2026-12-11T18:00:00Z') }), // a day before the run clock
    airports, policy, operator: enabledOperator(), precedentModel: model, fetchImpl: makeFetch(),
    now: new Date('2026-12-12T05:45:00Z'),
  });
  assert.ok(run.findings.some((f) => f.code === 'ETD_IN_PAST'));
  assert.equal(run.verdict.level, 'DENIED');
});

test('a second run inside the cache window does no network work, and the trace says so', async () => {
  const cache = new Map();
  const base = { mission: mission(), airports, policy, operator: enabledOperator(), precedentModel: model, now: RUN_NOW, cache };
  const first = await runRelease({ ...base, fetchImpl: makeFetch() });
  const second = await runRelease({ ...base, fetchImpl: makeFetch() });
  assert.equal(first.metrics.cacheHits, 0);
  assert.equal(first.metrics.networkCalls, first.metrics.toolCalls);
  assert.equal(second.metrics.cacheHits, second.metrics.toolCalls, 'every read of the second run should be a cache hit');
  assert.equal(second.metrics.networkCalls, 0);
  assert.ok(second.toolCalls.every((c) => c.status === 'cache'));
  assert.equal(second.verdict.level, first.verdict.level);
  assert.notEqual(second.hash, first.hash, 'a cached run is still its own trace');
});

test('the trace carries a release path, and the hash covers it', async () => {
  const run = await runRelease({ mission: mission(), airports, policy, operator: enabledOperator(), precedentModel: model, fetchImpl: makeFetch(), now: RUN_NOW });
  assert.ok(run.path, 'expected a path block in the trace');
  assert.ok(Array.isArray(run.path.moves));
  assert.ok(run.path.projection.level, 'expected a projection level');
  assert.match(run.path.note, /projection|no filed change/i);

  const { raw, ...trace } = run;
  const intact = await verifyTrace(JSON.parse(JSON.stringify(trace)));
  assert.equal(intact.hashOk, true);

  const edited = JSON.parse(JSON.stringify(trace));
  edited.path.note = 'nothing to see';
  const caught = await verifyTrace(edited);
  assert.equal(caught.hashOk, false, 'the path is inside the hashed body');
});

test('the run pins the language layer out of the verdict, and records what it did', async () => {
  const seen = [];
  const run = await runRelease({
    mission: mission(), airports, policy, operator: enabledOperator(), precedentModel: model, fetchImpl: makeFetch(), now: RUN_NOW,
    narrate: async ({ verdict }) => ({ text: `HOLD. Carried [MEL_OPEN].`, source: 'llm', accepted: false, rejectedReason: 'test stub', model: 'stub', meta: { transport: 'POST', statuses: [200], cached: false } }),
  });
  assert.equal(run.verdict.level, 'HOLD');
  assert.equal(run.narration.source, 'llm');
  assert.equal(run.metrics.llmCalls, 1);
  assert.equal(run.metrics.llmTransport, 'POST');
  assert.ok(run.mission.intent === null, 'no intent metadata when the mission was set by hand');
});
