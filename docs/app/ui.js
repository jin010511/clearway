/**
 * Clearway — view layer. Plain DOM, no framework, no build step.
 */
import { computeVerdict, round } from './domain.js';
import { agentLabel } from './agents.js';

const $ = (sel) => document.querySelector(sel);

export function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined) continue;
    if (k === 'class') node.className = v;
    else if (k === 'html') node.innerHTML = v;
    else if (k === 'text') node.textContent = v;
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v);
  }
  for (const c of [].concat(children)) {
    if (c === null || c === undefined) continue;
    node.append(c.nodeType ? c : document.createTextNode(String(c)));
  }
  return node;
}

const pill = (text, cls) => el('span', { class: `sev ${cls}`, text });

// ------------------------------------------------------------------ form

export function fillAirports(selects, airports, selected) {
  const list = Object.values(airports).sort((a, b) => a.ident.localeCompare(b.ident));
  for (const select of selects) {
    select.innerHTML = '';
    for (const a of list) {
      select.append(el('option', { value: a.ident, text: `${a.ident} — ${a.municipality || a.name}` }));
    }
    if (selected) select.value = selected;
  }
}

export function renderDefects(container, defects, onToggle) {
  container.innerHTML = '';
  for (const d of defects) {
    const box = el('input', { type: 'checkbox', checked: d.enabled ? 'checked' : null });
    box.addEventListener('change', () => onToggle(d.id, box.checked));
    const node = el('label', { class: `defect${d.enabled ? '' : ' off'}` }, [
      box,
      el('div', {}, [
        el('div', {}, [el('span', { class: 'id', text: `${d.id} · MEL ${d.mel}` }), ' ', el('span', { class: 'desc', text: d.description })]),
        el('div', { class: 'desc', text: d.noGo ? 'no-go item' : `deferral expires in ${d.deferralExpiresHours} h` }),
      ]),
    ]);
    container.append(node);
  }
}

// ------------------------------------------------------------------ verdict

export function renderVerdict(run, { startedAt } = {}) {
  const card = $('#verdictCard');
  const level = $('#verdictLevel');
  const sub = $('#verdictSub');
  const stats = $('#verdictStats');
  card.classList.remove('idle', 'cleared', 'conditional', 'hold', 'denied');
  stats.innerHTML = '';

  if (!run) return;

  card.classList.add(run.verdict.level.toLowerCase());
  level.textContent = run.verdict.level;

  const counts = {
    DENY: run.findings.filter((f) => f.severity === 'DENY').length,
    REVIEW: run.findings.filter((f) => f.severity === 'REVIEW').length,
    ADVISORY: run.findings.filter((f) => f.severity === 'ADVISORY').length,
  };

  sub.innerHTML = '';
  const sentence = run.verdict.level === 'CLEARED'
    ? 'Every source answered, every limit is met, and nothing is left unverified.'
    : run.verdict.level === 'CONDITIONAL'
      ? 'The flight can be filed, carrying the advisories below.'
      : `${counts.DENY} blocking finding${counts.DENY === 1 ? '' : 's'}, ${counts.REVIEW} that could not be verified.`;
  sub.append(sentence);

  const stat = (label, value, mono = false) => el('span', { class: `stat${mono ? ' mono' : ''}` }, [label, ' ', el('b', { text: String(value) })]);
  stats.append(
    stat('blocking', counts.DENY),
    stat('unverified', counts.REVIEW),
    stat('carried', counts.ADVISORY),
    stat('agents', `${run.tasks.filter((t) => t.status === 'ok').length}/${run.tasks.length}`),
    stat('tool calls', run.metrics.toolCalls),
    stat('wall', `${(run.metrics.wallMs / 1000).toFixed(1)} s`),
    stat('trace', run.hash.slice(0, 12), true),
  );
}

export function renderBriefing(narration) {
  const box = $('#briefing');
  if (!narration) { box.hidden = true; return; }
  box.hidden = false;
  box.innerHTML = '';
  box.append(el('div', { html: markdownLite(narration.text) }));
  const reason = narration.rejectedReason;
  const meta = narration.source === 'llm'
    ? `Model briefing (${narration.model || 'language model'}), accepted by the verdict lock: it states the run's verdict, cites only real finding codes, and introduces no new numbers.`
    : reason
      ? `Template briefing — ${/deterministic writer/.test(reason) ? reason : `the model's draft was not used (${reason}); the deterministic writer took over`}.`
      : 'Template briefing — the model was unavailable, so the deterministic writer took over.';
  box.append(el('span', { class: 'meta', text: meta }));
}

// ------------------------------------------------------------------ release path

/**
 * The planner's output as the operator sees it: one card per move, with the arithmetic in the
 * open, and a button that applies the change to the form and runs the desk again.
 */
