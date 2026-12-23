mod cloud;
mod files;
mod mail;
mod notice;
mod store;
mod translate;

use mail::{AccountConfig, MailItem, OutMail};
use serde::Serialize;
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use store::Store;
use tauri::image::Image;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use tauri::{async_runtime::spawn_blocking, AppHandle, Emitter, Manager, State, WindowEvent};

/// 每个账号一个 IDLE 监听线程，置位 true 表示该线程应当退出
#[derive(Default)]
struct Watchers(Mutex<HashMap<String, Arc<AtomicBool>>>);

/// 点关闭按钮时是否最小化到托盘
struct CloseToTray(AtomicBool);

/// 前端是否已接手退出流程（先把还在“可撤销”倒计时里的发送、删除做完再退出）
struct QuitAcked(AtomicBool);

/// 主窗口是否已经显示过：第一次显示时最大化，之后保持用户调整的大小
struct Shown(AtomicBool);

/// 开机自启时带的参数：只在托盘里运行，不弹出窗口
const HIDDEN_ARG: &str = "--hidden";

#[derive(Serialize)]
struct FolderView {
    /// 与本地缓存相比没有变化时为 None，前端保持现状即可
    items: Option<Vec<MailItem>>,
    has_more: bool,
}

fn accounts_file(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("accounts.json"))
}

fn read_accounts(app: &AppHandle) -> Result<Vec<AccountConfig>, String> {
    let path = accounts_file(app)?;
    if !path.exists() {
        return Ok(vec![]);
    }
    let text = fs::read_to_string(path).map_err(|e| e.to_string())?;
    serde_json::from_str(&text).map_err(|e| e.to_string())
}

fn write_accounts(app: &AppHandle, list: &[AccountConfig]) -> Result<(), String> {
    let text = serde_json::to_string_pretty(list).map_err(|e| e.to_string())?;
    fs::write(accounts_file(app)?, text).map_err(|e| e.to_string())
}

fn find_account(app: &AppHandle, id: &str) -> Result<AccountConfig, String> {
    read_accounts(app)?
        .into_iter()
        .find(|a| a.id == id)
        .ok_or_else(|| "账号不存在".to_string())
}

/// 取账号配置和授权码
fn creds(app: &AppHandle, id: &str) -> Result<(AccountConfig, String), String> {
    let cfg = find_account(app, id)?;
    let pw = mail::load_password(&cfg.address)?;
    Ok((cfg, pw))
}

async fn run<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    spawn_blocking(f).await.map_err(|e| e.to_string())?
}

/// 本地收件箱里最新一封的编号
fn newest(app: &AppHandle, id: &str) -> u32 {
    app.state::<Store>().known(id, "inbox").ok().and_then(|(_, k)| k.into_iter().max()).unwrap_or(0)
}

/// 当前时间，RFC 3339（UTC）
fn now() -> String {
    let secs = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_secs();
    mail_parser::DateTime::from_timestamp(secs as i64).to_rfc3339()
}

/// 启动某账号的新邮件监听（IDLE，Cloud Mail 为定时查询）；已在监听则什么也不做
fn start_watch(app: &AppHandle, cfg: AccountConfig) {
    let watchers = app.state::<Watchers>();
    let mut map = watchers.0.lock().unwrap();
    if let Some(flag) = map.get(&cfg.id) {
        if !flag.load(Ordering::Relaxed) {
            return;
        }
    }
    let stop = Arc::new(AtomicBool::new(false));
    map.insert(cfg.id.clone(), stop.clone());
    let app = app.clone();
    std::thread::spawn(move || {
        while !stop.load(Ordering::Relaxed) {
            let Ok(pw) = mail::load_password(&cfg.address) else { break };
            let emit_app = app.clone();
            let id = cfg.id.clone();
            let notify = move || {
                let _ = emit_app.emit("new-mail", id.clone());
            };
            let result = if cfg.is_cloud() {
                cloud::watch_inbox(&cfg, &pw, &stop, newest(&app, &cfg.id), notify)
            } else {
                mail::watch_inbox(&cfg, &pw, &stop, notify)
            };
            if result.is_ok() {
                break;
            }
            // 断线或服务器不支持 IDLE：30 秒后重试（前端另有定时轮询兜底）
            for _ in 0..30 {
                if stop.load(Ordering::Relaxed) {
                    return;
                }
                std::thread::sleep(Duration::from_secs(1));
            }
        }
    });
}

