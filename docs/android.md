# Android 端

## 应用内更新

系统下载服务在应用进程外发送完成广播。客户端在下载入队前用 `ContextCompat.RECEIVER_EXPORTED` 注册监听，只在任务 ID 匹配、DownloadManager 确认成功且 APK 文件存在时打开安装器。下载失败、超时（10 分钟）、调起安装器失败或页面所属 Activity 销毁时释放监听并结束前端等待，避免一直占着「上一次下载尚未完成」。FileProvider 声明 `external-files-path`，覆盖 `getExternalFilesDir` 下的安装包。

旧版若提示缺少 `RECEIVER_EXPORTED` 或 `RECEIVER_NOT_EXPORTED`，应用内更新救不了已安装的旧客户端：从「设置 → 关于 → GitHub / Gitee 发行页」下载同签名的新版 universal APK，直接覆盖安装，保留本地数据。回归时在 Android 14 及以上确认成功下载只弹一次安装器，失败后可重试，其他下载完成不会触发安装。关于页的发行页链接在 Android 上同样通过 `open_external` 唤起系统浏览器打开（`opener` 插件在移动端也注册），不在 WebView 内直接跳转，避免发行页里的 APK 链接无法下载。

> 本地模式使用 `LocalAlarmReceiver` 接收 `AlarmManager` 唤醒，不启动在线保活服务。主界面保存变更和回到前台时更新原生计划，Android 锁屏时由原生层通知，回到前台补齐跟进与周期状态。以下 WebSocket 和在线设备机制限连接服务端时使用。详见 [本地模式](local-mode.md)。

Android 端的 Rust 源码和 Windows 端共用，协议、解析、提醒逻辑（`api.ts` / `alarm.ts` / `theme.ts` / `tokens.css` / `widgets.ts`）也共用；但**界面是独立的一套**：桌面布局在窄屏上会被挤烂，所以 Android 走 `mobile.html` + `src/ui/mobile.ts` + `styles-mobile.css`，遵循 Material Design 3 移动端范式：顶部应用栏（含连接切换与主题快切）+ 底部四页签导航栏（今日 / 计划 / 看板 / 设置，带药丸选中指示器与计数角标；计划页内嵌 未完成 / 已完成 / 已归档 筛选）+ 底栏右端的加号 唤起「随手记」Modal Bottom Sheet。默认首屏直达「今日」，详情页支持直接编辑标题与截止时间，强提醒采用全屏模态并将操作区下沉至底部拇指热区。`tauri.android.conf.json` 让 Android 只建 `main` 一个窗口并指向 `mobile.html`——若沿用桌面的三个窗口配置，capture 小窗会盖在最上面，表现为「打开就是空白随手记页」。

Android 端的差异：

1. **后台保活与锁屏即时到达**：`DeskAlarmKeepAliveService` 是常驻前台服务，但**不再常开连接**：平时只挂一个精确闹钟，到下一条截止前 45 秒醒一次、或每 10 分钟醒一次同步、免打扰整段睡。醒着时它自己连 `/stream`、自己弹通知；锁屏后 WebView 的 JS 会被系统冻结，所以连接和通知必须在原生层。登录成功后 JS 通过 `plugin:push|start` 把服务端地址和 token 交给它。JS 侧仍保留一条 WS 只用于界面同步和前台强提醒模态，**不再弹系统通知**（避免和原生重复）。原生服务认 `pursuit.nudge`（L2 轻提醒、L4 强提醒常驻通知）、`pursuit.overdue_digest`（弱提醒每 3 小时汇总）、`pursuit.followed` / `pursuit.deleted`（清通知）和 `welcome` 里的 `overdue` / `due` / `overdueStrong`；逾期复催的档位与文案都由服务端给，手机只比较文案变没变，不复刻阶梯。完整模型见 `docs/wake-plan.md`。不依赖 Google 服务，国产 ROM 可用
2. **机器指纹**：`machine_id()` 在 Android 上读 `ro.serialno` 等系统属性，不是 Windows 注册表
3. **无设备锁定 / PIN**：桌面和移动端都不提供设备锁定与 PIN，锁屏提醒受系统设置影响。
4. **图标**：`icons/android/` 的 launcher 图标由桌面 `icon.png` 直接生成（无 Tauri 默认的黑色外框），`gen/android/.../res/` 里是同一份拷贝
5. **明文 HTTP**：服务端地址是用户在运行时填的 `http://<局域网 IP>:8091`，所以 `gen/android/app/build.gradle.kts` 里 `usesCleartextTraffic` 在 `defaultConfig` 就置为 `true`（Tauri 默认只给 debug 开，release 会被 Android 直接拦掉，表现为「测试连接连不上」）。`connect-src` 同理保持宽松，不能把具体地址写进白名单
6. **强提醒抢前台**：联网强提醒使用高优先级通知，并在系统允许时请求亮屏。应用不越过系统锁屏，解锁后再处理对应事项。详见「强提醒抢前台」一节。

