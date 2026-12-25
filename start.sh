#!/usr/bin/env bash
# 打开三个臭皮匠控制台（macOS / Linux）
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
if ! command -v node >/dev/null 2>&1; then
  # 双击打开时 PATH 往往不全，补上常见位置
  export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$HOME/.volta/bin"
fi
command -v node >/dev/null 2>&1 || { echo "没找到 Node.js，请先安装 20 以上版本：https://nodejs.org"; exit 1; }
exec node "$DIR/scripts/node-bootstrap.cjs" "$DIR/scripts/cli-bridge-cli.mjs" "$@"
