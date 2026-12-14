# Extending Clearway

The point of the agent graph is that a new source, a new rule or a new operator is an addition,
not a rewrite. This page is the contract: what a data adapter, an agent, a policy limit and an
operator profile have to look like, in the order you would add them.

Nothing here needs a build step. Edit the file, reload the page, run the tests.

---

## 1. A new data source (adapter)

All outside reads go through `Toolbox` in `docs/app/data-sources.js`. A source is a URL builder
plus a normaliser:

```js
// data-sources.js
export const SOURCES = {
  // …
  notams: (icao) => `https://api.example.org/notams/${icao}`,
};
```

Rules that make the adapter safe:

| Rule | Why |
| --- | --- |
| Build the URL in `SOURCES`, never inline in an agent | One place to see every host the page talks to, and the CSP `connect-src` list matches it. |
| Give it a cache TTL that matches its publication rate | A NOTAM set changes slowly; an observation is hourly. `tools.getJson(url, { ttlMs: … })`. |
| Let failures throw a `ToolError` | The tool layer turns timeouts, 429/5xx and network errors into typed errors; the agent turns them into a finding. |
| Return raw evidence, not a summary | The trace stores what the source actually said, so a review can re-read it. |

A host that is not in `docs/index.html`'s `Content-Security-Policy` `connect-src` will be blocked by
the browser, by design: widening the policy is a deliberate commit, not an accident.

## 2. A new agent

An agent is a function `(ctx) => { findings, evidence, data, summary }` in `docs/app/agents.js`,
registered in `TASKS` in `docs/app/orchestrator.js`:

```js
export const TASKS = [
  // …
  { id: 'notam', deps: ['route'], fn: notamAgent },
];
```

The contract:

- **One source of truth.** An agent reads `ctx.results` and its own source; it never reads another
  agent's `raw` output or writes to shared state.
- **Every finding is typed.** `{ code, severity, agent, subject, message, evidence[], limit? }`.
  `severity` is one of `ALLOW`, `ADVISORY`, `REVIEW`, `DENY`; a threshold-driven finding carries the
  limit that produced it, so the UI can print `limit name = value` beside the message.
- **A value you could not read is `null`, and `null` is a `REVIEW`.** Never coerce a missing value
  to a safe default: that is exactly the failure this system exists to prevent.
- **A throw is not a pass.** If your agent throws, the orchestrator records `<ID>_FAILED` at
  `REVIEW`. You do not need to catch everything — but you do need to not swallow errors silently.
- **`data` is what downstream agents consume.** Keep it small and documented; it is not the trace.

Then add the new code(s) to the planner in `docs/app/planner.js` if a filed change, a record change
or a wait would remove them — otherwise the Path to release will not know what to offer.

## 3. A new policy limit

Limits live in `docs/app/data/policy-pack.json` under `limits`, and are read as
`policy.limits.<name>`. Because every finding carries `limit: { name, value }`, a new limit shows up
on the Method tab and in the trace without any extra plumbing.

Two habits:

- name the limit after the **operator's rule**, not the code's variable (`nightLandingsRequired`,
  not `n3`);
- bump `policy.version` when a number changes. The version is in the trace, so two releases that
  disagree can be compared.

## 4. A new operator profile

`docs/app/data/operator.json` holds the demo operator: aircraft, defects, crew, and a
`defaultMission`. A second profile is a second JSON file plus a selector in `docs/app/main.js`
(`state.operator = …`). The engine does not care which one it is given — that is the scaling story:
the same desk, the same lattice, a different pack.

Precedent history is trained per operator in the browser (`docs/app/data/precedents.json`), so a real
operator's records replace the synthetic set without touching code.

## 5. Tests for anything you add

`node --test "tests/*.test.mjs"` runs the whole suite with no network. The fixtures in
`tests/fixtures.mjs` are captured NWS payload shapes, including a deliberately missing visibility
field (`qualityControl: "Z"`), so an agent can be exercised against the exact shape that matters.

Three properties to test for a new agent:

1. a good answer produces no finding (or only the expected advisory);
2. a missing field produces a `REVIEW` with the source named;
3. a source failure produces a finding and the run still finishes.

The planner has the same shape of test: the arithmetic of a move, and the projection it produces.
