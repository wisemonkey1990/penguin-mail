use base64::{engine::general_purpose::STANDARD as B64, Engine};
use imap_proto::types::{BodyParams, BodyStructure, ContentEncoding, SectionPath};
use lettre::message::{header::ContentType, Attachment, Mailbox, MultiPart, SinglePart};
use lettre::transport::smtp::authentication::Credentials;
use lettre::{Message, SmtpTransport, Transport};
use mail_parser::decoders::html::html_to_text;
use mail_parser::{HeaderValue, MessageParser, MimeHeaders};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

const KEYRING_SERVICE: &str = "penguin-mail";

/// 超过此大小的邮件在同步时走 BODYSTRUCTURE 只拉正文、跳过大附件，点附件时再按段下载
const LARGE_MAIL_BYTES: u32 = 512 * 1024;
/// HTML 内嵌 cid: 图片自动转 data URI 的单张上限
const MAX_INLINE_IMAGE_BYTES: usize = 2 * 1024 * 1024;
/// 大邮件按需拉取时顺带拉取的内嵌 cid: 图片上限（与普通邮件 2MB 上限保持一致，避免大图缺失）
const LARGE_INLINE_IMAGE_OCTETS: u32 = 2 * 1024 * 1024;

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

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct AttachmentItem {
    pub name: String,
    pub size: usize,
    /// Cloud Mail 附件在服务器上的位置
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
    /// IMAP BODYSTRUCTURE 的段落编号（如 "2" 或 "1.2"），下载时只拉该段
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub section: Option<String>,
    /// IMAP 附件传输编码（base64 / quoted-printable / 7bit / 8bit / binary）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub encoding: Option<String>,
}

/// 完整邮件（同步解析、入库与测试使用）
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
    /// 离线安全检测结果（SPF/DKIM/DMARC 与钓鱼风险）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub security: Option<crate::security::MailSecurity>,
    /// RFC 2369 / RFC 8058 退订信息
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unsubscribe: Option<crate::security::UnsubscribeInfo>,
}

/// 列表摘要（不含 body / html，IPC 传输和前端内存占用降低 50~200 倍）
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct MailSummary {
    pub account: String,
    pub uid: u32,
    pub folder: String,
    pub message_id: String,
    #[serde(default)]
    pub references: Vec<String>,
    pub from_name: String,
    pub from_address: String,
    pub to: String,
    pub cc: String,
    #[serde(default)]
    pub delivered_to: String,
    pub subject: String,
    pub preview: String,
    pub date: String,
    pub ts: i64,
    pub unread: bool,
    pub starred: bool,
    pub attachments: Vec<AttachmentItem>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub security: Option<crate::security::MailSecurity>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unsubscribe: Option<crate::security::UnsubscribeInfo>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub labels: Vec<String>,
}

/// 邮件正文（点击阅读时从本地 SQLite 按主键毫秒级加载）
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct MailBody {
    pub body: String,
    pub html: Option<String>,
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
    /// 完整的会话引用链（RFC 5322 References），防止多轮回复断链
    #[serde(default)]
    pub references: Vec<String>,
    pub forward: Option<ForwardRef>,
    pub draft_id: Option<String>,
    /// 用账号下的哪个地址发（仅 Cloud Mail）
    #[serde(default)]
    pub from: Option<String>,
}

/// 根据文件名推导常见 MIME 类型
pub fn mime_for_filename(name: &str) -> &'static str {
    match name.rsplit('.').next().unwrap_or("").to_lowercase().as_str() {
        "pdf" => "application/pdf",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        "svg" => "image/svg+xml",
        "txt" | "log" | "md" => "text/plain",
        "csv" => "text/csv",
        "json" => "application/json",
        "zip" => "application/zip",
        "rar" => "application/vnd.rar",
        "7z" => "application/x-7z-compressed",
        "doc" => "application/msword",
        "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xls" => "application/vnd.ms-excel",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "ppt" => "application/vnd.ms-powerpoint",
        "pptx" => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "mp4" => "video/mp4",
        "eml" => "message/rfc822",
        "ics" => "text/calendar",
        "vcf" => "text/vcard",
        _ => "application/octet-stream",
    }
}

/// 解析 RFC 3339 时间字符串为 Unix 毫秒时间戳（跨账号按时间排序用）
pub fn parse_rfc3339_ms(s: &str) -> i64 {
    let b = s.trim().as_bytes();
    if b.len() < 19 || b[4] != b'-' || b[7] != b'-' || !(b[10] == b'T' || b[10] == b't' || b[10] == b' ') {
        return 0;
    }
    let num = |range: std::ops::Range<usize>| std::str::from_utf8(b.get(range)?).ok()?.parse::<i64>().ok();
    let (Some(y), Some(m), Some(d), Some(hh), Some(mm), Some(ss)) =
        (num(0..4), num(5..7), num(8..10), num(11..13), num(14..16), num(17..19))
    else {
        return 0;
    };
    if !(1..=12).contains(&m) || !(1..=31).contains(&d) || hh > 23 || mm > 59 || ss > 60 {
        return 0;
    }
    // Howard Hinnant 的公历天数算法，无溢出、O(1)
    let y_adj = if m <= 2 { y - 1 } else { y };
    let era = y_adj.div_euclid(400);
    let yoe = y_adj.rem_euclid(400);
    let m_adj = if m > 2 { m - 3 } else { m + 9 };
    let doy = (153 * m_adj + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146097 + doe - 719468;
    let mut secs = days * 86400 + hh * 3600 + mm * 60 + ss;

    // 解析可选的小数秒与时区偏移（Z / +08:00 / -0500）
    let mut i = 19;
    let mut ms = 0i64;
    if i < b.len() && b[i] == b'.' {
        i += 1;
        let mut mul = 100;
        while i < b.len() && b[i].is_ascii_digit() {
            if mul > 0 {
                ms += (b[i] - b'0') as i64 * mul;
                mul /= 10;
            }
            i += 1;
        }
    }
    if i < b.len() && (b[i] == b'+' || b[i] == b'-') {
        let sign = if b[i] == b'+' { 1 } else { -1 };
        i += 1;
        if let Some(oh) = num(i..i + 2) {
            let om = if b.get(i + 2) == Some(&b':') {
                num(i + 3..i + 5).unwrap_or(0)
            } else {
                num(i + 2..i + 4).unwrap_or(0)
            };
            secs -= sign * (oh * 3600 + om * 60);
        }
    }
    secs * 1000 + ms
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

// ---------------------------------------------------------------- 连接与长连接池

/// 极薄的 IMAP 流包装器：
/// `imap-proto 0.10` 不认识 RFC 2971 的 `* ID (...)` 响应，直接解析会导致早退并在流里残留
/// 上一条命令的 `aN OK` 行，进而使下一条命令触发 `assert_eq!(tag, match_tag)` panic。
/// 仅在发送网易系 `ID` 握手期间置位 `filter_id` 把 `* ID ...` 替换为 `* OK id\r\n`，
/// 平时关闭时零缓冲直接透传底层流。
struct IdFilterStream<T> {
    inner: T,
    filter_id: Arc<AtomicBool>,
    pending: Vec<u8>,
    pos: usize,
}

impl<T> IdFilterStream<T> {
    fn new(inner: T) -> (Self, Arc<AtomicBool>) {
        let flag = Arc::new(AtomicBool::new(false));
        (Self { inner, filter_id: flag.clone(), pending: Vec::new(), pos: 0 }, flag)
    }
}

impl<T: Read> Read for IdFilterStream<T> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if self.pos < self.pending.len() {
            let n = (self.pending.len() - self.pos).min(buf.len());
            buf[..n].copy_from_slice(&self.pending[self.pos..self.pos + n]);
            self.pos += n;
            if self.pos == self.pending.len() {
                self.pending.clear();
                self.pos = 0;
            }
            return Ok(n);
        }
        if !self.filter_id.load(Ordering::Relaxed) {
            return self.inner.read(buf);
        }
        // 仅在 ID 握手这 1~2 行期间按行读取并过滤 `* ID ...`
        let mut line = Vec::with_capacity(128);
        let mut byte = [0u8; 1];
        loop {
            match self.inner.read(&mut byte)? {
                0 => break,
                _ => {
                    line.push(byte[0]);
                    if byte[0] == b'\n' || line.len() >= 8192 {
                        break;
                    }
                }
            }
        }
        if line.is_empty() {
            return Ok(0);
        }
        let is_untagged_id = line.len() >= 4
            && line[0] == b'*'
            && line[1] == b' '
            && line[2].eq_ignore_ascii_case(&b'i')
            && line[3].eq_ignore_ascii_case(&b'd')
            && line.get(4).is_none_or(|b| matches!(b, b' ' | b'\r' | b'\n'));
        self.pending = if is_untagged_id { b"* OK id\r\n".to_vec() } else { line };
        self.pos = 0;
        let n = self.pending.len().min(buf.len());
        buf[..n].copy_from_slice(&self.pending[..n]);
        self.pos = n;
        if self.pos == self.pending.len() {
            self.pending.clear();
            self.pos = 0;
        }
        Ok(n)
    }
}

impl<T: Write> Write for IdFilterStream<T> {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.inner.write(buf)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.inner.flush()
    }
}

impl<T: imap::extensions::idle::SetReadTimeout> imap::extensions::idle::SetReadTimeout for IdFilterStream<T> {
    fn set_read_timeout(&mut self, timeout: Option<Duration>) -> imap::error::Result<()> {
        self.inner.set_read_timeout(timeout)
    }
}

type Session = imap::Session<IdFilterStream<native_tls::TlsStream<std::net::TcpStream>>>;

/// 只有服务器明确返回了 tagged `NO` 或 `BAD` 时，TCP 响应流才保证干净对齐、可安全在同一连接上发下一条命令；
/// 遇到 `Parse`/`Io`/`ConnectionLost` 时流中可能残留上一条命令的 tag，必须丢弃该连接。
fn is_stream_clean_err(e: &imap::Error) -> bool {
    matches!(e, imap::Error::No(_) | imap::Error::Bad(_))
}

/// 复用的 IMAP 会话：避免每次点击、标已读、轮询都重做 DNS + TCP + TLS + LOGIN + LIST
struct PooledSession {
    session: Session,
    caps: HashSet<String>,
    selected: Option<String>,
    last_used: Instant,
}

const POOL_MAX_IDLE_PER_ACCOUNT: usize = 2;
const POOL_IDLE_TTL: Duration = Duration::from_secs(180);
const POOL_PING_AFTER: Duration = Duration::from_secs(25);

static POOL: LazyLock<Mutex<HashMap<String, Vec<PooledSession>>>> = LazyLock::new(Default::default);
/// 按账号缓存 kind -> 真实服务器文件夹名（一次 LIST 填满所有标准文件夹，后续零 LIST 开销）
static FOLDER_CACHE: LazyLock<Mutex<HashMap<String, HashMap<String, String>>>> = LazyLock::new(Default::default);
/// 运行期发现 CONDSTORE 解析异常的账号，自动降级为标准 SELECT，不再重复触发脏流重连
static NO_CONDSTORE: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(Default::default);

/// 账号移除或密码更新时清空其长连接和文件夹缓存
pub fn evict_account(account_id: &str) {
    if let Some(list) = POOL.lock().unwrap().remove(account_id) {
        for mut ps in list {
            let _ = ps.session.logout();
        }
    }
    FOLDER_CACHE.lock().unwrap().remove(account_id);
    NO_CONDSTORE.lock().unwrap().remove(account_id);
}

