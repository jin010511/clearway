# Devpost submission — Clearway

For **Zyrelyx Global AI Hackathon 2026** (deadline 2026-12-31 20:45 IST = 2027-01-01 00:15 KST).
Entries are judged asynchronously 1–8 Jan 2027 on the published rubric.

## Status — SUBMITTED (2026-12-12 17:10 KST), REVISED (2026-12-15)

| Item | Value |
| --- | --- |
| Devpost state | **Submitted · 5/5 steps done** (manage `1346372`) |
| Public project page | https://devpost.com/software/clearway-bfe0qg |
| Revision | 2026-12-15: live app, README/architecture/PDF and the Devpost write-up updated with the release-path planner, the trace diff, the language-layer budget and the accessibility/security pass. See “What changed in this revision” below. |
| Video demo link saved | https://youtu.be/bmZm85Yp3tM (YouTube, public — title "Clearway — a multi-agent release desk that can prove why a flight was cleared", channel JIN_) |
| Video note | Recorded 2026-12-12 from the previous build. It shows the same flow end to end but predates the *Path to release* panel and the trace diff; the gallery screenshots and the write-up below show the current build. A refreshed walkthrough is the one remaining item for the entrant. |
| Additional info | `Clearway-submission-attachments.zip` still attached ("Current File") |
| Terms | Official Rules + Devpost ToS checked, then Submit project |
| Editable until | 2026-12-31 10:15 EST = 2027-01-01 00:15 KST |
| Screenshots | `screens/devpost-submitted-2026-12-12-1710.png` ("Project submitted!" banner + embedded video) · `screens/devpost-manage-submitted-2026-12-12-1710.png` (SUBMITTED · 5/5) · brief copy `browser/zyrelyx-submitted-2026-12-12.png` |
| Board record | `contest-board/archive/entries.json` → **R26** |

Judging 2027-01-01~01-08, results 2027-01-09. The project stays editable until the deadline, so a typo or a late screenshot can still be fixed there.

## What changed in this revision (2026-12-15)

The first submission was a correct desk. The revision is about the two things a judge cannot see in a
correct desk: what it does when the answer is *no*, and what it does when the outside world is
uncooperative.

1. **Path to release (`docs/app/planner.js`).** A deterministic planner runs after the verdict and
   returns the smallest set of moves that would remove each finding — a filed change sized from the
   run's own arithmetic (“load 140 gal”, “cut cargo to 3,300 lb”, “depart 09:45 when the TAF clears”),
   a record change, or a wait on a named source (“next KBFI observation in about 31 min”). Filed
   moves have a button that applies them and re-runs the desk. The projection is labelled and stored
   as `path.projection`, never as the verdict.
2. **Trace diff (`docs/app/trace-diff.js`).** Paste a saved trace and compare it with the current run:
   verdict change, findings added/removed, severity changes, mission fields that differ — computed in
   the page from the two files.
3. **The language layer has a budget.** The free endpoint allows about one reply per IP per 45 s and
   answers 402 with `retry-after`. That is now honoured: cooldown, no request while cooling, a session
   cache, a GET fallback that works (the endpoint 400s without the word `json` and 404s on a newline —
   both found by probing, both covered by tests), and the narration's transport/latency/statuses stored
   in the trace with `metrics.llmCalls`.
4. **A tool cache that is actually shared between runs.** The README and the architecture doc claimed a
   second press of Run would be served from cache; the code created a fresh `Toolbox` (and cache) per
   run, so it never was. The cache and breaker panel are now owned by the page and handed to each run,
   and a repeat run records `cacheHits: 8, networkCalls: 0` instead of eight suspiciously fast 200s.
5. **The test suite is deterministic, and bigger.** Three tests failed the day after they were written
   because the fixture mission files for 2026-12-12 and the run used the real clock, so `ETD_IN_PAST`
   correctly fired. The desk clock is pinned (`RUN_NOW`); the suite is 57 tests, including the planner's
   arithmetic, the trace diff, the rate-limit/cooldown/cache behaviour and the shared-cache property.
   CI runs the suite and rebuilds the airport extract and precedent history to prove the shipped data
   matches its generator.
6. **Security and accessibility.** A strict `Content-Security-Policy` (self + the two data hosts, no
   inline script, `object-src`/`base-uri`/`form-action` none), `referrer: no-referrer`; a real ARIA
   tablist with arrow-key movement, `aria-live` verdict and briefing, a skip link, visible focus rings,
   `prefers-reduced-motion`, a 390 px layout where the verdict comes first, and an ink colour raised
   from 3.8:1 to 4.9:1 contrast.
7. **A run in progress no longer shows the previous run's findings**, and waits are merged per station
   so three missing fields read as one card naming three codes instead of three identical cards.
8. **Docs and artifacts**: `docs/EXTENDING.md` (adapter/agent/policy/operator contract), updated
   `ARCHITECTURE.md` (planner, language budget, trace 1.1), regenerated PDF, new gallery frames
   (`08-path-to-release.png`, `09-path-applied.png`, `10-trace-diff.png`, refreshed `07-phone.png`),
   a new sample trace with `path`, and a 1200×630 social card.

