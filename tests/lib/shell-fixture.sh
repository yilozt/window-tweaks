# shellcheck shell=bash
# shellcheck disable=SC2034  # fixture globals are read by case scripts
# Private GNOME Shell fixture: paths, environment isolation, theme fixture,
# shell lifecycle, state directories and artifact locations.
#
# Contracts:
#   * fixture_init PREFIX initializes paths, shell version capabilities, the
#     caller environment snapshot and the EXIT/INT/TERM/HUP cleanup trap.
#   * fixture_use_name NAME [SUFFIX] selects NAME/STATE/LOG/PROBE_LOG. SUFFIX
#     appends to the state path for secondary shells (+ "-noext", "-late", ...).
#   * fixture_build_x11_probe builds target/probe/x11-probe through
#     tests/build-x11-probe.sh (or validates SSD_FRAME_TEST_X11_PROBE).
#   * fixture_start_shell ... starts one private shell through
#     run-test-shell.sh with only the requested features. Started shell names
#     are registered and stopped by fixture_cleanup.
#   * Artifacts (shell.log, probe.log, env.sh, screenshots) stay under STATE,
#     i.e. ${TMPDIR:-/tmp}/ssd-frame-test-$(id -u)-<name>[/-suffix] unless
#     SSD_FRAME_TEST_STATE overrides the directory.
#
# Globals:
#   BASE_ENV/NAME/SIZE/STATE/LOG/PROBE_LOG/ADW_CSS/EXT_UUID/HOOK/HOOK_PATH
#   PROBE/CLIENT/X11_PROBE/RUN_SHELL/PROXY_OVERRIDE and the version constants.

fixture_detect_shell() {
    SHELL_VERSION=$(gnome-shell --version 2>/dev/null | awk '{print $NF}')
    SHELL_MAJOR=${SHELL_VERSION%%.*}
    case "$SHELL_MAJOR" in
        ''|*[!0-9]*) SHELL_MAJOR=0 ;;
    esac
    HAS_EXTERNAL_CONSTRAINT=0
    # The constraint rectangle setter is in Shell 51+; 50's GI binding exposes
    # ExternalConstraintInfo.new_rect as a read-only boxed copy.
    [ "$SHELL_MAJOR" -ge 51 ] && HAS_EXTERNAL_CONSTRAINT=1
    if [ "$SHELL_MAJOR" -le 47 ]; then
        ADW_DEFAULT_RADIUS=12
        ADW_DEFAULT_LAYERS=5
    elif [ "$SHELL_MAJOR" -eq 48 ]; then
        ADW_DEFAULT_RADIUS=15
        ADW_DEFAULT_LAYERS=5
    else
        ADW_DEFAULT_RADIUS=15
        ADW_DEFAULT_LAYERS=3
    fi
    if [ "$SHELL_MAJOR" -le 46 ]; then
        ADW_SHADE_PATTERN='0\.06|0\.18'
    else
        ADW_SHADE_PATTERN='0\.12|0\.36'
    fi
    CSD_SHADOW_LAYERS=$ADW_DEFAULT_LAYERS
    if [ "$SHELL_MAJOR" -le 48 ]; then
        CSD_SHADOW_LAYERS=$((CSD_SHADOW_LAYERS - 1))
    fi
}

fixture_capture_base_env() {
    # The test sources each private shell's env.sh to talk to its bus and
    # display. Keep the caller's display environment so secondary private
    # shells (and the D-Bus services they activate) do not inherit a stale
    # DISPLAY/XAUTHORITY or runtime dir from an earlier, already stopped shell.
    BASE_UNSET=()
    BASE_SET=()
    local base_var base_val
    for base_var in DISPLAY XAUTHORITY WAYLAND_DISPLAY XDG_RUNTIME_DIR \
        DBUS_SESSION_BUS_ADDRESS GSETTINGS_SCHEMA_DIR; do
        if base_val=$(printenv "$base_var"); then
            BASE_SET+=("$base_var=$base_val")
        else
            BASE_UNSET+=(-u "$base_var")
        fi
    done
    BASE_ENV=("${BASE_UNSET[@]}" "${BASE_SET[@]}")
}

