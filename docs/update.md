# 应用内更新

桌面端自带版本检查：**Gitee 优先、GitHub 降级**。入口是顶栏「更新」按钮。

涉及文件：`app/src-tauri/src/update.rs`（Rust）、`app/src/about.ts`（「关于」面板的检查 / 下载 / 安装按钮）。

## 为什么不用插件内置的 `endpoints` 轮询

官方 `tauri-plugin-updater` 的配置形如：

```json
{ "plugins": { "updater": { "pubkey": "...", "endpoints": ["..."] } } }
```

它只是「按顺序试 URL，第一个成功就用」。而 Gitee 镜像是**可能静默落后**的：
GitHub 构建与 Woodpecker 的 Gitee 附件同步是独立流水线，
所以「镜像停在旧版」是一种会长期存在的状态，而不是不该发生的意外。

只配 endpoints 的后果：Gitee 返回一个旧 tag ⇒ 插件判定「已是最新」，
而它**不会再去看 GitHub**。用户就卡在旧版，界面上毫无异常。

所以这里自己拉两份 `latest.json`，做完版本比较与落后复核后，
再把确定的那一条 endpoint 交给插件去下载安装。

Gitee 的 `/releases/latest/download/latest.json` 在本仓库实测返回 404，
所以 Gitee 清单地址改为调 API `/api/v5/repos/huaxudong/desk-alarm/releases/latest`，
从 `assets` 里找名为 `latest.json` 的 `browser_download_url`。
这个地址会校验域名前缀，防止远端清单把更新器指向别的机器；
真正下载安装用的是 `resolve()` 拿到的那条 URL，不再按 `source` 字符串猜。

两条通道的判定规则（两个方向都不能搞错）：

- 探测到 GitHub 更新 ⇒ **用**它（镜像在骗人，用户必须能更新）
- 探测失败 ⇒ **维持**「已是最新」（拿不到证据不等于有更新；
  反过来处理会让断网时凭空提示有新版，比不检查更糟）

两边的 `latest.json` **不是同一份内容**：

- GitHub Release 上的清单，下载地址指向 GitHub 自己的附件 —— 它是降级通道，
  只把清单放 GitHub、URL 却写 Gitee，等于一降级就 404；
- Gitee Release 上的清单，由 Woodpecker 的 `gitee-sync` 流水线 把地址改写成 Gitee，
  国内用户走主通道。

## 镜像清附件之后：地址探活与换边

Gitee 免费仓库所有 Release 附件合计只有 1GB，发版时会删掉更早版本的附件
（历史策略只保留当前版 + 上一版）。于是会出现这种情况：

> 昨天检查到 v2.0，今天发了 v2.4，Gitee 上 v2.0 的附件已经没了。

客户端为此有三道兜底，任何一道都不依赖"用户记得重新检查"：

1. **检查阶段探活**：清单里的安装包地址在 Gitee 上时，`HEAD` 一次确认附件还在；
   不在就换成 GitHub 上的同名同版本附件，并在提示里写明"镜像附件缺失"。
   GitHub 是源站，不探活，省一次往返。
2. **下载阶段换边**：真下载失败（404 / 连接中断）时，先把同一个版本的
   地址换成镜像对端再下一次（两个 Release 的附件是同一份字节，签名仍然对得上）。
3. **重新解析**：还失败就重新问一次最新发行版并重试 —— 期间发了新版就直接下新版，
   清单回退到更旧版本则拒绝，避免降级。

`download_update` 返回的是**实际下到的版本号与下载源**（`{ version, source }`），不是点按钮时面板上那个；
前端拿到后会重新核对一次版本，避免"下载 v2.0、面板写 v2.4"。

## 下载进度与来源展示

- `check_update` 返回的 `downloadSource` 由实际安装包地址（`artifact_url` / 安卓 `apk_url`）判定为 `Gitee` 或 `GitHub`；探活换边后反映真实下载端，关于面板据此显示当前下载源徽标。
- 桌面端 `download_update` 通过 Tauri 事件 `update:download-progress` 上报阶段（`resolving` / `downloading` / `switching` / `verifying` / `finished`）、实际来源、已下载字节数、总大小与百分比（约 120ms 节流）；发生镜像换边时会推送切换提示并切到新来源重新计时。
- 弹窗关闭后进度状态保留在前端模块内，重新打开「关于」仍可看到实时进度与来源；安卓端在弹窗内展示实际下载源，并提示在系统通知栏查看 `DownloadManager` 进度。

安卓端不用 Tauri updater，下载地址由 Kotlin 的 DownloadManager 直接用，
所以前端在点"下载并安装"时会**先重新 `check_update`** 再取地址 ——
缓存里的 URL 会随着镜像清附件失效，不能直接复用。

已下载但还没安装的包也会校验版本：`install_update` 只在待安装版本
高于当前运行版本时才执行；点了「安装」还会再问一次远端，
已经有更新版本就拒绝并让用户重新下载（断网时这一步跳过，包本身有签名校验）。

## 为什么用官方插件而不是自己下载安装

自写 updater 的代价不在"拉 JSON + 下文件"，而在**安装那一半**：
Windows 要处理 UAC 提权与"运行中的 exe 无法自删"的换名接力。
这些没有跨平台 API，且失败现场极难复现。

官方插件要求 Release 里有 `latest.json` + `.sig`、校验依赖打包期注入的
`pubkey`，代价是**必须养一对签名密钥**。本仓库接受了这点：
签名校验和 UAC 提权静默安装都由插件负责。

