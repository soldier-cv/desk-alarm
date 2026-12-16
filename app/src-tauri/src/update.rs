//! 应用内更新：Gitee 优先、GitHub 降级。
//! 为什么不用插件内置的 endpoints 轮询、以及为什么选官方插件，见 docs/update.md。

use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime};

use reqwest::header::{HeaderValue, RANGE};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_updater::{Update, UpdaterExt};

/// Gitee 的 /releases/latest/download/* 会 404，只能从 API 拿最新 Release 的资产地址
const GITEE_RELEASES_API: &str = "https://gitee.com/api/v5/repos/huaxudong/desk-alarm/releases/latest";
const GITEE_DOWNLOAD_PREFIX: &str = "https://gitee.com/huaxudong/desk-alarm/releases/download/";
/// 同一份产物在 GitHub 上的位置。Gitee 清旧附件之后，它是唯一还拿得到旧版本的地方。
const GITHUB_DOWNLOAD_PREFIX: &str =
    "https://github.com/soldier-cv/desk-alarm/releases/download/";
const GITHUB_MANIFEST: &str =
    "https://github.com/soldier-cv/desk-alarm/releases/latest/download/latest.json";
const RELEASES_PAGE: &str = "https://gitee.com/huaxudong/desk-alarm/releases";

/// 单次请求超时。国内直连 Gitee 是毫秒级，GitHub 常常超时，
/// 所以 Gitee 先问、超时就降级，不让用户干等。
const REQUEST_TIMEOUT: Duration = Duration::from_secs(6);

/// 附件探活超时。探活只是问一句"这文件还在吗"，比拉清单更该快；
/// 太慢就按"探不出来"处理，别把整轮检查拖进总预算。
const PROBE_TIMEOUT: Duration = Duration::from_secs(3);

/// 整轮检查的总预算。
///
/// 逐段超时管不了"DNS 挂起 / 系统代理黑洞"这类停顿，那种情况下界面会
/// 永远停在"正在检查更新…"，用户能做的只有重启。超预算必然落到一个终态。
/// 取值要盖住最坏路径：Gitee 接口 + 清单 + GitHub 清单 + 两次探活。
const CHECK_BUDGET: Duration = Duration::from_secs(30);

/// 点「安装」时复核远端的预算。这一步只是"顺便确认没有更新的版本"，
/// 不能因为它断网就把已经下好的包装不上去。
const INSTALL_RECHECK_BUDGET: Duration = Duration::from_secs(5);

/// 单次下载的总预算。插件默认不设超时，连接被挂住时界面会一直停在
/// "下载中…"，用户只能强杀进程；到点放弃还能走到"换通道重试"。
const DOWNLOAD_BUDGET: Duration = Duration::from_secs(600);

/// 启动清理时，比这个时间新的残留先不动：刚拉起的安装器可能还在用。
const LEFTOVER_MIN_AGE: Duration = Duration::from_secs(600);

const EV_UPDATE_PROGRESS: &str = "update:download-progress";
const PROGRESS_EMIT_INTERVAL: Duration = Duration::from_millis(120);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    /// 是否有可用更新
    pub available: bool,
    /// 当前版本
    pub current_version: String,
    /// 远端最新版本，未知时为空串
    pub latest_version: String,
    /// 最终决定使用的清单地址，供日志与排障
    pub source: String,
    /// 实际安装包下载来源（Gitee / GitHub），探活换边后反映真实下载端
    pub download_source: String,
    /// 实际拿到清单的 URL，安装时直接用它，不再猜一条
    pub source_url: String,
    /// 安卓 APK 的下载地址，从清单的 android 条目取（source_url 是 manifest 地址）
    pub apk_url: String,
    /// 是否命中"镜像落后、已改用 GitHub"
    pub mirror_stale: bool,
    /// 给用户看的一句话
    pub message: String,
    /// 手动下载页
    pub release_page: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateDownloadProgress {
    pub stage: String,
    pub source: String,
    pub version: String,
    pub downloaded: u64,
    pub total: Option<u64>,
    pub percent: Option<u8>,
    pub message: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadResult {
    pub version: String,
    pub source: String,
}

/// latest.json 的结构。字段与官方静态 JSON 一致，未出现的部分忽略。
#[derive(Debug, Deserialize)]
struct Manifest {
    #[serde(default)]
    version: String,
    #[serde(default)]
    platforms: std::collections::HashMap<String, Platform>,
}

#[derive(Debug, Deserialize)]
struct Platform {
    #[serde(default)]
    url: String,
    #[serde(default)]
    signature: String,
}

/// 一次检查的结论。
///
/// `artifact_url` 与清单里的 `platforms.<key>.url` 可能不同：
/// 清单地址探活失败时会被换成镜像对端的同版本附件，
/// 免得"清单说有新版、包却被镜像清掉了"把用户卡死在下载失败上。
#[derive(Debug, Clone)]
struct Candidate {
    version: String,
    manifest_url: String,
    artifact_url: String,
    apk_url: String,
    source: String,
    mirror_stale: bool,
    /// 清单给的地址不可用、已改用备用地址
    fell_back: bool,
}

/// 当前平台在清单里的 key，与 Tauri 的 {{target}}-{{arch}} 一致。
/// 安卓端的 APK 不是 Tauri updater 的静默安装包，但同样从 latest.json
/// 的 `android` 条目取下载地址，交给 Kotlin 插件用 DownloadManager 安装。
fn platform_key() -> &'static str {
    if cfg!(target_os = "windows") {
        "windows-x86_64"
    } else if cfg!(target_os = "android") {
        "android"
    } else {
        "linux-x86_64"
    }
}

/// 安卓 APK 靠 Android 自身签名（正式 keystore）防篡改，不走 Tauri 的
/// minisign .sig 校验；清单里 android 条目的 signature 可以为空。
fn needs_signature() -> bool {
    !cfg!(target_os = "android")
}

/// 从清单里取经过校验的 APK 地址，供安卓插件下载；取不到就留空，前端会提示重新检查。
fn apk_url(m: &Manifest) -> String {
    let Some(p) = m.platforms.get("android") else { return String::new() };
    if p.url.is_empty() || !is_trusted_download_url(&p.url) { return String::new() }
    p.url.clone()
}

