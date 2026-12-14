"""Render the 1200x630 social card used by og:image (and as a Devpost gallery frame)."""
from PIL import Image, ImageDraw, ImageFont
import os

W, H = 1200, 630
BG = (11, 27, 43)
INK = (244, 246, 248)
DIM = (150, 170, 188)
ACCENT = (6, 174, 212)
HOLD = (120, 150, 255)

SANS = "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf"
BOLD = "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf"
MONO = "/usr/share/fonts/truetype/liberation/LiberationMono-Regular.ttf"

def font(path, size):
    return ImageFont.truetype(path, size)

img = Image.new("RGB", (W, H), BG)
d = ImageDraw.Draw(img)

# subtle grid, like an operations display
for x in range(0, W, 40):
    d.line([(x, 0), (x, H)], fill=(15, 34, 52), width=1)
for y in range(0, H, 40):
    d.line([(0, y), (W, y)], fill=(15, 34, 52), width=1)

# accent bar
d.rectangle([0, 0, 8, H], fill=ACCENT)

d.text((64, 56), "CLEARWAY", font=font(BOLD, 30), fill=ACCENT)
d.text((64, 96), "multi-agent release desk", font=font(SANS, 22), fill=DIM)

d.text((64, 168), "Ten agents. One verdict.", font=font(BOLD, 64), fill=INK)
d.text((64, 248), "A trace anyone can re-verify.", font=font(BOLD, 64), fill=INK)

body = ("Live weather, runways, performance, fuel, duty and airworthiness are read at run time.\n"
        "A missing value is a HOLD, never a pass. The verdict is a pure join of the findings,\n"
        "and the plan says what would change it.")
y = 348
for line in body.split("\n"):
    d.text((64, y), line, font=font(SANS, 25), fill=DIM)
    y += 36

# verdict chip
d.rounded_rectangle([64, 486, 300, 556], radius=14, fill=(18, 40, 62), outline=(40, 70, 100))
d.rectangle([64, 486, 72, 556], fill=HOLD)
d.text((92, 500), "HOLD", font=font(BOLD, 34), fill=(173, 190, 255))
d.text((92, 536), "1 unverified · 3 carried", font=font(SANS, 15), fill=DIM)

d.text((330, 500), "sha256 072ec923736d725c…", font=font(MONO, 20), fill=DIM)
d.text((330, 528), "recomputed in the browser, offline", font=font(SANS, 17), fill=DIM)

d.text((64, 586), "jin010511.github.io/clearway", font=font(MONO, 20), fill=ACCENT)
d.text((640, 586), "Zyrelyx Global AI Hackathon 2026", font=font(SANS, 18), fill=DIM)

out = os.path.join("docs", "og.png")
img.save(out, "PNG", optimize=True)
print("wrote", out, img.size, os.path.getsize(out), "bytes")
