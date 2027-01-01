# Test architecture and contracts

The test suite keeps **shell** as the process/environment orchestrator and
**GJS** as the pure-logic layer. Shell tests own a private headless GNOME
Shell, its D-Bus session, runtime directory and Wayland socket; they never
touch the running desktop.

```text
tests/
  run-tests.sh             # unified entry: --fast / --integration / --case / --list
  lib/
    harness.sh             # check/check_eq/skip/die, waits, summary
    shell-fixture.sh       # private Shell lifecycle, theme fixture, state dirs
    hook.sh                # D-Bus hook calls and field waits
    process.sh             # spawn_bg/spawn_group registration and cleanup
    hook-query.py          # GVariant/JSON parsing and field queries
    check-shot.gjs         # screenshot pixel helper for shot_check
    set-monitor-layout.gjs # Mutter DisplayConfig monitor layout helper
    set-monitor-scale.gjs  # Mutter DisplayConfig fractional-scale helper
  cases/
    theme.sh
    chrome-modes.sh
    tile-modes.sh
    input-geometry.sh
    fullscreen.sh
    lock-screen.sh
    proxy-systemd.sh
    topstrip-input.sh
    monitors.sh
    scale.sh
    hotplug.sh
    rtl.sh
    xwayland.sh
    x11-cursor.sh
    x11-proxy-visual.sh
    x11-csd-visual.sh
  smoke-test.sh            # thin --list / --case dispatcher for cases/
  build-x11-probe.sh       # build the deterministic X11 test clients
  check-*.sh
  test-*.gjs
.github/workflows/scripts/
  headless.sh              # CI/local podman runner for integration suites
  headless.Containerfile   # isolated Ubuntu + headless GNOME Shell image
```

## Running tests

```sh
tests/run-tests.sh --fast          # PR gate: pure logic, installer, syntax, shellcheck, Python
tests/run-tests.sh --integration   # headless Shell suites + latency (inside podman in CI)
tests/run-tests.sh --integration --include-perf
tests/run-tests.sh --list
tests/run-tests.sh --case theme    # one smoke case
tests/smoke-test.sh --list
tests/smoke-test.sh --case chrome-modes --name my-debug-shell
tests/smoke-test.sh --devkit --case theme   # nested/devkit Shell on the current display
tests/run-test-shell.sh --name x11 --x11   # private GNOME 46-48 Shell on Xvfb
```

`--fast` runs `test-geometry.gjs`, `test-contracts.gjs`,
`test-state-key.gjs`, `test-modes.gjs`, `test-compat.gjs` (including analytic
control-paint fallback checks for themed fills, pill radii, padding/image
margins, image art/borders/shadows, image-fill dimensions, and explicit
transparent colors),
`check-boundaries.sh`, `check-colors.gjs`,
`check-install.sh`, `bash -n` on all shell scripts, `shellcheck -x -S warning`
(when installed) and `python3 -m compileall tests`.
It needs no GNOME Shell or display.

`--integration` runs `smoke-test.sh` (all cases) and `latency-check.sh`;
`perf-check.sh` runs when `--include-perf` or `RUN_PERF=1` is set.
The fractional-scale fixture enables Mutter's `scale-monitor-framebuffer`
experimental feature in its private dconf database before starting GNOME
Shell on Mutter 46-49. Mutter 50+ expose fractional monitor scales by default
and removed the key, so the fixture starts without it there.

`--case NAME` dispatches through `smoke-test.sh`, which runs one (or a
comma-separated list of) `tests/cases/<name>.sh` in a fresh process. A failed
case does not stop the remaining cases. `--devkit` passes `--devkit` to every
private shell started by a case (nested/devkit shell on the current display);
the default is the headless private Shell.

