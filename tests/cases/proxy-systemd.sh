#!/bin/bash
# Proxy/systemd and extension-lifecycle case: upstream selection, socket
# activation, extension-managed proxy routing/restart, installer layout,
# no-extension and late-extension shells, disable confirmation with connected
# clients, and the non-shell JS checks (colour/style/preferences/shadow).
#
# Preconditions: GTK4/GJS test client runtime, ssd-decoration-proxy build,
# gnome-shell with the extension under test.
# Run directly with: SSD_FRAME_TEST_NAME=... tests/cases/proxy-systemd.sh
# Artifacts: $STATE-{noext,late,disable}/... and $STATE/{*.log,prefs*.png}
# Exit status: 0 all checks pass, 1 check failed, 2 bad usage/setup.

set -u

# Exercise the debug logs the smoke/perf checks assert on.
export SSD_FRAME_DEBUG=${SSD_FRAME_DEBUG:-1}

# shellcheck source=tests/lib/harness.sh
. "$(cd "$(dirname "$0")" && pwd)/../lib/harness.sh"
# shellcheck source=tests/lib/process.sh
. "$LIB_DIR/process.sh"
# shellcheck source=tests/lib/hook.sh
. "$LIB_DIR/hook.sh"
# shellcheck source=tests/lib/shell-fixture.sh
. "$LIB_DIR/shell-fixture.sh"

fixture_init ssd-proxy
PRIMARY_NAME=$NAME
fixture_use_name "$NAME"
NOEXT_NAME=$NAME-noext
NOEXT_STATE=$(fixture_state_path "$PRIMARY_NAME" noext)
LATE_NAME=$NAME-late
LATE_STATE=$(fixture_state_path "$PRIMARY_NAME" late)
DISABLE_NAME=$NAME-disable
DISABLE_STATE=$(fixture_state_path "$PRIMARY_NAME" disable)
fixture_prepare_theme_shell
SCHEMA_DIR=$STATE/data/gnome-shell/extensions/$EXT_UUID/schemas
GSETTINGS=(gsettings --schemadir "$SCHEMA_DIR")
wait_log_contains "$LOG" '\[window-tweaks\] proxy started' 5 || true
wait_until 5 'extension proxy socket' test -S "$XDG_RUNTIME_DIR/$PROXY_DISPLAY" || true

_wait_display() {
    local expected=$1 actual
    actual=$(getenv WAYLAND_DISPLAY 2>/dev/null || true)
    if [ "$actual" = "$expected" ]; then
        return 0
    fi
    printf 'display=%s expected=%s\n' "${actual:-none}" "$expected"
    return 1
}

_proxy_replaced() {
    local old=$1 display=$2 candidate
    candidate=$(proxy_pid "$display")
    if [ -n "$candidate" ] && [ "$candidate" != "$old" ] &&
        "$PROBE" --check --display "$display" >/dev/null 2>&1; then
        printf 'proxy=%s\n' "$candidate"
        return 0
    fi
    printf 'proxy=%s old=%s\n' "${candidate:-none}" "$old"
    return 1
}

_wait_absent() {
    local pid=$1 socket=$2
    if ! kill -0 "$pid" 2>/dev/null && [ ! -S "$socket" ]; then
        return 0
    fi
    printf 'client=%s socket=%s\n' \
        "$(kill -0 "$pid" 2>/dev/null && echo alive || echo gone)" \
        "$([ -S "$socket" ] && echo present || echo gone)"
    return 1
}

echo "== upstream selection and socket activation =="
ORIGINAL_DISPLAY=$(sed -n "s/.*\[window-tweaks\] proxy started .* (${PROXY_DISPLAY} -> \(.*\))\$/\1/p" "$LOG" | tail -n 1)
[ -n "$ORIGINAL_DISPLAY" ] || ORIGINAL_DISPLAY=$(getenv WAYLAND_DISPLAY)

# The listening socket is never a valid upstream: the proxy would connect to
# its own acceptor. The guard runs before binding, so the name stays free.
if timeout 3 env SSD_DECORATION_UPSTREAM=wayland-own \
    WAYLAND_DISPLAY=wayland-own "$PROBE" --listen wayland-own \
    >"$STATE/own-upstream.log" 2>&1; then
    OWN_STATUS=0
else
    OWN_STATUS=1
fi
check 'the proxy refuses its own socket as upstream' "$OWN_STATUS"
check 'the refusal names the upstream variable' \
    "$(grep -q 'SSD_DECORATION_UPSTREAM' "$STATE/own-upstream.log" && echo 1 || echo 0)"

# With WAYLAND_DISPLAY pointing at the proxy itself, only the explicit
# upstream can reach Mutter. This is the layout the user service uses.
MARK=$(wc -l < "$LOG")
spawn_group env WAYLAND_DISPLAY="$PROXY_DISPLAY" \
    SSD_DECORATION_UPSTREAM="$ORIGINAL_DISPLAY" \
    "$PROBE" --listen override-proxy >"$STATE/upstream-proxy.log" 2>&1
OVERRIDE_PID=$SPAWNED_PID
wait_until 5 'override proxy socket' \
    test -S "$XDG_RUNTIME_DIR/override-proxy" || true
check 'the proxy listens with an explicit upstream' \
    "$([ -S "$XDG_RUNTIME_DIR/override-proxy" ] && echo 1 || echo 0)"