## Fields to paste into the Devpost form

| Field | Value |
| --- | --- |
| Project name | **Clearway** |
| Tagline / elevator pitch | A release desk for regional air cargo: ten agents read live weather, runways, performance, fuel, duty and airworthiness, an orchestrator joins their findings into one verdict, and every verdict carries a trace anyone can re-verify offline. |
| "Try it out" link | https://jin010511.github.io/clearway/ |
| GitHub repo | https://github.com/jin010511/clearway |
| Video demo link | https://youtu.be/bmZm85Yp3tM — uploaded by the user, public (file: `demo/clearway-demo-1080p.mp4`, 2:50, 1080p, English narration + burned-in captions) |
| Built with | JavaScript (ES modules, no framework, no build step), Node.js (test suite), HTML/CSS, NWS `api.weather.gov` (observations, TAF, alerts), OurAirports runway data, NOAA solar position, SHA-256 (WebCrypto), logistic regression trained in the browser, OpenAI-compatible language model endpoint (text.pollinations.ai), Playwright + ffmpeg + gTTS (demo video) |
| Category / themes | Machine Learning/AI, Web |

## Elevator pitch (200 characters)

Ten agents read live weather, runway, performance, fuel, duty and airworthiness data; an orchestrator joins their findings into one verdict, and every verdict carries a trace anyone can re-verify offline.

## Inspiration

I study aerospace engineering, and the release decision is the part of flying that nobody outside the industry sees. A dispatcher answers six questions — is the weather above minima at both ends, can the aircraft actually use the runway in today's wind and temperature, is there fuel for the trip and the alternate, is the crew inside duty and currency limits, is anything open on the airframe — and signs a release. In the operations I have spoken to, that answers come from five browser tabs and a spreadsheet, and when a source is down the sheet still gets signed, on what everyone assumes is true.

The failure that scared me is not a wrong number. It is a blank. Aviation weather feeds do report fields as missing — the NWS observation API marks them with quality flag `Z` — and a dispatcher under time pressure reads a blank as "no restriction". Multiply that by a night landing and a pilot one landing short of currency, and the release that should have been a phone call becomes a signature.

## What it does

Clearway runs the release decision as a graph of ten agents, each owning one source of truth:

- **Weather watch** — the current observation at origin, destination and alternate, normalised field by field. A field with a missing quality flag travels as `null` and becomes a `REVIEW` finding, so the desk can never read a blank as a pass.
- **Forecast check** — the raw TAF is parsed into forecast periods (FM/TEMPO/BECMG, wind, visibility, cloud, weather codes), and the group in force at departure and at arrival is checked against the minima.
- **Runway & wind** — the runway that gives the least crosswind and most headwind among the open runways at each airport, with the components computed from the true runway heading in the OurAirports dataset.
- **Performance** — takeoff and landing distance from density altitude, weight ratio, wind and surface, against the usable runway length, with the policy margin applied.
- **Fuel & endurance** — trip + alternate + reserve + taxi against the fuel on board, with ground speed from the along-track component of the reported wind.
- **Crew duty** — duty window, rest, medical, and night currency measured against the sunset computed from the real sun position at the destination.
- **Airworthiness** — deferred defects, MEL expiry, airworthiness date.
- **Hazards** — NWS active alerts at both ends.
- **Route & timing** — great-circle distance, course, ETA.
- **Precedent model** — a logistic regression trained in the page on the operator's recorded releases: it says how likely this mission is to be one the operator signs, and how far it is from anything in history.

The orchestrator runs them in dependency order, joins their findings with a severity lattice (`ALLOW < ADVISORY < REVIEW < DENY` → `CLEARED / CONDITIONAL / HOLD / DENIED`), and writes a trace whose SHA-256 hash covers the whole run. The Trace tab re-verifies a pasted trace in the browser: recompute the hash, recompute the verdict from the findings. Change one severity and the trace says so.

Two learned components, neither of which may sign: a language model parses the dispatcher's sentence into a mission (validated field by field against the airport dataset) and drafts the release note under a **verdict lock** — it must state the engine's verdict, may cite only finding codes that exist, may introduce no number that is not in the findings, and may not read as a clearance unless the verdict is `CLEARED`; a rejected draft is replaced by a deterministic writer and the rejection reason is printed. The regression recommends and flags; the policy engine decides.

## How we built it

