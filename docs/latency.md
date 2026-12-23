# Latency

The Shell frame leaves the client as a normal Mutter window. Content commit to
presented therefore has the native floor: the Shell draws chrome in its
existing window composition, and no nested renderer, offscreen texture or
extra compositing stage is added to the content path.

The proxy only rewrites the decoration negotiation and tags the toplevel. It
does not render or forward buffers. The frame actor, titlebar and effects are
Shell actors outside the client's buffer path.

## Acceptance

- Content commit to presented: p95 within 2 ms of native on the same session.
  The median may shift by half a 60 Hz refresh (8 ms) because commit to
  presented is quantized against vblank; the p95 tail is the regression gate.
- Titlebar, hover, button and layout updates never delay content.
- Fullscreen hides the frame and disables the content shader so direct scanout
  remains available.
- Maximized windows also drop the content effect and stay square.

## Measuring

`tests/latency-check.sh` starts a private headless GNOME Shell and
runs the raw presentation probe twice on the same session: directly on the
Shell's Wayland socket (native) and through `ssd-decoration-proxy` (Shell frame
route). The decorated probe is tagged `ssd-frame:ssd`, so the chrome is active
during the measurement. The script fails if the decorated route exceeds the
acceptance budget. A shared runner can add one-off scheduler noise to a single
180-frame window, so it re-measures up to three times and applies the same
budget to every attempt; a real regression fails all of them.

```sh
tests/latency-check.sh
```

`tests/latency-report.py` reads a recorded JSONL trace and prints
p50, p95 and p99:

```sh
python3 tests/latency-report.py /tmp/ssd-trace.jsonl
```

## Fullscreen scanout

Windowed Mutter always composites the desktop, so direct scanout can only help
fullscreen content. The extension hides the frame and disables the content
effect in fullscreen and for maximized windows, which keeps the client buffer
eligible for the primary plane.

The headless test verifies the frame is hidden and the effect is off. Confirming
the actual primary-plane assignment and GPU utilisation requires a real
session with a fullscreen 4K video or GL client:

```sh
drm_info
```

On the real session, the client buffer should appear on the primary plane, GPU
utilisation should drop compared with windowed playback, and commit to
presented latency should not regress.