check 'the proxy logs the upstream override' \
    "$(grep -q "session proxy -> $ORIGINAL_DISPLAY" \
        "$STATE/upstream-proxy.log" && echo 1 || echo 0)"
spawn_group env WAYLAND_DISPLAY=override-proxy "$CLIENT" \
    >"$STATE/override-client.log" 2>&1
OVERRIDE_CLIENT_PID=$SPAWNED_PID
WINDOWS=0
wait_field_ge WINDOWS 10 'len(d["windows"])' 1 || true
WINDOWS=${WINDOWS:-0}
OVERRIDE_TAG=$(field 'next((w["tag"] for w in d["windows"] if w["tag"] == "ssd-frame:ssd"), "")' 2>/dev/null || true)
if [ "$SHELL_MAJOR" -ge 49 ]; then
    check 'a client through the explicit upstream is tagged' \
        "$([ "$OVERRIDE_TAG" = ssd-frame:ssd ] && echo 1 || echo 0)" \
        "tag=${OVERRIDE_TAG:-none}"
    wait_log_since "$LOG" "$MARK" '\[window-tweaks\] decorate' 3 || true
    check 'the Shell decorates the client from the explicit upstream' \
        "$(tail -n +$((MARK + 1)) "$LOG" |
            grep -q '\[window-tweaks\] decorate' && echo 1 || echo 0)"
else
    check 'an external proxy without the fd channel leaves 46-48 untagged' \
        "$([ -z "$OVERRIDE_TAG" ] && echo 1 || echo 0)" \
        "tag=${OVERRIDE_TAG:-none}"
    check 'the Shell leaves an external-proxy client undecorated on 46-48' \
        "$(! tail -n +$((MARK + 1)) "$LOG" |
            grep -q '\[window-tweaks\] decorate' && echo 1 || echo 0)"
fi
call "$HOOK.WindowClose" probe-default
stop_spawned "$OVERRIDE_CLIENT_PID"
OVERRIDE_CLIENT_PID=
WINDOWS=
wait_field WINDOWS 5 'len(d["windows"])' 0 || true
stop_spawned "$OVERRIDE_PID"
OVERRIDE_PID=
sleep 0.2

# The installed user socket owns wayland-ssd and passes the listening fd to
# the service. Simulate systemd: a Python parent binds, moves the fd to 3 and
# execs the proxy with LISTEN_FDS, so the proxy must not create or unlink the
# socket itself.
ACTIVATED=wayland-activated
MARK=$(wc -l < "$LOG")
cat > "$STATE/activated-socket.py" <<'PY_ACTIVATED'
import os
import socket
import sys

path, proxy, name, upstream = sys.argv[1:5]
try:
    os.unlink(path)
except FileNotFoundError:
    pass
sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
sock.bind(path)
sock.listen(16)
fd = sock.fileno()
os.set_inheritable(fd, True)
os.dup2(fd, 3)
os.environ["LISTEN_FDS"] = "1"
os.environ["LISTEN_PID"] = str(os.getpid())
os.environ["SSD_DECORATION_UPSTREAM"] = upstream
os.environ["WAYLAND_DISPLAY"] = name
os.execv(proxy, [proxy, "--listen", name])
PY_ACTIVATED
spawn_bg python3 "$STATE/activated-socket.py" \
    "$XDG_RUNTIME_DIR/$ACTIVATED" "$PROBE" "$ACTIVATED" "$ORIGINAL_DISPLAY" \
    >"$STATE/activated-proxy.log" 2>&1
ACTIVATED_PID=$SPAWNED_PID
wait_until 5 'activated proxy answers connectivity check' \
    "$PROBE" --check --display "$ACTIVATED" || true
check 'the activated proxy answers the connectivity check' \
    "$("$PROBE" --check --display "$ACTIVATED" >/dev/null 2>&1 && echo 1 || echo 0)"
check 'the proxy logs the inherited socket' \
    "$(grep -q 'socket activation' "$STATE/activated-proxy.log" && echo 1 || echo 0)"
spawn_group env WAYLAND_DISPLAY=$ACTIVATED "$CLIENT" \
    >"$STATE/activated-client.log" 2>&1
ACTIVATED_CLIENT_PID=$SPAWNED_PID
WINDOWS=0
wait_field_ge WINDOWS 10 'len(d["windows"])' 1 || true
WINDOWS=${WINDOWS:-0}
ACTIVATED_TAG=$(field 'next((w["tag"] for w in d["windows"] if w["tag"] == "ssd-frame:ssd"), "")' 2>/dev/null || true)
if [ "$SHELL_MAJOR" -ge 49 ]; then
    check 'a client on the activated socket is tagged' \
        "$([ "$ACTIVATED_TAG" = ssd-frame:ssd ] && echo 1 || echo 0)" \
        "tag=${ACTIVATED_TAG:-none}"
    wait_log_since "$LOG" "$MARK" '\[window-tweaks\] decorate' 3 || true
    check 'the Shell decorates a client from the activated socket' \
        "$(tail -n +$((MARK + 1)) "$LOG" |
            grep -q '\[window-tweaks\] decorate' && echo 1 || echo 0)"
else
    check 'an activated external proxy leaves 46-48 untagged' \
        "$([ -z "$ACTIVATED_TAG" ] && echo 1 || echo 0)" \
        "tag=${ACTIVATED_TAG:-none}"
    check 'the Shell leaves an activated-proxy client undecorated on 46-48' \
        "$(! tail -n +$((MARK + 1)) "$LOG" |
            grep -q '\[window-tweaks\] decorate' && echo 1 || echo 0)"