- **No framework, no build step.** The whole system is ES modules served from GitHub Pages. A judge can open the page, press Run, and read the same files they are watching.
- **A tool layer with real failure handling.** Every outside read goes through one `Toolbox`: two-minute cache, 12 s abort, two retries with jitter on network errors, 429 and 5xx, a per-host circuit breaker that opens after five failures, and a hard budget of 24 calls / 60 s per run. Every attempt is recorded in the trace, so an outage shows up as evidence instead of a blank.
- **An agent graph, not a prompt chain.** `TASKS` declares dependencies, `planLevels()` topologically sorts them, and four run concurrently per level. A task that throws becomes a `REVIEW` finding; the desk does not sign on partial evidence.
- **Pure functions for the domain.** Wind resolution, density altitude, takeoff/landing scaling, fuel planning, solar position, TAF parsing and the verdict lattice are pure and unit tested — 57 tests with no network, including a real TAF text and published Seattle sunrise/sunset.
- **A planner that cannot lie to the verdict.** The path is deterministic and network-free, so it is inside the hashed trace; its projection is a separate field, and the only way the verdict moves is another run. Waits are merged per station, so a missing wind and a missing visibility at one airport read as one wait, not two templated cards.
- **A language layer with a budget.** The free endpoint answers 402 with `retry-after`; that becomes a cooldown, a session cache and a working GET fallback (it 400s without the word `json` and 404s on a newline — found by probing, covered by tests). Every attempt is counted in the trace, so “every outside read is recorded” includes the model.
- **The trace as a product feature.** Canonical JSON with sorted keys, SHA-256 over the body, verdict recomputable from the findings. It is the artifact a dispatcher could attach to a release record.
- **Demo video** recorded from the live site with Playwright, narrated with gTTS, captions burned in.

## Challenges we ran into

- **The feeds lie by omission.** NWS returns a `qualityControl: "Z"` field for a value it does not have. Treating that as zero would have cleared flights. The whole `null`-travels-as-`REVIEW` design came out of watching a real KPDX observation with no visibility.
- **CORS and the browser as a backend.** A static deployment cannot proxy. The data sources had to be chosen for open CORS (NWS, OurAirports) and everything else computed locally — which turned out to be a feature: the sun position, the physics and the model all run in the page.
- **Making a language model safe to put on the page.** A free public endpoint is rate-limited and occasionally refuses; the answer was two transports plus a deterministic fallback, and a verdict lock that rejects a briefing which contradicts the engine.
- **Time zone arithmetic without a library.** Sunrise, sunsets, TAF day/hour groups and local departure times all had to agree; the fix was to keep UTC everywhere internally and convert once at the edges.
- **Honesty about what is demo data.** The operator records and the training history are synthetic. They are labelled on screen, in the trace and in the README rather than dressed up as production data.

## What we learned

That the interesting engineering in an "agent" system is not the model call — it is what the system does when a tool returns nothing, when a host stops answering, when a model says something the evidence does not support, and when someone asks, six weeks later, why a flight was released. In a regulated domain, the answer cannot be "the model said so". A deterministic verdict plus a hashed trace is what makes a learned component safe to include at all.

## What's next

- NOTAM and TFR ingestion — a data adapter, one more agent, the same lattice.
- A KMA/AMOS adapter for Korean airports (the current corridor is Pacific Northwest because those feeds are open and keyless).
- Winds-aloft integration so fuel and timing stop approximating with surface wind.
- An operator-facing "second signature" flow where a dispatcher overrides a `HOLD`, with the override, the reason and the trace hash written to the release record.

## Built with

javascript, es-modules, nodejs, html, css, nws-api, ourairports, webcrypto, logistic-regression, llm, playwright, ffmpeg, gtts

## Links

- Live: https://jin010511.github.io/clearway/
- Code: https://github.com/jin010511/clearway (MIT)
- Architecture: https://github.com/jin010511/clearway/blob/main/docs/ARCHITECTURE.md
- Demo walkthrough script: https://github.com/jin010511/clearway/blob/main/docs/DEMO-SCRIPT.md

## Artifacts shipped with the entry

| File | What it is |
| --- | --- |
| `demo/clearway-demo-1080p.mp4` | 1920×1080, 30 fps, 2 min 50 s, English narration, burned-in captions, recorded from the live site |
| `demo/media/thumbnail-3x2.png` | 1300×867 Devpost thumbnail (uploaded) |
| `demo/media/01-hold-findings.png` … `07-phone.png`, `08-path-to-release.png`, `09-path-applied.png`, `10-trace-diff.png` | gallery screenshots from live runs (the first four uploaded with the original submission; the new frames show the path and the diff) |
| `demo/media/Clearway-architecture-summary.pdf` | 3-page architecture & setup summary |
| `demo/media/live-trace-sample.json` | a trace from a run against live NWS data, re-verifiable in the Trace tab |
| `demo/media/test-run.log` | the 57-test run (node --test, no network) |
| `demo/media/Clearway-submission-attachments.zip` | the four files above plus README and docs, uploaded to Devpost "Additional info" |

## Notes for the submission

- One entrant (solo), no team members to add.
- Everything in the repository was written inside the submission window (2026-12-12). Third-party components are NWS data (public domain), OurAirports data (public domain), the public language-model endpoint, Playwright/ffmpeg/gTTS used only to make the video — all credited in the README's data table.
- Benchmarks quoted in the video and README are the actual measured values from the runs shown: 8–9 tool calls per run, 1.5–6.8 s wall time, and the regression's holdout AUC from the in-page training run (shown on the Method tab and in every trace).