#[tauri::command]
fn list_accounts(app: AppHandle) -> Result<Vec<AccountConfig>, String> {
    read_accounts(&app)
}

/// 先测试连接，通过后才保存账号与授权码
#[tauri::command]
async fn add_account(app: AppHandle, mut config: AccountConfig, password: String) -> Result<AccountConfig, String> {
    if config.is_cloud() {
        config.api_base = cloud::normalize(&config.api_base)?;
    }
    let (cfg, pw) = (config.clone(), password.clone());
    run(move || if cfg.is_cloud() { cloud::test_connection(&cfg, &pw) } else { mail::test_connection(&cfg, &pw) }).await?;
    // 重新添加同一个地址时，让旧的监听退出，换成新配置的
    if let Some(flag) = app.state::<Watchers>().0.lock().unwrap().remove(&config.id) {
        flag.store(true, Ordering::Relaxed);
    }
    mail::save_password(&config.address, &password)?;
    let mut list = read_accounts(&app)?;
    list.retain(|a| a.id != config.id);
    list.push(config.clone());
    write_accounts(&app, &list)?;
    start_watch(&app, config.clone());
    Ok(config)
}

#[tauri::command]
fn remove_account(app: AppHandle, store: State<Store>, watchers: State<Watchers>, id: String) -> Result<(), String> {
    let mut list = read_accounts(&app)?;
    if let Some(a) = list.iter().find(|a| a.id == id) {
        if a.is_cloud() {
            cloud::sign_out(a);
        }
        mail::delete_password(&a.address);
    }
    if let Some(flag) = watchers.0.lock().unwrap().remove(&id) {
        flag.store(true, Ordering::Relaxed);
    }
    list.retain(|a| a.id != id);
    write_accounts(&app, &list)?;
    store.delete_account(&id)
}

/// 增量同步一个文件夹。`more` 是在现有基础上再往前多载入几封；`background` 表示定时触发，可以少查一些
#[tauri::command]
async fn fetch_folder(app: AppHandle, account_id: String, folder: String, more: u32, background: Option<bool>) -> Result<FolderView, String> {
    let (cfg, pw) = creds(&app, &account_id)?;
    let (validity, known) = app.state::<Store>().known(&account_id, &folder)?;
    let limit = (known.len() as u32).max(100) + more;
    let kind = folder.clone();
    let cloud = cfg.is_cloud();
    if cloud && folder == "drafts" {
        return Ok(FolderView { items: Some(app.state::<Store>().load_folder(&account_id, &folder)?), has_more: false });
    }
    if cloud && !matches!(folder.as_str(), "inbox" | "sent") {
        return Ok(FolderView { items: None, has_more: false });
    }
    let quick = background.unwrap_or(false) && more == 0;
    let sync = run(move || {
        if !cloud {
            return mail::sync_folder(&cfg, &pw, &kind, limit, validity, &known).map(Some);
        }
        if quick && cloud::unchanged(&cfg, &pw, &kind, known.iter().copied().max().unwrap_or(0))? {
            return Ok(None);
        }
        cloud::sync_folder(&cfg, &pw, &kind, limit, validity, &known).map(Some)
    })
    .await?;
    let store = app.state::<Store>();
    let Some(mut sync) = sync else {
        return Ok(FolderView { items: None, has_more: store.has_more(&account_id, &folder) });
    };
    if cloud && folder == "inbox" {
        store.apply_kept_unread(&account_id, &mut sync)?;
    }
    let changed = store.apply_sync(&account_id, &folder, &sync)?;
    Ok(FolderView {
        items: if changed { Some(store.load_folder(&account_id, &folder)?) } else { None },
        has_more: store.has_more(&account_id, &folder),
    })
}

#[tauri::command]
fn cached_folder(store: State<Store>, account_id: String, folder: String) -> Result<FolderView, String> {
    Ok(FolderView {
        items: Some(store.load_folder(&account_id, &folder)?),
        has_more: store.has_more(&account_id, &folder),
    })
}

#[tauri::command]
fn search_mails(
    store: State<Store>,
    query: String,
    account_id: Option<String>,
    has_attachment: bool,
) -> Result<Vec<MailItem>, String> {
    store.search(&query, account_id.as_deref(), has_attachment)
}