CI verifies the test contracts by running the tests themselves: `test-fast`
on every push/PR and `integration` in the isolated podman environment on
nightly/manual runs and pushes to `main`. There is deliberately no checked-in
golden snapshot of check labels: tests evolve by adding sections and checks,
so a static label file would need constant regeneration and would conflict
with normal coverage changes. When a refactor needs an audit trail, compare
the run's `^   (ok|FAIL|skip) ` lines against the base revision in a one-off
job or PR artifact instead of committing a snapshot.

## CI layers

- **fast** (`test-fast` job, every push/PR): `tests/run-tests.sh --fast`.
- **integration** (`integration` job, PRs, nightly `schedule`,
  `workflow_dispatch` and pushes to `main`): reuses the static musl proxy
  artifact from `musl-release` and runs the headless suites inside an
  isolated GNOME Shell container. Nightly/manual runs also pass
  `--include-perf`; artifacts are uploaded on failure.
- **Rust build jobs** remain independent of the test-suite jobs except that
  `integration` consumes the `x86_64-unknown-linux-musl` proxy artifact.

## Harness contract (`tests/lib/harness.sh`)

Source it before any check. It sets `LIB_DIR`, `HERE` (tests/) and `ROOT`
(repository root) and initializes `CHECKS`, `FAILURES`, `SKIPS`.

| Helper | Contract |
| --- | --- |
| `die MSG...` | Print `!! MSG` to stderr and exit 2 (bad usage/setup). |
| `require_tool TOOL...` | Exit 2 when a required executable is missing. |
| `check LABEL OK [DETAIL]` | Historical 1/0 check; output is exactly `   ok   LABEL` / `   FAIL LABEL (DETAIL)`. |
| `check LABEL ACTUAL EXPECTED [DETAIL]` | Value form (same helper); failure prints expected, actual and optional detail. `check_eq` is a readable alias. |
| `skip LABEL [DETAIL]` | Record a skip (`STRICT=1` turns it into a failure). |
| `wait_until TIMEOUT LABEL CMD...` | Poll CMD (0.1 s interval) until it succeeds or TIMEOUT seconds pass; timeout reports the last captured output. |
| `wait_log_since LOG MARK PATTERN [TIMEOUT]` | Wait for an ERE in lines appended after line MARK (`0` = whole log); timeout prints the newest log line. |
| `wait_log_contains LOG PATTERN [TIMEOUT]` | `wait_log_since` from line 0. |
| `shot_check MODE PNG ARGS...` | Screenshot helper via `lib/check-shot.gjs`: `pixel`/`avoid <png> x y r g b tol`, `same`/`different <png> x1 y1 x2 y2 tol`, `text <png> x y w h bx by tol min`, and `flat <png> x y w h bx by tol max`. `text`/`flat` count pixels differing from the sampled `(bx, by)` background by more than `tol`. |
| `finish_checks [STATE]` | Print `== N checks, M failed ==` (and state dir) and return non-zero on failure. |

Polished tests use `wait_until`/`wait_field`/`wait_log_since` for observable
state instead of `seq` polling. The remaining fixed `sleep`s are gesture or
animation settle delays with no observable predicate; document any new one
with the reason.

## Process contract (`tests/lib/process.sh`)

| Helper | Contract |
| --- | --- |
| `spawn_group CMD...` | Start CMD with `setsid` in its own process group and register it for cleanup; pid is in `SPAWNED_PID`. |
| `spawn_bg CMD...` | Start CMD in the background (no new session) and register it; pid is in `SPAWNED_PID`. |
| `track_pid PID [MODE]` | Register an already-running external pid (`proc` default or `group`) for cleanup. |
| `stop_spawned PID` | Stop one registered child/group and forget it. |
| `cleanup_spawned` | Stop every registered child; called by the fixture EXIT/INT/TERM/HUP trap. |
| `x11_helper_pids` | Print one pid per line for live X11 decoration helper processes owned by the current private Shell runtime (narrowed by `SSD_FRAME_TEST_ID` when set); disabled or restarted helpers and one-shot `--x11-restore` are excluded. |
| `x11_helper_pid` | Print the first pid from `x11_helper_pids`, if any. |
| `proxy_pid [DISPLAY]` | Print the pid of the proxy listening on DISPLAY in `$XDG_RUNTIME_DIR`, if any. |