/// 下载地址的硬闸门。
///
/// 地址来自远端 JSON，被劫持的响应完全可以指向任意 exe。
/// 按 `.` 分段比而不是 `ends_with`：否则 `evilgitee.com` 也能通过。
fn is_trusted_download_url(url: &str) -> bool {
    let Ok(parsed) = url::Url::parse(url) else {
        return false;
    };
    if parsed.scheme() != "https" {
        return false;
    }
    let Some(host) = parsed.host_str() else {
        return false;
    };
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    if host.is_empty() {
        return false;
    }
    let is_domain = |base: &str| host == base || host.ends_with(&format!(".{base}"));
    is_domain("gitee.com")
        || is_domain("github.com")
        || is_domain("githubusercontent.com")
        // Gitee 附件最终落在 foruda 上，GitHub 的落在 release-assets 上
        || is_domain("foruda.gitee.com")
        || is_domain("release-assets.githubusercontent.com")
        || is_domain("objects.githubusercontent.com")
}

/// 是不是 Gitee（含其附件域名）。只有镜像才需要探活：
/// GitHub 是源站，它缺附件就是发版事故，多问一次也救不了。
fn is_gitee_url(url: &str) -> bool {
    download_source_label(url) == "Gitee"
}

fn download_source_label(url: &str) -> &'static str {
    let host = url::Url::parse(url)
        .ok()
        .and_then(|u| u.host_str().map(|h| h.trim_end_matches('.').to_ascii_lowercase()));
    match host.as_deref() {
        Some(h) if h == "gitee.com" || h.ends_with(".gitee.com") => "Gitee",
        Some(h)
            if h == "github.com"
                || h.ends_with(".github.com")
                || h == "githubusercontent.com"
                || h.ends_with(".githubusercontent.com") =>
        {
            "GitHub"
        }
        _ => "",
    }
}

fn calc_percent(downloaded: u64, total: Option<u64>) -> Option<u8> {
    let total = total.filter(|&t| t > 0)?;
    Some((downloaded.min(total).saturating_mul(100) / total).min(100) as u8)
}

fn emit_progress(app: &AppHandle, progress: UpdateDownloadProgress) {
    let _ = app.emit(EV_UPDATE_PROGRESS, progress);
}

/// 同一份附件在镜像对端的地址（Gitee ⇄ GitHub）。
///
/// 两边文件名和 tag 完全一致（build.yml 用同一个名字上传两次），
/// 所以可以直接换前缀。只认两个仓库的固定路径，别的一律不换，
/// 免得把被劫持的清单里的地址"翻译"成一个看起来合法的地址。
fn mirrored_download_url(url: &str) -> Option<String> {
    let (rest, target) = if let Some(rest) = url.strip_prefix(GITEE_DOWNLOAD_PREFIX) {
        (rest, GITHUB_DOWNLOAD_PREFIX)
    } else if let Some(rest) = url.strip_prefix(GITHUB_DOWNLOAD_PREFIX) {
        (rest, GITEE_DOWNLOAD_PREFIX)
    } else {
        return None;
    };
    if rest.is_empty() || rest.contains('?') || rest.contains('#') {
        return None;
    }
    let mirrored = format!("{target}{rest}");
    is_trusted_download_url(&mirrored).then_some(mirrored)
}

/// 附件还在不在。HEAD 不传正文，最省流量；极少数代理不认 HEAD 时再用
/// Range 要一个字节兜底（Gitee 会忽略 Range 直接回整个文件，所以 HEAD 优先）。
async fn artifact_reachable(url: &str) -> bool {
    if !is_trusted_download_url(url) {
        return false;
    }
    let Ok(client) = reqwest::Client::builder()
        .connect_timeout(PROBE_TIMEOUT)
        .timeout(PROBE_TIMEOUT)
        .build()
    else {
        return false;
    };

    match client.head(url).send().await {
        Ok(resp) => {
            let code = resp.status();
            if code.is_success() {
                return true;
            }
            // 405/501：服务器不支持 HEAD，退回 Range
            if code != reqwest::StatusCode::METHOD_NOT_ALLOWED
                && code != reqwest::StatusCode::NOT_IMPLEMENTED
            {
                return false;
            }
        }
        Err(_) => return false,
    }

    match client
        .get(url)
        .header(RANGE, HeaderValue::from_static("bytes=0-0"))
        .send()
        .await
    {
        Ok(resp) => resp.status().is_success(),
        Err(_) => false,
    }
}

/// 挑一个真能下到的安装包地址。返回 (地址, 是否换过边)。
async fn choose_artifact(url: &str) -> (String, bool) {
    if url.is_empty() || !is_gitee_url(url) {
        return (url.to_string(), false);
    }
    if artifact_reachable(url).await {
        return (url.to_string(), false);
    }
    if let Some(alt) = mirrored_download_url(url) {
        if artifact_reachable(&alt).await {
            log::warn!("镜像附件不可用（{url}），改用备用地址 {alt}");
            return (alt, true);
        }
    }
    // 两边都探不出来（可能是探活本身被网络挡了）就沿用清单地址，
    // 真正的失败留给下载那一步报，别在这里凭空判定"没有更新"
    log::warn!("安装包地址探活失败，仍按清单地址尝试：{url}");
    (url.to_string(), false)
}

/// 版本号比较。返回 true 表示 a 比 b 新。
///
/// 只按点分段比数字，不认预发布后缀：清单里的版本来自 tag，
/// 形如 0.2.3，不会出现 1.0.0-beta 这种。
fn is_newer(a: &str, b: &str) -> bool {
    let parse = |s: &str| -> Vec<u64> {
        s.trim_start_matches(['v', 'V'])
            .split('.')
            .map(|p| p.parse::<u64>().unwrap_or(0))
            .collect()
    };
    let (x, y) = (parse(a), parse(b));
    let n = x.len().max(y.len());
    for i in 0..n {
        let (l, r) = (*x.get(i).unwrap_or(&0), *y.get(i).unwrap_or(&0));
        if l != r {
            return l > r;
        }
    }
    false
}

