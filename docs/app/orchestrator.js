/**
 * Clearway — orchestrator.
 *
 * Runs the agent graph, enforces the run budget and per-task deadlines, joins the
 * findings into one verdict, and writes a replayable trace.
 *
 * Design rules this encodes:
 *   - a task that throws becomes a REVIEW finding, never a silent pass;
 *   - tasks run level by level, up to `concurrency` at a time, so the dependency
 *     order in the trace is the dependency order in the code;
 *   - the verdict is a pure function of the findings, so a saved trace can be
 *     re-verified offline by anyone holding the file.
 */

import { computeVerdict, canonicalJson, round } from './domain.js';
import { Budget, Breakers, Toolbox } from './data-sources.js';
import { planReleasePath } from './planner.js';
import {
  weatherObsAgent, routeAgent, forecastAgent, runwayAgent, performanceAgent,
  fuelAgent, crewAgent, aircraftAgent, hazardAgent,
} from './agents.js';
import { precedentAgent } from './precedent.js';

export const TASKS = [
  { id: 'weatherObs', deps: [], fn: weatherObsAgent },
  { id: 'aircraft', deps: [], fn: aircraftAgent },
  { id: 'hazard', deps: [], fn: hazardAgent },
  { id: 'route', deps: ['weatherObs'], fn: routeAgent },
  { id: 'runway', deps: ['weatherObs'], fn: runwayAgent },
  { id: 'forecast', deps: ['weatherObs', 'route'], fn: forecastAgent },
  { id: 'performance', deps: ['weatherObs', 'runway'], fn: performanceAgent },
  { id: 'fuel', deps: ['route', 'weatherObs'], fn: fuelAgent },
  { id: 'crew', deps: ['route'], fn: crewAgent },
  { id: 'precedent', deps: ['runway', 'performance', 'fuel', 'crew', 'aircraft', 'weatherObs'], fn: precedentAgent },
];

/** Group tasks into levels that can run concurrently. */
export function planLevels(tasks = TASKS) {
  const done = new Set();
  const levels = [];
  let remaining = [...tasks];
  while (remaining.length) {
    const level = remaining.filter((t) => t.deps.every((d) => done.has(d)));
    if (!level.length) throw new Error('dependency cycle in the agent graph: ' + remaining.map((t) => t.id).join(','));
    levels.push(level.map((t) => t.id));
    level.forEach((t) => done.add(t.id));
    remaining = remaining.filter((t) => !done.has(t.id));
  }
  return levels;
}

