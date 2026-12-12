#!/usr/bin/env python3
"""Record the Clearway demo video at 1920x1080 from the live site, with narration.

    python3 tools/record_demo.py            # records, narrates, writes demo/clearway-demo-1080p.mp4
    python3 tools/record_demo.py --keep      # keep the intermediate webm and voice clips

How it works
------------
1. Chromium opens https://jin010511.github.io/clearway/ at 1920x1080 and two overlays are
   injected: a pointer marker with a click ripple, and a caption bar. Nothing else about the
   page is touched; every number on screen comes from a real run against api.weather.gov.
2. The script drives the page the way a visitor would, and each caption is spoken with gTTS
   first, measured, and then held on screen for exactly that long — so the voice and the
   frame stay together and nothing overlaps.
3. The voice clips are laid on a silent track at the recorded times and muxed into H.264.

Requires: Playwright chromium, ffmpeg, gTTS. On this machine chromium needs
LD_LIBRARY_PATH=/workspace/syslibs/usr/lib/x86_64-linux-gnu, which apply_env() sets.
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
DEMO = ROOT / "demo"
SITE = "https://jin010511.github.io/clearway/?v=demo"
W, H = 1920, 1080


def apply_env():
    syslibs = "/workspace/syslibs/usr/lib/x86_64-linux-gnu"
    if Path(syslibs).exists():
        prev = os.environ.get("LD_LIBRARY_PATH") or ""
        os.environ["LD_LIBRARY_PATH"] = syslibs + (":" + prev if prev else "")
    if Path("/workspace/.pw-browsers").exists():
        os.environ["PLAYWRIGHT_BROWSERS_PATH"] = "/workspace/.pw-browsers"


OVERLAY = r"""
(() => {
  if (window.__cwOverlay) return;
  window.__cwOverlay = true;
  const CSS = `
  #__cur{position:fixed;left:-60px;top:-60px;width:30px;height:30px;z-index:2147483647;pointer-events:none}
  #__cur svg{filter:drop-shadow(0 2px 3px rgba(0,0,0,.35))}
  #__rip{position:fixed;left:0;top:0;width:46px;height:46px;margin:-23px 0 0 -23px;border-radius:50%;
    border:3px solid #06aed4;opacity:0;z-index:2147483646;pointer-events:none}
  #__rip.on{animation:__rp .55s ease-out}
  @keyframes __rp{0%{opacity:.9;transform:scale(.25)}100%{opacity:0;transform:scale(1.2)}}
  #__cap{position:fixed;left:0;right:0;bottom:0;z-index:2147483645;display:flex;gap:20px;align-items:center;
    padding:20px 44px 22px;color:#fff;opacity:0;transition:opacity .18s;
    background:linear-gradient(180deg,rgba(11,26,38,.94),rgba(11,26,38,.99));
    border-top:3px solid #06aed4;font:600 29px/1.32 "Liberation Sans",Arial,sans-serif;letter-spacing:.1px}
  #__cap.on{opacity:1}
  #__cap .t{flex:1;max-width:1560px}
  #__cap .n{font:700 13px/1 "Liberation Sans",Arial,sans-serif;letter-spacing:.18em;text-transform:uppercase;
    color:#8fe3f4;padding:9px 12px;border:1px solid rgba(143,227,244,.5);border-radius:999px;white-space:nowrap}
  #__end{position:fixed;inset:0;z-index:2147483644;display:none;flex-direction:column;justify-content:center;
    align-items:flex-start;gap:14px;padding:0 120px;background:#f4f6f8;color:#0b1b2b;
    font:800 64px/1.05 "Liberation Sans",Arial,sans-serif}
  #__end.on{display:flex}
  #__end .sub{font:400 30px/1.4 "Liberation Sans",Arial,sans-serif;color:#42566b}
  #__end .mono{font:400 25px/1.5 ui-monospace,Consolas,monospace;color:#046b82}
  #__end .tag{font:700 16px/1 "Liberation Sans",Arial,sans-serif;letter-spacing:.18em;color:#06aed4}
  `;
  const style = document.createElement('style');
  style.textContent = CSS + ' body{padding-bottom:170px}';
  document.head.appendChild(style);
  const cur = document.createElement('div'); cur.id = '__cur';
  cur.innerHTML = '<svg width="30" height="30" viewBox="0 0 24 24"><path d="M4 2l14 9-6.2 1.3L9 20z" fill="#0b1b2b" stroke="#fff" stroke-width="1.6"/></svg>';
  const rip = document.createElement('div'); rip.id = '__rip';
  const cap = document.createElement('div'); cap.id = '__cap';
  const capT = document.createElement('div'); capT.className = 't';
  const capN = document.createElement('div'); capN.className = 'n';
  cap.append(capT, capN);
  const end = document.createElement('div'); end.id = '__end';
  document.body.append(cur, rip, cap, end);
  const move = (x, y) => { cur.style.transform = `translate(${x}px,${y}px)`; };
  document.addEventListener('mousemove', (e) => move(e.clientX, e.clientY), true);
  document.addEventListener('mousedown', (e) => {
    move(e.clientX, e.clientY);
    rip.style.left = e.clientX + 'px'; rip.style.top = e.clientY + 'px';
    rip.classList.remove('on'); void rip.offsetWidth; rip.classList.add('on');
  }, true);
  window.__cwCap = (text, tag) => {
    capT.textContent = text; capN.textContent = tag || '';
    cap.classList.toggle('on', !!text);
  };
  window.__cwEnd = (on) => end.classList.toggle('on', !!on);
  window.__cwEndHtml = (html) => { end.innerHTML = html; };
})();
"""


class Rec:
    """Drives the page and keeps the caption/voice timeline."""

    def __init__(self, page, vo_dir: Path):
        self.page = page
        self.vo_dir = vo_dir
        self.t0 = time.time()
        self.cues = []
        self.i = 0
        self._spoken = {}

    def t(self) -> float:
        return time.time() - self.t0

    def speak(self, text: str) -> float:
        """Generate the voice line once and return its duration."""
        if text in self._spoken:
            return self._spoken[text]
        from gtts import gTTS

        spoken = text.replace("—", ", ").replace("‘", "'").replace("’", "'")
        path = self.vo_dir / f"c{self.i:02d}.mp3"
        try:
            gTTS(spoken, lang="en", tld="com").save(str(path))
            dur = float(subprocess.run(
                ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(path)],
                capture_output=True, text=True).stdout.strip())
        except Exception as err:  # noqa: BLE001 - narration is nice to have, not the demo
            print("  gTTS failed, using an estimated length:", err)
            dur = max(4.0, len(text) / 15.5)
            path = None
        self._spoken[text] = (dur, path)
        return dur, path

    def cap(self, text: str, tag: str = "", extra: float = 0.45, gap: float = 0.28):
        dur, path = self.speak(text)
        self.page.evaluate("([t,g]) => window.__cwCap(t,g)", [text, tag])
        start = self.t()
        self.cues.append({"text": text, "start": start, "voice": str(path) if path else None, "dur": dur})
        self.i += 1
        self.page.wait_for_timeout(int((dur + extra) * 1000))
        self.page.evaluate("() => window.__cwCap('','')")
        self.page.wait_for_timeout(int(gap * 1000))

    def hold(self, seconds: float):
        self.page.wait_for_timeout(int(seconds * 1000))

    def point(self, selector: str, ms: int = 700):
        loc = self.page.locator(selector).first
        try:
            box = loc.bounding_box(timeout=4000)
        except Exception:
            box = None
        if not box:
            return
        self.page.mouse.move(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2, steps=16)
        self.hold(ms / 1000)

    def click(self, selector: str, settle: float = 0.7):
        self.point(selector, ms=280)
        self.page.locator(selector).first.click()
        self.hold(settle)

    def wait_run(self):
        self.page.wait_for_function(
            """() => {
              const level = document.querySelector('#verdictLevel').textContent;
              const stats = document.querySelector('#verdictStats');
              return !level.includes('Dispatch') && stats && stats.children.length > 0;
            }""", timeout=120000)
        self.hold(1.0)


def record(keep: bool = False):
    apply_env()
    DEMO.mkdir(exist_ok=True)
    raw = DEMO / "raw"
    for d in (raw, DEMO / "vo"):
        shutil.rmtree(d, ignore_errors=True)
        d.mkdir(parents=True)

    with sync_playwright() as p:
        browser = p.chromium.launch()
        ctx = browser.new_context(
            viewport={"width": W, "height": H},
            record_video_dir=str(raw),
            record_video_size={"width": W, "height": H},
            locale="en-US",
            timezone_id="America/Los_Angeles",
            device_scale_factor=1,
        )
        page = ctx.new_page()
        page.goto(SITE, wait_until="load")
        page.evaluate(OVERLAY)
        page.mouse.move(760, 520)
        rec = Rec(page, DEMO / "vo")

        # 1 — the desk is already reading
        rec.cap("A cargo release is six answers, weather, runway, performance, fuel, crew, airframe, and a dispatcher with five browser tabs.", "the problem", extra=0.4)
        rec.cap("Clearway runs those six answers as ten agents. Each owns one source of truth, and none of them may guess.", "the desk", extra=0.2)
        rec.wait_run()

        verdict = page.locator("#verdictLevel").inner_text().strip()
        codes = [c.split("\n")[0] for c in page.locator(".finding .code").all_inner_texts()]
        stats = page.locator("#verdictStats").inner_text().replace("\n", " ")
        print("verdict:", verdict, "| codes:", codes, "| stats:", stats)

        # 2 — findings
        rec.click(".tab[data-panel='findings']", settle=0.4)
        if "WX_VIS_UNKNOWN" in codes:
            rec.cap("Portland reported no visibility at all. The desk will not read a blank as fine. The field stays null, becomes a finding, and the verdict can only be HOLD.", "blank is not a pass")
            rec.point(".finding:nth-child(1) .code", ms=900)
        else:
            rec.cap(f"The run came back {verdict}. Every finding carries the raw evidence and the policy limit behind it — nothing is asserted without both.", "findings")
            rec.point(".finding:nth-child(1) .code", ms=900)

        # 3 — evidence
        rec.click(".tab[data-panel='evidence']", settle=0.5)
        rec.cap("Evidence is the payload the agent actually received, including the quality flag that says there is no value.", "evidence")
        try:
            page.locator("details.ev").first.click()
        except Exception:
            pass
        rec.point("details.ev pre", ms=900)
        rec.hold(1.0)

        # 4 — agents
        rec.click(".tab[data-panel='agents']", settle=0.5)
        rec.cap("Every agent line is real work. Route and timing, the chosen runway and its crosswind, density altitude, fuel against the alternate.", "orchestration")
        rec.point(".agent:nth-child(4) .name", ms=700)
        page.mouse.wheel(0, 200)
        rec.hold(1.0)
        page.mouse.wheel(0, -200)

        # 5 — trace
        rec.click(".tab[data-panel='trace']", settle=0.4)
        rec.click("button:has-text('Verify this run')", settle=1.2)
        rec.cap("Every run hashes its own trace. Verifying recomputes the hash and the verdict in this page, with no server to trust.", "reproducible")
        rec.point(".verify-result", ms=700)
        rec.click("button:has-text('Simulate an edit')", settle=1.2)
        rec.cap("Now a record edited after the fact. One finding downgraded, and the trace says the hash no longer matches.", "tamper-evident")
        rec.point(".verify-result", ms=600)
        rec.hold(1.0)

        # 6 — the trap
        page.evaluate("() => window.scrollTo({top: 0, behavior: 'instant'})")
        rec.hold(0.4)
        page.locator("#etd").fill("2026-12-12T18:30")
        rec.hold(0.5)
        rec.cap("File the same flight at 18:30 and run the desk again.", "the trap", extra=0.2)
        rec.click("#runBtn", settle=0.4)
        rec.wait_run()
        denied = page.locator("#verdictLevel").inner_text().strip()
        rec.click(".tab[data-panel='findings']", settle=0.4)
        rec.cap(f"Same flight, filed at 18:30. Nothing said night, but the desk computed the sunset and returned {denied} on night currency.", "the trap")
        rec.point(".finding .code", ms=800)
        rec.hold(2.0)

        # 7 — the models
        page.evaluate("() => window.scrollTo({top: 0, behavior: 'instant'})")
        rec.hold(0.3)
        rec.click("#readBtn", settle=0.4)
        rec.hold(2.2)
        rec.cap("The language model turns a sentence into a mission, and every field is checked against the airport dataset.", "the model, bounded")
        rec.point("#intentBadge", ms=800)
        rec.cap("It writes the release note too, verdict-locked. It must state the engine's verdict, and may never turn a hold into a clearance.", "verdict lock")
        rec.point(".briefing", ms=900)
        rec.hold(0.8)

        # 8 — limits
        rec.click(".tab[data-panel='method']", settle=0.5)
        rec.cap("The Method tab lists every limit, every source, and what this desk cannot do.", "limits")
        page.mouse.wheel(0, 520)
        rec.hold(1.2)
        rec.cap("Winds aloft are approximated, NOTAMs are absent, and the operator records and training history are demo data, labelled as such.", "what is not real")
        page.mouse.wheel(0, 560)
        rec.hold(1.4)

        # 9 — end card
        page.evaluate("""() => {
          window.__cwEndHtml(`
            <div class="tag">ZYRELYX GLOBAL AI HACKATHON 2026</div>
            <div>Clearway</div>
            <div class="sub">Ten agents, one reproducible verdict,<br>and a trace that survives being questioned.</div>
            <div class="mono">jin010511.github.io/clearway</div>
            <div class="mono">github.com/jin010511/clearway · MIT</div>
          `);
          window.__cwEnd(true);
          window.scrollTo({top: 0, behavior: 'instant'});
        }""")
        rec.hold(4.2)

        total = rec.t()
        ctx.close()
        browser.close()

    webm = sorted(raw.glob("*.webm"))[0]
    (DEMO / "cues.json").write_text(json.dumps({"cues": rec.cues, "duration": total, "verdict": verdict}, indent=1), encoding="utf-8")
    print(f"recorded {total:.1f}s -> {webm}")
    return webm, rec


def mux(webm: Path, cues, total: float, out: Path):
    usable = [c for c in cues if c.get("voice")]
    args = ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-i", str(webm)]
    filters, labels = [], []
    for i, c in enumerate(usable):
        args += ["-i", c["voice"]]
        delay = int(max(0, c["start"]) * 1000)
        filters.append(f"[{i + 1}:a]aresample=24000,aformat=channel_layouts=mono,adelay={delay}|{delay}[a{i}]")
        labels.append(f"[a{i}]")
    filters.append(f"anullsrc=r=24000:cl=mono,atrim=0:{total:.3f}[base]")
    filters.append(f"{''.join(labels)}[base]amix=inputs={len(labels) + 1}:duration=longest:normalize=0,loudnorm=I=-18:TP=-2[aout]")
    subprocess.run(args + ["-filter_complex", ";".join(filters), "-map", "0:v", "-map", "[aout]",
                           "-c:v", "libx264", "-crf", "19", "-preset", "medium", "-pix_fmt", "yuv420p",
                           "-r", "30", "-c:a", "aac", "-b:a", "160k", "-movflags", "+faststart",
                           "-shortest", str(out)], check=True)
    print("wrote", out, out.stat().st_size // 1024, "KB")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--keep", action="store_true")
    ap.add_argument("--skip-record", action="store_true")
    args = ap.parse_args()
    if args.skip_record:
        webm = sorted((DEMO / "raw").glob("*.webm"))[0]
        data = json.loads((DEMO / "cues.json").read_text(encoding="utf-8"))
        total, cues = data["duration"], data["cues"]
    else:
        webm, rec = record()
        total, cues = rec.t(), rec.cues
    mux(webm, cues, total, DEMO / "clearway-demo-1080p.mp4")
    if not args.keep:
        shutil.rmtree(DEMO / "raw", ignore_errors=True)
        shutil.rmtree(DEMO / "vo", ignore_errors=True)


if __name__ == "__main__":
    main()
