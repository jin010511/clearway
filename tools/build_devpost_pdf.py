#!/usr/bin/env python3
"""Build the 'Architecture & Setup Summary' PDF that goes on the Devpost entry.

    python3 tools/build_devpost_pdf.py

Four pages: what it is, the agent graph, the verdict and the trace, and the failure model
plus the limits. Same claims as docs/ARCHITECTURE.md, in a form a judge can read in a
minute without opening the repository.
"""
from __future__ import annotations

from pathlib import Path

from reportlab.lib import colors
from reportlab.lib.enums import TA_LEFT
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import ParagraphStyle, getSampleStyleSheet
from reportlab.lib.units import mm
from reportlab.platypus import (KeepTogether, ListFlowable, ListItem, PageBreak, Paragraph,
                                SimpleDocTemplate, Spacer, Table, TableStyle)

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "demo" / "media" / "Clearway-architecture-summary.pdf"

INK = colors.HexColor("#0b1b2b")
INK2 = colors.HexColor("#42566b")
ACCENT = colors.HexColor("#06aed4")
LINE = colors.HexColor("#dde4ea")
DANGER = colors.HexColor("#d92d20")

styles = getSampleStyleSheet()
H1 = ParagraphStyle("H1", parent=styles["Heading1"], fontName="Helvetica-Bold", fontSize=22, leading=26, textColor=INK, spaceAfter=4)
H2 = ParagraphStyle("H2", parent=styles["Heading2"], fontName="Helvetica-Bold", fontSize=13, leading=16, textColor=INK, spaceBefore=12, spaceAfter=4)
BODY = ParagraphStyle("BODY", parent=styles["BodyText"], fontName="Helvetica", fontSize=9.6, leading=14, textColor=INK2, alignment=TA_LEFT, spaceAfter=6)
SMALL = ParagraphStyle("SMALL", parent=BODY, fontSize=8.3, leading=11)
MONO = ParagraphStyle("MONO", parent=BODY, fontName="Courier", fontSize=7.8, leading=10.5, textColor=INK)
TAG = ParagraphStyle("TAG", parent=BODY, fontName="Helvetica-Bold", fontSize=8.5, textColor=ACCENT, spaceAfter=2)


def bullets(items):
    return ListFlowable(
        [ListItem(Paragraph(i, BODY), leftIndent=10) for i in items],
        bulletType="bullet", start="•", leftIndent=10, bulletFontSize=7, bulletColor=ACCENT, spaceAfter=6,
    )


CELL = ParagraphStyle("CELL", parent=styles["BodyText"], fontName="Helvetica", fontSize=7.9, leading=10, textColor=INK2)
CELL_B = ParagraphStyle("CELLB", parent=CELL, fontName="Helvetica-Bold", textColor=INK)


def table(rows, widths, header=True):
    wrapped = []
    for i, row in enumerate(rows):
        style = CELL_B if (header and i == 0) else CELL
        wrapped.append([Paragraph(str(c), style) if not isinstance(c, Paragraph) else c for c in row])
    t = Table(wrapped, colWidths=widths, hAlign="LEFT")
    style = [
        ("FONT", (0, 0), (-1, -1), "Helvetica", 8.2),
        ("TEXTCOLOR", (0, 0), (-1, -1), INK2),
        ("VALIGN", (0, 0), (-1, -1), "TOP"),
        ("LINEBELOW", (0, 0), (-1, -1), 0.4, LINE),
        ("TOPPADDING", (0, 0), (-1, -1), 4),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 4),
        ("LEFTPADDING", (0, 0), (-1, -1), 2),
    ]
    if header:
        style += [("FONT", (0, 0), (-1, 0), "Helvetica-Bold", 8.2), ("TEXTCOLOR", (0, 0), (-1, 0), INK)]
    t.setStyle(TableStyle(style))
    return t


