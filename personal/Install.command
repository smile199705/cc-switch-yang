#!/bin/bash
set -euo pipefail
SOURCE_DIR="$(cd -- "$(dirname -- "$0")" && pwd)"
SOURCE_APP="$SOURCE_DIR/CC Switch.app"
DEST_APP='/Applications/CC Switch.app'
BACKUP_DIR="$HOME/Applications/CC-Switch-Yang-Backups/$(date +%Y%m%dT%H%M%S)"
mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"
if [[ -d "$DEST_APP" ]]; then /usr/bin/ditto "$DEST_APP" "$BACKUP_DIR/CC Switch.app"; fi
LABEL="gui/$(id -u)/ai.ddit.cc-switch-compat.guard"
/bin/launchctl bootout "$LABEL" 2>/dev/null || true
/usr/bin/pkill -TERM -f '^/Applications/CC Switch.app/Contents/MacOS/cc-switch' || true
if [[ -d "$DEST_APP" ]]; then mv "$DEST_APP" "$BACKUP_DIR/Replaced.app"; fi
/usr/bin/ditto "$SOURCE_APP" "$DEST_APP"
/usr/bin/codesign --verify --deep --strict "$DEST_APP"
COMPAT="$DEST_APP/Contents/Resources/compat-service"
export PATH="$COMPAT:/opt/homebrew/bin:/usr/local/bin:$PATH"
if [[ -f "$HOME/.codex/gateway-auth.json" ]]; then
  python3 "$COMPAT/install.py"
  python3 "$COMPAT/configure-claude-gateway.py"
else
  echo '应用已安装；配置本机网关后，可运行应用内 compat-service/install.py 启用兼容服务。'
fi
/usr/bin/open -g -a "$DEST_APP"
echo "CC Switch Yang 已安装。原版备份：$BACKUP_DIR"
