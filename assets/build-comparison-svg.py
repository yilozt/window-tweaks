#!/usr/bin/env python3
"""Build the animated before/after comparison SVG.

Reads before.png and after.png next to this script and writes a
self-contained window-tweaks-comparison.svg with both screenshots embedded.
It opens on a split view and holds it once, then joins the original
full-width sweep with fast ends and a very slow middle (scheme A).

Usage:
    python3 assets/build-comparison-svg.py [OUTPUT]
"""

import base64
import pathlib
import sys

WIDTH = 1600
HEIGHT = 1000
DURATION = 10
MIDDLE = WIDTH // 2
INTRO_HOLD = 2.0
INTRO_SWEEP = 1.0
INTRO = INTRO_HOLD + INTRO_SWEEP
# Scheme A: fast at both ends, very slow around the middle.
SWEEP_CURVE = "0.06 0.8 0.94 0.2"


def fmt(values):
    return ";".join(f"{value:g}" if isinstance(value, (int, float)) else str(value) for value in values)


def intro_keys(seconds):
    return fmt([time / INTRO for time in seconds])


def badge(label, x, width, loop_values, loop_keys, intro_values=None, intro_seconds=None):
    intro = ""
    if intro_values is not None:
        intro = f'''
      <animate attributeName="opacity" values="{fmt(intro_values)}" keyTimes="{intro_keys(intro_seconds)}" dur="{INTRO:g}s" calcMode="linear" fill="freeze"/>'''
    return f'''
    <g opacity="{loop_values[0] if intro_values is None else intro_values[0]}">{intro}
      <animate attributeName="opacity" values="{fmt(loop_values)}" keyTimes="{fmt(loop_keys)}" begin="{INTRO:g}s" dur="{DURATION}s" calcMode="linear" repeatCount="indefinite"/>
      <rect x="{x}" y="948" width="{width}" height="32" rx="16" fill="#000000" fill-opacity="0.56"/>
      <text x="{x + width / 2:g}" y="969" text-anchor="middle" fill="#ffffff">{label}</text>
    </g>'''


def build_svg(before_png, after_png):
    before = base64.b64encode(before_png).decode("ascii")
    after = base64.b64encode(after_png).decode("ascii")
    # Intro: hold the split view, then push the divider to the right edge to
    # show all of after. The loop then matches the original full-width sweep.
    intro_split = [0, INTRO_HOLD, INTRO]
    intro_clip_values = fmt([MIDDLE, MIDDLE, WIDTH])
    intro_translate_values = fmt([f"{MIDDLE} 0", f"{MIDDLE} 0", f"{WIDTH} 0"])
    intro_splines = f"0 0 1 1;{SWEEP_CURVE}"
    # Loop: full-width back and forth, starting from all-after and pausing at
    # both edges while the divider is hidden.
    key_times = [0, 0.25, 0.5, 0.75, 1]
    key_splines = f"0 0 1 1;{SWEEP_CURVE};0 0 1 1;{SWEEP_CURVE}"
    keys = fmt(key_times)
    clip_values = fmt([WIDTH, WIDTH, 0, 0, WIDTH])
    translate_values = fmt([f"{WIDTH} 0", f"{WIDTH} 0", "0 0", "0 0", f"{WIDTH} 0"])
    line_keys = [0, 0.25, 0.26, 0.49, 0.5, 0.75, 0.76, 0.99, 1]
    line_opacity = [0, 0, 1, 1, 0, 0, 1, 1, 0]
    label_keys = [0, 0.25, 0.38, 0.5, 0.75, 0.85, 1]
    after_badge = badge("After", 24, 84, [1, 1, 0, 0, 0, 1, 1], label_keys)
    before_badge = badge(
        "Before", 1480, 96, [0, 0, 1, 1, 1, 0, 0], label_keys,
        [1, 1, 0], [0, INTRO_HOLD + INTRO_SWEEP * 0.9, INTRO],
    )
    return f'''<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {WIDTH} {HEIGHT}" width="{WIDTH}" height="{HEIGHT}" role="img" aria-labelledby="t d">
  <title id="t">Window Tweaks before and after</title>
  <desc id="d">A split view shows Window Tweaks enabled on the left and disabled on the right, then the vertical split line sweeps back and forth across the desktop with fast ends and a very slow pass through the centre, revealing the full desktop with Window Tweaks enabled and the full desktop without Window Tweaks.</desc>
  <defs>
    <clipPath id="split-clip" clipPathUnits="userSpaceOnUse">
      <rect x="0" y="0" width="{MIDDLE}" height="{HEIGHT}">
        <animate attributeName="width" values="{intro_clip_values}" keyTimes="{intro_keys(intro_split)}" dur="{INTRO:g}s" calcMode="spline" keySplines="{intro_splines}" fill="freeze"/>
        <animate attributeName="width" values="{clip_values}" keyTimes="{keys}" begin="{INTRO:g}s" dur="{DURATION}s" calcMode="spline" keySplines="{key_splines}" repeatCount="indefinite"/>
      </rect>
    </clipPath>
  </defs>
  <image href="data:image/png;base64,{before}" x="0" y="0" width="{WIDTH}" height="{HEIGHT}" preserveAspectRatio="none"/>
  <g clip-path="url(#split-clip)">
    <image href="data:image/png;base64,{after}" x="0" y="0" width="{WIDTH}" height="{HEIGHT}" preserveAspectRatio="none"/>
  </g>
  <g transform="translate({MIDDLE} 0)" opacity="1" pointer-events="none">
    <animateTransform attributeName="transform" type="translate" values="{intro_translate_values}" keyTimes="{intro_keys(intro_split)}" dur="{INTRO:g}s" calcMode="spline" keySplines="{intro_splines}" fill="freeze"/>
    <animate attributeName="opacity" values="1;1;0" keyTimes="{intro_keys([0, INTRO_HOLD + INTRO_SWEEP * 0.95, INTRO])}" dur="{INTRO:g}s" calcMode="linear" fill="freeze"/>
    <animateTransform attributeName="transform" type="translate" values="{translate_values}" keyTimes="{keys}" begin="{INTRO:g}s" dur="{DURATION}s" calcMode="spline" keySplines="{key_splines}" repeatCount="indefinite"/>
    <animate attributeName="opacity" values="{fmt(line_opacity)}" keyTimes="{fmt(line_keys)}" begin="{INTRO:g}s" dur="{DURATION}s" calcMode="linear" repeatCount="indefinite"/>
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
