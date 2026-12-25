# DeskAlarm

[![Latest Release](https://img.shields.io/github/v/release/soldier-cv/desk-alarm?label=Release)](https://github.com/soldier-cv/desk-alarm/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20Android-informational)](#快速开始)

**桌面（Windows）与移动端（Android）强提醒待办工具。** 随手记下待办并设好截止时间：普通事项走系统通知，重要事项弹出无法轻易关掉的强提醒接管窗口，直到你明确选择完成、延期、拆小步骤或归档。支持**本地离线开箱即用**，也支持**自建服务端多端同步**与 **MCP / Agent API** 接入。

[下载最新版本](https://github.com/soldier-cv/desk-alarm/releases/latest) · [快速开始](#快速开始) · [自建服务端](#部署) · [MCP 与 Agent 接入](#配置)

![Windows 桌面端今日待办（暗色主题）：左侧为导航，中间按截止时间列出已逾期与今日到期事项，右侧为推进详情与步骤清单](docs/screenshots/today.png)

<details open>
<summary>更多界面预览：强提醒接管弹窗 &amp; 莫兰迪浅色计划视图</summary>

**到点后，直接从下一步继续。** 设了强提醒的事项到点时会弹出接管窗口，突出显示第一个未完成步骤，并支持就地完成一步、完成整项、拆小步骤或一键推迟。

![强提醒接管弹窗显示当前未完成步骤、多端同步状态与跟进选项](docs/screenshots/reminder.png)

**用计划视图安排接下来几天。** 给事项加上项目标签后，顶部自动汇总各项目的下一个截止节点与完成进度，下方按日期分组排列时间轴（下图为莫兰迪浅色主题）。

![莫兰迪浅色主题的计划视图：顶部按项目汇总进度，下方按截止时间分组](docs/screenshots/plan.png)

</details>

## 核心特性

- **强弱分级提醒**：用户直接为事项选择「弱提醒（系统通知）」或「强提醒（接管窗口）」，按截止时间准点触发，逾期未处理按衰减节奏复催。
- **离线本地 & 自建同步双模式**：同一个安装包内置本地离线模式与联网服务端模式，可在设置中随时切换，两份数据独立保存。
- **低摩擦跟进与步骤拆解**：到点后可直接完成、延期、拆小步骤或归档；拆步骤不改原截止时间，完成或归档时自动收尾未勾选步骤。
- **今日 / 计划 / 工作日历 / 推进看板**：清晰区分「现在要做」与「以后安排」，支持提前露出、日常打卡与个人推进统计。
- **多设备去重与离线补发**：联网模式下，任意设备处理后其它设备立即停铃关窗；离线期间漏掉的提醒会在上线时按规则补发。
- **内置 MCP 与 Agent API**：每位用户可在客户端自助签发细粒度（只读 / 读写）Agent 令牌，安全地让 AI Agent 查看和推进待办。

## 是什么

DeskAlarm 面向需要**高确定性提醒**的个人与小团队：把容易在普通待办清单里被忽略的关键事项，变成到点必须给出明确去向的推进动作。

- **做什么**：记录带截止时间的推进项、拆分执行步骤、按强/弱规则在 Windows 与 Android 上准点提醒、支持本地备份或自建多用户同步。
- **不做什么**：不提供公共云托管服务、不提供浏览器 Web 客户端、不靠关键词或星标自动猜测任务重要性。

### 视图与提醒模型

| 视图 | 用途 |
|---|---|
| 今日待办 | 展示已逾期与今天到期的事项，按截止时间从近到远排序；底部安静列出「提前出现在今日」的进行中事项（不额外提醒）；支持日常打卡 |
| 计划 | 汇总所有未完成事项，按 已逾期 / 今天 / 明天 / 本周 / 下周 / 以后 / 未定 分组，顶部按项目标签展示下一节点与进度 |
| 工作日历 | 配置工作日与节假日，用于重复事项与日常打卡的日程对齐 |
| 推进看板 | 统计连续推进天数、本周完成、累计完成、近 7 天柱状图与多次延期项 |
| 已完成 / 已归档 | 归档与收尾记录；归档后详情面板只读，可克隆或永久删除 |

**只有一个时钟：用户设定的截止时间。** 记录只区分强提醒与弱提醒，没有「重要性」星标：

| 提醒类型 | 触发条件 | 表现 | 未填截止时的默认值 |
|---|---|---|---|
| 弱提醒 | 到 `dueAt` | 系统通知，+30 分钟补发一次，逾期 3 小时后每 3 小时汇总 1 条；上线时汇总提醒 | `now + 1 天` |
| 强提醒 | 到 `dueAt` | 接管窗口，必须给出跟进动作才能关闭，多条合并逐条处理；逾期按 `15m / 1h / 每 2h` 复催，上线即弹 | `now + 2 小时` |

截止时间旁以圆点渐变提示紧急程度（≤24 小时暖灰点、≤1 小时暖棕点、≤15 分钟呼吸强调色点、逾期标明等待时长），列表每 20 秒自动刷新。

### 延期、步骤与编辑保存

- **拆小步骤与延期统计**：拆小步骤不改变截止时间；改期、拆小或修改步骤文字不计为完成步骤。延期与直接改期只累计向后移动的次数与时长，提前不抵扣，重复事项换期后重新计算。
- **跟进历史**：完成、延期、拆小、归档、撤回及超时自动归档都按时间与动作记入详情的「跟进历史」，本地与联网模式均持久保存、跨设备可见；旧记录仅统计升级后新增的改期明细，不反推原计划。
- **准时率与归档计数**：个人看板按设备时区统计（周一开始新的一周）。完成后归档仍按原完成时间计数，直接归档或撤回不计；原计划准时率只统计本周完成、首次截止明确的非重复事项。
- **编辑保存**：桌面端文字输入自动保存，重复规则点击对应按钮保存；Android 端事项内容与项目在失焦后保存，备注与重复规则由各自保存按钮提交。仅在请求成功后显示「已保存」。
- **移动端操作**：Android 列表点击标题进详情，右侧圆勾完成普通待办，点击箭头展开下一步、延期或拆小；结束重复计划需展开后选「完成并停止重复」。

更多模型细节见 [提醒模型](docs/reminder-model.md)、[计划视图](docs/plan-view.md)、[提前推进](docs/start-advancing.md) 与 [工作日历与打卡](docs/calendar-and-checkin.md)。

## 快速开始

### 方式一：本地离线使用（大多数人推荐）

无需部署任何服务端，安装后即可离线使用：

1. 前往 [GitHub Releases](https://github.com/soldier-cv/desk-alarm/releases/latest) 下载对应安装包：
   - **Windows**：下载 `*setup*.exe`（NSIS 安装包）并运行安装。
   - **Android**：下载通用 `.apk` 安装，并按提示开启通知与精准闹钟权限。
2. 启动应用，选择**本地使用**。
3. 在顶部输入框输入一条事项（例如 `今天 15:00 发送设计稿`），选择「弱」或「强」，按回车或点击「记一条」。
4. **看到什么算成功**：事项立即出现在「今日待办」列表中，桌面最小化到托盘仍会准点触发提醒；在左下角「设置」中可随时导出/导入明文 JSON 备份（单文件 ≤ 16 MiB）。

> 两种模式共用同一安装包，随时可在桌面左下角或手机「设置」中切换，两份数据相互独立。详见 [本地模式说明](docs/local-mode.md)。

### 方式二：连接自建服务端

如果你已有运行中的 DeskAlarm 服务端（见下方 [部署](#部署)）：

1. 启动客户端并切换到「连接服务端」模式。
2. 在登录页顶部填写服务端地址（如 `<服务器地址>:8091`，自动补全 `http://`），点击「测试连接」确认可达。
3. 若为全新数据库，客户端会自动引导进入「初始化管理员」页面，设置管理员用户名与密码（≥ 8 位）后即可登录使用。

## 部署

仅在需要**多设备同步、多用户隔离或 MCP / Agent 接入**时才需要自建服务端。服务端由单个 API 容器（容器内监听 `8787`，默认对外映射 `8091`）与 PostgreSQL（≥ 13）组成。

### 1. 一键本地 / 试用部署（自带 PostgreSQL）

```bash
git clone https://github.com/soldier-cv/desk-alarm.git
cd desk-alarm
cp .env.example .env
# 编辑 .env，设置 PGPASSWORD（可用 openssl rand -base64 24 生成）
docker compose -f docker-compose.yml -f docker-compose.local.yml --env-file .env up -d --build
```

### 2. 连接已有 PostgreSQL 部署

```bash
cp .env.example .env
# 在 .env 中填写外部 PGHOST / PGPORT / PGDATABASE / PGUSER / PGPASSWORD
docker compose up -d --build
```

确认服务启动成功：

```bash
curl http://127.0.0.1:8091/healthz
```

### 服务端主要入口

| 入口 | 地址 | 说明 |
|---|---|---|
| 客户端 API | `http://<服务器地址>:8091/api/v1` | 桌面端与 Android 端连接地址 |
| 健康检查 | `http://<服务器地址>:8091/healthz` | 探活与部署验收 |
| MCP HTTP 入口 | `http://<服务器地址>:8091/api/mcp` | 仅认 Agent 令牌 |
| Agent REST API | `http://<服务器地址>:8091/api/agent` | 仅认 Agent 令牌，按 scope 限权 |

> 修改 `.env` 后必须执行 `docker compose up -d --force-recreate` 重新加载环境变量，`docker compose restart` 不会生效。数据库 Schema 初始化、v1→v2 迁移、CORS 放行与多端去重原理详见 [服务端部署指南](docs/server-deploy.md)。

## 配置

### 服务端环境变量（`.env`）

完整模板见 [`.env.example`](.env.example)：

| 变量 | 默认值 | 说明 |
|---|---|---|
| `PGHOST` | `db` | PostgreSQL 主机地址（连接外部库时填实际地址） |
| `PGPORT` | `5432` | PostgreSQL 端口 |
| `PGDATABASE` | `desk_alarm_local` | 数据库名 |
| `PGSCHEMA` | `desk_alarm` | 独立 Schema 名，启动时自动幂等建表 |
| `PGUSER` | `desk_alarm` | 数据库用户名 |
| `PGPASSWORD` | **必填** | 数据库口令（`<请使用随机强口令>`，为空将拒绝启动） |
| `WEB_PORT` | `8091` | API 对外映射端口 |
| `CORS_ORIGINS` | 空 | 额外允许的浏览器跨域源（逗号分隔，一般无需设置） |

### 客户端常用设置

- **主题切换**：支持默认暗色与莫兰迪浅色两套主题，左侧底部一键切换并自动同步到接管窗与快速记小窗。
- **静音时段与声音**：在应用设置中配置静音时段、提醒音效与默认归档天数（默认 30 天）。
- **应用内更新**：顶栏「更新」按钮支持检查、验签并安装新版本（详见 [更新机制](docs/update.md)）。
- **本地日志**：在设置页「本地日志」可调整级别与保留天数，并一键打开日志目录。

### MCP 与 Agent 令牌

登录客户端后，在左侧「Agent 令牌」中自助签发只读或读写令牌（明文仅显示一次，服务端只存哈希，随时可撤销；登录 token 调 MCP 会返回 403）。

- 支持 **stdio** 与 **HTTP** 双入口（`/api/mcp`）以及独立 REST API（`/api/agent`）。
- 写操作防呆规则：修改前先调用 `get_pursuit` 获取最新 `version`，批量变更先 `plan_changes` 再 `apply_changes`。其中 `importance=3`（P0）是 MCP/Agent 协议层的强提醒高优参数（并非客户端界面上的星标），设置时必须附带 `reason`。
- 详细工具列表与接入配置见 [MCP 接入说明](docs/mcp.md) 与 [MCP 使用规则](docs/mcp-rules.md)。

## 已知限制

- **不提供 Web 客户端**：桌面与 Android 共用前端源码但通过 Tauri 打包，因为设备推送、去重与令牌绑定依赖 OS 级 machine-id。
- **后台与省电限制**：Windows 最小化到托盘可正常提醒，彻底退出后需再次启动补发；Android 需授予通知与闹钟权限、关闭激进省电策略，手机重启后需打开一次应用（详见 [Android 说明](docs/android.md) 与 [唤醒计划](docs/wake-plan.md)）。
- **本地备份格式**：本地模式导出为明文 JSON 且单文件上限 16 MiB，导入会覆盖当前本地数据，请妥善保管并提前备份。
- **自建网络安全**：服务端默认以 HTTP 监听，如需在公网环境访问，请务必在前端套一层带 TLS（HTTPS）的反向代理。

## 文档与开发

| 文档 | 内容 |
|---|---|
| [本地模式](docs/local-mode.md) | 离线模式数据存储、备份导入导出与模式切换 |
| [服务端部署指南](docs/server-deploy.md) | PostgreSQL Schema 隔离、v1→v2 迁移、CORS 与多端去重 |
| [开发与构建指南](docs/development.md) | 源码开发、Windows/Android 构建、配色检查、CSP、测试套件与发版流程 |
| [提醒模型](docs/reminder-model.md) | 强弱提醒节奏、衰减复催、静音时段与自动归档规则 |
| [计划视图](docs/plan-view.md) | 项目标签汇总、时间轴分组与周计划摘要 |
| [提前推进](docs/start-advancing.md) | 「提前出现在今日」与静默推进条带设计 |
| [工作日历与打卡](docs/calendar-and-checkin.md) | 节假日同步、重复日程对齐与日常打卡 |
| [Android 说明](docs/android.md) & [唤醒计划](docs/wake-plan.md) | 原生保活、精准唤醒窗口与 APK 构建 |
| [应用内更新](docs/update.md) | 客户端更新校验与多源降级策略 |
| [MCP 说明](docs/mcp.md) & [MCP 规则](docs/mcp-rules.md) | Agent 令牌、工具清单与安全写操作约束 |
| [推进引擎](docs/drive-engine.md) & [多用户设计](docs/multi-user-design.md) | 服务端调度引擎与多用户隔离架构 |

从源码运行客户端、执行完整测试或发版，请直接参阅 [开发与构建指南](docs/development.md)。

## 许可

本项目采用 MIT 许可证开源，详见 [LICENSE](LICENSE)。
