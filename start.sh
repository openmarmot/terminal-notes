#!/usr/bin/env bash
# Start Terminal Notes. Checks Node and python3, sets the password on first
# run, then runs the server with Node's type stripping (no build step).
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")"
umask 077

MIN_NODE="22.6.0"

if ! command -v node >/dev/null 2>&1; then
  echo "node is required (Node.js >= ${MIN_NODE})." >&2
  exit 1
fi

node_ver="$(node -p "process.versions.node")"
if ! sort -V -C <<<"${MIN_NODE}"$'\n'"${node_ver}"; then
  echo "Node.js >= ${MIN_NODE} is required, found ${node_ver}." >&2
  exit 1
fi

if ! command -v python3 >/dev/null 2>&1; then
  echo "python3 is required (stdlib pty helper; no pip packages)." >&2
  exit 1
fi

CONFIG_DIR="${TN_CONFIG_DIR:-${HOME}/.config/terminal-notes}"
SET_PW=0
PASS_ARGS=()
has_config=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --set-password)
      SET_PW=1
      shift
      ;;
    --config-dir)
      CONFIG_DIR="$2"
      PASS_ARGS+=("--config-dir" "$2")
      has_config=1
      shift 2
      ;;
    --config-dir=*)
      CONFIG_DIR="${1#*=}"
      PASS_ARGS+=("$1")
      has_config=1
      shift
      ;;
    *)
      PASS_ARGS+=("$1")
      shift
      ;;
  esac
done

if [[ "$has_config" -eq 0 ]]; then
  PASS_ARGS+=("--config-dir" "$CONFIG_DIR")
fi

setup_password() {
  if [[ ! -t 0 ]]; then
    echo "Password setup needs an interactive terminal. Run ./start.sh from a shell." >&2
    exit 1
  fi
  echo "The password hash is stored in ${CONFIG_DIR} (mode 0600), not in the repo."
  local pass pass2
  while true; do
    read -r -s -p "Password (min 8 characters): " pass
    echo
    read -r -s -p "Confirm password: " pass2
    echo
    if [[ "$pass" != "$pass2" ]]; then
      echo "Passwords do not match." >&2
      continue
    fi
    if [[ ${#pass} -lt 8 ]]; then
      echo "Use at least 8 characters." >&2
      continue
    fi
    break
  done
  printf '%s' "$pass" | node --experimental-strip-types ./server/main.ts --set-password-stdin --config-dir "$CONFIG_DIR"
  unset pass pass2
}

if [[ "$SET_PW" -eq 1 ]] || [[ ! -f "${CONFIG_DIR}/auth.json" ]]; then
  setup_password
  if [[ "$SET_PW" -eq 1 ]]; then
    echo "Password updated."
    exit 0
  fi
fi

exec node --experimental-strip-types ./server/main.ts "${PASS_ARGS[@]}"
