//! Cloud Mail（github.com/maillab/cloud-mail）账号：没有 IMAP/SMTP，收发信都走它的 HTTP 接口。
//!
//! 服务端没有的东西在本机补：草稿和“标为未读”只存本机；没有回收站和垃圾箱，删除就是删除。

use crate::mail::{clean_html_to_text, AccountConfig, AttachmentItem, FolderSync, MailItem, OutMail};
use crate::store::Store;
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};
use tauri::Url;
use ureq::tls::{RootCerts, TlsConfig, TlsProvider};

const TOKEN_SERVICE: &str = "penguin-mail-token";
/// 列表接口每页上限
const PAGE: usize = 50;
/// 带正文时一页取少些，避免一次响应过大
const FULL_PAGE: usize = 25;
/// 一次改多少封：D1 一条语句最多 100 个参数
const ID_CHUNK: usize = 50;
const POLL: Duration = Duration::from_secs(20);
/// 后台同步时，隔多久才重新核对一遍已读、星标和删除。每次核对都要服务器统计全部邮件
const RECHECK: Duration = Duration::from_secs(5 * 60);
const ADDRESS_TTL: Duration = Duration::from_secs(10 * 60);
const MAX_BODY: u64 = 100 * 1024 * 1024;

/// 名下的一个邮箱地址
#[derive(Clone, Debug, PartialEq)]
struct Address {
    id: u64,
    email: String,
    name: String,
}

#[derive(Clone, Debug)]
struct Identity {
    user_id: u32,
    /// 登录用的地址排第一
    addresses: Vec<Address>,
    at: Instant,
}

/// 各账号的登录状态，按账号 id
#[derive(Default)]
struct State {
    tokens: HashMap<String, String>,
    /// 服务器明确拒绝过登录（如密码已改）：不再反复尝试，直到重新添加账号或重启
    rejected: HashMap<String, String>,
    identities: HashMap<String, Identity>,
    /// 上次完整核对的时间，按“账号|文件夹”
    checked: HashMap<String, Instant>,
}

static STATE: LazyLock<Mutex<State>> = LazyLock::new(Default::default);
/// 同时只登录一次：几个请求一起遇到 401 时，不能各自登录，否则会挤掉用户在别处的登录
static LOGIN: Mutex<()> = Mutex::new(());

/// 接口返回的错误。code 为 0 表示没连上或返回内容不对
struct Fail {
    code: i64,
    msg: String,
}

impl From<Fail> for String {
    fn from(f: Fail) -> String {
        f.msg
    }
}

/// 用户可能填带路径的网页地址（如 /login），只取协议和域名。公网必须 https
pub fn normalize(base: &str) -> Result<String, String> {
    let text = base.trim();
    let text = if text.contains("://") { text.to_string() } else { format!("https://{text}") };
    let url = crate::translate::parse_base(&text).map_err(|e| e.replace("接口", "服务器"))?;
    Ok(url.origin().ascii_serialization())
}

// ---------------------------------------------------------------- 请求与登录

/// 全局复用同一个 Agent，自动启用 HTTP/1.1 Keep-Alive 连接池与 TLS 会话复用
static HTTP: LazyLock<ureq::Agent> = LazyLock::new(|| {
    ureq::Agent::config_builder()
        .timeout_connect(Some(Duration::from_secs(15)))
        .timeout_global(Some(Duration::from_secs(120)))
        .http_status_as_error(false)
        // 不跟随跳转：密码和 token 只发给用户填写的服务器
        .max_redirects(0)
        .max_redirects_will_error(false)
        .tls_config(TlsConfig::builder().provider(TlsProvider::NativeTls).root_certs(RootCerts::PlatformVerifier).build())
        .build()
        .into()
});

fn agent() -> &'static ureq::Agent {
    &HTTP
}

fn net(e: ureq::Error) -> Fail {
    let msg = match e {
        ureq::Error::Timeout(_) => "Cloud Mail 服务器没有及时响应，请稍后重试".to_string(),
        e => format!("连接 Cloud Mail 服务器失败：{e}"),
    };
    Fail { code: 0, msg }
}