#[tauri::command]
async fn set_flag(
    app: AppHandle,
    account_id: String,
    folder: String,
    uids: Vec<u32>,
    flag: String,
    on: bool,
) -> Result<(), String> {
    let (cfg, pw) = creds(&app, &account_id)?;
    let (k, f, u) = (folder.clone(), flag.clone(), uids.clone());
    let store = app.state::<Store>();
    if !cfg.is_cloud() {
        run(move || mail::set_flag(&cfg, &pw, &k, &u, &f, on)).await?;
    } else if folder != "drafts" {
        // Cloud Mail 没有“标为未读”接口，只记在本机
        let local = flag == "seen" && !on;
        if !local {
            run(move || cloud::set_flag(&cfg, &pw, &u, &f, on)).await?;
        }
        if flag == "seen" && folder == "inbox" {
            store.keep_unread(&account_id, &uids, local)?;
        }
    }
    for uid in uids {
        store.update_flag(&account_id, &folder, uid, &flag, on)?;
    }
    Ok(())
}

#[tauri::command]
async fn delete_mails(app: AppHandle, account_id: String, folder: String, uids: Vec<u32>) -> Result<(), String> {
    let (cfg, pw) = creds(&app, &account_id)?;
    let (k, u) = (folder.clone(), uids.clone());
    if cfg.is_cloud() {
        if folder == "drafts" {
            return app.state::<Store>().delete_drafts(&account_id, &uids);
        }
        run(move || cloud::delete_mails(&cfg, &pw, &u)).await?;
        app.state::<Store>().keep_unread(&account_id, &uids, false)?;
    } else {
        run(move || mail::delete_mails(&cfg, &pw, &k, &u)).await?;
    }
    app.state::<Store>().delete_mails(&account_id, &folder, &uids)
}

#[tauri::command]
async fn move_mails(app: AppHandle, account_id: String, folder: String, uids: Vec<u32>, to: String) -> Result<(), String> {
    let (cfg, pw) = creds(&app, &account_id)?;
    if cfg.is_cloud() {
        return Err("Cloud Mail 没有垃圾邮件和回收站，不能移动邮件".into());
    }
    let (k, u) = (folder.clone(), uids.clone());
    run(move || mail::move_mails(&cfg, &pw, &k, &to, &u)).await?;
    app.state::<Store>().delete_mails(&account_id, &folder, &uids)
}

/// 只放行网页链接：邮件内容不可信，不能让它启动本机程序或打开本地文件
fn web_url(url: &str) -> Result<String, String> {
    let u = tauri::Url::parse(url.trim()).map_err(|_| "链接格式不正确".to_string())?;
    if !matches!(u.scheme(), "http" | "https") {
        return Err(format!("不支持打开 {} 类型的链接", u.scheme()));
    }
    Ok(u.to_string())
}

/// 用系统默认浏览器打开链接
#[tauri::command]
fn open_url(url: String) -> Result<(), String> {
    files::shell_open(&web_url(&url)?)
}

/// 任务栏角标（前端画好的 32×32 RGBA）和托盘提示；badge 为 None 时清除
#[tauri::command]
fn set_unread(app: AppHandle, count: u32, badge: Option<Vec<u8>>) -> Result<(), String> {
    if let Some(tray) = app.tray_by_id("main") {
        let tip = if count > 0 { format!("Penguin Mail · {count} 封未读") } else { "Penguin Mail".into() };
        let _ = tray.set_tooltip(Some(tip));
    }
    #[cfg(windows)]
    if let Some(w) = app.get_webview_window("main") {
        let icon = badge.filter(|b| b.len() == 32 * 32 * 4).map(|b| Image::new_owned(b, 32, 32));
        w.set_overlay_icon(icon).map_err(|e| e.to_string())?;
    }
    #[cfg(not(windows))]
    let _ = badge;
    Ok(())
}

/// 取附件内容。Cloud Mail 的附件按本地记录的位置下载，草稿附件本来就在本机
async fn attachment_bytes(app: &AppHandle, account_id: String, folder: String, uid: u32, index: usize) -> Result<Vec<u8>, String> {
    let (cfg, pw) = creds(app, &account_id)?;
    if !cfg.is_cloud() {
        return run(move || mail::fetch_attachment(&cfg, &pw, &folder, uid, index)).await.map(|x| x.1);
    }
    let store = app.state::<Store>();
    if folder == "drafts" {
        return B64.decode(store.draft_attachment(&account_id, uid, index)?).map_err(|e| e.to_string());
    }
    let item = store.get(&account_id, &folder, uid)?.ok_or("邮件已不存在")?;
    run(move || cloud::fetch_attachment(&cfg, &item, index)).await
}