退出登录、切换服务端或登录失效时清理旧会话的原生凭据、唤醒闹钟与通知。设置页「发送测试通知」只请求即时普通通知，不验证锁屏唤醒或定时到达。联网失败不再自动显示管理员初始化。

## 当前状态：代码就绪，发版走 GitHub Actions

代码侧已经为移动端做好了适配：
- `lib.rs` 用 `#[cfg(desktop)]` / `#[cfg(mobile)]` 隔开桌面专属插件（托盘、开机自启、全局热键、单实例、多窗口），移动端保留通知插件，另注册 `push`（保活）与 `apk-installer`（应用内更新）两个 Android 插件
- `machine_id()` 有 Android 分支；`platform()` 会返回 `android`，前端据此隐藏桌面专属按钮
- `shared/types.ts` 的 `Platform` 含 `android`

**发版不用本机 SDK**：推 `v*` tag 后，GitHub Actions 的 `android` job 在 ubuntu-latest 上补齐 NDK/build-tools，打出 APK 并挂到同一个 Release，再由 Woodpecker 的 `gitee-sync` 流水线同步到 Gitee。Runner 自带 Android SDK，本地这套步骤只用于离线调试。

## 发版：APK 签名与 Secrets

Android 只允许同证书覆盖安装。debug 证书的签名每轮 runner 现生成，拿它发版会导致用户下一版 `INSTALL_FAILED_UPDATE_INCOMPATIBLE`，所以发版链路**必须有正式签名**：

1. 生成一次发布密钥（只做一次，丢了就无法给现有用户升级）：

   ```bash
   keytool -genkeypair -v -keystore release.jks -alias deskalarm \
     -keyalg RSA -keysize 2048 -validity 10000
   # 记下 storePassword / keyPassword；下面四个值要和 keystore 一起保存
   ```

2. 取签名指纹（CI 用它强校验产物，防止 Gradle 静默回退 debug 签名）：

   ```bash
   keytool -list -v -keystore release.jks -alias deskalarm | grep 'SHA256:'
   # 形如 3A:9F:...，去掉冒号与空白后就是 ANDROID_CERT_SHA256
   ```

3. 在 GitHub 仓库 Settings → Secrets 添加：

   | Secret | 值 |
   |---|---|
   | `ANDROID_KEYSTORE_B64` | `base64 -w0 release.jks`（Windows 用 `certutil` 或 Git Bash） |
   | `ANDROID_KEYSTORE_PASSWORD` | keystore 口令 |
   | `ANDROID_KEY_ALIAS` | 如 `deskalarm` |
   | `ANDROID_KEY_PASSWORD` | key 口令 |
   | `ANDROID_CERT_SHA256` | 上一步的 SHA-256 指纹（冒号可留可去） |

CI 会把 keystore 解码到 `gen/android/app/release.jks`，把口令写进 `gen/android/keystore.properties`。两者都被 `.gitignore` 挡住，不会入库。发版前检查 Secrets 齐全，打完包用 `apksigner verify --print-certs` 比对指纹，任一不符直接让 job 失败。

APK 版本号由 tag 决定：`scripts/set-version.mjs` 更新 `tauri.conf.json`，Tauri 据此生成 `versionName` 和 `versionCode`（`major*1000000 + minor*1000 + patch`）。tag 不递增会导致用户看不到更新。

CI 验签与上传通过 `scripts/select-android-apk.sh` 选定唯一 `universal` APK（缺包、多候选或包内缺少 `arm64-v8a`/`armeabi-v7a` 原生库时直接失败，不会退回其它架构包）。

产物：`desk-alarm_<版本>_android-universal.apk`，同时出现在 GitHub Release 和 Gitee Release。移动端不装 Tauri updater 的静默安装包，但应用内更新仍会读 `latest.json`，取其中 `android` 条目的 APK 地址交给 `apk-installer` 用 DownloadManager 安装；用户也可以从 Release 页手动下载。

## 构建步骤（离线调试，在有 SDK 的机器上）

### 1. 装 SDK 组件

