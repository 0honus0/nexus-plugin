#!/usr/bin/env bash
# Run only in a fresh network namespace. Never export the operator's desktop.
set -euo pipefail
cd "$(dirname "$0")/../../.."
: "${NEXUS_TEST_CATALOG:?Set the absolute path to the built catalog}"
if [[ "$(ip -o link show | awk -F': ' '{print $2}')" != lo ]]; then
    echo 'Use a loopback-only network namespace' >&2
    exit 1
fi
if [[ -z "$(ip -o link show up dev lo)" ]]; then ip link set lo up; fi
export NEXUS_TEST_HOST="${NEXUS_TEST_HOST:-$PWD/../host/dist/nexus}"
if [[ ! -x "$NEXUS_TEST_HOST" ]]; then
    echo 'Set NEXUS_TEST_HOST to the compiled native Nexus executable' >&2
    exit 1
fi
umask 077
work=$(mktemp -d)
trap 'rm -r -- "$work"' EXIT
export PLAYWRIGHT_BROWSERS_PATH="${PLAYWRIGHT_BROWSERS_PATH:-$HOME/.cache/ms-playwright}"
export HOME="$work" XDG_CONFIG_HOME="$work/config" XDG_DATA_HOME="$work/data"
winpr-hash3 -u local -p isolated-only -f sam >"$work/fixture.sam"
export NEXUS_TEST_RDP_XVFB=1
xvfb-run -a -s '-screen 0 1024x768x24 -nolisten tcp' bash -euc '
    python3 plugins/remote-desktop/tests/display.py &
    app=$!
    freerdp-shadow-cli3 /bind-address:127.0.0.1 /port:33389 /sec:nla \
        /sam-file:"$HOME/fixture.sam" /log-level:WARN >"$HOME/server.log" 2>&1 &
    server=$!
    trap "kill $server $app 2>/dev/null || true" EXIT
    for i in {1..100}; do
        kill -0 "$server" "$app"
        if ss -ltnH "sport = :33389" | grep -q 127.0.0.1; then
            node plugins/remote-desktop/tests/browser.mjs
            exit 0
        fi
        sleep 0.05
    done
    echo "FreeRDP failed to start" >&2
    exit 1
'