/// 保存附件。默认存进“下载”文件夹并在资源管理器中选中；
/// `save_as` 时先让用户选位置，取消则返回 None
#[tauri::command]
async fn download_attachment(
    app: AppHandle,
    account_id: String,
    folder: String,
    uid: u32,
    index: usize,
    name: String,
    save_as: bool,
) -> Result<Option<String>, String> {
    let name = files::safe_name(&name);
    let path = if save_as {
        let mut dialog = rfd::AsyncFileDialog::new().set_title("附件另存为").set_file_name(&name);
        if let Some(ext) = std::path::Path::new(&name).extension().and_then(|e| e.to_str()) {
            dialog = dialog.add_filter(format!("{} 文件", ext.to_uppercase()), &[ext]).add_filter("所有文件", &["*"]);
        }
        if let Some(w) = app.get_webview_window("main") {
            dialog = dialog.set_parent(&w);
        }
        match dialog.save_file().await {
            Some(f) => f.path().to_path_buf(),
            None => return Ok(None),
        }
    } else {
        files::unique_path(&app.path().download_dir().map_err(|e| e.to_string())?, &name)
    };
    let data = attachment_bytes(&app, account_id, folder, uid, index).await?;
    files::write_download(&path, &data)?;
    #[cfg(windows)]
    if !save_as {
        use std::os::windows::process::CommandExt;
        // explorer 的参数不是标准引号规则，路径要自己加引号，否则文件名里有逗号会选错
        let _ = std::process::Command::new("explorer").raw_arg(format!("/select,\"{}\"", path.display())).spawn();
    }
    Ok(Some(path.display().to_string()))
}

fn opened_dir(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app.path().app_cache_dir().map_err(|e| e.to_string())?.join("opened"))
}

/// 用默认程序直接打开附件：存成只读临时文件，下次启动时清理
#[tauri::command]
async fn open_attachment(
    app: AppHandle,
    account_id: String,
    folder: String,
    uid: u32,
    index: usize,
    name: String,
) -> Result<(), String> {
    let name = files::safe_name(&name);
    if !files::can_open(&name) {
        return Err("这种类型的附件可能带有程序，不能直接打开，请先保存".into());
    }
    let key = files::safe_name(&format!("{account_id}-{folder}-{uid}-{index}"));
    let path = opened_dir(&app)?.join(key).join(&name);
    if !path.exists() {
        let data = attachment_bytes(&app, account_id, folder, uid, index).await?;
        fs::create_dir_all(path.parent().unwrap()).map_err(|e| e.to_string())?;
        files::write_download(&path, &data)?;
        // 只读：在临时文件上改完直接保存会丢，让程序提示另存为
        if let Ok(meta) = fs::metadata(&path) {
            let mut perm = meta.permissions();
            perm.set_readonly(true);
            let _ = fs::set_permissions(&path, perm);
        }
    }
    files::shell_open(&path.display().to_string())
}

#[cfg(windows)]
const RUN_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";

/// 开机自启是否已打开（以注册表为准，用户可能在别处关掉）
#[tauri::command]
fn get_autostart() -> bool {
    #[cfg(windows)]
    return winreg::RegKey::predef(winreg::enums::HKEY_CURRENT_USER)
        .open_subkey(RUN_KEY)
        .and_then(|k| k.get_value::<String, _>("Penguin Mail"))
        .is_ok();
    #[cfg(not(windows))]
    false
}

#[tauri::command]
fn set_autostart(on: bool) -> Result<(), String> {
    #[cfg(windows)]
    {
        let fail = |e: std::io::Error| format!("设置开机启动失败：{e}");
        let (key, _) = winreg::RegKey::predef(winreg::enums::HKEY_CURRENT_USER).create_subkey(RUN_KEY).map_err(fail)?;
        if on {
            let exe = std::env::current_exe().map_err(fail)?;
            key.set_value("Penguin Mail", &format!("\"{}\" {HIDDEN_ARG}", exe.display())).map_err(fail)?;
        } else if let Err(e) = key.delete_value("Penguin Mail") {
            if e.kind() != std::io::ErrorKind::NotFound {
                return Err(fail(e));
            }
        }
    }
    #[cfg(not(windows))]
    let _ = on;
    Ok(())
}

#[tauri::command]
fn toggle_fullscreen(window: tauri::WebviewWindow) -> Result<(), String> {
    let on = window.is_fullscreen().map_err(|e| e.to_string())?;
    window.set_fullscreen(!on).map_err(|e| e.to_string())
}