fn imap_login(cfg: &AccountConfig, password: &str) -> Result<(Session, Arc<AtomicBool>), String> {
    let tls = native_tls::TlsConnector::builder()
        .build()
        .map_err(|e| format!("TLS 初始化失败：{e}"))?;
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
    let _ = tcp.set_nodelay(true);
    let _ = tcp.set_read_timeout(Some(Duration::from_secs(60)));
    let _ = tcp.set_write_timeout(Some(Duration::from_secs(60)));
    let tls_stream = tls.connect(&cfg.imap_host, tcp).map_err(|e| fail(e.to_string()))?;
    let (stream, filter_id) = IdFilterStream::new(tls_stream);
    let mut client = imap::Client::new(stream);
    client.read_greeting().map_err(|e| fail(e.to_string()))?;
    let session = client
        .login(&cfg.address, password)
        .map_err(|(e, _)| format!("登录失败，请检查授权码是否正确、是否已开启 IMAP 服务：{e}"))?;
    Ok((session, filter_id))
}

fn read_caps<T: Read + Write>(s: &mut imap::Session<T>, account_id: &str) -> HashSet<String> {
    let mut out = HashSet::new();
    let skip_condstore = NO_CONDSTORE.lock().unwrap().contains(account_id);
    if let Ok(caps) = s.capabilities() {
        for cap in ["MOVE", "UIDPLUS", "IDLE", "CONDSTORE"] {
            if cap == "CONDSTORE" && skip_condstore {
                continue;
            }
            if caps.has_str(cap) {
                out.insert(cap.to_string());
            }
        }
    }
    out
}

/// 仅对 163/126/yeah.net 等网易系 IMAP 服务器发送 RFC 2971 ID（其他主流邮箱无需发 ID，避免多余 RTT 与兼容风险）；
/// 发送期间打开 `filter_id` 过滤 `* ID (...)` 行，防止 `imap-proto 0.10` 解析早退导致流错位。
fn maybe_send_id<T: Read + Write>(s: &mut imap::Session<T>, filter_id: &AtomicBool, host: &str) -> Result<(), String> {
    let lower = host.to_ascii_lowercase();
    let netease = lower.ends_with("163.com") || lower.ends_with("126.com") || lower.ends_with("yeah.net");
    if !netease {
        return Ok(());
    }
    filter_id.store(true, Ordering::Relaxed);
    let res = s.run_command_and_check_ok(r#"ID ("name" "Penguin Mail" "version" "0.4.0" "vendor" "Penguin Mail")"#);
    filter_id.store(false, Ordering::Relaxed);
    match res {
        Ok(()) => Ok(()),
        Err(ref e) if is_stream_clean_err(e) => Ok(()),
        Err(e) => Err(format!("网易邮箱 ID 握手失败：{e}")),
    }
}

/// 判断是否属于密码/授权码失效类永久错误（IDLE 监听遇到此类错误应停止盲目重连并提示用户）
pub fn is_auth_error(err: &str) -> bool {
    let l = err.to_ascii_lowercase();
    err.contains("登录失败")
        || err.contains("授权码")
        || err.contains("密码")
        || l.contains("authenticationfailed")
        || l.contains("invalid credentials")
}

fn pop_session(account_id: &str) -> Option<PooledSession> {
    let mut map = POOL.lock().unwrap();
    let list = map.get_mut(account_id)?;
    while let Some(mut ps) = list.pop() {
        if ps.last_used.elapsed() > POOL_IDLE_TTL {
            let _ = ps.session.logout();
            continue;
        }
        if ps.last_used.elapsed() > POOL_PING_AFTER && ps.session.noop().is_err() {
            continue;
        }
        return Some(ps);
    }
    None
}

fn push_session(account_id: &str, mut ps: PooledSession) {
    ps.last_used = Instant::now();
    let mut map = POOL.lock().unwrap();
    let list = map.entry(account_id.to_string()).or_default();
    if list.len() < POOL_MAX_IDLE_PER_ACCOUNT {
        list.push(ps);
    } else {
        let _ = ps.session.logout();
    }
}

fn open_fresh_session(cfg: &AccountConfig, password: &str) -> Result<PooledSession, String> {
    let (mut session, filter_id) = imap_login(cfg, password)?;
    let caps = read_caps(&mut session, &cfg.id);
    maybe_send_id(&mut session, &filter_id, &cfg.imap_host)?;
    Ok(PooledSession { session, caps, selected: None, last_used: Instant::now() })
}

/// 从连接池借出一个 IMAP 会话执行操作；若复用连接断开或扩展命令触发流污染自动降级重连重试一次
fn with_session<T>(
    cfg: &AccountConfig,
    password: &str,
    mut f: impl FnMut(&mut Session, &HashSet<String>, &mut Option<String>) -> Result<T, String>,
) -> Result<T, String> {
    let (mut ps, reused) = match pop_session(&cfg.id) {
        Some(ps) => (ps, true),
        None => (open_fresh_session(cfg, password)?, false),
    };
    let had_condstore = ps.caps.contains("CONDSTORE");
    match f(&mut ps.session, &ps.caps, &mut ps.selected) {
        Ok(val) => {
            push_session(&cfg.id, ps);
            Ok(val)
        }
        Err(first_err) => {
            let condstore_disabled_now = had_condstore && NO_CONDSTORE.lock().unwrap().contains(&cfg.id);
            if !reused && !condstore_disabled_now {
                return Err(first_err);
            }
            // 丢弃旧/脏连接，建立全新干净连接重试一次
            let mut fresh = open_fresh_session(cfg, password).map_err(|_| first_err)?;
            let val = f(&mut fresh.session, &fresh.caps, &mut fresh.selected)?;
            push_session(&cfg.id, fresh);
            Ok(val)
        }
    }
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
    let (mut s, _) = imap_login(cfg, password)?;
    let _ = s.logout();
    smtp_transport(cfg, password)?
        .test_connection()
        .map_err(|e| format!("SMTP 连接失败：{e}"))
        .and_then(|ok| if ok { Ok(()) } else { Err("SMTP 服务器拒绝连接".into()) })
}

// ---------------------------------------------------------------- 文件夹

const STANDARD_FOLDERS: &[(&str, &str, &[&str])] = &[
    ("sent", "Sent", &["sent messages", "sent items", "sent", "已发送"]),
    ("drafts", "Drafts", &["drafts", "draft", "草稿"]),
    ("junk", "Junk", &["junk", "spam", "垃圾"]),
    ("trash", "Trash", &["deleted messages", "trash", "deleted items", "已删除"]),
];

/// 把前端的文件夹类型映射成服务器上的真实文件夹名（优先 SPECIAL-USE，其次常见名称）
fn resolve_folder_map<T: Read + Write>(s: &mut imap::Session<T>) -> Result<HashMap<String, String>, String> {
    let list = s.list(None, Some("*")).map_err(|e| format!("读取文件夹失败：{e}"))?;
    let mut out = HashMap::from([("inbox".to_string(), "INBOX".to_string())]);
    for &(kind, attr, names) in STANDARD_FOLDERS {
        let mut by_name = None;
        for n in list.iter() {
            if format!("{:?}", n.attributes()).contains(attr) {
                out.insert(kind.to_string(), n.name().to_string());
                by_name = None;
                break;
            }
            let lower = n.name().to_lowercase();
            if by_name.is_none() && names.iter().any(|k| lower.contains(k)) {
                by_name = Some(n.name().to_string());
            }
        }
        if !out.contains_key(kind) {
            if let Some(name) = by_name {
                out.insert(kind.to_string(), name);
            }
        }
    }
    Ok(out)
}

#[cfg(test)]
fn resolve_folder<T: Read + Write>(s: &mut imap::Session<T>, kind: &str) -> Result<String, String> {
    if kind == "inbox" {
        return Ok("INBOX".into());
    }
    if !STANDARD_FOLDERS.iter().any(|(k, _, _)| *k == kind) {
        return Err(format!("未知文件夹：{kind}"));
    }
    let map = resolve_folder_map(s)?;
    map.get(kind).cloned().ok_or_else(|| format!("服务器上找不到“{kind}”对应的文件夹"))
}

fn resolve_folder_cached<T: Read + Write>(account_id: &str, s: &mut imap::Session<T>, kind: &str) -> Result<String, String> {
    if kind == "inbox" {
        return Ok("INBOX".into());
    }
    if !STANDARD_FOLDERS.iter().any(|(k, _, _)| *k == kind) {
        return Err(format!("未知文件夹：{kind}"));
    }
    if let Some(hit) = FOLDER_CACHE.lock().unwrap().get(account_id).and_then(|m| m.get(kind)).cloned() {
        return Ok(hit);
    }
    let map = resolve_folder_map(s)?;
    let found = map.get(kind).cloned();
    FOLDER_CACHE.lock().unwrap().insert(account_id.to_string(), map);
    found.ok_or_else(|| format!("服务器上找不到“{kind}”对应的文件夹"))
}

fn ensure_selected<T: Read + Write>(
    s: &mut imap::Session<T>,
    selected: &mut Option<String>,
    folder: &str,
) -> Result<(), String> {
    if selected.as_deref() == Some(folder) {
        return Ok(());
    }
    s.select(folder).map_err(|e| format!("打开文件夹“{folder}”失败：{e}"))?;
    *selected = Some(folder.to_string());
    Ok(())
}

// ---------------------------------------------------------------- 收信与智能解析

fn push_unique(list: &mut Vec<String>, val: String) {
    let trimmed = val.trim().trim_matches(['<', '>']).to_string();
    if !trimmed.is_empty() && !list.contains(&trimmed) {
        list.push(trimmed);
    }
}

/// 把 HTML 里的 `cid:xxx` 内嵌图片替换为 data URI，并返回已内嵌的 cid 集合（不再重复列为附件）
fn inline_cid_images(msg: &mail_parser::Message, mut html: String) -> (String, HashSet<String>) {
    let mut embedded = HashSet::new();
    if !html.contains("cid:") && !html.contains("CID:") {
        return (html, embedded);
    }
    for part in &msg.parts {
        let Some(cid) = part.content_id() else { continue };
        let cid_clean = cid.trim().trim_matches(['<', '>']);
        if cid_clean.is_empty() {
            continue;
        }
        let target_lower = format!("cid:{cid_clean}");
        if !html.contains(&target_lower) && !html.to_ascii_lowercase().contains(&target_lower.to_ascii_lowercase()) {
            continue;
        }
        let Some(ct) = part.content_type() else { continue };
        if !ct.c_type.eq_ignore_ascii_case("image") {
            continue;
        }
        let contents = part.contents();
        if contents.is_empty() || contents.len() > MAX_INLINE_IMAGE_BYTES {
            continue;
        }
        let subtype = ct.c_subtype.as_deref().unwrap_or("png");
        let data_uri = format!("data:image/{subtype};base64,{}", B64.encode(contents));
        // 精准替换 cid:<id>（兼容大小写 cid: / CID:）
        html = replace_cid(&html, cid_clean, &data_uri);
        embedded.insert(cid_clean.to_ascii_lowercase());
    }
    (html, embedded)
}

fn replace_cid(html: &str, cid: &str, data_uri: &str) -> String {
    let needle = format!("cid:{}", cid.to_ascii_lowercase());
    let lower = html.to_ascii_lowercase();
    let mut out = String::with_capacity(html.len() + data_uri.len());
    let mut last = 0;
    for (idx, _) in lower.match_indices(&needle) {
        out.push_str(&html[last..idx]);
        out.push_str(data_uri);
        last = idx + needle.len();
    }
    out.push_str(&html[last..]);
    out
}

#[cfg(test)]
fn parse_message(uid: u32, folder: &str, flags: &[imap::types::Flag], raw: &[u8]) -> Option<MailItem> {
    parse_message_with_date(uid, folder, flags, raw, None)
}

/// 清理 <style>/<script> 块后再用 mail_parser 解码 HTML 实体并转为纯文本
pub fn clean_html_to_text(html: &str) -> String {
    let mut cleaned = String::with_capacity(html.len());
    let lower = html.to_ascii_lowercase();
    let mut pos = 0;
    while pos < html.len() {
        let rest = &lower[pos..];
        let next_style = rest.find("<style");
        let next_script = rest.find("<script");
        let pick = match (next_style, next_script) {
            (Some(a), Some(b)) => Some(if a <= b { (a, "</style>") } else { (b, "</script>") }),
            (Some(a), None) => Some((a, "</style>")),
            (None, Some(b)) => Some((b, "</script>")),
            (None, None) => None,
        };
        let Some((rel, end_tag)) = pick else {
            cleaned.push_str(&html[pos..]);
            break;
        };
        cleaned.push_str(&html[pos..pos + rel]);
        let after_start = pos + rel;
        if let Some(end_rel) = lower[after_start..].find(end_tag) {
            pos = after_start + end_rel + end_tag.len();
        } else {
            break;
        }
    }
    html_to_text(&cleaned)
}

fn parse_message_with_date(
    uid: u32,
    folder: &str,
    flags: &[imap::types::Flag],
    raw: &[u8],
    fallback_date: Option<&str>,
) -> Option<MailItem> {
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
            HeaderValue::Text(t) => push_unique(&mut references, t.to_string()),
            HeaderValue::TextList(l) => {
                for t in l {
                    push_unique(&mut references, t.to_string());
                }
            }
            _ => {}
        }
    }
    let raw_html = msg.body_html(0).map(|c| c.to_string());
    let (html, embedded_cids) = match raw_html {
        Some(h) => {
            let (resolved, cids) = inline_cid_images(&msg, h);
            (Some(resolved), cids)
        }
        None => (None, HashSet::new()),
    };
    // 只有真正存在 text/plain 段时才取 body_text(0)，否则用 clean_html_to_text 剥离 <style>/<script> 后再转纯文本
    let has_plain = msg.text_bodies().any(|p| p.content_type().is_none_or(|c| !c.c_subtype.as_deref().is_some_and(|s| s.eq_ignore_ascii_case("html"))));
    let body = if has_plain {
        msg.body_text(0)
            .map(|c| c.to_string())
            .filter(|s| !s.trim().is_empty())
            .or_else(|| html.as_deref().map(clean_html_to_text))
            .unwrap_or_default()
    } else {
        html.as_deref().map(clean_html_to_text).unwrap_or_default()
    };
    let preview: String = body.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(80).collect();
    let date = msg
        .date()
        .map(|d| d.to_rfc3339())
        .or_else(|| fallback_date.map(str::to_string))
        .unwrap_or_default();
    let attachments: Vec<AttachmentItem> = msg
        .attachments()
        .filter(|a| {
            // 已经内嵌显示在 HTML 正文里的 cid 图片不再列为普通附件
            a.content_id()
                .map(|c| !embedded_cids.contains(&c.trim().trim_matches(['<', '>']).to_ascii_lowercase()))
                .unwrap_or(true)
        })
        .map(|a| AttachmentItem {
            name: a.attachment_name().unwrap_or("未命名附件").to_string(),
            size: a.len(),
            key: None,
            section: None,
            encoding: None,
        })
        .collect();

    let unfolded = crate::security::unfold_headers(raw);
    let security = if folder != "sent" && folder != "drafts" {
        let att_names: Vec<String> = attachments.iter().map(|a| a.name.clone()).collect();
        let sec = crate::security::analyze_mail(&unfolded, &from_name, &from_address, html.as_deref(), &att_names);
        if sec.verdict != "safe" || sec.spf.is_some() || sec.dkim.is_some() || sec.dmarc.is_some() {
            Some(sec)
        } else {
            None
        }
    } else {
        None
    };
    let allow_html_unsub = folder != "sent" && folder != "drafts" && security.as_ref().is_none_or(|s| s.verdict != "dangerous");
    let unsubscribe = crate::security::merge_unsubscribe(
        crate::security::parse_unsubscribe(&unfolded),
        html.as_deref(),
        allow_html_unsub,
    );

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
        html,
        date,
        unread: !flags.iter().any(|x| matches!(x, imap::types::Flag::Seen)),
        starred: flags.iter().any(|x| matches!(x, imap::types::Flag::Flagged)),
        attachments,
        security,
        unsubscribe,
    })
}

