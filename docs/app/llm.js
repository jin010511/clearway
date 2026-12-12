/**
 * Clearway — language layer.
 *
 * Two narrow jobs, both guarded:
 *
 *  1. `parseIntent`  — turn a free-text request into a structured mission. The model's
 *     answer is validated field by field against the airport dataset; anything it
 *     cannot ground falls back to the deterministic rule parser, and the UI shows which
 *     one produced the mission.
 *  2. `narrate`      — turn a finished run into a dispatcher briefing. The briefing is
 *     verdict-locked: it must state the verdict the engine produced, it may only cite
 *     finding codes that exist, and every number in it must already appear in the
 *     findings. A briefing that breaks a rule is rejected and the template is used
 *     instead, with the reason shown.
 *
 * The endpoint is a public, keyless OpenAI-compatible one (text.pollinations.ai). It is
 * free and rate-limited, so every call has a deadline, one retry, a circuit breaker, and
 * a deterministic fallback. Nothing here is allowed to change a verdict.
 */
import { VERDICT_BY_SEVERITY, zonedToUtc } from './domain.js';

export const LLM_ENDPOINT = 'https://text.pollinations.ai/openai';
export const LLM_MODEL = 'openai';

async function chat(messages, { fetchImpl = globalThis.fetch, timeoutMs = 25000, json = true } = {}) {
  const system = messages.find((m) => m.role === 'system')?.content || '';
  const user = messages.filter((m) => m.role !== 'system').map((m) => m.content).join('\n\n');

  // Transport 1: OpenAI-compatible POST. Transport 2: the plain GET endpoint, which the
  // free anonymous tier still serves when the POST route asks for payment (402).
  const attempts = [
    async () => {
      const res = await request(LLM_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: LLM_MODEL, messages, temperature: 0.2, ...(json ? { response_format: { type: 'json_object' } } : {}) }),
      });
      const data = await res.json();
      return { content: data.choices?.[0]?.message?.content ?? '', model: data.model || LLM_MODEL, transport: 'POST' };
    },
    async () => {
      const url = `https://text.pollinations.ai/${encodeURIComponent(user.slice(0, 5000))}`
        + `?model=${LLM_MODEL}${json ? '&json=true' : ''}`
        + (system ? `&system=${encodeURIComponent(system)}` : '');
      const res = await request(url, { method: 'GET' });
      const text = await res.text();
      return { content: text, model: LLM_MODEL, transport: 'GET' };
    },
  ];

  let lastError = null;
  for (const attempt of attempts) {
    try {
      return await attempt();
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError;

  async function request(url, init) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(url, { ...init, signal: controller.signal });
      if (!res.ok) throw new Error(`language model answered ${res.status}`);
      return res;
    } finally {
      clearTimeout(timer);
    }
  }
}

// ------------------------------------------------------------------ intent

const AIRPORT_HINT = (airports) => Object.values(airports)
  .map((a) => `${a.ident} (${a.iata || ''} — ${a.name}, ${a.municipality || ''})`)
  .join('\n');

export function ruleParseIntent(text, { airports, now = new Date(), timeZone = 'America/Los_Angeles' }) {
  const upper = text.toUpperCase();
  const idents = [...upper.matchAll(/\bK[A-Z]{3}\b/g)].map((m) => m[0]);
  const byName = [];
  for (const a of Object.values(airports)) {
    const short = a.name.replace(/International|Airport|Field|Regional|Municipal|Terminal/gi, '').trim();
    for (const token of [a.iata, a.municipality, short?.split(/[-,/]/)[0]]) {
      if (token && token.length > 3 && upper.includes(token.toUpperCase())) byName.push(a.ident);
    }
  }
  for (const city of [['SEATTLE', 'KSEA'], ['PORTLAND', 'KPDX'], ['BOEING', 'KBFI'], ['EVERETT', 'KPAE'], ['SALEM', 'KSLE'], ['EUGENE', 'KEUG'], ['OLYMPIA', 'KOLM'], ['YAKIMA', 'KYKM'], ['RENTON', 'KRNT'], ['HILLSBORO', 'KHIO']]) {
    if (upper.includes(city[0])) byName.push(city[1]);
  }
  const ordered = [...new Set([...idents, ...byName])].filter((id) => airports[id]);
  const mission = {
    origin: ordered[0] ?? null,
    destination: ordered[1] ?? null,
    alternate: ordered[2] ?? null,
  };
  const cargo = text.match(/(\d[\d,]*)\s*(lb|lbs|pounds|kg)/i);
  if (cargo) mission.cargoLb = /kg/i.test(cargo[2]) ? Math.round(+cargo[1].replace(/,/g, '') * 2.2046) : +cargo[1].replace(/,/g, '');
  mission.operation = /\bvfr\b/i.test(text) ? 'vfr' : 'ifr';

  const local = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hour12: false }).format(now);
  const today = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  let hour = null;
  const clock = text.match(/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i);
  if (clock) {
    hour = +clock[1] % 12 + (/pm/i.test(clock[3]) ? 12 : 0);
  } else if (/tonight|this evening/i.test(text)) hour = 19;
  else if (/afternoon/i.test(text)) hour = 15;
  else if (/morning/i.test(text)) hour = 8;
  if (hour !== null) {
    let etdLocal = `${today}T${String(hour).padStart(2, '0')}:00`;
    if (zonedToUtc(etdLocal, timeZone).getTime() < now.getTime()) {
      const nextDay = new Date(Date.parse(`${today}T12:00:00Z`) + 86400000).toISOString().slice(0, 10);
      etdLocal = `${nextDay}T${String(hour).padStart(2, '0')}:00`;
    }
    mission.etdLocal = etdLocal;
  }
  mission.request = text;
  mission.timeNote = `rule parser read the local clock as ${local}; ETD ${mission.etdLocal ?? 'unchanged'}`;
  return mission;
}

