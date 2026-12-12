# Latency

The Shell frame leaves the client a normal Mutter window, so content commit →
presented has the native floor: the Shell draws the chrome in its existing
window composition and no compositing or rendering stage is added to the
content path.

## Acceptance

- content commit → presented p50 ≤ native + 1 ms and p95 ≤ native + 2 ms on
  the same session;
- frame title/hover/button updates never delay content;
- fullscreen keeps the scanout path: the frame hides and the content shader is
  disabled, so nothing rounds or shadows the client buffer;
- maximized windows also drop the content effect and stay square.

## Measuring

`extension/script/latency-check.sh` starts a private headless GNOME Shell, runs
the raw presentation probe (`extension/test/client-probe.c`) directly (native)
and through `ssd-decoration-proxy`, and fails if the decorated route is slower
than the budget above.

```sh
extension/script/latency-check.sh
```

The decorated probe is tagged `ssd-frame:ssd`, so the chrome is active during
the measurement. Frames default to 180; `SSD_FRAME_TEST_LATENCY_ART` keeps the
JSONL traces. `extension/test/latency-report.py` reads a trace and prints
p50/p95/p99:

```sh
python3 extension/test/latency-report.py /tmp/ssd-trace.jsonl
```

## Measured result

One run on the current build in the private Shell (1080p, 60 Hz, 180 frames):

| route | p50 | p95 | p99 |
| --- | --- | --- | --- |
| native Wayland | 16.63 ms | 16.69 ms | 18.25 ms |
| Shell frame via proxy | 16.61 ms | 16.66 ms | 16.87 ms |

The proxy only rewrites the decoration negotiation and tags the toplevel; it
does not render or forward buffers. The frame actor, titlebar and effects are
actors in the Shell's window group, outside the client's buffer path.

## Real-session scanout

Windowed Mutter always composites the desktop, so direct scanout can only help
fullscreen content. The extension hides the frame and disables the content
effect in fullscreen and for maximized windows, which keeps the client buffer
eligible for the primary plane. This is verified in the headless shell only as
"frame hidden, effect off"; confirming the plane and GPU utilisation needs a
real session with a 4K/60 video or a fullscreen GL client:

```sh
drm_info                       # or Mutter's KMS/plane debug output
```

The host buffer should appear on the primary plane, GPU utilisation should drop
against windowed playback, and commit → presented should not regress.
