# 家庭用量服务

仅需 Node.js ≥ 22.13.0，无 npm 依赖。单进程运行，SQLite 使用 WAL。以下命令在 VPS 的 `/opt/family-telemetry` 目录中执行，目录内容为本仓库的 `family-server/`。两种部署任选其一，不自动更新。

## 初始化

```bash
umask 077
cp .env.example .env
chmod 600 .env
```

编辑 `.env`，设置两个不同的主机名（不含协议、路径）。升级已有服务时保留原有 `REPORT_HOST` 和数据库路径，移除旧密码散列及本地 Cookie 开关，补齐以下 Access 配置后重启。

- `CF_ACCESS_TEAM_DOMAIN` 必填，使用团队域名，格式为 `<team>.cloudflareaccess.com`，可带 HTTPS 前缀和尾部斜杠。
- `CF_ACCESS_AUD` 必填，填写管理应用的 Application Audience (AUD) Tag，长度 16–128，仅允许字母、数字、点、下划线和连字符。
- `CF_ACCESS_ALLOWED_EMAILS` 可选，英文逗号分隔，不区分大小写。留空时允许所有通过该应用 JWT 验证且具有有效邮箱的用户。此名单与设备成员白名单独立。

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

为 ADMIN_HOST 的所有路径创建 Access 自托管应用，只允许指定管理员身份。退出链接指向 `/cdn-cgi/access/logout`。REPORT_HOST 需供客户端直接访问，不套用交互登录。用 `curl -H 'Host: report.example.invalid' http://127.0.0.1:3088/api/health` 验证本机服务，替换为所配上报域名。检查上报域名访问管理路径返回 404，管理域名在外网先经过 Access。

除 `GET /api/health` 外，管理入口逐请求验证 Access JWT 的 RS256 签名、签发者、受众、时间和邮箱。优先读取 `Cf-Access-Jwt-Assertion`，缺失时读取 `CF_Authorization` Cookie。服务需能通过 HTTPS 访问团队域名的 `/cdn-cgi/access/certs`。公钥缓存、刷新间隔、时钟容差和请求超时见 `config.zh.json`。

本机直连管理入口不带令牌应返回 401。经 Access 登录后，访问 `/api/admin/session` 核对邮箱。邮箱未获授权返回 403，无法取得所需公钥返回 503。

## 使用与统计口径

先添加白名单，再核对设备名称、来源和地址后批准。仅在确认专用设备后开启免邮箱匹配。主账号及获单独授权的设备可上报额度。撤销立即生效，保留历史；关联设备的成员需先转移设备才能删除，转移将一并改变历史用量归属。修改成员邮箱会清除其待批申请。

- 上报使用 `{email,buckets}` 或 `{email,snapshots}`，专用设备可省略邮箱。小时桶按 UTC 整点，各指标逐列取最大值。额度按观测时已收到的本周期小时桶汇总，忽略同周期重复或更早的观测。上一周期末次观测的金额除以已用百分点作为标尺。
- 默认按 UTC+8 今天排行，可切换今天、本周、本月、24H、7D、30D、90D 七档统计范围。额度卡片展示最近观测周期，成员按所选范围的金额占比分摊可归因额度，金额全为零时使用加权量。掉额为估算，离线上报、小时边界或延迟同步可能造成误差。
- 中文配置定义默认值，管理页的阈值覆盖保存在 SQLite，仅影响之后的检测。限流计数保存在单进程内，重启清空。停服后备份整个 data 目录，避免遗漏 WAL。请妥善保护备份及 .env。

### 仪表盘口径

- 可按设备筛选用量、模型、缓存、端侧、趋势和 CSV，也可在全组视图按成员或设备对比。单机的全组占比、共享池估算和订阅费分摊沿用全组当前范围及端侧口径，主号额度、异常掉额及在线设备数始终反映全组。单机趋势显示绝对 Token 用量，全组趋势显示成员或设备的 Token 占比。

- 今天从北京时间 00:00 开始，对比昨天；本周从周一 00:00 开始，对比上一个自然周；本月从当月 1 日 00:00 开始，对比上一个自然月。24H 包含当前小时及此前 23 个小时桶，对比此前 24 个小时桶。7D、30D、90D 分别包含今天及此前 6、29、89 个自然日，对比上一段同等天数。按日走势在今天、24H、本周、7D 显示最近 7 天，本月、30D 显示最近 30 天，90D 显示最近 90 天，周期均含今天。端侧筛选作用于用量、费用和分摊，额度观测、异常记录及设备在线状态始终反映全组。在线仅计最近 24 小时上报过的未撤销设备。
- 成员软限额可留空或设为 1–100%。个人估算值为 Gemini 和 Claude 两池分摊百分点之和，可能超过 100%。严格超过限额才告警，不限制上报。模型和成员按参考费用占比排序，全部免费或无定价时按加权量排序。节律和来源按原始 Token 占比计算，思考包含在输出内。
- 价格来自客户端内置模型表，独立部署时读取本目录的 config.zh.json。节省额按各小时缓存读取量乘以输入与缓存读取差价估算，未定价模型不计入。对于历史或未升级客户端上报的 0 美元记录，概览汇总时按参考定价自动补算费用。CSV 同时提供成员汇总和设备明细（含参考美元、参考人民币与分摊订阅费），求和时请筛选单一层级。
- 「管理 → 价格与阈值」可配置美元兑人民币汇率（默认 `7.2`，允许 `0 < rate <= 1000`）和家庭组月订阅费（人民币，默认 `0` 表示未设置）。设月费后按 `今天/24H = 月费 / 30`、`本周/7D = 月费 × 7 / 30`、`本月/30D = 月费`、`90D = 月费 × 3` 折算本期订阅费，并按各成员/设备的上报占比计算分摊订阅费；有参考用量时同时展示零售价倍数。
- 上报周剩余 100% 且尚未计时时，必须显式传入 resetAtMs 为 null，库内记为 0。可选 remaining5hPct 和 reset5hAtMs 分别表示五小时剩余百分比和重置时间戳（毫秒）。

### 分设备分类卡同步

已批准设备向上报域名的 `POST /api/organizer/sync` 发送项目 ID、名称、分类、排序、展开和休眠状态。同一成员的未撤销设备可互相读取和修改分类卡。转移设备会同时转移其分类卡。服务端仅保存原生项目 ID，每台设备独立比较毫秒时间戳，时间相同时保留服务端版本。空项目清单不清除已有清单。

分类上限为 64，归类、排序和项目名称各 512，休眠 256，展开 128。每次最多写回 8 台设备。默认每台设备每 15 分钟可同步 180 次，独立于用量上报。守护进程挂载窗口后每 30 秒同步，有远控位置的数据请求最短间隔 6 秒，手动刷新可强制同步。连续编辑停止约 800 毫秒后推送。未匹配设备的修改仅保存在本机私有缓存。
