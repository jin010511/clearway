#!/usr/bin/env python3
"""Capture the Devpost gallery images and the 3:2 thumbnail from the live site.

    python3 tools/capture_media.py

Writes demo/media/*.png: a hero shot of a HOLD run, the agent graph, the trace tab after a
simulated edit, the night-currency DENIED run, a phone-sized shot, and a 1300x867 thumbnail.
"""
from __future__ import annotations

import os
import time
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "demo" / "media"
SITE = "https://jin010511.github.io/clearway/?v=media"
W, H = 1920, 1080
FONT = "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf"
FONT_R = "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf"


def apply_env():
    syslibs = "/workspace/syslibs/usr/lib/x86_64-linux-gnu"
    if Path(syslibs).exists():
        os.environ["LD_LIBRARY_PATH"] = syslibs + (":" + os.environ.get("LD_LIBRARY_PATH", "") if os.environ.get("LD_LIBRARY_PATH") else "")
    if Path("/workspace/.pw-browsers").exists():
        os.environ["PLAYWRIGHT_BROWSERS_PATH"] = "/workspace/.pw-browsers"


def wait_run(page):
    page.wait_for_function(
        """() => {
          const level = document.querySelector('#verdictLevel').textContent;
          const stats = document.querySelector('#verdictStats');
          return !level.includes('Dispatch') && stats && stats.children.length > 0;
        }""", timeout=120000)
    page.wait_for_timeout(1200)


def capture():
    from playwright.sync_api import sync_playwright

    apply_env()
    OUT.mkdir(parents=True, exist_ok=True)
    with sync_playwright() as p:
        browser = p.chromium.launch()
        ctx = browser.new_context(viewport={"width": W, "height": H}, locale="en-US", timezone_id="America/Los_Angeles", device_scale_factor=1)
        page = ctx.new_page()
        page.goto(SITE, wait_until="load")
        wait_run(page)
        print("verdict:", page.locator("#verdictLevel").inner_text().strip())
        page.screenshot(path=str(OUT / "01-hold-findings.png"))

        page.click(".tab[data-panel='agents']")
        page.wait_for_timeout(700)
        page.screenshot(path=str(OUT / "02-agents.png"))

        page.click(".tab[data-panel='trace']")
        page.wait_for_timeout(500)
        page.click("button:has-text('Verify this run')")
        page.wait_for_timeout(900)
        page.screenshot(path=str(OUT / "03-trace-intact.png"))
        page.click("button:has-text('Simulate an edit')")
        page.wait_for_timeout(900)
        page.screenshot(path=str(OUT / "04-trace-changed.png"))

        page.evaluate("() => window.scrollTo({top:0, behavior:'instant'})")
        page.locator("#etd").fill("2026-12-12T18:30")
        page.click("#runBtn")
        wait_run(page)
        page.screenshot(path=str(OUT / "05-denied-night.png"))
        print("night verdict:", page.locator("#verdictLevel").inner_text().strip())

        page.click(".tab[data-panel='method']")
        page.wait_for_timeout(600)
        page.evaluate("() => { const p=document.querySelector('#panel-method'); window.scrollTo({top:p.offsetTop-80, behavior:'instant'}); }")
        page.wait_for_timeout(500)
        page.screenshot(path=str(OUT / "06-method.png"))
        ctx.close()

        m = browser.new_context(viewport={"width": 390, "height": 844}, device_scale_factor=2, is_mobile=True, has_touch=True, locale="en-US", timezone_id="America/Los_Angeles")
        mp = m.new_page()
        mp.goto(SITE, wait_until="load")
        wait_run(mp)
        mp.screenshot(path=str(OUT / "07-phone.png"))
        m.close()
        browser.close()


def thumbnail():
    """1300x867 (3:2) title card: text block left, a live run inset right."""
    bg = (244, 246, 248)
    canvas = Image.new("RGB", (1300, 867), bg)
    d = ImageDraw.Draw(canvas)
    d.rectangle([0, 0, 1300, 8], fill=(6, 174, 212))

    d.text((64, 64), "ZYRELYX GLOBAL AI HACKATHON 2026", font=ImageFont.truetype(FONT, 20), fill=(6, 120, 148))
    d.text((60, 96), "Clearway", font=ImageFont.truetype(FONT, 92), fill=(11, 27, 43))
    d.text((64, 214), "A release desk run by ten agents", font=ImageFont.truetype(FONT_R, 33), fill=(37, 58, 78))
    d.text((64, 254), "that can show their work.", font=ImageFont.truetype(FONT_R, 33), fill=(37, 58, 78))
    d.text((64, 312), "Live weather, runways, performance, fuel,", font=ImageFont.truetype(FONT_R, 23), fill=(66, 86, 107))
    d.text((64, 344), "duty and airworthiness — one reproducible", font=ImageFont.truetype(FONT_R, 23), fill=(66, 86, 107))
    d.text((64, 376), "verdict, and a trace anyone can re-verify.", font=ImageFont.truetype(FONT_R, 23), fill=(66, 86, 107))

    chips = [("CLEARED", (18, 183, 106)), ("CONDITIONAL", (247, 144, 9)), ("HOLD", (76, 110, 245)), ("DENIED", (217, 45, 32))]
    y, x = 430, 64
    for label, colour in chips:
        w = d.textlength(label, font=ImageFont.truetype(FONT, 19))
        if x + w + 40 > 700:
            x, y = 64, y + 50
        d.rounded_rectangle([x, y, x + w + 34, y + 38], radius=8, fill=colour)
        d.text((x + 17, y + 9), label, font=ImageFont.truetype(FONT, 19), fill=(255, 255, 255))
        x += w + 48

    bullets = [
        "10 agents, one verdict lattice — no model may sign a release",
        "8 live tool calls per run, retries and a breaker per host",
        "SHA-256 trace, re-verifiable in the browser with no server",
    ]
    yb = 512
    for b in bullets:
        d.ellipse([66, yb + 9, 76, yb + 19], fill=(6, 174, 212))
        d.text((92, yb), b, font=ImageFont.truetype(FONT_R, 22), fill=(37, 58, 78))
        yb += 40

    d.text((64, 700), "jin010511.github.io/clearway", font=ImageFont.truetype(FONT, 28), fill=(11, 27, 43))
    d.text((64, 740), "github.com/jin010511/clearway · MIT", font=ImageFont.truetype(FONT_R, 20), fill=(66, 86, 107))

    # two insets from live runs, framed like cards
    def inset(path, box, width, at):
        img = Image.open(OUT / path).convert("RGB").crop(box)
        img = img.resize((width, int(img.height * width / img.width)), Image.LANCZOS)
        card = Image.new("RGBA", (img.width + 12, img.height + 12), (255, 255, 255, 255))
        card.paste(img, (6, 6))
        ImageDraw.Draw(card).rectangle([0, 0, card.width - 1, card.height - 1], outline=(221, 228, 234, 255), width=2)
        shadow = Image.new("RGBA", (card.width + 34, card.height + 34), (0, 0, 0, 0))
        ImageDraw.Draw(shadow).rectangle([14, 16, card.width + 12, card.height + 12], fill=(11, 27, 43, 26))
        base.alpha_composite(shadow, (at[0] - 17, at[1] - 17))
        base.alpha_composite(card, at)

    base = canvas.convert("RGBA")
    inset("01-hold-findings.png", (668, 66, 1912, 620), 596, (656, 190))
    base.convert("RGB").save(OUT / "thumbnail-3x2.png")
    print("wrote", OUT / "thumbnail-3x2.png")


if __name__ == "__main__":
    capture()
    thumbnail()
