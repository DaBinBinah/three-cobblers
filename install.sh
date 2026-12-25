#!/usr/bin/env bash
set -euo pipefail

SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
TARGET_DIR="${HOME}/.gemini/config/plugins/three-cobblers"

echo "=== 安装三个臭皮匠 (Three Cobblers) ==="

if ! command -v node >/dev/null 2>&1; then
  echo "[错误] 未检测到 Node.js，请先安装 Node.js >= 20（建议 >= 22）。"
  exit 1
fi
NODE_VER="$(node -v)"
MODERN_NODE="$(node "$SRC_DIR/scripts/node-bootstrap.cjs" --find-node 2>/dev/null || true)"
if [ -z "$MODERN_NODE" ]; then
  echo "[错误] 当前 Node.js 为 ${NODE_VER}，且未找到 >= 20 的可用运行时（NVM / fnm / Volta / PATH）。"
  exit 1
fi
echo "[OK] 检测到 Node.js: ${NODE_VER}（插件运行时: ${MODERN_NODE}）"

mkdir -p "$TARGET_DIR"
TARGET_REAL="$(cd "$TARGET_DIR" && pwd -P)"
if [ "$SRC_DIR" = "$TARGET_REAL" ]; then
  echo "[OK] 源码已在目标插件目录内，跳过文件复制: $TARGET_DIR"
else
  for item in plugin.json mcp_config.json package.json .claude-plugin README.md README_EN.md CHANGELOG.md LICENSE start.sh start.command start.cmd install.sh install.ps1 assets docs extras lib scripts sidecars skills rules; do
    if [ -d "$SRC_DIR/$item" ]; then
      mkdir -p "$TARGET_DIR/$item"
      cp -R "$SRC_DIR/$item/." "$TARGET_DIR/$item/"
    elif [ -e "$SRC_DIR/$item" ]; then
      cp -f "$SRC_DIR/$item" "$TARGET_DIR/$item"
    fi
  done
  # 1.0 留下的、现在已经不用的文件
  for old in start-web-mcp.cmd start-web-mcp.ps1 start-web-mcp.sh lib/acp-client.mjs lib/mcp-app-bridge.min.js scripts/web-gateway.mjs scripts/web-mcp-launcher.mjs; do
    rm -f "$TARGET_DIR/$old"
  done
  echo "[OK] 已复制到: $TARGET_DIR"
fi

chmod +x "$TARGET_DIR/start.sh" "$TARGET_DIR/start.command" "$TARGET_DIR/scripts/node-bootstrap.cjs" "$TARGET_DIR/scripts/cli-bridge-cli.mjs" "$TARGET_DIR/scripts/self-test.mjs" 2>/dev/null || true

SYNC_OUT="$(node "$TARGET_DIR/scripts/node-bootstrap.cjs" "$TARGET_DIR/scripts/cli-bridge-cli.mjs" install-sync 2>&1 || true)"
case "$SYNC_OUT" in *'"skipped":true'*) ;; *) echo "[DSH 配置检查] $SYNC_OUT" ;; esac

node "$TARGET_DIR/scripts/node-bootstrap.cjs" "$TARGET_DIR/scripts/setup.mjs"
echo "用 Antigravity 的话，重启它，右侧栏会出现「三个臭皮匠」。"