fi
call "$HOOK.WindowClose" probe-default
stop_spawned "$ACTIVATED_CLIENT_PID"
ACTIVATED_CLIENT_PID=
WINDOWS=
wait_field WINDOWS 5 'len(d["windows"])' 0 || true
stop_spawned "$ACTIVATED_PID"
ACTIVATED_PID=
check 'the activated proxy leaves the socket to systemd' \
    "$([ -S "$XDG_RUNTIME_DIR/$ACTIVATED" ] && echo 1 || echo 0)"
rm -f "$XDG_RUNTIME_DIR/$ACTIVATED"

echo "== extension-managed proxy =="
check 'the extension started the listening proxy' \
    "$([ -S "$XDG_RUNTIME_DIR/$PROXY_DISPLAY" ] && echo 1 || echo 0)"
check 'the extension proxy answers the connectivity check' \
    "$("$PROBE" --check --display "$PROXY_DISPLAY" >/dev/null 2>&1 &&
        echo 1 || echo 0)"
wait_until 10 "extension routes launches at $PROXY_DISPLAY" \
    _wait_display "$PROXY_DISPLAY" || true
check 'the extension routes new launches at its proxy' \
    "$([ "$(getenv WAYLAND_DISPLAY)" = "$PROXY_DISPLAY" ] && echo 1 || echo 0)" \
    "display=$(getenv WAYLAND_DISPLAY)"

"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks route-launches false
wait_until 10 "launch routing restores $ORIGINAL_DISPLAY" \
    _wait_display "$ORIGINAL_DISPLAY" || true
check 'turning launch routing off restores the Shell display' \
    "$([ "$(getenv WAYLAND_DISPLAY)" = "$ORIGINAL_DISPLAY" ] && echo 1 || echo 0)" \
    "display=$(getenv WAYLAND_DISPLAY) expected=$ORIGINAL_DISPLAY"
"${GSETTINGS[@]}" set org.gnome.shell.extensions.window-tweaks route-launches true
wait_until 10 "launch routing returns to $PROXY_DISPLAY" \
    _wait_display "$PROXY_DISPLAY" || true
check 'turning launch routing back on routes again' \
    "$([ "$(getenv WAYLAND_DISPLAY)" = "$PROXY_DISPLAY" ] && echo 1 || echo 0)" \
    "display=$(getenv WAYLAND_DISPLAY)"

MARK=$(wc -l < "$LOG")
call "$HOOK.Spawn" \
    "env SSD_DECORATION_TEST_SINGLE=1 SSD_DECORATION_TEST_STAY=1 $CLIENT"
WINDOWS=0
wait_field_ge WINDOWS 10 'len(d["windows"])' 1 || true
WINDOWS=${WINDOWS:-0}
LAUNCH_TAG=$(field 'next((w["tag"] for w in d["windows"] if w["tag"] == "ssd-frame:ssd"), "")' 2>/dev/null || true)
check 'a Shell launch inherits the proxy display' \
    "$([ "$LAUNCH_TAG" = ssd-frame:ssd ] && echo 1 || echo 0)" "tag=${LAUNCH_TAG:-none}"
wait_log_since "$LOG" "$MARK" '\[window-tweaks\] decorate' 3 || true
check 'the Shell decorates a launched client' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -q '\[window-tweaks\] decorate' && echo 1 || echo 0)"
call "$HOOK.WindowClose" probe-default
sleep 0.3

PROXY_OLD=$(proxy_pid "$PROXY_DISPLAY")
check 'the extension proxy is a child of the Shell session' \
    "$([ -n "$PROXY_OLD" ] && echo 1 || echo 0)"
if [ -n "$PROXY_OLD" ]; then
    kill -9 "$PROXY_OLD" 2>/dev/null || true
fi
PROXY_NEW=
wait_until 10 'extension restarts crashed proxy' \
    _proxy_replaced "$PROXY_OLD" "$PROXY_DISPLAY" || true
PROXY_NEW=$(proxy_pid "$PROXY_DISPLAY")
check 'the extension restarts a crashed proxy' \
    "$([ -n "$PROXY_NEW" ] && [ "$PROXY_NEW" != "$PROXY_OLD" ] &&
        "$PROBE" --check --display "$PROXY_DISPLAY" >/dev/null 2>&1 &&
        echo 1 || echo 0)" \
    "old=${PROXY_OLD:-none} new=${PROXY_NEW:-none}"
LEGACY_TAG_DIR="ssd-frame-""tags"
check 'the proxy uses the inherited channel, not tag files' \
    "$([ ! -e "$STATE/$LEGACY_TAG_DIR" ] &&
        [ ! -e "$XDG_RUNTIME_DIR/$LEGACY_TAG_DIR" ] && echo 1 || echo 0)"
sleep 0.3
MARK=$(wc -l < "$LOG")
spawn_group env WAYLAND_DISPLAY="$PROXY_DISPLAY" \
    SSD_DECORATION_TEST_SINGLE=1 SSD_DECORATION_TEST_STAY=1 "$CLIENT" \
    >"$STATE/probe-restart.log" 2>&1