```powershell
$sdk = "$env:LOCALAPPDATA\Android\Sdk"
& "$sdk\cmdline-tools\latest\bin\sdkmanager.bat" "platform-tools" "build-tools;36.0.0" "ndk;26.1.10909125" "platforms;android-36" "platforms;android-37.0"
```

OkHttp 5 要求应用 `compileSdk` 37，Tauri 各模块仍是 36，所以 `android-36` 与 `android-37.0` 两个 platform 都要装；`targetSdk` 保持 36。

### 2. 设环境变量

```powershell
$env:ANDROID_HOME = $sdk
$env:ANDROID_SDK_ROOT = $sdk
$env:NDK_HOME = "$sdk\ndk\26.1.10909125"
# JAVA_HOME 指向 Android Studio 自带的 jbr（或装 JDK 17/21）
```

### 3. 装 Rust android target

```bash
rustup target add aarch64-linux-android armv7-linux-androideabi i686-linux-android x86_64-linux-android
```

### 4. 一键构建

```powershell
.\scripts\build-android.ps1                 # universal APK
.\scripts\build-android.ps1 -Target aarch64  # 只打 arm64，体积小很多
.\scripts\build-android.ps1 -Version v0.2.0  # 按 tag 版本号打包
```

脚本会自动判断要不要跑 `npx tauri android init`（`gen/android` 不存在时才跑，避免覆盖本地 gradle 改动），然后 `vite build` + `tauri android build --apk`。

产物在 `app/src-tauri/gen/android/app/build/outputs/apk/`。

> 首次跑会生成 `app/src-tauri/gen/android`，这是 Tauri 的 Android 工程骨架（Gradle 项目），由 `tauri android init` 产出，**不要手工编辑**；生成后提交到仓库，后续机器不用再 init。

### 改了 Kotlin 必须本地编译再发 tag

推 `v*` tag 会触发 CI 编译全部 Kotlin 变体。Kotlin 的类型错误**只在 Gradle 编译期暴露**，tsc、cargo test、vite build 全查不出来——发版前只跑那几套检查就推 tag，等于把编译错误留给 CI，构建挂了还得补一个新 tag。所以动过 `gen/android/**/*.kt` 后，先本地真编译一遍：

```powershell
$env:ANDROID_HOME = "$env:LOCALAPPDATA\Android\Sdk"
& .\app\src-tauri\gen\android\gradlew.bat -p app\src-tauri\gen\android :app:compileUniversalReleaseKotlin :app:compileArm64ReleaseKotlin
```

`universal` 是 CI 里报错的那个变体，务必编到。若 `~/.gradle/wrapper/dists` 缓存被清、wrapper 要联网下载 9.6.1 又连不上，从 `https://mirrors.cloud.tencent.com/gradle/gradle-9.6.1-bin.zip` 下载解压，直接用解压出的 `gradle.bat` 跑上面两个 task（Gradle 会自己拉 AndroidX/OkHttp 等依赖）。

踩过的坑：给 `NotificationChannel.setSound` 第二个参数传了 `AudioManager.STREAM_NOTIFICATION`（Int），它要的是 `AudioAttributes`，Kotlin 报 `argument type mismatch`，v1.2.1 因此 CI 构建失败，v1.2.2 修复。正确写法见 `DeskAlarmKeepAliveService.kt` 的 `applySoundSetting()`。

## 后台保活怎么工作

`MainActivity` 启动时调用 `startForegroundService`，拉起 `DeskAlarmKeepAliveService`（`gen/android/app/src/main/java/.../DeskAlarmKeepAliveService.kt`）。它的职责只有一件：**在该醒的时刻醒过来，连一次，把服务端算好的东西发出去**。

- 应用在前台（`MainActivity.onResume`）→ 常连 + 60 秒心跳，界面实时、处理完立刻撤通知；
- 退到后台（`onPause`）→ 断连、放掉 `PARTIAL_WAKE_LOCK`，排一个精确闹钟；
- 到点窗口 → 醒在 `dueAt - 45s`，连住到 `dueAt + 60s`，接住服务端在 `dueAt` 推来的 `pursuit.nudge`；
- 免打扰时段 → 整段睡到 `quietEnd - 45s`，连住跨过 `quietEnd` 接补给。

醒来说什么由服务端决定：`welcome.overdue` 带 `level` 和 `reason`，手机记住每条上次用的文案，没变就不再响。远端删除或改期的条目，醒来发现不逾期就静默——**计划过期只会早醒或晚醒，不会说错**。取舍与常量见 `docs/wake-plan.md`。

