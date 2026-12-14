# Demo script — Clearway (2 min 20 s, 1080p, English)

> **Two versions.** The submitted video (`youtu.be/bmZm85Yp3tM`) follows the script below as it stood on
> 2026-12-12. The build since then added the **Path to release** panel and the **trace diff**; §1:38a and
> §1:38b below are the two segments a refreshed recording needs. Until that recording exists, the
> gallery frames `08-path-to-release.png`, `09-path-applied.png` and `10-trace-diff.png` show the same
> behaviour from live runs.

The video is a screen recording of the live page with a narrator's captions and voice. Every number
that appears on screen comes from a real run against `api.weather.gov` on the recording date; the
recording notes each run's trace hash on screen so a judge can compare it with the trace they get.

Rule from the project's video guidelines: the problem and the working screen arrive inside the
first ten seconds, no static title card over five seconds, and the limitations get their own beat
rather than being buried.

---

## 0:00 – 0:12 · The problem, with the desk already on screen

**On screen:** the page as it loads, already mid-run (the auto-run), agents reporting in.

**Caption:** A cargo release is six answers — weather, runway, performance, fuel, crew, airframe —
and a dispatcher with five tabs. When a tab is empty, the sheet still gets signed.

## 0:12 – 0:40 · Run one: it refuses to guess

**Action:** the run lands on **HOLD** for KBFI → KPDX.

**On screen:** verdict banner; the finding `WX_VIS_UNKNOWN` on KPDX; the Agents tab showing each
agent's summary; the evidence for KPDX showing `visibility: unavailable` with the NWS quality flag.

**Caption:** NWS reported no visibility at Portland. The desk does not read a blank as "fine": the
field travels as null and becomes a finding, so the verdict is HOLD, not CLEARED. Eight tool calls,
every one named in the trace.

## 0:40 – 1:00 · Run two: the trap it catches

**Action:** change the departure to 18:30 Pacific and run again → **DENIED**.

**On screen:** `NIGHT_CURRENCY` — the landing falls after sunset (sunset computed from the real sun
position at KPDX) and the pilot has 2 of 3 night landings in 90 days.

**Caption:** Nothing in the mission said "night". The desk computed the sunset for the destination
and checked currency against it. Same mission, daylight, was clearable.

## 1:00 – 1:18 · The two learned parts, and what they may not do

**Action:** press **Read with the model** on a free-text request; the mission fields fill in and the
badge says which model read it. Then scroll to the briefing line under the verdict.

**Caption:** A language model turns the sentence into a mission, field by field, against the airport
dataset — and writes the release note, which is verdict-locked: it must state the engine's verdict,
may cite only finding codes that exist, and may not turn a HOLD into a clearance. A note that breaks
a rule is rejected and the deterministic writer takes over. The regression trained in this page on
240 recorded releases adds a probability and a distance to history; neither model signs.

## 1:18 – 1:38 · The trace, and tampering

**Action:** Trace tab → **Verify this run** → "Intact." Then **Simulate an edit, then verify** →
"Changed." with the recorded and recomputed verdicts.

**Caption:** Every run hashes its own trace. Anyone holding the file can recompute both the hash and
the verdict in a browser with no server: downgrade one finding from HOLD to advisory and the trace
says so.

## 1:38a – 1:58 · What it says after the “no” (new)

**Action:** set fuel on board to 60 gal and run → **DENIED**. Scroll to **Path to release**: “Load
140 gal (+80 gal)” with a button, then one wait card per station (“Wait for the next KBFI
observation (about 31 min) — WX_WIND_UNKNOWN, XWIND_UNKNOWN”). Press the fuel button → the desk
re-runs → **HOLD**, with the fuel finding gone.

**Caption:** A refusal is half an answer. The plan is sized from the run's own fuel plan — 59.3 gal
short, plus the 15 % margin, rounded to the tank — and a filed change is a button, not a
suggestion. Where it can only wait for a station to report again, it says how long, because inventing
a value is the exact failure this desk exists to prevent.

## 1:58 – 2:10 · What changed between two runs (new)

**Action:** Trace tab → paste the saved DENIED trace → **Compare with this run** → “Changed. Verdict
DENIED → HOLD”, the filed fields that differ (fuel 60 → 245, cargo 2600 → 1200), and
`FUEL_INSUFFICIENT` in the removed list.

**Caption:** The audit question is rarely “what does this trace say”. It is “what changed between the
release we filed and the one we would file now” — and the answer comes from the two files, in the
browser, with no server.

## 2:10 – 2:20 · Failure behaviour, not happy-path behaviour

**Action:** (recorded separately) DevTools throttled to offline, **Run release** → the run finishes
in seconds with `WX_OBS_UNAVAILABLE`, `TAF_UNAVAILABLE`, `HAZARD_UNAVAILABLE`, `circuit_open`
entries in the tool log, and a HOLD verdict.

**Caption:** Retries twice with jitter, opens a breaker per host after five failures, and still
finishes — with every missing source named. An outage is not a pass. If the free language endpoint
rate-limits the demo (it allows about one reply per 45 s), the header badge says `model cooling down`
and the deterministic writer takes over — which is the same rule: the desk never signs on something
it could not read.

## 2:20 – 2:40 · Limits, and who this is for

**On screen:** Method tab — the limits table, the data table, and the "what this system cannot do"
list.

**Caption:** The performance numbers are a transparent approximation, not AFM data; winds aloft are
approximated from surface wind; NOTAMs and TFRs are not ingested; the airport extract is one
Pacific Northwest corridor. Clearway is a screening desk for a demo operator, not a replacement for
a dispatcher — and the point is the shape of the decision: typed findings, a reproducible verdict,
and a trace that survives being questioned.

---

## Recording checklist

- 1920×1080, 30 fps, light theme, cursor visible, no browser chrome beyond the address bar.
- Each run's trace hash is legible on screen for at least two seconds.
- Captions are burned in (the video is also uploaded silent-safe) and the same text is spoken.
- The offline run is recorded with the network panel visible so the failure is not a claim.