fixture_state_path() {
    local name=$1 suffix=${2:-}
    local path
    if [ -n "${SSD_FRAME_TEST_STATE:-}" ]; then
        if [ -n "$suffix" ]; then
            path=${SSD_FRAME_TEST_STATE}-$suffix
        else
            path=${SSD_FRAME_TEST_STATE}
        fi
    else
        path=${TMPDIR:-/tmp}/ssd-frame-test-$(id -u)-$name
        if [ -n "$suffix" ]; then
            path=$path-$suffix
        fi
    fi
    case "$path" in
        /*) ;;
        *) path=$PWD/$path ;;
    esac
    printf '%s\n' "$path"
}

fixture_use_name() {
    NAME=$1
    local suffix=${2:-}
    local base=$NAME
    if [ -n "$suffix" ]; then
        base=${PRIMARY_NAME:-$NAME}
    fi
    STATE=$(fixture_state_path "$base" "$suffix")
    LOG=$STATE/shell.log
    PROBE_LOG=$STATE/probe.log
}

fixture_cleanup() {
    local entry shell_name shell_state
    cleanup_spawned
    for entry in "${FIXTURE_SHELLS[@]}"; do
        [ -n "$entry" ] || continue
        shell_name=${entry%%|*}
        shell_state=${entry#*|}
        env "SSD_FRAME_TEST_STATE=$shell_state" \
            "$RUN_SHELL" --name "$shell_name" --stop >/dev/null 2>&1 || true
    done
    FIXTURE_SHELLS=()
}

fixture_init() {
    local prefix=$1
    RUN_SHELL=$ROOT/tests/run-test-shell.sh
    PROXY_OVERRIDE=${SSD_DECORATION_BIN:-}
    PROBE=${PROXY_OVERRIDE:-$ROOT/target/debug/ssd-decoration-proxy}
    CLIENT=${SSD_FRAME_TEST_CLIENT:-$ROOT/tests/clients/test-client.gjs}
    X11_PROBE=${SSD_FRAME_TEST_X11_PROBE:-$ROOT/target/probe/x11-probe}
    X11_POINTER=${SSD_FRAME_TEST_X11_POINTER:-$ROOT/target/probe/x11-pointer}
    EXT_UUID=window-tweaks@yilozt
    HOOK=org.gnome.Shell.Extensions.SsdFrame.Test
    HOOK_PATH=/org/gnome/Shell/Extensions/SsdFrame/Test
    SIZE=${SSD_FRAME_TEST_SIZE:-1280x800}
    NAME=${SSD_FRAME_TEST_NAME:-$prefix-$$}
    FIXTURE_SHELLS=()
    SHELL_MODE_ARGS=()
    [ "${SSD_FRAME_TEST_DEVKIT:-0}" = 1 ] && SHELL_MODE_ARGS=(--devkit)
    PRIMARY_NAME=$NAME
    fixture_detect_shell
    fixture_capture_base_env
    fixture_use_name "$NAME"
    trap fixture_cleanup EXIT INT TERM HUP
}

fixture_build_proxy() {
    CARGO=${CARGO:-cargo}
    if [ -n "$PROXY_OVERRIDE" ]; then
        [ -x "$PROBE" ] || die "SSD_DECORATION_BIN is not executable: $PROBE"
    else
        "$CARGO" build -p ssd-decoration-proxy >/dev/null ||
            die "could not build ssd-decoration-proxy"
    fi
}

fixture_build_client() {
    [ -x "$CLIENT" ] || die "test client is not executable: $CLIENT"
}

fixture_build() {
    fixture_build_proxy
    fixture_build_client
}

 fixture_build_x11_probe() {
     if [ -n "${SSD_FRAME_TEST_X11_PROBE:-}" ] && [ -x "$X11_POINTER" ]; then
         [ -x "$X11_PROBE" ] ||
             die "SSD_FRAME_TEST_X11_PROBE is not executable: $X11_PROBE"
     else
         "$ROOT/tests/build-x11-probe.sh" >/dev/null ||
             die "could not build the X11 probes"
     fi
     [ -x "$X11_PROBE" ] ||
         die "X11 probe is not executable: $X11_PROBE"
     [ -x "$X11_POINTER" ] ||
         die "X11 pointer helper is not executable: $X11_POINTER"
 }

# fixture_write_theme
# Writes the user gtk.css fixture (imported palette, dark block, nested
# at-rules, controls art) and copies the installed libadwaita sheet to ADW_CSS
# so tests can exercise the watch-and-reload paths.
fixture_write_theme() {
    ADW_CSS=$STATE/libadwaita.css
    mkdir -p "$STATE/config/gtk-4.0" || die "cannot create $STATE/config"
    cat > "$STATE/config/gtk-4.0/palette.css" <<'CSS'
@define-color window_bg_color #1b1b1b;
@define-color accent_bg_color #123456;
CSS
    # The fixture exercises the parts of a theme file a user can have: an
    # imported palette, named and variable colours, a shadow built from a
    # variable, and a dark block that must not tint a light session.
    cat > "$STATE/config/gtk-4.0/gtk.css" <<'CSS'
@import "palette.css";
@define-color window_fg_color white;
@define-color headerbar_bg_color #7a1f1f;
@define-color headerbar_fg_color white;
@media (prefers-color-scheme: dark) {
    @define-color headerbar_bg_color #202020;
}
/* GTK nests rules inside at-rules; a block reader that stops at the first }
   would lose every rule after these and drop the radius and control art. */
@media (prefers-color-scheme: dark) {
    :root { --ssd-nested-probe: 1; }
}
@keyframes ssd-nested-probe {
    from { opacity: 0; }
    to { opacity: 1; }
}
:root {
    --ssd-radius: 20px;
    --window-radius: var(--ssd-radius);
    --ssd-shadow: 0 0 0 2px #00ff00;
}
window.csd { border-radius: 4px 6px 16px 20px; box-shadow: var(--ssd-shadow); }
window.csd:backdrop { box-shadow: 0 0 0 3px #0000ff; }
/* The dark variant draws two hard border rings and a distinct outline. A
   dark sampled titlebar must take this whole border set, not the light one. */
@media (prefers-color-scheme: dark) {
    window.csd {
        outline: 1px solid #ff00ff;
        box-shadow: 0 0 0 2px #00ff00, 0 0 0 1px #0000ff;
    }
    window.csd:backdrop { box-shadow: 0 0 0 2px #00ff00, 0 0 0 1px #0000ff; }
}
windowcontrols { border-spacing: 4px; }
windowcontrols > button > image {
    padding: 0;
    background-color: transparent;
    border-radius: 9999px;
}
/* GTK4's GtkWindowControls is the tree the frame draws. The hover rule is the
   one a real theme (Tahoe-Dark) uses: it pads the control and pulls the
   layout back with a negative margin, which St cannot take. */
windowcontrols > button {
    min-width: 12px;
    min-height: 12px;
    padding: 0;
    margin: 0 2px;
    border-radius: 9999px;
    color: transparent;
    background-color: #345678;
}
windowcontrols > button.close { background-color: #ff4245; }
windowcontrols > button:hover {
    padding: 2px;
    margin: -2px 0;
    background-color: #00ff00;
}
windowcontrols > button:backdrop { opacity: 0.5; }
/* A GTK3-only titlebutton block stays in real themes; GTK4 never gives its
   window controls that class, so the frame must not paint it either. */
headerbar button.titlebutton.close { background-color: #123456; }

CSS
    # The installed libadwaita sheet lives inside the mapped library. Point the
    # probe at a copy so the test can replace the sheet the way a package update
    # does; the extension watches the file and re-probes it.
    gjs -m "$ROOT/extension/lib/probe/adw-probe.js" > "$ADW_CSS" ||
        die "could not copy the libadwaita stylesheet"
}

# fixture_start_shell [options]
#   --name NAME --state DIR --size WxH --monitors LIST
#   --hook --extension UUID --extension-src DIR --extension-disabled
#   --adwaita-css FILE --revalidate SECONDS --proxy-bin PATH --base-env
# Registers the started shell name for fixture_cleanup.
fixture_start_shell() {
    local shell_name=$NAME shell_state=$STATE shell_size=$SIZE
    local extra_monitors='' extra_extension='' extra_extension_src=''
    local extra_extension_disabled=0 hook=0 fractional_scaling=0
    local adwaita_css='' revalidate=''
    local proxy_bin='' use_base_env=0
    while [ "$#" -gt 0 ]; do
        case "$1" in
            --name) shell_name=$2; shift 2 ;;
            --state) shell_state=$2; shift 2 ;;
            --size) shell_size=$2; shift 2 ;;
            --monitors) extra_monitors=$2; shift 2 ;;
            --hook) hook=1; shift ;;
            --fractional-scaling) fractional_scaling=1; shift ;;
            --extension) extra_extension=$2; shift 2 ;;
            --extension-src) extra_extension_src=$2; shift 2 ;;
            --extension-disabled) extra_extension_disabled=1; shift ;;
            --adwaita-css) adwaita_css=$2; shift 2 ;;
            --revalidate) revalidate=$2; shift 2 ;;
            --proxy-bin) proxy_bin=$2; shift 2 ;;
            --base-env) use_base_env=1; shift ;;
            *) die "fixture_start_shell: unknown option: $1" ;;
        esac
    done
    local env_args=(
        "SSD_FRAME_TEST_STATE=$shell_state"
    )
    [ "$hook" = 1 ] && env_args+=(SSD_FRAME_TEST_HOOK=1)
    [ -n "$extra_monitors" ] &&
        env_args+=(SSD_FRAME_TEST_EXTRA_MONITORS="$extra_monitors")
    [ -n "$extra_extension" ] &&
        env_args+=(SSD_FRAME_TEST_EXTRA_EXTENSION="$extra_extension")
    [ -n "$extra_extension_src" ] &&
        env_args+=(SSD_FRAME_TEST_EXTRA_EXTENSION_SRC="$extra_extension_src")
    [ "$extra_extension_disabled" = 1 ] &&
        env_args+=(SSD_FRAME_TEST_EXTRA_EXTENSION_DISABLED=1)
    [ -n "$adwaita_css" ] &&
        env_args+=(SSD_FRAME_TEST_ADWAITA_CSS="$adwaita_css")
    [ -n "$revalidate" ] &&
        env_args+=(SSD_FRAME_TEST_REVALIDATE_SECONDS="$revalidate")
    [ -n "$proxy_bin" ] && env_args+=(SSD_DECORATION_BIN="$proxy_bin")
    local -a fractional_args=()
    [ "$fractional_scaling" = 1 ] &&
        fractional_args+=(--fractional-scaling)
    mkdir -p "$shell_state" || die "cannot create $shell_state"
    local start_log=$shell_state/start.log
    if [ "$use_base_env" = 1 ]; then
        env "${BASE_ENV[@]}" "${env_args[@]}" \
            "$RUN_SHELL" --name "$shell_name" --size "$shell_size" \
            "${SHELL_MODE_ARGS[@]}" "${fractional_args[@]}" \
            >"$start_log" 2>&1 || {
            tail -n 30 "$start_log" >&2
            die "shell start failed"
        }
    else
        env "${env_args[@]}" "$RUN_SHELL" --name "$shell_name" \
            --size "$shell_size" "${SHELL_MODE_ARGS[@]}" \
            "${fractional_args[@]}" \
            >"$start_log" 2>&1 || {
            tail -n 30 "$start_log" >&2
            die "shell start failed"
        }
    fi
    FIXTURE_SHELLS+=("$shell_name|$shell_state")
}