export function renderPath(container, run, { onApply } = {}) {
  container.innerHTML = '';
  const path = run?.path;
  if (!path || !path.moves?.length) {
    container.hidden = true;
    return;
  }
  container.hidden = false;

  const proj = path.projection;
  const head = el('div', { class: 'path-head' }, [
    el('h3', { text: 'Path to release' }),
    el('span', { class: `badge ${proj.level === run.verdict.level ? 'quiet' : ''}`, text: `projected ${proj.level}` }),
  ]);
  container.append(head);
  container.append(el('p', { class: 'path-note', text: path.note }));

  for (const m of path.moves) {
    const kind = m.action ? 'filed' : m.needs === 'source' ? 'wait' : 'record';
    const card = el('div', { class: `move ${kind}` }, [
      el('div', { class: 'move-head' }, [
        el('span', { class: 'sev ' + (m.severity || 'ADVISORY'), text: m.severity || 'ADVISORY' }),
        el('code', { text: (m.codes?.length > 1 ? m.codes.join(' · ') : m.code) + (m.subject ? ` · ${m.subject}` : '') }),
        el('span', { class: 'move-kind', text: kind === 'filed' ? 'filed change' : kind === 'wait' ? 'wait on source' : 'record change' }),
      ]),
      el('div', { class: 'move-title', text: m.title }),
      el('div', { class: 'move-detail', text: m.detail }),
      m.action
        ? el('button', {
          class: 'btn small',
          text: m.action.label ? `Apply: ${m.action.label}` : 'Apply and re-run',
          onclick: () => onApply && onApply(m.action),
        })
        : null,
    ]);
    container.append(card);
  }
}

function markdownLite(text) {
  return String(text)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')
    .replace(/\[([A-Z0-9_]+)\]/g, '<code>[$1]</code>');
}

// ------------------------------------------------------------------ agents

export function renderAgents(container, agentState) {
  container.innerHTML = '';
  for (const [id, a] of Object.entries(agentState)) {
    const chips = (a.findings || []).map((code) => el('span', { class: 'badge quiet', text: code }));
    container.append(el('div', { class: `agent ${a.status || ''}` }, [
      el('span', { class: 'dot' }),
      el('div', {}, [
        el('div', { class: 'name', text: agentLabel(id) }),
        el('div', { class: 'sum', text: a.summary || (a.status === 'running' ? 'working…' : 'waiting') }),
        chips.length ? el('div', { class: 'chips' }, chips) : null,
      ]),
      el('span', { class: 'ms', text: a.ms ? `${a.ms} ms` : '' }),
    ]));
  }
}

// ------------------------------------------------------------------ findings

export function renderFindings(container, findings, { ran = true } = {}) {
  container.innerHTML = '';
  if (!findings.length) {
    container.append(el('div', {
      class: 'empty',
      text: ran ? 'No findings. Every agent answered and every limit was met.' : 'Press Run release to dispatch the desk.',
    }));
    return;
  }
  const order = { DENY: 0, REVIEW: 1, ADVISORY: 2 };
  for (const f of [...findings].sort((a, b) => (order[a.severity] ?? 9) - (order[b.severity] ?? 9))) {
    container.append(el('div', { class: 'finding' }, [
      pill(f.severity, f.severity),
      el('div', { class: 'code' }, [
        f.code,
        el('small', { text: `${agentLabel(f.agent)}${f.subject ? ` · ${f.subject}` : ''}` }),
      ]),
      el('div', {}, [
        el('div', { class: 'msg', text: f.message }),
        f.limit ? el('span', { class: 'limit', text: `limit ${f.limit.name} = ${f.limit.value}` }) : null,
      ]),
    ]));
  }
}

// ------------------------------------------------------------------ evidence

export function renderEvidence(container, run) {
  container.innerHTML = '';
  if (!run) { container.append(el('div', { class: 'empty', text: 'Run the desk to collect evidence.' })); return; }
  for (const task of run.tasks) {
    const ev = (run.evidence || {})[task.id] || [];
    if (!ev.length) continue;
    const d = el('details', { class: 'ev' });
    d.append(el('summary', { text: `${agentLabel(task.id)} — ${ev.length} evidence record${ev.length === 1 ? '' : 's'}` }));
    d.append(el('pre', { text: JSON.stringify(ev, null, 1) }));
    container.append(d);
  }
  container.append(el('details', { class: 'ev' }, [
    el('summary', { text: `Tool calls — ${run.toolCalls.length} recorded` }),
    el('pre', { text: JSON.stringify(run.toolCalls, null, 1) }),
  ]));
}

// ------------------------------------------------------------------ trace

