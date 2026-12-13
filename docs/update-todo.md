# 应用内更新待办

基于 `b3468cd` 的静态核查，并在本轮落地通用 APK 选包修复。Windows 走 Tauri 更新，Android 通过 `platforms.android` 获取通用 APK。

## 优先处理通用 APK 识别

- [x] 统一[构建流水线](../.github/workflows/build.yml)的验签与上传选包逻辑。两处原先会在找不到 `universal` 目录时退回首个 APK；现改为共用 [`scripts/select-android-apk.sh`](../scripts/select-android-apk.sh) 按相对路径变体选定唯一文件，核对包内 ABI（默认 `arm64-v8a`+`armeabi-v7a`）与 Rust 核心库 `libdeskalarm_lib.so`，验签后把路径与 SHA-256 写入环境变量，上传步骤只接受同一份已验产物并再次核对摘要；Release 创建优先从 `CHANGELOG.md` 提取版本或 `[Unreleased]` 变更说明。
- [x] 增加反例并接入 CI `checks` job。[`scripts/select-android-apk-check.mjs`](../scripts/select-android-apk-check.mjs) 覆盖：仅有单架构包、父目录含 `universal` 绕过尝试、父目录含 `debug` 不误杀、多个候选、漏掉声明 ABI、缺核心 Rust 库、`unsigned` 过滤、路径含空格、debug 产物，并核对真实 SHA-256 摘要。

## 评估分包收益与兼容性

- [ ] 实测通用包与 ARM64 包体积，再决定是否分包（**暂缓**：待有真机构建或从 GitHub Actions 产物对比体积后再决策；如分包须保留旧版 `platforms.android.url` 兼容）。
- [ ] 复测[双源更新](update.md)与 GitHub Actions `android` job 首次 tag 发版实跑验收。

### 本轮验收记录

| 项 | 结果 |
|---|---|
| `node scripts/select-android-apk-check.mjs` | 通过 |
| `app` typecheck + vite build + local/backup tests + Rust `local` test | 通过 |
| GitHub Actions `android` job 首次 tag 发版实跑 | **未测** |
| 真实 Android 覆盖安装 / 上一公开版直升 / 双源更新端到端 | **未测** |
