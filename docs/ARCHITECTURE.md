# Clearway — architecture

A release desk has one job that is easy to state and hard to trust: decide whether a specific flight may go, from evidence that was true a few minutes ago, and be able to say why afterwards.

Clearway is built around three convictions.

1. **The decision must be reproducible.** A signature on a release is a regulated act. If a model can flip the verdict, nobody can audit the flight. So the verdict is a pure function of typed findings, and the trace is hashed.
2. **An outage is not a pass.** The dangerous failure in this domain is not a wrong number; it is a missing one that silently becomes "fine". Every unreadable field becomes a `REVIEW` finding.
3. **Models are good at language and calibration, not at signing.** The two learned components do exactly what the first two convictions leave them: parse intent, advise with a probability, and explain the decision that was already made.

---

## 1. The run

```
                 ┌──────────────┐
                 │   mission    │  origin, destination, alternate, ETD,
                 └──────┬───────┘  operation, aircraft, crew, cargo, fuel
                        │
   ┌────────────────────┼────────────────────┬───────────────────┐
   ▼                    ▼                    ▼                   ▼
weatherObs          aircraft              hazard              (level 0, parallel)
   │                    │                    │
   ├────────► route ────┼────────────────────┤
   ├────────► runway ───┤                    │                (level 1)
   │            │       │                    │
   ├─► forecast │       │                    │                (level 2)
   │            ▼       │                    │
   │       performance  │                    │
   ├─► fuel             │                    │
   └─► crew             │                    │
                        ▼                    ▼
                    precedent  (needs the numbers the others produced)
                        │
                        ▼
                    verdict  (pure join of every finding)
                        │
                        ├─► path (deterministic planner: what would move this verdict)
                        ├─► narration (model draft, verdict-locked, template fallback)
                        └─► trace (canonical JSON → SHA-256)
```

The graph is declared in `orchestrator.js` as `TASKS` with explicit `deps`; `planLevels()` topologically sorts it and throws on a cycle, so the ordering in the code is the ordering in the trace. Each level runs up to four tasks concurrently. Each task has a 25 s deadline; a task that throws or times out becomes a `REVIEW` finding with the agent id in the code (`WEATHEROBS_FAILED`, …) so the desk can never treat a crashed agent as an agent that found nothing.

## 2. The tool layer

Everything that leaves the page goes through `Toolbox.getJson`:

| Concern | Behaviour |
| --- | --- |
| Caching | 2 minutes per URL by default, 10 minutes for TAF products. The cache is a `Map` owned by the page and handed to each run's `Toolbox`, so a second press of Run inside the window is served from it. A hit is recorded in the trace as `status: "cache"` and counted in `metrics.cacheHits`. |
| Deadline | `AbortController` per attempt, 12 s default. |
| Retries | Two retries on network errors, timeouts, 429 and 5xx, with exponential backoff plus jitter. 4xx other than 429 is not retried. |
| Circuit breaker | Per host. Five recorded failures open the host for 60 s; calls during that window fail fast as `circuit_open` and are logged as such. |
| Budget | 24 tool calls and 60 s of wall clock per run. Exceeding it raises `budget`, which becomes a finding. |
| Recording | Every attempt is appended to the trace: label, URL, host, status, attempts, duration, timestamp. |

Two consequences worth watching in a demo: unplug the network and the run still completes in a couple of seconds (retries then breaker), with every source named as unverified; and because the cache is shared across runs, pressing **Run release** twice shows the second run doing almost no network work — the trace says so honestly instead of pretending to be fresh (`cacheHits: 8, networkCalls: 0`).

### The language layer's own budget

The model endpoint is a free, keyless one. It allows roughly one reply per IP per 45 s and answers
402 with a `retry-after` header when that is spent — a rate limit, not a failure. `llm.js` treats it
as such:

| Concern | Behaviour |
| --- | --- |
| Rate limit | 402/429 sets a cooldown clock from `retry-after`; no request is attempted while it runs, and the header badge shows `model cooling down N s`. |
| Transports | POST (OpenAI-compatible) then GET (the keyless route, separate bucket). The GET prompt contains the word `json` (without it the endpoint answers 400) and is flattened (a newline in the path answers 404) — both checked against the live endpoint, not assumed. |
| Cache | Identical message sets are answered from an in-memory map for the life of the page, so a repeated run costs no quota. |
| Accounting | Calls, cache hits, failures and the cooldown are counted and the narration's transport, latency and statuses are stored in the trace. |
| Fallback | Intent falls back to the rule parser and the briefing to the deterministic writer; the reason is printed on the page and stored. |

Staleness is separate from fetch time. The weather agent compares the **observation timestamp** against `observationMaxAgeMin`; a cached copy of an old observation is still an old observation.

## 3. The agents

