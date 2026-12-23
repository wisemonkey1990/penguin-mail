use base64::{engine::general_purpose::STANDARD as B64, Engine};
use lettre::message::{header::ContentType, Attachment, Mailbox, MultiPart, SinglePart};
use lettre::transport::smtp::authentication::Credentials;
use lettre::{Message, SmtpTransport, Transport};
use mail_parser::{HeaderValue, MessageParser, MimeHeaders};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

const KEYRING_SERVICE: &str = "penguin-mail";

/// 账号配置（不含授权码，授权码存在系统凭据库）
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct AccountConfig {
    pub id: String,
    pub name: String,
    pub address: String,
    /// 空或 "imap"：IMAP/SMTP；"cloud"：Cloud Mail 的 HTTP 接口
    #[serde(default)]
    pub kind: String,
    /// Cloud Mail 服务器地址，如 https://mail.example.com
    #[serde(default)]
    pub api_base: String,
    #[serde(default)]
    pub imap_host: String,
    #[serde(default)]
    pub imap_port: u16,
    #[serde(default)]
    pub smtp_host: String,
    #[serde(default)]
    pub smtp_port: u16,
    /// 发信后是否由客户端把副本存进“已发送”（QQ/163/Gmail 等服务器会自动保存，不要重复）
    #[serde(default)]
    pub save_sent_copy: bool,
}