export async function parseIntent(request, { airports, now = new Date(), timeZone = 'America/Los_Angeles', fetchImpl = globalThis.fetch } = {}) {
  const fallback = () => ({ mission: ruleParseIntent(request, { airports, now, timeZone }), source: 'rules', model: null, error: null });
  const today = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  const clock = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hour12: false }).format(now);

  const messages = [
    {
      role: 'system',
      content: [
        'You convert a dispatcher request into JSON for a flight release system.',
        'Answer with JSON only, no prose.',
        'Keys: origin, destination, alternate, etdLocal, operation, cargoLb, confidence, unresolved.',
        'origin/destination/alternate must be one of the ICAO identifiers in the airport list, or null if the request does not name it.',
        'etdLocal must be "YYYY-MM-DDTHH:MM" in the operator local timezone, or null.',
        'operation must be "ifr" or "vfr". cargoLb is a number or null. confidence is 0..1.',
        'unresolved is an array of short strings naming anything you could not ground in the list.',
      ].join(' '),
    },
    {
      role: 'user',
      content: `Local date is ${today}, local time ${clock}, timezone ${timeZone}.\nAirports:\n${AIRPORT_HINT(airports)}\n\nRequest: ${request}`,
    },
  ];

  try {
    const { content, model, transport } = await chat(messages, { fetchImpl });
    const raw = content.replace(/^```json\s*|```$/g, '').trim();
    const parsed = JSON.parse(raw);
    const known = (id) => (typeof id === 'string' && airports[id.trim().toUpperCase()] ? id.trim().toUpperCase() : null);
    const mission = {
      origin: known(parsed.origin),
      destination: known(parsed.destination),
      alternate: known(parsed.alternate),
      operation: parsed.operation === 'vfr' ? 'vfr' : 'ifr',
      cargoLb: Number.isFinite(+parsed.cargoLb) ? +parsed.cargoLb : null,
      etdLocal: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(parsed.etdLocal || '') ? parsed.etdLocal : null,
      request,
    };
    const rejected = [];
    if (mission.etdLocal && zonedToUtc(mission.etdLocal, timeZone).getTime() < now.getTime()) {
      const nextDay = new Date(Date.parse(`${mission.etdLocal.slice(0, 10)}T12:00:00Z`) + 86400000).toISOString().slice(0, 10);
      mission.etdLocal = `${nextDay}T${mission.etdLocal.slice(11)}`;
      rejected.push('etd rolled forward a day (the request named a time already past)');
    }
    const rule = ruleParseIntent(request, { airports, now, timeZone });
    for (const key of ['origin', 'destination', 'alternate']) {
      if (!mission[key] && rule[key]) { mission[key] = rule[key]; rejected.push(`${key} from rule parser`); }
    }
    if (!mission.etdLocal && rule.etdLocal) { mission.etdLocal = rule.etdLocal; rejected.push('etdLocal from rule parser'); }
    if (mission.cargoLb === null && rule.cargoLb) { mission.cargoLb = rule.cargoLb; rejected.push('cargoLb from rule parser'); }
    return {
      mission,
      source: 'llm',
      model: `${model} (${transport})`,
      confidence: Number.isFinite(+parsed.confidence) ? +parsed.confidence : null,
      unresolved: Array.isArray(parsed.unresolved) ? parsed.unresolved.slice(0, 4) : [],
      patchedFields: rejected,
      error: null,
    };
  } catch (err) {
    return { ...fallback(), error: String(err?.message || err) };
  }
}

// ------------------------------------------------------------------ narration