代价写在下面「签名密钥」一节 —— 私钥丢了发不出新版本，泄露了能被人签假包。

## 签名密钥

`tauri.conf.json` 的 `plugins.updater.pubkey` 是公钥，可以公开。

私钥在 GitHub Secrets 的 `TAURI_SIGNING_PRIVATE_KEY`，打包时由
`TAURI_SIGNING_PRIVATE_KEY` 环境变量注入产生 `.sig` 文件。
**私钥丢失或泄露会导致无法签发新版本，或被人签发包**，需重新生成并
发布一个带新公钥的版本。

生成方式（当前这对已生成，无密码）：

```bash
cd app && npx tauri signer generate --ci -w ~/.tauri/deskalarm.key
```

## latest.json 的生成

`createUpdaterArtifacts: true` 让打包器产出 `.sig`。CI 需要把
「版本 + 各平台的 url 与 signature」拼成静态 JSON 上传到 Release，
客户端才读得到。格式见 Tauri 官方文档的 Static JSON File 一节。

`latest-json` job 生成的清单里 URL 指向 **GitHub**；Woodpecker 的 `gitee-sync` 流水线
从 GitHub 下载附件后，把清单里的地址改写成 **Gitee**，等安装包都传完再传清单。
两份清单的版本号与签名完全相同，只有附件地址不同。

已经发布过的旧版本（比如 v2.4.0）在 GitHub 上的清单仍写着 Gitee 地址；
客户端下载失败时会自己把 Gitee 地址换成 GitHub 的同名附件，不需要补发热修版本。

## Gitee 配额

Gitee 免费仓库所有 Release **附件合计 1GB**，超了当天就没法再传。
旧版 `gitee-release` 每次发版都会先删掉"比当前版本更早"的 Release 附件，
只保留当前版和上一版；源码 zip/tar.gz 不往 Gitee 传。
上传按体积从小到大，单个文件失败不打断其余文件，最后统一报错。

## 上传慢不是故障，别用总超时去"治"它

当前版本由 `.woodpecker/gitee-sync.yaml` 触发镜像同步，默认最多等待 GitHub 附件一小时。以下记录迁移前的上传问题。

旧版 Gitee 的附件上传走的是 Azure runner → Gitee 的跨境链路，实测只有 **10~16 KB/s**。
26 MB 的 APK 正常就要 **30~45 分钟**：

| 版本 | APK 上传耗时 | 结果 |
|---|---|---|
| v2.2.3 | 27m57s | 成功（无总超时） |
| v2.4.0 | 34m01s | 成功（无总超时） |
| v2.3.0 | 44m37s | 成功（无总超时） |
| v2.4.1 | 15m00s | 被 `--max-time 900` 掐断 |
| v2.5.0 | 15m00s | 被 `--max-time 900` 掐断 |

v2.4.1 给所有请求加了「总超时」防挂死，但 900 秒比这条链路的正常耗时还短。
之后每次都在第 900 秒被自己砍掉，日志写成 `0 bytes received` —— 看起来像网络
断流，实际是超时上限设小了。所以：

- **总超时给到 2 小时**（`--max-time 7200`），让慢但还在走的传输走完；
- **判断卡死用速度阈值**：`--speed-limit 1024 --speed-time 300`，低于 1 KB/s
  持续 5 分钟才放弃重试。两个机制正交，一个管"别等太久"，一个管"别等太短"；
- job 的 `timeout-minutes: 300` 显式写出来，不依赖默认的 6 小时。

同理，Gitee 上的 `latest.json` **最后上传**：清单出现即代表"这版可以更新了"，
而 APK 还要传半小时，先传清单会让这段时间里检查更新的客户端拿到 404 的地址。

镜像校验按清单里每个地址**自己的主机**去 HEAD，而不是一律拼 Gitee 前缀：
APK 没传上去时清单会回退到 GitHub 地址，用 Gitee 前缀去验必然 404，
会把一次正确的回退报成故障。

## 安卓端在线更新（应用内检查 + 下载安装）

安卓端不走 Tauri updater（APK 无法像 exe 那样静默替换），而是「Rust 检查 + Kotlin 安装」：

- `update.rs` 的 `platform_key()` 在 android 上返回 `android`，从 latest.json 读 android 条目的 APK 下载地址；APK 靠 Android 正式签名防篡改，清单里 signature 可为空（`needs_signature()`）
- `ApkInstallerPlugin.kt`（gen/android 下）：用系统 `DownloadManager` 下载 APK，完成后经 FileProvider + `ACTION_INSTALL_PACKAGE` 调起系统安装器；Android 8+ 需用户授予「安装未知应用」权限（插件会引导到设置页）
- 移动端设置页「应用更新」分组：`check_update` 检查版本，有新版本则 `invoke('plugin:apk-installer|download_and_install', {url, fileName})`
- 点「下载并安装」前会重新 `check_update` 再取地址：镜像清理旧附件后，上次检查拿到的 URL 可能已经 404
- CI（`build.yml`）的 latest-json job 在清单里加 `android` 条目，URL 先指向 GitHub 的 `desk-alarm_<版本>_android-universal.apk`，Gitee 那份清单在上传前改写成 Gitee 地址

注意：只有推 `v*` tag 触发 CI 重新生成 latest.json 后，android 条目才会出现在清单里；在此之前真机检查更新会提示「清单里没有当前平台（android）的安装包」，属正常现象。