`welcome.due` 只给本设备接下来最近的 10 个到点时刻，`welcome.overdueStrong` 是逾期强提醒条数（决定兜底同步疏密）。不传整份列表：客户端要的是「下一次醒在什么时候」，不是数据本身。

通知渠道是 `deskalarm_keepalive`（低重要性，不发声）。Android 13+ 首次启动会请求 `POST_NOTIFICATIONS`；不给权限服务照常运行，只是通知不进抽屉。Android 14+ 必须声明前台服务类型，这里用 `specialUse`（配合 `FOREGROUND_SERVICE_SPECIAL_USE` 权限和清单里的用途说明）——它不像 `dataSync` 那样在 Android 15+ 有 6 小时上限，适合常驻连接。不上 Play 商店，所以不需要在 Play Console 做类型声明。

这套方案不依赖 Google 服务，大陆国产 ROM 可用。用户仍然需要在系统设置里关掉电池优化、把应用锁在最近任务里——前台服务是必要条件，不是万能豁免。极端情况下（ROM 主动清理、网络切换）WS 仍可能断，重连后 `welcome` 会把离线期间的提醒补发。

省电的做法是**待机时不保持连接**：后台只挂一个精确闹钟，醒在「下一条截止前 45 秒」和「现在 + 10 分钟」里更早的那个，连一次、收 `welcome`、发通知、重排、再睡。免打扰时段服务端一条都不发（`driveUser` 直接 `continue`，`welcome.overdue` 也清空），所以整段睡到 `quietEnd - 45s`，醒来连住跨过 `quietEnd` 接补发。到点窗口内连住到 `dueAt + 60s`，服务端在 `dueAt` 那一秒推过来，准时性不变。`PARTIAL_WAKE_LOCK` 只在醒来和前台期间持有，待机时放掉。完整取舍见 `docs/wake-plan.md`。

边界闹钟用 `setExactAndAllowWhileIdle`（清单同时声明 `SCHEDULE_EXACT_ALARM` 与 `USE_EXACT_ALARM`）。拿不到精确闹钟权限时退化成 `setAndAllowWhileIdle`，可能晚几分钟叫醒，`welcome` 的补发兜底不会丢。待机时这台手机在设备列表里显示离线，下次醒来连上就恢复。已知边界：重启后闹钟和常驻服务都不会自己起来（没有 `BOOT_COMPLETED`），要等打开应用；免打扰里从桌面端改时段，手机睡着收不到 `settings.changed`，会按旧时段醒，醒来立刻用新设置重排；远端新建、10 分钟内就到点的条目最晚晚一个同步间隔。断连重连是指数退避（3 秒起到 5 分钟封顶，带抖动）。

## 强提醒抢前台

仅联网模式使用这条全屏通知链路。本地模式仍由系统通知提醒。Android 14+ 的全屏通知权限、厂商后台弹出策略及通知权限会影响实际表现；若只允许普通通知，可以点击通知进入应用。

- 每条强通知的 `PendingIntent` 使用独立 action 和事项 ID。原生层只保存 ID 与随机标识的对应关系，不保存待接管正文；旧路由被替换、取消或切换到本地模式后失效。多条逾期补发时只为第一条发起全屏请求。
- `MainActivity` 核对路由后可在 API 27+ 请求亮屏，不显示在系统锁屏之上。通知提供隐藏正文的公开版本，实际显示仍由系统和已有渠道偏好决定。
- 前端启动、恢复焦点或收到新 Intent 时，通过 `plugin:push|takeover` 取得事项 ID 和当前会话标识。重新查询后，仅在非静音、联网、仍待办、强提醒且已到期时把目标移到队首。其他设备已处理、取消或新点击取代旧请求时，旧响应不再入队。
- 处理结束或校验失败时用对应会话调用 `plugin:push|finish_takeover`，旧会话不能结束新会话。查询 10 秒未返回时停止等待；即使前端未就绪，原生层也会在 15 秒后释放亮屏标志。

## 已知的好消息

- 服务端 `transport` 是注册表式的（`server/src/transport/index.ts`），以后要接厂商通道（极光/个推）不用改调度器
- `deliveries` 表同时是跨端去重依据和 outbox，失败行带 `last_error`，排查一眼能看出是网络问题还是配置问题
- 服务端收到一次心跳就刷新 `last_seen_at`；超过 3 分钟没心跳才标离线。待机时手机本来就不连，设备列表显示离线是正常的，下一次醒来连上即恢复