Use named variables (`PHOTO_PROXY_PID`, `CSD_W2W_PID`, ...) or the returned
`$SPAWNED_PID`; do not add numbered `PROBE2_PID`-style globals and do not
hand-roll a second `stop_all` list.

## Private Shell fixture (`tests/lib/shell-fixture.sh`)

`fixture_init PREFIX` initializes paths (`HERE`, `ROOT`, `RUN_SHELL`,
`PROBE`, `CLIENT`, `X11_PROBE`, `X11_POINTER`, `EXT_UUID`, `HOOK`,
`HOOK_PATH`), shell-version constants (`SHELL_MAJOR`,
`HAS_EXTERNAL_CONSTRAINT`, `ADW_DEFAULT_RADIUS`,
`ADW_DEFAULT_LAYERS`, `ADW_SHADE_PATTERN`, `CSD_SHADOW_LAYERS`), captures the
caller's display environment into `BASE_ENV`, selects the state dir and
installs the cleanup trap. `SSD_FRAME_TEST_NAME` / `SSD_FRAME_TEST_SIZE` are
honored.

- `fixture_use_name NAME [SUFFIX]` selects `NAME`, `STATE`, `LOG`,
  `PROBE_LOG`; suffix state paths are used for secondary shells (`-noext`,
  `-late`, `-disable`).
- `fixture_state_path NAME [SUFFIX]` computes the path without changing
  globals.
- `fixture_build` builds (or validates `SSD_DECORATION_BIN` for) the proxy and
  validates the GJS GTK test client.
- `fixture_build_x11_probe` builds `target/probe/x11-probe` and
  `target/probe/x11-pointer` through `tests/build-x11-probe.sh` or validates
  executable probe paths; required by the `xwayland`, `x11-cursor`,
  `x11-proxy-visual` and `x11-csd-visual` cases.
- `fixture_write_theme` writes the shared `gtk-4.0/{gtk,palette}.css` fixture
  and copies libadwaita to `$STATE/libadwaita.css` (`ADW_CSS`).
- `fixture_start_shell` starts one registered private shell. Options:
  `--name --state --size --monitors --hook --extension UUID --extension-src DIR
  --extension-disabled --adwaita-css FILE --revalidate SECONDS --proxy-bin PATH
  --base-env`. `fixture_source_env [STATE]` sources its `env.sh`.
- `fixture_stop_shell [NAME]` stops one shell; `fixture_cleanup` (trap) stops
  all registered shells and spawned children.
- `fixture_wait_extension [LOG] [PREFIX]` waits for `[window-tweaks] enabled`
  and prints the recent log on failure.
- `fixture_prepare_theme_shell` = build + theme fixture + primary shell with
  hooks/extension + source env + export the common probe test env.
- `fixture_launch_main_probe` starts the main GJS GTK client through the proxy.
- `fixture_wait_main_ready` waits for `probe-default`, decorated log, moves it
  to `100,200`, warms up/paints and parks the pointer away.