fn raw(base: &str, method: &str, path: &str, query: &[(&str, String)], body: Option<&Value>, token: Option<&str>) -> Result<Value, Fail> {
    let mut url = Url::parse(&format!("{base}/api{path}")).map_err(|_| Fail { code: 0, msg: "服务器地址不正确".into() })?;
    if !query.is_empty() {
        url.query_pairs_mut().extend_pairs(query);
    }
    let mut req = ureq::http::Request::builder().method(method).uri(url.as_str()).header("Accept-Language", "zh");
    if let Some(t) = token {
        // 这个服务不认 “Bearer ” 前缀
        req = req.header("Authorization", t);
    }
    let bad = |e: ureq::http::Error| Fail { code: 0, msg: e.to_string() };
    let agent = agent();
    let mut res = match body {
        Some(b) => agent.run(req.header("Content-Type", "application/json").body(b.to_string()).map_err(bad)?),
        None => agent.run(req.body(()).map_err(bad)?),
    }
    .map_err(net)?;
    let status = res.status().as_u16();
    let text = res.body_mut().with_config().limit(MAX_BODY).read_to_string().map_err(net)?;
    let v: Value = serde_json::from_str(&text).unwrap_or_default();
    // HTTP 状态基本总是 200，成败看返回体里的 code
    match v["code"].as_i64() {
        Some(200) => Ok(v["data"].clone()),
        Some(code) => {
            let msg = v["message"].as_str().filter(|m| !m.is_empty()).unwrap_or("服务器拒绝了请求").replace("<br/>", " ");
            Err(Fail { code, msg })
        }
        None => Err(Fail { code: 0, msg: format!("服务器返回了无法识别的内容（HTTP {status}），请检查服务器地址") }),
    }
}

fn token_entry(address: &str) -> Option<keyring::Entry> {
    keyring::Entry::new(TOKEN_SERVICE, address).ok()
}

fn login(cfg: &AccountConfig, password: &str) -> Result<String, String> {
    if let Some(why) = STATE.lock().unwrap().rejected.get(&cfg.id) {
        return Err(why.clone());
    }
    let body = json!({ "email": cfg.address, "password": password });
    let data = raw(&cfg.api_base, "POST", "/login", &[], Some(&body), None).map_err(|f| {
        let msg = format!("登录失败：{}", f.msg);
        // 0 是网络问题，5xx 里只有 501 是业务错误（密码不对、账号被封等）
        if matches!(f.code, 401 | 403 | 501) {
            STATE.lock().unwrap().rejected.insert(cfg.id.clone(), msg.clone());
        }
        msg
    })?;
    let token = data["token"].as_str().filter(|t| !t.is_empty()).ok_or("登录失败：服务器没有返回登录凭证")?.to_string();
    // 存下来下次启动接着用：每次启动都重新登录，会把用户在网页等处的登录挤掉
    if let Some(e) = token_entry(&cfg.address) {
        let _ = e.set_password(&token);
    }
    STATE.lock().unwrap().tokens.insert(cfg.id.clone(), token.clone());
    Ok(token)
}

/// 取可用的 token；`stale` 是刚被服务器判为失效的那个
fn token(cfg: &AccountConfig, password: &str, stale: Option<&str>) -> Result<String, String> {
    let _one = LOGIN.lock().unwrap_or_else(|e| e.into_inner());
    let usable = |t: &String| Some(t.as_str()) != stale;
    if let Some(t) = STATE.lock().unwrap().tokens.get(&cfg.id).cloned().filter(usable) {
        return Ok(t);
    }
    if let Some(t) = token_entry(&cfg.address).and_then(|e| e.get_password().ok()).filter(usable) {
        STATE.lock().unwrap().tokens.insert(cfg.id.clone(), t.clone());
        return Ok(t);
    }
    login(cfg, password)
}

fn call(cfg: &AccountConfig, password: &str, method: &str, path: &str, query: &[(&str, String)], body: Option<&Value>) -> Result<Value, String> {
    let t = token(cfg, password, None)?;
    match raw(&cfg.api_base, method, path, query, body, Some(&t)) {
        Err(f) if f.code == 401 => {
            let t = token(cfg, password, Some(&t))?;
            Ok(raw(&cfg.api_base, method, path, query, body, Some(&t))?)
        }
        r => Ok(r?),
    }
}

fn forget(id: &str) -> Option<String> {
    let mut s = STATE.lock().unwrap();
    s.rejected.remove(id);
    s.identities.remove(id);
    s.checked.retain(|k, _| k.rsplit_once('|').is_none_or(|(a, _)| a != id));
    s.tokens.remove(id)
}

/// 添加账号时验证：登录并读到自己的地址
pub fn test_connection(cfg: &AccountConfig, password: &str) -> Result<(), String> {
    forget(&cfg.id);
    login(cfg, password)?;
    identity(cfg, password).map(|_| ())
}

/// 移除账号：清掉本机凭证，并让服务器上的这次登录失效
pub fn sign_out(cfg: &AccountConfig) {
    let entry = token_entry(&cfg.address);
    let t = forget(&cfg.id).or_else(|| entry.as_ref()?.get_password().ok());
    if let Some(e) = entry {
        let _ = e.delete_credential();
    }
    if let Some(t) = t {
        let base = cfg.api_base.clone();
        std::thread::spawn(move || raw(&base, "DELETE", "/logout", &[], None, Some(&t)).is_ok());
    }
}

