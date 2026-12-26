mod cloud;
mod files;
mod mail;
mod notice;
mod rules;
mod security;
mod store;
mod translate;

use base64::{engine::general_purpose::STANDARD as B64, Engine};
use mail::{AccountConfig, MailBody, MailItem, MailSummary, OutMail, SyncHint};
use rules::MailRule;
use serde::Serialize;
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex, RwLock};
use std::time::{Duration, Instant};
use store::{FollowUpEntry, LabelItem, OutboxEntry, StorageStats, Store};
use tauri::image::Image;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{async_runtime::spawn_blocking, AppHandle, Emitter, Manager, State, WindowEvent};

/// 每个账号一个 IDLE 监听线程，置位 true 表示该线程应当退出
#[derive(Default)]
struct Watchers(Mutex<HashMap<String, Arc<AtomicBool>>>);

/// 内存缓存 accounts.json 与凭据，避免每次操作都读磁盘和访问 Windows 凭据管理器
#[derive(Default)]
struct AccountCache {
    accounts: RwLock<Option<Vec<AccountConfig>>>,
    passwords: Mutex<HashMap<String, String>>,
}

/// 内存缓存本地收件规则（rules.json），每次收信同步零磁盘 I/O 评估
#[derive(Default)]
struct RulesCache(RwLock<Option<Vec<MailRule>>>);

/// 点关闭按钮时是否最小化到托盘
struct CloseToTray(AtomicBool);

/// 前端是否已接手退出流程（先把还在“可撤销”倒计时里的发送、删除做完再退出）
struct QuitAcked(AtomicBool);

/// 主窗口是否已经显示过：第一次显示时最大化，之后保持用户调整的大小
struct Shown(AtomicBool);

/// 开机自启时带的参数：只在托盘里运行，不弹出窗口
const HIDDEN_ARG: &str = "--hidden";
/// 附件内置预览大小上限（8 MB）
const MAX_PREVIEW_BYTES: usize = 8 * 1024 * 1024;
/// 非 CONDSTORE 服务器在 5 分钟内刚核对过标记时，后台轮询可直接凭 UIDNEXT + EXISTS 跳过
const RECHECK_SECS: i64 = 5 * 60;

#[derive(Serialize)]
struct FolderView {
    /// 与本地缓存相比没有变化时为 None，前端保持现状即可（摘要不含大正文）
    items: Option<Vec<MailSummary>>,
    has_more: bool,
    /// 本次同步中被本地规则静默/已读/移走的 UID，前端据此跳过桌面通知
    muted_uids: Vec<u32>,
}

#[derive(Serialize)]
struct RuleApplyResult {
    matched: u32,
    affected: u32,
}

#[derive(Serialize)]
struct AttachmentPreview {
    /// "image" 或 "text"
    kind: String,
    mime: String,
    /// image 时为 base64，text 时为 UTF-8 文本
    data: String,
    truncated: bool,
}

#[derive(Serialize)]
struct FlushOutboxResult {
    sent: u32,
    failed: u32,
}

fn accounts_file(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("accounts.json"))
}

fn read_accounts(app: &AppHandle) -> Result<Vec<AccountConfig>, String> {
    let cache = app.state::<AccountCache>();
    if let Some(list) = cache.accounts.read().unwrap().as_ref() {
        return Ok(list.clone());
    }
    let path = accounts_file(app)?;
    let list = if !path.exists() {
        vec![]
    } else {
        let text = fs::read_to_string(path).map_err(|e| e.to_string())?;
        serde_json::from_str(&text).map_err(|e| e.to_string())?
    };
    *cache.accounts.write().unwrap() = Some(list.clone());
    Ok(list)
}

/// 原子写入 accounts.json（先写临时文件再 rename），断电或崩溃不留残损文件
fn write_accounts(app: &AppHandle, list: &[AccountConfig]) -> Result<(), String> {
    let path = accounts_file(app)?;
    let text = serde_json::to_string_pretty(list).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, text).and_then(|_| fs::rename(&tmp, &path)).map_err(|e| e.to_string())?;
    *app.state::<AccountCache>().accounts.write().unwrap() = Some(list.to_vec());
    Ok(())
}

fn find_account(app: &AppHandle, id: &str) -> Result<AccountConfig, String> {
    read_accounts(app)?
        .into_iter()
        .find(|a| a.id == id)
        .ok_or_else(|| "账号不存在".to_string())
}

