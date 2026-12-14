#!/bin/sh
# Arguments from launch.ts: CPU seconds, network profile, Node, runner, exchange directory.
ulimit -t "$1"
profile=$2
node=$(command -v "$3") || { echo "toolscript-mcp: $3: not found" >&2; exit 127; }
case $(head -c 2 "$node") in "#!") node=$("$node" -p process.execPath) || exit 127 ;; esac
set -- env -i "$node" --permission --allow-fs-read="$4" --allow-fs-read="$5" "$4" "$5"
if [ -x /usr/bin/sandbox-exec ]; then
  exec /usr/bin/sandbox-exec -p "$profile" "$@"
fi
if unshare -rn true 2>/dev/null; then
  exec unshare -rn "$@"
fi
exec "$@"
