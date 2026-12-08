#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LAUNCHER="${ROOT_DIR}/danzz-computer"
ICON_PATH="${ROOT_DIR}/apps/desktop/src-tauri/icons/128x128.png"
APP_DIR="${XDG_DATA_HOME:-${HOME}/.local/share}/applications"
DESKTOP_FILE="${APP_DIR}/vanta.desktop"
LEGACY_DESKTOP_FILE="${APP_DIR}/danzz-computer.desktop"

if [[ ! -x "${LAUNCHER}" ]]; then
  echo "Error: launcher tidak ditemukan atau tidak executable: ${LAUNCHER}" >&2
  exit 1
fi

mkdir -p "${APP_DIR}"
rm -f "${LEGACY_DESKTOP_FILE}"

cat > "${DESKTOP_FILE}" <<EOF
[Desktop Entry]
Name=Vanta
Comment=Local Desktop Automation Workbench
Exec=${LAUNCHER}
Icon=${ICON_PATH}
Terminal=false
Type=Application
Categories=Utility;
StartupWMClass=danzz-desktop
EOF

if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database "${APP_DIR}" >/dev/null 2>&1 || true
fi

echo "Installed GNOME desktop launcher: ${DESKTOP_FILE}"