Cases only declare the shell they need (monitors, extension, disabled state,
size); the fixture owns process lifecycle and environment isolation. After
sourcing `env.sh`, `fixture_source_env` sets `PROXY_DISPLAY`; test clients
connect directly to that extension-managed proxy socket (passing
`WAYLAND_DISPLAY="$PROXY_DISPLAY"`) rather than wrapping themselves in a second
proxy. The upstream/socket-activation case keeps its explicit external-proxy
checks and branches on `SHELL_MAJOR` for the 46–48 inherited channel versus
49+ native tags. The `xwayland` case runs on GNOME Shell 46–51: on 46–48 it
uses the X11 helper's socket tag channel and exact client-XID matching, while
49–51 use the native `_NET_WM_WINDOW_TAG` property. It also covers
`win.xwindow` XID exposure, same-PID XID isolation, title and WM_CLASS frame
continuity, X11 move handling, helper lifecycle and
crash/restore recovery, live and one-shot hint preservation, dialog gating
and rescan, stale-tag grace handling, pending restore retry blocking helper
startup with an injected failing `--x11-restore`, and eligibility edges. The
`x11-cursor` case starts a private pure X11 Shell with Xvfb on GNOME Shell
46-48 and skips on 49+, where no X11 session is available; it hovers a resize
handle with a real X11 pointer warp, checks the hovered handle's temporary
stage-input tracking and XFixes cursor image before pressing, then covers
leave and focus-loss cleanup. The `x11-shape` case checks the proxy title-text
protocol: rendered title pixels inside the title rect and clear of controls,
runtime title renames, backdrop dimming, `show-title` toggles, and compact
border mode hiding the title while keeping the strip flat. It also verifies
proxy titlebar button metadata/rects, hidden but live St controls, proxy button
paint in a screenshot, hover/press state updates including press-drag-off and
release-outside, the padded-hover per-button St fallback (verified by mask,
opacity and pixel), pointer-gating denials for an overlapping higher window,
Shell UI above the client, the overview and an off-workspace window, St button
restoration on render failure, and compact/sliding full-Shell fallback. Its
pointer assertions prime the virtual pointer first because the first absolute
motion after device creation can lose an axis. Its screenshot
pixel checks require at least one usable system font; the headless container
image installs `fonts-dejavu-core` for this, and the Rust title tests skip
their glyph pixel assertion with a message when cosmic-text finds no matching
font. It also injects a kind-2 decoration failure through the test hook and
checks that stale proxy textures are dropped, the Shell/St fallbacks return,
and a later successful render reactivates the proxy. The `x11-proxy-visual`
case captures an X11 SSD probe window with proxy GPU decoration and proxy
titlebar background active, then checks the themed titlebar fill, rounded top
corners, 1 px bottom separator and outside shadow at geometry-derived pixels.
The `x11-csd-visual` case checks an undecorated X11 window with
_GTK_FRAME_EXTENTS: no Meta.WindowActor ClutterEffect, the CSD rounder's
cross ShapeBounding mask excludes whole corner squares while EGL-clipped
proxy textures restore client pixels inside the rounded shape and antialias
the curved edge, the helper's ShapeInput excludes rounded corner pixels while
keeping straight edges clickable and backs up the original input shape, and
the proxy chrome paints the fixture shadow outside the rounded frame edge.

## Hook API (`tests/lib/hook.sh` and `tests/shell/testHook.js`)

The test extension is active only when `SSD_FRAME_TEST_HOOK=1`. It exports
`org.gnome.Shell.Extensions.SsdFrame.Test` at
`/org/gnome/Shell/Extensions/SsdFrame/Test`.

Shell helpers:

- `info` returns the decoded GetInfo JSON.
- `field EXPR` evaluates a Python expression over the decoded document `d`.
  The expression is passed as one argv item to `tests/lib/hook-query.py` and
  evaluated in a namespace where `d` is global; it is never pasted into
  generated Python source. `hook-query.py` parses the GVariant reply once.
- `getenv NAME` returns an environment variable from the Shell process.
- `call METHOD ARGS...` invokes any hook method and discards its reply.
- `click_dialog BUTTON` clicks a confirmation dialog button and returns 0 if
  the reply contains `true`.
- `wait_field VAR TIMEOUT EXPR EXPECTED`, `wait_field_ge VAR TIMEOUT EXPR MIN`
  and `wait_field_nonempty VAR TIMEOUT EXPR` poll `field` and report the last
  observed value on timeout.

Hook methods (as declared in `tests/shell/testHook.js`):

- state/query: `GetInfo`, `GetEnv`
- input: `PointerMove`, `PointerClick`, `PointerButton`, `Scroll`, `Key`,
  `KeyCombo`, `DragWindow`