/// 取账号配置和授权码（命中内存缓存时零磁盘/凭据库开销）
fn creds(app: &AppHandle, id: &str) -> Result<(AccountConfig, String), String> {
    let cfg = find_account(app, id)?;
    let cache = app.state::<AccountCache>();
    if let Some(pw) = cache.passwords.lock().unwrap().get(&cfg.address).cloned() {
        return Ok((cfg, pw));
    }
    let pw = mail::load_password(&cfg.address)?;
    cache.passwords.lock().unwrap().insert(cfg.address.clone(), pw.clone());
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

fn now_secs() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_secs() as i64
}

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis() as i64
}

fn rules_file(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(accounts_file(app)?.with_file_name("rules.json"))
}

fn read_rules(app: &AppHandle) -> Result<Vec<MailRule>, String> {
    let cache = app.state::<RulesCache>();
    if let Some(list) = cache.0.read().unwrap().as_ref() {
        return Ok(list.clone());
    }
    let path = rules_file(app)?;
    let list: Vec<MailRule> = if !path.exists() {
        vec![]
    } else {
        let text = fs::read_to_string(path).map_err(|e| e.to_string())?;
        serde_json::from_str(&text).map_err(|e| e.to_string())?
    };
    *cache.0.write().unwrap() = Some(list.clone());
    Ok(list)
}

fn write_rules(app: &AppHandle, list: &[MailRule]) -> Result<(), String> {
    let path = rules_file(app)?;
    let text = serde_json::to_string_pretty(list).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, text).and_then(|_| fs::rename(&tmp, &path)).map_err(|e| e.to_string())?;
    *app.state::<RulesCache>().0.write().unwrap() = Some(list.to_vec());
    Ok(())
}

/// 对一批收件箱邮件批量执行本地自动分拣规则（同动作合并为一次服务端请求），返回 (命中数, 变更数, 需静音 UID 列表)
async fn execute_rules(app: &AppHandle, account_id: &str, items: &[MailItem]) -> (u32, u32, Vec<u32>) {
    let Ok(all_rules) = read_rules(app) else {
        return (0, 0, vec![]);
    };
    if all_rules.is_empty() || items.is_empty() {
        return (0, 0, vec![]);
    }
    let mut read_uids: Vec<u32> = Vec::new();
    let mut star_uids: Vec<u32> = Vec::new();
    let mut move_groups: HashMap<String, Vec<u32>> = HashMap::new();
    let mut muted_uids: Vec<u32> = Vec::new();
    let mut matched = 0u32;

    for m in items {
        let out = rules::evaluate(&all_rules, account_id, m);
        if out.matched_rules.is_empty() {
            continue;
        }
        matched += 1;
        if out.mark_read && m.unread {
            read_uids.push(m.uid);
        }
        if out.star && !m.starred {
            star_uids.push(m.uid);
        }
        if let Some(dest) = &out.move_to {
            move_groups.entry(dest.clone()).or_default().push(m.uid);
        }
        if out.mute || out.mark_read || out.move_to.is_some() {
            muted_uids.push(m.uid);
        }
    }

    if read_uids.is_empty() && star_uids.is_empty() && move_groups.is_empty() {
        return (matched, 0, muted_uids);
    }

    let Ok((cfg, pw)) = creds(app, account_id) else {
        return (matched, 0, muted_uids);
    };
    let store = app.state::<Store>();
    let mut affected = 0u32;

    if !read_uids.is_empty() {
        let (c, p, u) = (cfg.clone(), pw.clone(), read_uids.clone());
        let ok = run(move || {
            if c.is_cloud() {
                cloud::set_flag(&c, &p, &u, "seen", true)
            } else {
                mail::set_flag(&c, &p, "inbox", &u, "seen", true)
            }
        })
        .await
        .is_ok();
        if ok {
            if cfg.is_cloud() {
                let _ = store.keep_unread(account_id, &read_uids, false);
            }
            for uid in &read_uids {
                let _ = store.update_flag(account_id, "inbox", *uid, "seen", true);
            }
            affected += read_uids.len() as u32;
        }
    }

    if !star_uids.is_empty() {
        let (c, p, u) = (cfg.clone(), pw.clone(), star_uids.clone());
        let ok = run(move || {
            if c.is_cloud() {
                cloud::set_flag(&c, &p, &u, "flagged", true)
            } else {
                mail::set_flag(&c, &p, "inbox", &u, "flagged", true)
            }
        })
        .await
        .is_ok();
        if ok {
            for uid in &star_uids {
                let _ = store.update_flag(account_id, "inbox", *uid, "flagged", true);
            }
            affected += star_uids.len() as u32;
        }
    }

    if !cfg.is_cloud() {
        for (dest, uids) in move_groups {
            let (c, p, d, u) = (cfg.clone(), pw.clone(), dest.clone(), uids.clone());
            let ok = run(move || mail::move_mails(&c, &p, "inbox", &d, &u)).await.is_ok();
            if ok {
                let _ = store.delete_mails(account_id, "inbox", &uids);
                affected += uids.len() as u32;
            }
        }
    }

    (matched, affected, muted_uids)
}