fn address(v: &Value) -> Option<Address> {
    Some(Address { id: v["accountId"].as_u64()?, email: v["email"].as_str()?.to_string(), name: v["name"].as_str().unwrap_or("").to_string() })
}

fn identity(cfg: &AccountConfig, password: &str) -> Result<Identity, String> {
    if let Some(i) = STATE.lock().unwrap().identities.get(&cfg.id).filter(|i| i.at.elapsed() < ADDRESS_TTL) {
        return Ok(i.clone());
    }
    let me = call(cfg, password, "GET", "/my/loginUserInfo", &[], None)?;
    let main = address(&me["account"]).ok_or("服务器没有返回邮箱地址")?;
    // 有的角色没有查看地址列表的权限，那就只用登录的地址
    let rest = call(cfg, password, "GET", "/account/list", &[("size", "30".into())], None).unwrap_or_default();
    let mut addresses = vec![main];
    for a in rest.as_array().into_iter().flatten().filter_map(address) {
        if a.id != addresses[0].id {
            addresses.push(a);
        }
    }
    let i = Identity { user_id: me["userId"].as_u64().unwrap_or(0) as u32, addresses, at: Instant::now() };
    STATE.lock().unwrap().identities.insert(cfg.id.clone(), i.clone());
    Ok(i)
}

/// 可以用来发信的地址
pub fn senders(cfg: &AccountConfig, password: &str) -> Result<Vec<String>, String> {
    Ok(identity(cfg, password)?.addresses.into_iter().map(|a| a.email).collect())
}

// ---------------------------------------------------------------- 收信

fn text<'a>(v: &'a Value, key: &str) -> &'a str {
    v[key].as_str().unwrap_or("")
}

/// recipient、cc 是 JSON 字符串：[{"address","name"}]，群组地址再嵌一层 group
fn addresses(json: &str) -> String {
    fn walk(v: &Value, out: &mut Vec<String>) {
        for a in v.as_array().into_iter().flatten() {
            if let Some(s) = a["address"].as_str().filter(|s| !s.is_empty()) {
                out.push(s.to_string());
            }
            walk(&a["group"], out);
        }
    }
    let mut out = vec![];
    walk(&serde_json::from_str(json).unwrap_or_default(), &mut out);
    out.join(", ")
}

fn bare_id(id: &str) -> String {
    id.trim().trim_matches(['<', '>']).to_string()
}

fn id_of(v: &Value) -> Option<u32> {
    v["emailId"].as_u64().and_then(|n| u32::try_from(n).ok())
}

fn flags(v: &Value, folder: &str) -> (bool, bool) {
    // 自己发出的邮件在服务器上也记为未读，这里不算
    (folder == "inbox" && v["unread"].as_i64() == Some(0), v["isStar"].as_i64() == Some(1))
}

fn to_item(v: &Value, folder: &str, base: &str) -> Option<MailItem> {
    let content = text(v, "content");
    let mut references: Vec<String> = Vec::new();
    for id in text(v, "relation").split_whitespace().chain(text(v, "inReplyTo").split_whitespace()).map(bare_id) {
        if !id.is_empty() && !references.contains(&id) {
            references.push(id);
        }
    }
    // 发出的邮件没有 messageId，有的发信渠道会把它记在 resendEmailId 里
    let message_id = Some(text(v, "messageId")).filter(|s| !s.is_empty()).unwrap_or_else(|| Some(text(v, "resendEmailId")).filter(|s| s.contains('@')).unwrap_or(""));
    let body = Some(text(v, "text")).filter(|t| !t.trim().is_empty()).map(str::to_string).unwrap_or_else(|| clean_html_to_text(content));
    let from_address = text(v, "sendEmail").to_string();
    let (unread, starred) = flags(v, folder);
    let from_name = Some(text(v, "name")).filter(|n| !n.is_empty()).map(str::to_string).unwrap_or_else(|| from_address.clone());
    let html = Some(content).filter(|c| !c.trim().is_empty()).map(|c| c.replace("{{domain}}", &format!("{base}/")));
    let attachments: Vec<AttachmentItem> = v["attList"]
        .as_array()
        .into_iter()
        .flatten()
        // 已经显示在正文里的内嵌图片不再列为附件
        .filter(|a| text(a, "contentId").is_empty() || !content.contains(text(a, "key")))
        .map(|a| AttachmentItem {
            name: Some(text(a, "filename")).filter(|n| !n.is_empty()).unwrap_or("未命名附件").to_string(),
            size: a["size"].as_u64().unwrap_or(0) as usize,
            key: Some(text(a, "key").to_string()),
            section: None,
            encoding: None,
        })
        .collect();
    let security = if folder != "sent" && folder != "drafts" {
        let names: Vec<String> = attachments.iter().map(|a| a.name.clone()).collect();
        let sec = crate::security::analyze_mail("", &from_name, &from_address, html.as_deref(), &names);
        if sec.verdict != "safe" { Some(sec) } else { None }
    } else {
        None
    };
    let allow_html_unsub = folder != "sent" && folder != "drafts" && security.as_ref().is_none_or(|s| s.verdict != "dangerous");
    let unsubscribe = crate::security::merge_unsubscribe(
        crate::security::UnsubscribeInfo::default(),
        html.as_deref(),
        allow_html_unsub,
    );
    Some(MailItem {
        account: String::new(),
        uid: id_of(v)?,
        folder: folder.to_string(),
        message_id: bare_id(message_id),
        references,
        from_name,
        from_address,
        to: addresses(text(v, "recipient")),
        cc: addresses(text(v, "cc")),
        delivered_to: if folder == "inbox" { text(v, "toEmail").to_string() } else { String::new() },
        subject: Some(text(v, "subject")).filter(|s| !s.is_empty()).unwrap_or("（无主题）").to_string(),
        preview: body.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(80).collect(),
        body,
        // 正文里的内嵌图片存成 {{domain}}attachments/xxx
        html,
        // createTime 是不带时区标记的 UTC
        date: Some(text(v, "createTime")).filter(|t| !t.is_empty()).map(|t| format!("{}Z", t.replace(' ', "T"))).unwrap_or_default(),
        unread,
        starred,
        attachments,
        security,
        unsubscribe,
    })
}

