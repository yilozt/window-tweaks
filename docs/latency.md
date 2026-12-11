# Latency

This page records how to measure commit → presented latency, first for the
nested frame and then for the target Shell-frame backend (native client
window, Shell-drawn chrome). The nested numbers are the historical comparison;
the Shell frame runs at the native floor and replaces the nested host rather
than falling back to it; see [`shell-frame.md`](shell-frame.md). It
complements [`nested-frame.md`](nested-frame.md), which describes rendering
and input.

## Shell frame route

`extension/script/latency-check.sh` starts a private headless Shell, runs the
raw presentation probe directly (native) and through
`ssd-decoration-proxy`, and fails if the decorated route is slower than
native + 1 ms p50 / + 2 ms p95. On the P1/P2 build (180 frames, probe tagged
`ssd-frame:ssd`, so the chrome is active):

| route | p50 | p95 | p99 |
| --- | --- | --- | --- |
| native Wayland | 16.60 ms | 16.69 ms | 17.89 ms |
| Shell frame via proxy | 16.52 ms | 16.61 ms | 16.74 ms |

The proxy adds no compositing stage, and the decoration effects do not enter
the content frame; windowed windows were already composited by Mutter.

## Pipeline

```
client                 compositor thread                 GTK main thread                 Mutter
──────                 ─────────────────                 ───────────────                 ──────
wl_surface.commit ───▶ dispatch, mark frame dirty
                       announce NeedsRender ──────────▶ wake frame-clock loop
                                                       GdkFrameClock update
                       render dirty surfaces  ◀──────── RenderRequest (reply channel)
                         (GlesRenderer → dmabuf)
                       export FrameDesc ──────────────▶ import GdkDmabufTextureBuilder
                                                         set texture, snapshot
                                                       after-paint
                       send wl_callback.done ◀──────── FramePresented
                       report wp_presentation ◀─────── FramePresentation (real GDK time)
                                                                                       composite + scanout
```

Stages recorded by `SSD_FRAME_TRACE_LATENCY`:

| stage | meaning |
| --- | --- |
| `commit` | client `wl_surface.commit` reached the compositor |
| `render_start` / `render_end` | nested GL render of the dirty frame |
| `export` | dmabuf planes exported for GDK |
| `ui_frame_received` / `ui_imported_texture` | frame-clock callback imported the buffer |
| `texture_snapshot` | GSK snapshot of the texture widget |
| `host_after_paint` | GTK after-paint; carries the host frame clock prediction |
| `host_presented` | frame callbacks sent to the client |
| `host_presentation` | real presentation time learned one frame later |
| `direct_export` / `direct_rejected` | single-surface passthrough used (and why not) |

Rendering follows the host frame clock, so the loop runs at the host's refresh
rate instead of a fixed 60 Hz. The nested output's `wl_output.mode` is updated
from the host's reported refresh interval (for example 120 Hz), so clients that
derive their animation rate from the output mode also leave 60 fps behind.

`delta_us` is the time since the previous stage of that frame, so each stage's
cost can be averaged directly. `since_commit_us` is measured from the client's
commit, across the thread boundary.

## Running a baseline

The scripts open real windows and measure the host compositor, so they are
opt-in:

```sh
SSD_FRAME_TEST_LATENCY=1 extension/script/latency-check.sh
```

The script runs the same raw Wayland client (`test/client-probe.c`) in three
places and prints p50/p95/p99:

- native: the probe directly on the host compositor;
- SSD: the probe behind `ssd-frame` (`ssd-frame -- client-probe`);
- Xwayland: `test/x11-present-probe.c`, which uses the X11 Present extension
  UST/MSC. It is skipped when the X11 development headers are missing.

Environment knobs:

| variable | effect |
| --- | --- |
| `SSD_FRAME_LATENCY_FRAMES=N` | samples per run (default 300) |
| `SSD_FRAME_TEST_LATENCY_SKIP="native ssd xwayland"` | skip a run |
| `SSD_FRAME_TEST_LATENCY_ART=DIR` | artifact directory |
| `SSD_FRAME_TRACE_LATENCY=1` or `PATH` | compositor stage JSONL |
| `SSD_FRAME_PROBE_LATENCY=N` | client commit→presented JSONL |

`script/latency-report.py` reads either JSONL format and prints the tables. It
can be pointed at a single file:

```sh
python3 extension/test/latency-report.py /tmp/ssd-trace.jsonl
```

## Measured result (1080p, 60 Hz)

One run on the development machine, 180 samples each. Times are milliseconds,
median / p95 / p99.

| path | commit → presented |
| --- | --- |
| native Wayland | 16.98 / 17.23 / 17.75 |
| Xwayland (Present) | 16.47 / 17.06 / 18.52 |
| SSD nested, composited probe (shm) | 42.79 / 50.96 / 61.26 |
| SSD nested, host subsurface (dmabuf) | 15.56 / 16.16 / 32.68 |

Run-to-run variance is a few milliseconds. A frame that is occluded while the
host window is behind another window is not painted by GTK, so a client waiting
on its frame callback stalls until the window is visible again; the max column
of a busy-session run can therefore contain a large outlier (seconds), while
p50/p95 stay in the table's range.

Inside `ssd-frame`, the commit → host after-paint part is 16.50 / 17.48 /
26.27 ms. The render itself is cheap:

| stage | p50 | p95 |
| --- | --- | --- |
| commit → render start | 14.70 | 15.02 |
| nested render | 0.34 | 0.44 |
| export | 0.01 | 0.02 |
| import | 0.02 | 0.02 |
| snapshot | 0.07 | 0.10 |
| after-paint | 0.01 | 0.01 |

The remaining gap was not in the nested compositor: after GTK's after-paint,
the host window is composited and presented roughly one host frame later, so
a windowed SSD frame cost one nested frame plus one host GTK frame. That is
inherent to putting the content into a GtkWidget.

The host-subsurface path (below) removes that frame. With a dmabuf client
(`weston-simple-egl -o`), measured from the trace's real host presentation
timestamps, commit → presented is **15.56 / 16.16 / 32.68 ms** — at parity with
native Wayland and Xwayland, while the same client still runs at 60 fps. The
composited fallback keeps the 42.79 ms number above.

The frame callback is deliberately sent at after-paint, before the real
presentation time is known, so clients are not throttled by presentation
bookkeeping. `wp_presentation` feedback is reported later from GDK's completed
frame timings (or discarded if a newer frame superseded it), which keeps the
reported timestamp honest.

## Fullscreen direct scanout

Windowed Mutter always composites the desktop, so direct scanout can only help
fullscreen content. On fullscreen the frame:

- hides the chrome completely (`FrameChrome::set_fullscreen`), including the
  hidden/float islands that would otherwise appear on pointer hover;
- removes rounded corners and shadows through the `ssd-fullscreen` CSS class
  and forces an opaque black background;
- keeps the content at 1:1 scale.

With a GL/Vulkan GSK renderer, Mutter can then scan out the host buffer and
skip its composition pass. `GSK_RENDERER=cairo` (or a software fallback)
produces shm buffers and cannot be scanned out; the frame logs the renderer
name once when entering fullscreen with a non-GL renderer.

Verify on a real session with a 4K/60 video or a fullscreen GL client:

- `drm_info` (or Mutter's KMS/plane debug output) shows the host buffer on the
  primary plane;
- GPU utilization drops compared with the windowed playback;
- commit → presented does not regress against windowed playback.

There is no automated check for plane composition: the private headless test
shell has no KMS output.

## Host subsurface (client-buffer scanout)

`src/host_content.rs` attaches a single-surface client's dmabuf to a
`wl_subsurface` of the Adw window's own `wl_surface`. The subsurface is
desynchronized, so Mutter composites it in the next frame from our commit and
the content never goes through GSK or GTK's frame-clock commit. GTK keeps
drawing the chrome above it.

- The host display is GDK's existing Wayland connection (a subsurface must be
  on the same connection as its parent). `wayland-client` wraps the foreign
  `wl_display` with its own event queue, dispatched from the frame tick; GDK
  still owns socket reads.
- Client buffers are imported once per client `wl_buffer` through the host
  `zwp_linux_dmabuf_v1` and cached. `wl_buffer.release` from Mutter is
  forwarded to the nested client; a detach releases every still-held direct
  frame so a small client pool cannot stall.
- The content is positioned from the picture widget's surface coordinates
  (including the CSD shadow inset) and the host scale. A `wl_region` empty
  input region keeps pointer input on the frame widgets.
- A frame-clock tick pumps the nested client's queued frame callbacks while the
  subsurface had recent activity, so pacing stays at the host refresh rate;
  `wp_presentation` feedback comes from the host's real presentation events.
- Fallbacks: CSD, alpha, non-1.0 scale, multi-surface/popups, unsupported
  dmabuf formats, hidden/float chrome (the islands are drawn inside the parent
  buffer above the content), or any import failure all use the composited
  `GdkTexture` path. When hidden/float chrome is revealed the frame switches to
  the composited path until it hides again. `SSD_FRAME_SUBSURFACE=0` disables
  the path globally.
- The host normally reaches Mutter through `ssd-decoration-proxy` (`wayland-ssd`). The
  proxy replays the extra `wl_subsurface`, `wp_viewporter` and host `wl_buffer`
  objects correctly; `test-router-route.sh` now runs the frame host through the
  router and asserts that a dmabuf attaches and the route survives. Measured
  through the user's router service the same path stays at 60 fps with a
  commit → presented p50 of 8.9 ms and p95 of 25.6 ms (run-to-run variance).
- The surface keeps `buffer_scale = 1` even on a scale-2 output: the buffer is
  already in fractional physical pixels and `wp_viewport.set_destination`
  maps it back to logical size. Sending a 1.333-scaled buffer on a scale-2
  surface makes Mutter reject it with a protocol error.

A fullscreen raw `xdg_toplevel` on a separate connection (the 8b design) would
remove the parent surface entirely, but input, popups and focus forwarding make
it a larger project; the windowed subsurface already reaches parity.

## Buffer pool

The pool keeps three slots. Two were considered (the renderer only needs a
front and a back buffer), but GDK's release callback can lag the next import by
one frame during resize or while a popup is open, and dropping to two slots
would then stall the compositor instead of dropping a frame. Each slot carries
its own damage state, so rotating between three slots never redraws stale
content.

GSK does not add an offscreen pass for opaque SSD content: the content is one
`GskTextureScaleNode` over an opaque background, with no shadow, blur or
rounded corner on the content widget. The islands' shadows only affect the
small chrome overlays, not the client buffer.