/// 启动某账号的新邮件监听（IDLE，Cloud Mail 为定时查询）；支持指数退避（5→10→20→40→60s）与鉴权失败熔断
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
        let mut backoff = 5u64;
        while !stop.load(Ordering::Relaxed) {
            let Ok((_, pw)) = creds(&app, &cfg.id) else { break };
            let emit_app = app.clone();
            let id = cfg.id.clone();
            let notify = move || {
                let _ = emit_app.emit("new-mail", id.clone());
            };
            let started = Instant::now();
            let result = if cfg.is_cloud() {
                cloud::watch_inbox(&cfg, &pw, &stop, newest(&app, &cfg.id), notify)
            } else {
                mail::watch_inbox(&cfg, &pw, &stop, notify)
            };
            match result {
                Ok(()) => break,
                Err(e) if mail::is_auth_error(&e) => {
                    // 授权码或密码已失效：立刻通知界面并停止盲目重试，避免触发风控锁号
                    let _ = app.emit("account-auth-error", serde_json::json!({ "accountId": cfg.id, "error": e }));
                    break;
                }
                Err(_) => {
                    // 稳定运行超过 2 分钟说明只是偶发断线，重置退避时间
                    if started.elapsed() > Duration::from_secs(120) {
                        backoff = 5;
                    }
                    for _ in 0..backoff {
                        if stop.load(Ordering::Relaxed) {
                            return;
                        }
                        std::thread::sleep(Duration::from_secs(1));
                    }
                    backoff = (backoff * 2).min(60);
                }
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
    if let Some(flag) = app.state::<Watchers>().0.lock().unwrap().remove(&config.id) {
        flag.store(true, Ordering::Relaxed);
    }
    mail::evict_account(&config.id);
    mail::save_password(&config.address, &password)?;
    app.state::<AccountCache>().passwords.lock().unwrap().insert(config.address.clone(), password);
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
        app.state::<AccountCache>().passwords.lock().unwrap().remove(&a.address);
    }
    mail::evict_account(&id);
    if let Some(flag) = watchers.0.lock().unwrap().remove(&id) {
        flag.store(true, Ordering::Relaxed);
    }
    list.retain(|a| a.id != id);
    write_accounts(&app, &list)?;
    store.delete_account(&id)
}