/// 从新到旧的一页；cursor 为 0 时从最新的开始，否则只要比它更早的
fn page(cfg: &AccountConfig, pw: &str, main: u64, folder: &str, cursor: u32, size: usize, full: bool) -> Result<(Vec<Value>, u32), String> {
    let query = [
        ("accountId", main.to_string()),
        ("allReceive", "1".into()),
        ("type", if folder == "sent" { "1" } else { "0" }.into()),
        ("timeSort", "0".into()),
        ("full", (full as u8).to_string()),
        ("size", size.to_string()),
        ("emailId", cursor.to_string()),
    ];
    let mut data = call(cfg, pw, "GET", "/email/list", &query, None)?;
    let total = data["total"].as_u64().unwrap_or(0) as u32;
    match data["list"].take() {
        Value::Array(list) => Ok((list, total)),
        _ => Err("服务器返回的邮件列表格式不对，可能是版本不兼容".into()),
    }
}

/// 与 IMAP 同步一样：先取最近 `limit` 封的编号和标记，再下载本地没有的正文
pub fn sync_folder(cfg: &AccountConfig, pw: &str, folder: &str, limit: u32, validity: Option<u32>, known: &HashSet<u32>) -> Result<FolderSync, String> {
    let me = identity(cfg, pw)?;
    let main = me.addresses[0].id;
    let mut out = FolderSync {
        uidvalidity: me.user_id,
        total: 0,
        uidnext: 0,
        highest_modseq: 0,
        flag_deltas_only: false,
        window: vec![],
        fresh: vec![],
    };
    let mut cursor = 0;
    while out.window.len() < limit as usize {
        let size = PAGE.min(limit as usize - out.window.len());
        let (list, total) = page(cfg, pw, main, folder, cursor, size, false)?;
        out.total = total;
        for m in &list {
            let Some(id) = id_of(m) else { continue };
            let (unread, starred) = flags(m, folder);
            out.window.push((id, unread, starred));
            cursor = id;
        }
        if list.len() < size {
            break;
        }
    }

    // 没有按编号批量取正文的接口，只能从某一封往前翻：每页正好盖住接下来缺的几封
    let reuse = validity == Some(me.user_id);
    let mut missing: Vec<u32> = out.window.iter().map(|w| w.0).filter(|id| !(reuse && known.contains(id))).collect();
    while let Some(&first) = missing.first() {
        let last = missing[missing.len().min(FULL_PAGE) - 1];
        let span = out.window.iter().filter(|w| w.0 <= first && w.0 >= last).count().clamp(1, FULL_PAGE);
        let (list, _) = page(cfg, pw, main, folder, first + 1, span, true)?;
        let Some(lowest) = list.iter().filter_map(id_of).min() else { break };
        out.fresh.extend(list.iter().filter(|m| id_of(m).is_some_and(|id| missing.contains(&id))).filter_map(|m| to_item(m, folder, &cfg.api_base)));
        missing.retain(|id| *id < lowest);
    }
    STATE.lock().unwrap().checked.insert(format!("{}|{folder}", cfg.id), Instant::now());
    Ok(out)
}

