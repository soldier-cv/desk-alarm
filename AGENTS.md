# AGENTS.md

技能入口：先读 `skill-ops`，再读 `dev-commons`，再读 `app-desktop`（技能包 github.com/soldier-cv/skills）。
开工先拉取：每次接受新的开发任务，开工先 `git fetch && git pull --ff-only origin main`（本仓默认分支 main），确认本地不落后远端，并看有没有别人未提交的改动。

给 AI agent 和在这个仓库里改代码的人看。规矩放这里，改代码前先读。

## 注释：写「为什么」，不写「是什么」

代码里不要堆描述性文字。**能靠读代码看懂的，一律不写注释。**

具体分三类：

**不写**（代码本身已经说了）
```ts
// 遍历所有条目
for (const e of entries) { ... }

// 返回时间标签
function dayLabel(ts: number) { ... }
```

**要写**（代码看不出来的「为什么」，一两句，不超过两行）
```ts
// pg 的 Client 不显式 connect 直接 query，promise 不会 settle
```

**不写，要挪到文档**（设计理由、背景、历史、权衡取舍）
```ts
// ❌ 全都喊等于全都听不见
// ❌ 共用的库里往 public 塞表会和别的项目撞名
// ❌ 提醒疲劳是提醒类工具死掉的头号原因
```

第三类属于设计决策和需求背景，写在：

| 内容 | 去处 |
|---|---|
| 设计决策与理由 | `README.md` 对应章节、`docs/design-v0.3.0.md` |
| 产品需求与规则 | `docs/requirements.md` |
| 运维与部署 | `README.md`、`.env.example` 注释 |
| 踩过的坑 | 代码里一行注释，或 `docs/` |

判据：**这句话删掉后，读代码的人会不会理解错或做错事？** 会，才留注释。不会，删掉。

代码里单条注释超过 2 行，基本都该挪走。

## 暗色主题：颜色必须算，不许挑

深色界面里「深字配深底」「框线融进背景」是这个项目最容易翻车的地方，眼睛看不出来。

- 正文对比度 ≥ 4.5:1
- UI 控件边界（输入框、勾选框、按钮）≥ 3:1

改 `app/src/styles.css` 的色板后跑：

```bash
cd app && node scripts/contrast.mjs
```

不达标会 exit 1。别靠目测判断。

**禁用**：在深色背景上用接近背景色的边框或文字。输入框、复选框这类边界一律用 `--line-input` / `--line-ctrl`，不要用 `--line`（那只是分隔线）。

## 验证：改了就说改了，不说「应该没问题」

- 服务端改动 → `cd server && npm run smoke && npm run e2e`
- 重复提醒日期改动 → `cd server && npm run repeat`（月末钳位，必须先 build）
- 客户端改动 → `cd app && npm test && npx tsc --noEmit && npx vite build`
- 安卓 Kotlin 改动（`gen/android/**/*.kt`）→ 推 tag 前必须本地真编译：`gradle -p app/src-tauri/gen/android :app:compileUniversalReleaseKotlin :app:compileArm64ReleaseKotlin`。类型错误只在 Gradle 编译期暴露，tsc / cargo test 都查不出来；别因为要联网下载 Gradle 就跳过，CI 挂一次比本地下载慢得多。原因与踩坑见 `docs/android.md`。
- 颜色改动 → `node scripts/contrast.mjs`
- 服务端地址解析改动 → `cd app && node scripts/url-check.mjs`
- 需求规则改动 → `node scripts/align-check.mjs`
- 端到端 → `node server/scripts/verify.mjs`（需要栈起着）

`smoke` 会建临时库跑完删掉。`e2e` 打真实部署，跑完自动清理。

**提交说明**：`<type>(scope): 中文描述`，clone 后 `git config core.hooksPath .githooks` 启用 commit-msg 钩子，`python3 scripts/check-commit-msg.py --range origin/main..HEAD` 自查（规则源：skills dev-commons + app-desktop）。

**文档同批**：只要改了 `server/src/**`、`app/src/**` 或 `shared/types.ts` 里的规则/行为，同一批提交必须更新对应的 `README.md`、`docs/`、`CHANGELOG.md` 与设置页文案；设计定稿先写文档再写代码。提交前自查 `git diff --stat`：有逻辑改动却没有 `.md` 改动，就是漏了。

## 跨平台：不要引入 Windows 专属代码

客户端出 Windows 安装包；Android 代码就绪、在有 SDK 的机器上构建（见 `docs/android.md`）。`app/src-tauri/src/` 下桌面专属能力用 `#[cfg(desktop)]` 隔开，移动端只保留共用部分。

注意 `windows.rs` 这个文件名有误导性——它管的是「应用自己的三个窗口」，不是 Windows 系统 API。

要新增平台能力时，先确认 Tauri 抽象层是否已覆盖，别直接调 Win32。

## CSP：connect-src 不要改回白名单

`app/src-tauri/tauri.conf.json` 的 `app.security.csp` 是编译期写死的，而服务端地址由用户在运行时填。把具体地址列进 `connect-src` 会导致用户填别的地址时被静默拦掉，表现为「连不上」。

`connect-src` 保持 `http: https: ws: wss:`，其余指令保持严格。

改 `DEFAULT_CONFIG.baseUrl` 时不用再动 CSP，但要知道两者的关系：这个地址必须在 CSP 允许范围内才连得上。

## CORS：桌面端的请求靠服务端放行

客户端的页面源是 `http://tauri.localhost`，跟服务端不同源，浏览器只认服务端回的 `Access-Control-Allow-Origin`。CSP 通过不代表能连上，两个都要对。

`server/src/cors.ts` 里是硬编码的客户端源 + `CORS_ORIGINS`。删掉或收窄它，客户端会报「连不上」——而 curl 一切正常，这类故障先看响应头有没有 ACAO。

## 数据库

- 全部表在 `PGSCHEMA` 指定的 schema（默认 `desk_alarm`），靠 `search_path` 隔离
- `general_db` 是共用库，`public` 不许动
- 服务端是唯一的计时权威：打扰由服务端 tick 算停滞等级并写 `nudges`，`last_activity_at` 只由服务端的跟进/调度写，客户端不自己判「该不该响」
- 不要引入 `pgcrypto` 之类需要装扩展的依赖，共用库里装扩展常没权限

## 环境变量

- 改 `.env` 后必须 `docker compose up -d --force-recreate`，`restart` 不重载环境变量
- 端口：对外只有 `8091`（`WEB_PORT`，映射到 api 容器的 8787），没有 nginx 网关；`8090` 被本机别的服务占了，别用