// ---------------------------------------------------------------- BODYSTRUCTURE 智能大邮件同步

#[derive(Debug, Clone)]
struct PartPlan {
    section: Vec<u32>,
    content_type: String,
    charset: String,
    encoding: String,
    cid: Option<String>,
}

#[derive(Debug, Default)]
struct BodyPlan {
    text: Option<PartPlan>,
    html: Option<PartPlan>,
    inline_images: Vec<PartPlan>,
    attachments: Vec<AttachmentItem>,
}

fn param_val(params: &BodyParams<'_>, key: &str) -> Option<String> {
    params
        .as_ref()?
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(key))
        .map(|(_, v)| v.to_string())
}

fn decode_rfc2047(raw: &str) -> String {
    if !raw.contains("=?") {
        return raw.to_string();
    }
    let synthetic = format!("Subject: {raw}\r\n\r\n");
    MessageParser::default()
        .parse(synthetic.as_bytes())
        .and_then(|m| m.subject().map(str::to_string))
        .unwrap_or_else(|| raw.to_string())
}

fn encoding_name(enc: &ContentEncoding<'_>) -> String {
    match enc {
        ContentEncoding::Base64 => "base64".into(),
        ContentEncoding::QuotedPrintable => "quoted-printable".into(),
        ContentEncoding::SevenBit => "7bit".into(),
        ContentEncoding::EightBit => "8bit".into(),
        ContentEncoding::Binary => "binary".into(),
        ContentEncoding::Other(s) => s.to_ascii_lowercase(),
    }
}

fn section_str(path: &[u32]) -> String {
    path.iter().map(u32::to_string).collect::<Vec<_>>().join(".")
}

fn parse_section(s: &str) -> Option<SectionPath> {
    let nums: Option<Vec<u32>> = s.split('.').map(|x| x.parse::<u32>().ok()).collect();
    let nums = nums?;
    if nums.is_empty() { None } else { Some(SectionPath::Part(nums, None)) }
}

fn walk_bodystructure(bs: &BodyStructure<'_>, prefix: &[u32], plan: &mut BodyPlan) {
    match bs {
        BodyStructure::Multipart { bodies, .. } => {
            for (i, sub) in bodies.iter().enumerate() {
                let mut path = prefix.to_vec();
                path.push((i + 1) as u32);
                walk_bodystructure(sub, &path, plan);
            }
        }
        BodyStructure::Text { common, other, .. } | BodyStructure::Basic { common, other, .. } => {
            let section = if prefix.is_empty() { vec![1] } else { prefix.to_vec() };
            let ty = common.ty.ty.to_ascii_lowercase();
            let sub = common.ty.subtype.to_ascii_lowercase();
            let enc = encoding_name(&other.transfer_encoding);
            let disp_ty = common.disposition.as_ref().map(|d| d.ty.to_ascii_lowercase());
            let filename = common
                .disposition
                .as_ref()
                .and_then(|d| param_val(&d.params, "filename"))
                .or_else(|| param_val(&common.ty.params, "name"))
                .map(|n| decode_rfc2047(&n));
            let is_attachment = disp_ty.as_deref() == Some("attachment") || (filename.is_some() && ty != "text");
            let cid = other.id.map(|s| s.trim().trim_matches(['<', '>']).to_string()).filter(|s| !s.is_empty());

            if ty == "text" && !is_attachment && sub == "plain" && plan.text.is_none() {
                plan.text = Some(PartPlan {
                    section,
                    content_type: "text/plain".into(),
                    charset: param_val(&common.ty.params, "charset").unwrap_or_else(|| "utf-8".into()),
                    encoding: enc,
                    cid: None,
                });
                return;
            }
            if ty == "text" && !is_attachment && sub == "html" && plan.html.is_none() {
                plan.html = Some(PartPlan {
                    section,
                    content_type: "text/html".into(),
                    charset: param_val(&common.ty.params, "charset").unwrap_or_else(|| "utf-8".into()),
                    encoding: enc,
                    cid: None,
                });
                return;
            }
            // HTML 里引用的小内嵌图片可以顺带拉取，既省流量又不丢图
            if ty == "image" && cid.is_some() && disp_ty.as_deref() != Some("attachment") && other.octets <= LARGE_INLINE_IMAGE_OCTETS {
                plan.inline_images.push(PartPlan {
                    section,
                    content_type: format!("image/{sub}"),
                    charset: String::new(),
                    encoding: enc,
                    cid,
                });
                return;
            }
            if is_attachment || (ty != "text" && !(ty == "multipart")) {
                let approx_size = if enc == "base64" {
                    (other.octets as usize).saturating_mul(3) / 4
                } else {
                    other.octets as usize
                };
                plan.attachments.push(AttachmentItem {
                    name: filename.unwrap_or_else(|| format!("附件.{sub}")),
                    size: approx_size,
                    key: None,
                    section: Some(section_str(&section)),
                    encoding: Some(enc),
                });
            }
        }
        BodyStructure::Message { common, other, .. } => {
            let section = if prefix.is_empty() { vec![1] } else { prefix.to_vec() };
            let name = common
                .disposition
                .as_ref()
                .and_then(|d| param_val(&d.params, "filename"))
                .map(|n| decode_rfc2047(&n))
                .unwrap_or_else(|| "转发邮件.eml".into());
            plan.attachments.push(AttachmentItem {
                name,
                size: other.octets as usize,
                key: None,
                section: Some(section_str(&section)),
                encoding: Some(encoding_name(&other.transfer_encoding)),
            });
        }
    }
}

/// 剥离原邮件头里的 Content-Type / Content-Transfer-Encoding / MIME-Version，拼出精简合成 MIME 交给 mail_parser 解析
fn strip_body_headers(header: &[u8]) -> Vec<u8> {
    let text = String::from_utf8_lossy(header);
    let mut out = String::with_capacity(text.len());
    let mut skipping = false;
    for line in text.split_inclusive('\n') {
        if line == "\r\n" || line == "\n" {
            break;
        }
        let is_fold = line.starts_with(' ') || line.starts_with('\t');
        if is_fold {
            if !skipping {
                out.push_str(line);
            }
            continue;
        }
        let lower = line.to_ascii_lowercase();
        skipping = lower.starts_with("content-type:")
            || lower.starts_with("content-transfer-encoding:")
            || lower.starts_with("mime-version:");
        if !skipping {
            out.push_str(line);
        }
    }
    out.into_bytes()
}