/// 后台定时同步时先问一句有没有新邮件；没有、且不久前刚完整核对过，就不必再查一遍
pub fn unchanged(cfg: &AccountConfig, pw: &str, folder: &str, newest: u32) -> Result<bool, String> {
    let recent = STATE.lock().unwrap().checked.get(&format!("{}|{folder}", cfg.id)).is_some_and(|t| t.elapsed() < RECHECK);
    Ok(recent && (folder != "inbox" || newer(cfg, pw, newest)?.is_none()))
}

/// 比 `last` 更新的收件里最大的编号
fn newer(cfg: &AccountConfig, pw: &str, last: u32) -> Result<Option<u32>, String> {
    let main = identity(cfg, pw)?.addresses[0].id;
    let query = [("accountId", main.to_string()), ("allReceive", "1".into()), ("emailId", last.to_string())];
    let list = call(cfg, pw, "GET", "/email/latest", &query, None)?;
    Ok(list.as_array().into_iter().flatten().filter_map(id_of).max())
}

/// 服务器没有推送，定时查新邮件。出错返回 Err，由调用方稍后重试
pub fn watch_inbox(cfg: &AccountConfig, pw: &str, stop: &AtomicBool, newest: u32, on_change: impl Fn()) -> Result<(), String> {
    let mut last = newest;
    loop {
        for _ in 0..POLL.as_secs() {
            if stop.load(Ordering::Relaxed) {
                return Ok(());
            }
            std::thread::sleep(Duration::from_secs(1));
        }
        if let Some(id) = newer(cfg, pw, last)? {
            last = id;
            on_change();
        }
    }
}

/// 附件地址不需要登录，但只在这里拼，不显示给用户
fn download(cfg: &AccountConfig, key: &str) -> Result<Vec<u8>, String> {
    let mut url = Url::parse(&cfg.api_base).map_err(|_| "服务器地址不正确")?;
    url.set_path(key);
    let mut res = agent().get(url.as_str()).call().map_err(net)?;
    if res.status().as_u16() != 200 {
        return Err(format!("下载附件失败（HTTP {}），文件可能已被删除", res.status().as_u16()));
    }
    // 文件不存在时，前端托管可能回一个网页；真正的附件都在 attachments/ 下并带这个头
    if !res.headers().contains_key("content-disposition") {
        return Err("附件在服务器上已经不存在".into());
    }
    Ok(res.body_mut().with_config().limit(MAX_BODY).read_to_vec().map_err(net)?)
}

pub fn fetch_attachment(cfg: &AccountConfig, mail: &MailItem, index: usize) -> Result<Vec<u8>, String> {
    let key = mail.attachments.get(index).and_then(|a| a.key.as_deref()).ok_or("附件不存在")?;
    download(cfg, key)
}

// ---------------------------------------------------------------- 标记、删除、发信

fn join(ids: &[u32]) -> String {
    ids.iter().map(u32::to_string).collect::<Vec<_>>().join(",")
}

/// 标为已读、加减星标。服务器没有“标为未读”，由调用方记在本机
pub fn set_flag(cfg: &AccountConfig, pw: &str, ids: &[u32], flag: &str, on: bool) -> Result<(), String> {
    match (flag, on) {
        ("seen", true) => {
            for chunk in ids.chunks(ID_CHUNK) {
                call(cfg, pw, "PUT", "/email/read", &[], Some(&json!({ "emailIds": chunk })))?;
            }
        }
        ("flagged", true) => {
            for id in ids {
                call(cfg, pw, "POST", "/star/add", &[], Some(&json!({ "emailId": id })))?;
            }
        }
        ("flagged", false) => {
            for id in ids {
                call(cfg, pw, "DELETE", "/star/cancel", &[("emailId", id.to_string())], None)?;
            }
        }
        _ => return Err(format!("不支持的标记：{flag}")),
    }
    Ok(())
}

pub fn delete_mails(cfg: &AccountConfig, pw: &str, ids: &[u32]) -> Result<(), String> {
    for chunk in ids.chunks(ID_CHUNK) {
        call(cfg, pw, "DELETE", "/email/delete", &[("emailIds", join(chunk))], None)?;
    }
    Ok(())
}

fn mime(name: &str) -> &'static str {
    crate::mail::mime_for_filename(name)
}

fn escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