Each agent is a function `(ctx) => {findings, evidence, data, summary}`. `ctx` carries the mission, the airport extract, the policy pack, the operator records, the toolbox, the results of completed tasks, and a local-time formatter. Agents never write to each other's state and never call each other; they read `ctx.results`.

`data` is the structured output downstream agents consume (`route` produces the ETA the `crew` and `forecast` agents need, `runway` produces the headwind component `performance` needs, and so on). `evidence` is what the UI shows under **Evidence** and what the trace stores, trimmed of long strings.

The rule every agent follows:

```js
if (value === null) finding({ code: 'X_UNKNOWN', severity: 'REVIEW', message: '…because it could not be read' })
else if (value < limit) finding({ code: 'X_BELOW', severity: 'DENY', evidence: [...], limit: { name, value } })
```

A finding without evidence or without its limit is a bug: the UI renders `limit name = value` beside every threshold-driven message so a dispatcher can argue with the policy, not with the software.

## 4. The verdict lattice

```
ALLOW=0  ADVISORY=1  REVIEW=2  DENY=3

verdict = max(severity of every finding)
  3 → DENIED        the flight may not go as filed
  2 → HOLD          something could not be verified; go get the evidence
  1 → CONDITIONAL   file it, but the advisories ride along on the release
  0 → CLEARED
```

`computeVerdict` is 15 lines of pure code with no I/O, and it is the only place a verdict is produced. It is also the function the Trace tab re-runs when it verifies a pasted trace, which is why tampering is detectable without a server: the hash catches edits to the body, and the recomputed verdict catches a body whose findings no longer justify its verdict.

## 5. Where the models are
### Intent parsing (`llm.js: parseIntent`)

The dispatcher's sentence goes to a chat model with an explicit JSON contract and the list of airports. The answer is validated field by field:

- `origin/destination/alternate` must exist in `airports.json`, or they become `null`;
- `etdLocal` must match `YYYY-MM-DDTHH:MM`;
- `operation` must be `ifr`/`vfr`;
- anything the model failed to ground is filled from a deterministic rule parser, and the UI badge says which fields came from where (`patched: destination from rule parser`).

A model that cannot be reached degrades to the rule parser with the reason printed. Nothing is submitted on an unvalidated field.

### Precedent model (`precedent.js`)

Eight features — crosswind, visibility, ceiling, density altitude, fuel margin, duty remaining, open MEL count, night flag — standardised, then a logistic regression trained in the browser with deterministic initialisation and a fixed 80/20 split. Metrics (train/holdout accuracy, holdout AUC, loss curve) are shown on the Method tab and stored in the trace, so the model's quality is part of the release record.

Two outputs:

- `P(signed as filed)` — if the policy verdict passes but the model's probability is below `riskDissentProbability`, that disagreement is an **advisory**, not a veto;
- distance to history — the largest per-feature z-score against the training rows. Beyond `oodZScore` the mission is `UNPRECEDENTED` and the desk asks for a human, because a policy pack cannot anticipate what it has never encoded.

Training data in the demo is synthetic and labelled as such everywhere it appears (`tools/build_history.py`, fixed seed, documented utility). Swap `precedents.json` for real records and the same code trains on them.

### Briefing (`llm.js: narrate` + `validateNarration`)

The briefing is the highest-risk place to put a model, because prose is where a `HOLD` quietly becomes "good to go". The verdict lock makes the model's draft subject to four hard checks:

| Check | Rejection reason |
| --- | --- |
| States the engine's verdict word | "the briefing does not state the verdict HOLD" |
| Does not read as a clearance unless `CLEARED` | "reads as a clearance while the engine did not clear the flight" |
| Cites only finding codes that exist | "cites findings that do not exist: …" |
| Introduces no number that is not in the findings | "uses numbers that are not in the findings: …" |

A rejected draft is replaced by the deterministic writer, and the rejection reason is displayed on the page and stored in the trace. In the demo runs during development the model cleared all four checks on most attempts; the interesting runs are the ones it did not.

## 6. The path: what would have to change

A refusal is only half an answer. `planner.js: planReleasePath` runs after the verdict and reads
nothing but that run — its findings, the agent `data` the findings came from, the policy pack and the
operator record. For each finding it produces at most one move:

| Move kind | Example | Where the number comes from |
| --- | --- | --- |
| Filed change | Load 140 gal · cut cargo to 3,300 lb · depart 09:45 · file KUAO as alternate | The run's own fuel plan, takeoff/landing factors, TAF periods, and the 60 nm alternate ring |
| Record change | Clear DEF-104 · log 3 night landings | The operator record, with the action named as a record change rather than applied silently |
| Wait | Next KBFI observation in 35 min · next TAF | The station's publication rate; no value is invented |
| Nothing | A crew duty or airworthiness record the desk cannot see | The move says so instead of planning around it |

The planner also returns a `projection`: the level that would follow if every `clears` move were
taken. It is **not** a verdict and is never stored in `verdict` — that field only ever holds
`computeVerdict` over the findings of a real run. The UI prints `projected HOLD` next to a button that
applies the change and runs the desk again, which is the only way the verdict actually moves.