RESTART_CLIENT_PID=$SPAWNED_PID
WINDOWS=0
wait_field_ge WINDOWS 10 'len(d["windows"])' 1 || true
WINDOWS=${WINDOWS:-0}
RESTART_TAG=$(field 'next((w["tag"] for w in d["windows"] if w["tag"] == "ssd-frame:ssd"), "")' 2>/dev/null || true)
check 'the restarted proxy channel tags a new client' \
    "$([ "$RESTART_TAG" = ssd-frame:ssd ] && echo 1 || echo 0)" \
    "tag=${RESTART_TAG:-none}"
wait_log_since "$LOG" "$MARK" '\[window-tweaks\] decorate' 5 || true
check 'the Shell decorates a client through the rebuilt channel' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -q '\[window-tweaks\] decorate' && echo 1 || echo 0)"
call "$HOOK.WindowClose" probe-default
stop_spawned "$RESTART_CLIENT_PID"
RESTART_CLIENT_PID=
sleep 0.3

echo "== extension installer =="
if "$ROOT/tests/check-install.sh" \
    >"$STATE/install-check.log" 2>&1; then
    check 'the extension installer installs and uninstalls its files' 1
else
    check 'the extension installer installs and uninstalls its files' 0
    cat "$STATE/install-check.log"
fi

echo "== without the extension: no SSD advertisement =="
fixture_start_shell --base-env --hook --name "$NOEXT_NAME" \
    --state "$NOEXT_STATE" --size "$SIZE"
fixture_source_env "$NOEXT_STATE"
spawn_group "$PROBE" -- "$CLIENT" >"$STATE/probe-noext.log" 2>&1
WINDOWS=0
wait_field WINDOWS 10 'len(d["windows"])' 1 || true
WINDOWS=${WINDOWS:-0}
check 'the client still maps without the extension' \
    "$([ "$WINDOWS" = 1 ] && echo 1 || echo 0)"
TAG=$(field 'd["windows"][0].get("tag", "")' 2>/dev/null || true)
check 'no toplevel tag without the extension' \
    "$([ -z "$TAG" ] && echo 1 || echo 0)" "tag=${TAG:-none}"
check 'the proxy reports the extension is missing' \
    "$(grep -q 'shell_ready=false' "$STATE/probe-noext.log" && echo 1 || echo 0)"
call "$HOOK.WindowClose" probe-default
sleep 0.5
fixture_stop_shell "$NOEXT_NAME"

echo "== a proxy started before the extension =="
fixture_start_shell --base-env --hook --extension "$EXT_UUID" \
    --extension-disabled --extension-src "$ROOT/extension" \
    --name "$LATE_NAME" --state "$LATE_STATE" --size "$SIZE"
fixture_source_env "$LATE_STATE"
LATE_LOG=$LATE_STATE/shell.log
LATE_PROXY_LOG=$LATE_STATE/proxy.log
spawn_group "$PROBE" --listen late-proxy >"$LATE_PROXY_LOG" 2>&1
LATE_PROXY_PID=$SPAWNED_PID
wait_until 5 'late proxy socket' test -S "$XDG_RUNTIME_DIR/late-proxy" || true
check 'the proxy starts without the extension' \
    "$(grep -q 'shell_ready=false' "$LATE_PROXY_LOG" && echo 1 || echo 0)"

spawn_group env WAYLAND_DISPLAY=late-proxy SSD_DECORATION_TEST_SINGLE=1 \
    SSD_DECORATION_TEST_STAY=1 "$CLIENT" \
    >"$LATE_STATE/client-csd.log" 2>&1
CLIENT_CSD_PID=$SPAWNED_PID
WINDOWS=0
wait_field WINDOWS 10 'len(d["windows"])' 1 || true
WINDOWS=${WINDOWS:-0}
TAG=$(field 'd["windows"][0].get("tag", "")' 2>/dev/null || true)
check 'a client before the extension stays untagged' \
    "$([ "$WINDOWS" -ge 1 ] && [ -z "$TAG" ] && echo 1 || echo 0)" "tag=${TAG:-none}"

gnome-extensions enable "$EXT_UUID"
wait_log_contains "$LATE_LOG" '\[window-tweaks\] enabled' 5 || true
check 'the extension can be enabled at runtime' \
    "$(grep -qF '[window-tweaks] enabled' "$LATE_LOG" && echo 1 || echo 0)"

spawn_group env WAYLAND_DISPLAY=late-proxy SSD_DECORATION_TEST_SINGLE=1 \
    SSD_DECORATION_TEST_STAY=1 "$CLIENT" \
    >"$LATE_STATE/client-ssd.log" 2>&1
CLIENT_SSD_PID=$SPAWNED_PID
WINDOWS=0
wait_field WINDOWS 10 'len(d["windows"])' 2 || true
WINDOWS=${WINDOWS:-0}
TAGGED=$(field 'sum(1 for w in d["windows"] if w.get("tag") == "ssd-frame:ssd")' 2>/dev/null || echo 0)
if [ "$SHELL_MAJOR" -ge 49 ]; then
    check 'the next client through the same proxy is tagged' \
        "$([ "$TAGGED" -ge 1 ] && echo 1 || echo 0)" "tagged=$TAGGED"
    wait_log_contains "$LATE_LOG" '\[window-tweaks\] decorate' 5 || true
    check 'the Shell decorates the late client' \
        "$(grep -q '\[window-tweaks\] decorate' "$LATE_LOG" && echo 1 || echo 0)"
