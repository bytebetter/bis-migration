#!/usr/bin/env bash
#
# Thin wrapper: checks Node + pg, then runs master-data-sync.mjs.
# Usage: ./scripts/sync.sh list|diff|apply|help  (see help)

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if ! command -v node >/dev/null 2>&1; then
  echo "ERROR: node not found (need Node >= 20)." >&2
  exit 2
fi

# pg is a root dependency of bis-migration (npm ci at repo root)
dir="$SCRIPT_DIR"
found=0
while [[ "$dir" != "/" ]]; do
  if [[ -d "$dir/node_modules/pg" ]]; then found=1; break; fi
  dir="$(dirname "$dir")"
done
if [[ "$found" != "1" ]]; then
  echo "ERROR: 'pg' not installed. Run 'npm ci' at the bis-migration repo root first." >&2
  exit 2
fi

exec node "${SCRIPT_DIR}/master-data-sync.mjs" "$@"