Because the planner is deterministic and network-free, its output is part of the hashed trace
(`path`). Edit it and the trace hash changes, like any other field.

Waits are merged per station and product: three missing fields at KBFI are one card naming three
codes, not three identical cards. That is a review finding from the first self-assessment: the
original planner looked templated because it was.

## 7. The trace

```json
{
  "schema": "clearway.trace/1.1",
  "createdAt": "...",
  "mission": {"origin": "KBFI", "destination": "KPDX", "etd": "...", "intent": {"source": "llm", "model": "openai (POST)", "patchedFields": [...]}},
  "policy": {"version": "...", "limits": {...}},
  "tasks": [{"id": "weatherObs", "status": "ok", "ms": 412, "findings": ["WX_VIS_UNKNOWN"], ...}],
  "toolCalls": [{"label": "origin observation KBFI", "status": 200, "attempts": 1, "ms": 210, ...}],
  "findings": [{"code": "...", "severity": "...", "message": "...", "limit": {...}}],
  "evidence": {"weatherObs": [...]},
  "verdict": {"level": "HOLD", "blocking": [], "review": [...], "advisory": [...]},
  "path": {"moves": [{"code": "FUEL_INSUFFICIENT", "action": {"type": "fuel", "value": 140}}], "projection": {"level": "HOLD"}},
  "narration": {"text": "...", "source": "llm", "accepted": true, "meta": {"transport": "POST", "ms": 2100, "statuses": [200]}},
  "metrics": {"wallMs": 3120, "toolCalls": 8, "cacheHits": 0, "agentsFailed": 0, "llmCalls": 1},
  "hash": "<sha256 of the canonical body without this field>"
}
```

Field notes: `mission.intent` records how the dispatcher's sentence was turned into the mission (model,
transport, or rule parser with the reason). `path` is the planner's output. `narration.meta` is what the
language layer did, including the statuses it saw. `metrics.llmCalls` counts model requests, so
"every outside read is recorded" now includes the model. A trace written by the previous version
(schema `clearway.trace/1`, without `path` or `meta`) still verifies: `verifyTrace` re-hashes whatever body
it is given and recomputes the verdict from its findings.

`canonicalJson` sorts keys, so the hash does not depend on object construction order. `verifyTrace` recomputes both. The trace is a file the operator can attach to a release record; nothing about it needs Clearway to be online.

## 8. Failure model

| Failure | What happens | What the judge sees |
| --- | --- | --- |
| A source is slow | Abort at 12 s, retry twice with jitter | `attempts: 3, status: timeout`, then a `*_UNAVAILABLE` finding |
| A source is down | Same, then the breaker opens for that host | later agents fail fast as `circuit_open`, the run still finishes |
| A field is missing in a good response | `null` travels, `*_UNKNOWN` | `WX_VIS_UNKNOWN … quality flag Z` |
| An agent throws | Task marked `failed` | `<AGENT>_FAILED` at `REVIEW` |
| The model is rate-limited | Cooldown from `retry-after`, no further calls | badge: `model cooling down N s`; briefing still written |
| The model is unreachable | Template briefing, rule parser | badge: `model unavailable`; the reason under the briefing |
| The model writes a bad briefing | Rejection + template | reason printed under the briefing |
| A trace is edited | Hash mismatch | `Changed. The body no longer matches the recorded hash` |
| The verdict can't be reached | The planner shows waits or record changes only | `projected HOLD` plus the reason |

## 9. Precision, and what is deliberate

- Distances are great-circle; no airway routing.
- Density altitude uses the standard 120 ft/°C approximation; takeoff and landing rolls scale a reference roll by density altitude, weight ratio, headwind and surface. Those coefficients live in `policy-pack.json` and are printed next to the result. They are screening numbers, not AFM/POH data.
- Winds aloft are absent: the along-track component of the surface wind at both ends is used and labelled as an approximation.
- Sun position is NOAA low-precision (±3 min), which is why night checks carry a 15-minute buffer.
- The airport extract covers a Pacific Northwest corridor because NWS publishes these feeds openly and without keys; the architecture is source-agnostic, and adding a KMA/AMOS adapter would be one more `data-sources` function and one more agent.
- NOTAMs, TFRs and airspace reservations are out of scope for this build. That is a data problem, not an architectural one: a NOTAM agent would return findings through the same lattice.

## 10. What putting a model in the verdict would require

If a future version wanted a model to *propose* a verdict rather than explain one, the honest path is: keep the deterministic verdict as the record of truth, run the model as a challenger on the same findings, and treat disagreement as a review trigger with both verdicts printed. The moment a model's output is the signed verdict, the trace stops being verifiable by arithmetic, and an operator loses the ability to prove why a flight that should have stayed on the ground did not.
