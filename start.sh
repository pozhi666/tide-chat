#!/usr/bin/env bash
# Tide 聊天室 一键启动脚本
# 用法：./start.sh            默认 3000 端口
#       PORT=8080 ./start.sh  指定端口
set -euo pipefail

cd "$(dirname "$0")"

green() { printf '\033[32m%s\033[0m\n' "$1"; }
yellow() { printf '\033[33m%s\033[0m\n' "$1"; }
red() { printf '\033[31m%s\033[0m\n' "$1"; }

# 1. 检查 Node.js
if ! command -v node >/dev/null 2>&1; then
  red "未找到 node，请先安装 Node.js 22.5 或更高版本：https://nodejs.org"
  exit 1
fi

NODE_MAJOR=$(node -p "process.versions.node.split('.')[0]")
NODE_MINOR=$(node -p "process.versions.node.split('.')[1]")
if [ "$NODE_MAJOR" -lt 22 ] || { [ "$NODE_MAJOR" -eq 22 ] && [ "$NODE_MINOR" -lt 5 ]; }; then
  red "当前 Node 版本 $(node -v) 过低，需要 >= 22.5（内置 node:sqlite）"
  exit 1
fi
green "Node $(node -v) ✓"

# 2. 依赖：SQLite 版本只需要 ws。发布包内置与锁文件同版本的离线副本。
ws_ready() {
  node -e 'const { WebSocketServer } = require(process.argv[1]); if (typeof WebSocketServer !== "function") process.exit(1)' "$1" >/dev/null 2>&1
}

if ! ws_ready ./node_modules/ws; then
  if ws_ready ./vendor/ws; then
    mkdir -p node_modules
    stage="$(mktemp -d node_modules/.ws-setup.XXXXXX)"
    cp -R vendor/ws "$stage/ws"
    if [ -e node_modules/ws ] || [ -L node_modules/ws ]; then
      mv node_modules/ws "$stage/previous"
      yellow "检测到不完整的 ws，旧目录已保留在 $stage/previous"
    fi
    if ! mv "$stage/ws" node_modules/ws; then
      if [ -e "$stage/previous" ] || [ -L "$stage/previous" ]; then
        mv "$stage/previous" node_modules/ws
      fi
      red "无法准备内置 ws 依赖"
      exit 1
    fi
    rmdir "$stage" 2>/dev/null || true
    yellow "已使用内置的离线依赖"
  else
    yellow "首次运行，正在安装运行依赖…"
    npm install --omit=dev --omit=optional --no-audit --no-fund
  fi
  if ! ws_ready ./node_modules/ws; then
    red "无法加载 ws 依赖，请检查安装结果"
    exit 1
  fi
fi
green "依赖就绪 ✓"

# 3. 配置
if [ ! -f .env ] && [ -f .env.example ]; then
  cp .env.example .env
  yellow "已根据 .env.example 生成 .env（可自行修改端口、上传上限等）"
fi

# 4. 启动
PORT="${PORT:-$(grep -E '^PORT=' .env 2>/dev/null | cut -d= -f2 || true)}"
PORT="${PORT:-3000}"

echo
green "启动 Tide 聊天室 → http://localhost:${PORT}"
echo "  按 Ctrl+C 停止"
echo

exec node server/index.js
