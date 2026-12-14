#!/usr/bin/env bash
# 一键自愈：代码 -> 数据 -> 服务 -> frpc -> 健康自检
# 每个决定都会打一条 [bootstrap] 分支日志，事后能看出走了哪条路。
set -uo pipefail

PROJ_DIR="${PROJ_DIR:-$(cd "$(dirname "$0")/.." && pwd)}"
PORT="${PORT:-3000}"
HOST="${HOST:-0.0.0.0}"
LOG_DIR="${LOG_DIR:-$PROJ_DIR/logs}"
mkdir -p "$LOG_DIR" "$PROJ_DIR/data"
BOOT_LOG="$LOG_DIR/bootstrap.log"

# 本机地址别走代理（沙箱里 HTTP_PROXY 指向 MITM，访问 127.0.0.1 会被挡）
fetch() {
  local url="$1" out="$2"
  local -a args=(-fsSL --max-time 300)
  case "$url" in
    http://127.0.0.1*|http://localhost*|https://127.0.0.1*|https://localhost*)
      # 必须整体引号，否则 * 会被 shell 当通配符展开成当前目录的文件名
      args+=(--noproxy '*')
      ;;
  esac
  curl "${args[@]}" "$url" -o "$out"
}

log() { local line="$(date -u '+%Y-%m-%dT%H:%M:%SZ') [bootstrap] $*"; echo "$line"; echo "$line" >> "$BOOT_LOG"; }
die() { log "失败：$*"; exit 1; }

health_json() {
  curl -s --max-time 4 "http://127.0.0.1:$PORT/api/health" 2>/dev/null
}
healthy() { health_json | grep -q '"ok":true'; }

# 1. 代码
if [ -f "$PROJ_DIR/server/index.js" ] && [ -f "$PROJ_DIR/package.json" ]; then
  log "代码分支：已有代码，跳过取包（$PROJ_DIR）"
else
  SRC="${BOOTSTRAP_PKG_ZIP:-}"
  if [ -z "$SRC" ]; then
    for c in "$PROJ_DIR"/dist/*.zip "$PROJ_DIR"/../聊天室项目.zip "$PROJ_DIR"/聊天室项目.zip; do
      [ -f "$c" ] && SRC="$c" && break
    done
  fi
  if [ -n "$SRC" ] && [ -f "$SRC" ]; then
    log "代码分支：从本地包解压 $SRC"
    unzip -q -o "$SRC" -d "$PROJ_DIR" || die "解压失败 $SRC"
  elif [ -n "${BOOTSTRAP_PKG_URL:-}" ]; then
    log "代码分支：从 URL 下载 $BOOTSTRAP_PKG_URL"
    tmp="$(mktemp -d)"; fetch "$BOOTSTRAP_PKG_URL" "$tmp/pkg.zip" || die "下载失败"
    unzip -q -o "$tmp/pkg.zip" -d "$PROJ_DIR" || die "解压失败"
    rm -rf "$tmp"
  else
    die "没有代码也没有可用包来源（设置 BOOTSTRAP_PKG_ZIP 或 BOOTSTRAP_PKG_URL）"
  fi
fi

# 运行期依赖：ws 用仓库里的离线副本，避免联网装包
if [ ! -d "$PROJ_DIR/node_modules/ws" ]; then
  if [ -d "$PROJ_DIR/vendor/ws" ]; then
    mkdir -p "$PROJ_DIR/node_modules"
    cp -r "$PROJ_DIR/vendor/ws" "$PROJ_DIR/node_modules/ws"
    log "依赖分支：从 vendor/ws 复制 ws"
  else
    log "依赖分支：缺少 vendor/ws，按已安装依赖继续"
  fi
fi

# 2. 数据
if [ -s "$PROJ_DIR/data/tide.db" ]; then
  log "数据分支：现有库可用，跳过恢复（$(stat -c%s "$PROJ_DIR/data/tide.db") 字节）"
else
  ZIP="${BOOTSTRAP_DATA_ZIP:-}"
  if [ "${BOOTSTRAP_DATA_OFF:-0}" = "1" ]; then
    ZIP=""
    log "数据分支：BOOTSTRAP_DATA_OFF=1，不找备份"
  elif [ -z "$ZIP" ]; then
    for c in "$PROJ_DIR/data/聊天室数据备份.zip" "$PROJ_DIR/聊天室数据备份.zip" "$PROJ_DIR"/../聊天室数据备份.zip "$PROJ_DIR"/data/publish/聊天室数据备份.zip; do
      [ -f "$c" ] && ZIP="$c" && break
    done
  fi
  if [ -z "$ZIP" ] && [ -n "${BOOTSTRAP_DATA_URL:-}" ]; then
    ZIP="$(mktemp -d)/data.zip"
    log "数据分支：从 URL 下载备份 $BOOTSTRAP_DATA_URL"
    fetch "$BOOTSTRAP_DATA_URL" "$ZIP" || { ZIP=""; log "数据分支：下载失败，按空库启动"; }
  fi
  if [ -n "$ZIP" ] && [ -f "$ZIP" ]; then
    if unzip -q -o "$ZIP" -d "$PROJ_DIR/data"; then
      if [ -s "$PROJ_DIR/data/tide.db" ]; then
        log "数据分支：从备份恢复 $ZIP（$(stat -c%s "$PROJ_DIR/data/tide.db") 字节）"
      else
        log "数据分支：归档里没有 tide.db，按空库启动"
      fi
    else
      log "数据分支：归档解压失败，按空库启动"
    fi
  else
    log "数据分支：没有可用备份，按空库启动（首次运行会写入种子数据）"
  fi
fi

# 3. 服务
if healthy; then
  log "服务分支：$PORT 端口已健康，跳过启动"
else
  if curl -s --max-time 2 "http://127.0.0.1:$PORT/" >/dev/null 2>&1; then
    log "服务分支：端口被占用但健康检查不通，先停掉旧进程"
    pid="$(ss -ltnp 2>/dev/null | awk -v p=":$PORT" '$4 ~ p {print $6}' | sed 's/.*pid=\([0-9]*\).*/\1/' | head -1)"
    [ -n "${pid:-}" ] && kill -TERM "$pid" 2>/dev/null && sleep 2
  fi
  log "服务分支：启动 node server/index.js（$HOST:$PORT）"
  # setsid：让服务脱离当前会话，脚本退出后它继续活着，调用方也不会被它拖住
  ( cd "$PROJ_DIR" && PORT="$PORT" HOST="$HOST" \
      PUBLIC_URL="${PUBLIC_URL:-http://localhost:$PORT}" LOG_FORMAT="${LOG_FORMAT:-pretty}" \
      setsid node server/index.js < /dev/null >> "$LOG_DIR/server.log" 2>&1 & )
  for i in $(seq 1 40); do sleep 0.5; healthy && break; done
  healthy || die "服务启动后健康检查失败，看 $LOG_DIR/server.log"
  log "服务分支：启动完成，健康检查通过"