/// 智能增量同步：结合 CONDSTORE (HIGHESTMODSEQ / CHANGEDSINCE) 与 UIDNEXT 实现无变化零流量秒跳
#[tauri::command]
async fn fetch_folder(app: AppHandle, account_id: String, folder: String, more: u32, background: Option<bool>) -> Result<FolderView, String> {
    let (cfg, pw) = creds(&app, &account_id)?;
    let meta = app.state::<Store>().folder_meta(&account_id, &folder)?;
    let limit = (meta.known.len() as u32).max(100) + more;
    let kind = folder.clone();
    let cloud = cfg.is_cloud();
    if cloud && folder == "drafts" {
        return Ok(FolderView { items: Some(app.state::<Store>().load_folder(&account_id, &folder)?), has_more: false, muted_uids: vec![] });
    }
    if cloud && !matches!(folder.as_str(), "inbox" | "sent") {
        return Ok(FolderView { items: None, has_more: false, muted_uids: vec![] });
    }
    let had_local = !meta.known.is_empty();
    let quick = background.unwrap_or(false) && more == 0;
    let hint = SyncHint {
        uidvalidity: meta.uidvalidity,
        total: meta.total,
        uidnext: meta.uidnext,
        highest_modseq: meta.highest_modseq,
        recently_checked: now_secs() - meta.checked_at < RECHECK_SECS,
        quick,
        more,
    };
    let known = meta.known;
    let (cfg_bf, pw_bf, kind_bf) = (cfg.clone(), pw.clone(), folder.clone());
    let sync = run(move || {
        if !cloud {
            return mail::sync_folder(&cfg, &pw, &kind, limit, &hint, &known);
        }
        if quick && cloud::unchanged(&cfg, &pw, &kind, known.iter().copied().max().unwrap_or(0))? {
            return Ok(None);
        }
        cloud::sync_folder(&cfg, &pw, &kind, limit, hint.uidvalidity, &known).map(Some)
    })
    .await?;
    let store = app.state::<Store>();
    let mut changed = false;
    let mut muted_uids = vec![];
    if let Some(mut sync) = sync {
        if cloud && folder == "inbox" {
            store.apply_kept_unread(&account_id, &mut sync)?;
        }
        changed = store.apply_sync(&account_id, &folder, &sync)?;
        // 对增量拉到的收件箱新邮件自动运行本地分拣规则，并自动消解已收到回复的跟进提醒
        if folder == "inbox" && !sync.fresh.is_empty() {
            if let Ok(resolved) = store.auto_resolve_replied_follow_ups(&account_id, &sync.fresh) {
                if resolved > 0 {
                    let _ = app.emit("followups-changed", serde_json::json!({ "resolved": resolved }));
                }
            }
        }
        if folder == "inbox" && had_local && more == 0 && !sync.fresh.is_empty() {
            let (_, affected, muted) = execute_rules(&app, &account_id, &sync.fresh).await;
            if affected > 0 {
                changed = true;
            }
            muted_uids = muted;
        }
    } else {
        let _ = store.touch_checked(&account_id, &folder);
    }

    // 针对从旧版本升级保留的既有缓存邮件，自动按批极速回填邮件头（SPF/DKIM/DMARC 与退订入口），每封仅执行一次
    if folder != "sent" && folder != "drafts" {
        if let Ok(pending) = store.pending_header_backfill(&account_id, &folder, if cloud { 200 } else { 100 }) {
            if !pending.is_empty() {
                let headers = if cloud {
                    Ok(HashMap::new())
                } else {
                    let uids: Vec<u32> = pending.iter().map(|r| r.uid).collect();
                    run(move || mail::fetch_headers_only(&cfg_bf, &pw_bf, &kind_bf, &uids)).await
                };
                if let Ok(hdr_map) = headers {
                    let mut updates = Vec::with_capacity(pending.len());
                    for row in &pending {
                        let unfolded = hdr_map
                            .get(&row.uid)
                            .map(|b| security::unfold_headers(b))
                            .unwrap_or_default();
                        let sec = security::analyze_mail(
                            &unfolded,
                            &row.from_name,
                            &row.from_address,
                            row.html.as_deref(),
                            &row.attachment_names,
                        );
                        let allow_html_unsub = sec.verdict != "dangerous";
                        let security = if sec.verdict != "safe" || sec.spf.is_some() || sec.dkim.is_some() || sec.dmarc.is_some() {
                            Some(sec)
                        } else {
                            None
                        };
                        let unsub = security::merge_unsubscribe(
                            security::parse_unsubscribe(&unfolded),
                            row.html.as_deref(),
                            allow_html_unsub,
                        );
                        updates.push((row.uid, security, unsub));
                    }
                    if let Ok(n) = store.apply_header_backfill(&account_id, &folder, &updates) {
                        if n > 0 {
                            changed = true;
                        }
                    }
                }
            }
        }
    }

    Ok(FolderView {
        items: if changed { Some(store.load_folder(&account_id, &folder)?) } else { None },
        has_more: store.has_more(&account_id, &folder),
        muted_uids,
    })
}

#[tauri::command]
fn cached_folder(store: State<Store>, account_id: String, folder: String) -> Result<FolderView, String> {
    Ok(FolderView {
        items: Some(store.load_folder(&account_id, &folder)?),
        has_more: store.has_more(&account_id, &folder),
        muted_uids: vec![],
    })
}

/// 在 IMAP 服务器端搜索全量历史邮件（突破本地最近 100 封窗口），命中的旧邮件同时写入本地缓存
#[tauri::command]
async fn search_server(app: AppHandle, account_id: String, folder: String, query: String) -> Result<Vec<MailSummary>, String> {
    let q = query.trim().to_string();
    if q.is_empty() {
        return Ok(vec![]);
    }
    let (cfg, pw) = creds(&app, &account_id)?;
    if cfg.is_cloud() {
        return Err("Cloud Mail 暂不支持服务端历史搜索，请点击“加载更早的邮件”后再本地搜索".into());
    }
    let (_, known) = app.state::<Store>().known(&account_id, &folder)?;
    let kind = folder.clone();
    let (matched_uids, fresh) = run(move || mail::search_server(&cfg, &pw, &kind, &q, &known, 40)).await?;
    let store = app.state::<Store>();
    if !fresh.is_empty() {
        store.upsert_mails(&account_id, &folder, &fresh)?;
    }
    // 按匹配 UID 返回完整摘要列表（按时间倒序）
    let mut all = store.load_folder(&account_id, &folder)?;
    let hit_set: std::collections::HashSet<u32> = matched_uids.into_iter().collect();
    all.retain(|m| hit_set.contains(&m.uid));
    Ok(all)
}

