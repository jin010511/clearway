import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { planReleasePath } from '../docs/app/planner.js';
import { diffTraces } from '../docs/app/trace-diff.js';

const here = dirname(fileURLToPath(import.meta.url));
const load = (p) => JSON.parse(readFileSync(join(here, '../docs/app/data/', p), 'utf8'));
const airports = load('airports.json').airports;
const policy = load('policy-pack.json');
const operator = load('operator.json');

const NOW = new Date('2026-12-12T17:00:00Z'); // 09:00 Pacific

function mission(overrides = {}) {
  return {
    origin: 'KBFI', destination: 'KPDX', alternate: 'KSLE',
    etd: new Date('2026-12-12T18:00:00Z'), operation: 'ifr',
    tail: 'N208CC', crewId: 'CP-01', cargoLb: 1200, fuelOnBoardGal: 245,
    ...overrides,
  };
}

/** A run's worth of agent results, only the parts the planner reads. */
function results(overrides = {}) {
  return {
    fuel: { data: { requiredGal: 140, marginGal: 60, marginFraction: 0.45 } , findings: [] },
    performance: {
      data: {
        weightLb: 6592,
        takeoff: { factors: { daFactor: 0.97, weightFactor: 0.57, windFactor: 0.99, surface: 1 }, usableFt: 4500, requiredFt: 900 },
        landing: { factors: { daFactor: 0.98, weightFactor: 0.75, windFactor: 0.99, surface: 1 }, usableFt: 4500, requiredFt: 1100 },
      },
      findings: [],
    },
    route: { data: { distanceNm: 117, eteMin: 42, alternateNm: 47 }, findings: [] },
    crew: { data: { nightLanding: false, remainingHours: 7 }, findings: [] },
    forecast: { data: { tafs: {} }, findings: [] },
    ...overrides,
  };
}

const finding = (code, severity, extra = {}) => ({ code, severity, agent: 'x', subject: null, message: `${code} happened`, ...extra });
const verdictOf = (findings) => ({
  level: findings.some((f) => f.severity === 'DENY') ? 'DENIED'
    : findings.some((f) => f.severity === 'REVIEW') ? 'HOLD'
      : findings.some((f) => f.severity === 'ADVISORY') ? 'CONDITIONAL' : 'CLEARED',
});

function plan(findings, opts = {}) {
  return planReleasePath({
    mission: opts.mission || mission(),
    airports, policy, operator,
    results: opts.results || results(),
    findings,
    verdict: verdictOf(findings),
    now: NOW,
    timeZone: 'America/Los_Angeles',
  });
}

test('a fuel shortfall becomes a filed fuel load, sized from the run\'s own plan', () => {
  const findings = [finding('FUEL_INSUFFICIENT', 'DENY')];
  const p = plan(findings);
  const move = p.moves.find((m) => m.code === 'FUEL_INSUFFICIENT');
  assert.ok(move, 'expected a fuel move');
  assert.equal(move.action.type, 'fuel');
  // 140 gal plan + 15 % margin = 161 gal, rounded up to the next 5.
  assert.equal(move.action.value, 165);
  assert.equal(p.projection.level, 'CLEARED');
  assert.match(p.note, /Projection only/);
});

test('a fuel load is capped at the tank, not at the arithmetic', () => {
  const p = plan([finding('FUEL_INSUFFICIENT', 'DENY')], {
    results: results({ fuel: { data: { requiredGal: 330, marginGal: -20, marginFraction: -0.06 }, findings: [] } }),
  });
  assert.equal(p.moves.find((m) => m.action?.type === 'fuel').action.value, 332);
});

test('an overweight release offers the cargo cut that fits MTOW less the policy buffer', () => {
  const p = plan([finding('OVERWEIGHT', 'DENY')], { mission: mission({ cargoLb: 3400, fuelOnBoardGal: 245 }) });
  const move = p.moves.find((m) => m.code === 'OVERWEIGHT');
  assert.ok(move);
  // 8750 − 40 buffer − 3550 empty − 200 crew − 1641.5 fuel = 3318.5 → 3300 lb of cargo.
  assert.equal(move.action.value, 3300);
  assert.equal(move.action.type, 'cargo');
});

test('a short runway solves for the weight whose roll fits, and takes it out of cargo', () => {
  const p = plan([finding('RWY_TOO_SHORT_TAKEOFF', 'DENY')], {
    mission: mission({ cargoLb: 2000 }),
    results: results({
      performance: {
        data: {
          takeoff: { factors: { daFactor: 1.1, weightFactor: 0.57, windFactor: 1, surface: 1 }, usableFt: 1200, requiredFt: 3000 },
          landing: null,
        },
        findings: [],
      },
    }),
  });
  const move = p.moves.find((m) => m.code === 'RWY_TOO_SHORT_TAKEOFF');
  assert.ok(move, 'expected a cargo move');
  assert.equal(move.action.type, 'cargo');
  assert.ok(move.action.value < 2000, `cargo ${move.action.value} should come down`);
  assert.equal(move.action.value, 500);
});

test('night currency offers a daylight departure and a record change, both labelled', () => {
  const p = plan([finding('NIGHT_CURRENCY', 'DENY', { subject: 'KPDX' })], {
    mission: mission({ etd: new Date('2026-12-13T02:30:00Z') }),
  });
  const kinds = p.moves.filter((m) => m.code === 'NIGHT_CURRENCY').map((m) => m.action?.type);
  assert.ok(kinds.includes('etd'), `expected an ETD move, got ${kinds}`);
  assert.ok(kinds.includes('nightLandings'), `expected a record move, got ${kinds}`);
});