export function renderTrace(container, run, { onDownload, onVerify, onVerifyCurrent, onVerifyTampered, onCompare } = {}) {
  container.innerHTML = '';
  if (!run) { container.append(el('div', { class: 'empty', text: 'No trace yet.' })); return; }

  container.append(el('div', { class: 'trace-head' }, [
    el('span', { class: 'hash', text: `sha256 ${run.hash}` }),
    el('button', { class: 'btn small', text: 'Download trace', onclick: onDownload }),
  ]));

  const box = el('textarea', { spellcheck: 'false', placeholder: 'Paste a saved trace here to check it offline…' });
  const result = el('div', { class: 'verify-result', text: 'Recomputes the hash and the verdict in this page. Nothing is sent anywhere.' });
  const verifyBtn = el('button', { class: 'btn small', text: 'Verify pasted trace', onclick: () => onVerify(box.value, result) });
  const currentBtn = el('button', { class: 'btn small', text: 'Verify this run', onclick: () => onVerifyCurrent(box, result) });
  const tamperBtn = el('button', { class: 'btn small', text: 'Simulate an edit, then verify', onclick: () => onVerifyTampered(box, result) });
  const diffBtn = el('button', { class: 'btn small', text: 'Compare with this run', onclick: () => onCompare(box.value, result) });
  container.append(el('div', { class: 'verify' }, [box, el('div', { class: 'row' }, [currentBtn, tamperBtn, verifyBtn, diffBtn]), result]));

  container.append(el('details', { class: 'ev', open: '' }, [
    el('summary', { text: 'Trace body (the exact bytes that were hashed)' }),
    el('pre', { text: JSON.stringify(stripRaw(run), null, 1) }),
  ]));
}

/** Render a two-trace comparison into the Trace tab's result block. */
export function renderDiff(node, diff) {
  node.innerHTML = '';
  node.append(el('b', { text: diff.unchanged ? 'Reproduced. ' : 'Changed. ' }));
  node.append(el('span', { text: `Verdict ${diff.verdict.from ?? '?'} → ${diff.verdict.to ?? '?'}. ` }));
  node.append(el('span', {
    class: 'hash',
    text: `${diff.counts.findings.from} → ${diff.counts.findings.to} findings, ${diff.counts.toolCalls.from ?? '?'} → ${diff.counts.toolCalls.to ?? '?'} tool calls`,
  }));
  if (diff.mission.length) {
    node.append(el('div', { class: 'diff-block' }, [
      el('div', { class: 'diff-title', text: 'Mission' }),
      ...diff.mission.map((m) => el('div', { class: 'diff-line', text: `${m.field}: ${fmt(m.from)} → ${fmt(m.to)}` })),
    ]));
  }
  const section = (title, rows, cls) => (rows.length ? el('div', { class: 'diff-block' }, [
    el('div', { class: 'diff-title', text: title }),
    ...rows.map((r) => el('div', { class: `diff-line ${cls || ''}`, text: r })),
  ]) : null);
  for (const block of [
    section('Findings removed', diff.removed.map((f) => `${f.severity} ${f.code}${f.subject ? ` · ${f.subject}` : ''}`), 'gone'),
    section('Findings added', diff.added.map((f) => `${f.severity} ${f.code}${f.subject ? ` · ${f.subject}` : ''}`), 'new'),
    section('Severity changed', diff.severityChanged.map((s) => `${s.code}${s.subject ? ` · ${s.subject}` : ''}: ${s.from} → ${s.to}`)),
  ]) {
    if (block) node.append(block);
  }
  if (diff.unchanged) node.append(el('div', { class: 'diff-line', text: diff.note }));
}

const fmt = (v) => (v === null || v === undefined ? '—' : String(v));

export function stripRaw(run) {
  const { raw, ...rest } = run;
  return rest;
}

// ------------------------------------------------------------------ method

