#!/usr/bin/env bash
# Antigravity Workbench — macOS Apple Silicon 零 Xcode 一键本地安装/更新脚本
# 用法: bash install-mac.sh [--sync-user] [--no-relaunch] [--no-open]
set -euo pipefail

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "[ERROR] 此脚本仅适用于 macOS。" >&2
  exit 1
fi

SYNC_USER=0
NO_RELAUNCH=0
NO_OPEN=0

for arg in "$@"; do
  case "$arg" in
    --sync-user)
      SYNC_USER=1
      ;;
    --no-relaunch)
      NO_RELAUNCH=1
      ;;
    --no-open)
      NO_OPEN=1
      ;;
    -h|--help)
      cat <<'EOF'
Antigravity Workbench macOS 一键安装脚本（无需 Xcode / Git）

用法:
  bash install-mac.sh [选项]

选项:
  --sync-user    用安装包内的 user/ 配置覆盖本机已有的运行配置
  --no-relaunch  缺失时仍安装，但不启动或重启 Antigravity
  --no-open      安装完成后不自动打开「Antigravity 控制台.app」
EOF
      exit 0
      ;;
    *)
      echo "[ERROR] 未知参数: $arg" >&2
      exit 1
      ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORKSPACE_DIR="${HOME}/.gemini/antigravity/workbench-source"
APP_NAME="Antigravity 控制台.app"
APP_BUNDLE_ID="com.antigravity.workbench-control"
SRC_APP="${SCRIPT_DIR}/${APP_NAME}"

if [[ ! -f "${SCRIPT_DIR}/install.mjs" || ! -f "${SCRIPT_DIR}/core/daemon.mjs" ]]; then
  echo "[ERROR] 当前目录缺少 install.mjs 或 core/daemon.mjs，请在解压后的安装包目录中运行本脚本。" >&2
  exit 1
fi

NODE_ROOT="$HOME/.gemini/antigravity/runtime"
MANAGED_NODE="$NODE_ROOT/node/bin/node"

# 以下下载与解压函数也由 macOS 控制台构建时嵌入。
native_arch() {
  if [[ "$(sysctl -in sysctl.proc_translated 2>/dev/null)" == 1 ]]; then
    echo arm64
  else
    uname -m
  fi
}

cleanup_node_staging() {
  # 仅清理由强退等原因遗留超过 24 小时的暂存目录，跳过本次目录和符号链接。
  local current="$1"
  /usr/bin/find -P "$(dirname "$current")" -mindepth 1 -maxdepth 1 -type d \
    -name '.staging-?*' ! -name "$(basename "$current")" -mmin +1440 \
    -exec /bin/rm -rf {} + || echo "部分陈旧 Node.js 暂存目录清理失败，请检查权限" >&2
}

node_content_length() {
  awk '/^HTTP\// {n=""} tolower($1)=="content-length:" {n=$2} END {sub(/\r$/, "", n); print n}' "$1"
}

download_node_file() {
  local url="$1" dest="$2" limit="$3" headers="$2.headers" start=$SECONDS
  local pid size total elapsed
  # 禁用 curl 配置和重定向，额外截断无 Content-Length 的流。
  (/usr/bin/curl -q -fsS --proto '=https' --connect-timeout 15 --max-time 300 \
    --max-filesize "$limit" -D "$headers" "$url" | head -c "$((limit+1))" >"$dest") &
  pid=$!
  while kill -0 "$pid" 2>/dev/null; do
    sleep 0.5
    if [[ -s "$dest" && -f "$headers" ]]; then
      size=$(stat -f%z "$dest")
      total=$(node_content_length "$headers")
      elapsed=$((SECONDS-start))
      awk -v n="$size" -v t="$total" -v s="$elapsed" 'BEGIN {
        printf "Node.js %s %.2f MB · %.2f MB/s\n", (t>0?sprintf("%.1f%%",100*n/t):"下载中"), n/1048576, n/1048576/(s?s:0.5)
      }' >&2
    fi
  done
  wait "$pid" || { echo "Node.js 下载失败，请检查网络、超时、文件大小和写入权限" >&2; return 1; }
  size=$(stat -f%z "$dest")
  total=$(node_content_length "$headers")
  [[ "$(awk '/^HTTP\// {code=$2} END {sub(/\r$/, "", code); print code}' "$headers")" == 200 &&
     "$size" -gt 0 && "$size" -le "$limit" && ( -z "$total" || "$size" == "$total" ) ]] ||
    { echo "Node.js 响应异常、发生重定向或下载长度不符" >&2; return 1; }
}

