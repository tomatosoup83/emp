#!/usr/bin/env bash
set -euo pipefail

PI_HOST="${PI_HOST:-root@192.168.1.68}"
PI_DIR="${PI_DIR:-/root/emp}"
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

CONTROL_SOCKET="$(mktemp -u /tmp/emp-deploy-ssh.XXXXXX)"
SSH_OPTS=(-o ControlMaster=auto -o "ControlPath=${CONTROL_SOCKET}" -o ControlPersist=60)

cleanup() {
  ssh -O exit -o "ControlPath=${CONTROL_SOCKET}" "${PI_HOST}" >/dev/null 2>&1 || true
  rm -f "${CONTROL_SOCKET}"
}
trap cleanup EXIT

echo "Syncing ${ROOT_DIR} -> ${PI_HOST}:${PI_DIR}..."
rsync -az --no-owner --no-group --delete \
  --exclude '.git' \
  --exclude '.DS_Store' \
  --exclude 'node_modules' \
  --exclude 'dist' \
  --exclude 'src-tauri' \
  --exclude 'references' \
  --exclude 'rewrite' \
  --exclude '__pycache__' \
  --exclude 'dev_server.py' \
  --exclude 'ideas.md' \
  --exclude 'package.json' \
  --exclude 'package-lock.json' \
  --exclude 'scripts' \
  -e "ssh ${SSH_OPTS[*]}" \
  "${ROOT_DIR}/" "${PI_HOST}:${PI_DIR}/"

echo "Rebuilding and restarting emp container on ${PI_HOST}..."
ssh "${SSH_OPTS[@]}" "${PI_HOST}" "cd '${PI_DIR}' && docker compose up -d --build"

echo "Done! emp is live on port 6767."
