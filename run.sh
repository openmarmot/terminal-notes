#!/usr/bin/env bash
# Launch Terminal Notes (tabbed VTE terminal + notes).
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")"
exec python3 ./main.py "$@"