export async function sha256(text) {
  const bytes = new TextEncoder().encode(text);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const withTimeout = (promise, ms, id) => Promise.race([
  promise,
  new Promise((_, reject) => setTimeout(() => reject(new Error(`${id} exceeded its ${ms} ms deadline`)), ms)),
]);

/**
 * Execute one release run.
 *
 * @param {object} opts
 * @param {object} opts.mission  {origin, destination, alternate, etd (Date), operation, tail, crewId, cargoLb, fuelOnBoardGal}
 * @param {object} opts.airports airport extract
 * @param {object} opts.policy   policy pack
 * @param {object} opts.operator operator records
 * @param {object} opts.precedentModel trained precedent model
 * @param {(e:object)=>void} [opts.onEvent]
 * @param {typeof fetch} [opts.fetchImpl]
 */
export async function runRelease({
  mission, airports, policy, operator, precedentModel,
  onEvent = () => {}, fetchImpl = globalThis.fetch, now = new Date(),
  taskTimeoutMs = 25000, concurrency = 4,
  narrate = null, timeZone = 'America/Los_Angeles',
  cache = null, breakers = null,
}) {
  const startedAt = Date.now();
  // A Toolbox per run, but (when the caller passes them) a cache and a breaker panel shared
  // across runs: pressing Run again inside the TTL should cost no network work, and the trace
  // should say so instead of pretending the run was fresh.
  const toolbox = new Toolbox({
    fetchImpl,
    budget: new Budget({ maxCalls: 24, maxWallMs: 60000 }),
    breakers: breakers || new Breakers(),
    cache: cache || new Map(),
  });
  const aircraft = operator.aircraft.find((a) => a.tail === mission.tail) || operator.aircraft[0];
  const ctx = {
    mission,
    airports,
    policy,
    operator,
    aircraft,
    now,
    etd: mission.etd,
    tools: toolbox,
    results: {},
    precedentModel,
    fetchImpl,
    formatLocal: (d) => {
      const p = new Intl.DateTimeFormat('en-CA', {
        timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', hour12: false,
      }).formatToParts(d);
      const o = Object.fromEntries(p.map((x) => [x.type, x.value]));
      return `${o.year}-${o.month}-${o.day} ${o.hour === '24' ? '00' : o.hour}:${o.minute}`;
    },
  };

  const byId = Object.fromEntries(TASKS.map((t) => [t.id, t]));
  const taskRecords = [];
  const levels = planLevels();
  onEvent({ type: 'plan', levels, tasks: TASKS.map((t) => ({ id: t.id, deps: t.deps })) });

  for (const level of levels) {
    for (let i = 0; i < level.length; i += concurrency) {
      const batch = level.slice(i, i + concurrency);
      await Promise.all(batch.map(async (id) => {
        const task = byId[id];
        const t0 = Date.now();
        onEvent({ type: 'task:start', id });
        try {
          const result = await withTimeout(task.fn(ctx), taskTimeoutMs, id);
          ctx.results[id] = result;
          const rec = {
            id,
            status: 'ok',
            ms: Date.now() - t0,
            summary: result.summary || '',
            findings: result.findings.map(f => f.code),
            evidence: result.evidence?.length ?? 0,
          };
          taskRecords.push(rec);
          onEvent({ type: 'task:done', ...rec });
        } catch (err) {
          const rec = {
            id,
            status: 'failed',
            ms: Date.now() - t0,
            summary: String(err?.message || err),
            findings: [`${id.toUpperCase()}_FAILED`],
            evidence: 0,
          };
          ctx.results[id] = {
            findings: [{
              code: `${id.toUpperCase()}_FAILED`,
              severity: 'REVIEW',
              agent: id,
              subject: null,
              message: `${id} could not complete (${err?.message || err}); the release cannot be signed on partial evidence.`,
              evidence: [],
              limit: null,
            }],
            evidence: [],
            data: {},
            summary: 'failed',
          };
          taskRecords.push(rec);
          onEvent({ type: 'task:failed', ...rec });
        }
      }));
    }
  }

  const findings = Object.values(ctx.results).flatMap((r) => r.findings || []);
  const verdict = computeVerdict(findings);

  // The planner is deterministic and reads only this run: it plans the filed changes, record
  // changes and waits that would move each finding, and is stored in the trace with the run.
  const path = planReleasePath({
    mission, airports, policy, operator, results: ctx.results, findings, verdict, now, timeZone,
  });
  onEvent({ type: 'path:done', path });

  let narration = null;
  if (narrate) {
    onEvent({ type: 'narration:start' });
    narration = await narrate({ mission, findings, verdict, ctx });
    onEvent({ type: 'narration:done', narration });
  }

  const body = {
    schema: 'clearway.trace/1.1',
    createdAt: new Date().toISOString(),
    mission: {
      origin: mission.origin,
      destination: mission.destination,
      alternate: mission.alternate,
      etd: mission.etd.toISOString(),
      operation: mission.operation,
      tail: mission.tail,
      crewId: mission.crewId,
      cargoLb: mission.cargoLb,
      fuelOnBoardGal: mission.fuelOnBoardGal,
      intent: mission.intent ?? null,
    },
    policy: { version: policy.version, limits: policy.limits },
    aircraft: { tail: aircraft.tail, type: aircraft.type },
    tasks: taskRecords.sort((a, b) => TASKS.findIndex((t) => t.id === a.id) - TASKS.findIndex((t) => t.id === b.id)),
    toolCalls: toolbox.calls,
    findings: findings.map((f) => ({
      code: f.code, severity: f.severity, agent: f.agent, subject: f.subject, message: f.message,
      limit: f.limit ?? null,
      evidenceCount: f.evidence?.length ?? 0,
    })),
    evidence: Object.fromEntries(Object.entries(ctx.results).map(([id, r]) => [id, (r.evidence || []).map((e) => ({ ...e, value: slim(e.value) }))])),
    verdict,
    path,
    narration: narration ? { text: narration.text, source: narration.source, accepted: narration.accepted, rejectedReason: narration.rejectedReason ?? null, model: narration.model ?? null, meta: narration.meta ?? null } : null,
    metrics: {
      wallMs: Date.now() - startedAt,
      toolCalls: toolbox.calls.length,
      networkCalls: toolbox.calls.filter((c) => c.status !== 'cache').length,
      cacheHits: toolbox.calls.filter((c) => c.status === 'cache').length,
      agentsFailed: taskRecords.filter((t) => t.status === 'failed').length,
      llmCalls: narration?.meta?.statuses?.filter((s) => s !== 'cache').length ?? 0,
      llmTransport: narration?.meta?.transport ?? null,
      llmCached: narration?.meta?.cached ?? false,
    },
  };
  body.hash = await sha256(canonicalJson(body));
  return { ...body, raw: ctx };
}

function slim(value) {
  if (value === null || value === undefined) return value;
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.slice(0, 12).map(slim);
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === 'string' && v.length > 600) out[k] = v.slice(0, 600) + '…';
    else out[k] = slim(v);
  }
  return out;
}

/**
 * Re-verify a saved trace without any network: recompute the hash over the trace body
 * and recompute the verdict from the recorded findings.
 */
export async function verifyTrace(trace) {
  const { hash, raw, ...body } = trace;
  const recomputed = await sha256(canonicalJson(body));
  const verdict = computeVerdict(body.findings || []);
  const hashOk = recomputed === hash;
  const verdictOk = verdict.level === body.verdict?.level
    && JSON.stringify(verdict.blocking) === JSON.stringify(body.verdict?.blocking ?? [])
    && JSON.stringify(verdict.review) === JSON.stringify(body.verdict?.review ?? []);
  return {
    hashOk,
    verdictOk,
    hash: recomputed,
    recordedHash: hash,
    recomputedVerdict: verdict,
    recordedVerdict: body.verdict,
    findings: (body.findings || []).length,
    note: hashOk && verdictOk
      ? 'This trace has not changed since it was written, and the verdict recomputes from its findings.'
      : !hashOk
        ? 'The body no longer matches the recorded hash: something in the trace was edited after the run.'
        : 'The verdict recorded in the trace does not follow from its findings.',
  };
}