/// 去掉 v 前缀后逐段相等。清单版本与插件返回版本必须一致，
/// 否则签名对应的可能是另一个包。
fn same_version(a: &str, b: &str) -> bool {
    !is_newer(a, b) && !is_newer(b, a)
}

/// 从 Gitee API 取最新 Release 里名为 latest.json 的下载地址
async fn gitee_manifest_url() -> Result<String, String> {
    let client = reqwest::Client::builder()
        .connect_timeout(REQUEST_TIMEOUT)
        .timeout(REQUEST_TIMEOUT)
        .build()
        .map_err(|e| format!("构建 HTTP 客户端失败: {e}"))?;
    let resp = client
        .get(GITEE_RELEASES_API)
        .send()
        .await
        .map_err(|e| format!("请求 Gitee 发行版失败: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("Gitee API HTTP {}", resp.status().as_u16()));
    }
    let release: serde_json::Value = resp
        .json()
        .await
        .map_err(|e| format!("解析 Gitee 发行版失败: {e}"))?;

    gitee_latest_json_url(&release)
}

fn gitee_latest_json_url(release: &serde_json::Value) -> Result<String, String> {
    let url = release.get("assets")
        .and_then(|a| a.as_array())
        .and_then(|assets| assets.iter().find(|a| a.get("name").and_then(|n| n.as_str()) == Some("latest.json")))
        .and_then(|a| a.get("browser_download_url"))
        .and_then(|u| u.as_str())
        .ok_or_else(|| "Gitee 最新发行版里没有 latest.json".to_string())?;
    // 地址来自远端，不能让清单把 HTTP 客户端指向任意机器
    if !url.starts_with(GITEE_DOWNLOAD_PREFIX) || !url.ends_with("/latest.json") {
        return Err(format!("Gitee 清单地址不受信任: {url}"));
    }
    Ok(url.to_string())
}

async fn fetch_manifest(url: &str) -> Result<Manifest, String> {
    let resp = reqwest::Client::builder()
        .connect_timeout(REQUEST_TIMEOUT)
        .timeout(REQUEST_TIMEOUT)
        .build()
        .map_err(|e| format!("构建 HTTP 客户端失败: {e}"))?
        .get(url)
        .send()
        .await
        .map_err(|e| format!("请求失败: {e}"))?;

    if !resp.status().is_success() {
        return Err(format!("HTTP {}", resp.status().as_u16()));
    }
    resp.json::<Manifest>()
        .await
        .map_err(|e| format!("清单解析失败: {e}"))
}

/// 清单能不能真用来装：版本要更新，且当前平台那一档要齐（url + signature）。
fn usable(m: &Manifest) -> Result<Option<String>, String> {
    let key = platform_key();
    let Some(p) = m.platforms.get(key) else {
        return Err(format!("清单里没有当前平台（{key}）的安装包"));
    };
    if p.url.is_empty() || (needs_signature() && p.signature.is_empty()) {
        return Err(format!("清单里 {key} 的 url 或 signature 为空"));
    }
    // 地址来自远端，不校验的话一个被劫持的清单就能让客户端装任意 exe
    if !is_trusted_download_url(&p.url) {
        return Err(format!("清单里 {key} 的下载地址不受信任，已拒绝"));
    }
    let current = env!("CARGO_PKG_VERSION");
    if is_newer(&m.version, current) {
        Ok(Some(m.version.clone()))
    } else {
        Ok(None)
    }
}

/// 把一份可用清单变成检查结论：顺带把安装包地址探活、必要时换边。
async fn build_candidate(
    version: String,
    manifest_url: String,
    m: &Manifest,
    source: &str,
    mirror_stale: bool,
) -> Candidate {
    let original = m
        .platforms
        .get(platform_key())
        .map(|p| p.url.clone())
        .unwrap_or_default();
    let (artifact_url, mut fell_back) = choose_artifact(&original).await;

    let mut apk = apk_url(m);
    // 桌面端不关心 APK：别为用不上的地址多付一次探活
    if cfg!(target_os = "android") && !apk.is_empty() {
        let (chosen, swapped) = choose_artifact(&apk).await;
        apk = chosen;
        fell_back |= swapped;
    }

    Candidate {
        version,
        manifest_url,
        artifact_url,
        apk_url: apk,
        source: source.to_string(),
        mirror_stale,
        fell_back,
    }
}

/// 问两条通道，返回该不该更新 + 用哪条。
/// 镜像说"已是最新"时必须再复核 GitHub（理由见 docs/update.md），
/// 复核失败则维持镜像结论：拿不到证据不等于有更新。
async fn resolve_candidate() -> Result<Option<Candidate>, String> {
    let gitee_url = match gitee_manifest_url().await {
        Ok(url) => Some(url),
        Err(e) => {
            log::warn!("拿不到 Gitee 清单地址（{e}），降级 GitHub");
            None
        }
    };
    let gitee = match &gitee_url {
        Some(url) => fetch_manifest(url).await,
        None => Err("Gitee 清单地址不可用".to_string()),
    };

    let mut gitee_says_latest = false;
    match &gitee {
        Ok(m) => match usable(m) {
            Ok(Some(v)) => {
                let c = build_candidate(
                    v,
                    gitee_url.clone().unwrap_or_default(),
                    m,
                    "Gitee",
                    false,
                )
                .await;
                return Ok(Some(c));
            }
            // 镜像说已是最新，去 GitHub 复核
            Ok(None) => gitee_says_latest = true,
            // 清单在，但当前平台这一档缺 URL/签名（附件没传全就会这样）：
            // 直接报错等于把用户锁死在镜像上，必须降级 GitHub
            Err(e) => log::warn!("Gitee 清单不可用（{e}），降级 GitHub"),
        },
        Err(e) => {
            log::warn!("Gitee 通道不可用（{e}），降级 GitHub");
        }
    }

    // Gitee 不可用，或说已是最新需要复核
    match fetch_manifest(GITHUB_MANIFEST).await {
        Ok(m) => match usable(&m) {
            Ok(Some(v)) => {
                let stale = gitee_says_latest;
                let c = build_candidate(
                    v,
                    GITHUB_MANIFEST.into(),
                    &m,
                    if stale { "GitHub（镜像落后）" } else { "GitHub" },
                    stale,
                )
                .await;
                Ok(Some(c))
            }
            Ok(None) => Ok(None),
            Err(e) => {
                // 只有"镜像明确说已是最新"才能维持结论；
                // 清单取到了却缺当前平台（usable 报错）不算证据
                if gitee_says_latest {
                    log::warn!("GitHub 清单不可用（{e}），维持镜像结论");
                    Ok(None)
                } else {
                    Err(format!("GitHub 清单不可用: {e}"))
                }
            }
        },
        Err(e) => {
            // 两条通道都拿不到才是真失败
            if gitee_says_latest {
                // Gitee 明确说已是最新，GitHub 只是复核失败 —— 维持"已是最新"
                Ok(None)
            } else {
                Err(format!("检查更新失败（Gitee 与 GitHub 都不可用）: {e}"))
            }
        }
    }
}

fn base_info(current: &str) -> UpdateInfo {
    UpdateInfo {
        available: false,
        current_version: current.to_string(),
        latest_version: String::new(),
        source: String::new(),
        download_source: String::new(),
        source_url: String::new(),
        apk_url: String::new(),
        mirror_stale: false,
        message: String::new(),
        release_page: RELEASES_PAGE.to_string(),
    }
}

fn info_from(candidate: Option<Candidate>, current: &str) -> UpdateInfo {
    let mut info = base_info(current);
    let Some(c) = candidate else {
        info.message = format!("当前已是最新版本 v{current}");
        return info;
    };

    let actual_url = if cfg!(target_os = "android") && !c.apk_url.is_empty() {
        c.apk_url.as_str()
    } else {
        c.artifact_url.as_str()
    };
    let dl_source = download_source_label(actual_url);

    info.available = true;
    info.latest_version = c.version.clone();
    info.source = c.source.clone();
    info.download_source = if dl_source.is_empty() {
        c.source.clone()
    } else {
        dl_source.to_string()
    };
    info.source_url = c.manifest_url;
    info.apk_url = c.apk_url;
    info.mirror_stale = c.mirror_stale;

    let v = &c.version;
    info.message = if c.mirror_stale {
        format!("Gitee 镜像仍是旧版，已改用 GitHub 的 v{v}")
    } else if c.fell_back {
        let target = if dl_source.is_empty() { "备用地址" } else { dl_source };
        format!("发现新版本 v{v}（镜像附件缺失，已改用 {target}）")
    } else {
        format!("发现新版本 v{v}")
    };
    info
}

/// 前端调用：只检查，不安装。返回是否有可用更新。
#[tauri::command]
pub async fn check_update() -> Result<UpdateInfo, String> {
    let current = env!("CARGO_PKG_VERSION");
    match tokio::time::timeout(CHECK_BUDGET, resolve_candidate()).await {
        Ok(Ok(c)) => Ok(info_from(c, current)),
        Ok(Err(e)) => Err(e),
        Err(_) => Err(format!(
            "检查更新超时（{} 秒内未完成）。可稍后重试，或到 {} 手动下载",
            CHECK_BUDGET.as_secs(),
            RELEASES_PAGE
        )),
    }
}

/// 上次更新留下的安装包/临时目录。
///
/// 插件自己也会清理，但它在 Windows 上是把安装包解到系统 temp 的
/// `<productName>-<版本>-updater-*` 目录后 keep() 掉，进程一退出就没人删了 ——
/// 每升一次留一份安装包，长期能吃掉几百 MB。
pub fn cleanup_installers(app: &AppHandle) {
    let info = app.package_info();
    // 插件用的是 productName（tauri.conf.json 的 DeskAlarm），不是 crate 名，
    // 也不是发行附件名 —— 只认后两者时这条清理线上完全不会触发
    let prefixes = leftover_prefixes(&info.name, info.crate_name);

    let mut dirs = Vec::new();
    if let Ok(p) = app.path().app_cache_dir() { dirs.push(p); }
    if let Ok(p) = app.path().app_data_dir() { dirs.push(p); }
    dirs.push(std::env::temp_dir());

    cleanup_leftovers_in(&dirs, &prefixes, LEFTOVER_MIN_AGE, SystemTime::now());
}

/// 在给定目录里清残留。抽出来是为了能用真实目录名做单测。
fn cleanup_leftovers_in(
    dirs: &[std::path::PathBuf],
    prefixes: &[String],
    min_age: Duration,
    now: SystemTime,
) {
    for dir in dirs {
        let Ok(entries) = std::fs::read_dir(dir) else { continue };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if !is_installer_leftover(&name, prefixes) {
                continue;
            }
            // 刚启动的安装器可能还在跑：太新的条目先跳过，下一轮启动再清
            let too_new = entry
                .metadata()
                .and_then(|m| m.modified())
                .ok()
                .and_then(|t| now.duration_since(t).ok())
                .map(|age| age < min_age)
                .unwrap_or(false);
            if too_new {
                continue;
            }
            let path = entry.path();
            let _ = if path.is_dir() {
                std::fs::remove_dir_all(&path)
            } else {
                std::fs::remove_file(&path)
            };
        }
    }
}