def page_footer(canvas, doc):
    canvas.saveState()
    canvas.setFillColor(INK2)
    canvas.setFont("Helvetica", 7.5)
    canvas.drawString(18 * mm, 12 * mm, "Clearway — Zyrelyx Global AI Hackathon 2026 — jin010511.github.io/clearway")
    canvas.setStrokeColor(ACCENT)
    canvas.setLineWidth(1.2)
    canvas.line(18 * mm, A4[1] - 14 * mm, A4[0] - 18 * mm, A4[1] - 14 * mm)
    canvas.restoreState()


def build():
    OUT.parent.mkdir(parents=True, exist_ok=True)
    doc = SimpleDocTemplate(str(OUT), pagesize=A4, leftMargin=18 * mm, rightMargin=18 * mm,
                            topMargin=20 * mm, bottomMargin=18 * mm,
                            title="Clearway — architecture & setup summary", author="Jin Gyu Kim")
    story = []

    story += [
        Paragraph("ZYRELYX GLOBAL AI HACKATHON 2026", TAG),
        Paragraph("Clearway — architecture &amp; setup summary", H1),
        Paragraph("A release desk for a regional air cargo operator, run by ten specialist agents that can show their work.", BODY),
        Paragraph(
            "Live: <b>jin010511.github.io/clearway</b> &nbsp;·&nbsp; Code: <b>github.com/jin010511/clearway</b> (MIT) &nbsp;·&nbsp; "
            "No build step, no server, no key. Press Run and the page reads live weather.", SMALL),
        Spacer(1, 8),
    ]

    story += [
        Paragraph("1. The problem this attacks", H2),
        Paragraph(
            "A cargo release is six answers: is the weather above minima at both ends, can the aircraft use the runway in "
            "today's wind and temperature, is there fuel for the trip and the alternate, is the crew inside duty and currency "
            "limits, is anything open on the airframe, and is there a hazard in force. Those answers come from several browser "
            "tabs, and the dangerous failure is not a wrong number — it is a blank. The NWS observation API reports a value it "
            "does not have with quality flag <font face='Courier'>Z</font>; an operator under time pressure reads the blank as "
            "“no restriction” and signs.", BODY),
        Paragraph("2. What runs", H2),
        Paragraph(
            "Ten agents, each owning exactly one source of truth, produce typed findings with the raw evidence and the policy "
            "limit that produced them. An orchestrator runs them as a dependency graph and joins the findings into one verdict.", BODY),
    ]

    rows = [
        ["agent", "reads / owns", "example findings"],
        ["weatherObs", "NWS observation at origin, dest, alternate", "WX_OBS_STALE, WX_VIS_UNKNOWN, WX_VIS_BELOW"],
        ["route", "great-circle distance, course, along-track wind, ETA", "ETD_IN_PAST, WIND_ESTIMATE_UNAVAILABLE"],
        ["forecast", "raw TAF parsed into periods", "TAF_UNCOVERED, FCST_VIS_BELOW, FCST_CONVECTIVE"],
        ["runway", "OurAirports runway ends and headings", "XWIND_EXCEED, TAILWIND_EXCEED, RWY_NO_HEADING"],
        ["performance", "density altitude, weight, wind, surface", "OVERWEIGHT, RWY_TOO_SHORT, PERF_UNVERIFIED"],
        ["fuel", "trip + alternate + reserve + taxi vs fuel on board", "FUEL_INSUFFICIENT, FUEL_MARGIN_LOW"],
        ["crew", "duty, rest, medical, night currency", "DUTY_EXCEEDED, NIGHT_CURRENCY, REST_SHORT"],
        ["aircraft", "deferred defects, MEL expiry, airworthiness date", "DEFECT_NOGO, MEL_EXPIRED, MEL_EXPIRING"],
        ["hazard", "NWS active alerts at both ends", "HAZARD_ACTIVE, HAZARD_UNAVAILABLE"],
        ["precedent", "regression trained in the page on past releases", "PRECEDENT_DISSENT, UNPRECEDENTED"],
    ]
    story.append(table(rows, [23 * mm, 68 * mm, 83 * mm]))
    story.append(Spacer(1, 6))
    story.append(Paragraph(
        "Dependency levels: (weatherObs, aircraft, hazard) → (route, runway) → (forecast, performance, fuel, crew) → precedent → "
        "verdict → narration. Four tasks run concurrently; each has a 25 s deadline; a task that throws becomes a REVIEW finding, "
        "never an absence.", SMALL))

    story.append(PageBreak())
    story += [
        Paragraph("3. The tool layer", H2),
        Paragraph(
            "Every outside read goes through one <font face='Courier'>Toolbox</font>. It owns caching (2 minutes, 10 for TAF), a 12 s "
            "abort per attempt, two retries with jitter on network errors, 429 and 5xx, a per-host circuit breaker that opens after five "
            "failures, and a hard budget of 24 calls and 60 s per run. Every attempt — label, URL, host, status, attempts, duration — "
            "is written into the trace, so an outage appears as evidence rather than as a silent gap.", BODY),
        Paragraph("4. The verdict, and why no model signs", H2),
        Paragraph(
            "Findings carry a severity; the verdict is the worst severity present, computed by a pure function with no I/O:", BODY),
        table([
            ["severity", "meaning", "verdict"],
            ["DENY", "a limit is broken or the mission is invalid", "DENIED"],
            ["REVIEW", "a source or a field could not be verified", "HOLD"],
            ["ADVISORY", "carried on the release, printed for the dispatcher", "CONDITIONAL"],
            ["ALLOW", "nothing above", "CLEARED"],
        ], [22 * mm, 110 * mm, 42 * mm]),
        Spacer(1, 8),
        Paragraph(
            "A signature on a release is a regulated act, so the model is not allowed in that path. The language model has two bounded "
            "jobs: parse the dispatcher's sentence into a mission (each field validated against the airport dataset, with a rule-parser "
            "fallback), and draft the release note under a <b>verdict lock</b> — the note must state the engine's verdict, may cite only "
            "finding codes that exist, may introduce no number that is not in the findings, and may not read as a clearance unless the "
            "verdict is CLEARED. A draft that breaks a rule is replaced by the deterministic writer and the rejection reason is printed on "
            "the page and stored in the trace. The regression recommends and flags; the policy engine decides.", BODY),
        Paragraph("5. The trace", H2),
        Paragraph(
            "Each run writes a trace: mission, policy version and limits, per-task status and duration, every tool call, every finding with "
            "its limit, the evidence, the verdict, the narration and its acceptance, and the run metrics. The body is serialised as canonical "
            "JSON (sorted keys) and hashed with SHA-256. The Trace tab re-verifies a pasted trace in the browser: it recomputes the hash and "
            "recomputes the verdict from the findings — no server, nothing to trust. Downgrade one finding and the page says the record changed.", BODY),
        Paragraph("6. After the verdict: the path", H2),
        Paragraph(
            "A refusal is half an answer, so a deterministic planner runs after the verdict and reads nothing but that run: its findings, "
            "the agent data behind them, the policy pack and the operator record. For each finding it returns at most one move — a filed "
            "change sized from the run's own arithmetic (“load 140 gal”, “cut cargo to 3,300 lb”, “depart 09:45 when the TAF clears”, "
            "“file KUAO as alternate”), a record change it names but does not apply silently (“clear DEF-104”, “log 3 night landings”), or "
            "a wait on a named source (“next KBFI observation in 35 min”). It also returns a <b>projection</b>: the level that would follow "
            "if every clearing move were taken. The projection is never stored as the verdict — the UI prints “projected HOLD” beside a "
            "button that applies the change and runs the desk again, and only that run can move the verdict. Because the planner is "
            "deterministic and network-free, its output is inside the hashed trace.", BODY),
        Paragraph("7. Failure model", H2),
        table([
            ["failure", "behaviour", "what the operator sees"],
            ["a source is slow", "abort at 12 s, retry twice with jitter", "attempts: 3, status timeout, then *_UNAVAILABLE"],
            ["a source is down", "breaker opens per host after 5 failures", "later agents fail fast as circuit_open; the run still finishes"],
            ["a field is missing", "null travels, never zero", "WX_VIS_UNKNOWN with the quality flag shown"],
            ["an agent throws", "task marked failed", "<AGENT>_FAILED at REVIEW"],
            ["the model is unreachable", "template briefing, rule parser", "the reason printed next to the briefing"],
            ["the model is rate-limited", "cooldown read from retry-after, no further calls", "“model cooling down N s”; the deterministic writer takes over"],
            ["a trace is edited", "hash mismatch", "“Changed”, with recorded and recomputed verdicts"],
        ], [34 * mm, 62 * mm, 78 * mm]),
    ]

    story += [
        Paragraph("8. Setup", H2),
        Paragraph(
            "Clone the repository and serve <font face='Courier'>docs/</font> over HTTP — any static server will do, because the app is ES "
            "modules:", BODY),
        Paragraph("git clone https://github.com/jin010511/clearway<br/>cd clearway<br/>python3 -m http.server 8080 --directory docs<br/>open http://localhost:8080/", MONO),
        Paragraph(
            "There are no dependencies to install, no environment variables and no keys. Outbound HTTPS is needed for "
            "<font face='Courier'>api.weather.gov</font> (observations, TAF, alerts) and, for the two language-model calls, for "
            "<font face='Courier'>text.pollinations.ai</font>. Without the network the app still runs and reports the outages as findings.", BODY),
        Paragraph("Tests", H2),
        Paragraph("node --test \"tests/*.test.mjs\"      # 57 tests, no network, about 30 s", MONO),
        Paragraph(
            "The suite covers wind resolution, density altitude and takeoff scaling, fuel planning, solar position against published Seattle "
            "sunrise and sunset, METAR and TAF parsing on a real TAF, the verdict lattice, trace hashing and tamper detection, the "
            "retry/breaker path, the departure-in-the-past guard, the narration guardrails, the language layer's rate-limit and cache "
            "behaviour, the planner's arithmetic and the trace diff. CI runs the same suite on every push.", BODY),
        Paragraph("9. Data, licences, and what is demo data", H2),
        table([
            ["source", "what it provides", "status"],
            ["NWS api.weather.gov", "observations, TAF text, active alerts", "U.S. Government work, public domain, read live"],
            ["OurAirports", "10 airports, runway ends, headings, surfaces", "public domain, shipped as a JSON extract"],
            ["Sun position", "sunrise and sunset for the night checks", "computed locally (NOAA low precision, ±3 min)"],
            ["Operator records", "aircraft, defects, crew duty and currency", "demo data, labelled on screen and in the trace"],
            ["Precedent history", "240 past releases for the regression", "synthetic, generated by a seeded script"],
            ["Language model", "intent parsing, briefing draft", "public keyless endpoint, always with a fallback"],
        ], [32 * mm, 62 * mm, 80 * mm]),
        Paragraph("10. Limits, stated plainly", H2),
        bullets([
            "The performance numbers are a transparent screening approximation (density altitude, weight ratio, wind, surface, policy margin) — not AFM/POH data. Every factor is printed next to the result.",
            "Winds aloft are approximated from the surface wind resolved along the route; there is no winds-aloft feed here.",
            "NOTAMs, TFRs and airspace reservations are not ingested. The hazard agent reads NWS alerts only.",
            "The airport extract covers one Pacific Northwest corridor, because those stations publish the open feeds used here. A KMA/AMOS adapter would be one more source function and one more agent.",
            "Night is determined from a solar position accurate to a few minutes, which is why the currency check carries a 15-minute buffer.",
            "Clearway is a screening desk for a demo operator. It does not replace a dispatcher, a flight release or a forecaster.",
        ]),
        Spacer(1, 6),
        Paragraph(
            "Every claim in the demo video and in this document is a measured value from the runs shown: 8–9 tool calls per run, "
            "1.5–6.8 s wall time, and the regression's holdout AUC from the in-page training run.", SMALL),
    ]

    doc.build(story, onFirstPage=page_footer, onLaterPages=page_footer)
    print("wrote", OUT, OUT.stat().st_size // 1024, "KB")


if __name__ == "__main__":
    build()