/// 按需加载单封邮件正文与 HTML（本地 SQLite 毫秒级返回 + 自动解压）
#[tauri::command]
fn get_mail_body(store: State<Store>, account_id: String, folder: String, uid: u32) -> Result<Option<MailBody>, String> {
    store.get_body(&account_id, &folder, uid)
}

/// 批量加载多封邮件正文（会话展开 / 相邻邮件预取）
#[tauri::command]
fn get_mail_bodies(store: State<Store>, refs: Vec<(String, String, u32)>) -> Result<HashMap<String, MailBody>, String> {
    store.get_bodies(&refs)
}

/// 为通讯录“从邮件中发现”提取每个发件人最近邮件的落款尾部
#[tauri::command]
fn contact_body_tails(store: State<Store>) -> Result<HashMap<String, String>, String> {
    store.contact_body_tails()
}

#[tauri::command]
fn search_mails(
    store: State<Store>,
    query: String,
    account_id: Option<String>,
    has_attachment: bool,
) -> Result<Vec<MailSummary>, String> {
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

#[tauri::command]
fn open_url(url: String) -> Result<(), String> {
    files::shell_open(&web_url(&url)?)
}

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

/// 取附件内容。IMAP 已知 MIME 段落编号时只下载该附件段落，避免重下整封邮件
async fn attachment_bytes(app: &AppHandle, account_id: String, folder: String, uid: u32, index: usize) -> Result<Vec<u8>, String> {
    let (cfg, pw) = creds(app, &account_id)?;
    let store = app.state::<Store>();
    if !cfg.is_cloud() {
        let meta = store.get_attachment_meta(&account_id, &folder, uid, index)?;
        let section = meta.as_ref().and_then(|m| m.section.clone());
        let encoding = meta.as_ref().and_then(|m| m.encoding.clone());
        let name = meta.as_ref().map(|m| m.name.clone());
        return run(move || {
            mail::fetch_attachment(
                &cfg,
                &pw,
                &folder,
                uid,
                index,
                section.as_deref(),
                encoding.as_deref(),
                name.as_deref(),
            )
        })
        .await
        .map(|x| x.1);
    }
    if folder == "drafts" {
        return B64.decode(store.draft_attachment(&account_id, uid, index)?).map_err(|e| e.to_string());
    }
    let item = store.get(&account_id, &folder, uid)?.ok_or("邮件已不存在")?;
    run(move || cloud::fetch_attachment(&cfg, &item, index)).await
}

/// 内置附件秒级预览（支持常见图片和纯文本/代码/JSON/CSV/MD，限制 8 MB 以免撑爆内存）
#[tauri::command]
async fn read_attachment_preview(
    app: AppHandle,
    account_id: String,
    folder: String,
    uid: u32,
    index: usize,
    name: String,
) -> Result<AttachmentPreview, String> {
    let ext = std::path::Path::new(&name)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let is_image = matches!(ext.as_str(), "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp");
    let is_text = matches!(
        ext.as_str(),
        "txt" | "md" | "log" | "json" | "csv" | "xml" | "yml" | "yaml" | "toml" | "ini" | "ts" | "tsx" | "js" | "rs" | "py" | "go" | "sql"
    );
    if !is_image && !is_text {
        return Err("这种类型暂不支持应用内预览，请点击直接打开或下载".into());
    }
    let data = attachment_bytes(&app, account_id, folder, uid, index).await?;
    if data.len() > MAX_PREVIEW_BYTES {
        return Err("附件超过 8 MB，请直接打开或下载查看".into());
    }
    if is_image {
        return Ok(AttachmentPreview {
            kind: "image".into(),
            mime: mail::mime_for_filename(&name).into(),
            data: B64.encode(&data),
            truncated: false,
        });
    }
    const TEXT_LIMIT: usize = 256 * 1024;
    let truncated = data.len() > TEXT_LIMIT;
    let slice = if truncated { &data[..TEXT_LIMIT] } else { &data[..] };
    Ok(AttachmentPreview {
        kind: "text".into(),
        mime: "text/plain".into(),
        data: String::from_utf8_lossy(slice).into_owned(),
        truncated,
    })
}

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
        let _ = std::process::Command::new("explorer").raw_arg(format!("/select,\"{}\"", path.display())).spawn();
    }
    Ok(Some(path.display().to_string()))
}