/// 需要认的应用名前缀（小写）：productName 是插件落盘用的那一个，
/// crate 名和发行附件名是历史/边角情况，一并认掉。
fn leftover_prefixes(product_name: &str, crate_name: &str) -> Vec<String> {
    let mut prefixes = vec![
        product_name.to_ascii_lowercase(),
        crate_name.to_ascii_lowercase(),
        "desk-alarm".to_string(),
    ];
    prefixes.retain(|p| !p.is_empty());
    prefixes.sort();
    prefixes.dedup();
    prefixes
}

/// 是不是本应用更新残留的名字。
///
/// 只认两种形状：插件落盘的 `<product>-<版本>-updater-*` 目录 / `-installer` 文件，
/// 以及 Release 附件 `desk-alarm_<版本>_x64-setup.exe(.sig)`。
/// 光有应用名前缀不算 —— 用户自己放的同名文件不能被删。
fn is_installer_leftover(name: &str, prefixes: &[String]) -> bool {
    let n = name.to_ascii_lowercase();
    if !prefixes.iter().any(|p| n.starts_with(p.as_str())) {
        return false;
    }
    (n.contains("setup") && (n.ends_with(".exe") || n.ends_with(".sig")))
        || n.contains("-updater-")
        || n.contains("-installer")
}

