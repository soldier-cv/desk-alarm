# 开发、测试与发版指南

本文档面向 DeskAlarm 的开发者与维护者，涵盖源码构建、配色与 CSP 规范、测试套件、目录结构与发版流水线。

## 本地运行与构建客户端

### 开发模式

```bash
cd app
npm install
npm run tauri:dev
```

### 打包构建

```powershell
# Windows：默认输出 NSIS 安装包；-NoInstaller 仅出裸 exe（自测更快）
.\scripts\build-windows.ps1
.\scripts\build-windows.ps1 -NoInstaller

# Android（需配置 Android SDK，详见 docs/android.md）
.\scripts\build-android.ps1                 # universal APK
.\scripts\build-android.ps1 -Target aarch64  # 仅 arm64
```

| 平台 | 产物路径 |
|---|---|
| Windows exe | `app/src-tauri/target/release/deskalarm.exe` |
| Windows 安装包 | `app/src-tauri/target/release/bundle/nsis/*.exe` |
| Android APK | `app/src-tauri/gen/android/app/build/outputs/apk/` |

### 架构与客户端约束

- 桌面与 Android 共用一套前端源码（Tauri 2），**不提供 Web 客户端**（浏览器无法获取 OS 级 machine-id，而设备身份是推送、去重与令牌机制的基础）。
- 桌面专属能力（托盘、全局热键、开机自启、应用内更新、多窗口）在 Rust 侧通过 `#[cfg(desktop)]` 隔离，前端按 `platform()` 条件隐藏。
- 设备身份取自 OS 级 machine-id（Windows 读注册表、Linux 读 `/etc/machine-id`、Android 读系统属性）。

## 配色与对比度检查

两套主题（默认暗色与莫兰迪浅色）统一定义在 `app/src/tokens.css`（Material Design 3 五级 Tonal Surface 容器阶梯 + 语义色角色），样式规则区禁止硬编码字面色值。

调整配色后务必运行对比度校验脚本（正文 ≥ 4.5:1、控件边界 ≥ 3:1，不达标非零退出）：

```bash
cd app && node scripts/contrast.mjs
```

## 关于 CSP

`app/src-tauri/tauri.conf.json` 中的 `app.security.csp` 在编译期写死。由于服务端地址由用户在运行时动态填写，无法静态穷举 `connect-src` 白名单，因此当前配置仅放开 `connect-src`（`http: https: ws: wss:`），其余指令保持严格。客户端只加载本地打包资源，不加载远程脚本。

## 测试套件

```bash
# 服务端测试
cd server
npm run typecheck && npm run build
npm run smoke                # 仅限隔离测试库；会重建 desk_alarm_smoke
npm run repeat               # 重复日期 24 项（月末 / 季度末钳位）
node scripts/verify.mjs      # 仅限隔离测试栈，会清理测试账户的全部事项
node scripts/e2e-check.mjs   # 联调自检，打已部署栈（非本地未构建代码）
npm run isolation            # 跨用户隔离 / 设备随用户走 / 看板接口（需栈运行中）

# 客户端测试
cd ../app
npm test                     # Vitest 回归
npx tsc --noEmit && npx vite build
node scripts/contrast.mjs    # 两套主题对比度校验

# 需求与代码对齐检查
cd ..
node scripts/align-check.mjs
```

冒烟测试依赖 `127.0.0.1:15432` 的 PostgreSQL（口令取自 `SMOKE_PG_PASSWORD`），可通过本地调试覆盖层快速拉起：

```bash
docker compose -f docker-compose.yml -f docker-compose.local.yml --env-file .env.local up -d --build
cd server && SMOKE_PG_PASSWORD=<your-password> npm run smoke
```

## 发版流程

推送版本标签前，先核对待发布提交并确保标签空闲；可在 GitHub Actions 手动运行 `build-client`（留空 tag）验证构建，通过后再打标签推送：

```bash
git tag v<major.minor.patch>
git push origin v<major.minor.patch>
```

| 内容 | 入口 | 验收项 |
|---|---|---|
| 客户端 | GitHub Actions（`.github/workflows/build.yml`） | GitHub Release 的 Windows 安装包、签名、Android 通用 APK 与 `latest.json` |
| Gitee 源码 | GitHub Actions（`.github/workflows/sync-gitee.yml`） | 主分支代码同步（不负责 Release 附件） |
| Gitee 附件 | Woodpecker（`.woodpecker/gitee-sync.yaml`） | 标签触发，等待 GitHub 附件就绪后同步清单与安装包 |
| 服务端 | Woodpecker（`.woodpecker.yaml`） | 核对部署流水线、镜像版本与 `/healthz` 健康检查 |

构建流水线会自动用 tag 覆盖 `tauri.conf.json`、`Cargo.toml` 与 `package.json` 中的版本号；手动填 tag 仅用于已推送标签的补包或重跑。

## 目录结构

```text
app/src/ui/               main.ts 主视图 / mobile.ts Android / takeover.ts 接管窗 / capture.ts 快速记
app/src/alarm.ts          跟进提醒控制器
app/src/api.ts            HTTP/WS 通信层、解析与乐观锁
app/src/styles.css        两套主题样式（桌面共用）
app/src/styles-mobile.css 移动端样式
app/src-tauri/src/        commands.rs 原生命令 / windows.rs 窗口行为 / update.rs 升级
app/src-tauri/gen/android/ Android 工程（含原生保活与推送服务）
shared/types.ts           前后端共享契约
server/src/               drive.ts 推进引擎 / policy.ts 算法 / repo/ 持久化 / routes/ 路由 / mcp/ 工具集
server/scripts/           smoke / repeat / verify / e2e-check / isolation-check
docs/                     设计与使用文档
docker/                   API 容器镜像构建文件
docker-compose.local.yml  本地调试覆盖层（临时 Postgres），生产不用
```