node_release() {
  local arch="$1" line
  local pattern="^([0-9a-fA-F]{64})[[:space:]]+(node-v(22\.([0-9]+)\.[0-9]+)-darwin-${arch}\.tar\.gz)$"
  while IFS= read -r line || [[ -n "$line" ]]; do
    if [[ "$line" =~ $pattern ]] && (( 10#${BASH_REMATCH[4]} >= 13 )); then
      printf '%s %s %s\n' "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}" "${BASH_REMATCH[3]}"
      return
    fi
  done
  echo "未找到符合要求的官方 Node.js 22.x (>= 22.13.0)" >&2
  return 1
}

fetch_node() {
  local arch hash filename version
  case "$(native_arch)" in
    arm64) arch=arm64 ;;
    x86_64) arch=x64 ;;
    *) echo "不支持的 Mac 芯片架构" >&2; return 1 ;;
  esac
  download_node_file https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt sums 1048576
  read -r hash filename version < <(node_release "$arch" <sums)
  download_node_file "https://nodejs.org/dist/v$version/$filename" node.tar.gz 134217728
  printf '%s\n' "$hash"
}

extract_node() {
  /usr/bin/tar -tzf node.tar.gz | awk -F/ '/^\// {exit 1} {for(i=1;i<=NF;i++) if($i=="..") exit 1}' ||
    { echo "Node.js 压缩包路径非法或包已损坏" >&2; return 1; }
  mkdir node
  /usr/bin/tar -xzf node.tar.gz --strip-components=1 -C node
}

install_private_node() (
  set -euo pipefail
  umask 077
  # Bash 3.2 在 EXIT trap 前释放 local 变量，stage 保留在此子 Shell 内。
  local hash backup
  mkdir -p "$NODE_ROOT"
  stage=$(mktemp -d "$NODE_ROOT/.staging-XXXXXXXX")
  backup="$NODE_ROOT/.bak-${stage##*-}"
  trap 'rm -rf "$stage"' EXIT
  cleanup_node_staging "$stage"
  cd "$stage"
  fetch_node >checksum
  read -r hash <checksum
  printf '%s  node.tar.gz\n' "$hash" | /usr/bin/shasum -a 256 -c - ||
    { echo "Node.js SHA-256 校验失败" >&2; exit 1; }
  extract_node
  is_supported_node "$stage/node/bin/node" || { echo "解压后的 Node.js 版本不合格" >&2; exit 1; }
  if [[ -e "$NODE_ROOT/node" || -L "$NODE_ROOT/node" ]]; then
    mv "$NODE_ROOT/node" "$backup"
  fi
  if ! mv "$stage/node" "$NODE_ROOT/node"; then
    if [[ -e "$backup" || -L "$backup" ]]; then mv "$backup" "$NODE_ROOT/node"; fi
    echo "无法部署 Node.js，请检查目录权限" >&2
    exit 1
  fi
  if [[ -e "$backup" || -L "$backup" ]]; then rm -rf "$backup" 2>/dev/null || true; fi
)