- window/menu/dialog: `Focus`, `FailDecoration`, `WindowClose`, `WindowMove`, `SetMinimized`,
  `SetMaximized`, `SetMaximizeFlags`, `SetFullscreen`, `ShowWindowMenu`,
  `ActivateWindowMenuItem`, `ActivateMenu`, `ClickDialogButton`
- compositor: `Warmup`, `SwitchWorkspace`, `SetOverview`, `SetLocked`,
  `SetTextDirection`
- capture/probes: `CaptureStage`, `CaptureWindow`, `StartFrameProbe`,
  `StopFrameProbe`, `StartAlignmentProbe`, `StopAlignmentProbe`,
  `StartFrameIdentityProbe`, `StopFrameIdentityProbe`
- process launch: `Spawn COMMAND`

Common query examples:

```sh
field 'len(d["windows"])'
field 'next((f.get("titlebar_height") for f in d["frames"] if f["title"] == "probe-default"), 0)'
frame_field='next((f["buttons"] for f in d["frames"] if f["title"] == "probe-default"), [])'
wait_field WINDOWS 10 'len(d["windows"])' 1
```

## Fixtures, environment and artifacts

Default state/artifact root:

```text
${TMPDIR:-/tmp}/ssd-frame-test-$(id -u)-<shell-name>[-noext|-late|-disable]
```

Each case/shell keeps `env.sh`, `shell.log`, `probe*.log`, screenshots
(`*.png`), UI screenshots and temporary files there. `SSD_FRAME_TEST_STATE`
overrides the primary state path; secondary shells append their suffix.
`run-tests.sh --integration` runs tests in the host environment; in CI
`.github/workflows/scripts/headless.sh` mounts the artifact directory at `/artifacts` and
sets `TMPDIR=/artifacts`, then prints `artifacts: <host-dir>` on failure for
upload.

Environment variables used by the tests:

| Variable | Meaning |
| --- | --- |
| `SSD_FRAME_DEBUG=1` | Enable extension debug logs asserted by smoke/perf checks (default 1 in tests). |
| `SSD_FRAME_TEST_NAME` | Private shell name (must be unique per concurrent run). |
| `SSD_FRAME_TEST_SIZE` | Virtual monitor size (default `1280x800`). |
| `SSD_FRAME_TEST_STATE` | Override the state directory. |
| `SSD_DECORATION_BIN` | Use an existing proxy binary instead of building/copying. |
| `SSD_FRAME_TEST_CLIENT` | Use an existing test client executable (default: `tests/clients/test-client.gjs`). |
| `SSD_FRAME_TEST_X11_PROBE` | Use an existing X11 probe executable instead of building `target/probe/x11-probe` (`tests/build-x11-probe.sh`). |
| `SSD_FRAME_TEST_X11_POINTER` | Use an existing X11 pointer/cursor helper instead of building `target/probe/x11-pointer` (`tests/build-x11-probe.sh`). |
| `CARGO`, `CC` | Build tool overrides. |
| `TMPDIR` | Parent directory for default state/artifact directories. |
| `SSD_FRAME_TEST_HOOK=1` | Enable the test hook extension. |
| `SSD_FRAME_TEST_EXTRA_EXTENSION`, `..._SRC`, `..._DISABLED` | Install/enable (or leave disabled) the extension under test in the private Shell. |
| `SSD_FRAME_TEST_EXTRA_MONITORS` | Space-separated extra virtual monitors (e.g. `1280x800`). |
| `SSD_FRAME_TEST_ADWAITA_CSS` | Path to the libadwaita stylesheet copy the probe should read. |
| `SSD_FRAME_SESSION_DISPLAY` | Proxy display name exposed by `run-test-shell.sh` (`wayland-ssd` by default); clients connect to it via `PROXY_DISPLAY`. |
| `SSD_FRAME_TAG_FD` | Inherited tag-channel socket passed by the extension to the Wayland proxy on every Shell (tags on 46–48, client-PID metadata on 49+) and to the X11 helper on GNOME Shell 46–48. |
| `SSD_FRAME_CONTROL_FD` | Inherited X11 helper control socket (descriptor 4) carrying `shape`, `bounds` and `decor` requests, including optional titlebar background and title-text tokens. |
| `SSD_FRAME_TEST_REVALIDATE_SECONDS` | Poll interval used by compatibility paths. |
| `SSD_DECORATION_TEST_*` | Test client fixture controls (see `tests/clients/test-client.gjs`): `SINGLE`, `STAY`, `CSD_ONLY`, `CSD_CHILD`, `SSD_CHILD`, `DIALOG`, `PHOTO`, `SIDEBAR=ltr|rtl`, `SQUARE`, `CORNER`, `NAME`, `WIDTH`, `HEIGHT`, `RECOLOR_FILE`, `MAXIMIZE`, `RESTORE`, `RENAME`, `HOLD`, `MENU`, `MENU_OPEN`. |