fi

# 4. frpc：清空代理变量直连，别走 8080 的 MITM
FRP_ENABLED="${FRP_ENABLED:-1}"
if [ "$FRP_ENABLED" = "0" ]; then
  log "frpc 分支：FRP_ENABLED=0，跳过"
else
  FRPC_BIN="${FRPC_BIN:-}"
  if [ -z "$FRPC_BIN" ]; then
    for c in "$PROJ_DIR/bin/frpc" "$PROJ_DIR"/../frp_*/frpc "$(command -v frpc 2>/dev/null || true)"; do
      [ -x "${c:-}" ] && FRPC_BIN="$c" && break
    done
  fi
  if { [ -z "$FRPC_BIN" ] || [ ! -x "$FRPC_BIN" ]; } && [ -n "${FRP_ARCHIVE_URL:-}" ]; then
    log "frpc 分支：本地没有二进制，从 FRP_ARCHIVE_URL 下载 $FRP_ARCHIVE_URL"
    mkdir -p "$PROJ_DIR/bin"
    if fetch "$FRP_ARCHIVE_URL" "$LOG_DIR/frp.tar.gz" \
       && tar xzf "$LOG_DIR/frp.tar.gz" -C "$PROJ_DIR/bin" --strip-components=1 2>/dev/null; then
      FRPC_BIN="$PROJ_DIR/bin/frpc"
      [ -x "$FRPC_BIN" ] && log "frpc 分支：下载解压完成" || { FRPC_BIN=""; log "frpc 分支：归档里没有 frpc"; }
    else
      log "frpc 分支：下载或解压失败，跳过公网隧道"
    fi
  fi
  if [ -z "$FRPC_BIN" ] || [ ! -x "$FRPC_BIN" ]; then
    log "frpc 分支：找不到 frpc 二进制，跳过公网隧道（服务本身已在本机可用）"
  elif pgrep -f "frpc -c $LOG_DIR/frpc.toml" >/dev/null 2>&1; then
    log "frpc 分支：已经在运行，跳过"
  else
    cat > "$LOG_DIR/frpc.toml" <<TOML
serverAddr = "${FRP_SERVER_ADDR:-120.76.139.101}"
serverPort = ${FRP_SERVER_PORT:-1210}
user = "${FRP_USER:-}"
loginFailExit = false
transport.heartbeatInterval = 10
transport.heartbeatTimeout = 60

[[proxies]]
type = "tcp"
name = "${FRP_PROXY_NAME:-tide}"
localIP = "127.0.0.1"
localPort = $PORT
remotePort = ${FRP_REMOTE_PORT:-27801}
transport.useEncryption = true
transport.useCompression = true
TOML
    log "frpc 分支：启动隧道 -> ${FRP_SERVER_ADDR:-120.76.139.101}:${FRP_REMOTE_PORT:-27801}（已清空 HTTP(S)_PROXY）"
    ( cd "$LOG_DIR" && env -u HTTP_PROXY -u HTTPS_PROXY -u ALL_PROXY -u http_proxy -u https_proxy -u all_proxy \
        setsid "$FRPC_BIN" -c "$LOG_DIR/frpc.toml" < /dev/null >> "$LOG_DIR/frpc.log" 2>&1 & )
    sleep 3
    if grep -q "start proxy success" "$LOG_DIR/frpc.log" 2>/dev/null; then
      log "frpc 分支：隧道建立成功"
    else
      log "frpc 分支：已启动但没看到 start proxy success，检查 $LOG_DIR/frpc.log"
    fi
  fi
fi

# 5. 健康自检
H="$(health_json)"
VER="$(printf '%s' "$H" | sed -n 's/.*"version":"\([^"]*\)".*/\1/p')"
DB="$(printf '%s' "$H" | sed -n 's/.*"db":"\([^"]*\)".*/\1/p')"
HOME_CODE="$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "http://127.0.0.1:$PORT/" 2>/dev/null)"
META_CODE="$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "http://127.0.0.1:$PORT/api/meta" 2>/dev/null)"
log "自检：version=${VER:-?} db=${DB:-?} 首页=${HOME_CODE} meta=${META_CODE}"
[ "$HOME_CODE" = "200" ] && [ "$DB" = "ok" ] || die "自检未通过"
log "自检通过，可以用了 -> http://127.0.0.1:$PORT/"