/// 大邮件按需同步：只拉邮件头 + text/html + 小内嵌图，完全跳过几 MB～几十 MB 的附件正文
fn fetch_large_mail<T: Read + Write>(
    s: &mut imap::Session<T>,
    kind: &str,
    uid: u32,
) -> Result<Option<MailItem>, String> {
    let head_fetches = s
        .uid_fetch(uid.to_string(), "(UID FLAGS INTERNALDATE BODYSTRUCTURE BODY.PEEK[HEADER])")
        .map_err(|e| format!("读取邮件结构失败：{e}"))?;
    let Some(hf) = head_fetches.iter().next() else {
        return Ok(None);
    };
    let flags: Vec<imap::types::Flag<'static>> = hf.flags().iter().map(|f| match f {
        imap::types::Flag::Seen => imap::types::Flag::Seen,
        imap::types::Flag::Answered => imap::types::Flag::Answered,
        imap::types::Flag::Flagged => imap::types::Flag::Flagged,
        imap::types::Flag::Deleted => imap::types::Flag::Deleted,
        imap::types::Flag::Draft => imap::types::Flag::Draft,
        imap::types::Flag::Recent => imap::types::Flag::Recent,
        imap::types::Flag::MayCreate => imap::types::Flag::MayCreate,
        imap::types::Flag::Custom(c) => imap::types::Flag::Custom(std::borrow::Cow::Owned(c.to_string())),
    }).collect();
    let internal_date = hf.internal_date().map(|d| d.to_rfc3339());
    let (Some(bs), Some(header)) = (hf.bodystructure(), hf.header()) else {
        // 服务器不支持 BODYSTRUCTURE 时安全退回完整拉取
        let full = s
            .uid_fetch(uid.to_string(), "(UID FLAGS INTERNALDATE BODY.PEEK[])")
            .map_err(|e| format!("读取邮件失败：{e}"))?;
        return Ok(full.iter().next().and_then(|f| {
            let d = f.internal_date().map(|x| x.to_rfc3339());
            parse_message_with_date(uid, kind, f.flags(), f.body()?, d.as_deref())
        }));
    };

    let mut plan = BodyPlan::default();
    walk_bodystructure(bs, &[], &mut plan);
    let mut parts_to_fetch: Vec<PartPlan> = Vec::new();
    if let Some(p) = plan.text.take() {
        parts_to_fetch.push(p);
    }
    if let Some(p) = plan.html.take() {
        parts_to_fetch.push(p);
    }
    parts_to_fetch.extend(plan.inline_images.drain(..));

    let mut raw = strip_body_headers(header);
    let boundary = "PM-SYNTH-BOUNDARY-982341";
    raw.extend_from_slice(
        format!("MIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=\"{boundary}\"\r\n\r\n").as_bytes(),
    );

    if !parts_to_fetch.is_empty() {
        let query = format!(
            "({})",
            parts_to_fetch
                .iter()
                .map(|p| format!("BODY.PEEK[{}]", section_str(&p.section)))
                .collect::<Vec<_>>()
                .join(" ")
        );
        let body_fetches = s
            .uid_fetch(uid.to_string(), &query)
            .map_err(|e| format!("读取邮件正文段落失败：{e}"))?;
        if let Some(bf) = body_fetches.iter().next() {
            for p in &parts_to_fetch {
                let path = SectionPath::Part(p.section.clone(), None);
                let Some(bytes) = bf.section(&path) else { continue };
                raw.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
                if p.charset.is_empty() {
                    raw.extend_from_slice(format!("Content-Type: {}\r\n", p.content_type).as_bytes());
                } else {
                    raw.extend_from_slice(format!("Content-Type: {}; charset=\"{}\"\r\n", p.content_type, p.charset).as_bytes());
                }
                raw.extend_from_slice(format!("Content-Transfer-Encoding: {}\r\n", p.encoding).as_bytes());
                if let Some(cid) = &p.cid {
                    raw.extend_from_slice(format!("Content-ID: <{cid}>\r\nContent-Disposition: inline\r\n").as_bytes());
                }
                raw.extend_from_slice(b"\r\n");
                raw.extend_from_slice(bytes);
                raw.extend_from_slice(b"\r\n");
            }
        }
    }
    raw.extend_from_slice(format!("--{boundary}--\r\n").as_bytes());

    let mut item = match parse_message_with_date(uid, kind, &flags, &raw, internal_date.as_deref()) {
        Some(m) => m,
        None => return Ok(None),
    };
    item.attachments = plan.attachments;
    // 大邮件合成体里附件名之前为空，用真实附件列表重算一次安全结论（同时保留原始 header 里的认证与退订头）
    if kind != "sent" && kind != "drafts" {
        let unfolded = crate::security::unfold_headers(header);
        let att_names: Vec<String> = item.attachments.iter().map(|a| a.name.clone()).collect();
        let sec = crate::security::analyze_mail(&unfolded, &item.from_name, &item.from_address, item.html.as_deref(), &att_names);
        let allow_html_unsub = sec.verdict != "dangerous";
        item.security = if sec.verdict != "safe" || sec.spf.is_some() || sec.dkim.is_some() || sec.dmarc.is_some() {
            Some(sec)
        } else {
            None
        };
        item.unsubscribe = crate::security::merge_unsubscribe(
            crate::security::parse_unsubscribe(&unfolded),
            item.html.as_deref(),
            allow_html_unsub,
        );
    }
    Ok(Some(item))
}

/// 一次增量同步的结果
#[derive(Debug)]
pub struct FolderSync {
    pub uidvalidity: u32,
    /// 服务器上这个文件夹的邮件总数
    pub total: u32,
    /// 服务器通告的 UIDNEXT（0 表示未提供）
    pub uidnext: u32,
    /// CONDSTORE 的 HIGHESTMODSEQ（0 表示服务器不支持）
    pub highest_modseq: u64,
    /// true 表示 window 仅包含 CHANGEDSINCE 返回的变更标记，不应删减本地其余邮件
    pub flag_deltas_only: bool,
    /// 最近 `limit` 封的 (UID, 未读, 星标)，或在 flag_deltas_only 时仅变更的那几封
    pub window: Vec<(u32, bool, bool)>,
    /// 本地还没有、这次新下载的邮件
    pub fresh: Vec<MailItem>,
}

/// 传给同步层的本地水位，用来触发 CONDSTORE / UIDNEXT 零流量快跳
#[derive(Clone, Debug, Default)]
pub struct SyncHint {
    pub uidvalidity: Option<u32>,
    pub total: u32,
    pub uidnext: u32,
    pub highest_modseq: u64,
    /// 最近 5 分钟内刚做过完整核对
    pub recently_checked: bool,
    /// 后台轮询且未点击“加载更早”
    pub quick: bool,
    pub more: u32,
}

#[derive(Debug, Default)]
struct SelectMeta {
    exists: u32,
    uidvalidity: u32,
    uidnext: u32,
    highest_modseq: u64,
}

/// 解析原始 SELECT 响应中的 EXISTS / UIDVALIDITY / UIDNEXT / HIGHESTMODSEQ
fn parse_select_meta(raw: &[u8]) -> SelectMeta {
    let text = String::from_utf8_lossy(raw);
    let mut m = SelectMeta::default();
    for line in text.lines() {
        let up = line.to_ascii_uppercase();
        if let Some(rest) = up.strip_prefix("* ") {
            if let Some(n) = rest.strip_suffix(" EXISTS").and_then(|s| s.trim().parse::<u32>().ok()) {
                m.exists = n;
            }
        }
        if let Some(pos) = up.find("[UIDVALIDITY ") {
            if let Some(v) = up[pos + 13..].split(|c: char| !c.is_ascii_digit()).next().and_then(|s| s.parse().ok()) {
                m.uidvalidity = v;
            }
        }
        if let Some(pos) = up.find("[UIDNEXT ") {
            if let Some(v) = up[pos + 9..].split(|c: char| !c.is_ascii_digit()).next().and_then(|s| s.parse().ok()) {
                m.uidnext = v;
            }
        }
        if let Some(pos) = up.find("[HIGHESTMODSEQ ") {
            if let Some(v) = up[pos + 15..].split(|c: char| !c.is_ascii_digit()).next().and_then(|s| s.parse().ok()) {
                m.highest_modseq = v;
            }
        }
    }
    m
}

fn select_with_meta<T: Read + Write>(
    s: &mut imap::Session<T>,
    account_id: Option<&str>,
    folder_name: &str,
    condstore: bool,
) -> Result<SelectMeta, String> {
    if condstore {
        let cmd = format!("SELECT {} (CONDSTORE)", quote_mailbox(folder_name));
        match s.run_command_and_read_response(&cmd) {
            Ok(raw) => return Ok(parse_select_meta(&raw)),
            Err(ref e) if is_stream_clean_err(e) => {
                // 服务器明确拒绝了 CONDSTORE 参数，响应流干净，可安全在同一连接回退标准 SELECT
            }
            Err(e) => {
                if let Some(id) = account_id {
                    NO_CONDSTORE.lock().unwrap().insert(id.to_string());
                }
                return Err(format!("打开文件夹失败（CONDSTORE）：{e}"));
            }
        }
    }
    let mb = s.select(folder_name).map_err(|e| format!("打开文件夹失败：{e}"))?;
    Ok(SelectMeta {
        exists: mb.exists,
        uidvalidity: mb.uid_validity.unwrap_or(0),
        uidnext: mb.uid_next.unwrap_or(0),
        highest_modseq: 0,
    })
}

/// 解析 `UID FETCH 1:* (UID FLAGS) (CHANGEDSINCE ...)` 返回的变更标记
fn parse_flag_deltas(raw: &[u8]) -> Vec<(u32, bool, bool)> {
    let text = String::from_utf8_lossy(raw);
    let mut out = Vec::new();
    for line in text.lines() {
        let up = line.to_ascii_uppercase();
        if !up.starts_with("* ") || !up.contains(" FETCH ") {
            continue;
        }
        let Some(uid_pos) = up.find("UID ") else { continue };
        let Some(uid) = up[uid_pos + 4..]
            .split(|c: char| !c.is_ascii_digit())
            .next()
            .and_then(|s| s.parse::<u32>().ok())
        else {
            continue;
        };
        let flags_slice = up
            .find("FLAGS (")
            .and_then(|p| up[p + 7..].split(')').next())
            .unwrap_or("");
        let unread = !flags_slice.contains("\\SEEN");
        let starred = flags_slice.contains("\\FLAGGED");
        out.push((uid, unread, starred));
    }
    out
}

