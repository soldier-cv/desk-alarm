//! 三个窗口的显隐、置顶、按需创建与销毁。
//! 接管窗口是「强提示」核心，必须压在任何程序之上，且用户点 X 关不掉。

#[cfg(desktop)]
use std::sync::atomic::AtomicU64;
use std::sync::atomic::{AtomicBool, Ordering};
#[cfg(desktop)]
use std::sync::Mutex;
#[cfg(desktop)]
use tauri::{window::Color, PhysicalPosition, Theme, WebviewUrl, WebviewWindowBuilder};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};

/// 接管窗口是否允许被关掉。
/// 平时是 false，只有前端明确处理完（完成/推迟/静音）才置 true 再关。
static TAKEOVER_UNLOCKED: AtomicBool = AtomicBool::new(false);
#[cfg(desktop)]
static TAKEOVER_GEN: AtomicU64 = AtomicU64::new(0);
#[cfg(desktop)]
static CAPTURE_CLOSE_ALLOWED: AtomicBool = AtomicBool::new(false);
#[cfg(desktop)]
static CAPTURE_GEN: AtomicU64 = AtomicU64::new(0);
// 托盘菜单、全局热键和主窗监听可能并发唤起同一副窗，串行化检查与创建避免重名报错
#[cfg(desktop)]
static CREATE_LOCK: Mutex<()> = Mutex::new(());

pub fn get(app: &AppHandle, label: &str) -> Option<WebviewWindow> {
    app.get_webview_window(label)
}

pub fn emit_main_visibility(app: &AppHandle, visible: bool) {
    if let Some(w) = get(app, "main") {
        let _ = w.emit("main:visibility", serde_json::json!({ "visible": visible }));
    }
}

pub fn is_main_visible(app: &AppHandle) -> bool {
    get(app, "main")
        .and_then(|w| w.is_visible().ok())
        .unwrap_or(false)
}

pub fn show(app: &AppHandle, label: &str) {
    if let Some(w) = get(app, label) {
        let _ = w.show();
        #[cfg(desktop)]
        let _ = w.unminimize();
        let _ = w.set_focus();
        if label == "main" {
            emit_main_visibility(app, true);
        }
    }
}

pub fn hide(app: &AppHandle, label: &str) {
    if let Some(w) = get(app, label) {
        let _ = w.hide();
        if label == "main" {
            emit_main_visibility(app, false);
        }
    }
}

pub fn toggle_main(app: &AppHandle) {
    if let Some(w) = get(app, "main") {
        if w.is_visible().unwrap_or(false) {
            let _ = w.hide();
            emit_main_visibility(app, false);
        } else {
            show(app, "main");
        }
    }
}

#[cfg(desktop)]
pub fn attach_close_guard(app: &AppHandle, win: &WebviewWindow, label: &'static str) {
    let h = app.clone();
    let target = win.clone();
    win.on_window_event(move |event| {
        if let tauri::WindowEvent::CloseRequested { api, .. } = event {
            if block_takeover_close(&h, label) {
                api.prevent_close();
                return;
            }
            if label == "capture" {
                if !CAPTURE_CLOSE_ALLOWED.load(Ordering::SeqCst) {
                    api.prevent_close();
                    hide_capture(&h, true);
                }
                return;
            }
            if label == "main" {
                if crate::commands::close_behavior(&h) == "quit" {
                    h.exit(0);
                    return;
                }
                api.prevent_close();
                let _ = target.hide();
                emit_main_visibility(&h, false);
                return;
            }
        }
    });
}

#[cfg(desktop)]
fn close_window_if_gen(
    app: AppHandle,
    label: &'static str,
    allowed: &'static AtomicBool,
    gen_counter: &'static AtomicU64,
    gen: u64,
) {
    // 异步发 close，避免从待关窗口自己的同步 IPC 中触发 WebView2 重入死锁
    tauri::async_runtime::spawn(async move {
        if !allowed.load(Ordering::SeqCst) || gen_counter.load(Ordering::SeqCst) != gen {
            return;
        }
        if let Some(w) = get(&app, label) {
            let _ = w.close();
        }
    });
}

