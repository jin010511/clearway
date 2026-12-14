import test from 'node:test';
import assert from 'node:assert/strict';
import { narrate, parseIntent, llmState, resetLlmState } from '../docs/app/llm.js';

const findings = [
  { code: 'WX_VIS_UNKNOWN', severity: 'REVIEW', agent: 'weatherObs', subject: 'KPDX', message: 'KPDX reports no visibility, so the minima cannot be checked.' },
];
const verdict = { level: 'HOLD', blocking: [], review: ['WX_VIS_UNKNOWN'], advisory: [] };
const mission = { origin: 'KBFI', destination: 'KPDX', alternate: null, etd: new Date('2026-12-12T18:00:00Z'), operation: 'ifr', cargoLb: 1200 };
const ctx = { formatLocal: (d) => d.toISOString().slice(0, 16).replace('T', ' ') };

const response = ({ ok = true, status = 200, body = '', retryAfter = null, json = null } = {}) => ({
  ok,
  status,
  headers: { get: (k) => (k.toLowerCase() === 'retry-after' ? retryAfter : null) },
  json: async () => json ?? {},
  text: async () => body,
});

test('a 402 rate limit is read as a rate limit, and the next call inside the cooldown makes no request', async () => {
  resetLlmState();
  let calls = 0;
  const fetchImpl = async () => { calls += 1; return response({ ok: false, status: 402, retryAfter: '8' }); };

  const first = await narrate({ mission, findings, verdict, ctx: { ...ctx, fetchImpl } });
  assert.equal(first.source, 'template');
  assert.match(first.rejectedReason, /rate limit/i);
  const state1 = llmState();
  assert.equal(state1.coolingDown, true, 'the cooldown should be running');
  assert.ok(state1.retryInS >= 1 && state1.retryInS <= 8);

  const before = calls;
  const second = await narrate({ mission, findings, verdict, ctx: { ...ctx, fetchImpl } });
  assert.equal(second.source, 'template');
  assert.equal(calls, before, 'no request may go out while the free tier is cooling down');
  assert.match(second.rejectedReason, /cooling down|rate limit/i);
});

test('the GET fallback asks for JSON in a way the endpoint accepts', async () => {
  resetLlmState();
  const urls = [];
  const fetchImpl = async (url, init = {}) => {
    urls.push({ url, method: init.method || 'GET' });
    if ((init.method || 'GET') === 'POST') return response({ ok: false, status: 503 });
    return response({ body: 'HOLD. KPDX has no reported visibility [WX_VIS_UNKNOWN].' });
  };
  const res = await narrate({ mission, findings, verdict, ctx: { ...ctx, fetchImpl } });
  assert.equal(res.source, 'llm');
  assert.equal(res.accepted, true);
  assert.equal(res.meta.transport, 'GET');
  const get = urls.find((u) => u.method === 'GET');
  assert.ok(get.url.includes('json=true'), 'GET must ask for the JSON form');
  assert.ok(decodeURIComponent(get.url).toLowerCase().includes('json'), 'the prompt must contain the word json');
  assert.ok(!/%0A/.test(get.url), 'the GET path must not carry a newline (the endpoint answers 404 to one)');
});

test('a repeated identical request is answered from the session cache, not the network', async () => {
  resetLlmState();
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return response({ json: { choices: [{ message: { content: '{"briefing":"HOLD. No visibility at KPDX [WX_VIS_UNKNOWN]."}' } }], model: 'stub' } });
  };
  const a = await narrate({ mission, findings, verdict, ctx: { ...ctx, fetchImpl } });
  const b = await narrate({ mission, findings, verdict, ctx: { ...ctx, fetchImpl } });
  assert.equal(a.source, 'llm');
  assert.equal(b.meta.cached, true);
  assert.equal(calls, 1, 'the second call must not touch the network');
});

test('intent parsing reports the rate limit instead of pretending the model answered', async () => {
  resetLlmState();
  const airports = { KBFI: { ident: 'KBFI', iata: 'BFI', name: 'Boeing Field', municipality: 'Seattle' }, KPDX: { ident: 'KPDX', iata: 'PDX', name: 'Portland Intl', municipality: 'Portland' } };
  const fetchImpl = async () => response({ ok: false, status: 402, retryAfter: '12' });
  const res = await parseIntent('Boeing Field to Portland, IFR', { airports, timeZone: 'America/Los_Angeles', now: new Date('2026-12-12T17:00:00Z'), fetchImpl });
  assert.equal(res.source, 'rules');
  assert.equal(res.errorKind, 'rate_limited');
  assert.equal(res.retryAfterS, 12);
  assert.equal(res.mission.origin, 'KBFI', 'the rule parser still grounds the mission');
});