/// 智能增量同步：
/// 1) CONDSTORE HIGHESTMODSEQ 未变 → 0 FETCH 零流量直接返回 None
/// 2) CONDSTORE 仅标记变化 → CHANGEDSINCE 增量只拉变更标记
/// 3) 后台轮询且 UIDNEXT/EXISTS 未变（5 分钟内核对过）→ 0 FETCH 直接返回 None
/// 4) 正常窗口同步：小邮件批量 BODY.PEEK[]，大邮件走 BODYSTRUCTURE 跳过附件
fn sync_in_session<T: Read + Write>(
    s: &mut imap::Session<T>,
    account_id: Option<&str>,
    caps: &HashSet<String>,
    folder_name: &str,
    kind: &str,
    limit: u32,
    hint: &SyncHint,
    known: &HashSet<u32>,
) -> Result<Option<FolderSync>, String> {
    let has_condstore = caps.contains("CONDSTORE");
    let meta = select_with_meta(s, account_id, folder_name, has_condstore)?;
    let (total, uidvalidity, uidnext, highest_modseq) = (meta.exists, meta.uidvalidity, meta.uidnext, meta.highest_modseq);

    if total == 0 {
        return Ok(Some(FolderSync {
            uidvalidity,
            total: 0,
            uidnext,
            highest_modseq,
            flag_deltas_only: false,
            window: vec![],
            fresh: vec![],
        }));
    }

    let same_validity = hint.uidvalidity == Some(uidvalidity);
    if hint.more == 0 && same_validity && hint.total == total {
        // 快路径 1：CONDSTORE 精确判定无任何变更（新信/删信/已读/星标全都没动）→ 零流量秒返
        if has_condstore && highest_modseq > 0 && hint.highest_modseq == highest_modseq {
            return Ok(None);
        }
        // 快路径 2：CONDSTORE 邮件集合没变（total & uidnext 一致），仅 modseq 推进 → CHANGEDSINCE 只拉变更标记
        if has_condstore
            && highest_modseq > hint.highest_modseq
            && hint.highest_modseq > 0
            && uidnext > 0
            && hint.uidnext == uidnext
        {
            let cmd = format!("UID FETCH 1:* (UID FLAGS) (CHANGEDSINCE {})", hint.highest_modseq);
            match s.run_command_and_read_response(&cmd) {
                Ok(raw) => {
                    let deltas = parse_flag_deltas(&raw);
                    return Ok(Some(FolderSync {
                        uidvalidity,
                        total,
                        uidnext,
                        highest_modseq,
                        flag_deltas_only: true,
                        window: deltas,
                        fresh: vec![],
                    }));
                }
                Err(ref e) if is_stream_clean_err(e) => {
                    // 服务器明确拒绝 CHANGEDSINCE，响应流干净，继续走下方全窗口同步
                }
                Err(e) => {
                    if let Some(id) = account_id {
                        NO_CONDSTORE.lock().unwrap().insert(id.to_string());
                    }
                    return Err(format!("读取增量标记失败：{e}"));
                }
            }
        }
        // 快路径 3：非 CONDSTORE 服务器后台轮询（如 QQ/163），UIDNEXT + EXISTS 未变且 5 分钟内核对过标记 → 零流量跳过
        if hint.quick && hint.recently_checked && uidnext > 0 && hint.uidnext == uidnext {
            return Ok(None);
        }
    }

    let mut out = FolderSync {
        uidvalidity,
        total,
        uidnext,
        highest_modseq,
        flag_deltas_only: false,
        window: vec![],
        fresh: vec![],
    };
    let start = total.saturating_sub(limit) + 1;
    let heads = s
        .fetch(format!("{start}:{total}"), "(UID FLAGS RFC822.SIZE)")
        .map_err(|e| format!("读取邮件列表失败：{e}"))?;
    let mut sizes = HashMap::with_capacity(heads.len());
    for f in heads.iter() {
        let Some(uid) = f.uid else { continue };
        let unread = !f.flags().iter().any(|x| matches!(x, imap::types::Flag::Seen));
        let starred = f.flags().iter().any(|x| matches!(x, imap::types::Flag::Flagged));
        out.window.push((uid, unread, starred));
        if let Some(sz) = f.size {
            sizes.insert(uid, sz);
        }
    }
    let mut small: Vec<u32> = Vec::new();
    let mut large: Vec<u32> = Vec::new();
    for &(uid, _, _) in &out.window {
        if same_validity && known.contains(&uid) {
            continue;
        }
        if sizes.get(&uid).copied().unwrap_or(0) > LARGE_MAIL_BYTES {
            large.push(uid);
        } else {
            small.push(uid);
        }
    }
    small.sort_unstable_by(|a, b| b.cmp(a));
    large.sort_unstable_by(|a, b| b.cmp(a));

    fetch_uids_smart(s, kind, &small, &large, &mut out.fresh)?;
    Ok(Some(out))
}

fn fetch_uids_smart<T: Read + Write>(
    s: &mut imap::Session<T>,
    kind: &str,
    small: &[u32],
    large: &[u32],
    out: &mut Vec<MailItem>,
) -> Result<(), String> {
    for chunk in small.chunks(20) {
        let fetches = s
            .uid_fetch(uid_set(chunk), "(UID FLAGS INTERNALDATE BODY.PEEK[])")
            .map_err(|e| format!("读取邮件失败：{e}"))?;
        for f in fetches.iter() {
            if let (Some(uid), Some(raw)) = (f.uid, f.body()) {
                let d = f.internal_date().map(|x| x.to_rfc3339());
                out.extend(parse_message_with_date(uid, kind, f.flags(), raw, d.as_deref()));
            }
        }
    }
    for &uid in large {
        if let Some(item) = fetch_large_mail(s, kind, uid)? {
            out.push(item);
        }
    }
    Ok(())
}

pub fn sync_folder(
    cfg: &AccountConfig,
    password: &str,
    kind: &str,
    limit: u32,
    hint: &SyncHint,
    known: &HashSet<u32>,
) -> Result<Option<FolderSync>, String> {
    with_session(cfg, password, |s, caps, selected| {
        let folder_name = resolve_folder_cached(&cfg.id, s, kind)?;
        let res = sync_in_session(s, Some(&cfg.id), caps, &folder_name, kind, limit, hint, known);
        if res.is_ok() {
            *selected = Some(folder_name);
        } else {
            *selected = None;
        }
        res
    })
}

/// 把用户搜索词转成 IMAP UID SEARCH 条件（支持 from: / subject: / is:unread / is:starred / 自由词）
fn build_imap_search_query(query: &str) -> (String, bool) {
    let mut parts: Vec<String> = Vec::new();
    let mut non_ascii = false;
    let quote = |s: &str| format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\""));

    for tok in query.split_whitespace() {
        if !tok.is_ascii() {
            non_ascii = true;
        }
        if let Some((k, v)) = tok.split_once(':') {
            let val = v.trim();
            if !val.is_empty() {
                match k.to_ascii_lowercase().as_str() {
                    "from" | "发件人" => {
                        parts.push(format!("FROM {}", quote(val)));
                        continue;
                    }
                    "to" | "收件人" => {
                        parts.push(format!("TO {}", quote(val)));
                        continue;
                    }
                    "subject" | "主题" => {
                        parts.push(format!("SUBJECT {}", quote(val)));
                        continue;
                    }
                    "is" => match val.to_ascii_lowercase().as_str() {
                        "unread" | "未读" => {
                            parts.push("UNSEEN".into());
                            continue;
                        }
                        "read" | "已读" => {
                            parts.push("SEEN".into());
                            continue;
                        }
                        "starred" | "star" | "星标" => {
                            parts.push("FLAGGED".into());
                            continue;
                        }
                        _ => {}
                    },
                    "has" | "folder" | "in" => continue,
                    _ => {}
                }
            }
        }
        parts.push(format!("TEXT {}", quote(tok)));
    }
    if parts.is_empty() {
        parts.push("ALL".into());
    }
    (parts.join(" "), non_ascii)
}

/// 在 IMAP 服务器端搜索全量历史邮件（突破本地 100 封窗口），只拉取本地缺失的最新 40 封命中邮件
fn search_in_session<T: Read + Write>(
    s: &mut imap::Session<T>,
    folder_name: &str,
    kind: &str,
    query: &str,
    known: &HashSet<u32>,
    limit: usize,
) -> Result<(Vec<u32>, Vec<MailItem>), String> {
    s.select(folder_name).map_err(|e| format!("打开文件夹失败：{e}"))?;
    let (expr, non_ascii) = build_imap_search_query(query);
    let uids_set = if non_ascii {
        match s.uid_search(format!("CHARSET UTF-8 {expr}")) {
            Ok(v) => v,
            Err(ref e) if is_stream_clean_err(e) => s.uid_search(&expr).map_err(|e| format!("服务器搜索失败：{e}"))?,
            Err(e) => return Err(format!("服务器搜索失败：{e}")),
        }
    } else {
        s.uid_search(&expr).map_err(|e| format!("服务器搜索失败：{e}"))?
    };
    let mut matched: Vec<u32> = uids_set.into_iter().collect();
    matched.sort_unstable_by(|a, b| b.cmp(a));
    matched.truncate(limit);

    let missing: Vec<u32> = matched.iter().copied().filter(|u| !known.contains(u)).collect();
    let mut fetched = Vec::new();
    if !missing.is_empty() {
        let heads = s
            .uid_fetch(uid_set(&missing), "(UID RFC822.SIZE)")
            .map_err(|e| format!("读取搜索结果大小失败：{e}"))?;
        let mut sizes = HashMap::new();
        for f in heads.iter() {
            if let (Some(u), Some(sz)) = (f.uid, f.size) {
                sizes.insert(u, sz);
            }
        }
        let (mut small, mut large) = (Vec::new(), Vec::new());
        for u in missing {
            if sizes.get(&u).copied().unwrap_or(0) > LARGE_MAIL_BYTES {
                large.push(u);
            } else {
                small.push(u);
            }
        }
        fetch_uids_smart(s, kind, &small, &large, &mut fetched)?;
    }
    Ok((matched, fetched))
}

pub fn search_server(
    cfg: &AccountConfig,
    password: &str,
    kind: &str,
    query: &str,
    known: &HashSet<u32>,
    limit: usize,
) -> Result<(Vec<u32>, Vec<MailItem>), String> {
    with_session(cfg, password, |s, _caps, selected| {
        let folder_name = resolve_folder_cached(&cfg.id, s, kind)?;
        let res = search_in_session(s, &folder_name, kind, query, known, limit);
        if res.is_ok() {
            *selected = Some(folder_name);
        } else {
            *selected = None;
        }
        res
    })
}

/// 批量仅拉取指定 UID 列表的原始邮件头（BODY.PEEK[HEADER]），用于老缓存无损升级后极速回填认证与退订头
pub fn fetch_headers_only(
    cfg: &AccountConfig,
    password: &str,
    kind: &str,
    uids: &[u32],
) -> Result<HashMap<u32, Vec<u8>>, String> {
    if uids.is_empty() {
        return Ok(HashMap::new());
    }
    with_session(cfg, password, |s, _caps, selected| {
        let folder_name = resolve_folder_cached(&cfg.id, s, kind)?;
        if selected.as_deref() != Some(folder_name.as_str()) {
            s.select(&folder_name).map_err(|e| format!("打开文件夹失败：{e}"))?;
            *selected = Some(folder_name);
        }
        let mut out = HashMap::with_capacity(uids.len());
        for chunk in uids.chunks(30) {
            let set = uid_set(chunk);
            let fetches = s
                .uid_fetch(&set, "(UID BODY.PEEK[HEADER])")
                .map_err(|e| format!("读取邮件头失败：{e}"))?;
            for f in fetches.iter() {
                if let (Some(uid), Some(hdr)) = (f.uid, f.header()) {
                    out.insert(uid, hdr.to_vec());
                }
            }
        }
        Ok(out)
    })
}

/// 把 UID 列表压缩成 RFC 3501 区间格式（如 `[1,2,3,4,5,9,10]` → `"1:5,9:10"`），大幅缩短命令长度
pub fn uid_set(uids: &[u32]) -> String {
    if uids.is_empty() {
        return String::new();
    }
    let mut sorted = uids.to_vec();
    sorted.sort_unstable();
    sorted.dedup();
    let mut parts: Vec<String> = Vec::new();
    let mut start = sorted[0];
    let mut end = start;
    for &u in &sorted[1..] {
        if u == end + 1 {
            end = u;
        } else {
            parts.push(if start == end { start.to_string() } else { format!("{start}:{end}") });
            start = u;
            end = u;
        }
    }
    parts.push(if start == end { start.to_string() } else { format!("{start}:{end}") });
    parts.join(",")
}

/// 解码单个 IMAP 附件段落
fn decode_part_bytes(raw_part: &[u8], encoding: &str) -> Option<Vec<u8>> {
    let mut synth = Vec::with_capacity(raw_part.len() + 128);
    synth.extend_from_slice(
        format!(
            "MIME-Version: 1.0\r\nContent-Type: application/octet-stream\r\nContent-Transfer-Encoding: {encoding}\r\n\r\n"
        )
        .as_bytes(),
    );
    synth.extend_from_slice(raw_part);
    let msg = MessageParser::default().parse(&synth)?;
    msg.parts.first().map(|p| p.contents().to_vec())
}