test('a blocking defect offers the record change, never a filed one', () => {
  const p = plan([finding('DEFECT_NOGO', 'DENY', { message: 'DEF-104 — nose gear strut seal is a no-go item.' })]);
  const move = p.moves.find((m) => m.code === 'DEFECT_NOGO');
  assert.equal(move.action.type, 'defect');
  assert.equal(move.action.value, 'DEF-104');
});

test('an unreadable source is a wait, and the projection stays HOLD', () => {
  const p = plan([finding('WX_OBS_UNAVAILABLE', 'REVIEW', { subject: 'KPDX' })]);
  const move = p.moves.find((m) => m.code === 'WX_OBS_UNAVAILABLE');
  assert.equal(move.action, null);
  assert.equal(move.needs, 'source');
  assert.ok(move.waitMin >= 1 && move.waitMin <= 60);
  assert.equal(p.projection.level, 'HOLD');
  assert.ok(p.projection.reviewLeft.includes('WX_OBS_UNAVAILABLE'));
});

test('a crew record the desk cannot change is said so, not planned around', () => {
  const p = plan([finding('DUTY_EXCEEDED', 'DENY')]);
  const move = p.moves.find((m) => m.code === 'DUTY_EXCEEDED');
  assert.equal(move.action, null);
  assert.equal(move.needs, 'record');
  assert.equal(p.projection.level, 'DENIED');
});

test('advisories alone project CONDITIONAL, and a clean run plans nothing', () => {
  const advisory = plan([finding('MEL_OPEN', 'ADVISORY')]);
  assert.equal(advisory.projection.level, 'CONDITIONAL');

  const clean = plan([]);
  assert.equal(clean.moves.length, 0);
  assert.equal(clean.projection.level, 'CLEARED');
});

test('a forecast below minima is turned into the first workable departure from the TAF', () => {
  const taf = {
    periods: [
      { type: 'BASE', from: new Date('2026-12-12T12:00:00Z'), to: new Date('2026-12-12T18:00:00Z'), visibilitySm: 0.5, ceilingFt: 200, weather: ['FG'] },
      { type: 'FM', from: new Date('2026-12-12T18:00:00Z'), to: null, visibilitySm: 6, ceilingFt: 3000, weather: [] },
    ],
    validity: { from: new Date('2026-12-12T12:00:00Z'), to: new Date('2026-12-13T12:00:00Z') },
  };
  const p = plan([finding('FCST_VIS_BELOW', 'DENY', { subject: 'KPDX' })], {
    results: results({ forecast: { data: { tafs: { origin: taf, destination: taf } }, findings: [] } }),
  });
  const move = p.moves.find((m) => m.code === 'FCST_VIS_BELOW');
  assert.ok(move?.action, 'expected a departure move');
  assert.equal(move.action.type, 'etd');
  const etd = new Date(move.action.value);
  assert.ok(etd > new Date('2026-12-12T18:00:00Z'), `ETD ${etd.toISOString()} should be inside the improved group`);
});

test('the plan is deterministic: same run in, same plan out', () => {
  const findings = [finding('FUEL_INSUFFICIENT', 'DENY'), finding('WX_VIS_UNKNOWN', 'REVIEW', { subject: 'KPDX' })];
  assert.deepEqual(plan(findings), plan(findings));
});

// ------------------------------------------------------------------ trace diff

const trace = (overrides = {}) => ({
  mission: { origin: 'KBFI', destination: 'KPDX', etd: '2026-12-12T18:00:00.000Z', cargoLb: 1200 },
  findings: [finding('WX_VIS_UNKNOWN', 'REVIEW', { subject: 'KPDX' }), finding('MEL_OPEN', 'ADVISORY', { subject: 'N208CC' })],
  verdict: { level: 'HOLD' },
  metrics: { toolCalls: 8, wallMs: 3000 },
  ...overrides,
});

test('a diff names the verdict move, the findings that appeared and the ones that went', () => {
  const d = diffTraces(trace(), trace({
    findings: [finding('MEL_OPEN', 'ADVISORY', { subject: 'N208CC' }), finding('FUEL_MARGIN_LOW', 'ADVISORY')],
    verdict: { level: 'CONDITIONAL' },
    metrics: { toolCalls: 8, wallMs: 900 },
  }));
  assert.deepEqual(d.verdict, { from: 'HOLD', to: 'CONDITIONAL' });
  assert.equal(d.removed.length, 1);
  assert.equal(d.removed[0].code, 'WX_VIS_UNKNOWN');
  assert.equal(d.added.length, 1);
  assert.equal(d.added[0].code, 'FUEL_MARGIN_LOW');
  assert.equal(d.unchanged, false);
});

test('a diff of the same trace says it reproduced rather than listing nothing', () => {
  const d = diffTraces(trace(), trace());
  assert.equal(d.unchanged, true);
  assert.match(d.note, /reproduced/);
});

test('a diff notices a filed field change and a severity change', () => {
  const d = diffTraces(trace(), trace({
    mission: { origin: 'KBFI', destination: 'KPDX', etd: '2026-12-12T18:00:00.000Z', cargoLb: 900 },
    findings: [finding('WX_VIS_UNKNOWN', 'ADVISORY', { subject: 'KPDX' }), finding('MEL_OPEN', 'ADVISORY', { subject: 'N208CC' })],
    verdict: { level: 'CONDITIONAL' },
  }));
  assert.deepEqual(d.mission, [{ field: 'cargoLb', from: 1200, to: 900 }]);
  assert.deepEqual(d.severityChanged, [{ code: 'WX_VIS_UNKNOWN', subject: 'KPDX', from: 'REVIEW', to: 'ADVISORY' }]);
});
