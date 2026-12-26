#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
ADDON_SRC="$REPO_DIR/FlipRadarSniper"

DEFAULT_WOW_ADDONS="/home/ste/Games/battlenet/drive_c/Program Files (x86)/World of Warcraft/_forever_/Interface/AddOns"
WOW_ADDONS_DIR="${1:-${WOW_FOREVER_ADDONS_DIR:-$DEFAULT_WOW_ADDONS}}"
WOW_ADDONS_PARENT="/home/ste/code/wow-addons"
SYSTEMD_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"

chmod +x "$SCRIPT_DIR/sync-addon.sh"

# 1. Symlink into WoW Forever Interface/AddOns (same pattern as ForeverSessionTracker)
if [[ ! -d "$WOW_ADDONS_DIR" ]]; then
  echo "ERROR: WoW AddOns directory not found: $WOW_ADDONS_DIR" >&2
  exit 1
fi
ln -sfn "$ADDON_SRC" "$WOW_ADDONS_DIR/FlipRadarSniper"
echo "Linked WoW AddOns: $WOW_ADDONS_DIR/FlipRadarSniper -> $ADDON_SRC"

# 2. Mirror symlink alongside ForeverSessionTracker in ~/code/wow-addons (without touching fst's git)
if [[ -d "$WOW_ADDONS_PARENT" ]]; then
  ln -sfn "$ADDON_SRC" "$WOW_ADDONS_PARENT/FlipRadarSniper"
  if [[ -f "$WOW_ADDONS_PARENT/.git/info/exclude" ]]; then
    grep -qxF "FlipRadarSniper" "$WOW_ADDONS_PARENT/.git/info/exclude" || echo "FlipRadarSniper" >>"$WOW_ADDONS_PARENT/.git/info/exclude"
  fi
  echo "Linked side-by-side: $WOW_ADDONS_PARENT/FlipRadarSniper -> $ADDON_SRC"
fi

# 3. Install systemd --user timer (syncs fresh targets every 15 minutes + pulls git updates)
mkdir -p "$SYSTEMD_DIR"

cat >"$SYSTEMD_DIR/flip-radar-addon.service" <<EOF
[Unit]
Description=Sync FlipRadarSniper code (git) and live v3 targets (Data.lua)
After=network-online.target

[Service]
Type=oneshot
WorkingDirectory=$REPO_DIR
ExecStart=$SCRIPT_DIR/sync-addon.sh --pull
EOF

cat >"$SYSTEMD_DIR/flip-radar-addon.timer" <<EOF
[Unit]
Description=Refresh FlipRadarSniper addon and targets every 15 minutes

[Timer]
OnBootSec=1min
OnUnitActiveSec=15min
Persistent=true

[Install]
WantedBy=timers.target
EOF

systemctl --user daemon-reload
systemctl --user enable --now flip-radar-addon.timer

echo "systemd timer enabled: flip-radar-addon.timer (every 15 minutes)"
echo "Log file: ${XDG_STATE_HOME:-$HOME/.local/state}/flip-radar-sniper/sync.log"