/// 下载完先留在进程里，等用户点「安装」再用。
/// 不写盘：install 是 Update 的方法，平台相关的安装逻辑都在那个对象里。
struct PendingUpdate {
    version: String,
    update: Update,
    bytes: Vec<u8>,
}

static PENDING_UPDATE: Mutex<Option<PendingUpdate>> = Mutex::new(None);

/// 把候选清单做成可下载的 Update：绑定清单实际给出的地址，
/// 并挡住插件缓存旧包导致的降级。下载与安装分两步，这里只做到校验。
async fn update_from_candidate(app: &AppHandle, c: &Candidate) -> Result<Update, String> {
    // 安装必须用 resolve 真正拿到清单的那条地址，不能按 source 字符串猜
    let url = c
        .manifest_url
        .parse::<url::Url>()
        .map_err(|e| format!("更新源地址无效: {e}"))?;

    let updater = app
        .updater_builder()
        .endpoints(vec![url])
        .map_err(|e| format!("设置更新源失败: {e}"))?
        .build()
        .map_err(|e| format!("初始化更新器失败: {e}"))?;

    // check() 会自己去拉一次清单。它没有内建超时，DNS 挂起时会一直等，
    // 所以和本模块其它请求用同一个预算。
    let mut update = tokio::time::timeout(REQUEST_TIMEOUT, updater.check())
        .await
        .map_err(|_| format!("校验更新超时（{} 秒）", REQUEST_TIMEOUT.as_secs()))?
        .map_err(|e| format!("校验更新失败: {e}"))?
        .ok_or_else(|| "当前已是最新版本".to_string())?;

    // 插件可能返回旧的缓存包；只认清单里那一个版本，绝不降级
    if !same_version(&c.version, &update.version) {
        return Err(format!(
            "清单版本 {} 与待安装版本 {} 不一致，已取消更新",
            c.version, update.version
        ));
    }

    set_download_url(&mut update, &c.artifact_url)?;
    Ok(update)
}

/// 换下载地址。地址来自远端，仍要过白名单。
fn set_download_url(update: &mut Update, url: &str) -> Result<(), String> {
    if url.is_empty() || update.download_url.as_str() == url {
        return Ok(());
    }
    if !is_trusted_download_url(url) {
        return Err(format!("下载地址不受信任，已拒绝：{url}"));
    }
    update.download_url = url
        .parse()
        .map_err(|e| format!("下载地址无效: {e}"))?;
    Ok(())
}

fn store_pending(
    app: &AppHandle,
    version: String,
    source: String,
    update: Update,
    bytes: Vec<u8>,
) -> Result<DownloadResult, String> {
    let size = bytes.len() as u64;
    *PENDING_UPDATE.lock().unwrap_or_else(|e| e.into_inner()) = Some(PendingUpdate {
        version: version.clone(),
        update,
        bytes,
    });
    emit_progress(
        app,
        UpdateDownloadProgress {
            stage: "finished".into(),
            source: source.clone(),
            version: version.clone(),
            downloaded: size,
            total: Some(size),
            percent: Some(100),
            message: None,
        },
    );
    Ok(DownloadResult { version, source })
}

/// 带总预算与实时进度上报的下载。插件默认不设超时，挂住的连接会让界面永远停在"下载中…"。
async fn try_download(
    app: &AppHandle,
    version: &str,
    update: &Update,
) -> Result<(Vec<u8>, String), String> {
    let source = download_source_label(update.download_url.as_str()).to_string();
    emit_progress(
        app,
        UpdateDownloadProgress {
            stage: "downloading".into(),
            source: source.clone(),
            version: version.to_string(),
            downloaded: 0,
            total: None,
            percent: None,
            message: None,
        },
    );

    let mut downloaded: u64 = 0;
    let mut last_total: Option<u64> = None;
    let mut last_emit = Instant::now();
    let app_chunk = app.clone();
    let app_finish = app.clone();
    let source_chunk = source.clone();
    let source_finish = source.clone();
    let ver_chunk = version.to_string();
    let ver_finish = version.to_string();

    match tokio::time::timeout(
        DOWNLOAD_BUDGET,
        update.download(
            move |chunk_len, content_len| {
                downloaded = downloaded.saturating_add(chunk_len as u64);
                let total = content_len.or(last_total);
                let total_appeared = last_total.is_none() && total.is_some();
                last_total = total;
                let done = total.map(|t| t > 0 && downloaded >= t).unwrap_or(false);
                if total_appeared || done || last_emit.elapsed() >= PROGRESS_EMIT_INTERVAL {
                    last_emit = Instant::now();
                    emit_progress(
                        &app_chunk,
                        UpdateDownloadProgress {
                            stage: "downloading".into(),
                            source: source_chunk.clone(),
                            version: ver_chunk.clone(),
                            downloaded,
                            total,
                            percent: calc_percent(downloaded, total),
                            message: None,
                        },
                    );
                }
            },
            move || {
                emit_progress(
                    &app_finish,
                    UpdateDownloadProgress {
                        stage: "verifying".into(),
                        source: source_finish.clone(),
                        version: ver_finish.clone(),
                        downloaded: 0,
                        total: None,
                        percent: None,
                        message: Some("下载完成，正在校验签名…".into()),
                    },
                );
            },
        ),
    )
    .await
    {
        Ok(Ok(bytes)) => Ok((bytes, source)),
        Ok(Err(e)) => Err(e.to_string()),
        Err(_) => Err(format!(
            "下载超时（{} 分钟未完成）",
            DOWNLOAD_BUDGET.as_secs() / 60
        )),
    }
}

