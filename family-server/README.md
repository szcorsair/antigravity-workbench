# 家庭用量服务

仅需 Node.js ≥ 22.13.0，无 npm 依赖。单进程运行，SQLite 使用 WAL。以下命令在 VPS 的 `/opt/family-telemetry` 目录中执行，目录内容为本仓库的 `family-server/`。两种部署任选其一，不自动更新。

## 初始化

```bash
umask 077
cp .env.example .env
chmod 600 .env
read -rs -p '管理密码 ' pw
printf '\n'
printf '%s\n' "$pw" | node src/set-password.mjs
unset pw
```

没有安装 Node 时，先执行 `docker compose build`，将上面的 `node src/set-password.mjs` 换为 `docker compose run --rm -T family node src/set-password.mjs`。把输出的整行散列填入 .env 的单引号内，防止 Compose 展开美元符号。设置两个不同的域名，不含协议、路径。默认启用 Secure Cookie，仅在本机 HTTP 调试时置 `ALLOW_INSECURE_COOKIE=1`。

## Docker Compose

```bash
sudo install -d -m 700 -o 1000 -g 1000 data
docker compose up -d --build
docker compose ps
```

容器使用固定 Node 22.14.0 和 node 用户。Compose 覆盖容器内监听地址、端口和数据库路径，仅发布宿主机回环端口。升级时人工检查版本、备份后重新构建。

## 原生 systemd

确认 `/usr/bin/node --version` 满足版本要求，服务用户可读源码并可进入工作目录。首次创建系统用户，.env 由 systemd 读取。

```bash
sudo useradd --system --user-group --home-dir /opt/family-telemetry --shell /usr/sbin/nologin family-telemetry
sudo install -d -m 700 -o family-telemetry -g family-telemetry data
sudo install -m 644 deploy/family-telemetry.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now family-telemetry
sudo systemctl status family-telemetry
```

## Cloudflare Tunnel 与 Access

在宿主机运行 cloudflared。为同一 Tunnel 配置两个公开主机名，均转发至 `http://127.0.0.1:3088`，保留各自原始 Host。不要将两个入口的 HTTP Host Header 重写为相同值。关闭公网直连端口，仅在上游可信且能保证客户端 IP 头来源时设置 `TRUST_PROXY_CF=1`。国家字段只作展示。

为 ADMIN_HOST 的所有路径创建 Access 自托管应用，只允许指定管理员身份，保留站内密码登录。REPORT_HOST 需供客户端直接访问，不套用交互登录。用 `curl -H 'Host: report.example.invalid' http://127.0.0.1:3088/api/health` 验证本机服务，替换为所配上报域名。检查上报域名访问管理路径返回 404，管理域名在外网先经过 Access。

## 使用与统计口径

先添加白名单，再核对设备名称、来源和地址后批准。仅在确认专用设备后开启免邮箱匹配。主账号及获单独授权的设备可上报额度。撤销立即生效，保留历史；关联设备的成员需先转移设备才能删除，转移将一并改变历史用量归属。修改成员邮箱会清除其待批申请。

- 上报使用 `{email,buckets}` 或 `{email,snapshots}`，专用设备可省略邮箱。小时桶按 UTC 整点，各指标逐列取最大值。额度按观测时已收到的本周期小时桶汇总，忽略同周期重复或更早的观测。上一周期末次观测的金额除以已用百分点作为标尺。
- 默认按 UTC+8 自然日、周一至今或含今天的近 30 天排行。额度卡片展示最近观测周期，成员按所选范围的金额占比分摊可归因额度，金额全为零时使用加权量。掉额为估算，离线上报、小时边界或延迟同步可能造成误差。
- 中文配置定义默认值，管理页的阈值覆盖保存在 SQLite，仅影响之后的检测。限流计数保存在单进程内，重启清空。停服后备份整个 data 目录，避免遗漏 WAL。请妥善保护备份及 .env。

### 仪表盘口径

- 今日对比昨日，本周从北京时间周一开始，对比上一个自然周，近 30 天对比此前 30 天。端侧筛选作用于用量、费用和分摊，额度观测、异常记录及设备在线状态始终反映全组。在线仅计最近 24 小时上报过的未撤销设备。
- 成员软限额可留空或设为 1–100%。个人估算值为 Gemini 和 Claude 两池分摊百分点之和，可能超过 100%。严格超过限额才告警，不限制上报。模型和成员按参考费用占比排序，全部免费或无定价时按加权量排序。节律和来源按原始 Token 占比计算，思考包含在输出内。
- 价格来自客户端内置模型表，独立部署时读取本目录的 config.zh.json。节省额按各小时缓存读取量乘以输入与缓存读取差价估算，未定价模型不计入。对于历史或未升级客户端上报的 0 美元记录，概览汇总时按参考定价自动补算费用。CSV 同时提供成员汇总和设备明细（含参考美元、参考人民币与分摊订阅费），求和时请筛选单一层级。
- 「管理 → 价格与阈值」可配置美元兑人民币汇率（默认 `7.2`，允许 `0 < rate <= 1000`）和家庭组月订阅费（人民币，默认 `0` 表示未设置）。设月费后按 `今日 = 月费 / 30`、`本周 = 月费 × 7 / 30`、`近 30 天 = 月费` 折算本期订阅费，并按各成员/设备的上报占比计算分摊订阅费；有参考用量时同时展示零售价倍数。
- 上报周剩余 100% 且尚未计时时，必须显式传入 resetAtMs 为 null，库内记为 0。可选 remaining5hPct 和 reset5hAtMs 分别表示五小时剩余百分比和重置时间戳（毫秒）。