else
    check 'a pre-existing external proxy stays untagged on 46-48' \
        "$([ "$TAGGED" -eq 0 ] && echo 1 || echo 0)" "tagged=$TAGGED"
    check 'the Shell leaves the external-proxy client undecorated on 46-48' \
        "$(! grep -q '\[window-tweaks\] decorate' "$LATE_LOG" && echo 1 || echo 0)"
fi
call "$HOOK.WindowClose" probe-default
call "$HOOK.WindowClose" probe-default
stop_spawned "$CLIENT_CSD_PID"
stop_spawned "$CLIENT_SSD_PID"
stop_spawned "$LATE_PROXY_PID"
LATE_PROXY_PID=
sleep 0.3
fixture_stop_shell "$LATE_NAME"

echo "== disable confirmation with connected SSD clients =="
mkdir -p "$DISABLE_STATE/data/applications" || die "cannot stage the desktop entry"
cat > "$DISABLE_STATE/probe-client" <<EOF
#!/bin/sh
export SSD_DECORATION_TEST_SINGLE=1
export SSD_DECORATION_TEST_STAY=1
export SSD_DECORATION_TEST_NAME=probe-reopen
exec "$CLIENT" "\$@"
EOF
chmod +x "$DISABLE_STATE/probe-client"
cat > "$DISABLE_STATE/data/applications/org.example.SsdProbeTest.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=Probe Client
Exec=$DISABLE_STATE/probe-client
Terminal=false
EOF
fixture_start_shell --base-env --hook --extension "$EXT_UUID" \
    --extension-src "$ROOT/extension" --proxy-bin "$PROBE" \
    --revalidate 2 --name "$DISABLE_NAME" --state "$DISABLE_STATE" \
    --size "$SIZE"
fixture_source_env "$DISABLE_STATE"
D_LOG=$DISABLE_STATE/shell.log
D_READY=$DISABLE_STATE/ssd-frame-shell-ready
D_WINDOWS=$DISABLE_STATE/ssd-frame-windows.json
D_DISPLAY=${SSD_FRAME_SESSION_DISPLAY:-wayland-ssd}
D_SOCKET=$XDG_RUNTIME_DIR/$D_DISPLAY
wait_log_contains "$D_LOG" '\[window-tweaks\] enabled' 5 || true
wait_until 5 'disable test shell proxy check' \
    "$PROBE" --check --display "$D_DISPLAY" || true
check 'the disable test shell starts with its proxy' \
    "$(grep -qF '[window-tweaks] enabled' "$D_LOG" &&
        "$PROBE" --check --display "$D_DISPLAY" >/dev/null 2>&1 &&
        echo 1 || echo 0)"

spawn_group env WAYLAND_DISPLAY="$D_DISPLAY" \
    SSD_DECORATION_TEST_SINGLE=1 SSD_DECORATION_TEST_STAY=1 \
    SSD_DECORATION_TEST_NAME=probe-ssd \
    "$CLIENT" >"$DISABLE_STATE/client-ssd.log" 2>&1
DISABLE_CLIENT_PID=$SPAWNED_PID
WINDOWS=0
wait_field WINDOWS 10 \
    'sum(1 for w in d["windows"] if w["title"] == "probe-ssd")' 1 || true
check 'a client on the extension proxy maps in the disable test shell' \
    "$([ "$(field 'sum(1 for w in d["windows"] if w["title"] == "probe-ssd")')" = 1 ] &&
        echo 1 || echo 0)"
WINDOWS=0
wait_field WINDOWS 8 \
    'sum(1 for f in d.get("frames", []) if f.get("title") == "probe-ssd")' 1 ||
    true
D_TAG=$(field 'next((w["tag"] for w in d["windows"] if w["title"] == "probe-ssd"), "")')
D_PROXY_BEFORE=$(proxy_pid "$D_DISPLAY")
check 'the managed client is tagged and decorated' \
    "$([ "$D_TAG" = ssd-frame:ssd ] && [ -n "$D_PROXY_BEFORE" ] &&
        [ "$(field 'sum(1 for f in d.get("frames", []) if f.get("title") == "probe-ssd")')" = 1 ] &&
        echo 1 || echo 0)" "tag=${D_TAG:-none}"

D_MARK=$(wc -l < "$D_LOG")
gnome-extensions disable "$EXT_UUID" >"$DISABLE_STATE/disable-1.log" 2>&1 || true
DIALOG_VISIBLE=
wait_field DIALOG_VISIBLE 5 \
    'd.get("dialog", {}).get("visible", False)' True || true
: "$DIALOG_VISIBLE"
check 'disabling opens the confirmation dialog' \
    "$([ "$(field 'd.get("dialog", {}).get("visible", False)')" = True ] &&
        echo 1 || echo 0)"
D_LABELS=$(field '"|".join(d.get("dialog", {}).get("labels", []))')
D_BUTTONS=$(field '"|".join(d.get("dialog", {}).get("buttons", []))')
check 'the dialog warns that managed SSD apps will be closed' \
    "$(printf '%s' "$D_LABELS" |
        grep -qF 'Disable Window Tweaks?' &&
        printf '%s' "$D_LABELS" |
            grep -qF 'Applications using the Shell frame' &&
        printf '%s' "$D_LABELS" | grep -qF 'Save your work' &&
        echo 1 || echo 0)" "$D_LABELS"
