#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
ADDON_DIR="$REPO_DIR/FlipRadarSniper"
DATA_FILE="$ADDON_DIR/Data.lua"
REMOTE_URL="${FLIP_RADAR_URL:-https://flip-radar.sedprc.workers.dev}"
LOG_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/flip-radar-sniper"
LOG_FILE="$LOG_DIR/sync.log"

mkdir -p "$LOG_DIR"

{
  echo "[$(date -Iseconds)] Syncing FlipRadarSniper..."

  # Optional: pull latest addon code from git when --pull is passed
  if [[ "${1:-}" == "--pull" ]]; then
    if git -C "$REPO_DIR" diff --quiet && git -C "$REPO_DIR" diff --cached --quiet; then
      git -C "$REPO_DIR" pull --ff-only origin main || echo "git pull skipped"
    else
      echo "Working tree dirty; skipping git pull"
    fi
  fi

  TMP_FILE="${DATA_FILE}.tmp.$$"
  if curl -fsSL --max-time 20 "${REMOTE_URL}/api/addon-data.lua" -o "$TMP_FILE"; then
    if grep -q "^FlipRadarSniperData = {" "$TMP_FILE"; then
      mv -f "$TMP_FILE" "$DATA_FILE"
      COUNT="$(grep -c "^\s*\[" "$DATA_FILE" || true)"
      echo "[$(date -Iseconds)] Synced ${COUNT} targets -> $DATA_FILE"
    else
      rm -f "$TMP_FILE"
      echo "[$(date -Iseconds)] ERROR: unexpected payload from ${REMOTE_URL}/api/addon-data.lua"
      exit 1
    fi
  else
    rm -f "$TMP_FILE"
    echo "[$(date -Iseconds)] ERROR: failed to fetch ${REMOTE_URL}/api/addon-data.lua"
    exit 1
  fi
} >>"$LOG_FILE" 2>&1
