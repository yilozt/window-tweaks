# Development and tests

Tests run against a private headless GNOME Shell with its own D-Bus session,
runtime directory and Wayland socket. They never touch the running desktop.
Test output, screenshots, Shell logs and proxy logs stay under
`${TMPDIR:-/tmp}/ssd-frame-test-$(id -u)-<name>/`.

## Layout

- `extension/` holds only the production extension: entry points, `lib/`
  (including the runtime style probe under `lib/probe/`), schema and
  stylesheet.
- `scripts/install.sh` installs or uninstalls the extension and bundled proxy.
- `tests/` holds the test runners, shared test libraries under `tests/lib/`,
  scenario cases under `tests/cases/`, the private test-shell harness, checks
  and test clients. `tests/clients/` carries the GTK4/GJS test windows,
  top-strip probe and X11 probe; the libadwaita stylesheet probe is
  `extension/lib/probe/adw-probe.js`.
  `.github/workflows/scripts/` contains the isolated headless integration
  environment used by CI.
  See [`testing.md`](testing.md) for the test architecture, hook API,
  fixtures, environment variables, artifact locations and the guide to adding
  scenarios.

## Test scripts

| Entry point | Purpose |
| --- | --- |
| `tests/run-tests.sh` | unified `--fast` / `--integration` / `--case NAME` / `--list` entry |
| `tests/smoke-test.sh` | `--list` / `--case NAME` dispatcher for `tests/cases/*` |
| `tests/check-colors.gjs` | colour palette and strip classification |
| `tests/check-style.gjs` | libadwaita and `gtk.css` parsing |
| `tests/check-prefs.gjs` | preferences window and previews |
| `tests/lib/check-shot.gjs` | stage screenshot pixel checks |
| `tests/test-geometry.gjs` | pure geometry decisions |
| `tests/test-contracts.gjs` | pure feature service, X11 dialog gating, exact client-XID matching and incremental entry indexing, built-in Steam rule/map detection, theme state and disable-handoff contracts |
| `tests/test-state-key.gjs` | pure cache-key and snapshot comparison helpers |
| `tests/test-modes.gjs` | mode contract and registry |
| `tests/test-compat.gjs` | GNOME Shell 46–51 compatibility helpers, capability boundaries, shader declarations, tag-channel cache and matching |
| `tests/check-boundaries.sh` | layer and contract boundaries (compat, prefs and pure tests, Frame facade, feature queries/services, decoration surface placement) |
| `tests/latency-check.sh` | native vs proxy presentation latency |
| `tests/perf-check.sh` | A/B extension overhead (cascade, CPU/wakeups, GPU/VRAM, drag/overview frames, scanout eligibility) |
| `tests/check-install.sh` | user and system installer layouts |
| `tests/check-session.sh` | installed extension, marker, sockets and route in a live session |
| `.github/workflows/scripts/headless.sh` | run the headless integration suites in the isolated podman image |

Run tests from the repository root:

```sh
tests/run-tests.sh --fast
tests/run-tests.sh --integration
tests/run-tests.sh --list
tests/run-tests.sh --case theme
tests/check-colors.gjs
gjs -m tests/test-geometry.gjs
```

`smoke-test.sh` cases are `theme`, `chrome-modes`, `tile-modes`,
`input-geometry`, `fullscreen`, `lock-screen`, `proxy-systemd`,
`topstrip-input`, `monitors`, `scale`, `hotplug`, `rtl` and `xwayland`
(X11/XWayland decoration takeover on GNOME Shell 46–51, `win.xwindow` XID
exposure and same-PID XID isolation, title/WM_CLASS frame continuity, X11 move
handling, helper lifecycle, live and one-shot hint
preservation, pending restore retries, dialogs, skip/override and size
limits); each owns its private Shell state directory and cleans up its
processes through the shared fixture.
`--case NAME` runs one case, `--list` prints descriptions.
See [`testing.md`](testing.md) for the library contracts, hook D-Bus API,
environment variables, artifact layout and adding-scenario guide.

## Headless Shell

`tests/run-test-shell.sh` starts a private headless Shell for the
tests. `tests/shell/` is a small test extension providing input and
screenshot hooks. The decoration proxy is started around a bundled GTK client,
so the smoke test covers the real proxy tag, the Shell frame path and the
window state transitions.

`tests/latency-check.sh` uses the same private Shell and probes
presentation latency directly and through the proxy. See
[`latency.md`](latency.md).

## Debug state

The test shell reads live frame state through one debug entry:

- frame actors carry `actor._debug` with the view, window, frame, chrome,
  resize layer and fullscreen state;
- `Frame.debugState()` returns geometry and partition snapshots;
- chrome and clone-source actors carry `_debug` with their chrome or clone
  group fields.

Avoid ad-hoc `actor._ssd*` test hooks. Runtime code uses public Shell, Meta
and St APIs; the only private Shell hooks are the documented single
window-menu patch, the Fullscreen to Window panel-visibility patch and the
debug fields above.

Diagnostic logging is off by default. Enable **Debug logging** in the
preferences window (the `debug-logging` GSettings key) to write the extension's
layout, mode, colour-sampling and proxy event logs to the system journal. The
private smoke, latency and performance test scripts export
`SSD_FRAME_DEBUG=1` to keep the log assertions and baseline comparison
unchanged; tests that do not need those logs leave it off.

## Manual real-session checks

Some behavior needs real hardware or a live session:

- open a 4K video fullscreen: the frame must disappear and playback should
  keep direct scanout and stay smooth;
- move a window across monitors at fractional scales: the titlebar, reserved
  strip and compact border keep their logical dimensions while Mutter scales
  them into framebuffer pixels; scale-sensitive effects and sampling follow
  the monitor;
- force an RTL locale: controls move to the left and sidebar sampling mirrors;
- unplug and re-plug a monitor with a decorated window on it: the frame follows
  without Mutter warnings;
- verify the extension permissions and route with `check-session.sh` in the
  live session.
