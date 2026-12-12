#!/usr/bin/env bash
# Build the headless workspace graph or a specified set of backend packages.
set -euo pipefail
if (( $# < 2 )); then
    echo "Usage: $0 <http(s) repository URL> <output directory> [plugin ...]" >&2
    exit 2
fi
base=$1
out=$2
shift 2
if (( $# == 0 )); then
    set -- ssh remote-tools credentials connections file-manager workspace
fi
exec python3 "$(dirname "$0")/package_all.py" "$base" "$out" --backend "$@"