is_supported_node() {
  local bin="$1"
  [[ -x "$bin" ]] || return 1
  local version
  version=$("$bin" -p 'process.versions.node' 2>/dev/null) || return 1
  [[ "$version" =~ ^([0-9]+)\.([0-9]+)\.[0-9]+$ ]] || return 1
  (( 10#${BASH_REMATCH[1]} > 22 || (10#${BASH_REMATCH[1]} == 22 && 10#${BASH_REMATCH[2]} >= 13) ))
}

resolve_node() {
  local cand=""
  if is_supported_node "$MANAGED_NODE"; then echo "$MANAGED_NODE"; return; fi
  if command -v node >/dev/null 2>&1; then
    cand="$(command -v node)"
    if is_supported_node "$cand"; then
      printf '%s\n' "$cand"
      return 0
    fi
  fi

  local fixed_candidates=(
    "/opt/homebrew/bin/node"
    "/usr/local/bin/node"
    "${HOME}/.volta/bin/node"
    "${HOME}/.asdf/shims/node"
    "${HOME}/.local/share/mise/shims/node"
  )
  for cand in "${fixed_candidates[@]}"; do
    if is_supported_node "$cand"; then
      printf '%s\n' "$cand"
      return 0
    fi
  done

  local version_dirs=(
    "${HOME}/.nvm/versions/node"
    "${HOME}/.fnm/node-versions"
  )
  for root in "${version_dirs[@]}"; do
    [[ -d "$root" ]] || continue
    while IFS= read -r dir; do
      for rel in "bin/node" "installation/bin/node"; do
        cand="${root}/${dir}/${rel}"
        if is_supported_node "$cand"; then
          printf '%s\n' "$cand"
          return 0
        fi
      done
    done < <(ls -1 "$root" 2>/dev/null | sort -r)
  done

  return 1
}

NODE_BIN="$(resolve_node || true)"
if [[ -z "$NODE_BIN" ]]; then
  echo "[1/5] 正在补全私有 Node.js 22.x…"
  trap 'echo "补全运行环境失败，请检查网络与目录权限后重试" >&2' ERR
  install_private_node
  trap - ERR
  NODE_BIN="$MANAGED_NODE"
fi
NODE_VER="$("$NODE_BIN" -p 'process.versions.node')"
echo "[1/5] 检测到 Node.js v${NODE_VER} (${NODE_BIN})"

echo "[2/5] 同步项目源码到固定目录: ${WORKSPACE_DIR}"
mkdir -p "$WORKSPACE_DIR"
if [[ "$SCRIPT_DIR" != "$WORKSPACE_DIR" ]]; then
  for item in core user macos-app install.mjs install-mac.sh package.json README.md LICENSE AGENTS.md; do
    if [[ -e "${SCRIPT_DIR}/${item}" ]]; then
      rm -rf "${WORKSPACE_DIR:?}/${item}"
      ditto "${SCRIPT_DIR}/${item}" "${WORKSPACE_DIR}/${item}"
    fi
  done
  chmod 755 "${WORKSPACE_DIR}/install-mac.sh" 2>/dev/null || true
fi

DEST_APP=""
if [[ -d "$SRC_APP" ]]; then
  ARCH="$(native_arch)"
  if [[ "$ARCH" != "arm64" ]]; then
    echo "[ERROR] 预编译的「${APP_NAME}」仅支持 Apple Silicon (arm64)，当前架构为 ${ARCH}。" >&2
    exit 1
  fi

  if [[ -w "/Applications" ]]; then
    APPS_DIR="/Applications"
  else
    APPS_DIR="${HOME}/Applications"
    mkdir -p "$APPS_DIR"
  fi
  DEST_APP="${APPS_DIR}/${APP_NAME}"

  echo "[3/5] 安装控制台到: ${DEST_APP}"
  # 若控制台正在运行则先温和退出，避免覆盖冲突
  osascript -e "tell application id \"${APP_BUNDLE_ID}\" to quit" >/dev/null 2>&1 || true
  sleep 0.5
  rm -rf "$DEST_APP"
  ditto "$SRC_APP" "$DEST_APP"
  xattr -cr "$DEST_APP" 2>/dev/null || true
  defaults write "$APP_BUNDLE_ID" "AntigravityWorkbench.WorkspacePath" "$WORKSPACE_DIR"
else
  echo "[3/5] 安装包内未附带预编译「${APP_NAME}」，跳过控制台安装"
fi

echo "[4/5] 部署运行目录并注册后台 LaunchAgent 守护进程..."
INSTALL_ARGS=("--disable-warning=ExperimentalWarning" "${WORKSPACE_DIR}/install.mjs" "install")
if [[ "$SYNC_USER" -eq 1 ]]; then
  INSTALL_ARGS+=("--sync-user")
fi
"$NODE_BIN" "${INSTALL_ARGS[@]}"

if ! [[ -d "/Applications/Antigravity.app" || -d "${HOME}/Applications/Antigravity.app" || -d "/Applications/Antigravity - Insiders.app" || -d "${HOME}/Applications/Antigravity - Insiders.app" ]]; then
  echo "[5/5] 正在安装官方 Antigravity 客户端…"
  client_args=(update-client)
  if [[ "$NO_RELAUNCH" -eq 1 ]]; then client_args+=(--no-relaunch); fi
  "$NODE_BIN" "$WORKSPACE_DIR/install.mjs" "${client_args[@]}"
elif [[ "$NO_RELAUNCH" -eq 0 ]]; then
  echo "[5/5] 以 CDP 模式启动/重启 Antigravity..."
  set +e
  "$NODE_BIN" --disable-warning=ExperimentalWarning "${WORKSPACE_DIR}/install.mjs" relaunch
  RELAUNCH_RC=$?
  set -e
  if [[ "$RELAUNCH_RC" -eq 2 ]]; then
    echo "[WARN] 检测到正在进行的 Agent 对话，已跳过自动重启。稍后可在「Antigravity 控制台」点击“以 CDP 启动/重启客户端”。"
  elif [[ "$RELAUNCH_RC" -ne 0 ]]; then
    echo "[WARN] 自动重启返回状态码 ${RELAUNCH_RC}，可稍后打开「Antigravity 控制台」手动点击重启。"
  fi
else
  echo "[5/5] 已按 --no-relaunch 跳过客户端重启。"
fi

echo ""
echo "=========================================="
echo "安装完成！"
echo "  固定源码目录: ${WORKSPACE_DIR}"
echo "  运行配置目录: ${HOME}/.gemini/antigravity/workbench-theme"
if [[ -n "$DEST_APP" ]]; then
  echo "  桌面控制台:   ${DEST_APP}"
fi
echo "提示: 现在可以安全删除「下载」目录中的压缩包与解压文件夹。"
echo "=========================================="

if [[ "$NO_OPEN" -eq 0 && -n "$DEST_APP" && -d "$DEST_APP" ]]; then
  if ! open "$DEST_APP" 2>/dev/null; then
    echo "[WARN] 无法自动拉起控制台，请手动在「应用程序」中打开；如遇系统拦截，请在「系统设置 → 隐私与安全性」点击“仍要打开”。"
  fi
fi