/// 在已登录会话里下载单个附件：已知 MIME 段落编号时只拉取该段（BODY.PEEK[sec]），否则退回整封拉取
fn fetch_attachment_in_session<T: Read + Write>(
    s: &mut imap::Session<T>,
    uid: u32,
    index: usize,
    section: Option<&str>,
    encoding: Option<&str>,
    fallback_name: Option<&str>,
) -> Result<(String, Vec<u8>), String> {
    if let (Some(sec), Some(path)) = (section, section.and_then(parse_section)) {
        let query = format!("BODY.PEEK[{sec}]");
        if let Ok(fetches) = s.uid_fetch(uid.to_string(), &query) {
            if let Some(raw_part) = fetches.iter().next().and_then(|f| f.section(&path)) {
                let enc = encoding.unwrap_or("base64");
                if let Some(decoded) = decode_part_bytes(raw_part, enc) {
                    return Ok((fallback_name.unwrap_or("附件").to_string(), decoded));
                }
            }
        }
    }
    let fetches = s.uid_fetch(uid.to_string(), "BODY.PEEK[]").map_err(|e| format!("读取邮件失败：{e}"))?;
    let raw = fetches.iter().next().and_then(|f| f.body()).ok_or("邮件已不存在")?.to_vec();
    let msg = MessageParser::default().parse(&raw).ok_or("邮件解析失败")?;
    let part = msg.attachments().nth(index).ok_or("附件不存在")?;
    Ok((part.attachment_name().unwrap_or("附件").to_string(), part.contents().to_vec()))
}

/// 取出某封邮件的第 index 个附件内容（优先按缓存的 MIME 段落直下，复用长连接）
pub fn fetch_attachment(
    cfg: &AccountConfig,
    password: &str,
    kind: &str,
    uid: u32,
    index: usize,
    section: Option<&str>,
    encoding: Option<&str>,
    fallback_name: Option<&str>,
) -> Result<(String, Vec<u8>), String> {
    with_session(cfg, password, |s, _caps, selected| {
        let name = resolve_folder_cached(&cfg.id, s, kind)?;
        ensure_selected(s, selected, &name)?;
        fetch_attachment_in_session(s, uid, index, section, encoding, fallback_name)
    })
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
    let op = if on { format!("+FLAGS ({name})") } else { format!("-FLAGS ({name})") };
    with_session(cfg, password, |s, _caps, selected| {
        let folder = resolve_folder_cached(&cfg.id, s, kind)?;
        ensure_selected(s, selected, &folder)?;
        for chunk in uids.chunks(UID_CHUNK) {
            s.uid_store(uid_set(chunk), &op).map_err(|e| format!("同步标记失败：{e}"))?;
        }
        Ok(())
    })
}

/// 把邮箱名写成 IMAP 引号字符串。
/// imap 库的 `copy` / `uid_copy` 不会自动加引号（`select`、`append`、`mv` 会），
/// 遇到带空格的文件夹名（如 QQ 邮箱的 “Deleted Messages”）就会发出 `UID COPY 1 Deleted Messages`，
/// 被服务器当成多余参数而报 BAD。
fn quote_mailbox(name: &str) -> String {
    format!("\"{}\"", name.replace('\\', "\\\\").replace('"', "\\\""))
}

/// 清除指定 UID 的邮件。服务器支持 UIDPLUS 时只清这几封，
/// 否则退回普通 EXPUNGE（会连带清掉该文件夹里其他已标记删除的邮件）。
fn expunge_uids<T: Read + Write>(s: &mut imap::Session<T>, has_uidplus: bool, uid_set: &str) -> Result<(), String> {
    let r = if has_uidplus {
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
    caps: &HashSet<String>,
    from: &str,
    target: Option<&str>,
    uids: &[u32],
) -> Result<(), String> {
    s.select(from).map_err(|e| format!("打开文件夹“{from}”失败：{e}"))?;
    let has_move = caps.contains("MOVE");
    let has_uidplus = caps.contains("UIDPLUS");

    for chunk in uids.chunks(UID_CHUNK) {
        let set = uid_set(chunk);
        if let Some(target) = target {
            // 优先用 MOVE（RFC 6851）：原子操作，不留中间状态
            if has_move && s.uid_mv(&set, target).is_ok() {
                continue;
            }
            s.uid_copy(&set, quote_mailbox(target))
                .map_err(|e| format!("移动邮件失败（UID COPY {set} → {target}）：{e}"))?;
        }
        s.uid_store(&set, "+FLAGS (\\Deleted)")
            .map_err(|e| format!("标记删除失败（UID STORE {set}）：{e}"))?;
        expunge_uids(s, has_uidplus, &set)?;
    }
    Ok(())
}

/// 删除：普通文件夹里移入“已删除”（可恢复），已经在“已删除”里的才永久删除
fn delete_target(kind: &str) -> Option<&'static str> {
    (kind != "trash").then_some("trash")
}

pub fn move_mails(cfg: &AccountConfig, password: &str, kind: &str, to: &str, uids: &[u32]) -> Result<(), String> {
    with_session(cfg, password, |s, caps, selected| {
        let from = resolve_folder_cached(&cfg.id, s, kind)?;
        let target = resolve_folder_cached(&cfg.id, s, to)?;
        let r = move_in_session(s, caps, &from, Some(&target), uids);
        *selected = if r.is_ok() { Some(from) } else { None };
        r
    })
}

pub fn delete_mails(cfg: &AccountConfig, password: &str, kind: &str, uids: &[u32]) -> Result<(), String> {
    with_session(cfg, password, |s, caps, selected| {
        let from = resolve_folder_cached(&cfg.id, s, kind)?;
        let target = delete_target(kind).map(|t| resolve_folder_cached(&cfg.id, s, t)).transpose()?;
        let r = move_in_session(s, caps, &from, target.as_deref(), uids);
        *selected = if r.is_ok() { Some(from) } else { None };
        r
    })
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

fn content_type_for(name: &str) -> ContentType {
    ContentType::parse(mime_for_filename(name)).unwrap_or_else(|_| ContentType::parse("application/octet-stream").unwrap())
}

fn angle_id(id: &str) -> String {
    let t = id.trim();
    if t.starts_with('<') && t.ends_with('>') { t.to_string() } else { format!("<{}>", t.trim_matches(['<', '>'])) }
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
    let mut refs: Vec<String> = Vec::new();
    for r in &out.references {
        let clean = r.trim().trim_matches(['<', '>']);
        if !clean.is_empty() && !refs.iter().any(|x| x == clean) {
            refs.push(clean.to_string());
        }
    }
    if let Some(id) = &out.in_reply_to {
        let clean = id.trim().trim_matches(['<', '>']);
        if !clean.is_empty() {
            b = b.in_reply_to(angle_id(clean));
            if !refs.iter().any(|x| x == clean) {
                refs.push(clean.to_string());
            }
        }
    }
    if !refs.is_empty() {
        let joined = refs.iter().map(|r| angle_id(r)).collect::<Vec<_>>().join(" ");
        b = b.references(joined);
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
            let ct = content_type_for(&name);
            mp = mp.singlepart(Attachment::new(name).body(data, ct));
        }
        b.multipart(mp)
    };
    msg.map_err(|e| format!("构建邮件失败：{e}"))
}

/// 删除“草稿箱”里 Message-ID 对应的旧草稿
fn remove_draft<T: Read + Write>(s: &mut imap::Session<T>, has_uidplus: bool, drafts: &str, draft_id: &str) -> Result<(), String> {
    s.select(drafts).map_err(|e| format!("打开草稿箱失败：{e}"))?;
    let query = format!("HEADER Message-ID \"{}\"", draft_message_id(draft_id));
    let uids = s.uid_search(query).map_err(|e| format!("查找草稿失败：{e}"))?;
    if uids.is_empty() {
        return Ok(());
    }
    let list: Vec<u32> = uids.into_iter().collect();
    let set = uid_set(&list);
    s.uid_store(&set, "+FLAGS (\\Deleted)").map_err(|e| format!("删除旧草稿失败：{e}"))?;
    expunge_uids(s, has_uidplus, &set)
}

pub fn send_mail(cfg: &AccountConfig, password: &str, out: &OutMail) -> Result<(), String> {
    if out.to.trim().is_empty() && out.cc.trim().is_empty() && out.bcc.trim().is_empty() {
        return Err("请填写收件人".into());
    }
    let mut extra = Vec::new();
    if let Some(fw) = &out.forward {
        extra = with_session(cfg, password, |s, _caps, selected| {
            let name = resolve_folder_cached(&cfg.id, s, &fw.folder)?;
            ensure_selected(s, selected, &name)?;
            let fetches = s.uid_fetch(fw.uid.to_string(), "BODY.PEEK[]").map_err(|e| format!("读取原邮件失败：{e}"))?;
            let mut got = Vec::new();
            if let Some(raw) = fetches.iter().next().and_then(|f| f.body()) {
                if let Some(msg) = MessageParser::default().parse(raw) {
                    for a in msg.attachments() {
                        got.push((a.attachment_name().unwrap_or("附件").to_string(), a.contents().to_vec()));
                    }
                }
            }
            Ok(got)
        })?;
    }

    let msg = build_message(cfg, out, extra, Some(new_message_id(&cfg.address)))?;
    smtp_transport(cfg, password)?.send(&msg).map_err(|e| format!("发送失败：{e}"))?;

    // 发送成功后的收尾失败不应让用户以为没发出去，所以这里忽略错误
    if cfg.save_sent_copy || out.draft_id.is_some() {
        let formatted = if cfg.save_sent_copy { Some(msg.formatted()) } else { None };
        let draft_id = out.draft_id.clone();
        let _ = with_session(cfg, password, |s, caps, selected| {
            if let Some(raw) = &formatted {
                if let Ok(sent) = resolve_folder_cached(&cfg.id, s, "sent") {
                    let _ = s.append_with_flags(&sent, raw, &[imap::types::Flag::Seen]);
                }
            }
            if let Some(id) = &draft_id {
                if let Ok(drafts) = resolve_folder_cached(&cfg.id, s, "drafts") {
                    if remove_draft(s, caps.contains("UIDPLUS"), &drafts, id).is_ok() {
                        *selected = Some(drafts);
                    }
                }
            }
            Ok(())
        });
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
        references: out.references.clone(),
        forward: None,
        draft_id: None,
        from: None,
    };
    let msg = build_message(cfg, &draft, vec![], Some(draft_message_id(draft_id)))?;
    let raw = msg.formatted();
    with_session(cfg, password, |s, caps, selected| {
        let drafts = resolve_folder_cached(&cfg.id, s, "drafts")?;
        remove_draft(s, caps.contains("UIDPLUS"), &drafts, draft_id)?;
        *selected = Some(drafts.clone());
        s.append_with_flags(&drafts, &raw, &[imap::types::Flag::Draft, imap::types::Flag::Seen])
            .map_err(|e| format!("保存草稿失败：{e}"))?;
        Ok(())
    })
}

