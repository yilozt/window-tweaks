#!/usr/bin/env python3
"""Build the animated before/after comparison SVG.

Reads before.png and after.png next to this script and writes a
self-contained window-tweaks-comparison.svg with both screenshots embedded.
The vertical divider sweeps with fast ends and a very slow middle (scheme A).

Usage:
    python3 assets/build-comparison-svg.py [OUTPUT]
"""

import base64
import pathlib
import sys

WIDTH = 1600
HEIGHT = 1000
DURATION = 10
# Scheme A: fast at both ends, very slow around the middle.
SWEEP_CURVE = "0.06 0.8 0.94 0.2"


def badge(label, x, width, values, key_times):
    keys = ";".join(f"{value:g}" for value in key_times)
    vals = ";".join(str(value) for value in values)
    return f'''
    <g opacity="{values[0]}">
      <animate attributeName="opacity" values="{vals}" keyTimes="{keys}" dur="{DURATION}s" calcMode="linear" repeatCount="indefinite"/>
      <rect x="{x}" y="948" width="{width}" height="32" rx="16" fill="#000000" fill-opacity="0.56"/>
      <text x="{x + width / 2:g}" y="969" text-anchor="middle" fill="#ffffff">{label}</text>
    </g>'''


def build_svg(before_png, after_png):
    before = base64.b64encode(before_png).decode("ascii")
    after = base64.b64encode(after_png).decode("ascii")
    key_times = [0, 0.25, 0.5, 0.75, 1]
    key_splines = f"0 0 1 1;{SWEEP_CURVE};0 0 1 1;{SWEEP_CURVE}"
    keys = ";".join(f"{value:g}" for value in key_times)
    line_keys = ";".join(f"{value:g}" for value in (0, 0.25, 0.26, 0.49, 0.5, 0.75, 0.76, 0.99, 1))
    line_opacity = ";".join(str(value) for value in (0, 0, 1, 1, 0, 0, 1, 1, 0))
    label_keys = [0, 0.25, 0.35, 0.5, 0.75, 0.88, 1]
    before_badge = badge("Before", 24, 96, [0, 0, 1, 1, 1, 0, 0], label_keys)
    after_badge = badge("After", 1492, 84, [1, 1, 0, 0, 0, 1, 1], label_keys)
    return f'''<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {WIDTH} {HEIGHT}" width="{WIDTH}" height="{HEIGHT}" role="img" aria-labelledby="t d">
  <title id="t">Window Tweaks before and after</title>
  <desc id="d">A simple vertical split line sweeps across with fast ends and a very slow pass through the centre, revealing the full desktop without Window Tweaks and then the full desktop with Window Tweaks enabled.</desc>
  <defs>
    <clipPath id="split-clip" clipPathUnits="userSpaceOnUse">
      <rect x="0" y="0" width="0" height="{HEIGHT}">
        <animate attributeName="width" values="0;0;{WIDTH};{WIDTH};0" keyTimes="{keys}" dur="{DURATION}s" calcMode="spline" keySplines="{key_splines}" repeatCount="indefinite"/>
      </rect>
    </clipPath>
  </defs>
  <image href="data:image/png;base64,{after}" x="0" y="0" width="{WIDTH}" height="{HEIGHT}" preserveAspectRatio="none"/>
  <g clip-path="url(#split-clip)">
    <image href="data:image/png;base64,{before}" x="0" y="0" width="{WIDTH}" height="{HEIGHT}" preserveAspectRatio="none"/>
  </g>
  <g transform="translate(0 0)" pointer-events="none">
    <animateTransform attributeName="transform" type="translate" values="0 0;0 0;{WIDTH} 0;{WIDTH} 0;0 0" keyTimes="{keys}" dur="{DURATION}s" calcMode="spline" keySplines="{key_splines}" repeatCount="indefinite"/>
    <animate attributeName="opacity" values="{line_opacity}" keyTimes="{line_keys}" dur="{DURATION}s" calcMode="linear" repeatCount="indefinite"/>
    <line x1="0" y1="0" x2="0" y2="{HEIGHT}" stroke="#000000" stroke-opacity="0.3" stroke-width="7"/>
    <line x1="0" y1="0" x2="0" y2="{HEIGHT}" stroke="#ffffff" stroke-opacity="0.95" stroke-width="2.5"/>
  </g>
  <g font-family="system-ui, -apple-system, 'Segoe UI', Cantarell, sans-serif" font-size="17" font-weight="600" pointer-events="none">{before_badge}{after_badge}
  </g>
</svg>
'''


def main():
    here = pathlib.Path(__file__).resolve().parent
    output = pathlib.Path(sys.argv[1]) if len(sys.argv) > 1 else here / "window-tweaks-comparison.svg"
    svg = build_svg((here / "before.png").read_bytes(), (here / "after.png").read_bytes())
    output.write_text(svg)
    print(f"wrote {output}")


if __name__ == "__main__":
    main()
