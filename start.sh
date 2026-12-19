#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "$0")"
PORT="${1:-8080}"

echo "启动 MoPai 墨排 (仅监听本机 127.0.0.1)..."
echo "访问 http://127.0.0.1:${PORT}"
echo ""

if command -v node >/dev/null 2>&1; then
  exec node bin/mopai.mjs serve --port "${PORT}"
elif command -v python3 >/dev/null 2>&1; then
  exec python3 -m http.server "${PORT}" --bind 127.0.0.1
else
  echo "错误：未找到 node 或 python3，请先安装 Node.js 22+。" >&2
  exit 1
fi
