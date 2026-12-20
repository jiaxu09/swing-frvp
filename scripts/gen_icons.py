#!/usr/bin/env python3
"""Generate PWA icons (standard + maskable) from the project's favicon mark."""
import cairosvg
import os

OUT_DIR = os.path.join(os.path.dirname(__file__), "..", "web", "icons")
os.makedirs(OUT_DIR, exist_ok=True)

BG = "#0D1117"
FG = "#F0F6FC"

# Standard icon: full-bleed, matches favicon style (safe for "any" purpose)
STANDARD_SVG = f"""<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="none">
  <rect width="64" height="64" rx="14" fill="{BG}"/>
  <rect x="12" y="20" width="10" height="3.5" rx="1.75" fill="{FG}" fill-opacity="0.5"/>
  <rect x="12" y="30" width="17" height="4" rx="2" fill="{FG}"/>
  <rect x="12" y="40.5" width="10" height="3.5" rx="1.75" fill="{FG}" fill-opacity="0.5"/>
  <path d="M27 45 L37 21 L44 35 L52 19"
        stroke="{FG}" stroke-width="4.2" stroke-linecap="round" stroke-linejoin="round"/>
</svg>"""

# Maskable icon: background fills the entire canvas (no rounded rect — the OS
# applies its own mask shape, e.g. Pixel's squircle), logo shrunk + centered
# inside the ~80% "safe zone" so nothing gets clipped by any mask shape.
MASKABLE_SVG = f"""<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="none">
  <rect width="64" height="64" fill="{BG}"/>
  <g transform="translate(32,32) scale(0.72) translate(-32,-32)">
    <rect x="12" y="20" width="10" height="3.5" rx="1.75" fill="{FG}" fill-opacity="0.5"/>
    <rect x="12" y="30" width="17" height="4" rx="2" fill="{FG}"/>
    <rect x="12" y="40.5" width="10" height="3.5" rx="1.75" fill="{FG}" fill-opacity="0.5"/>
    <path d="M27 45 L37 21 L44 35 L52 19"
          stroke="{FG}" stroke-width="4.2" stroke-linecap="round" stroke-linejoin="round"/>
  </g>
</svg>"""

SIZES = [192, 512]

for size in SIZES:
    cairosvg.svg2png(bytestring=STANDARD_SVG.encode(), write_to=os.path.join(OUT_DIR, f"icon-{size}.png"),
                      output_width=size, output_height=size)
    cairosvg.svg2png(bytestring=MASKABLE_SVG.encode(), write_to=os.path.join(OUT_DIR, f"icon-{size}-maskable.png"),
                      output_width=size, output_height=size)

print("Generated icons in", OUT_DIR)
print(os.listdir(OUT_DIR))
