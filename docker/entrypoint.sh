#!/usr/bin/env bash
set -euo pipefail

cd /workspace

if [[ ! -f package.json || ! -f package-lock.json ]]; then
  echo "[docker] package.json and package-lock.json must exist in /workspace." >&2
  exit 1
fi

mkdir -p node_modules

package_stamp="node_modules/.space-agent-package.json"
lockfile_stamp="node_modules/.space-agent-package-lock.json"
needs_install=0

if [[ ! -d node_modules/.bin ]]; then
  needs_install=1
elif [[ ! -f "$package_stamp" ]] || ! cmp -s package.json "$package_stamp"; then
  needs_install=1
elif [[ ! -f "$lockfile_stamp" ]] || ! cmp -s package-lock.json "$lockfile_stamp"; then
  needs_install=1
fi

if [[ "$needs_install" -eq 1 ]]; then
  echo "[docker] Installing npm dependencies..."
  npm install --omit=optional
  cp package.json "$package_stamp"
  cp package-lock.json "$lockfile_stamp"
fi

echo "[docker] Starting Space Agent on port ${PORT:-3000}."

exec node docker/watch-serve.mjs \
  "HOST=${HOST:-0.0.0.0}" \
  "PORT=${PORT:-3000}" \
  "WORKERS=${WORKERS:-1}" \
  "CUSTOMWARE_PATH="