#[cfg(desktop)]
fn ensure_takeover(app: &AppHandle) -> Result<(WebviewWindow, bool), String> {
    let _guard = CREATE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(w) = get(app, "takeover") {
        return Ok((w, false));
    }
    match WebviewWindowBuilder::new(app, "takeover", WebviewUrl::App("takeover.html".into()))
        .title("DeskAlarm 正在呼叫你")
        .inner_size(940.0, 700.0)
        .resizable(false)
        .decorations(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .center()
        .visible(false)
        .shadow(true)
        .theme(Some(Theme::Dark))
        .background_color(Color(0x0E, 0x10, 0x12, 0xFF))
        .build()
    {
        Ok(w) => {
            attach_close_guard(app, &w, "takeover");
            Ok((w, true))
        }
        Err(err) => {
            if let Some(w) = get(app, "takeover") {
                Ok((w, false))
            } else {
                Err(err.to_string())
            }
        }
    }
}

#[cfg(desktop)]
fn ensure_capture(app: &AppHandle) -> Result<(WebviewWindow, bool), String> {
    let _guard = CREATE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(w) = get(app, "capture") {
        return Ok((w, false));
    }
    match WebviewWindowBuilder::new(app, "capture", WebviewUrl::App("capture.html".into()))
        .title("快速记一条")
        .inner_size(580.0, 102.0)
        .resizable(false)
        .decorations(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .center()
        .visible(false)
        .shadow(true)
        .theme(Some(Theme::Dark))
        .background_color(Color(0x14, 0x16, 0x19, 0xFF))
        .build()
    {
        Ok(w) => {
            attach_close_guard(app, &w, "capture");
            Ok((w, true))
        }
        Err(err) => {
            if let Some(w) = get(app, "capture") {
                Ok((w, false))
            } else {
                Err(err.to_string())
            }
        }
    }
}

/// 亮出接管窗口。新建窗口加载完后会发 `takeover:ready` 由主窗补发数据。
pub fn show_takeover(app: &AppHandle, payload: serde_json::Value) -> Result<(), String> {
    TAKEOVER_UNLOCKED.store(false, Ordering::SeqCst);
    #[cfg(desktop)]
    TAKEOVER_GEN.fetch_add(1, Ordering::SeqCst);
    #[cfg(desktop)]
    let (w, created) = ensure_takeover(app)?;
    #[cfg(not(desktop))]
    let (w, created) = (get(app, "takeover").ok_or("找不到接管窗口")?, false);
    if !created {
        w.emit("takeover:show", payload).map_err(|e| e.to_string())?;
    }
    #[cfg(desktop)]
    let _ = w.set_always_on_top(true);
    w.show().map_err(|e| e.to_string())?;
    #[cfg(desktop)]
    w.unminimize().map_err(|e| e.to_string())?;
    let _ = w.set_focus();
    Ok(())
}

/// 前端处理完了，通知停动画/定时器，先隐藏再销毁桌面 WebView2 释放进程与 GPU 资源。
pub fn hide_takeover(app: &AppHandle) {
    TAKEOVER_UNLOCKED.store(true, Ordering::SeqCst);
    #[cfg(desktop)]
    let gen = TAKEOVER_GEN.fetch_add(1, Ordering::SeqCst) + 1;
    let Some(w) = get(app, "takeover") else {
        return;
    };
    let _ = w.emit("takeover:hidden", ());
    let _ = w.hide();
    #[cfg(desktop)]
    close_window_if_gen(app.clone(), "takeover", &TAKEOVER_UNLOCKED, &TAKEOVER_GEN, gen);
}

/// 用户试图关接管窗口时被调用。
/// 返回 true 表示这次关闭被拦下了。
#[cfg(desktop)]
pub fn block_takeover_close(app: &AppHandle, label: &str) -> bool {
    if label != "takeover" {
        return false;
    }
    if TAKEOVER_UNLOCKED.load(Ordering::SeqCst) {
        return false;
    }
    // 拦下关闭，同时告知前端「用户试图关掉」，让前端把升级程度往上抬
    if let Some(w) = get(app, "takeover") {
        let _ = w.emit("takeover:close-blocked", ());
    }
    true
}

/// 快速捕获窗口。贴在最上层，Esc 或失焦就关；空草稿时销毁，有草稿/待回执时仅隐藏。
pub fn show_capture(app: &AppHandle) {
    #[cfg(desktop)]
    {
        CAPTURE_CLOSE_ALLOWED.store(false, Ordering::SeqCst);
        CAPTURE_GEN.fetch_add(1, Ordering::SeqCst);
        let Ok((w, created)) = ensure_capture(app) else {
            return;
        };
        // center 只在建窗时生效，拖过一次后每次唤起都停在旧位置
        center_capture_on_main(app, &w);
        let _ = w.set_always_on_top(true);
        let _ = w.show();
        let _ = w.set_focus();
        if !created {
            let _ = w.emit("capture:focus", ());
        }
    }
    #[cfg(not(desktop))]
    if let Some(w) = get(app, "capture") {
        let _ = w.show();
        let _ = w.set_focus();
    }
}

#[cfg(desktop)]
pub fn show_capture_async(app: &AppHandle) {
    let h = app.clone();
    tauri::async_runtime::spawn(async move {
        show_capture(&h);
    });
}

/// 对齐到主窗口正中。主窗口隐藏时用它的记忆位置，热键在托盘状态下也能落在正确屏幕。
#[cfg(desktop)]
fn center_capture_on_main(app: &AppHandle, capture: &WebviewWindow) {
    let Some(main) = get(app, "main") else {
        let _ = capture.center();
        return;
    };
    let (Ok(pos), Ok(size), Ok(cap_size)) = (
        main.outer_position(),
        main.outer_size(),
        capture.outer_size(),
    ) else {
        let _ = capture.center();
        return;
    };
    let x = pos.x + (size.width as i32 - cap_size.width as i32) / 2;
    let y = pos.y + (size.height as i32 - cap_size.height as i32) / 2;
    let _ = capture.set_position(PhysicalPosition::new(x, y));
}

pub fn hide_capture(app: &AppHandle, destroy: bool) {
    #[cfg(desktop)]
    if destroy {
        CAPTURE_CLOSE_ALLOWED.store(true, Ordering::SeqCst);
        let gen = CAPTURE_GEN.fetch_add(1, Ordering::SeqCst) + 1;
        hide(app, "capture");
        close_window_if_gen(
            app.clone(),
            "capture",
            &CAPTURE_CLOSE_ALLOWED,
            &CAPTURE_GEN,
            gen,
        );
        return;
    }
    let _ = destroy;
    hide(app, "capture");
}