pub fn discard_draft(cfg: &AccountConfig, password: &str, draft_id: &str) -> Result<(), String> {
    with_session(cfg, password, |s, caps, selected| {
        let drafts = resolve_folder_cached(&cfg.id, s, "drafts")?;
        remove_draft(s, caps.contains("UIDPLUS"), &drafts, draft_id)?;
        *selected = Some(drafts);
        Ok(())
    })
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
    let (mut s, filter_id) = imap_login(cfg, password)?;
    maybe_send_id(&mut s, &filter_id, &cfg.imap_host)?;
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
            references: vec!["root-0@example.com".into(), "orig-1@example.com".into()],
            forward: None,
            draft_id: None,
            from: None,
        }
    }

    /// 发信组装出的 MIME，应能被收信解析器原样读回
    #[test]
    fn built_message_round_trips_through_parser() {
        let file = OutAttachment { name: "报表.xlsx".into(), data: B64.encode(b"hello-bytes") };
        let msg = build_message(
            &cfg(),
            &out(vec![file], Some("<p>你好，<b>见附件</b>。</p>")),
            vec![("原附件.pdf".into(), vec![1, 2, 3])],
            None,
        )
        .unwrap();
        let raw = msg.formatted();
        let text = String::from_utf8_lossy(&raw).to_string();

        // 回复线程头（完整 References 链）、收件人齐全；密送不能出现在邮件头里
        assert!(text.contains("In-Reply-To: <orig-1@example.com>"), "{text}");
        assert!(text.contains("<root-0@example.com>") && text.contains("<orig-1@example.com>"), "{text}");
        assert!(text.contains("application/pdf"), "PDF 附件应带正确 MIME 类型：{text}");
        assert!(!text.contains("secret@example.com"), "密送地址不能出现在邮件内容里");
        // 但信封里必须仍然包含密送收件人，否则这个人收不到邮件
        let to_envelope: Vec<String> = msg.envelope().to().iter().map(|a| a.to_string()).collect();
        assert!(to_envelope.contains(&"secret@example.com".to_string()), "{to_envelope:?}");

        let item = parse_message(7, "sent", &[], &raw).expect("解析失败");
        assert_eq!(item.uid, 7);
        assert_eq!(item.references, vec!["root-0@example.com", "orig-1@example.com"]);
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
        let raw = b"From: a@b.com\r\nMessage-ID: <c@x>\r\nReferences: <a@x> <b@x> <a@x>\r\nIn-Reply-To: <b@x>\r\n\r\nhi\r\n";
        let item = parse_message(1, "inbox", &[], raw).unwrap();
        assert_eq!(item.references, vec!["a@x", "b@x"]);
        let (a, b) = (new_message_id("me@qq.com"), new_message_id("me@qq.com"));
        assert!(a != b && a.starts_with('<') && a.ends_with("@qq.com>"), "{a}");
    }

    #[test]
    fn cid_inline_images_are_embedded_and_html_style_is_stripped() {
        let raw = concat!(
            "From: a@b.com\r\nSubject: Inline Test\r\nMIME-Version: 1.0\r\n",
            "Content-Type: multipart/mixed; boundary=B\r\n\r\n",
            "--B\r\nContent-Type: multipart/related; boundary=R\r\n\r\n",
            "--R\r\nContent-Type: text/html; charset=utf-8\r\n\r\n",
            "<style>body{color:red;}</style><p>你好&amp;世界</p><img src=\"cid:pic1@x\">\r\n",
            "--R\r\nContent-Type: image/png\r\nContent-ID: <pic1@x>\r\nContent-Disposition: inline; filename=pic.png\r\nContent-Transfer-Encoding: base64\r\n\r\niVBORw0KGgo=\r\n",
            "--R--\r\n",
            "--B\r\nContent-Type: application/pdf\r\nContent-Disposition: attachment; filename=doc.pdf\r\nContent-Transfer-Encoding: base64\r\n\r\nJVBERg==\r\n",
            "--B--\r\n"
        );
        let item = parse_message(1, "inbox", &[], raw.as_bytes()).unwrap();
        // CSS 样式不出现在摘要/纯文本里，HTML 实体正常解码
        assert!(!item.preview.contains("color:red"), "预览不应含 CSS：{:?}", item.preview);
        assert!(item.preview.contains("你好&世界"), "预览应解码实体：{:?}", item.preview);
        // 内嵌图转为 data URI，不再重复列为附件
        let html = item.html.unwrap();
        assert!(html.contains("data:image/png;base64,iVBORw0KGgo="), "{html}");
        assert_eq!(item.attachments.iter().map(|a| a.name.as_str()).collect::<Vec<_>>(), vec!["doc.pdf"]);
    }

    #[test]
    fn uid_set_compresses_consecutive_ranges() {
        assert_eq!(uid_set(&[]), "");
        assert_eq!(uid_set(&[5]), "5");
        assert_eq!(uid_set(&[1, 2, 3, 4, 5]), "1:5");
        assert_eq!(uid_set(&[10, 2, 1, 3, 8, 12, 11, 2]), "1:3,8,10:12");
    }

    #[test]
    fn rfc3339_timestamp_parsing() {
        assert_eq!(parse_rfc3339_ms("1970-01-01T00:00:00Z"), 0);
        assert_eq!(parse_rfc3339_ms("2026-12-22T01:02:03Z"), 1797901323000);
        assert_eq!(parse_rfc3339_ms("2026-12-22T09:02:03+08:00"), 1797901323000);
        assert_eq!(parse_rfc3339_ms("invalid"), 0);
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
    // 模拟 IMAP 服务器：参数个数检查和 QQ 邮箱一样严格，支持 RFC 3501 UID 区间与 BODYSTRUCTURE

    use std::io::{BufRead, BufReader};
    use std::net::TcpListener;
    use std::sync::{Arc, Mutex};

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

    fn expand_uid_set(set: &str) -> Vec<u32> {
        let mut out = Vec::new();
        for part in set.split(',') {
            if let Some((a, b)) = part.split_once(':') {
                let (a, b): (u32, u32) = (a.parse().unwrap(), b.parse().unwrap());
                out.extend(a..=b);
            } else if !part.is_empty() {
                out.push(part.parse().unwrap());
            }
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

    fn spawn_server_ex(
        caps: &'static str,
        reject_move: bool,
        large_uid13: bool,
    ) -> (u16, Arc<Mutex<Vec<String>>>, std::thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let log = Arc::new(Mutex::new(Vec::new()));
        let log2 = log.clone();
        let h = std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut w = stream.try_clone().unwrap();
            let mut lines = BufReader::new(stream).lines();
            w.write_all(b"* OK ready\r\n").unwrap();
            while let Some(Ok(line)) = lines.next() {
                let (tag, cmd) = line.split_once(' ').unwrap_or((&line, ""));
                log2.lock().unwrap().push(cmd.to_string());
                let t = tokens(cmd);
                let up: Vec<String> = t.iter().map(|x| x.to_uppercase()).collect();
                let bad = |why: &str| format!("{tag} BAD [CLIENTBUG] {why}\r\n");
                let reply = match up.first().map(String::as_str) {
                    Some("LOGIN") => format!("{tag} OK logged in\r\n"),
                    Some("CAPABILITY") => {
                        let sep = if caps.is_empty() { "" } else { " " };
                        format!("* CAPABILITY IMAP4rev1{sep}{caps}\r\n{tag} OK done\r\n")
                    }
                    Some("LIST") => format!(
                        "* LIST (\\HasNoChildren) \"/\" \"INBOX\"\r\n* LIST (\\HasNoChildren \\Trash) \"/\" \"Deleted Messages\"\r\n{tag} OK done\r\n"
                    ),
                    Some("ID") => format!("* ID (\"name\" \"Mock\")\r\n{tag} OK done\r\n"),
                    Some("SELECT") if t.len() == 2 || (t.len() == 3 && up[2] == "(CONDSTORE)") => {
                        let modseq = if caps.contains("CONDSTORE") {
                            "* OK [HIGHESTMODSEQ 42] ok\r\n"
                        } else {
                            ""
                        };
                        format!("* 3 EXISTS\r\n* OK [UIDVALIDITY 1] ok\r\n* OK [UIDNEXT 14] ok\r\n{modseq}{tag} OK [READ-WRITE] done\r\n")
                    }
                    Some("SELECT") => bad("SELECT parameters."),
                    Some("FETCH") => {
                        let (a, b) = t[1].split_once(':').unwrap();
                        let (a, b): (u32, u32) = (a.parse().unwrap(), b.parse().unwrap());
                        let mut r = String::new();
                        for n in a..=b {
                            let uid = n + 10;
                            let sz = if large_uid13 && uid == 13 { 2_000_000 } else { 1024 };
                            r += &format!("* {n} FETCH (UID {uid} FLAGS ({}) RFC822.SIZE {sz})\r\n", flags_of(uid));
                        }
                        format!("{r}{tag} OK done\r\n")
                    }
                    Some("UID") => match up.get(1).map(String::as_str) {
                        Some("SEARCH") => format!("* SEARCH 11 13\r\n{tag} OK search done\r\n"),
                        Some("FETCH") => {
                            let mut r = String::new();
                            let query_rest = cmd.to_uppercase();
                            if query_rest.contains("CHANGEDSINCE") {
                                r += "* 2 FETCH (UID 12 FLAGS (\\Seen \\Flagged))\r\n";
                                format!("{r}{tag} OK done\r\n")
                            } else {
                            for uid in expand_uid_set(&t[2]) {
                                let seq = uid.saturating_sub(10).max(1);
                                if query_rest.contains("BODYSTRUCTURE") {
                                    let hdr = "From: boss@corp.com\r\nSubject: Big File\r\nDate: Tue, 22 Dec 2026 01:02:03 +0000\r\n\r\n";
                                    let bs = "((\"TEXT\" \"PLAIN\" (\"CHARSET\" \"UTF-8\") NIL NIL \"8BIT\" 11 1 NIL NIL NIL NIL)(\"APPLICATION\" \"PDF\" (\"NAME\" \"big.pdf\") NIL NIL \"BASE64\" 2000000 NIL (\"ATTACHMENT\" (\"FILENAME\" \"big.pdf\")) NIL NIL) \"MIXED\")";
                                    r += &format!(
                                        "* {seq} FETCH (UID {uid} FLAGS ({}) BODYSTRUCTURE {bs} BODY[HEADER] {{{}}}\r\n{hdr})\r\n",
                                        flags_of(uid),
                                        hdr.len()
                                    );
                                } else if query_rest.contains("BODY.PEEK[1]") {
                                    let txt = "hello large";
                                    r += &format!("* {seq} FETCH (UID {uid} BODY[1] {{{}}}\r\n{txt})\r\n", txt.len());
                                } else if query_rest.contains("BODY.PEEK[2]") {
                                    let b64 = "JVBERg==";
                                    r += &format!("* {seq} FETCH (UID {uid} BODY[2] {{{}}}\r\n{b64})\r\n", b64.len());
                                } else if query_rest.contains("RFC822.SIZE") && !query_rest.contains("BODY") {
                                    r += &format!("* {seq} FETCH (UID {uid} RFC822.SIZE 1024)\r\n");
                                } else {
                                    let body = format!("From: a@b.com\r\nSubject: mail {uid}\r\n\r\nhello\r\n");
                                    r += &format!(
                                        "* {seq} FETCH (UID {uid} FLAGS ({}) BODY[] {{{}}}\r\n{body})\r\n",
                                        flags_of(uid),
                                        body.len()
                                    );
                                }
                            }
                            format!("{r}{tag} OK done\r\n")
                            }
                        }
                        Some("COPY") | Some("MOVE") if t.len() != 4 => bad("UID parameters. Check syntax and keep the command short enough"),
                        Some("MOVE") if reject_move => format!("{tag} NO MOVE not allowed here\r\n"),
                        Some("COPY") | Some("MOVE") if t[3] != "Deleted Messages" => format!("{tag} NO [TRYCREATE] no such mailbox\r\n"),
                        Some("STORE") => format!("* 1 FETCH (UID {} FLAGS (\\Deleted))\r\n{tag} OK done\r\n", t[2]),
                        Some("EXPUNGE") => format!("* 1 EXPUNGE\r\n{tag} OK done\r\n"),
                        _ => format!("{tag} OK done\r\n"),
                    },
                    Some("EXPUNGE") => format!("* 1 EXPUNGE\r\n{tag} OK done\r\n"),
                    Some("NOOP") => format!("{tag} OK NOOP completed\r\n"),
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

    fn spawn_server(caps: &'static str, reject_move: bool) -> (u16, Arc<Mutex<Vec<String>>>, std::thread::JoinHandle<()>) {
        spawn_server_ex(caps, reject_move, false)
    }

    fn connect(port: u16) -> imap::Session<std::net::TcpStream> {
        let stream = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
        imap::Client::new(stream).login("u", "p").map_err(|e| e.0).unwrap()
    }

    fn run_delete(caps: &'static str, reject_move: bool, kind: &str) -> (Result<(), String>, Vec<String>) {
        let (port, log, h) = spawn_server(caps, reject_move);
        let mut s = connect(port);
        let c = read_caps(&mut s, "test");
        let from = resolve_folder(&mut s, kind).unwrap();
        let target = delete_target(kind).map(|k| resolve_folder(&mut s, k).unwrap());
        let r = move_in_session(&mut s, &c, &from, target.as_deref(), &[5]);
        let _ = s.logout();
        h.join().unwrap();
        let cmds = log.lock().unwrap().clone();
        (r, cmds)
    }

    #[test]
    fn mock_server_is_as_strict_as_the_real_one() {
        let (port, _log, h) = spawn_server("UIDPLUS", false);
        let mut s = connect(port);
        let err = s.uid_copy("5", "Deleted Messages").unwrap_err().to_string();
        assert!(err.contains("CLIENTBUG") && err.contains("UID parameters"), "{err}");
        assert!(s.uid_copy("5", quote_mailbox("Deleted Messages")).is_ok());
        let _ = s.logout();
        h.join().unwrap();
    }

    #[test]
    fn delete_quotes_folder_names_with_spaces_when_copying() {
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
        assert!(cmds.contains(&"SELECT \"Deleted Messages\"".to_string()), "{cmds:#?}");
    }

    fn run_sync(limit: u32, validity: Option<u32>, known: &[u32]) -> (FolderSync, Vec<String>) {
        let (port, log, h) = spawn_server("", false);
        let mut s = connect(port);
        let hint = SyncHint { uidvalidity: validity, ..Default::default() };
        let r = sync_in_session(&mut s, None, &HashSet::new(), "INBOX", "inbox", limit, &hint, &known.iter().copied().collect())
            .unwrap()
            .unwrap();
        let _ = s.logout();
        h.join().unwrap();
        let cmds = log.lock().unwrap().clone();
        (r, cmds)
    }

    #[test]
    fn id_handshake_with_untagged_id_response_does_not_desync_tags() {
        let (port, log, h) = spawn_server("ID", false);
        let tcp = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
        let (stream, filter_id) = IdFilterStream::new(tcp);
        let mut s = imap::Client::new(stream).login("u", "p").map_err(|e| e.0).unwrap();
        let _ = read_caps(&mut s, "netease-test");
        // 非网易域名跳过 ID，不发多余命令
        maybe_send_id(&mut s, &filter_id, "imap.qq.com").unwrap();
        // 网易域名发 ID：服务器回复 `* ID (...)` + `a3 OK`，经 IdFilterStream 平滑消费后下一条 a4 命令不 panic
        maybe_send_id(&mut s, &filter_id, "imap.163.com").unwrap();
        s.select("INBOX").unwrap();
        s.noop().unwrap();
        let _ = s.logout();
        h.join().unwrap();
        let cmds = log.lock().unwrap().clone();
        assert_eq!(cmds.iter().filter(|c| c.starts_with("ID ")).count(), 1, "{cmds:#?}");
        assert!(cmds.iter().any(|c| c == "NOOP"), "{cmds:#?}");
    }

    #[test]
    fn condstore_skips_unchanged_and_uses_changedsince_for_flag_deltas() {
        // 1. HIGHESTMODSEQ 完全一致 → 零 FETCH 直接跳过
        let (port, log, h) = spawn_server("CONDSTORE", false);
        let mut s = connect(port);
        let caps = read_caps(&mut s, "condstore-test");
        let unchanged_hint = SyncHint {
            uidvalidity: Some(1),
            total: 3,
            uidnext: 14,
            highest_modseq: 42,
            ..Default::default()
        };
        assert!(sync_in_session(&mut s, None, &caps, "INBOX", "inbox", 100, &unchanged_hint, &HashSet::from([11, 12, 13])).unwrap().is_none());
        let _ = s.logout();
        h.join().unwrap();
        let cmds = log.lock().unwrap().clone();
        assert!(!cmds.iter().any(|c| c.contains("FETCH")), "无变化时不应发任何 FETCH：{cmds:#?}");

        // 2. HIGHESTMODSEQ 推进（30 -> 42）但 total & uidnext 相同 → 只发 CHANGEDSINCE
        let (port, log, h) = spawn_server("CONDSTORE", false);
        let mut s = connect(port);
        let caps = read_caps(&mut s, "condstore-test");
        let delta_hint = SyncHint {
            uidvalidity: Some(1),
            total: 3,
            uidnext: 14,
            highest_modseq: 30,
            ..Default::default()
        };
        let sync = sync_in_session(&mut s, None, &caps, "INBOX", "inbox", 100, &delta_hint, &HashSet::from([11, 12, 13]))
            .unwrap()
            .unwrap();
        assert!(sync.flag_deltas_only);
        assert_eq!(sync.highest_modseq, 42);
        assert_eq!(sync.window, vec![(12, false, true)]);
        let _ = s.logout();
        h.join().unwrap();
        let cmds = log.lock().unwrap().clone();
        assert!(cmds.iter().any(|c| c.contains("CHANGEDSINCE 30")), "{cmds:#?}");
    }

    #[test]
    fn uidnext_quick_skip_and_server_search() {
        let (port, log, h) = spawn_server("", false);
        let mut s = connect(port);
        let hint = SyncHint {
            uidvalidity: Some(1),
            total: 3,
            uidnext: 14,
            recently_checked: true,
            quick: true,
            ..Default::default()
        };
        assert!(sync_in_session(&mut s, None, &HashSet::new(), "INBOX", "inbox", 100, &hint, &HashSet::from([11, 12, 13])).unwrap().is_none());
        // 服务器端历史搜索：只补拉本地还没有的 UID 11（13 已在 known 里）
        let (matched, fetched) = search_in_session(&mut s, "INBOX", "inbox", "from:boss 报表", &HashSet::from([13]), 40).unwrap();
        assert_eq!(matched, vec![13, 11]);
        assert_eq!(fetched.iter().map(|m| m.uid).collect::<Vec<_>>(), vec![11]);
        let _ = s.logout();
        h.join().unwrap();
        let cmds = log.lock().unwrap().clone();
        assert!(cmds.iter().any(|c| c.starts_with("UID SEARCH CHARSET UTF-8 FROM \"boss\" TEXT \"报表\"")), "{cmds:#?}");
    }

    #[test]
    fn first_sync_downloads_the_window_and_reads_flags() {
        let (r, cmds) = run_sync(2, None, &[]);
        assert_eq!((r.uidvalidity, r.total), (1, 3));
        assert_eq!(r.window, vec![(12, true, true), (13, true, false)]);
        let uids: Vec<u32> = r.fresh.iter().map(|m| m.uid).collect();
        assert_eq!(uids, vec![12, 13]);
        assert_eq!(r.fresh[0].subject, "mail 12");
        assert!(r.fresh[0].starred && r.fresh[0].unread);
        assert!(cmds.contains(&"FETCH 2:3 (UID FLAGS RFC822.SIZE)".to_string()), "{cmds:#?}");
    }

    #[test]
    fn incremental_sync_downloads_only_missing_mail() {
        let (r, cmds) = run_sync(100, Some(1), &[12, 13]);
        assert_eq!(r.window.len(), 3);
        assert_eq!(r.window[0], (11, false, false));
        assert_eq!(r.fresh.iter().map(|m| m.uid).collect::<Vec<_>>(), vec![11]);
        assert!(cmds.iter().any(|c| c.starts_with("UID FETCH 11") && c.contains("BODY.PEEK[]")), "{cmds:#?}");
        let (r, cmds) = run_sync(100, Some(1), &[11, 12, 13]);
        assert!(r.fresh.is_empty() && !cmds.iter().any(|c| c.contains("BODY")), "{cmds:#?}");
    }

    #[test]
    fn large_mail_skips_attachment_during_sync_and_fetches_single_section_on_demand() {
        let (port, log, h) = spawn_server_ex("", false, true);
        let mut s = connect(port);
        let r = sync_in_session(&mut s, None, &HashSet::new(), "INBOX", "inbox", 1, &SyncHint::default(), &HashSet::new())
            .unwrap()
            .unwrap();
        assert_eq!(r.fresh.len(), 1);
        let m = &r.fresh[0];
        assert_eq!(m.uid, 13);
        assert_eq!(m.subject, "Big File");
        assert_eq!(m.body.trim(), "hello large");
        assert_eq!(m.attachments.len(), 1);
        assert_eq!(m.attachments[0].name, "big.pdf");
        assert_eq!(m.attachments[0].section.as_deref(), Some("2"));
        assert_eq!(m.attachments[0].encoding.as_deref(), Some("base64"));

        // 按段下载附件：只请求 BODY.PEEK[2]，绝不下载整封 2MB 邮件
        let (name, bytes) = fetch_attachment_in_session(
            &mut s,
            13,
            0,
            m.attachments[0].section.as_deref(),
            m.attachments[0].encoding.as_deref(),
            Some(&m.attachments[0].name),
        )
        .unwrap();
        assert_eq!(name, "big.pdf");
        assert_eq!(bytes, b"%PDF");

        let _ = s.logout();
        h.join().unwrap();
        let cmds = log.lock().unwrap().clone();
        assert!(!cmds.iter().any(|c| c.contains("BODY.PEEK[]")), "大邮件同步和单附件下载都不应拉取整封邮件：{cmds:#?}");
        assert!(cmds.iter().any(|c| c.contains("BODYSTRUCTURE")), "{cmds:#?}");
        assert!(cmds.iter().any(|c| c.contains("BODY.PEEK[1]")), "{cmds:#?}");
        assert!(cmds.iter().any(|c| c.contains("BODY.PEEK[2]")), "{cmds:#?}");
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
        let c = read_caps(&mut s, "move-test");
        let uids: Vec<u32> = (1..=150).collect();
        move_in_session(&mut s, &c, "INBOX", Some("Deleted Messages"), &uids).unwrap();
        let _ = s.logout();
        h.join().unwrap();
        let cmds = log.lock().unwrap().clone();
        let moves: Vec<_> = cmds.iter().filter(|c| c.starts_with("UID MOVE")).collect();
        assert_eq!(moves.len(), 2, "{cmds:#?}");
        // 区间压缩后命令极短：UID MOVE 1:100 / UID MOVE 101:150
        assert_eq!(moves[0], "UID MOVE 1:100 \"Deleted Messages\"");
        assert_eq!(moves[1], "UID MOVE 101:150 \"Deleted Messages\"");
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
