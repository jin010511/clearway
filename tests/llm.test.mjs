import test from 'node:test';
import assert from 'node:assert/strict';
import { validateNarration, templateBriefing, ruleParseIntent } from '../docs/app/llm.js';

const findings = [
  { code: 'WX_VIS_UNKNOWN', severity: 'REVIEW', agent: 'weatherObs', subject: 'KPDX', message: 'KPDX reports no visibility, so it cannot be checked against the minima.' },
  { code: 'MEL_EXPIRING', severity: 'ADVISORY', agent: 'aircraft', subject: 'N208CC', message: 'DEF-104 (MEL C) expires in 6 h — nose gear strut seal weeping.' },
];
const verdict = { level: 'HOLD', blocking: [], review: ['WX_VIS_UNKNOWN'], advisory: ['MEL_EXPIRING'] };
const mission = { origin: 'KBFI', destination: 'KPDX', alternate: 'KSLE', etd: new Date('2026-12-12T18:00:00Z'), operation: 'ifr', cargoLb: 1200 };

test('a briefing that states the verdict and cites real codes is accepted', () => {
  const text = 'HOLD. KPDX has no reported visibility, so the arrival minima cannot be checked [WX_VIS_UNKNOWN]. One deferred item expires in 6 h [MEL_EXPIRING].';
  assert.deepEqual(validateNarration(text, { verdict, findings }), { ok: true });
});

test('a briefing that upgrades the verdict is rejected', () => {
  const res = validateNarration('Cleared for takeoff, safe to dispatch. [WX_VIS_UNKNOWN]', { verdict, findings });
  assert.equal(res.ok, false);
  assert.match(res.reason, /clearance|verdict/i);
});

test('a briefing that cites a finding that does not exist is rejected', () => {
  const res = validateNarration('HOLD on [WX_GHOST_CODE].', { verdict, findings });
  assert.equal(res.ok, false);
  assert.match(res.reason, /do not exist/);
});

test('a briefing that invents a number is rejected', () => {
  const res = validateNarration('HOLD with 37 knots of crosswind [WX_VIS_UNKNOWN].', { verdict, findings });
  assert.equal(res.ok, false);
  assert.match(res.reason, /numbers/);
});

test('a non-cleared briefing with no citation is rejected', () => {
  const res = validateNarration('HOLD. The desk is waiting for visibility.', { verdict, findings });
  assert.equal(res.ok, false);
});

test('the template writer always produces a compliant briefing', () => {
  const ctx = { formatLocal: (d) => d.toISOString().slice(0, 16).replace('T', ' ') };
  const text = templateBriefing({ mission, findings, verdict, ctx });
  assert.ok(text.includes('HOLD'));
  assert.ok(text.includes('[WX_VIS_UNKNOWN]'));
  assert.equal(validateNarration(text, { verdict, findings, allowedNumbers: [ctx.formatLocal(mission.etd)] }).ok, true);
});

test('the rule parser still fills a mission when the model is unavailable', () => {
  const airports = { KBFI: { ident: 'KBFI', iata: 'BFI', name: 'Boeing Field', municipality: 'Seattle' }, KPDX: { ident: 'KPDX', iata: 'PDX', name: 'Portland Intl', municipality: 'Portland' }, KSLE: { ident: 'KSLE', iata: 'SLE', name: 'Salem', municipality: 'Salem' } };
  const m = ruleParseIntent('Take 1,200 lb from Boeing Field to Portland tonight, Salem alternate, VFR', {
    airports, now: new Date('2026-12-12T20:00:00Z'), timeZone: 'America/Los_Angeles',
  });
  assert.equal(m.origin, 'KBFI');
  assert.equal(m.destination, 'KPDX');
  assert.equal(m.alternate, 'KSLE');
  assert.equal(m.operation, 'vfr');
  assert.equal(m.cargoLb, 1200);
  assert.equal(m.etdLocal, '2026-12-12T19:00');
});