export function renderMethod(container, { policy, operator, model, airports }) {
  container.className = 'panel method';
  const rows = Object.entries(policy.limits)
    .filter(([, v]) => typeof v === 'number')
    .map(([k, v]) => el('tr', {}, [el('td', {}, [el('code', { text: k })]), el('td', { text: String(v) })]));
  const metric = model?.metrics;
  container.innerHTML = `
  <h3>What one run does</h3>
  <p>Ten agents each own one source of truth. The orchestrator runs them in dependency order,
  at most four at a time, under a hard budget of 24 tool calls and 60 seconds. Every outside read
  goes through one tool layer that caches for two minutes, retries transient failures twice with
  jitter, and opens a per-host circuit breaker after five failures. A task that throws becomes a
  <b>REVIEW</b> finding: the desk will not sign on partial evidence.</p>

  <h3>The verdict is a join, not a guess</h3>
  <p>Every agent returns findings with a severity. <code>DENIED</code> if anything is blocking,
  <code>HOLD</code> if anything could not be verified, <code>CONDITIONAL</code> if only advisories
  are carried, <code>CLEARED</code> otherwise. No model sits in that path — in a regulated release
  the signature has to be reproducible — so the two learned components advise and never decide.</p>

  <h3>After the verdict: the path</h3>
  <p>The desk refuses, and then says what would have to change. A deterministic planner reads the
  run's own numbers — the fuel plan, the takeoff factors, the TAF periods, the policy limits — and
  returns the smallest set of moves that would remove each finding: a filed change (fuel, cargo,
  departure time, alternate), a record change (a defect signed off, night landings), or a wait on a
  named source. Anything it can only wait for is shown as a wait, not invented. The projected level
  on the card is a <b>projection</b>, not a verdict: applying a move re-runs the desk, and only that
  run can change the verdict.</p>

  <h3>The language layer has a budget too</h3>
  <p>The keyless endpoint behind intent parsing and the briefing gives roughly one reply per IP per
  45 s and answers 402 with a <code>retry-after</code> when it is spent. That is handled as a rate
  limit, not as an error: the retry window is read from the response, no request goes out while it
  runs, identical requests are served from a session cache, and every attempt is counted in the
  trace. A briefing that cannot be written by the model is written by the deterministic writer, and
  the header badge says which state the model is in.</p>

  <h3>Where the AI is, and what it may not do</h3>
  <p><b>Intent parsing:</b> a language model turns the dispatcher's sentence into a mission, and every
  field is validated against the airport dataset; anything ungrounded falls back to a rule parser and
  the UI says which one won.</p>
  <p><b>Precedent model:</b> a logistic regression trained in this page on
  ${metric ? metric.rows : 240} recorded demo releases (${metric ? metric.trainRows : 0} train /
  ${metric ? metric.holdoutRows : 0} holdout, holdout AUC ${metric ? metric.holdoutAuc : '—'}). It answers
  "is this like what this operator signs?" with a probability and a distance to history, and its
  disagreement with a passing policy verdict is shown as an advisory.</p>
  <p><b>Briefing:</b> the model writes the release note, but the note is verdict-locked: it must state the
  engine's verdict, may cite only finding codes that exist, may not introduce a number that is not in the
  findings, and may not read as a clearance unless the verdict is <code>CLEARED</code>. Break a rule and the
  deterministic writer takes over, with the reason printed on the page.</p>

  <h3>Policy pack ${policy.version}</h3>
  <table class="table"><tr><th>limit</th><th>value</th></tr>${rows.map((r) => r.outerHTML).join('')}</table>

  <h3>Data, and what is demo data</h3>
  <table class="table">
    <tr><th>source</th><th>what it provides</th><th>status</th></tr>
    <tr><td>NWS <code>api.weather.gov</code></td><td>observations, TAF products, active alerts</td><td>live, public, read at run time</td></tr>
    <tr><td>OurAirports</td><td>${Object.keys(airports).length} airports, runway ends, true headings, surfaces, lengths</td><td>public domain, shipped as a file</td></tr>
    <tr><td>Sun position</td><td>sunrise and sunset for the night-time checks</td><td>computed locally (NOAA low-precision, ±3 min)</td></tr>
    <tr><td>Operator records</td><td>aircraft, defects, crew duty and currency, fuel on board</td><td><b>demo data</b> shipped with the app</td></tr>
    <tr><td>Precedent history</td><td>${metric ? metric.rows : 240} past releases used by the model</td><td><b>synthetic</b>, generated by <code>tools/build_history.py</code></td></tr>
    <tr><td>Language model</td><td>intent parsing, briefing draft</td><td>public keyless endpoint, rate-limited, always has a fallback</td></tr>
  </table>

  <h3>What this system cannot do</h3>
  <ul>
    <li>It does not replace a dispatcher, a flight release, or a forecaster. It is a screening desk for a demo operator.</li>
    <li>The takeoff and landing numbers are a transparent approximation (density altitude, weight ratio, wind, surface, policy margin) — not AFM/POH data. Every factor is printed next to the number.</li>
    <li>Winds aloft are approximated from the surface wind resolved along the route; there is no winds-aloft feed here.</li>
    <li>NOTAMs, airspace reservations and TFRs are not ingested; the hazard agent reads NWS alerts only.</li>
    <li>Only ${Object.keys(airports).length} airports are in the shipped extract, and only US stations publish the open feeds used here, so the demo corridor is the Pacific Northwest.</li>
    <li>Sunrise/sunset is accurate to a few minutes, which is why the night check carries a 15-minute buffer.</li>
  </ul>
  <p class="micro">Operator shipped with this build: ${operator.operator.name}. Model endpoint: <code>text.pollinations.ai</code>. Nothing about a run is sent anywhere except the request text you type, which goes to that endpoint when you press “Read with the model”.</p>
  `;
}