#[tauri::command]
async fn send_mail(app: AppHandle, account_id: String, out: OutMail) -> Result<(), String> {
    let (cfg, pw) = creds(&app, &account_id)?;
    run(move || if cfg.is_cloud() { cloud::send_mail(&cfg, &pw, &out, &app.state::<Store>()) } else { mail::send_mail(&cfg, &pw, &out) }).await
}

/// 账号下可以用来发信的地址；IMAP 账号只有自己
#[tauri::command]
async fn list_senders(app: AppHandle, account_id: String) -> Result<Vec<String>, String> {
    let (cfg, pw) = creds(&app, &account_id)?;
    if !cfg.is_cloud() {
        return Ok(vec![cfg.address]);
    }
    run(move || cloud::senders(&cfg, &pw)).await
}

/// 存在本机的草稿的完整内容（含密送和附件）；草稿在服务器上的账号返回 None
#[tauri::command]
fn load_draft(store: State<Store>, account_id: String, draft_id: String) -> Result<Option<OutMail>, String> {
    store.load_draft(&account_id, &draft_id)
}

#[tauri::command]
async fn save_draft(app: AppHandle, account_id: String, draft_id: String, out: OutMail) -> Result<(), String> {
    let (cfg, pw) = creds(&app, &account_id)?;
    if cfg.is_cloud() {
        return app.state::<Store>().save_draft(&account_id, &cfg.address, &draft_id, &now(), &out);
    }
    run(move || mail::save_draft(&cfg, &pw, &draft_id, &out)).await
}

#[tauri::command]
async fn discard_draft(app: AppHandle, account_id: String, draft_id: String) -> Result<(), String> {
    let (cfg, pw) = creds(&app, &account_id)?;
    if cfg.is_cloud() {
        return app.state::<Store>().discard_draft(&account_id, &draft_id);
    }
    run(move || mail::discard_draft(&cfg, &pw, &draft_id)).await
}

/// 通讯录是用户数据，单独存一个文件，不放在可以重建的邮件缓存里
fn contacts_file(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(accounts_file(app)?.with_file_name("contacts.json"))
}

/// 还没有通讯录时返回 None；文件损坏时报错，前端据此禁止写入，不会用空数据盖掉它
fn read_book(path: &std::path::Path) -> Result<Option<serde_json::Value>, String> {
    match fs::read_to_string(path) {
        Ok(text) => serde_json::from_str(&text).map(Some).map_err(|e| format!("文件内容损坏（{}）：{e}", path.display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

/// 先写临时文件再替换：中途断电或崩溃也不会留下半个文件
fn write_book(path: &std::path::Path, book: &serde_json::Value) -> Result<(), String> {
    let text = serde_json::to_string_pretty(book).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, text).and_then(|_| fs::rename(&tmp, path)).map_err(|e| e.to_string())
}

#[tauri::command]
fn load_contacts(app: AppHandle) -> Result<Option<serde_json::Value>, String> {
    read_book(&contacts_file(&app)?)
}

#[tauri::command]
fn save_contacts(app: AppHandle, book: serde_json::Value) -> Result<(), String> {
    write_book(&contacts_file(&app)?, &book)
}

#[tauri::command]
fn save_translate_key(base: String, key: String) -> Result<(), String> {
    translate::save_key(&base, &key)
}

#[tauri::command]
fn has_translate_key(base: String) -> bool {
    translate::has_key(&base)
}

#[tauri::command]
async fn translate_models(base: String) -> Result<Vec<String>, String> {
    run(move || translate::models(&base, translate::load_key(&base)?.as_deref())).await
}

#[tauri::command]
async fn translate_chat(base: String, model: String, system: String, user: String) -> Result<String, String> {
    run(move || translate::chat(&base, translate::load_key(&base)?.as_deref(), &model, &system, &user)).await
}

#[tauri::command]
fn set_close_to_tray(state: State<CloseToTray>, on: bool) {
    state.0.store(on, Ordering::Relaxed);
}

/// 请前端先收尾再退出；界面没有响应时 3 秒后直接退出
fn request_quit(app: &AppHandle) {
    app.state::<QuitAcked>().0.store(false, Ordering::Relaxed);
    let _ = app.emit("quit-request", ());
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(3));
        if !app.state::<QuitAcked>().0.load(Ordering::Relaxed) {
            app.exit(0);
        }
    });
}

#[tauri::command]
fn quit_ack(state: State<QuitAcked>) {
    state.0.store(true, Ordering::Relaxed);
}

#[tauri::command]
fn quit_app(app: AppHandle) {
    app.exit(0);
}

