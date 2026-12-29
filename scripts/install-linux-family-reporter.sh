#!/usr/bin/env bash
# 仅安装本地副本。卸载保留设备身份和配置，避免重新审批。
set -euo pipefail
umask 077
die() { echo "$1" >&2; exit 1; }
[[ $(uname -s) == Linux ]] || die '仅支持 Linux'
root=$(cd "$(dirname "$0")/.." && pwd -P)
dest="$HOME/.local/share/antigravity-family"
node_bin=node
url='' email='' dedicated=false uninstall=false
while (($#)); do
  case "$1" in
    --report-url) url=${2:?}; shift ;;
    --email) email=${2:?}; shift ;;
    --dedicated) dedicated=true ;;
    --node) node_bin=${2:?}; shift ;;
    --install-dir) dest=${2:?}; shift ;;
    --uninstall) uninstall=true ;;
    *) die '未知安装参数' ;;
  esac
  shift
done
unit=antigravity-family-reporter.service
if systemctl --user show-environment >/dev/null 2>&1; then
  ctl=(systemctl --user)
  units="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
elif ((EUID == 0)); then
  ctl=(systemctl)
  units=/etc/systemd/system
else
  die 'systemd 用户服务不可用'
fi
safe_path() { [[ $1 =~ ^/[a-zA-Z0-9_./+-]+$ && $1 != / && $1 != */../* ]]; }
safe_path "$dest" || die '请指定安全的绝对安装路径'
file="$units/$unit"
marker='# Antigravity family reporter (managed)'
if [[ -e $file ]]; then
  grep -Fxq "$marker" "$file" || die '存在同名非托管服务'
  if $uninstall; then
    grep -Fxq "WorkingDirectory=$dest" "$file" || die '请指定原安装目录'
    "${ctl[@]}" disable --now "$unit"
    rm -f -- "$file"
    "${ctl[@]}" daemon-reload
  fi
fi
modules=(family-cli-agent family-reporter family-scanner family-chat-scanner protobuf usage-analytics quota-client)
if $uninstall; then
  if [[ -f $dest/.family-install ]]; then
    for mod in "${modules[@]}"; do rm -f -- "$dest/core/daemon/$mod.mjs"; done
    rm -f -- "$dest/core/family-config.json" "$dest/.family-install"
  fi
  exit 0
fi
node_bin=$(command -v "$node_bin") || die '找不到 Node.js'
safe_path "$node_bin" || die 'Node 路径无效'
"$node_bin" -e 'const [major,minor]=process.versions.node.split(".").map(Number);process.exit(major>22||major===22&&minor>=13?0:1)' || die '需要 Node.js >= 22.13.0'
[[ ! -e $dest/core || -f $dest/.family-install ]] || die '请指定独立安装目录'
mkdir -p "$dest/core/daemon" "$dest/user" "$units"
chmod 700 "$dest/user"
touch "$dest/.family-install"
for mod in "${modules[@]}"; do install -m 600 "$root/core/daemon/$mod.mjs" "$dest/core/daemon/"; done
install -m 600 "$root/core/family-config.json" "$dest/core/"
cd "$dest"
"$node_bin" --input-type=module - "$url" "$email" "$dedicated" <<'JS'
import fs from 'node:fs';
import { validateReportUrl } from './core/daemon/family-reporter.mjs';
import { writePrivateJson } from './core/daemon/family-scanner.mjs';
const [, , url, email, dedicated] = process.argv;
const file = 'user/config.json';
const config = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file)) : {};
if (url) config.reportUrl = validateReportUrl(url);
if (email) config.emailOverride = email;
if (dedicated === 'true') config.isFamilyDedicated = true;
writePrivateJson(file, config);
JS
if [[ -f user/family-device.json ]]; then chmod 600 user/family-device.json; fi
temp=$(mktemp "$units/.family.XXXXXX")
trap 'rm -f -- "$temp"' EXIT
target=default.target
if [[ $units == /etc/systemd/system ]]; then target=multi-user.target; fi
cat > "$temp" <<UNIT
$marker
[Unit]
Description=Antigravity family usage reporter
After=network.target

[Service]
WorkingDirectory=$dest
ExecStart=$node_bin --disable-warning=ExperimentalWarning $dest/core/daemon/family-cli-agent.mjs --config $dest/user/config.json --state $dest/user/family-device.json
Restart=on-failure
RestartSec=30
UMask=0077
NoNewPrivileges=true

[Install]
WantedBy=$target
UNIT
mv -f -- "$temp" "$file"
"${ctl[@]}" daemon-reload
"${ctl[@]}" enable "$unit"
"${ctl[@]}" restart "$unit"