check 'the dialog lists the managed application title and path' \
    "$(printf '%s' "$D_LABELS" | grep -qF 'probe-ssd' &&
        printf '%s' "$D_LABELS" | grep -qF 'probe-client' &&
        echo 1 || echo 0)" "$D_LABELS"
check 'the dialog shows a list row with the application icon' \
    "$([ "$(field 'd.get("dialog", {}).get("rows", 0)')" = 1 ] &&
        [ "$(field 'd.get("dialog", {}).get("icons", 0)')" = 1 ] &&
        echo 1 || echo 0)" \
    "rows=$(field 'd.get("dialog", {}).get("rows", 0)') icons=$(field 'd.get("dialog", {}).get("icons", 0)')"
check 'the dialog offers cancel, close and reopen choices' \
    "$(printf '%s' "$D_BUTTONS" | grep -qF 'Cancel' &&
        printf '%s' "$D_BUTTONS" | grep -qF 'Close and Disable' &&
        printf '%s' "$D_BUTTONS" | grep -qF 'Reopen and Disable' &&
        echo 1 || echo 0)" "$D_BUTTONS"
sleep 0.5
check 'the confirmation keeps the extension enabled while waiting' \
    "$(! tail -n +$((D_MARK + 1)) "$D_LOG" |
        grep -qF '[window-tweaks] disabled' &&
        gsettings get org.gnome.shell enabled-extensions |
            grep -qF "$EXT_UUID" && echo 1 || echo 0)"
check 'the unconfirmed disable keeps the proxy and client alive' \
    "$([ "$(proxy_pid "$D_DISPLAY")" = "$D_PROXY_BEFORE" ] &&
        "$PROBE" --check --display "$D_DISPLAY" >/dev/null 2>&1 &&
        kill -0 "$DISABLE_CLIENT_PID" 2>/dev/null &&
        [ "$(field 'sum(1 for f in d.get("frames", []) if f.get("title") == "probe-ssd")')" = 1 ] &&
        echo 1 || echo 0)"

check 'the cancel dialog button is clickable' \
    "$(click_dialog Cancel && echo 1 || echo 0)"
DIALOG_VISIBLE=
wait_field DIALOG_VISIBLE 5 \
    'd.get("dialog", {}).get("visible", False)' False || true
: "$DIALOG_VISIBLE"
check 'cancelling closes the dialog and keeps everything running' \
    "$([ "$(field 'd.get("dialog", {}).get("visible", False)')" = False ] &&
        [ "$(proxy_pid "$D_DISPLAY")" = "$D_PROXY_BEFORE" ] &&
        kill -0 "$DISABLE_CLIENT_PID" 2>/dev/null &&
        ! tail -n +$((D_MARK + 1)) "$D_LOG" |
            grep -qF '[window-tweaks] disabled' &&
        echo 1 || echo 0)"

D_MARK=$(wc -l < "$D_LOG")
gnome-extensions disable "$EXT_UUID" >"$DISABLE_STATE/disable-2.log" 2>&1 || true
DIALOG_VISIBLE=
wait_field DIALOG_VISIBLE 5 \
    'd.get("dialog", {}).get("visible", False)' True || true
: "$DIALOG_VISIBLE"
check 'the second disable attempt opens the dialog again' \
    "$([ "$(field 'd.get("dialog", {}).get("visible", False)')" = True ] &&
        echo 1 || echo 0)"
check 'the close dialog button is clickable' \
    "$(click_dialog 'Close and Disable' && echo 1 || echo 0)"
wait_log_since "$D_LOG" "$D_MARK" '\[window-tweaks\] disabled' 8 ||
    true
wait_until 8 'confirmed close stops proxy and client' \
    _wait_absent "$DISABLE_CLIENT_PID" "$D_SOCKET" || true
check 'confirming close disables the extension cleanly' \
    "$(tail -n +$((D_MARK + 1)) "$D_LOG" |
        grep -qF '[window-tweaks] disabled' &&
        tail -n +$((D_MARK + 1)) "$D_LOG" |
            grep -qF '[window-tweaks] proxy stopped for disable' &&
        echo 1 || echo 0)"
check 'confirming close stops the proxy and removes its socket' \
    "$([ ! -S "$D_SOCKET" ] && [ -z "$(proxy_pid "$D_DISPLAY")" ] &&
        ! "$PROBE" --check --display "$D_DISPLAY" >/dev/null 2>&1 &&
        echo 1 || echo 0)"
check 'confirming close kills the connected SSD client' \
    "$(! kill -0 "$DISABLE_CLIENT_PID" 2>/dev/null &&
        [ "$(field 'sum(1 for w in d["windows"] if w["title"] == "probe-ssd")' 2>/dev/null || echo 0)" = 0 ] &&
        echo 1 || echo 0)"
stop_spawned "$DISABLE_CLIENT_PID"
DISABLE_CLIENT_PID=
check 'confirming close clears the readiness marker and window list' \
    "$([ ! -e "$D_READY" ] && [ ! -e "$D_WINDOWS" ] && echo 1 || echo 0)"
check 'the disable confirmation leaves no JS error' \
    "$(! tail -n +$((D_MARK + 1)) "$D_LOG" |
        grep -qE 'JS ERROR|CRITICAL.*ssd-frame-shell' && echo 1 || echo 0)"

D_MARK=$(wc -l < "$D_LOG")
gnome-extensions enable "$EXT_UUID"
wait_log_since "$D_LOG" "$D_MARK" '\[window-tweaks\] enabled' 8 ||
    true