fixture_stop_shell() {
    local shell_name=${1:-$NAME}
    local shell_state=$STATE entry i
    for i in "${!FIXTURE_SHELLS[@]}"; do
        entry=${FIXTURE_SHELLS[$i]}
        [ -n "$entry" ] || continue
        if [ "${entry%%|*}" = "$shell_name" ]; then
            shell_state=${entry#*|}
            FIXTURE_SHELLS[i]=''
            break
        fi
    done
    env "SSD_FRAME_TEST_STATE=$shell_state" \
        "$RUN_SHELL" --name "$shell_name" --stop >/dev/null 2>&1 || true
}

fixture_source_env() {
    local state=${1:-$STATE}
    case "$state" in
        /*) ;;
        *) state=$PWD/$state ;;
    esac
    [ -r "$state/env.sh" ] || die "missing shell environment: $state/env.sh"
    # shellcheck disable=SC1090,SC1091
    . "$state/env.sh"
    PROXY_DISPLAY=${SSD_FRAME_SESSION_DISPLAY:-wayland-ssd}
}

fixture_wait_extension() {
    local log=$1 extension_name=${2:-window-tweaks}
    if ! wait_log_contains "$log" "\\[$extension_name\\] enabled" 5; then
        echo "!! the Shell frame extension did not load" >&2
        grep -aE 'window-tweaks|JS ERROR|Extension' "$log" |
            tail -n 20 >&2 || true
        exit 1
    fi
}

# fixture_prepare_theme_shell
# Builds the proxy, writes the default theme fixture, starts the primary
# private shell with the extension and hooks, and sources env.sh.
# It also exports the probe test environment used by the main GJS client.
fixture_prepare_theme_shell() {
    fixture_build
    fixture_write_theme
    export SSD_DECORATION_BIN=$PROBE
    fixture_start_shell --name "$NAME" --state "$STATE" --size "$SIZE" \
        --hook --extension "$EXT_UUID" \
        --extension-src "$ROOT/extension" --adwaita-css "$ADW_CSS" \
        --revalidate 2 --proxy-bin "$PROBE"
    fixture_wait_extension "$LOG" window-tweaks
    fixture_source_env "$STATE"
    export SSD_DECORATION_TEST_SINGLE=1
    export SSD_DECORATION_TEST_STAY=1
    export SSD_DECORATION_TEST_RECOLOR_FILE=$STATE/recolor
    rm -f "$STATE/recolor"
}

# fixture_launch_main_probe
# Starts the main GJS GTK client through the proxy on its own process group.
fixture_launch_main_probe() {
    # The tag/metadata channel belongs to the extension-managed proxy, so
    # clients connect to that proxy directly on every supported Shell version.
    spawn_group env WAYLAND_DISPLAY="$PROXY_DISPLAY" "$CLIENT" \
        >"$PROBE_LOG" 2>&1
}

# fixture_wait_main_ready
# Waits until probe-default is mapped and decorated, then moves it into the
# middle of the work area (Mutter's initial placement differs by version).
fixture_wait_main_ready() {
    local value=''
    wait_field value 10 'len(d["windows"])' 1 >/dev/null 2>&1 || true
    : "$value"
    wait_log_contains "$LOG" '\[window-tweaks\] decorate' 5 >/dev/null 2>&1 ||
        true
    call "$HOOK.WindowMove" probe-default 100 200
    wait_field value 5 \
        'next("%d %d" % (w["frame_rect"]["x"], w["frame_rect"]["y"]) for w in d["windows"] if w["title"] == "probe-default")' \
        '100 200' >/dev/null 2>&1 || true
    # Let the frame relayout and paint after the move before assertions read it.
    # Warmup performs one full paint so allocation-derived debug fields
    # (controls_x/icon_x/titlebar_x/dots) are populated; Escape leaves the
    # overview and moving the pointer away avoids stray hover state.
    call "$HOOK.Warmup"
    call "$HOOK.Key" 65307
    call "$HOOK.PointerMove" 4 700
    sleep 0.4
}
