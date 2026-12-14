#!/usr/bin/env bash
# Build all browser assets and independent native plugins.
set -euo pipefail
if [[ $# != 2 || "$2" != /* ]]; then
    echo "Usage: $0 <http(s) repository URL> <absolute output directory>" >&2
    exit 2
fi
cd "$(dirname "$0")/.."
if [[ ! -d ../host/node_modules ]]; then pnpm --dir ../host install --frozen-lockfile; fi
pnpm --dir ../host build:sdk
pnpm install --frozen-lockfile
python3 scripts/release.py check --sdk node_modules/nexus-terminal
pnpm typecheck
pnpm build
exec python3 scripts/package_all.py "$1" "$2"
