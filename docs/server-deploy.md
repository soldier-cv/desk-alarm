# 服务端部署与数据库指南

本文档补充 `README.md` 中省略的服务端数据库隔离、版本迁移、CORS、初始化与多设备去重实现细节。

## 数据库与 Schema 隔离

DeskAlarm 服务端启动时会自动在目标 `PGSCHEMA`（默认 `desk_alarm`）下幂等创建 12 张表（`users` / `devices` / `sessions` / `agent_tokens` / `pursuits` / `steps` / `followups` / `audit_logs` / `nudges` / `pursuit_devices` / `idempotency` / `settings`），可反复启动。`audit_logs` 只记录改名/备注/项目/步骤文字等非推进修改，不进入推进时间线。

- **多应用共用库隔离**：若与其它项目共用同一个 PostgreSQL 数据库，通过独立 `desk_alarm` schema 与 `search_path` 隔离，`public` schema 保持零表。换机器或重建库时，使用目标库 owner 执行：

```sql
CREATE SCHEMA desk_alarm AUTHORIZATION desk_alarm;
```

- **UUID 函数**：`gen_random_uuid()` 自 PostgreSQL 13 起为内核内置函数，无需安装 `pgcrypto` 扩展。
- **自动列升级**：服务端启动时会自动补齐 `pursuits.plan_history` 与 `progressed_at` 等增量列。旧记录仅统计升级后的变更，不反推缺失的原计划。

### 从 v1 迁移到 v2

> v2 为架构重构（Entry → Pursuit），数据模型不兼容 v1。

升级步骤（按用户幂等，可重复执行）：

```bash
cd server
npm run db:init      # 创建 v2 新表
npm run migrate:v2   # 将旧 entries / dismissals 迁移到新表
```

设计动机与调度算法见 [推进引擎](drive-engine.md)。

## Docker Compose 运行方式

- **标准生产部署（连接外部 PostgreSQL）**：在宿主机 `.env` 中配置真实数据库连接信息后运行：

```bash
docker compose up -d --build
```

- **本地调试部署（附带临时 PostgreSQL 18 容器）**：`docker-compose.local.yml` 仅作为调试覆盖层使用，会将 Postgres 暴露到 `127.0.0.1:15432`：

```bash
docker compose -f docker-compose.yml -f docker-compose.local.yml --env-file .env.local up -d --build
docker compose ps
```

对外仅暴露单个 `api` 容器（容器内监听 `8787`，宿主机映射 `WEB_PORT`，默认 `8091`），客户端直连 API 与 WebSocket，无独立 nginx 网关。

> **重要**：修改 `.env` 后必须运行 `docker compose up -d --force-recreate` 重新创建容器，`docker compose restart` 不会重新加载环境变量。更换端口只需调整 `.env` 中的 `WEB_PORT`。

## 首次管理员初始化与用户隔离

- 全新数据库中没有任何账号，服务端不从环境变量读取初始管理员密码。
- 首次启动桌面客户端并连上服务端时，会出现「初始化管理员」页面，填写用户名、密码及确认密码（≥ 8 位）即可完成初始化；`users` 表非空后该入口自动关闭。
- 后续用户在客户端「设置 → 用户管理」中创建、禁用或删除，系统看板仅管理员可见。
- 不同用户之间的提醒、设备与设置完全隔离；同一台机器切换账号登录时，设备归属自动跟随新用户，旧会话立即失效。
- 同一账号在桌面与 Android 端使用一致的首字头像配色（随主题调整明暗），角色以账号旁的文字标识为准。

## CORS 与客户端来源

Tauri 客户端页面源（如 `http://tauri.localhost`）与服务端不同源，服务端通过 `server/src/cors.ts` 放行客户端自带源。如需接入自建 Web 前端，请将其源地址（逗号分隔）写入 `.env` 的 `CORS_ORIGINS` 并重建容器。

## 客户端与服务端版本同步

客户端和服务端需要同步升级到同一版本。服务端新增或变更接口时，旧服务端会对新客户端返回 404，表现为详情页「跟进历史加载失败」等功能异常；发版或手动部署时请确认远端运行镜像的版本已切换，而不只是更新客户端安装包。

## 多设备去重与事务性投递

- **服务端为唯一计时权威**：客户端通过 `serverNow()` 对齐时钟，不自行判断触发时机。调度器按 tick 计算并写入 `nudges`，`last_activity_at` 仅由服务端的跟进与调度写入。
- **事务性 Outbox**：推进引擎仅写入 `pending` 投递记录，由独立轮转器送出；只有通道确认接收后才标记为 `delivered`。
- **跨端即时去重**：任意设备处理推进项后，服务端立即将残留 `pending` 标记为 `acked` 并广播 `pursuit.followed`，其它正在响铃的设备立即停铃并关闭接管窗。
- **离线补发**：关机、断网或仅单端在线期间漏掉的提醒不会丢失。设备上线时 `welcome.overdue` 会携带当前所有逾期未处理项（非静音时段）：强提醒合并拉起接管窗，弱提醒发 1 条汇总通知。未指定推送范围的推进项默认广播给该用户所有在线设备。
