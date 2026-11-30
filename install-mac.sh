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
  --no-relaunch  只完成部署与控制台安装，不重启 Antigravity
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

is_supported_node() {
  local bin="$1"
  [[ -x "$bin" ]] || return 1
  "$bin" -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=13)?0:1)' >/dev/null 2>&1
}

resolve_node() {
  local cand=""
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
  echo "[ERROR] 未找到可用的 Node.js (>= 22.13.0)。请先安装 Node.js（例如: brew install node）后重试。" >&2
  exit 1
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
  ARCH="$(uname -m)"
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

if [[ "$NO_RELAUNCH" -eq 0 ]]; then
  if [[ -d "/Applications/Antigravity.app" || -d "${HOME}/Applications/Antigravity.app" || -d "/Applications/Antigravity - Insiders.app" || -d "${HOME}/Applications/Antigravity - Insiders.app" ]]; then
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
    echo "[5/5] 未检测到已安装的 Antigravity.app，请安装官方客户端后再通过控制台启动。"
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
