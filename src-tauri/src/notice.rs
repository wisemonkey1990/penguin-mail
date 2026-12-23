//! 桌面右下角的新邮件卡片。自己弹窗而不用系统通知：
//! 用户关掉了 Windows 通知总开关时系统通知会静默失败，而且点了也不能打开对应的邮件。

use serde::Serialize;
use serde_json::Value;
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder};

const LABEL: &str = "notice";
const WIDTH: f64 = 396.0;

#[derive(Default, Clone, Serialize)]
pub struct Notice {
    /// 每来一批加一。关闭时核对，避免把刚到的新邮件一起关掉
    seq: u32,
    items: Vec<Value>,
}

#[derive(Default)]
pub struct Notices(Mutex<Notice>);

/// 正在全屏看视频、玩游戏或演示时不打扰
#[cfg(windows)]
fn busy(app: &AppHandle) -> bool {
    use windows_sys::Win32::UI::Shell::{SHQueryUserNotificationState, QUNS_BUSY, QUNS_PRESENTATION_MODE, QUNS_RUNNING_D3D_FULL_SCREEN};
    // 自己的窗口按 F11 全屏时不算
    if app.get_webview_window("main").is_some_and(|w| w.is_fullscreen().unwrap_or(false) && w.is_focused().unwrap_or(false)) {
        return false;
    }
    let mut state = 0;
    let ok = unsafe { SHQueryUserNotificationState(&mut state) } == 0;
    ok && [QUNS_BUSY, QUNS_PRESENTATION_MODE, QUNS_RUNNING_D3D_FULL_SCREEN].contains(&state)
}

/// 播放 Windows 声音方案里的“新邮件通知”，用户在系统里关掉就不响
#[cfg(windows)]
fn chime() {
    use windows_sys::Win32::Media::Audio::{PlaySoundW, SND_ALIAS, SND_ASYNC, SND_NODEFAULT};
    let name: Vec<u16> = "MailBeep\0".encode_utf16().collect();
    unsafe { PlaySoundW(name.as_ptr(), std::ptr::null_mut(), SND_ALIAS | SND_ASYNC | SND_NODEFAULT) };
}

/// 弹出卡片；卡片还在时把新邮件并进去
// 必须是 async：在 Windows 上，同步命令里创建窗口会死锁
#[tauri::command]
pub async fn notify_mail(app: AppHandle, items: Vec<Value>, sound: bool) -> Result<(), String> {
    #[cfg(windows)]
    if busy(&app) {
        return Ok(());
    }
    let open = app.get_webview_window(LABEL);
    let now = {
        let state = app.state::<Notices>();
        let mut n = state.0.lock().unwrap();
        n.seq += 1;
        let old = if open.is_some() { std::mem::take(&mut n.items) } else { vec![] };
        n.items = items;
        n.items.extend(old);
        n.clone()
    };
    if open.is_some() {
        app.emit_to(LABEL, "notice", now).map_err(|e| e.to_string())?;
    } else {
        WebviewWindowBuilder::new(&app, LABEL, WebviewUrl::App("index.html#notice".into()))
            .title("新邮件")
            .inner_size(WIDTH, 200.0)
            .decorations(false)
            .transparent(true)
            .shadow(false)
            .resizable(false)
            .skip_taskbar(true)
            .always_on_top(true)
            .focused(false)
            .focusable(false)
            .visible(false)
            .build()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(windows)]
    if sound {
        chime();
    }
    #[cfg(not(windows))]
    let _ = sound;
    Ok(())
}

#[tauri::command]
pub fn notice_items(state: State<Notices>) -> Notice {
    state.0.lock().unwrap().clone()
}

/// 内容排好后按实际高度显示在主屏幕右下角（任务栏上方），不抢焦点
#[tauri::command]
pub fn notice_show(app: AppHandle, height: f64) -> Result<(), String> {
    let Some(w) = app.get_webview_window(LABEL) else { return Ok(()) };
    let m = w.primary_monitor().map_err(|e| e.to_string())?.ok_or("没有找到显示器")?;
    let (area, scale) = (m.work_area(), m.scale_factor());
    let (cx, cy) = ((WIDTH * scale).round() as i32, (height * scale).ceil() as i32);
    let x = area.position.x + area.size.width as i32 - cx;
    let y = area.position.y + area.size.height as i32 - cy;
    #[cfg(windows)]
    {
        use windows_sys::Win32::UI::WindowsAndMessaging::{SetWindowPos, HWND_TOPMOST, SWP_NOACTIVATE, SWP_SHOWWINDOW};
        let hwnd = w.hwnd().map_err(|e| e.to_string())?.0;
        unsafe { SetWindowPos(hwnd as _, HWND_TOPMOST, x, y, cx, cy, SWP_NOACTIVATE | SWP_SHOWWINDOW) };
    }
    #[cfg(not(windows))]
    {
        let _ = w.set_size(tauri::PhysicalSize::new(cx, cy));
        let _ = w.set_position(tauri::PhysicalPosition::new(x, y));
        let _ = w.show();
    }
    Ok(())
}

/// 关掉就销毁窗口，平时不占内存
#[tauri::command]
pub fn notice_close(app: AppHandle, state: State<Notices>, seq: u32) {
    if state.0.lock().unwrap().seq == seq {
        if let Some(w) = app.get_webview_window(LABEL) {
            let _ = w.destroy();
        }
    }
}

/// 点了卡片：显示主窗口并打开那封邮件；id 为空时只显示主窗口
#[tauri::command]
pub fn notice_open(app: AppHandle, id: Option<String>) {
    crate::show_main(&app);
    let _ = app.emit_to("main", "open-mail", id);
}

#[tauri::command]
pub fn notice_read(app: AppHandle, ids: Vec<String>) {
    let _ = app.emit_to("main", "read-mail", ids);
}
