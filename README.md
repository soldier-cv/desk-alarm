# DeskAlarm

**DeskAlarm 是一款支持 Windows 和 Android 的待办提醒工具。** 随手记下要做的事，设好截止时间。普通事项用系统通知，重要事项用强提醒弹窗，直到你选择完成、延期、拆小步骤或归档。

[下载最新版本](https://github.com/soldier-cv/desk-alarm/releases/latest) · [选择使用方式](#选择使用方式) · [自建服务端](#起服务) · [接入 Agent](#mcp-与-agent-令牌)

![Windows 桌面端今日待办，左侧是导航，中间按截止时间列出待办，右侧显示发送新版首页设计稿的四个步骤，已完成两步](docs/screenshots/today.png)

## 桌面端预览

**到点后，直接从下一步继续。** 上图的「发送新版首页设计稿」设了 10:30 的强提醒。到点时，弹窗会突出显示第一个未完成的步骤「检查手机端布局」。如果手头有事，可以直接推迟 30 分钟。下图展示连接服务端、同步到两台设备的情况。

![强提醒弹窗显示当前步骤、完成进度和延期选项](docs/screenshots/reminder.png)

**用计划视图安排接下来几天。** 给事项加上「网站改版」「读书会」这样的项目标签，就能看到每个项目的下一个截止时间和完成进度。下方时间轴按日期排列待办。这里使用的是莫兰迪浅色主题。

![浅色主题的计划视图，顶部按项目汇总，下面按截止时间分组](docs/screenshots/plan.png)

## 选择使用方式

- **本地使用**。安装后即可离线使用，无需注册或部署服务。数据保存在本机，支持在设置里导出明文 JSON 备份（导入和导出均不超过 16 MiB）。导入时会校验格式版本（当前 v1），确认后覆盖本地数据，请先备份。
- **连接服务端**。适合需要多设备同步、多个用户独立使用，或希望通过 API 和 MCP 让 Agent 管理待办的人。已有服务端配置的用户升级后会保留原模式。

两种模式共用同一个安装包。在桌面左下角的用户设置或手机「设置」中可以切换，两份数据独立保留。桌面最小化到托盘仍会提醒，彻底退出后再次启动补发。Android 请允许通知和闹钟权限，手机重启后打开一次应用。详见 [本地模式](docs/local-mode.md)。

## 视图与提醒

| 视图 | 看什么 |
|---|---|
| 今日待办 | 今天到期或已逾期的推进项，按「已逾期 / 今天到期」分组并按截止从近到远排；空态列出未来 7 天并一键进计划 |
| 计划 | 所有未完成的事，从今天起按 已逾期 / 今天 / 明天 / 本周 / 下周 / 以后 / 未定 分组；顶部按项目汇总下一个节点与完成进度。移动端另有 未完成 / 已完成 / 已归档 筛选 |
| 推进看板 | 连续推进天数、本周完成、累计完成，近 7 天柱状图（桌面与 Android 端均有） |
| 已完成 / 已归档 | 收尾和清理过的条目 |

「今日」是「现在」的镜头，「计划」是「以后」的镜头：未来事项不会挤进今日，但今日空态会给出未来 7 天的数量和最近节点。原先与计划内容重复的「全部待办」已并入计划。条目可填一个只用于展示的**项目 / 轨道**标签，计划页据此汇总「下一个节点 + 完成 x/y」，它不参与调度、不产生额外提醒。服务端每周一在 `focusAtMin` 广播一次 `pursuit.weekly_plan` 摘要，把「长期项目」压成一条周节奏，而不是每天催。设计见 `docs/plan-view.md`。

需要提前准备的事可以设「提前出现在今日」（截止当天 / 提前 1 天 / 3 天 / 1 周 / 现在就开始）。到点前它只会安静地出现在今日底部「在推进（N）· 今天不提醒」索引条带里，最多 3 条，不进侧栏角标、不用红绿；**不产生额外提醒**，到期仍按原强弱规则。设计见 `docs/start-advancing.md`。

截止时间旁的圆点随临近程度变色；强提醒显示独立闪电徽标，弱提醒保持安静不贴噪音标签。强提醒到点弹一个显著且关不掉的接管窗，高亮显示当前待推进步骤，多条合并逐条处理；弱提醒发系统通知。快速记（默认 `Ctrl+Shift+Space`，可在设置页改）和接管窗是独立小窗；快速记每次唤起都重新居中到主窗口。

- **桌面快速记**：收到主窗口的保存成功回执后才清空。失败时保留原文、强弱和截止；20 秒内未收到回执时请先核对列表，避免重复创建。草稿只在当前窗口内存中保留，退出账号、切服或切换使用模式时清空。
- **桌面强提醒**：收到强提醒后立即拉起接管窗，同批多条合并。设置里的测试提醒遵循静音时段，静音期间会提示已拦截。请用鼠标点击或触屏点按处理提醒。回车和空格不会触发任何提醒操作。编辑中若提醒切换或版本已变，核对最新内容后再操作。
- **重复提醒与工作日历**：静音或休眠只推迟本次提醒。例如每天 09:00 的事项今天 11:20 才补发，下次仍是 09:00。所有周期提醒与签到任务均可按设置页「工作日历」（常规星期 + 可选大小周 + 内置并可在线更新的中国法定节假日与调休补班 + 用户月历/纯文本自定义覆写）过滤「仅工作日 / 仅休息日」。选择「完成并停止重复」会结束整个系列，不是仅确认这一次。
- **日常打卡（喝水提醒等）**：在「今日待办」顶部提供紧凑的「日常打卡」条带，支持在多段有效时间窗内（如 `09:00-12:00, 13:30-18:00`）按实际「签到」时刻重新计时，可选自动开场或手动开工与每日目标次数；跨过当天时段自动静默翻篇到下一有效日，不留隔夜红字逾期。详见 [工作日历与签到间隔提醒](docs/calendar-and-checkin.md)。
- **Android 列表**：点标题查看详情，右侧圆勾完成普通待办，点箭头展开下一步、延期和拆小。结束重复计划需展开后选择「完成并停止重复」。
- **Android 联网强提醒**：点击通知后重新检查对应待办。应用不会把主界面盖在锁屏上；是否亮屏、显示通知详情取决于系统权限和通知设置。见 [Android 说明](docs/android.md#强提醒抢前台)。

## 当前状态

| 模块 | 状态 |
|---|---|
| 服务端（Node + Fastify + PostgreSQL） | 支持独立部署，见下方测试步骤 |
| 推进引擎（到点提醒 / 强弱 / 静音 / 跟进 / 自动归档） | 完成 |
| 多用户 / 数据隔离 / 用户管理 | 完成，用户名密码登录，管理员管用户 |
| Agent 令牌（每用户自助签发） | 完成，独立鉴权，只读 / 读写 scope，machine-id 可选 |
| Agent API（`/api/agent`） | 完成，与用户 API 分开，独立鉴权与 scope |
| MCP（stdio + HTTP 双入口，只认 Agent 令牌） | 完成 |
| 看板（个人 + 管理员系统看板） | 完成 |
| Windows 客户端（Tauri 2） | 完成，NSIS 安装包 + 裸 exe |
| Android 客户端 | 代码就绪；原生保活服务按「唤醒计划」工作：待机时不保持连接，只在到点前 45 秒和每 10 分钟醒一次同步，免打扰整段睡，`PARTIAL_WAKE_LOCK` 只在醒来窗口持有；到达时间受网络、系统权限及省电策略影响。模型见 `docs/wake-plan.md`。正式签名 APK 由 GitHub Actions 打，见 `docs/android.md` |

## 核心模型

**只有一个时钟：用户设定的截止时间。** 不再按停滞时长猜该催到什么程度。记录只分强提醒 / 弱提醒，由用户直接选；没有「重要性」星标，措辞关键词也不作判定依据。

| 提醒 | 触发 | 表现 | 没填截止的默认值 |
|---|---|---|---|
| 弱提醒 | 到 `dueAt` | 系统通知，+30 分钟补发一次，逾期 3 小时后每 3 小时汇总 1 条；上线时汇总提醒 | `now + 1 天` |
| 强提醒 | 到 `dueAt` | 接管窗口，关不掉，多条合并逐条处理；逾期未跟进按 `15m / 1h / 每 2h` 复催，上线即弹 | `now + 2 小时` |

**跟进是信号，不是惩罚。** 低摩擦动作：完成 / 延期 / 拆小 / 归档 / 撤回。按钮按条目状态派生——已完成只显示归档 / 撤回，归档没有跟进动作但可直接删除，不会出现点了被拒的按钮。拆小会带出该条全部步骤供增删改，一次保存且保留原截止时间。步骤在详情面板也能直接改文字、删除。**完成或归档时，该条所有未勾选的步骤会一并标记完成**；**归档后详情面板整块只读**（置灰），只能克隆或永久删除。延期可选相对时长或自定义日期时间。静音时段内到点的提醒延后到静音结束再发。截止超过 `archiveAfterDays`（默认 30 天）自动归档并写明原因。详细规则见 `docs/reminder-model.md`。

**服务端是计时的唯一权威。** 客户端用 `serverNow()` 对齐时钟，不自己判「该不该响」。打扰由服务端每 tick 算并写 `nudges`，`last_activity_at` 只由服务端的跟进 / 调度写。投递是事务性 outbox：引擎只写 pending 记录，独立轮转器负责送出；`delivered` 的判定是「通道确认接收」，不是「我发出去了」。

### 临近梯度

截止时间旁的圆点和时间文字表示紧急程度。选中项用细描边标记。

| 档位 | 条件 | 表现 |
|---|---|---|
| 无 | > 24 小时 / 已完成 / 已归档 | 无色 |
| soon | ≤ 24 小时 | 暖灰点 |
| close | ≤ 1 小时 | 暖棕点 |
| due | ≤ 15 分钟 | 强调色点呼吸（2.6 秒一次，只动透明度） |
| over | 已逾期未处理 | 强调色点，标「· X 还没处理」 |

列表每 20 秒更新临近状态，保留滚动位置和选中项。

## 数据库

> v2 是架构重构（Entry → Pursuit），数据模型不兼容 v1。升级先 `npm run db:init` 建新表，再 `npm run migrate:v2` 把旧 `entries/dismissals` 迁进来（按用户幂等）。设计动机与算法见 `docs/drive-engine.md`。

`desk_alarm` schema 由服务端启动时自动建表，11 张（users / devices / sessions / agent_tokens / pursuits / steps / followups / nudges / pursuit_devices / idempotency / settings），幂等可反复跑。

`general_db` 是共用库，同库还有其它项目的 schema，所以全部表隔离在 `desk_alarm` 这一层，靠 `search_path` 生效，`public` 保持零表。换机器或重建库时需要下面这条，用 `general_db` 的 owner 执行：

```sql
CREATE SCHEMA desk_alarm AUTHORIZATION desk_alarm;
```

`gen_random_uuid()` 从 PostgreSQL 13 起是内核函数，不需要 `pgcrypto` 扩展。

## 起服务

```bash
# 生产（Woodpecker 也走这条）：宿主机 .env 里保留已有数据库地址
docker compose up -d --build

# 本地 Docker Desktop 调试：带 local 覆盖层才会起一个临时 Postgres
docker compose -f docker-compose.yml -f docker-compose.local.yml --env-file .env.local up -d --build
docker compose ps
```

对外只有一个 api 容器，容器监听 8787，对外映射 `WEB_PORT`（默认 8091），客户端直连，没有 nginx 网关。

| 入口 | 地址 |
|---|---|
| API（客户端填这个） | `http://<服务器地址>:8091/api/v1` |
| MCP（只认 Agent 令牌） | `http://<服务器地址>:8091/api/mcp` |
| Agent API | `http://<服务器地址>:8091/api/agent` |
| 健康检查 | `http://<服务器地址>:8091/healthz` |
| 系统看板 | 登录后左侧「系统看板」，仅管理员可见 |

客户端页面源是 `http://tauri.localhost`，与服务端不同源，所以服务端必须回 CORS 头（`server/src/cors.ts`），只放行客户端自己的源；自建 Web 前端要额外把源写进 `CORS_ORIGINS` 后重建容器。

**账号头像**：同一账号在桌面和 Android 上使用相同的首字头像配色，随主题调整明暗。角色请看账号旁的文字标识。

**首次管理员初始化**：全新库里没有账号。第一次启动桌面客户端会出现「初始化管理员」页面，填用户名、密码、确认密码（≥8 位）即可。服务端不再从 env 读管理员密码，`users` 表非空后这个入口自动关闭。后续用户在「设置 → 用户管理」里创建，也能禁用、删除。

**改完 `.env` 必须 `up -d --force-recreate`**，`restart` 不会重新加载环境变量。换端口只动 `.env` 的 `WEB_PORT`。

## 跑客户端

开发模式：

```bash
cd app
npm install
npm run tauri:dev
```

构建：

```powershell
# Windows：默认出 NSIS 安装包；-NoInstaller 只出裸 exe，自用测试快很多
.\scripts\build-windows.ps1
.\scripts\build-windows.ps1 -NoInstaller

# Android 在有 SDK 的机器上（见 docs/android.md）
.\scripts\build-android.ps1                 # universal APK
.\scripts\build-android.ps1 -Target aarch64  # 只打 arm64
```

| 平台 | 产物路径 |
|---|---|
| Windows exe | `app/src-tauri/target/release/deskalarm.exe` |
| Windows 安装包 | `app/src-tauri/target/release/bundle/nsis/*.exe` |
| Android APK | `app/src-tauri/gen/android/app/build/outputs/apk/` |

只有一套前端源码打包成桌面和 Android，**不提供 Web 客户端**——浏览器拿不到 OS 级 machine-id，而设备身份是推送 / 去重 / 令牌机制的基础。桌面专属能力（托盘、热键、开机自启、updater、多窗口）在 Rust 侧用 `#[cfg(desktop)]` 隔开，前端按 `platform()` 隐藏。

应用内升级：顶栏「更新」按钮检查 → 下载 → 签名校验 → 安装 → 重启，Gitee 清单优先、GitHub 降级，详见 `docs/update.md`。打开「自动检查更新」后每 30 分钟后台查一次（默认关闭），发现新版只提示不自动装；镜像清掉旧附件时会自动换到 GitHub 的同版本包，不会拿着失效地址卡住。

### 连接与登录

登录页最上面是「服务端地址」输入框，带「测试连接」按钮；登录后点顶栏的连接状态也能打开切换面板。填 `host:port` 自动补 `http://`，登录页不预填地址。不同用户之间的提醒、设备、设置完全隔离；同一台机器换人登录时，设备自动跟着新用户走，旧会话立即失效。设备身份用 OS 级 machine-id（Windows 读注册表、Linux 读 `/etc/machine-id`、Android 读系统属性）。

### 本地日志

设置页「本地日志」可配置级别、保留天数和是否写文件，日志按天写到应用数据目录下的 `logs` 文件夹；点「打开日志目录」直接在文件管理器里查看。顶栏连接点已经显示连接状态，状态栏不再重复显示「设备 在线」。

### 配色

两套主题统一定义在 `app/src/tokens.css`（M3 5 级 Tonal Surface 容器阶梯 + 语义色角色），默认暗色（深碳底 + 橙），左侧底部一键切到**莫兰迪**（暖灰纸底 + 陶土红）。选择会记住，capture 小窗、接管窗口与移动端系统栏 `theme-color` 跟着一起变。规则区不允许写字面色值。改色后跑 `cd app && node scripts/contrast.mjs`，脚本会把两套色板全部容器与控件组合算一遍（正文 4.5:1、控件边界 3:1），不达标非零退出。

### 关于 CSP

`tauri.conf.json` 的 `app.security.csp` 编译期写死。早期把服务端地址逐个列进 `connect-src`，但地址由用户运行时填，静态白名单天然冲突——用户填一个没列过的地址就被拦，表现为「连不上」且看不出原因。现在只放开 `connect-src`（`http: https: ws: wss:`），其余保持严格。本应用只加载本地打包代码，不加载远程脚本，实际风险有限。

## 发版：推送版本标签

以 `v2.7.0` 为例，先核对待发布提交与标签是否空闲。在 GitHub Actions 手动运行 `build-client`，留空 tag 只出构建产物；通过后再推送版本标签：

```bash
git tag v2.7.0
git push origin v2.7.0
```

| 内容 | 入口 | 验收 |
|---|---|---|
| 客户端 | GitHub Actions（`.github/workflows/build.yml`） | GitHub Release 的 Windows 安装包、签名、Android 通用 APK 和 `latest.json` |
| Gitee 源码 | GitHub Actions（`sync-gitee.yml`） | 主分支同步，不负责 Release |
| Gitee 附件 | Woodpecker（`.woodpecker/gitee-sync.yaml`） | 标签触发，等待 GitHub 附件后同步，单独核对清单与安装包 |
| 服务端 | Woodpecker 部署配置（`.woodpecker.yaml`） | 核对部署流水线、镜像版本与健康检查；客户端或镜像同步成功不代表服务端已部署 |

客户端构建使用 tag 覆盖 `tauri.conf.json`、`Cargo.toml` 和 `package.json` 版本。手动填 tag 只用于已推送标签的补包或重跑，不代替推送标签。

## 测试

```bash
cd server
npm run typecheck && npm run build
npm run smoke            # 仅限隔离测试库；会重建 desk_alarm_smoke
npm run repeat           # 重复日期 24 项，月末 / 季度末钳位
node scripts/verify.mjs  # 仅限隔离测试栈，会清理测试账户的全部事项
node scripts/e2e-check.mjs   # 联调自检，仅限隔离测试栈
npm run isolation        # 跨用户隔离 / 设备随用户走 / 看板接口（需栈起着）

cd ../app
npm test                 # 客户端 Vitest 回归
npx tsc --noEmit && npx vite build
node scripts/contrast.mjs # 两套主题对比度

cd ..
node scripts/align-check.mjs  # 需求与代码对齐 114 项
```

`e2e-check` 不建临时库，打的是真实部署，测的是到点通知、跟进、克隆与 MCP 防呆；**它测已部署构建，不是本地刚改的代码**。冒烟测试需要 `127.0.0.1:15432` 的 Postgres，口令等于 `SMOKE_PG_PASSWORD`；本地覆盖层自带这个端口的库：

```bash
docker compose -f docker-compose.yml -f docker-compose.local.yml --env-file .env.local up -d --build
cd server && SMOKE_PG_PASSWORD=deskalarm npm run smoke
```

## 多设备去重

任意设备处理了推进项，服务端立刻把残留 `pending` 标为 `acked` 并广播 `pursuit.followed`，其它正在响的设备立刻停铃关窗。关机、离线或仅手机在线而电脑未开机都不丢提醒：设备上线时 `welcome.overdue` 会携带当前所有逾期未处理项（非静音时段），强提醒立即合并拉起接管窗，弱提醒发 1 条汇总通知；未跟进的逾期项由服务端统一按衰减节奏复催。推送范围为空的推进项广播给该用户所有在线设备。

## MCP 与 Agent 令牌

见 `docs/mcp.md`。防呆规则：写操作先 `plan_changes` 再 `apply_changes`、`importance=3`(P0) 必须给 `reason`、写之前先 `get_pursuit` 拿最新 `version`。MCP 入口只认**每用户自助签发的 Agent 令牌**，登录 token 会 403。令牌明文只显示一次，服务端只存哈希，随时可撤销，没有全局 `MCP_TOKEN`。

另有独立的 Agent API（`GET/POST/PATCH/DELETE /api/agent/pursuits`、`POST /api/agent/followup`、`POST /api/agent/clone`、`GET /api/agent/focus`、`GET /api/agent/whoami`），只认 Agent 令牌并按 scope 限制读写，所有操作限定在签发用户自己的数据里。

## 目录结构

```
app/src/ui/           main.ts 主视图 / mobile.ts Android / takeover.ts 接管窗 / capture.ts 快速记
app/src/alarm.ts      跟进提醒控制器
app/src/api.ts        HTTP/WS 通信层、解析与乐观锁
app/src/styles.css    两套主题（桌面共用）
app/src/styles-mobile.css  移动端样式
app/src-tauri/src/    commands.rs 原生命令 / windows.rs 窗口行为 / update.rs 升级
app/src-tauri/gen/android/  Android 工程（含原生保活与推送服务）
shared/types.ts       前后端共享契约
server/src/           drive.ts 推进引擎 / policy.ts 算法 / repo/ 持久化 / routes/ 路由 / mcp/ 工具集
server/scripts/       smoke / repeat / verify / e2e-check / isolation-check
docs/                 drive-engine / reminder-model / plan-view / mcp / mcp-rules / android / update / design-v0.3.0
docker/               api 镜像
docker-compose.local.yml  本地调试覆盖层（临时 Postgres），生产不用
```

## 许可

MIT，见 [LICENSE](LICENSE)。

## 延期与步骤（桌面和移动端）

- 拆小步骤不改变截止时间。完成最后一步时可以保留待办；改期、拆小和修改步骤文字都不算完成步骤。
- 延期和直接改期都只累计向后移动的次数和时长。提前不抵扣，重复事项换期后重新计算。两次及以上延期的进行中事项可在看板查看，已有步骤可直接推进。
- 完成后归档仍按原完成时间计数，直接归档和已撤回的完成不计。个人看板按设备所在时区统计，周一开始新的一周。联网请求未提供有效时区时服务端沿用 UTC。
- 原计划准时率只看本周完成、首次截止明确的非重复事项；没有可判断的样本就显示「—」。重复提醒没有逐期完成记录，不用下期截止时间判断本期是否准时。
- 服务端启动时自动增加 `pursuits.plan_history` 和 `progressed_at`。旧记录只统计升级后的变更，不反推缺失的原计划。

## 编辑保存

桌面列表保留步骤进度，推进详情内操作具体步骤。编辑页的保存状态与事项的完成动作分开。桌面文字输入自动保存，重复规则按对应按钮保存；Android 的事项内容、项目在离开输入框后保存，备注与重复规则使用各自的保存按钮。只有请求成功才显示「已保存」。
