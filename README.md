# Clearway

**A release desk for a regional air cargo operator, run by ten specialist agents that can show their work — and can say what would have to change.**

[![tests](https://github.com/jin010511/clearway/actions/workflows/tests.yml/badge.svg)](https://github.com/jin010511/clearway/actions/workflows/tests.yml)

Every cargo flight needs a release: weather above minima at both ends, a runway the aircraft can actually use, a performance margin, fuel for the trip and the alternate, a crew inside its duty and currency limits, and an airframe with nothing open that grounds it. Today that decision is a dispatcher with five browser tabs and a release sheet, and when a source is down the sheet gets signed on what *should* be true.

Clearway runs the same decision as a graph of agents. Each agent owns exactly one source of truth. Each finding carries the raw evidence and the policy limit that produced it. The orchestrator joins the findings into one verdict — `CLEARED`, `CONDITIONAL`, `HOLD` or `DENIED` — and writes a trace that anyone can re-verify offline without trusting the desk that produced it.

> **Live:** <https://jin010511.github.io/clearway/> · no build step, no server, no account.
> Press **Run release** (or open the page — it runs once on load) and watch the agents read live weather.

---

## What you can watch it do

| | |
| --- | --- |
| **Real sources, read at run time** | NWS observations, TAF products and active alerts for the departure, destination and alternate airports; OurAirports runway geometry, lengths, surfaces and true headings. |
| **A missing value is a HOLD, not a pass** | When NWS reports a field with quality flag `Z` (no value), the field travels as `null` and becomes a `READ` finding — `WX_VIS_UNKNOWN`, `WX_WIND_UNKNOWN`. The desk will not sign what it could not read. |
| **Fault tolerance you can test** | The tool layer caches for two minutes, retries transient failures twice with jitter, and opens a per-host circuit breaker after five failures. Kill the network and the run still finishes, with the failures named in the trace. |
| **Two learned components, neither of which signs** | A language model parses the dispatcher's sentence into a mission (validated field by field) and writes the release note (verdict-locked — a note that upgrades the verdict is rejected and the deterministic writer takes over). A logistic regression trained in the page on the operator's recorded releases says whether this mission looks like one this operator signs, and flags what it has never seen. |
| **A verdict you can re-derive** | Every run hashes its trace (SHA-256 over canonical JSON). Paste a saved trace back into the Trace tab and the page recomputes the hash and the verdict; edit one severity and it says so. |
| **Cause and effect in one control** | Change the departure time past sunset and the night-currency finding appears (computed from the real sun position at the destination). Clear a deferred defect and the advisory disappears. Change fuel on board and the fuel margin follows. |
| **A plan, not just a refusal** | When the verdict is not `CLEARED`, a deterministic planner returns the smallest change that would move it: load 140 gal, cut cargo to 3,300 lb, depart at 09:45 when the TAF clears, sign off DEF-104, or wait 35 min for the next observation. Each filed move has a button that applies it and re-runs the desk. The projected level is labelled a projection; only a real run can change the verdict. |
| **Two runs, compared** | Paste a saved trace into the Trace tab and press **Compare with this run**: verdict change, findings added and removed, severity changes and the filed fields that differ — computed from the two files in the browser. |

## The agents

| Agent | Owns | Findings it can raise |
| --- | --- | --- |
| `weatherObs` | current observation at origin, destination, alternate | `WX_OBS_UNAVAILABLE`, `WX_OBS_STALE`, `WX_OBS_UNDATED`, `WX_VIS_UNKNOWN`, `WX_WIND_UNKNOWN`, `WX_TEMP_UNKNOWN`, `WX_ALTIMETER_UNKNOWN`, `WX_VIS_BELOW`, `WX_CEILING_BELOW` |
| `route` | great-circle distance, course, along-track wind, ETA | `ROUTE_FIELD_MISSING`, `WIND_ESTIMATE_UNAVAILABLE` |
| `forecast` | TAF at departure and arrival times (parsed, with TEMPO/BECMG merged) | `TAF_UNAVAILABLE`, `TAF_STALE`, `TAF_ETD_UNCOVERED`, `FCST_VIS_UNKNOWN`, `FCST_VIS_BELOW`, `FCST_CEILING_BELOW`, `FCST_CONVECTIVE` |
| `runway` | runway selection by wind, crosswind/tailwind components, usable length | `RWY_DATA_MISSING`, `RWY_HEADING_UNKNOWN`, `XWIND_UNKNOWN`, `XWIND_EXCEED`, `XWIND_HIGH`, `TAILWIND_EXCEED` |
| `performance` | takeoff/landing distance vs usable runway, weight, density altitude | `OVERWEIGHT`, `PERF_UNVERIFIED`, `RWY_TOO_SHORT_TAKEOFF`, `RWY_TOO_SHORT_LANDING`, `RWY_MARGIN_LOW_*` |
| `fuel` | trip + alternate + reserve + taxi against fuel on board | `FUEL_INSUFFICIENT`, `FUEL_MARGIN_LOW`, `ALTN_FAR`, `FUEL_WIND_UNVERIFIED` |
| `crew` | duty window, rest, medical, night currency from the computed sunset | `DUTY_EXCEEDED`, `DUTY_NEAR_LIMIT`, `REST_SHORT`, `MEDICAL_EXPIRED`, `MEDICAL_EXPIRING`, `NIGHT_CURRENCY`, `NIGHT_OP` |
| `aircraft` | deferred defects, MEL expiry, airworthiness date | `DEFECT_NOGO`, `MEL_EXPIRED`, `MEL_EXPIRING`, `MEL_OPEN`, `AIRWORTHINESS_EXPIRED`, `AIRWORTHINESS_DUE` |
| `hazard` | NWS active alerts at origin and destination | `HAZARD_ACTIVE`, `HAZARD_ADVISORY`, `HAZARD_UNAVAILABLE` |
| `precedent` | the operator's recorded releases (learned in the browser) | `PRECEDENT_DISSENT`, `UNPRECEDENTED`, `PRECEDENT_FEATURES_PARTIAL`, `PRECEDENT_MODEL_UNAVAILABLE` |

A task that throws becomes a `REVIEW` finding (`<AGENT>_FAILED`) — the desk does not sign on partial evidence.

## How the verdict is computed

```
severity: ALLOW < ADVISORY < REVIEW < DENY
CLEARED      nothing at all
CONDITIONAL  advisories only (carried, printed on the release)
HOLD         something could not be verified
DENIED       something is blocking
```

There is no model in that path. In a regulated release the signature has to be reproducible, so the language model and the regression advise and explain, and the policy engine signs. `docs/ARCHITECTURE.md` explains why, and what would have to change to put a model in the loop safely.

## Run it locally

```shell
git clone https://github.com/jin010511/clearway
cd clearway
python3 -m http.server 8080 --directory docs   # any static server; ES modules need http://
open http://localhost:8080/
```

No dependencies, no bundler, no environment variables, no keys. The page needs outbound HTTPS to `api.weather.gov` and, for the two language-model calls, to `text.pollinations.ai`. Without the network it still runs and reports the outages as findings — that is the point.

## Tests

```shell
node --test "tests/*.test.mjs"          # 57 tests, no network, ~30 s
python3 tools/build_airports.py --offline   # regenerate the airport extract from data-src/
python3 tools/build_history.py              # regenerate the synthetic precedent history
```

The suite covers the domain kernel (wind resolution, density altitude, takeoff scaling, fuel, solar position against published Seattle sunrise/sunset, METAR/TAR parsing on a real TAF), the verdict lattice, trace hashing and tamper detection, the retry/circuit-breaker path, the narration guardrails, the language layer's rate-limit and cache behaviour, the planner's arithmetic, and the trace diff.

The desk clock is pinned in every orchestrated test (`RUN_NOW`). It was not always: three tests started failing the day after they were written, because the fixture mission files for 2026-12-12 and a run on any later day correctly produces `ETD_IN_PAST`. A red suite has to mean broken code, not a moved calendar — that is now a test of its own.

CI (`.github/workflows/tests.yml`) runs the suite on every push and also rebuilds the airport extract and the precedent history from their committed sources and diffs them, so the shipped data cannot drift from its generator.

## Repository layout

```
docs/                     the deployed site (GitHub Pages, /docs)
  index.html styles.css og.png
  app/domain.js           pure functions: geometry, atmosphere, fuel, sun, TAF, verdict lattice
  app/data-sources.js     the tool layer: cache, timeouts, retries, circuit breaker, budget
  app/agents.js           the nine deterministic agents
  app/planner.js          the release path: filed changes, record changes and waits per finding
  app/precedent.js        logistic regression + distance-to-history, trained in the browser
  app/llm.js              intent parsing, briefing, verdict lock, rate-limit budget
  app/orchestrator.js     agent graph, budgets, verdict join, trace, replay
  app/trace-diff.js       what changed between two runs, from the two files only
  app/ui.js app/main.js   view and controller
  app/data/               airports.json, policy-pack.json, operator.json, precedents.json
tools/                    airport extract, synthetic history, social card, demo capture
tests/                    57 node:test cases with fixtures, no network
.github/workflows/        CI: the same suite, plus data reproducibility
docs/ARCHITECTURE.md      design, dependency graph, failure model, why the model does not sign
docs/EXTENDING.md         the adapter / agent / policy / operator contract
docs/DEMO-SCRIPT.md       the walkthrough the demo video follows
```

## Data, licences, and what is not real

| Source | Use | Licence / status |
| --- | --- | --- |
| [NWS `api.weather.gov`](https://www.weather.gov/documentation/services-web-api) | observations, TAF text, active alerts | U.S. Government work, public domain, read live at run time |
| [OurAirports](https://ourairports.com/data/) | 10 airports that publish both an observation and a TAF, runway ends, headings, surfaces, lengths | public domain; the extract is shipped in `docs/app/data/airports.json` and regenerated by `tools/build_airports.py` |
| Sun position | sunrise/sunset for the night checks | computed locally, NOAA low-precision (±3 min), 15-minute buffer applied |
| Operator records (`operator.json`) | aircraft, defects, crew duty/currency, fuel | **demo data** — not a real aircraft, crew member or flight |
| Precedent history (`precedents.json`) | the regression's training rows | **synthetic**, generated by `tools/build_history.py` with a fixed seed and a documented utility |
| Language model | intent parsing and the briefing draft | public keyless endpoint (`text.pollinations.ai`); rate-limited, and every call has a deterministic fallback |

**Limits.** The performance model is a transparent approximation (density altitude, weight ratio, wind, surface factor, policy margin), not AFM/POH data. Winds aloft are approximated from surface wind resolved along the route. NOTAMs, TFRs and airspace reservations are not ingested — the hazard agent reads NWS alerts only. The airport extract covers ten Pacific Northwest fields — the ones that publish both an open observation and a TAF, because the policy requires a forecast. The policy pack is one demo charter operator's limits, not regulations. Clearway does not replace a dispatcher, a flight release or a forecaster.

**The page holds itself to a policy.** No inline script, no third-party script, no font or analytics host: a `Content-Security-Policy` meta tag allows `'self'` plus the two data hosts (`api.weather.gov`, `text.pollinations.ai`) and nothing else, with `object-src 'none'`, `base-uri 'none'` and `form-action 'none'`. Tabs are a real ARIA tablist with arrow-key movement, the verdict and briefing are `aria-live` regions, there is a skip link, and `prefers-reduced-motion` turns the animations off.

## Built for

Zyrelyx Global AI Hackathon 2026 — *Architect, deploy, and scale next generation AI agents and autonomous SaaS*. Submission notes in [`SUBMISSION.md`](SUBMISSION.md).

MIT licensed.
