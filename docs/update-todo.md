# 应用内更新待办

基于 `b3468cd` 的静态核查，并在本轮落地通用 APK 选包修复。Windows 走 Tauri 更新，Android 通过 `platforms.android` 获取通用 APK。

## 优先处理通用 APK 识别

- [x] 统一[构建流水线](../.github/workflows/build.yml)的验签与上传选包逻辑。两处原先会在找不到 `universal` 目录时退回首个 APK；现改为共用 [`scripts/select-android-apk.sh`](../scripts/select-android-apk.sh) 按目标变体选定唯一文件，核对包内 ABI（默认 `arm64-v8a`+`armeabi-v7a`），验签后把路径与 SHA-256 写入环境变量，上传步骤只接受同一份已验产物并再次核对摘要。
- [x] 增加反例。[`scripts/select-android-apk-check.mjs`](../scripts/select-android-apk-check.mjs) 覆盖：仅有单架构包、多个候选、漏掉声明 ABI、debug 产物时发布应中止；正常路径核对两次选出的 SHA-256 一致，并断言工作流不再含 `head -n1` 退回。本地已跑通（13 passed）。

## 评估分包收益与兼容性

- [x] 实测通用包与 ARM64 包体积，再决定是否分包。**结论（2026-12-13）：本机无 Android SDK/Gradle 真机构建环境，无法在此实测 APK 体积差；暂不引入架构分包，继续只发 `platforms.android.url` 指向的 universal 附件，避免旧客户端读不到新字段。** 若日后在有 SDK 的机器上对比体积并决定分包，须保留旧版读取的 `platforms.android.url`，再补齐摘要、大小、最低 API 和 ABI。
- [ ] 复测[双源更新](update.md)。镜像落后或缺 APK 时仍可获取正确版本，Windows 的签名包下载流程不受影响。

### 本轮验收记录

| 项 | 结果 |
|---|---|
| `node scripts/select-android-apk-check.mjs` | 通过（13 passed） |
| 真实 Android 覆盖安装 / 上一公开版直升 | **未测**：当前执行环境是 Linux，无设备与正式签名发布流程 |
| 双源更新端到端（Gitee 落后 / 附件缺失） | **未测**：未改客户端双源逻辑；既有 `update.rs` 单测可在有 Rust 工具链时复跑，本轮未强制要求 |