D_PROXY_NEW=
wait_until 8 'fresh proxy after re-enable' \
    _proxy_replaced "$D_PROXY_BEFORE" "$D_DISPLAY" || true
D_PROXY_NEW=$(proxy_pid "$D_DISPLAY")
check 're-enabling after a confirmed close starts a fresh proxy' \
    "$([ -n "$D_PROXY_NEW" ] && [ "$D_PROXY_NEW" != "$D_PROXY_BEFORE" ] &&
        "$PROBE" --check --display "$D_DISPLAY" >/dev/null 2>&1 &&
        echo 1 || echo 0)" \
    "before=${D_PROXY_BEFORE:-none} after=${D_PROXY_NEW:-none}"
check 're-enabling refreshes the readiness marker' \
    "$(test -e "$D_READY" && echo 1 || echo 0)"

spawn_group env WAYLAND_DISPLAY="$D_DISPLAY" \
    SSD_DECORATION_TEST_SINGLE=1 SSD_DECORATION_TEST_STAY=1 \
    SSD_DECORATION_TEST_NAME=probe-reopen \
    "$CLIENT" >"$DISABLE_STATE/client-reopen.log" 2>&1
DISABLE_CLIENT_PID=$SPAWNED_PID
WINDOWS=0
wait_field WINDOWS 10 \
    'sum(1 for w in d["windows"] if w["title"] == "probe-reopen")' 1 || true
WINDOWS=0
wait_field WINDOWS 8 \
    'sum(1 for f in d.get("frames", []) if f.get("title") == "probe-reopen")' \
    1 || true
REOPEN_OLD_PID=$DISABLE_CLIENT_PID
check 'a second managed client is decorated before reopen disable' \
    "$([ "$(field 'sum(1 for f in d.get("frames", []) if f.get("title") == "probe-reopen")')" = 1 ] &&
        echo 1 || echo 0)"

D_MARK=$(wc -l < "$D_LOG")
gnome-extensions disable "$EXT_UUID" >"$DISABLE_STATE/disable-3.log" 2>&1 || true
DIALOG_VISIBLE=
wait_field DIALOG_VISIBLE 5 \
    'd.get("dialog", {}).get("visible", False)' True || true
: "$DIALOG_VISIBLE"
D_REOPEN_LABELS=$(field '"|".join(d.get("dialog", {}).get("labels", []))')
check 'the reopen confirmation lists the new client' \
    "$(printf '%s' "$D_REOPEN_LABELS" | grep -qF 'probe-reopen' &&
        echo 1 || echo 0)" "$D_REOPEN_LABELS"
check 'the reopen dialog button is clickable' \
    "$(click_dialog 'Reopen and Disable' && echo 1 || echo 0)"
wait_log_since "$D_LOG" "$D_MARK" '\[window-tweaks\] disabled' 8 ||
    true
wait_until 8 'reopen close stops proxy and old client' \
    _wait_absent "$REOPEN_OLD_PID" "$D_SOCKET" || true
check 'reopen-and-disable stops the proxy for the confirmed disable' \
    "$(tail -n +$((D_MARK + 1)) "$D_LOG" |
        grep -qF '[window-tweaks] proxy stopped for disable' &&
        tail -n +$((D_MARK + 1)) "$D_LOG" |
            grep -qF 'disable confirmed (reopen=true)' &&
        ! kill -0 "$REOPEN_OLD_PID" 2>/dev/null && echo 1 || echo 0)"
stop_spawned "$DISABLE_CLIENT_PID"
DISABLE_CLIENT_PID=
_reopen_relaunched() {
    local pid
    pid=$(field 'next((w["pid"] for w in d["windows"] if w["title"] == "probe-reopen"), 0)' \
        2>/dev/null || echo 0)
    if [ "${pid:-0}" != 0 ] && [ "$pid" != "$REOPEN_OLD_PID" ]; then
        printf 'pid=%s\n' "$pid"
        return 0
    fi
    printf 'pid=%s old=%s\n' "${pid:-0}" "$REOPEN_OLD_PID"
    return 1
}
RELAUNCHED_PID=
wait_until 12 'reopen-and-disable relaunches application' \
    _reopen_relaunched || true
NEW_PID=$(field 'next((w["pid"] for w in d["windows"] if w["title"] == "probe-reopen"), 0)' \
    2>/dev/null || echo 0)
if [ "${NEW_PID:-0}" != 0 ] && [ "$NEW_PID" != "$REOPEN_OLD_PID" ]; then
    RELAUNCHED_PID=$NEW_PID
    track_pid "$RELAUNCHED_PID" proc
fi
check 'reopen-and-disable relaunches the application' \
    "$([ -n "$RELAUNCHED_PID" ] &&
        [ "$RELAUNCHED_PID" != "$REOPEN_OLD_PID" ] &&
        kill -0 "$RELAUNCHED_PID" 2>/dev/null &&
        [ "$(field 'sum(1 for w in d["windows"] if w["title"] == "probe-reopen")')" = 1 ] &&
        echo 1 || echo 0)" "old=$REOPEN_OLD_PID new=${RELAUNCHED_PID:-none}"