fn opened_dir(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app.path().app_cache_dir().map_err(|e| e.to_string())?.join("opened"))
}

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

/// 自绘标题栏上的窗口按钮；返回操作后窗口是否最大化
#[tauri::command]
fn window_action(window: tauri::WebviewWindow, action: String) -> Result<bool, String> {
    let fail = |e: tauri::Error| e.to_string();
    let max = window.is_maximized().map_err(fail)?;
    match action.as_str() {
        "minimize" => window.minimize().map_err(fail)?,
        "maximize" if max => window.unmaximize().map_err(fail)?,
        "maximize" => window.maximize().map_err(fail)?,
        // 和点系统的关闭按钮走同一条路：按设置收到托盘或退出
        "close" => window.close().map_err(fail)?,
        _ => return Ok(max),
    }
    window.is_maximized().map_err(fail)
}

#[tauri::command]
fn toggle_fullscreen(window: tauri::WebviewWindow) -> Result<(), String> {
    let on = window.is_fullscreen().map_err(|e| e.to_string())?;
    window.set_fullscreen(!on).map_err(|e| e.to_string())
}

async fn send_once(app: &AppHandle, account_id: &str, out: OutMail) -> Result<(), String> {
    let (cfg, pw) = creds(app, account_id)?;
    let app_clone = app.clone();
    run(move || {
        if cfg.is_cloud() {
            cloud::send_mail(&cfg, &pw, &out, &app_clone.state::<Store>())
        } else {
            mail::send_mail(&cfg, &pw, &out)
        }
    })
    .await
}

#[tauri::command]
async fn send_mail(app: AppHandle, account_id: String, out: OutMail) -> Result<(), String> {
    send_once(&app, &account_id, out).await
}

// ---------------------------------------------------------------- 离线待发箱 & 定时发送（Outbox）

#[tauri::command]
fn list_outbox(store: State<Store>) -> Result<Vec<OutboxEntry>, String> {
    store.list_outbox()
}

#[tauri::command]
fn enqueue_outbox(
    store: State<Store>,
    id: String,
    account_id: String,
    out: OutMail,
    last_error: String,
    send_at: Option<i64>,
) -> Result<OutboxEntry, String> {
    store.enqueue_outbox(&id, &account_id, &now(), send_at.unwrap_or(0), &out, &last_error)
}

#[tauri::command]
async fn retry_outbox(app: AppHandle, id: String) -> Result<(), String> {
    let entry = app.state::<Store>().get_outbox(&id)?.ok_or("待发邮件已不存在")?;
    match send_once(&app, &entry.account_id, entry.out).await {
        Ok(()) => app.state::<Store>().remove_outbox(&id),
        Err(e) => {
            let _ = app.state::<Store>().record_outbox_failure(&id, &e);
            Err(e)
        }
    }
}

#[tauri::command]
async fn flush_outbox(app: AppHandle) -> Result<FlushOutboxResult, String> {
    let items = app.state::<Store>().list_due_outbox(now_ms())?;
    let mut sent = 0;
    let mut failed = 0;
    for entry in items {
        match send_once(&app, &entry.account_id, entry.out).await {
            Ok(()) => {
                let _ = app.state::<Store>().remove_outbox(&entry.id);
                sent += 1;
            }
            Err(e) => {
                let _ = app.state::<Store>().record_outbox_failure(&entry.id, &e);
                failed += 1;
            }
        }
    }
    Ok(FlushOutboxResult { sent, failed })
}

#[tauri::command]
fn remove_outbox(store: State<Store>, id: String) -> Result<(), String> {
    store.remove_outbox(&id)
}