## Adding a scenario or check

1. Decide the layer. Pure logic belongs in a `test-*.gjs`/`check-*.gjs`
   script and `--fast`; anything needing a live Shell or compositor belongs
   in a shell smoke script or case.
2. Add the scenario to an existing case when it shares that case's fixture
   state or regression context; add a new `tests/cases/<name>.sh` only when
   it has independent preconditions. Register it in `CASES` and
   `case_description` in `tests/smoke-test.sh` and list it in docs.
3. Follow the file header contract: target/behaviors, preconditions, args and
   environment, artifact locations, exit status. Add a scenario header comment
   for non-obvious behavior and comment only thresholds/version differences
   next to the assertion.
4. Source `harness.sh`, `process.sh`, `hook.sh`, `shell-fixture.sh`; call
   `fixture_init`, declare shell needs, use `fixture_source_env`, and launch
   probes/clients with `spawn_group`/`spawn_bg`.
5. Use `wait_until`, `wait_field*` or `wait_log*` instead of `seq` polling;
   use `check`/`check_eq` and end with `finish_checks "$STATE"`.
6. Run the case with `tests/run-tests.sh --case <name>` and then the relevant
   `--fast` / `--integration` pass; update the case documentation when the
   scenario contract or environment requirements change.

## Headless podman environment

The integration CI matrix tests GNOME Shell 46 on Ubuntu 24.04, 47 on Ubuntu
24.10 (old-releases), 48 on Debian 13, 49 on Ubuntu 25.10, 50 on Ubuntu 26.04
and 51 on Ubuntu 26.10. Each image includes the Shell headless runtime,
GJS/GI bindings including GTK4/Adw, Wayland protocol tools, Python and git;
CI builds them with `--build-arg INSTALL_RUST=0` because the
`musl-release` job builds the static `x86_64-unknown-linux-musl` proxy once and
the integration job downloads and mounts that binary instead of compiling it
in every Shell image. Local runs without `HEADLESS_PROXY_BIN` still build the
proxy inside the container and therefore need the default Rust install
(`INSTALL_RUST=1`). Per-row `apt-mirror` values pass
`HEADLESS_APT_MIRROR` for end-of-life Ubuntu suites that moved to
old-releases.
`.github/workflows/scripts/headless.sh` builds the image when missing, mounts the checkout
read-only and the artifact directory, copies the checkout inside the
container, starts the system D-Bus and runs the requested command. It never
writes to the host checkout. Pass `--proxy-bin PATH` or set
`HEADLESS_PROXY_BIN` to mount an existing proxy binary read-only at
`/work/ssd-decoration-proxy` and export `SSD_DECORATION_BIN` to the tests
inside the container. For local builds, `HEADLESS_APT_MIRROR` and
`HEADLESS_RUST_MIRROR` override the Ubuntu and rustup mirrors;
`HEADLESS_BUILD_ARGS` passes extra `podman build` arguments.