impl AccountConfig {
    pub fn is_cloud(&self) -> bool {
        self.kind == "cloud"
    }
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct AttachmentItem {
    pub name: String,
    pub size: usize,
    /// Cloud Mail 附件在服务器上的位置
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct MailItem {
    /// 所属账号 id；由缓存层在读取时填充
    #[serde(default)]
    pub account: String,
    pub uid: u32,
    pub folder: String,
    pub message_id: String,
    /// 所回复的邮件（References + In-Reply-To），用来归并会话
    #[serde(default)]
    pub references: Vec<String>,
    pub from_name: String,
    pub from_address: String,
    pub to: String,
    pub cc: String,
    /// 实际收到这封信的地址（Cloud Mail 一个账号可以有多个地址），回复时默认用它发
    #[serde(default)]
    pub delivered_to: String,
    pub subject: String,
    pub preview: String,
    pub body: String,
    pub html: Option<String>,
    pub date: String,
    pub unread: bool,
    pub starred: bool,
    pub attachments: Vec<AttachmentItem>,
}

/// 前端传来的待发送附件
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct OutAttachment {
    pub name: String,
    pub data: String, // base64
}

/// 转发时需要带上的原邮件附件
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct ForwardRef {
    pub folder: String,
    pub uid: u32,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct OutMail {
    pub to: String,
    pub cc: String,
    pub bcc: String,
    pub subject: String,
    pub text: String,
    pub html: Option<String>,
    pub attachments: Vec<OutAttachment>,
    pub in_reply_to: Option<String>,
    pub forward: Option<ForwardRef>,
    pub draft_id: Option<String>,
    /// 用账号下的哪个地址发（仅 Cloud Mail）
    #[serde(default)]
    pub from: Option<String>,
}

// ---------------------------------------------------------------- 授权码

pub fn save_password(address: &str, password: &str) -> Result<(), String> {
    keyring::Entry::new(KEYRING_SERVICE, address)
        .and_then(|e| e.set_password(password))
        .map_err(|e| format!("保存授权码失败：{e}"))
}

pub fn load_password(address: &str) -> Result<String, String> {
    keyring::Entry::new(KEYRING_SERVICE, address)
        .and_then(|e| e.get_password())
        .map_err(|e| format!("读取授权码失败：{e}"))
}

pub fn delete_password(address: &str) {
    if let Ok(e) = keyring::Entry::new(KEYRING_SERVICE, address) {
        let _ = e.delete_credential();
    }
}

// ---------------------------------------------------------------- 连接

type Session = imap::Session<native_tls::TlsStream<std::net::TcpStream>>;

fn imap_login(cfg: &AccountConfig, password: &str) -> Result<Session, String> {
    let tls = native_tls::TlsConnector::builder()
        .build()
        .map_err(|e| format!("TLS 初始化失败：{e}"))?;
    // 自己建立连接并设置超时：服务器没有响应时及时报错，而不是一直转圈
    let fail = |e: String| format!("无法连接 IMAP 服务器 {}：{e}", cfg.imap_host);
    let addrs = (cfg.imap_host.as_str(), cfg.imap_port).to_socket_addrs().map_err(|e| fail(e.to_string()))?;
    let mut last = "域名没有可用地址".to_string();
    let mut tcp = None;
    for a in addrs {
        match TcpStream::connect_timeout(&a, Duration::from_secs(15)) {
            Ok(s) => {
                tcp = Some(s);
                break;
            }
            Err(e) => last = e.to_string(),
        }
    }
    let tcp = tcp.ok_or_else(|| fail(last))?;
    let _ = tcp.set_read_timeout(Some(Duration::from_secs(60)));
    let _ = tcp.set_write_timeout(Some(Duration::from_secs(60)));
    let stream = tls.connect(&cfg.imap_host, tcp).map_err(|e| fail(e.to_string()))?;
    let mut client = imap::Client::new(stream);
    client.read_greeting().map_err(|e| fail(e.to_string()))?;
    client
        .login(&cfg.address, password)
        .map_err(|(e, _)| format!("登录失败，请检查授权码是否正确、是否已开启 IMAP 服务：{e}"))
}

fn smtp_transport(cfg: &AccountConfig, password: &str) -> Result<SmtpTransport, String> {
    let creds = Credentials::new(cfg.address.clone(), password.to_string());
    let builder = if cfg.smtp_port == 465 {
        SmtpTransport::relay(&cfg.smtp_host)
    } else {
        SmtpTransport::starttls_relay(&cfg.smtp_host)
    }
    .map_err(|e| format!("SMTP 配置错误：{e}"))?;
    Ok(builder.port(cfg.smtp_port).credentials(creds).build())
}

/// 测试 IMAP 与 SMTP 是否都能登录
pub fn test_connection(cfg: &AccountConfig, password: &str) -> Result<(), String> {
    let mut s = imap_login(cfg, password)?;
    let _ = s.logout();
    smtp_transport(cfg, password)?
        .test_connection()
        .map_err(|e| format!("SMTP 连接失败：{e}"))
        .and_then(|ok| if ok { Ok(()) } else { Err("SMTP 服务器拒绝连接".into()) })
}

// ---------------------------------------------------------------- 文件夹

/// 把前端的文件夹类型映射成服务器上的真实文件夹名（优先 SPECIAL-USE，其次常见名称）
fn resolve_folder<T: Read + Write>(s: &mut imap::Session<T>, kind: &str) -> Result<String, String> {
    let (attr, names): (&str, &[&str]) = match kind {
        "inbox" => return Ok("INBOX".into()),
        "sent" => ("Sent", &["sent messages", "sent items", "sent", "已发送"]),
        "drafts" => ("Drafts", &["drafts", "draft", "草稿"]),
        "junk" => ("Junk", &["junk", "spam", "垃圾"]),
        "trash" => ("Trash", &["deleted messages", "trash", "deleted items", "已删除"]),
        other => return Err(format!("未知文件夹：{other}")),
    };
    let list = s.list(None, Some("*")).map_err(|e| format!("读取文件夹失败：{e}"))?;
    let mut by_name = None;
    for n in list.iter() {
        if format!("{:?}", n.attributes()).contains(attr) {
            return Ok(n.name().to_string());
        }
        let lower = n.name().to_lowercase();
        if by_name.is_none() && names.iter().any(|k| lower.contains(k)) {
            by_name = Some(n.name().to_string());
        }
    }
    by_name.ok_or_else(|| format!("服务器上找不到“{kind}”对应的文件夹"))
}

// ---------------------------------------------------------------- 收信

fn parse_message(uid: u32, folder: &str, flags: &[imap::types::Flag], raw: &[u8]) -> Option<MailItem> {
    let msg = MessageParser::default().parse(raw)?;
    let (from_name, from_address) = msg
        .from()
        .and_then(|a| a.first())
        .map(|a| (a.name().unwrap_or("").to_string(), a.address().unwrap_or("").to_string()))
        .unwrap_or_default();
    let from_name = if from_name.is_empty() { from_address.clone() } else { from_name };
    let join = |a: Option<&mail_parser::Address>| {
        a.map(|a| a.iter().filter_map(|x| x.address()).collect::<Vec<_>>().join(", ")).unwrap_or_default()
    };
    let mut references: Vec<String> = Vec::new();
    for h in [msg.references(), msg.in_reply_to()] {
        match h {
            HeaderValue::Text(t) => references.push(t.to_string()),
            HeaderValue::TextList(l) => references.extend(l.iter().map(|t| t.to_string())),
            _ => {}
        }
    }
    references.dedup();
    let body = msg
        .body_text(0)
        .map(|c| c.to_string())
        .or_else(|| msg.body_html(0).map(|c| strip_tags(&c)))
        .unwrap_or_default();
    let preview: String = body.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(80).collect();
    Some(MailItem {
        account: String::new(),
        uid,
        folder: folder.to_string(),
        message_id: msg.message_id().unwrap_or("").to_string(),
        references,
        from_name,
        from_address,
        to: join(msg.to()),
        cc: join(msg.cc()),
        delivered_to: String::new(),
        subject: msg.subject().unwrap_or("（无主题）").to_string(),
        preview,
        body,
        html: msg.body_html(0).map(|c| c.to_string()),
        date: msg.date().map(|d| d.to_rfc3339()).unwrap_or_default(),
        unread: !flags.iter().any(|x| matches!(x, imap::types::Flag::Seen)),
        starred: flags.iter().any(|x| matches!(x, imap::types::Flag::Flagged)),
        attachments: msg
            .attachments()
            .map(|a| AttachmentItem {
                name: a.attachment_name().unwrap_or("未命名附件").to_string(),
                size: a.len(),
                key: None,
            })
            .collect(),
    })
}

/// 一次增量同步的结果
#[derive(Debug)]
pub struct FolderSync {
    pub uidvalidity: u32,
    /// 服务器上这个文件夹的邮件总数
    pub total: u32,
    /// 最近 `limit` 封的 (UID, 未读, 星标)
    pub window: Vec<(u32, bool, bool)>,
    /// 本地还没有、这次新下载的邮件
    pub fresh: Vec<MailItem>,
}

/// 增量同步：先只取最近 `limit` 封的 UID 和标记，再下载本地没有的正文。
/// UIDVALIDITY 变了说明旧 UID 全部作废，必须整体重新下载。
fn sync_in_session<T: Read + Write>(
    s: &mut imap::Session<T>,
    kind: &str,
    limit: u32,
    known_validity: Option<u32>,
    known: &HashSet<u32>,
) -> Result<FolderSync, String> {
    let name = resolve_folder(s, kind)?;
    let mailbox = s.select(&name).map_err(|e| format!("打开文件夹失败：{e}"))?;
    let total = mailbox.exists;
    let uidvalidity = mailbox.uid_validity.unwrap_or(0);
    let mut out = FolderSync { uidvalidity, total, window: vec![], fresh: vec![] };
    if total == 0 {
        return Ok(out);
    }
    let start = total.saturating_sub(limit) + 1;
    let heads = s.fetch(format!("{start}:{total}"), "(UID FLAGS)").map_err(|e| format!("读取邮件列表失败：{e}"))?;
    for f in heads.iter() {
        let Some(uid) = f.uid else { continue };
        let unread = !f.flags().iter().any(|x| matches!(x, imap::types::Flag::Seen));
        let starred = f.flags().iter().any(|x| matches!(x, imap::types::Flag::Flagged));
        out.window.push((uid, unread, starred));
    }
    let reuse = known_validity == Some(uidvalidity);
    let mut missing: Vec<u32> = out.window.iter().map(|w| w.0).filter(|u| !(reuse && known.contains(u))).collect();
    missing.sort_unstable_by(|a, b| b.cmp(a));
    // 分批下载，避免一条命令拉回几百兆
    for chunk in missing.chunks(20) {
        let fetches = s
            .uid_fetch(uid_set(chunk), "(UID FLAGS BODY.PEEK[])")
            .map_err(|e| format!("读取邮件失败：{e}"))?;
        for f in fetches.iter() {
            if let (Some(uid), Some(raw)) = (f.uid, f.body()) {
                out.fresh.extend(parse_message(uid, kind, f.flags(), raw));
            }
        }
    }
    Ok(out)
}

pub fn sync_folder(
    cfg: &AccountConfig,
    password: &str,
    kind: &str,
    limit: u32,
    known_validity: Option<u32>,
    known: &HashSet<u32>,
) -> Result<FolderSync, String> {
    let mut s = imap_login(cfg, password)?;
    let r = sync_in_session(&mut s, kind, limit, known_validity, known);
    let _ = s.logout();
    r
}

fn uid_set(uids: &[u32]) -> String {
    uids.iter().map(|u| u.to_string()).collect::<Vec<_>>().join(",")
}

/// 取出某封邮件的第 index 个附件内容
pub fn fetch_attachment(
    cfg: &AccountConfig,
    password: &str,
    kind: &str,
    uid: u32,
    index: usize,
) -> Result<(String, Vec<u8>), String> {
    let mut s = imap_login(cfg, password)?;
    let name = resolve_folder(&mut s, kind)?;
    s.select(&name).map_err(|e| format!("打开文件夹失败：{e}"))?;
    let fetches = s.uid_fetch(uid.to_string(), "BODY.PEEK[]").map_err(|e| format!("读取邮件失败：{e}"))?;
    let raw = fetches.iter().next().and_then(|f| f.body()).ok_or("邮件已不存在")?.to_vec();
    let _ = s.logout();
    let msg = MessageParser::default().parse(&raw).ok_or("邮件解析失败")?;
    let part = msg.attachments().nth(index).ok_or("附件不存在")?;
    Ok((part.attachment_name().unwrap_or("附件").to_string(), part.contents().to_vec()))
}

// ---------------------------------------------------------------- 标记 / 删除

/// 一条命令最多带多少个 UID（QQ 邮箱会拒绝过长的命令）
const UID_CHUNK: usize = 100;

/// 设置/取消标记：flag 取 "seen" 或 "flagged"
pub fn set_flag(cfg: &AccountConfig, password: &str, kind: &str, uids: &[u32], flag: &str, on: bool) -> Result<(), String> {
    let name = match flag {
        "seen" => "\\Seen",
        "flagged" => "\\Flagged",
        _ => return Err(format!("不支持的标记：{flag}")),
    };
    let mut s = imap_login(cfg, password)?;
    let folder = resolve_folder(&mut s, kind)?;
    s.select(&folder).map_err(|e| format!("打开文件夹失败：{e}"))?;
    let op = if on { format!("+FLAGS ({name})") } else { format!("-FLAGS ({name})") };
    for chunk in uids.chunks(UID_CHUNK) {
        s.uid_store(uid_set(chunk), &op).map_err(|e| format!("同步标记失败：{e}"))?;
    }
    let _ = s.logout();
    Ok(())
}

/// 把邮箱名写成 IMAP 引号字符串。
/// imap 库的 `copy` / `uid_copy` 不会自动加引号（`select`、`append`、`mv` 会），
/// 遇到带空格的文件夹名（如 QQ 邮箱的 “Deleted Messages”）就会发出 `UID COPY 1 Deleted Messages`，
/// 被服务器当成多余参数而报 BAD。
fn quote_mailbox(name: &str) -> String {
    format!("\"{}\"", name.replace('\\', "\\\\").replace('"', "\\\""))
}

fn has_capability<T: Read + Write>(s: &mut imap::Session<T>, cap: &str) -> bool {
    s.capabilities().map(|c| c.has_str(cap)).unwrap_or(false)
}

/// 清除指定 UID 的邮件。服务器支持 UIDPLUS 时只清这几封，
/// 否则退回普通 EXPUNGE（会连带清掉该文件夹里其他已标记删除的邮件）。
fn expunge_uids<T: Read + Write>(s: &mut imap::Session<T>, uid_set: &str) -> Result<(), String> {
    let r = if has_capability(s, "UIDPLUS") {
        s.uid_expunge(uid_set).map(|_| ())
    } else {
        s.expunge().map(|_| ())
    };
    r.map_err(|e| format!("清理文件夹失败（EXPUNGE）：{e}"))
}

/// 在已登录的会话里移动邮件；`to` 为 None 时永久删除。
/// 错误信息里带上具体命令，方便定位服务器兼容问题。
fn move_in_session<T: Read + Write>(
    s: &mut imap::Session<T>,
    kind: &str,
    to: Option<&str>,
    uids: &[u32],
) -> Result<(), String> {
    let from = resolve_folder(s, kind)?;
    let target = to.map(|k| resolve_folder(s, k)).transpose()?;
    s.select(&from).map_err(|e| format!("打开文件夹“{from}”失败：{e}"))?;

    for chunk in uids.chunks(UID_CHUNK) {
        let set = uid_set(chunk);
        if let Some(target) = &target {
            // 优先用 MOVE（RFC 6851）：原子操作，不留中间状态
            if has_capability(s, "MOVE") && s.uid_mv(&set, target).is_ok() {
                continue;
            }
            s.uid_copy(&set, quote_mailbox(target))
                .map_err(|e| format!("移动邮件失败（UID COPY {set} → {target}）：{e}"))?;
        }
        s.uid_store(&set, "+FLAGS (\\Deleted)")
            .map_err(|e| format!("标记删除失败（UID STORE {set}）：{e}"))?;
        expunge_uids(s, &set)?;
    }
    Ok(())
}

/// 删除：普通文件夹里移入“已删除”（可恢复），已经在“已删除”里的才永久删除
fn delete_target(kind: &str) -> Option<&'static str> {
    (kind != "trash").then_some("trash")
}

pub fn move_mails(cfg: &AccountConfig, password: &str, kind: &str, to: &str, uids: &[u32]) -> Result<(), String> {
    let mut s = imap_login(cfg, password)?;
    let r = move_in_session(&mut s, kind, Some(to), uids);
    let _ = s.logout();
    r
}

pub fn delete_mails(cfg: &AccountConfig, password: &str, kind: &str, uids: &[u32]) -> Result<(), String> {
    let mut s = imap_login(cfg, password)?;
    let r = move_in_session(&mut s, kind, delete_target(kind), uids);
    let _ = s.logout();
    r
}

// ---------------------------------------------------------------- 发信 / 草稿

pub fn draft_message_id(draft_id: &str) -> String {
    format!("<draft-{draft_id}@penguin-mail.local>")
}

/// 自己生成 Message-ID：发出的邮件和对方的回复才能归到同一个会话
fn new_message_id(address: &str) -> String {
    use std::hash::{BuildHasher, Hasher};
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_nanos();
    let random = std::collections::hash_map::RandomState::new().build_hasher().finish();
    let domain = address.rsplit('@').next().unwrap_or("localhost");
    format!("<{now:x}.{random:x}@{domain}>")
}

pub fn parse_mailboxes(list: &str, what: &str) -> Result<Vec<Mailbox>, String> {
    list.split([',', ';'])
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|a| a.parse::<Mailbox>().map_err(|e| format!("{what}地址无效（{a}）：{e}")))
        .collect()
}

fn octet() -> ContentType {
    ContentType::parse("application/octet-stream").unwrap()
}

/// 组装 MIME 邮件；`extra` 是转发时从原邮件取出的附件
fn build_message(
    cfg: &AccountConfig,
    out: &OutMail,
    extra: Vec<(String, Vec<u8>)>,
    message_id: Option<String>,
) -> Result<Message, String> {
    let from: Mailbox = cfg.address.parse().map_err(|e| format!("发件地址无效：{e}"))?;
    let mut b = Message::builder().from(from).subject(out.subject.clone());
    for m in parse_mailboxes(&out.to, "收件人")? {
        b = b.to(m);
    }
    for m in parse_mailboxes(&out.cc, "抄送")? {
        b = b.cc(m);
    }
    for m in parse_mailboxes(&out.bcc, "密送")? {
        b = b.bcc(m);
    }
    if let Some(id) = &out.in_reply_to {
        if !id.is_empty() {
            let id = if id.starts_with('<') { id.clone() } else { format!("<{id}>") };
            b = b.in_reply_to(id.clone()).references(id);
        }
    }
    if let Some(id) = message_id {
        b = b.message_id(Some(id));
    }

    let mut files: Vec<(String, Vec<u8>)> = Vec::new();
    for a in &out.attachments {
        let data = B64.decode(&a.data).map_err(|e| format!("附件 {} 解码失败：{e}", a.name))?;
        files.push((a.name.clone(), data));
    }
    files.extend(extra);

    let body: MultiPart = match &out.html {
        Some(h) => MultiPart::alternative_plain_html(out.text.clone(), h.clone()),
        None => MultiPart::mixed().singlepart(SinglePart::plain(out.text.clone())),
    };
    let msg = if files.is_empty() {
        b.multipart(body)
    } else {
        let mut mp = MultiPart::mixed().multipart(body);
        for (name, data) in files {
            mp = mp.singlepart(Attachment::new(name).body(data, octet()));
        }
        b.multipart(mp)
    };
    msg.map_err(|e| format!("构建邮件失败：{e}"))
}

/// 删除“草稿箱”里 Message-ID 对应的旧草稿
fn remove_draft<T: Read + Write>(s: &mut imap::Session<T>, drafts: &str, draft_id: &str) -> Result<(), String> {
    s.select(drafts).map_err(|e| format!("打开草稿箱失败：{e}"))?;
    let query = format!("HEADER Message-ID \"{}\"", draft_message_id(draft_id));
    let uids = s.uid_search(query).map_err(|e| format!("查找草稿失败：{e}"))?;
    if uids.is_empty() {
        return Ok(());
    }
    let set = uids.iter().map(|u| u.to_string()).collect::<Vec<_>>().join(",");
    s.uid_store(&set, "+FLAGS (\\Deleted)").map_err(|e| format!("删除旧草稿失败：{e}"))?;
    expunge_uids(s, &set)
}

pub fn send_mail(cfg: &AccountConfig, password: &str, out: &OutMail) -> Result<(), String> {
    if out.to.trim().is_empty() && out.cc.trim().is_empty() && out.bcc.trim().is_empty() {
        return Err("请填写收件人".into());
    }
    let mut extra = Vec::new();
    let needs_imap = out.forward.is_some() || out.draft_id.is_some() || cfg.save_sent_copy;
    let mut session = if needs_imap { Some(imap_login(cfg, password)?) } else { None };

    if let (Some(fw), Some(s)) = (&out.forward, session.as_mut()) {
        let name = resolve_folder(s, &fw.folder)?;
        s.select(&name).map_err(|e| format!("打开文件夹失败：{e}"))?;
        let fetches = s.uid_fetch(fw.uid.to_string(), "BODY.PEEK[]").map_err(|e| format!("读取原邮件失败：{e}"))?;
        if let Some(raw) = fetches.iter().next().and_then(|f| f.body()) {
            if let Some(msg) = MessageParser::default().parse(raw) {
                for a in msg.attachments() {
                    extra.push((a.attachment_name().unwrap_or("附件").to_string(), a.contents().to_vec()));
                }
            }
        }
    }

    let msg = build_message(cfg, out, extra, Some(new_message_id(&cfg.address)))?;
    smtp_transport(cfg, password)?.send(&msg).map_err(|e| format!("发送失败：{e}"))?;

    // 发送成功后的收尾失败不应让用户以为没发出去，所以这里忽略错误
    if let Some(s) = session.as_mut() {
        if cfg.save_sent_copy {
            if let Ok(sent) = resolve_folder(s, "sent") {
                let _ = s.append_with_flags(&sent, msg.formatted(), &[imap::types::Flag::Seen]);
            }
        }
        if let Some(id) = &out.draft_id {
            if let Ok(drafts) = resolve_folder(s, "drafts") {
                let _ = remove_draft(s, &drafts, id);
            }
        }
    }
    if let Some(mut s) = session {
        let _ = s.logout();
    }
    Ok(())
}

pub fn save_draft(cfg: &AccountConfig, password: &str, draft_id: &str, out: &OutMail) -> Result<(), String> {
    let mut out_copy_to = out.to.clone();
    if out_copy_to.trim().is_empty() {
        // 草稿允许没有收件人：用发件人占位，避免 MIME 构建失败
        out_copy_to = cfg.address.clone();
    }
    let draft = OutMail {
        to: out_copy_to,
        cc: out.cc.clone(),
        bcc: out.bcc.clone(),
        subject: out.subject.clone(),
        text: out.text.clone(),
        html: out.html.clone(),
        attachments: out
            .attachments
            .iter()
            .map(|a| OutAttachment { name: a.name.clone(), data: a.data.clone() })
            .collect(),
        in_reply_to: out.in_reply_to.clone(),
        forward: None,
        draft_id: None,
        from: None,
    };
    let msg = build_message(cfg, &draft, vec![], Some(draft_message_id(draft_id)))?;
    let mut s = imap_login(cfg, password)?;
    let drafts = resolve_folder(&mut s, "drafts")?;
    remove_draft(&mut s, &drafts, draft_id)?;
    s.append_with_flags(&drafts, msg.formatted(), &[imap::types::Flag::Draft, imap::types::Flag::Seen])
        .map_err(|e| format!("保存草稿失败：{e}"))?;
    let _ = s.logout();
    Ok(())
}

pub fn discard_draft(cfg: &AccountConfig, password: &str, draft_id: &str) -> Result<(), String> {
    let mut s = imap_login(cfg, password)?;
    let drafts = resolve_folder(&mut s, "drafts")?;
    remove_draft(&mut s, &drafts, draft_id)?;
    let _ = s.logout();
    Ok(())
}

// ---------------------------------------------------------------- IDLE 推送

/// 在收件箱上做 IDLE，服务器有变化（或 25 分钟超时）就调用 `on_change`。
/// 出错返回 Err，由调用方决定重连；`stop` 置位后在下一次唤醒时退出。
pub fn watch_inbox(
    cfg: &AccountConfig,
    password: &str,
    stop: &AtomicBool,
    on_change: impl Fn(),
) -> Result<(), String> {
    let mut s = imap_login(cfg, password)?;
    s.select("INBOX").map_err(|e| format!("打开收件箱失败：{e}"))?;
    loop {
        if stop.load(Ordering::Relaxed) {
            let _ = s.logout();
            return Ok(());
        }
        s.idle()
            .map_err(|e| format!("服务器不支持 IDLE：{e}"))?
            .wait_with_timeout(Duration::from_secs(25 * 60))
            .map_err(|e| format!("IDLE 中断：{e}"))?;
        if stop.load(Ordering::Relaxed) {
            let _ = s.logout();
            return Ok(());
        }
        on_change();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg() -> AccountConfig {
        AccountConfig {
            id: "me@qq.com".into(),
            name: "QQ邮箱".into(),
            address: "me@qq.com".into(),
            kind: String::new(),
            api_base: String::new(),
            imap_host: String::new(),
            imap_port: 993,
            smtp_host: String::new(),
            smtp_port: 465,
            save_sent_copy: false,
        }
    }

    fn out(attachments: Vec<OutAttachment>, html: Option<&str>) -> OutMail {
        OutMail {
            to: "张三 <zhang@example.com>, li@example.com".into(),
            cc: "wang@example.com".into(),
            bcc: "secret@example.com".into(),
            subject: "Re: 季度报表".into(),
            text: "你好，见附件。".into(),
            html: html.map(String::from),
            attachments,
            in_reply_to: Some("orig-1@example.com".into()),
            forward: None,
            draft_id: None,
            from: None,
        }
    }

    /// 发信组装出的 MIME，应能被收信解析器原样读回
    #[test]
    fn built_message_round_trips_through_parser() {
        let file = OutAttachment { name: "报表.xlsx".into(), data: B64.encode(b"hello-bytes") };
        let msg = build_message(&cfg(), &out(vec![file], Some("<p>你好，<b>见附件</b>。</p>")), vec![("原附件.pdf".into(), vec![1, 2, 3])], None).unwrap();
        let raw = msg.formatted();
        let text = String::from_utf8_lossy(&raw).to_string();

        // 回复线程头、收件人齐全；密送不能出现在邮件头里
        assert!(text.contains("In-Reply-To: <orig-1@example.com>"), "{text}");
        assert!(!text.contains("secret@example.com"), "密送地址不能出现在邮件内容里");
        // 但信封里必须仍然包含密送收件人，否则这个人收不到邮件
        let to_envelope: Vec<String> = msg.envelope().to().iter().map(|a| a.to_string()).collect();
        assert!(to_envelope.contains(&"secret@example.com".to_string()), "{to_envelope:?}");

        let item = parse_message(7, "sent", &[], &raw).expect("解析失败");
        assert_eq!(item.uid, 7);
        assert_eq!(item.references, vec!["orig-1@example.com"]);
        assert_eq!(item.subject, "Re: 季度报表");
        assert_eq!(item.from_address, "me@qq.com");
        assert!(item.to.contains("zhang@example.com") && item.to.contains("li@example.com"));
        assert_eq!(item.cc, "wang@example.com");
        assert!(item.html.as_deref().unwrap_or("").contains("<b>见附件</b>"));
        assert!(item.body.contains("见附件"));
        // 用户上传的附件 + 转发带上的原附件
        let names: Vec<_> = item.attachments.iter().map(|a| a.name.as_str()).collect();
        assert_eq!(names, vec!["报表.xlsx", "原附件.pdf"]);
        assert_eq!(item.attachments[0].size, b"hello-bytes".len());
        assert_eq!(item.attachments[1].size, 3);
    }

    #[test]
    fn references_and_message_id_are_parsed() {
        let raw = b"From: a@b.com\r\nMessage-ID: <c@x>\r\nReferences: <a@x> <b@x>\r\nIn-Reply-To: <b@x>\r\n\r\nhi\r\n";
        let item = parse_message(1, "inbox", &[], raw).unwrap();
        assert_eq!(item.references, vec!["a@x", "b@x"]);
        let (a, b) = (new_message_id("me@qq.com"), new_message_id("me@qq.com"));
        assert!(a != b && a.starts_with('<') && a.ends_with("@qq.com>"), "{a}");
    }

    #[test]
    fn plain_text_message_and_draft_id() {
        let msg = build_message(&cfg(), &out(vec![], None), vec![], Some(draft_message_id("abc123"))).unwrap();
        let raw = msg.formatted();
        let text = String::from_utf8_lossy(&raw).to_string();
        assert!(text.contains("Message-ID: <draft-abc123@penguin-mail.local>"), "{text}");
        let item = parse_message(1, "drafts", &[imap::types::Flag::Draft], &raw).unwrap();
        assert_eq!(item.message_id, "draft-abc123@penguin-mail.local");
        assert!(item.html.is_none() || !item.html.unwrap().is_empty());
        assert!(item.attachments.is_empty());
        assert!(item.unread); // 没有 \Seen 标记
    }

    // ------------------------------------------------------------------
    // 模拟 IMAP 服务器：参数个数检查和 QQ 邮箱一样严格，
    // 用来验证命令在线路上的真实格式（库的 uid_copy 不加引号这类问题，单元测试 MIME 是发现不了的）

    use std::io::{BufRead, BufReader};
    use std::net::TcpListener;
    use std::sync::{Arc, Mutex};

    /// 按 IMAP 规则拆分命令行：空格分隔，双引号字符串算一个参数
    fn tokens(line: &str) -> Vec<String> {
        let (mut out, mut cur, mut in_q, mut esc, mut had) = (vec![], String::new(), false, false, false);
        for c in line.chars() {
            if esc {
                cur.push(c);
                esc = false;
            } else if in_q && c == '\\' {
                esc = true;
            } else if c == '"' {
                in_q = !in_q;
                had = true;
            } else if c == ' ' && !in_q {
                if !cur.is_empty() || had {
                    out.push(std::mem::take(&mut cur));
                    had = false;
                }
            } else {
                cur.push(c);
            }
        }
        if !cur.is_empty() || had {
            out.push(cur);
        }
        out
    }

    fn flags_of(uid: u32) -> &'static str {
        match uid {
            11 => "\\Seen",
            12 => "\\Flagged",
            _ => "",
        }
    }

    /// 起一个只服务一个连接的模拟服务器，返回端口和收到的命令记录
    fn spawn_server(caps: &'static str, reject_move: bool) -> (u16, Arc<Mutex<Vec<String>>>, std::thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let log = Arc::new(Mutex::new(Vec::new()));
        let log2 = log.clone();
        let h = std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut w = stream.try_clone().unwrap();
            let mut lines = BufReader::new(stream).lines();
            while let Some(Ok(line)) = lines.next() {
                let (tag, cmd) = line.split_once(' ').unwrap_or((&line, ""));
                log2.lock().unwrap().push(cmd.to_string());
                let t = tokens(cmd);
                let up: Vec<String> = t.iter().map(|x| x.to_uppercase()).collect();
                let bad = |why: &str| format!("{tag} BAD [CLIENTBUG] {why}\r\n");
                let reply = match up.first().map(String::as_str) {
                    Some("LOGIN") => format!("{tag} OK logged in\r\n"),
                    Some("CAPABILITY") => {
                        // 没有扩展能力时不能留结尾空格，否则是畸形响应
                        let sep = if caps.is_empty() { "" } else { " " };
                        format!("* CAPABILITY IMAP4rev1{sep}{caps}\r\n{tag} OK done\r\n")
                    }
                    Some("LIST") => format!(
                        "* LIST (\\HasNoChildren) \"/\" \"INBOX\"\r\n* LIST (\\HasNoChildren \\Trash) \"/\" \"Deleted Messages\"\r\n{tag} OK done\r\n"
                    ),
                    Some("SELECT") if t.len() == 2 => {
                        format!("* 3 EXISTS\r\n* OK [UIDVALIDITY 1] ok\r\n{tag} OK [READ-WRITE] done\r\n")
                    }
                    Some("SELECT") => bad("SELECT parameters."),
                    // 序号 1..3 对应 UID 11..13，其中 11 已读、12 星标
                    Some("FETCH") => {
                        let (a, b) = t[1].split_once(':').unwrap();
                        let (a, b): (u32, u32) = (a.parse().unwrap(), b.parse().unwrap());
                        let mut r = String::new();
                        for n in a..=b {
                            r += &format!("* {n} FETCH (UID {} FLAGS ({}))\r\n", n + 10, flags_of(n + 10));
                        }
                        format!("{r}{tag} OK done\r\n")
                    }
                    Some("UID") => match up.get(1).map(String::as_str) {
                        Some("FETCH") => {
                            let mut r = String::new();
                            for uid in t[2].split(',').map(|x| x.parse::<u32>().unwrap()) {
                                let body = format!("From: a@b.com\r\nSubject: mail {uid}\r\n\r\nhello\r\n");
                                r += &format!("* {} FETCH (UID {uid} FLAGS ({}) BODY[] {{{}}}\r\n{body})\r\n", uid - 10, flags_of(uid), body.len());
                            }
                            format!("{r}{tag} OK done\r\n")
                        }
                        // 真实服务器的做法：COPY/MOVE 必须恰好是 4 个参数，多一个就报 UID parameters
                        Some("COPY") | Some("MOVE") if t.len() != 4 => bad("UID parameters. Check syntax and keep the command short enough"),
                        Some("MOVE") if reject_move => format!("{tag} NO MOVE not allowed here\r\n"),
                        Some("COPY") | Some("MOVE") if t[3] != "Deleted Messages" => format!("{tag} NO [TRYCREATE] no such mailbox\r\n"),
                        Some("STORE") => format!("* 1 FETCH (UID {} FLAGS (\\Deleted))\r\n{tag} OK done\r\n", t[2]),
                        Some("EXPUNGE") => format!("* 1 EXPUNGE\r\n{tag} OK done\r\n"),
                        _ => format!("{tag} OK done\r\n"),
                    },
                    Some("EXPUNGE") => format!("* 1 EXPUNGE\r\n{tag} OK done\r\n"),
                    Some("LOGOUT") => {
                        let _ = w.write_all(format!("* BYE bye\r\n{tag} OK logout\r\n").as_bytes());
                        break;
                    }
                    _ => bad("unknown command"),
                };
                w.write_all(reply.as_bytes()).unwrap();
            }
        });
        (port, log, h)
    }

    fn connect(port: u16) -> imap::Session<std::net::TcpStream> {
        let stream = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
        imap::Client::new(stream).login("u", "p").map_err(|e| e.0).unwrap()
    }

    /// 用模拟服务器跑一遍 delete_in_session，返回结果和服务器收到的命令
    fn run_delete(caps: &'static str, reject_move: bool, kind: &str) -> (Result<(), String>, Vec<String>) {
        let (port, log, h) = spawn_server(caps, reject_move);
        let mut s = connect(port);
        let r = move_in_session(&mut s, kind, delete_target(kind), &[5]);
        let _ = s.logout();
        h.join().unwrap();
        let cmds = log.lock().unwrap().clone();
        (r, cmds)
    }

    #[test]
    fn mock_server_is_as_strict_as_the_real_one() {
        // 复现线上报错：库的 uid_copy 不加引号，带空格的文件夹名会被当成多出来的参数
        let (port, _log, h) = spawn_server("UIDPLUS", false);
        let mut s = connect(port);
        let err = s.uid_copy("5", "Deleted Messages").unwrap_err().to_string();
        assert!(err.contains("CLIENTBUG") && err.contains("UID parameters"), "{err}");
        // 加了引号就能通过
        assert!(s.uid_copy("5", quote_mailbox("Deleted Messages")).is_ok());
        let _ = s.logout();
        h.join().unwrap();
    }

    #[test]
    fn delete_quotes_folder_names_with_spaces_when_copying() {
        // 没有 MOVE：走 COPY + STORE + UID EXPUNGE（有 UIDPLUS 时只清这一封）
        let (r, cmds) = run_delete("UIDPLUS", false, "inbox");
        assert!(r.is_ok(), "{r:?}\n{cmds:#?}");
        assert!(cmds.contains(&"UID COPY 5 \"Deleted Messages\"".to_string()), "{cmds:#?}");
        assert!(cmds.contains(&"UID STORE 5 +FLAGS (\\Deleted)".to_string()), "{cmds:#?}");
        assert!(cmds.contains(&"UID EXPUNGE 5".to_string()), "只应清除这一封：{cmds:#?}");
        assert!(!cmds.iter().any(|c| c == "EXPUNGE"), "不应使用会清掉其他邮件的普通 EXPUNGE：{cmds:#?}");
    }

    #[test]
    fn delete_prefers_move_when_supported() {
        let (r, cmds) = run_delete("MOVE UIDPLUS", false, "inbox");
        assert!(r.is_ok(), "{r:?}\n{cmds:#?}");
        assert!(cmds.contains(&"UID MOVE 5 \"Deleted Messages\"".to_string()), "{cmds:#?}");
        assert!(!cmds.iter().any(|c| c.starts_with("UID COPY") || c.starts_with("UID STORE")), "{cmds:#?}");
    }

    #[test]
    fn delete_falls_back_to_copy_when_move_is_rejected() {
        let (r, cmds) = run_delete("MOVE UIDPLUS", true, "inbox");
        assert!(r.is_ok(), "{r:?}\n{cmds:#?}");
        assert!(cmds.iter().any(|c| c.starts_with("UID MOVE")), "应先尝试 MOVE：{cmds:#?}");
        assert!(cmds.contains(&"UID COPY 5 \"Deleted Messages\"".to_string()), "{cmds:#?}");
    }

    #[test]
    fn delete_without_uidplus_uses_plain_expunge() {
        let (r, cmds) = run_delete("", false, "inbox");
        assert!(r.is_ok(), "{r:?}\n{cmds:#?}");
        assert!(cmds.iter().any(|c| c == "EXPUNGE"), "{cmds:#?}");
    }

    #[test]
    fn delete_inside_trash_is_permanent_and_does_not_copy() {
        let (r, cmds) = run_delete("UIDPLUS", false, "trash");
        assert!(r.is_ok(), "{r:?}\n{cmds:#?}");
        assert!(!cmds.iter().any(|c| c.starts_with("UID COPY") || c.starts_with("UID MOVE")), "{cmds:#?}");
        assert!(cmds.contains(&"UID STORE 5 +FLAGS (\\Deleted)".to_string()), "{cmds:#?}");
        // 带空格的文件夹名在 SELECT 时也必须是一个参数
        assert!(cmds.contains(&"SELECT \"Deleted Messages\"".to_string()), "{cmds:#?}");
    }

    fn run_sync(limit: u32, validity: Option<u32>, known: &[u32]) -> (FolderSync, Vec<String>) {
        let (port, log, h) = spawn_server("", false);
        let mut s = connect(port);
        let r = sync_in_session(&mut s, "inbox", limit, validity, &known.iter().copied().collect()).unwrap();
        let _ = s.logout();
        h.join().unwrap();
        let cmds = log.lock().unwrap().clone();
        (r, cmds)
    }

    #[test]
    fn first_sync_downloads_the_window_and_reads_flags() {
        let (r, cmds) = run_sync(2, None, &[]);
        assert_eq!((r.uidvalidity, r.total), (1, 3));
        assert_eq!(r.window, vec![(12, true, true), (13, true, false)]);
        assert_eq!(r.fresh.iter().map(|m| m.uid).collect::<Vec<_>>(), vec![13, 12]);
        assert_eq!(r.fresh[1].subject, "mail 12");
        assert!(r.fresh[1].starred && r.fresh[1].unread);
        assert!(cmds.contains(&"FETCH 2:3 (UID FLAGS)".to_string()), "{cmds:#?}");
    }

    #[test]
    fn incremental_sync_downloads_only_missing_mail() {
        // 已有 12、13，窗口扩大到 100：只应补下更早的 11
        let (r, cmds) = run_sync(100, Some(1), &[12, 13]);
        assert_eq!(r.window.len(), 3);
        assert_eq!(r.window[0], (11, false, false));
        assert_eq!(r.fresh.iter().map(|m| m.uid).collect::<Vec<_>>(), vec![11]);
        assert!(cmds.contains(&"UID FETCH 11 (UID FLAGS BODY.PEEK[])".to_string()), "{cmds:#?}");
        // 全都有了就完全不下载正文
        let (r, cmds) = run_sync(100, Some(1), &[11, 12, 13]);
        assert!(r.fresh.is_empty() && !cmds.iter().any(|c| c.contains("BODY")), "{cmds:#?}");
    }

    #[test]
    fn changed_uidvalidity_forces_full_download() {
        let (r, _) = run_sync(100, Some(99), &[11, 12, 13]);
        assert_eq!(r.fresh.len(), 3);
    }

    #[test]
    fn batch_move_uses_one_command_and_splits_long_sets() {
        let (port, log, h) = spawn_server("MOVE", false);
        let mut s = connect(port);
        let uids: Vec<u32> = (1..=150).collect();
        move_in_session(&mut s, "inbox", Some("trash"), &uids).unwrap();
        let _ = s.logout();
        h.join().unwrap();
        let cmds = log.lock().unwrap().clone();
        let moves: Vec<_> = cmds.iter().filter(|c| c.starts_with("UID MOVE")).collect();
        assert_eq!(moves.len(), 2, "{cmds:#?}");
        assert!(moves[0].starts_with("UID MOVE 1,2,3,") && moves[1].ends_with(",150 \"Deleted Messages\""));
    }

    #[test]
    fn quote_mailbox_escapes_special_characters() {
        assert_eq!(quote_mailbox("Deleted Messages"), "\"Deleted Messages\"");
        assert_eq!(quote_mailbox("a\"b"), "\"a\\\"b\"");
        assert_eq!(quote_mailbox("a\\b"), "\"a\\\\b\"");
        assert_eq!(tokens("UID COPY 5 \"a\\\"b c\""), vec!["UID", "COPY", "5", "a\"b c"]);
    }

    #[test]
    fn invalid_recipient_and_bad_attachment_are_rejected() {
        let mut bad = out(vec![], None);
        bad.to = "不是邮箱".into();
        assert!(build_message(&cfg(), &bad, vec![], None).is_err());
        let broken = OutAttachment { name: "x.bin".into(), data: "!!!不是base64".into() };
        assert!(build_message(&cfg(), &out(vec![broken], None), vec![], None).is_err());
    }
}

fn strip_tags(html: &str) -> String {
    let mut out = String::with_capacity(html.len());
    let mut in_tag = false;
    for c in html.chars() {
        match c {
            '<' => in_tag = true,
            '>' => in_tag = false,
            _ if !in_tag => out.push(c),
            _ => {}
        }
    }
    out
}