#[tauri::command]
fn show_window(app: AppHandle) {
    show_main(&app);
}

fn show_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        if !app.state::<Shown>().0.swap(true, Ordering::Relaxed) {
            let _ = w.maximize();
        }
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run_app() {
    tauri::Builder::default()
        // 已在运行（可能缩在托盘里）时再次启动：只把原来的窗口叫出来。这个插件必须最先注册
        .plugin(tauri_plugin_single_instance::init(|app, _, _| show_main(app)))
        .manage(Watchers::default())
        .manage(notice::Notices::default())
        .manage(CloseToTray(AtomicBool::new(true)))
        .manage(QuitAcked(AtomicBool::new(false)))
        .manage(Shown(AtomicBool::new(false)))
        .setup(|app| {
            let dir = app.path().app_data_dir()?;
            fs::create_dir_all(&dir)?;
            app.manage(Store::open(&dir.join("cache.db"))?);

            // 托盘：左键显示窗口，菜单可显示/退出
            let show = MenuItem::with_id(app, "show", "显示 Penguin Mail", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show, &quit])?;
            TrayIconBuilder::with_id("main")
                .icon(app.default_window_icon().unwrap().clone())
                .tooltip("Penguin Mail")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, e| match e.id.as_ref() {
                    "show" => show_main(app),
                    "quit" => request_quit(app),
                    _ => {}
                })
                .on_tray_icon_event(|tray, e| {
                    if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = e {
                        show_main(tray.app_handle());
                    }
                })
                .build(app)?;

            // 启动已有账号的 IDLE 监听
            let handle = app.handle().clone();
            if let Ok(dir) = opened_dir(&handle) {
                files::clean_opened(&dir);
            }
            if !std::env::args().any(|a| a == HIDDEN_ARG) {
                show_main(&handle);
            }
            if let Ok(list) = read_accounts(&handle) {
                for cfg in list {
                    start_watch(&handle, cfg);
                }
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() != "main" {
                return;
            }
            if let WindowEvent::CloseRequested { api, .. } = event {
                let to_tray = window.app_handle().state::<CloseToTray>().0.load(Ordering::Relaxed);
                let _ = window.hide();
                api.prevent_close();
                if !to_tray {
                    request_quit(window.app_handle());
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            list_accounts,
            add_account,
            remove_account,
            fetch_folder,
            cached_folder,
            search_mails,
            set_flag,
            delete_mails,
            move_mails,
            open_url,
            set_unread,
            notice::notify_mail,
            notice::notice_items,
            notice::notice_show,
            notice::notice_close,
            notice::notice_open,
            notice::notice_read,
            quit_ack,
            quit_app,
            show_window,
            download_attachment,
            open_attachment,
            get_autostart,
            set_autostart,
            toggle_fullscreen,
            send_mail,
            list_senders,
            load_draft,
            save_draft,
            discard_draft,
            load_contacts,
            save_contacts,
            save_translate_key,
            has_translate_key,
            translate_models,
            translate_chat,
            set_close_to_tray
        ])
        .run(tauri::generate_context!())
        .expect("启动 Penguin Mail 失败");
}

#[cfg(test)]
mod tests {
    use super::{read_book, web_url, write_book};

    #[test]
    fn contacts_survive_and_corruption_is_reported() {
        let path = std::env::temp_dir().join(format!("penguin-book-{}.json", std::process::id()));
        let _ = std::fs::remove_file(&path);
        assert_eq!(read_book(&path).unwrap(), None);
        for name in ["张三", "李四"] {
            let book = serde_json::json!({ "contacts": [{ "name": name }], "ignored": [] });
            write_book(&path, &book).unwrap();
            assert_eq!(read_book(&path).unwrap(), Some(book));
        }
        assert!(!path.with_extension("json.tmp").exists());
        std::fs::write(&path, "{\"contacts\": [").unwrap();
        assert!(read_book(&path).is_err());
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn only_web_links_can_be_opened() {
        assert_eq!(web_url(" https://example.com/a?b=1&c=2 ").unwrap(), "https://example.com/a?b=1&c=2");
        // 空格和引号会被编码，不会变成额外的命令行参数
        assert_eq!(web_url("https://example.com/a b\"c").unwrap(), "https://example.com/a%20b%22c");
        for bad in ["file:///C:/Windows/System32/calc.exe", "javascript:alert(1)", "ms-settings:", "C:\\a.exe", "calc.exe", ""] {
            assert!(web_url(bad).is_err(), "{bad}");
        }
    }
}