/// 后台调度线程：每 10 秒同时扫描到期定时邮件与到期跟进提醒，应用最小化到托盘也能准点派发
fn start_outbox_scheduler(app: AppHandle) {
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_secs(10));
        let now = now_ms();
        // 1) 到期跟进提醒
        if let Ok(due_fus) = app.state::<Store>().trigger_due_follow_ups(now) {
            if !due_fus.is_empty() {
                let _ = app.emit("followups-due", &due_fus);
            }
        }
        // 2) 到期定时发送邮件
        let due = match app.state::<Store>().list_due_scheduled(now) {
            Ok(v) if !v.is_empty() => v,
            _ => continue,
        };
        let mut sent = 0u32;
        let mut failed = 0u32;
        for entry in due {
            let res = match creds(&app, &entry.account_id) {
                Ok((cfg, pw)) => {
                    if cfg.is_cloud() {
                        cloud::send_mail(&cfg, &pw, &entry.out, &app.state::<Store>())
                    } else {
                        mail::send_mail(&cfg, &pw, &entry.out)
                    }
                }
                Err(e) => Err(e),
            };
            match res {
                Ok(()) => {
                    let _ = app.state::<Store>().remove_outbox(&entry.id);
                    sent += 1;
                }
                Err(e) => {
                    let _ = app.state::<Store>().record_outbox_failure(&entry.id, &e);
                    failed += 1;
                }
            }
        }
        if sent > 0 || failed > 0 {
            let _ = app.emit("outbox-changed", serde_json::json!({ "sent": sent, "failed": failed }));
        }
    });
}

// ---------------------------------------------------------------- RFC 8058 一键退订 / 自定义标签 / 跟进提醒

static UNSUB_HTTP: LazyLock<ureq::Agent> = LazyLock::new(|| {
    ureq::Agent::config_builder()
        .timeout_connect(Some(Duration::from_secs(10)))
        .timeout_global(Some(Duration::from_secs(20)))
        .http_status_as_error(false)
        .max_redirects(0)
        .max_redirects_will_error(false)
        .tls_config(
            ureq::tls::TlsConfig::builder()
                .provider(ureq::tls::TlsProvider::NativeTls)
                .root_certs(ureq::tls::RootCerts::PlatformVerifier)
                .build(),
        )
        .build()
        .into()
});

#[tauri::command]
async fn unsubscribe_one_click(url: String) -> Result<String, String> {
    let valid = security::validate_one_click_url(&url)?;
    let target = valid.to_string();
    run(move || {
        let res = UNSUB_HTTP
            .post(&target)
            .header("Content-Type", "application/x-www-form-urlencoded")
            .send("List-Unsubscribe=One-Click")
            .map_err(|e| format!("退订请求失败：{e}"))?;
        let code = res.status().as_u16();
        if (200..300).contains(&code) {
            Ok("已向发件方发送一键退订请求".into())
        } else {
            Err(format!("发件方返回状态码 {code}，建议改用浏览器打开退订页面"))
        }
    })
    .await
}

#[tauri::command]
fn list_labels(store: State<Store>) -> Result<Vec<LabelItem>, String> {
    store.list_labels()
}

#[tauri::command]
fn upsert_label(store: State<Store>, id: String, name: String, color: String) -> Result<LabelItem, String> {
    store.upsert_label(&id, &name, &color)
}

#[tauri::command]
fn delete_label(store: State<Store>, id: String) -> Result<(), String> {
    store.delete_label(&id)
}

#[tauri::command]
fn set_mail_label(store: State<Store>, account_id: String, folder: String, uid: u32, label_id: String, on: bool) -> Result<(), String> {
    store.set_mail_label(&account_id, &folder, uid, &label_id, on)
}

#[tauri::command]
fn list_follow_ups(store: State<Store>) -> Result<Vec<FollowUpEntry>, String> {
    store.list_follow_ups()
}

#[tauri::command]
fn set_follow_up(
    store: State<Store>,
    account_id: String,
    message_id: String,
    folder: String,
    uid: u32,
    subject: String,
    peer: String,
    due_at: i64,
) -> Result<FollowUpEntry, String> {
    store.set_follow_up(&account_id, &message_id, &folder, uid, &subject, &peer, due_at)
}

#[tauri::command]
fn update_follow_up_status(store: State<Store>, account_id: String, message_id: String, status: String) -> Result<(), String> {
    store.update_follow_up_status(&account_id, &message_id, &status)
}

#[tauri::command]
fn remove_follow_up(store: State<Store>, account_id: String, message_id: String) -> Result<(), String> {
    store.remove_follow_up(&account_id, &message_id)
}

// ---------------------------------------------------------------- 本地自动分拣规则 & AI 摘要缓存

#[tauri::command]
fn load_rules(app: AppHandle) -> Result<Vec<MailRule>, String> {
    read_rules(&app)
}

#[tauri::command]
fn save_rules(app: AppHandle, rules: Vec<MailRule>) -> Result<(), String> {
    write_rules(&app, &rules)
}