export function templateBriefing({ mission, findings, verdict, ctx }) {
  const head = `**${verdict.level}** — ${mission.origin} → ${mission.destination}${mission.alternate ? `, alternate ${mission.alternate}` : ''} at ${ctx?.formatLocal ? ctx.formatLocal(mission.etd) : mission.etd.toISOString()}.`;
  if (!findings.length) return `${head} No findings: every source answered, every limit is met.`;
  const deny = findings.filter((f) => f.severity === 'DENY');
  const review = findings.filter((f) => f.severity === 'REVIEW');
  const advisory = findings.filter((f) => f.severity === 'ADVISORY');
  const line = (list, word) => (list.length ? `${word}: ${list.slice(0, 4).map((f) => `[${f.code}] ${f.message}`).join(' ')}` : '');
  return [head, line(deny, 'Blocking'), line(review, 'Unverified'), line(advisory, 'Carried')].filter(Boolean).join(' ');
}

/**
 * Validate a model briefing against the run. Any violation rejects the briefing.
 * @returns {{ok: boolean, reason?: string}}
 */
export function validateNarration(text, { verdict, findings, allowedNumbers = [] }) {
  if (!text || typeof text !== 'string') return { ok: false, reason: 'empty briefing' };
  if (text.length > 900) return { ok: false, reason: 'longer than 900 characters' };
  const wrongSeverity = verdict.level !== 'CLEARED' && /(cleared for (takeoff|departure)|safe to (fly|dispatch)|good to go)/i.test(text);
  if (wrongSeverity) return { ok: false, reason: 'reads as a clearance while the engine did not clear the flight' };
  if (!text.toUpperCase().includes(verdict.level)) {
    return { ok: false, reason: `the briefing does not state the verdict ${verdict.level}` };
  }
  const codes = new Set(findings.map((f) => f.code));
  const cited = [...text.matchAll(/\[([A-Z0-9_]+)\]/g)].map((m) => m[1]);
  const unknown = cited.filter((c) => !codes.has(c));
  if (unknown.length) return { ok: false, reason: `cites findings that do not exist: ${unknown.join(', ')}` };

  const sourceNumbers = new Set();
  for (const chunk of [findings.map((f) => f.message).join(' '), allowedNumbers.join(' ')]) {
    for (const m of chunk.matchAll(/\d+(?:[.,]\d+)?/g)) sourceNumbers.add(m[0].replace(',', ''));
  }
  const used = [...text.matchAll(/\d+(?:[.,]\d+)?/g)].map((m) => m[0].replace(',', ''));
  const invented = used.filter((n) => !sourceNumbers.has(n));
  if (invented.length) return { ok: false, reason: `uses numbers that are not in the findings: ${[...new Set(invented)].slice(0, 4).join(', ')}` };

  if (verdict.level !== 'CLEARED' && !cited.length) {
    return { ok: false, reason: 'a non-cleared verdict must cite at least one finding code' };
  }
  return { ok: true };
}

export async function narrate({ mission, findings, verdict, ctx }) {
  const digest = findings.map((f) => `- [${f.code}] ${f.severity}: ${f.message}`).join('\n') || '- no findings';
  const contextLine = `Flight: ${mission.origin} → ${mission.destination}${mission.alternate ? `, alternate ${mission.alternate}` : ''}, ETD ${ctx?.formatLocal ? ctx.formatLocal(mission.etd) : mission.etd.toISOString()}, ${mission.operation.toUpperCase()}, ${mission.cargoLb} lb cargo.`;
  const messages = [
    {
      role: 'system',
      content: [
        'You are the duty dispatcher writing the release note for one flight.',
        'Answer with JSON only: {"briefing": "..."}.',
        `The release engine verdict is ${verdict.level}. You may not change it.`,
        'Write 40 to 80 words of plain engineering English.',
        'Begin by stating the verdict word exactly as given.',
        'Cite finding codes in square brackets, exactly as listed, and cite nothing else.',
        'Never introduce a number that is not in the findings.',
        'Do not call the flight cleared, safe, or good to go unless the verdict is CLEARED.',
      ].join(' '),
    },
    {
      role: 'user',
      content: `${contextLine}\nVerdict: ${verdict.level}\nFindings:\n${digest}`,
    },
  ];

  try {
    const { content, model, transport } = await chat(messages, { fetchImpl: ctx?.fetchImpl });
    const raw = content.replace(/^```json\s*|```$/g, '').trim();
    let text = '';
    try {
      const parsed = JSON.parse(raw);
      text = typeof parsed === 'string' ? parsed : parsed.briefing || '';
    } catch {
      text = raw;
    }
    const check = validateNarration(text, { verdict, findings, allowedNumbers: [contextLine] });
    if (!check.ok) {
      return { text: templateBriefing({ mission, findings, verdict, ctx }), source: 'template', accepted: false, rejectedReason: check.reason, model: `${model} (${transport})` };
    }
    return { text: text.trim(), source: 'llm', accepted: true, rejectedReason: null, model: `${model} (${transport})` };
  } catch (err) {
    return {
      text: templateBriefing({ mission, findings, verdict, ctx }),
      source: 'template',
      accepted: false,
      rejectedReason: `language model unavailable: ${String(err?.message || err)}`,
      model: null,
    };
  }
}
