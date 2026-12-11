#!/bin/sh
# Run the probe with one of the bundled test clients, or with a program given
# on the command line.
#
# Source the disposable test-shell environment first, otherwise the windows
# appear on the real desktop:
#
#   . /tmp/ssd-frame-test-$(id -u)-ssd-frame/env.sh
#   apps/ssd-decoration-proxy/run-test.sh gtk
#   apps/ssd-decoration-proxy/run-test.sh qt
#   apps/ssd-decoration-proxy/run-test.sh -- gnome-calculator
#
# SSD_DECORATION_POLICY=gtk-default|explicit selects the decoration
# policy. --policy VALUE is a shorthand for the same environment variable:
#
#   apps/ssd-decoration-proxy/run-test.sh --policy explicit gtk
#
set -e
cd "$(dirname "$0")/../.."

while [ $# -gt 0 ]; do
    case "$1" in
        --policy)
            [ "$#" -ge 2 ] || {
                echo "--policy needs gtk-default or explicit" >&2
                exit 2
            }
            SSD_DECORATION_POLICY=$2
            export SSD_DECORATION_POLICY
            shift 2
            ;;
        --policy=*)
            SSD_DECORATION_POLICY=${1#*=}
            export SSD_DECORATION_POLICY
            shift
            ;;
        *)
            break
            ;;
    esac
done

if [ "${1:-}" = "--" ]; then
    shift
fi

case "${1:-gtk}" in
    gtk) client=./apps/ssd-decoration-proxy/test/test-client ;;
    qt)  client=./apps/ssd-decoration-proxy/test/test-client-qt ;;
    *)   client=$1 ;;
esac

CARGO=${CARGO:-$HOME/.cargo/bin/cargo}
if [ ! -x ./target/debug/ssd-decoration-proxy ] ||
   [ ./apps/ssd-decoration-proxy/src/main.rs -nt ./target/debug/ssd-decoration-proxy ]; then
    "$CARGO" build -p ssd-decoration-proxy
fi
exec ./target/debug/ssd-decoration-proxy -- "$client"