D_NEW_TAG=$(field 'next((w["tag"] for w in d["windows"] if w["title"] == "probe-reopen"), "")')
check 'the relaunched client uses CSD instead of SSD' \
    "$([ "$D_NEW_TAG" != ssd-frame:ssd ] &&
        [ "$(field 'sum(1 for f in d.get("frames", []) if f.get("title") == "probe-reopen")')" = 0 ] &&
        echo 1 || echo 0)" "tag=${D_NEW_TAG:-none}"
check 'the reopen-and-disable path logs no JS error' \
    "$(! tail -n +$((D_MARK + 1)) "$D_LOG" |
        grep -qE 'JS ERROR|CRITICAL.*ssd-frame-shell' && echo 1 || echo 0)"
call "$HOOK.WindowClose" probe-reopen
WINDOWS=0
wait_field WINDOWS 5 \
    'sum(1 for w in d["windows"] if w["title"] == "probe-reopen")' 0 || true
if [ -n "$RELAUNCHED_PID" ]; then
    stop_spawned "$RELAUNCHED_PID"
fi
RELAUNCHED_PID=
fixture_stop_shell "$DISABLE_NAME"

echo "== colour derivation =="
COLORS_LOG=$STATE/colors.log
gjs -m "$HERE/check-colors.gjs" >"$COLORS_LOG" 2>&1
COLORS_STATUS=$?
check 'the colour derivation checks exit cleanly' \
    "$([ "$COLORS_STATUS" = 0 ] && echo 1 || echo 0)"
while IFS= read -r line; do
    case "$line" in
        "ok "*) check "${line#ok }" 1 ;;
        "fail "*) check "${line#fail }" 0 ;;
    esac
done <"$COLORS_LOG"
if [ "$COLORS_STATUS" != 0 ]; then
    sed 's/^/     /' "$COLORS_LOG" | tail -n 20 >&2
fi

echo "== window style parsing =="
STYLE_LOG=$STATE/style.log
gjs -m "$HERE/check-style.gjs" >"$STYLE_LOG" 2>&1
STYLE_STATUS=$?
check 'the libadwaita style checks exit cleanly' \
    "$([ "$STYLE_STATUS" = 0 ] && echo 1 || echo 0)"
while IFS= read -r line; do
    case "$line" in
        "ok "*) check "${line#ok }" 1 ;;
        "fail "*) check "${line#fail }" 0 ;;
    esac
done <"$STYLE_LOG"
if [ "$STYLE_STATUS" != 0 ]; then
    sed 's/^/     /' "$STYLE_LOG" | tail -n 20 >&2
fi

echo "== preferences window =="
# shellcheck disable=SC1090
. "$STATE/env.sh"
PREFS_LOG=$STATE/prefs.log
GSETTINGS_SCHEMA_DIR=$SCHEMA_DIR GDK_BACKEND=wayland \
    gjs -m "$HERE/check-prefs.gjs" >"$PREFS_LOG" 2>&1
PREFS_STATUS=$?
check 'the preferences window builds' \
    "$([ "$PREFS_STATUS" = 0 ] && echo 1 || echo 0)"
check 'the preferences window logs no warnings' \
    "$(if grep -E 'CRITICAL|WARNING' "$PREFS_LOG" |
        grep -vE 'Theme parser error|Glycin running without sandbox' |
        grep -q .; then
        echo 0
    else
        echo 1
    fi)"
while IFS= read -r line; do
    case "$line" in
        "ok "*) check "${line#ok }" 1 ;;
        "fail "*) check "${line#fail }" 0 ;;
    esac
done <"$PREFS_LOG"
if [ "$PREFS_STATUS" != 0 ]; then
    sed 's/^/     /' "$PREFS_LOG" | tail -n 20 >&2
fi

echo "== installed preferences launcher =="
MARK=$(wc -l < "$LOG")
gnome-extensions prefs "$EXT_UUID" >"$STATE/prefs-app.log" 2>&1
wait_log_since "$LOG" "$MARK" \
    '\[ssd-frame-prefs\] window filled' 6 || true
check 'gnome-extensions prefs opens the installed window' \
    "$(tail -n +$((MARK + 1)) "$LOG" |
        grep -qF '[ssd-frame-prefs] window filled' && echo 1 || echo 0)"
sleep 0.3
call "$HOOK.CaptureStage" "$STATE/prefs-window.png"
# The prefs window lives in the session's extension-prefs service; stop that
# one process (it belongs to this private bus) so the shell can shut down.
PREFS_OWNER=$(gdbus call --session --dest org.freedesktop.DBus \
    --object-path /org/freedesktop/DBus \
    --method org.freedesktop.DBus.GetNameOwner \
    org.gnome.Shell.Extensions 2>/dev/null |
    sed -E "s/.*'(:[^']+)'.*/\1/")
PREFS_PID=$(gdbus call --session --dest org.freedesktop.DBus \
    --object-path /org/freedesktop/DBus \
    --method org.freedesktop.DBus.GetConnectionUnixProcessID \
    "$PREFS_OWNER" 2>/dev/null | tr -dc '0-9')
[ -n "$PREFS_PID" ] && stop_spawned "$PREFS_PID"

echo
echo "== St shadow definitions =="
SHADOW_WARNINGS=$(grep -ac 'Ignoring excess values in shadow definition' "$LOG" || true)
check 'St accepts every shadow definition' \
    "$([ "${SHADOW_WARNINGS:-0}" = 0 ] && echo 1 || echo 0)" \
    "warnings=${SHADOW_WARNINGS:-0}"

echo
finish_checks "$STATE"
