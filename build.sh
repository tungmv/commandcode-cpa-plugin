#!/usr/bin/env bash
# Rebuild the CLIProxyAPI quota plugin, then restart the host to load it.
# Run from the plugin directory (or set PLUGIN_DIR).
set -euo pipefail
cd "$(dirname "$0")"

CGO_ENABLED=1 go build -buildmode=c-shared -o commandcode.so .
echo "built commandcode.so"

# Optional: load it immediately when running on the target host.
if command -v systemctl >/dev/null 2>&1; then
	systemctl --user restart cliproxyapi || true
	sleep 3
	journalctl --user -u cliproxyapi --no-pager -n 40 -o cat \
		| grep -E "plugin registered|plugin loaded|plugin .*error" | tail -3 || true
fi