/// 前端调用：下载并验签，不安装。返回实际下载到的版本号与下载来源。
///
/// 失败时不会立刻报错：先换镜像对端，再重新问一次最新发行版。
/// 昨天检查到 v2.0、今天镜像已经把 v2.0 的附件清掉的情况，
/// 走的就是这两步 —— 不这么做用户会卡在"点了下载没反应"。
#[tauri::command]
pub async fn download_update(app: AppHandle) -> Result<DownloadResult, String> {
    *PENDING_UPDATE.lock().unwrap_or_else(|e| e.into_inner()) = None;

    emit_progress(
        &app,
        UpdateDownloadProgress {
            stage: "resolving".into(),
            source: String::new(),
            version: String::new(),
            downloaded: 0,
            total: None,
            percent: None,
            message: Some("正在确认下载地址…".into()),
        },
    );

    let Some(candidate) = resolve_candidate().await? else {
        return Err("当前已是最新版本".into());
    };
    let mut update = update_from_candidate(&app, &candidate).await?;
    let version = candidate.version.clone();
    let first_source = download_source_label(update.download_url.as_str()).to_string();

    // 1. 清单地址（检查阶段已经探活、必要时换过边）
    let first_err = match try_download(&app, &version, &update).await {
        Ok((bytes, source)) => return store_pending(&app, version, source, update, bytes),
        Err(e) => e,
    };
    log::warn!("下载 v{version} 失败（{first_err}），尝试备用通道");

    // 2. 同一版本换到镜像对端：两个 Release 的附件是同一份字节，签名仍然对得上。
    //    先探活，别把时间浪费在明确已经 404 的那个地址上。
    if let Some(alt) = mirrored_download_url(update.download_url.as_str()) {
        let alt_source = download_source_label(&alt).to_string();
        if artifact_reachable(&alt).await && set_download_url(&mut update, &alt).is_ok() {
            let from = if first_source.is_empty() { "主通道" } else { first_source.as_str() };
            let to = if alt_source.is_empty() { "备用通道" } else { alt_source.as_str() };
            emit_progress(
                &app,
                UpdateDownloadProgress {
                    stage: "switching".into(),
                    source: alt_source.clone(),
                    version: version.clone(),
                    downloaded: 0,
                    total: None,
                    percent: None,
                    message: Some(format!("{from} 下载失败，正在切换到 {to}…")),
                },
            );
            match try_download(&app, &version, &update).await {
                Ok((bytes, source)) => return store_pending(&app, version, source, update, bytes),
                Err(e) => log::warn!("备用地址 {alt} 也失败：{e}"),
            }
        }
    }

    // 3. 重新问一次最新的：可能刚发了新版，或清单本身已经指向被清掉的附件
    emit_progress(
        &app,
        UpdateDownloadProgress {
            stage: "resolving".into(),
            source: String::new(),
            version: version.clone(),
            downloaded: 0,
            total: None,
            percent: None,
            message: Some("备用通道不可用，正在重新检查最新版本…".into()),
        },
    );
    let fresh = match resolve_candidate().await {
        Ok(c) => c,
        Err(e) => return Err(format!("下载更新失败：{first_err}（重新检查也失败：{e}）")),
    };
    let Some(fresh) = fresh else {
        return Err(format!("下载更新失败：{first_err}；当前已是最新版本"));
    };
    if is_newer(&version, &fresh.version) {
        return Err(format!(
            "下载更新失败：{first_err}；最新发行版已回退到 v{}，为避免降级已取消",
            fresh.version
        ));
    }
    if same_version(&fresh.version, &version) && fresh.artifact_url == candidate.artifact_url {
        return Err(format!("下载更新失败：{first_err}"));
    }

    let fresh_version = fresh.version.clone();
    let fresh_update = update_from_candidate(&app, &fresh).await?;
    match try_download(&app, &fresh_version, &fresh_update).await {
        Ok((bytes, source)) => store_pending(&app, fresh_version, source, fresh_update, bytes),
        Err(e) => Err(format!(
            "下载更新失败：{first_err}（重新检查后仍失败：{e}）"
        )),
    }
}