pub fn send_mail(cfg: &AccountConfig, pw: &str, out: &OutMail, store: &Store) -> Result<(), String> {
    let list = |s: &str, what: &str| -> Result<Vec<String>, String> {
        Ok(crate::mail::parse_mailboxes(s, what)?.into_iter().map(|m| m.email.to_string()).collect())
    };
    let (to, cc, bcc) = (list(&out.to, "收件人")?, list(&out.cc, "抄送")?, list(&out.bcc, "密送")?);
    if to.is_empty() {
        return Err("请填写收件人（Cloud Mail 不支持只填抄送或密送）".into());
    }
    let me = identity(cfg, pw)?;
    let want = out.from.as_deref().unwrap_or(&cfg.address);
    let from = me.addresses.iter().find(|a| a.email.eq_ignore_ascii_case(want)).ok_or_else(|| format!("{want} 不在这个账号下，请换一个发件地址"))?;

    let mut attachments: Vec<Value> =
        out.attachments.iter().map(|a| json!({ "filename": a.name, "type": mime(&a.name), "content": a.data })).collect();
    if let Some(f) = &out.forward {
        let original = store.get(&cfg.id, &f.folder, f.uid)?.ok_or("要转发的原邮件已不在本机，请刷新后重试")?;
        for (i, a) in original.attachments.iter().enumerate() {
            let data = fetch_attachment(cfg, &original, i)?;
            attachments.push(json!({ "filename": a.name, "type": mime(&a.name), "content": B64.encode(data) }));
        }
    }
    if attachments.len() > 10 {
        return Err("Cloud Mail 一封邮件最多带 10 个附件".into());
    }

    let mut body = json!({
        "accountId": from.id,
        "receiveEmail": to,
        "ccEmail": cc,
        "bccEmail": bcc,
        "subject": out.subject,
        "text": out.text,
        "content": out.html.clone().unwrap_or_else(|| format!("<div>{}</div>", escape(&out.text).replace("\r\n", "<br>").replace('\n', "<br>"))),
        "attachments": attachments,
    });
    if !from.name.is_empty() {
        body["name"] = json!(from.name);
    }
    // 服务器按原邮件的编号写回复头，对方那边才能归到同一个会话
    if let Some(uid) = out.in_reply_to.as_deref().map(bare_id).filter(|id| !id.is_empty()).and_then(|id| store.find_received(&cfg.id, &id)) {
        body["sendType"] = json!("reply");
        body["emailId"] = json!(uid);
    }
    call(cfg, pw, "POST", "/email/send", &[], Some(&body)).map(|_| ()).map_err(|e| {
        let maybe = if e.contains("没有及时响应") { "。邮件可能已经发出，重发前请先看一下“已发送”" } else { "" };
        format!("发送失败：{e}{maybe}")
    })?;
    if let Some(id) = &out.draft_id {
        let _ = store.discard_draft(&cfg.id, id);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn server_address_is_reduced_to_origin() {
        assert_eq!(normalize(" mail.example.com ").unwrap(), "https://mail.example.com");
        assert_eq!(normalize("https://mail.example.com/login").unwrap(), "https://mail.example.com");
        assert_eq!(normalize("http://127.0.0.1:8787/api/").unwrap(), "http://127.0.0.1:8787");
        for bad in ["http://mail.example.com", "", "ftp://a.com", "https://u:p@a.com"] {
            assert!(normalize(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn received_mail_is_converted() {
        let v = json!({
            "emailId": 7, "sendEmail": "a@x.com", "name": "", "subject": null, "toEmail": "me@y.com",
            "recipient": "[{\"address\":\"me@y.com\",\"name\":\"\"},{\"name\":\"组\",\"group\":[{\"address\":\"b@y.com\"}]}]",
            "cc": "[]", "text": "", "content": "<p>你好</p><img src=\"{{domain}}attachments/pic.png\">",
            "messageId": "<c@x>", "relation": "<a@x> <b@x>", "inReplyTo": "<b@x>",
            "unread": 0, "isStar": 1, "createTime": "2026-12-22 01:02:03",
            "attList": [
                { "key": "attachments/pic.png", "filename": "pic.png", "size": 3, "contentId": "<p>" },
                { "key": "attachments/r.pdf", "filename": "报表.pdf", "size": 9, "contentId": null }
            ]
        });
        let m = to_item(&v, "inbox", "https://mail.y.com").unwrap();
        assert_eq!((m.uid, m.unread, m.starred), (7, true, true));
        assert_eq!((m.from_name.as_str(), m.subject.as_str()), ("a@x.com", "（无主题）"));
        assert_eq!((m.to.as_str(), m.cc.as_str(), m.delivered_to.as_str()), ("me@y.com, b@y.com", "", "me@y.com"));
        assert_eq!((m.message_id.as_str(), m.references), ("c@x", vec!["a@x".to_string(), "b@x".into()]));
        assert_eq!(m.date, "2026-12-22T01:02:03Z");
        assert!(m.body.contains("你好") && m.preview.contains("你好"));
        assert!(m.html.unwrap().contains("https://mail.y.com/attachments/pic.png"));
        // 正文里的内嵌图片不算附件
        assert_eq!(m.attachments.iter().map(|a| a.name.as_str()).collect::<Vec<_>>(), ["报表.pdf"]);
        // 自己发出的不算未读
        assert!(!to_item(&v, "sent", "").unwrap().unread);
    }

    /// 对着本地运行的真实服务端跑一遍。需要先起服务并设置：
    /// CLOUD_MAIL_URL、CLOUD_MAIL_USER、CLOUD_MAIL_PASS，对方账号 CLOUD_MAIL_PEER（同密码）
    #[test]
    #[ignore]
    fn live_cloud_server() {
        let env = |k: &str| std::env::var(k).unwrap_or_else(|_| panic!("缺少 {k}"));
        let base = normalize(&env("CLOUD_MAIL_URL")).unwrap();
        let pw = env("CLOUD_MAIL_PASS");
        let account = |address: String| AccountConfig {
            id: address.clone(), name: "Cloud".into(), address, kind: "cloud".into(), api_base: base.clone(),
            imap_host: String::new(), imap_port: 0, smtp_host: String::new(), smtp_port: 0, save_sent_copy: false,
        };
        let (me, peer) = (account(env("CLOUD_MAIL_USER")), account(env("CLOUD_MAIL_PEER")));
        let path = std::env::temp_dir().join(format!("penguin-cloud-{}.db", std::process::id()));
        let _ = std::fs::remove_file(&path);
        let store = Store::open(&path).unwrap();
        let sync = |c: &AccountConfig, folder: &str, limit: u32| {
            let (v, known) = store.known(&c.id, folder).unwrap();
            let s = sync_folder(c, &pw, folder, limit, v, &known).unwrap();
            store.apply_sync(&c.id, folder, &s).unwrap();
            s
        };
        let out = |to: &str, subject: &str| OutMail {
            to: to.into(), cc: String::new(), bcc: String::new(), subject: subject.into(), text: "正文第一行\n第二行 <b>".into(),
            html: None, attachments: vec![], in_reply_to: None, references: vec![], forward: None, draft_id: None, from: None,
        };

        assert!(test_connection(&me, "wrong-password").unwrap_err().contains("登录失败"));
        test_connection(&me, &pw).unwrap();
        test_connection(&peer, &pw).unwrap();
        println!("地址：{:?}", senders(&me, &pw).unwrap());

        // 发 60 封给对方，超过一页
        for i in 0..60 {
            send_mail(&me, &pw, &out(&peer.address, &format!("第 {i} 封")), &store).unwrap();
        }
        let mut m = out(&peer.address, "带附件和图片");
        m.html = Some("<p>看图</p><img src=\"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==\">".into());
        m.attachments = vec![crate::mail::OutAttachment { name: "报表 1.txt".into(), data: B64.encode("附件内容") }];
        send_mail(&me, &pw, &m, &store).unwrap();

        let s = sync(&peer, "inbox", 55);
        assert_eq!((s.window.len(), s.fresh.len()), (55, 55));
        assert!(s.total >= 61 && store.has_more(&peer.id, "inbox"));
        let s = sync(&peer, "inbox", 55);
        assert!(s.fresh.is_empty(), "第二次不应再下载正文");
        assert!(unchanged(&peer, &pw, "inbox", s.window[0].0).unwrap());
        assert!(!unchanged(&peer, &pw, "inbox", s.window[1].0).unwrap());
        let s = sync(&peer, "inbox", 200);
        assert_eq!(s.fresh.len() as u32, s.total - 55, "只补下更早的");

        let got = store.load_folder(&peer.id, "inbox").unwrap().remove(0);
        assert_eq!((got.subject.as_str(), got.unread, got.delivered_to.as_str()), ("带附件和图片", true, peer.address.as_str()));
        let html = store.get_body(&peer.id, "inbox", got.uid).unwrap().unwrap().html.clone().unwrap();
        assert!(html.contains(&format!("{base}/attachments/")), "{html}");
        assert_eq!(got.attachments.len(), 1, "{:?}", got.attachments);
        let got_full = store.get(&peer.id, "inbox", got.uid).unwrap().unwrap();
        assert_eq!(fetch_attachment(&peer, &got_full, 0).unwrap(), "附件内容".as_bytes());
        let mut gone = got_full.clone();
        gone.attachments[0].key = Some("attachments/none.txt".into());
        assert!(fetch_attachment(&peer, &gone, 0).is_err());
        let plain = store.load_folder(&peer.id, "inbox").unwrap().remove(1);
        let plain_html = store.get_body(&peer.id, "inbox", plain.uid).unwrap().unwrap().html.unwrap();
        assert!(plain_html.contains("第二行 &lt;b&gt;"));

        // 标记与批量（超过 D1 单条语句的参数上限）
        let ids: Vec<u32> = s.window.iter().map(|w| w.0).collect();
        set_flag(&peer, &pw, &ids, "seen", true).unwrap();
        set_flag(&peer, &pw, &ids[..2], "flagged", true).unwrap();
        set_flag(&peer, &pw, &ids[1..2], "flagged", false).unwrap();
        let s = sync(&peer, "inbox", 200);
        assert!(s.window.iter().all(|w| !w.1));
        assert_eq!(s.window.iter().filter(|w| w.2).map(|w| w.0).collect::<Vec<_>>(), [ids[0]]);

        // 转发带上原附件
        let mut f = out(&me.address, "Fwd: 带附件和图片");
        f.forward = Some(crate::mail::ForwardRef { folder: "inbox".into(), uid: got.uid });
        send_mail(&peer, &pw, &f, &store).unwrap();
        sync(&me, "inbox", 100);
        assert_eq!(store.load_folder(&me.id, "inbox").unwrap()[0].attachments[0].name, "报表 1.txt");
        let sent = sync(&peer, "sent", 100);
        assert!(!sent.window[0].1, "已发送不算未读");

        // 外部来信（经 wrangler 的本地收信入口）：内嵌图片、中文附件名、会话关系
        let raw_mail = "From: =?utf-8?B?5byg5LiJ?= <zhang@outside.com>\r\nTo: alias@example.com\r\nSubject: =?utf-8?B?5aSW6YOo5p2l5L+h?=\r\nMessage-ID: <ext-1@outside.com>\r\nReferences: <ext-0@outside.com>\r\nDate: Tue, 22 Dec 2026 01:02:03 +0000\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=B\r\n\r\n--B\r\nContent-Type: multipart/related; boundary=R\r\n\r\n--R\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<p>你好</p><img src=\"cid:pic1\">\r\n--R\r\nContent-Type: image/png\r\nContent-ID: <pic1>\r\nContent-Disposition: inline; filename=pic.png\r\nContent-Transfer-Encoding: base64\r\n\r\niVBORw0KGgo=\r\n--R--\r\n--B\r\nContent-Type: application/pdf\r\nContent-Disposition: attachment; filename*=UTF-8''%E6%8A%A5%E8%A1%A8.pdf\r\nContent-Transfer-Encoding: base64\r\n\r\nJVBERg==\r\n--B--\r\n";
        let r = agent().post(format!("{base}/cdn-cgi/handler/email?from=zhang@outside.com&to=alias@example.com")).send(raw_mail).unwrap();
        assert_eq!(r.status().as_u16(), 200);
        sync(&me, "inbox", 100);
        let ext = store.load_folder(&me.id, "inbox").unwrap().remove(0);
        println!("{ext:#?}");
        assert_eq!((ext.from_name.as_str(), ext.subject.as_str(), ext.delivered_to.as_str()), ("张三", "外部来信", "alias@example.com"));
        assert_eq!((ext.message_id.as_str(), &ext.references), ("ext-1@outside.com", &vec!["ext-0@outside.com".to_string()]));
        let ext_body = store.get_body(&me.id, "inbox", ext.uid).unwrap().unwrap();
        assert!(ext_body.html.as_ref().unwrap().contains(&format!("{base}/attachments/")));
        assert_eq!(ext.attachments.iter().map(|a| a.name.as_str()).collect::<Vec<_>>(), ["报表.pdf"]);
        let ext_full = store.get(&me.id, "inbox", ext.uid).unwrap().unwrap();
        assert_eq!(fetch_attachment(&me, &ext_full, 0).unwrap(), b"%PDF");
        // 用别名地址回复，自己发出的那封要能归到同一个会话
        let mut re = out(&peer.address, "Re: 外部来信");
        re.in_reply_to = Some(ext.message_id.clone());
        re.from = Some("Alias@example.com".into());
        send_mail(&me, &pw, &re, &store).unwrap();
        sync(&me, "sent", 100);
        let sent = store.load_folder(&me.id, "sent").unwrap().remove(0);
        assert_eq!((sent.from_address.as_str(), sent.references), ("alias@example.com", vec!["ext-1@outside.com".to_string()]));
        re.from = Some("other@example.com".into());
        assert!(send_mail(&me, &pw, &re, &store).unwrap_err().contains("不在这个账号下"));

        // token 失效后自动重新登录
        STATE.lock().unwrap().tokens.insert(peer.id.clone(), "bad.token.x".into());
        assert!(!sync(&peer, "inbox", 10).window.is_empty());

        delete_mails(&peer, &pw, &ids).unwrap();
        let s = sync(&peer, "inbox", 200);
        assert!(!s.window.iter().any(|w| ids.contains(&w.0)));
        sign_out(&me);
        sign_out(&peer);
        std::thread::sleep(Duration::from_secs(1));
        drop(store);
        let _ = std::fs::remove_file(path);
    }
}