/// 手动对指定账号（或全部账号）的本地收件箱存量邮件立即执行一次分拣规则
#[tauri::command]
async fn apply_rules_now(app: AppHandle, account_id: Option<String>) -> Result<RuleApplyResult, String> {
    let accounts = read_accounts(&app)?;
    let targets: Vec<String> = match account_id.filter(|s| !s.is_empty()) {
        Some(id) => vec![id],
        None => accounts.into_iter().map(|a| a.id).collect(),
    };
    let mut matched = 0u32;
    let mut affected = 0u32;
    for id in targets {
        let items = app.state::<Store>().load_folder_for_rules(&id, "inbox")?;
        let (m, a, _) = execute_rules(&app, &id, &items).await;
        matched += m;
        affected += a;
    }
    Ok(RuleApplyResult { matched, affected })
}

#[tauri::command]
fn get_ai_summary(store: State<Store>, account_id: String, folder: String, uid: u32) -> Result<Option<String>, String> {
    store.get_ai_summary(&account_id, &folder, uid)
}

#[tauri::command]
fn save_ai_summary(store: State<Store>, account_id: String, folder: String, uid: u32, summary: String) -> Result<(), String> {
    store.save_ai_summary(&account_id, &folder, uid, &summary)
}

// ---------------------------------------------------------------- 存储体检与维护

#[tauri::command]
fn storage_stats(store: State<Store>) -> Result<StorageStats, String> {
    store.storage_stats()
}

#[tauri::command]
async fn vacuum_cache(app: AppHandle) -> Result<StorageStats, String> {
    let app_clone = app.clone();
    run(move || app_clone.state::<Store>().vacuum()).await
}

// ---------------------------------------------------------------- 发件人 / 草稿 / 通讯录 / 翻译

#[tauri::command]
async fn list_senders(app: AppHandle, account_id: String) -> Result<Vec<String>, String> {
    let (cfg, pw) = creds(&app, &account_id)?;
    if !cfg.is_cloud() {
        return Ok(vec![cfg.address]);
    }
    run(move || cloud::senders(&cfg, &pw)).await
}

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

fn contacts_file(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(accounts_file(app)?.with_file_name("contacts.json"))
}

fn read_book(path: &std::path::Path) -> Result<Option<serde_json::Value>, String> {
    match fs::read_to_string(path) {
        Ok(text) => serde_json::from_str(&text).map(Some).map_err(|e| format!("文件内容损坏（{}）：{e}", path.display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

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

fn request_quit(app: &AppHandle) {
    app.state::<QuitAcked>().0.store(false, Ordering::Relaxed);
    let _ = app.emit("quit-request", ());
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(3));
        if !app.state::<QuitAcked>().0.load(Ordering::Relaxed) {
            app.state::<Store>().optimize_on_exit();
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
    app.state::<Store>().optimize_on_exit();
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
        .plugin(tauri_plugin_single_instance::init(|app, _, _| show_main(app)))
        .manage(Watchers::default())
        .manage(AccountCache::default())
        .manage(RulesCache::default())
        .manage(notice::Notices::default())
        .manage(CloseToTray(AtomicBool::new(true)))
        .manage(QuitAcked(AtomicBool::new(false)))
        .manage(Shown(AtomicBool::new(false)))
        .setup(|app| {
            let dir = app.path().app_data_dir()?;
            fs::create_dir_all(&dir)?;
            app.manage(Store::open(&dir.join("cache.db"))?);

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
            start_outbox_scheduler(handle);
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
            search_server,
            get_mail_body,
            get_mail_bodies,
            contact_body_tails,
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
            read_attachment_preview,
            download_attachment,
            open_attachment,
            get_autostart,
            set_autostart,
            toggle_fullscreen,
            window_action,
            send_mail,
            list_outbox,
            enqueue_outbox,
            retry_outbox,
            flush_outbox,
            remove_outbox,
            unsubscribe_one_click,
            list_labels,
            upsert_label,
            delete_label,
            set_mail_label,
            list_follow_ups,
            set_follow_up,
            update_follow_up_status,
            remove_follow_up,
            load_rules,
            save_rules,
            apply_rules_now,
            get_ai_summary,
            save_ai_summary,
            storage_stats,
            vacuum_cache,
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
        assert_eq!(web_url("https://example.com/a b\"c").unwrap(), "https://example.com/a%20b%22c");
        for bad in ["file:///C:/Windows/System32/calc.exe", "javascript:alert(1)", "ms-settings:", "C:\\a.exe", "calc.exe", ""] {
            assert!(web_url(bad).is_err(), "{bad}");
        }
    }
}