/// 前端调用：装 download_update 下载好的包，不重新下载。
///
/// 复用已下载的包之前必须再校验一次版本：包里是昨天下的旧版、
/// 用户今天才点安装的话，装上去等于把用户留在旧版。
#[tauri::command]
pub async fn install_update(app: AppHandle) -> Result<String, String> {
    let PendingUpdate { version, update, bytes } = PENDING_UPDATE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .take()
        .ok_or_else(|| "还没有下载更新，请先下载".to_string())?;

    let current = env!("CARGO_PKG_VERSION");
    if !is_newer(&version, current) {
        return Err(format!(
            "待安装的 v{version} 不高于当前版本 v{current}，已取消安装，请重新检查更新"
        ));
    }

    // 复用已下载的包之前再看一眼远端：已经发了更新的版本就别装旧的。
    // 检查失败（断网 / 超时）不阻断 —— 包是签名过的，装它仍比装不上好。
    let fresh = tokio::time::timeout(INSTALL_RECHECK_BUDGET, resolve_candidate())
        .await
        .ok()
        .and_then(|r| r.ok())
        .flatten();
    if let Some(c) = fresh {
        if is_newer(&c.version, &version) {
            return Err(format!(
                "远端已有更新的 v{}，已取消安装 v{version}，请重新下载",
                c.version
            ));
        }
    }

    update
        .install(bytes)
        .map_err(|e| format!("安装更新失败: {e}"))?;

    cleanup_installers(&app);

    Ok(format!("已安装 v{version}，重启后生效"))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 白名单是一道安全闸门，改坏了不会有任何提示 ——
    /// 放行一个坏地址就等于允许被劫持的清单装任意 exe。
    #[test]
    fn trusted_download_url_only_allows_known_hosts() {
        for ok in [
            "https://gitee.com/a/b.exe",
            "https://foruda.gitee.com/assets/x.exe",
            "https://github.com/soldier-cv/desk-alarm/releases/download/v0.2.2/x.exe",
            "https://release-assets.githubusercontent.com/x",
        ] {
            assert!(is_trusted_download_url(ok), "应放行: {ok}");
        }

        // 后缀绕过是这类白名单最容易犯的错：evilgitee.com 不能被当成 gitee.com
        for bad in [
            "https://evilgitee.com/x.exe",
            "https://gitee.com.evil.com/x.exe",
            // http 明文会被中间人改包
            "http://gitee.com/x.exe",
            "https:/not a url",
        ] {
            assert!(!is_trusted_download_url(bad), "应拒绝: {bad}");
        }
    }

    #[test]
    fn gitee_manifest_url_from_release_api() {
        let release: serde_json::Value = serde_json::json!({
            "tag_name": "v0.3.1",
            "assets": [
                { "name": "desk-alarm_0.3.1_x64-setup.exe", "browser_download_url": "https://gitee.com/huaxudong/desk-alarm/releases/download/v0.3.1/desk-alarm_0.3.1_x64-setup.exe" },
                { "name": "latest.json", "browser_download_url": "https://gitee.com/huaxudong/desk-alarm/releases/download/v0.3.1/latest.json" }
            ]
        });
        assert_eq!(
            gitee_latest_json_url(&release).unwrap(),
            "https://gitee.com/huaxudong/desk-alarm/releases/download/v0.3.1/latest.json"
        );

        let evil: serde_json::Value = serde_json::json!({
            "assets": [{ "name": "latest.json", "browser_download_url": "https://evil.example/latest.json" }]
        });
        assert!(gitee_latest_json_url(&evil).is_err());
    }

    #[test]
    fn apk_url_comes_from_android_platform_and_is_trusted() {
        let m: Manifest = serde_json::from_value(serde_json::json!({
            "version": "1.2.1",
            "platforms": {
                "android": { "url": "https://gitee.com/huaxudong/desk-alarm/releases/download/v1.2.1/desk-alarm_1.2.1_android-universal.apk" }
            }
        })).unwrap();
        assert_eq!(apk_url(&m), "https://gitee.com/huaxudong/desk-alarm/releases/download/v1.2.1/desk-alarm_1.2.1_android-universal.apk");

        let evil: Manifest = serde_json::from_value(serde_json::json!({
            "platforms": { "android": { "url": "https://evil.example/x.apk" } }
        })).unwrap();
        assert!(apk_url(&evil).is_empty());
    }

    #[test]
    fn version_compare() {
        assert!(is_newer("0.2.3", "0.2.2"));
        assert!(is_newer("0.3.0", "0.2.9"));
        assert!(is_newer("v1.0.0", "0.9.9"));
        assert!(!is_newer("0.2.2", "0.2.2"));
        assert!(!is_newer("0.2.2", "0.2.3"));
        // 位数不等时按 0 补齐，不能把 0.2 当成比 0.2.0 新
        assert!(!is_newer("0.2", "0.2.0"));
    }

    #[test]
    fn same_version_ignores_prefix_and_padding() {
        assert!(same_version("2.4.0", "2.4.0"));
        assert!(same_version("v2.4.0", "2.4.0"));
        assert!(same_version("2.4", "2.4.0"));
        assert!(!same_version("2.4.0", "2.4.1"));
        assert!(!same_version("2.3.9", "2.4.0"));
    }

    /// 换边是为了"镜像清掉旧附件后还能从 GitHub 下到"，
    /// 但绝不能把任意地址翻译成看起来合法的地址。
    #[test]
    fn mirror_url_only_swaps_known_release_paths() {
        let gitee = "https://gitee.com/huaxudong/desk-alarm/releases/download/v2.4.0/desk-alarm_2.4.0_x64-setup.exe";
        let github = "https://github.com/soldier-cv/desk-alarm/releases/download/v2.4.0/desk-alarm_2.4.0_x64-setup.exe";
        assert_eq!(mirrored_download_url(gitee).as_deref(), Some(github));
        assert_eq!(mirrored_download_url(github).as_deref(), Some(gitee));

        for bad in [
            // 别的仓库 / 别的 owner：不能借道白名单
            "https://gitee.com/someone/else/releases/download/v1.0.0/a.exe",
            "https://github.com/other/repo/releases/download/v1.0.0/a.exe",
            // 附件 CDN 的真实地址没有可映射的仓库路径
            "https://foruda.gitee.com/assets/x.exe",
            // 带 query 的地址不做映射，免得丢参数后指向别的对象
            "https://gitee.com/huaxudong/desk-alarm/releases/download/v1.0.0/a.exe?token=1",
            "http://gitee.com/huaxudong/desk-alarm/releases/download/v1.0.0/a.exe",
        ] {
            assert!(mirrored_download_url(bad).is_none(), "不应换边: {bad}");
        }
    }

    #[test]
    fn only_gitee_urls_need_probing() {
        assert!(is_gitee_url("https://gitee.com/a/b"));
        assert!(is_gitee_url("https://foruda.gitee.com/a/b"));
        assert!(!is_gitee_url("https://github.com/a/b"));
        assert!(!is_gitee_url("https://evilgitee.com/a/b"));
    }

    #[test]
    fn download_source_label_identifies_gitee_and_github() {
        assert_eq!(download_source_label("https://gitee.com/huaxudong/desk-alarm/releases/download/v2.7.0/a.exe"), "Gitee");
        assert_eq!(download_source_label("https://foruda.gitee.com/assets/a.exe"), "Gitee");
        assert_eq!(download_source_label("https://github.com/soldier-cv/desk-alarm/releases/download/v2.7.0/a.exe"), "GitHub");
        assert_eq!(download_source_label("https://release-assets.githubusercontent.com/a.exe"), "GitHub");
        assert_eq!(download_source_label("https://objects.githubusercontent.com/a.exe"), "GitHub");
        assert_eq!(download_source_label("https://evilgitee.com/a.exe"), "");
        assert_eq!(download_source_label("not a url"), "");
    }

    #[test]
    fn calc_percent_handles_bounds() {
        assert_eq!(calc_percent(0, None), None);
        assert_eq!(calc_percent(100, Some(0)), None);
        assert_eq!(calc_percent(0, Some(1000)), Some(0));
        assert_eq!(calc_percent(500, Some(1000)), Some(50));
        assert_eq!(calc_percent(1500, Some(1000)), Some(100));
    }

    #[test]
    fn info_from_reports_actual_download_source_after_fallback() {
        let c = Candidate {
            version: "2.8.0".into(),
            manifest_url: "https://gitee.com/huaxudong/desk-alarm/releases/download/v2.8.0/latest.json".into(),
            artifact_url: "https://github.com/soldier-cv/desk-alarm/releases/download/v2.8.0/a.exe".into(),
            apk_url: String::new(),
            source: "Gitee".into(),
            mirror_stale: false,
            fell_back: true,
        };
        let info = info_from(Some(c), "2.7.0");
        assert_eq!(info.download_source, "GitHub");
        assert!(info.message.contains("GitHub"));
    }

    /// 插件在 temp 里留的是 `<productName>-<版本>-updater-xxxx`，而 productName
    /// 是 `DeskAlarm`（tauri.conf.json），不是 crate 名也不是附件名 ——
    /// 只认 `deskalarm` 等于这条清理永远不会触发。
    #[test]
    fn installer_leftovers_cover_real_plugin_names() {
        let prefixes = leftover_prefixes("DeskAlarm", "deskalarm");
        for yes in [
            "DeskAlarm-2.4.1-updater-AbC123",
            "DeskAlarm-2.4.1-installer.exe",
            "desk-alarm_2.4.1_x64-setup.exe",
            "desk-alarm_2.4.1_x64-setup.exe.sig",
        ] {
            assert!(is_installer_leftover(yes, &prefixes), "应清理: {yes}");
        }

        // 同前缀但只是用户自己放的文件，一律不许动
        for no in [
            "DeskAlarm",
            "DeskAlarm.exe",
            "DeskAlarm-2.4.1-x64.msi",
            "DeskAlarm-settings.json",
            "DeskAlarm-backup-2026.zip",
            "desk-alarm_2.4.1_android-universal.apk",
            "config.json",
            "unrelated-1.0-installer.exe",
        ] {
            assert!(!is_installer_leftover(no, &prefixes), "不该动: {no}");
        }

        // 换 productName 要跟着变，说明前缀不是写死的
        let other = leftover_prefixes("OtherApp", "otherapp");
        assert!(is_installer_leftover("OtherApp-1.0.0-updater-zz", &other));
        assert!(!is_installer_leftover("DeskAlarm-2.4.1-updater-AbC123", &other));
    }

    /// 目录级行为：真删 updater 临时目录与安装包，不动用户文件；
    /// 刚创建（安装器可能还在跑）的条目先留着。
    #[test]
    fn cleanup_walk_only_touches_update_leftovers() {
        let root = std::env::temp_dir().join(format!(
            "deskalarm-cleanup-test-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let updater_dir = root.join("DeskAlarm-2.4.1-updater-AbC123");
        std::fs::create_dir_all(&updater_dir).unwrap();
        std::fs::write(updater_dir.join("DeskAlarm-2.4.1-installer.exe"), b"x").unwrap();
        std::fs::write(root.join("DeskAlarm-2.4.1-installer.exe"), b"x").unwrap();
        std::fs::write(root.join("desk-alarm_2.4.1_x64-setup.exe"), b"x").unwrap();

        let keep = [
            "DeskAlarm.exe",
            "DeskAlarm-settings.json",
            "DeskAlarm-backup-2026.zip",
            "notes.txt",
        ];
        for name in keep {
            std::fs::write(root.join(name), b"user").unwrap();
        }

        let prefixes = leftover_prefixes("DeskAlarm", "deskalarm");
        let dirs = [root.clone()];

        // 阈值 1 小时：刚创建的一律算"太新"，什么都不删
        cleanup_leftovers_in(&dirs, &prefixes, Duration::from_secs(3600), SystemTime::now());
        assert!(updater_dir.exists(), "太新的目录不应被删");
        for name in keep {
            assert!(root.join(name).exists(), "用户文件不应被删: {name}");
        }

        // 阈值 0：清理真的发生，且仍然不碰用户文件
        cleanup_leftovers_in(&dirs, &prefixes, Duration::ZERO, SystemTime::now());
        assert!(!updater_dir.exists(), "updater 临时目录应被删除");
        assert!(!root.join("DeskAlarm-2.4.1-installer.exe").exists());
        assert!(!root.join("desk-alarm_2.4.1_x64-setup.exe").exists());
        for name in keep {
            assert!(root.join(name).exists(), "用户文件不应被删: {name}");
        }

        let _ = std::fs::remove_dir_all(&root);
    }

    /// 临时联网自检（不在 CI 跑）：确认探活与清单解析对真实镜像有效。
    /// 不写死版本号：配额清理会删掉旧版本附件，写死就随下一次发版变红。
    #[cfg(target_os = "windows")]
    #[tokio::test]
    #[ignore]
    async fn live_probe_works() {
        let manifest_url = match gitee_manifest_url().await {
            Ok(u) => u,
            // Gitee API 可能被限流；这一步只是为了拿"当前清单"，换条通道也行
            Err(e) => {
                eprintln!("Gitee API 不可用（{e}），改用 GitHub 清单");
                GITHUB_MANIFEST.to_string()
            }
        };
        let m = fetch_manifest(&manifest_url).await.expect("真实清单应可解析");
        assert!(!m.version.is_empty(), "清单应带版本号");
        assert!(usable(&m).is_ok(), "清单应含当前平台且下载地址可信");

        let asset = m.platforms[platform_key()].url.clone();
        // 只有 Gitee 才断言探活：GitHub 在部分网络下连不上属正常
        if is_gitee_url(&asset) {
            assert!(artifact_reachable(&asset).await, "真实附件应探活成功：{asset}");
            let missing = format!("{GITEE_DOWNLOAD_PREFIX}v0.0.0/definitely-missing.exe");
            assert!(!artifact_reachable(&missing).await, "不存在的附件应探活失败");

            let (chosen, swapped) = choose_artifact(&asset).await;
            assert!(!swapped, "附件存在时不该换边");
            assert_eq!(chosen, asset);
        }
    }
}
