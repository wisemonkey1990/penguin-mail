use crate::mail::{
    draft_message_id, parse_rfc3339_ms, AttachmentItem, FolderSync, MailBody, MailItem, MailSummary, OutMail,
};
use crate::security::{MailSecurity, UnsubscribeInfo};
use flate2::read::ZlibDecoder;
use flate2::write::ZlibEncoder;
use flate2::Compression;
use rusqlite::{params, types::Value as SqlValue, Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// 6：新增 meta_ver 标记，支持从旧版无损升级后按需自动回填既有缓存邮件的退订与安全头
const CACHE_VERSION: i32 = 6;
/// HTML 超过此字节数才启用 zlib 压缩，避免极短内容反向膨胀
const COMPRESS_MIN_BYTES: usize = 256;

/// 本地邮件缓存：离线可读、启动秒开、HTML 透明压缩、离线待发箱、支持操作符 + 全文搜索
pub struct Store {
    conn: Mutex<Connection>,
    path: PathBuf,
}

/// 文件夹同步水位（用于 CONDSTORE / UIDNEXT 零流量快跳）
#[derive(Clone, Debug, Default)]
pub struct FolderMeta {
    pub uidvalidity: Option<u32>,
    pub total: u32,
    pub uidnext: u32,
    pub highest_modseq: u64,
    pub checked_at: i64,
    pub known: HashSet<u32>,
}

/// 离线待发箱 / 定时发送条目（send_at == 0 为失败重试待发，> 0 为定时发送 Unix 毫秒时间戳）
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct OutboxEntry {
    pub id: String,
    pub account_id: String,
    pub created_at: String,
    pub send_at: i64,
    pub attempts: u32,
    pub last_error: String,
    pub out: OutMail,
}

/// 自定义彩色标签
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct LabelItem {
    pub id: String,
    pub name: String,
    pub color: String,
}

/// 跟进提醒 / 等回复追踪条目
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct FollowUpEntry {
    pub account_id: String,
    pub message_id: String,
    pub folder: String,
    pub uid: u32,
    pub subject: String,
    pub peer: String,
    /// 到期提醒时间戳（Unix 毫秒）
    pub due_at: i64,
    /// "open" | "due" | "replied" | "done"
    pub status: String,
    pub updated_at: i64,
}

/// 等待自动回填邮件头（安全检测 + 退订入口）的本地旧缓存条目
#[derive(Clone, Debug)]
pub struct BackfillRow {
    pub uid: u32,
    pub from_name: String,
    pub from_address: String,
    pub html: Option<String>,
    pub attachment_names: Vec<String>,
}

/// 缓存空间体检统计
#[derive(Serialize, Clone, Debug)]
pub struct StorageStats {
    pub db_bytes: u64,
    pub mail_count: u64,
    pub html_count: u64,
    pub html_raw_bytes: u64,
    pub html_stored_bytes: u64,
    pub outbox_count: u64,
}

fn err(e: rusqlite::Error) -> String {
    format!("本地缓存错误：{e}")
}

fn now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}

fn escape_like(q: &str) -> String {
    format!("%{}%", q.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_"))
}

fn fts_phrase(q: &str) -> String {
    format!("\"{}\"", q.replace('"', "\"\""))
}

fn compress_html(html: &str) -> (SqlValue, i32, i64) {
    let raw_len = html.len() as i64;
    if html.len() < COMPRESS_MIN_BYTES {
        return (SqlValue::Text(html.to_string()), 0, raw_len);
    }
    let mut enc = ZlibEncoder::new(Vec::with_capacity(html.len() / 3), Compression::fast());
    if enc.write_all(html.as_bytes()).is_ok() {
        if let Ok(buf) = enc.finish() {
            if buf.len() + 16 < html.len() {
                return (SqlValue::Blob(buf), 1, raw_len);
            }
        }
    }
    (SqlValue::Text(html.to_string()), 0, raw_len)
}

fn decode_html(val: SqlValue, compressed: i32) -> Option<String> {
    match (val, compressed) {
        (SqlValue::Null, _) => None,
        (SqlValue::Text(s), _) => Some(s),
        (SqlValue::Blob(b), 1) => {
            let mut dec = ZlibDecoder::new(&b[..]);
            let mut out = String::new();
            dec.read_to_string(&mut out).ok()?;
            Some(out)
        }
        (SqlValue::Blob(b), _) => String::from_utf8(b).ok(),
        _ => None,
    }
}

fn row_to_summary(r: &rusqlite::Row<'_>) -> rusqlite::Result<MailSummary> {
    let refs_json: String = r.get(4)?;
    let atts_json: String = r.get(17)?;
    let sec_json: String = r.get(18)?;
    let unsub_json: String = r.get(19)?;
    Ok(MailSummary {
        account: r.get(0)?,
        folder: r.get(1)?,
        uid: r.get(2)?,
        message_id: r.get(3)?,
        references: serde_json::from_str(&refs_json).unwrap_or_default(),
        from_name: r.get(5)?,
        from_address: r.get(6)?,
        to: r.get(7)?,
        cc: r.get(8)?,
        delivered_to: r.get(9)?,
        subject: r.get(10)?,
        preview: r.get(11)?,
        date: r.get(12)?,
        ts: r.get(13)?,
        unread: r.get::<_, i32>(14)? != 0,
        starred: r.get::<_, i32>(15)? != 0,
        attachments: serde_json::from_str(&atts_json).unwrap_or_default(),
        security: if sec_json.is_empty() { None } else { serde_json::from_str::<MailSecurity>(&sec_json).ok() },
        unsubscribe: if unsub_json.is_empty() { None } else { serde_json::from_str::<UnsubscribeInfo>(&unsub_json).ok() },
        labels: vec![],
    })
}

const SUMMARY_COLS: &str = "m.account, m.folder, m.uid, m.message_id, m.references_json, \
    m.from_name, m.from_address, m.to_addr, m.cc_addr, m.delivered_to, \
    m.subject, m.preview, m.date, m.date_ts, m.unread, m.starred, m.has_att, m.attachments_json, \
    m.security_json, m.unsub_json";

/// 解析搜索框里的操作符（from: / to: / subject: / label: / is:unread / is:read / is:starred / has:attachment / folder:）与自由词
#[derive(Default, Debug)]
struct SearchSpec {
    from: Vec<String>,
    to: Vec<String>,
    subject: Vec<String>,
    labels: Vec<String>,
    folder: Option<String>,
    unread: Option<bool>,
    starred: Option<bool>,
    has_att: bool,
    fts_terms: Vec<String>,
    short_terms: Vec<String>,
}

fn parse_search(query: &str, has_attachment: bool) -> SearchSpec {
    let mut spec = SearchSpec { has_att: has_attachment, ..Default::default() };
    let mut tokens: Vec<String> = Vec::new();
    let mut cur = String::new();
    let mut in_quotes = false;
    for c in query.trim().chars() {
        match c {
            '"' => in_quotes = !in_quotes,
            c if c.is_whitespace() && !in_quotes => {
                if !cur.is_empty() {
                    tokens.push(std::mem::take(&mut cur));
                }
            }
            _ => cur.push(c),
        }
    }
    if !cur.is_empty() {
        tokens.push(cur);
    }

    for tok in tokens {
        if let Some((k, v)) = tok.split_once(':') {
            let val = v.trim();
            if !val.is_empty() {
                match k.to_ascii_lowercase().as_str() {
                    "from" | "发件人" => {
                        spec.from.push(val.to_string());
                        continue;
                    }
                    "to" | "收件人" => {
                        spec.to.push(val.to_string());
                        continue;
                    }
                    "subject" | "主题" => {
                        spec.subject.push(val.to_string());
                        continue;
                    }
                    "label" | "tag" | "标签" => {
                        spec.labels.push(val.to_string());
                        continue;
                    }
                    "folder" | "in" => {
                        let mapped = match val.to_ascii_lowercase().as_str() {
                            "inbox" | "收件箱" => Some("inbox"),
                            "sent" | "已发送" => Some("sent"),
                            "drafts" | "draft" | "草稿箱" => Some("drafts"),
                            "junk" | "spam" | "垃圾邮件" => Some("junk"),
                            "trash" | "已删除" => Some("trash"),
                            _ => None,
                        };
                        if let Some(f) = mapped {
                            spec.folder = Some(f.to_string());
                            continue;
                        }
                    }
                    "is" => match val.to_ascii_lowercase().as_str() {
                        "unread" | "未读" => {
                            spec.unread = Some(true);
                            continue;
                        }
                        "read" | "已读" => {
                            spec.unread = Some(false);
                            continue;
                        }
                        "starred" | "star" | "星标" => {
                            spec.starred = Some(true);
                            continue;
                        }
                        _ => {}
                    },
                    "has" => match val.to_ascii_lowercase().as_str() {
                        "attachment" | "att" | "file" | "附件" => {
                            spec.has_att = true;
                            continue;
                        }
                        _ => {}
                    },
                    _ => {}
                }
            }
        }
        if tok.chars().count() >= 3 {
            spec.fts_terms.push(tok);
        } else {
            spec.short_terms.push(tok);
        }
    }
    spec
}

impl SearchSpec {
    fn is_empty(&self) -> bool {
        self.from.is_empty()
            && self.to.is_empty()
            && self.subject.is_empty()
            && self.labels.is_empty()
            && self.folder.is_none()
            && self.unread.is_none()
            && self.starred.is_none()
            && !self.has_att
            && self.fts_terms.is_empty()
            && self.short_terms.is_empty()
    }
}

/// 抽取正文末尾落款区域（去掉引用原文后最多保留最后 12 行，供通讯录候选提取用）
fn extract_tail_lines(body: &str) -> String {
    let mut lines: Vec<&str> = Vec::new();
    for raw in body.lines() {
        let t = raw.trim();
        if t.is_empty() {
            continue;
        }
        let lower = t.to_ascii_lowercase();
        if t.starts_with('>')
            || t.starts_with("---")
            || lower.starts_with("from:")
            || t.starts_with("发件人:")
            || t.starts_with("发件人：")
            || t.ends_with("写道:")
            || t.ends_with("写道：")
        {
            break;
        }
        lines.push(t);
    }
    let start = lines.len().saturating_sub(12);
    lines[start..].join("\n")
}

fn ensure_column(conn: &Connection, table: &str, column: &str, ddl: &str) -> Result<(), String> {
    let mut stmt = conn.prepare(&format!("PRAGMA table_info({table})")).map_err(err)?;
    let has = stmt
        .query_map([], |r| r.get::<_, String>(1))
        .map_err(err)?
        .filter_map(|r| r.ok())
        .any(|c| c == column);
    if !has {
        conn.execute(&format!("ALTER TABLE {table} ADD COLUMN {column} {ddl}"), []).map_err(err)?;
    }
    Ok(())
}

impl Store {
    pub fn open(path: &Path) -> Result<Self, String> {
        let mut conn = Connection::open(path).map_err(err)?;
        conn.execute_batch(
            "PRAGMA journal_mode=WAL;
             PRAGMA synchronous=NORMAL;
             PRAGMA temp_store=MEMORY;
             PRAGMA cache_size=-16000;
             PRAGMA mmap_size=67108864;
             PRAGMA busy_timeout=5000;

             CREATE TABLE IF NOT EXISTS mails_v2(
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                account TEXT NOT NULL,
                folder TEXT NOT NULL,
                uid INTEGER NOT NULL,
                message_id TEXT NOT NULL DEFAULT '',
                references_json TEXT NOT NULL DEFAULT '[]',
                from_name TEXT NOT NULL DEFAULT '',
                from_address TEXT NOT NULL DEFAULT '',
                to_addr TEXT NOT NULL DEFAULT '',
                cc_addr TEXT NOT NULL DEFAULT '',
                delivered_to TEXT NOT NULL DEFAULT '',
                subject TEXT NOT NULL DEFAULT '',
                preview TEXT NOT NULL DEFAULT '',
                date TEXT NOT NULL DEFAULT '',
                date_ts INTEGER NOT NULL DEFAULT 0,
                unread INTEGER NOT NULL DEFAULT 0,
                starred INTEGER NOT NULL DEFAULT 0,
                has_att INTEGER NOT NULL DEFAULT 0,
                attachments_json TEXT NOT NULL DEFAULT '[]',
                security_json TEXT NOT NULL DEFAULT '',
                unsub_json TEXT NOT NULL DEFAULT '',
                meta_ver INTEGER NOT NULL DEFAULT 0,
                UNIQUE(account, folder, uid)
             );
             CREATE INDEX IF NOT EXISTS idx_mails_v2_folder ON mails_v2(account, folder, date_ts DESC, uid DESC);
             CREATE INDEX IF NOT EXISTS idx_mails_v2_msgid ON mails_v2(account, message_id);
             CREATE INDEX IF NOT EXISTS idx_mails_v2_date ON mails_v2(date_ts DESC, uid DESC);

             CREATE TABLE IF NOT EXISTS mail_bodies(
                mail_id INTEGER PRIMARY KEY,
                body TEXT NOT NULL,
                html BLOB,
                html_z INTEGER NOT NULL DEFAULT 0,
                html_raw_len INTEGER NOT NULL DEFAULT 0
             );

             CREATE VIRTUAL TABLE IF NOT EXISTS mails_fts_v2 USING fts5(
                text,
                tokenize='trigram'
             );

             CREATE TABLE IF NOT EXISTS folders(
                account TEXT NOT NULL, folder TEXT NOT NULL,
                uidvalidity INTEGER NOT NULL, total INTEGER NOT NULL,
                uidnext INTEGER NOT NULL DEFAULT 0,
                highest_modseq INTEGER NOT NULL DEFAULT 0,
                checked_at INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY(account, folder)
             );
             -- 下面三张表是服务器上没有的用户/队列数据，不能当缓存清掉
             CREATE TABLE IF NOT EXISTS drafts(
                account TEXT NOT NULL, draft_id TEXT NOT NULL, uid INTEGER NOT NULL, json TEXT NOT NULL,
                PRIMARY KEY(account, draft_id)
             );
             CREATE TABLE IF NOT EXISTS kept_unread(
                account TEXT NOT NULL, uid INTEGER NOT NULL, PRIMARY KEY(account, uid)
             );
             CREATE TABLE IF NOT EXISTS outbox(
                id TEXT PRIMARY KEY,
                account TEXT NOT NULL,
                created_at TEXT NOT NULL,
                send_at INTEGER NOT NULL DEFAULT 0,
                attempts INTEGER NOT NULL DEFAULT 0,
                last_error TEXT NOT NULL DEFAULT '',
                json TEXT NOT NULL
             );
             CREATE TABLE IF NOT EXISTS ai_summaries(
                account TEXT NOT NULL,
                folder TEXT NOT NULL,
                uid INTEGER NOT NULL,
                summary TEXT NOT NULL,
                updated_at INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY(account, folder, uid)
             );
             CREATE TABLE IF NOT EXISTS labels(
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL UNIQUE,
                color TEXT NOT NULL
             );
             CREATE TABLE IF NOT EXISTS mail_labels(
                account TEXT NOT NULL,
                folder TEXT NOT NULL,
                uid INTEGER NOT NULL,
                label_id TEXT NOT NULL,
                PRIMARY KEY(account, folder, uid, label_id)
             );
             CREATE INDEX IF NOT EXISTS idx_mail_labels_label ON mail_labels(label_id);
             CREATE TABLE IF NOT EXISTS follow_ups(
                account TEXT NOT NULL,
                message_id TEXT NOT NULL,
                folder TEXT NOT NULL,
                uid INTEGER NOT NULL,
                subject TEXT NOT NULL DEFAULT '',
                peer TEXT NOT NULL DEFAULT '',
                due_at INTEGER NOT NULL,
                status TEXT NOT NULL DEFAULT 'open',
                updated_at INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY(account, message_id)
             );",
        )
        .map_err(err)?;

        // 兼容从 v2/v3/v4/v5 升级过来的旧库：补齐新增列
        ensure_column(&conn, "mails_v2", "security_json", "TEXT NOT NULL DEFAULT ''")?;
        ensure_column(&conn, "mails_v2", "unsub_json", "TEXT NOT NULL DEFAULT ''")?;
        ensure_column(&conn, "mails_v2", "meta_ver", "INTEGER NOT NULL DEFAULT 0")?;
        ensure_column(&conn, "mail_bodies", "html_z", "INTEGER NOT NULL DEFAULT 0")?;
        ensure_column(&conn, "mail_bodies", "html_raw_len", "INTEGER NOT NULL DEFAULT 0")?;
        ensure_column(&conn, "folders", "uidnext", "INTEGER NOT NULL DEFAULT 0")?;
        ensure_column(&conn, "folders", "highest_modseq", "INTEGER NOT NULL DEFAULT 0")?;
        ensure_column(&conn, "folders", "checked_at", "INTEGER NOT NULL DEFAULT 0")?;
        ensure_column(&conn, "outbox", "send_at", "INTEGER NOT NULL DEFAULT 0")?;

        let version: i32 = conn.query_row("PRAGMA user_version", [], |r| r.get(0)).map_err(err)?;
        if version < CACHE_VERSION {
            let has_v1: bool = conn
                .query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='mails')", [], |r| r.get(0))
                .unwrap_or(false);
            let tx = conn.transaction().map_err(err)?;
            if has_v1 {
                let old_rows: Vec<(String, String, String)> = {
                    let mut stmt = tx.prepare("SELECT account, folder, json FROM mails").map_err(err)?;
                    let rows = stmt
                        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?)))
                        .map_err(err)?;
                    rows.filter_map(|r| r.ok()).collect()
                };
                for (account, folder, json) in old_rows {
                    if let Ok(m) = serde_json::from_str::<MailItem>(&json) {
                        Self::insert_tx(&tx, &account, &folder, &m)?;
                    }
                }
                tx.execute_batch("DROP TABLE IF EXISTS mails; DROP TABLE IF EXISTS mails_fts;").map_err(err)?;
                if version < 1 {
                    tx.execute("DELETE FROM folders", []).map_err(err)?;
                }
            }
            // 从 v2 升 v3 时把既有未压缩 HTML 顺手压缩一遍，立刻释放磁盘空间
            if version == 2 {
                let raw_htmls: Vec<(i64, String)> = {
                    let mut stmt = tx.prepare("SELECT mail_id, html FROM mail_bodies WHERE html IS NOT NULL AND html_z=0").map_err(err)?;
                    let rows = stmt.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))).map_err(err)?;
                    rows.filter_map(|r| r.ok()).collect()
                };
                for (id, html) in raw_htmls {
                    let (val, z, raw_len) = compress_html(&html);
                    tx.prepare_cached("UPDATE mail_bodies SET html=?2, html_z=?3, html_raw_len=?4 WHERE mail_id=?1")
                        .map_err(err)?
                        .execute(params![id, val, z, raw_len])
                        .map_err(err)?;
                }
            }
            // 已经带有退订元数据的行直接标记为最新，其余旧缓存行保留 meta_ver=0 以便后台自动回填邮件头与页脚退订链接
            tx.execute("UPDATE mails_v2 SET meta_ver = 1 WHERE meta_ver = 0 AND unsub_json != ''", [])
                .map_err(err)?;
            tx.execute_batch(&format!("PRAGMA user_version={CACHE_VERSION};")).map_err(err)?;
            tx.commit().map_err(err)?;
        }
        Ok(Store { conn: Mutex::new(conn), path: path.to_path_buf() })
    }

    fn searchable(m: &MailItem) -> String {
        let mut s = String::with_capacity(
            m.from_name.len() + m.from_address.len() + m.subject.len() + m.to.len() + m.body.len() + 8,
        );
        s.push_str(&m.from_name);
        s.push('\n');
        s.push_str(&m.from_address);
        s.push('\n');
        s.push_str(&m.subject);
        s.push('\n');
        s.push_str(&m.to);
        s.push('\n');
        s.push_str(&m.body);
        s
    }

    fn delete_by_id(tx: &Transaction, id: i64) -> Result<(), String> {
        tx.prepare_cached("DELETE FROM mails_fts_v2 WHERE rowid=?1")
            .map_err(err)?
            .execute(params![id])
            .map_err(err)?;
        tx.prepare_cached("DELETE FROM mail_bodies WHERE mail_id=?1")
            .map_err(err)?
            .execute(params![id])
            .map_err(err)?;
        tx.prepare_cached("DELETE FROM mails_v2 WHERE id=?1")
            .map_err(err)?
            .execute(params![id])
            .map_err(err)?;
        Ok(())
    }

    fn remove_tx(tx: &Transaction, account: &str, folder: &str, uid: u32) -> Result<(), String> {
        let id: Option<i64> = tx
            .prepare_cached("SELECT id FROM mails_v2 WHERE account=?1 AND folder=?2 AND uid=?3")
            .map_err(err)?
            .query_row(params![account, folder, uid], |r| r.get(0))
            .optional()
            .map_err(err)?;
        if let Some(id) = id {
            Self::delete_by_id(tx, id)?;
        }
        tx.prepare_cached("DELETE FROM ai_summaries WHERE account=?1 AND folder=?2 AND uid=?3")
            .map_err(err)?
            .execute(params![account, folder, uid])
            .map_err(err)?;
        tx.prepare_cached("DELETE FROM mail_labels WHERE account=?1 AND folder=?2 AND uid=?3")
            .map_err(err)?
            .execute(params![account, folder, uid])
            .map_err(err)?;
        Ok(())
    }

    fn insert_tx(tx: &Transaction, account: &str, folder: &str, m: &MailItem) -> Result<(), String> {
        Self::remove_tx(tx, account, folder, m.uid)?;
        let refs_json = serde_json::to_string(&m.references).map_err(|e| e.to_string())?;
        let atts_json = serde_json::to_string(&m.attachments).map_err(|e| e.to_string())?;
        let sec_json = m.security.as_ref().map(|s| serde_json::to_string(s).unwrap_or_default()).unwrap_or_default();
        let unsub_json = m.unsubscribe.as_ref().map(|u| serde_json::to_string(u).unwrap_or_default()).unwrap_or_default();
        let date_ts = parse_rfc3339_ms(&m.date);
        tx.prepare_cached(
            "INSERT INTO mails_v2(
                account, folder, uid, message_id, references_json,
                from_name, from_address, to_addr, cc_addr, delivered_to,
                subject, preview, date, date_ts, unread, starred, has_att, attachments_json,
                security_json, unsub_json, meta_ver
             ) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20,1)",
        )
        .map_err(err)?
        .execute(params![
            account,
            folder,
            m.uid,
            m.message_id,
            refs_json,
            m.from_name,
            m.from_address,
            m.to,
            m.cc,
            m.delivered_to,
            m.subject,
            m.preview,
            m.date,
            date_ts,
            m.unread as i32,
            m.starred as i32,
            !m.attachments.is_empty() as i32,
            atts_json,
            sec_json,
            unsub_json,
        ])
        .map_err(err)?;
        let id = tx.last_insert_rowid();
        let (html_val, html_z, html_raw_len) = match &m.html {
            Some(h) => compress_html(h),
            None => (SqlValue::Null, 0, 0),
        };
        tx.prepare_cached("INSERT INTO mail_bodies(mail_id, body, html, html_z, html_raw_len) VALUES(?1,?2,?3,?4,?5)")
            .map_err(err)?
            .execute(params![id, m.body, html_val, html_z, html_raw_len])
            .map_err(err)?;
        let text = Self::searchable(m);
        tx.prepare_cached("INSERT INTO mails_fts_v2(rowid, text) VALUES(?1,?2)")
            .map_err(err)?
            .execute(params![id, text])
            .map_err(err)?;
        Ok(())
    }

    /// 读取文件夹完整同步水位（含 UIDVALIDITY / TOTAL / UIDNEXT / HIGHESTMODSEQ / 上次核对时间 / 已知 UID）
    pub fn folder_meta(&self, account: &str, folder: &str) -> Result<FolderMeta, String> {
        let conn = self.conn.lock().unwrap();
        let mut meta = conn
            .query_row(
                "SELECT uidvalidity, total, uidnext, highest_modseq, checked_at FROM folders WHERE account=?1 AND folder=?2",
                params![account, folder],
                |r| {
                    Ok(FolderMeta {
                        uidvalidity: Some(r.get(0)?),
                        total: r.get(1)?,
                        uidnext: r.get(2)?,
                        highest_modseq: r.get::<_, i64>(3)?.max(0) as u64,
                        checked_at: r.get(4)?,
                        known: HashSet::new(),
                    })
                },
            )
            .unwrap_or_default();
        let mut stmt = conn.prepare_cached("SELECT uid FROM mails_v2 WHERE account=?1 AND folder=?2").map_err(err)?;
        meta.known = stmt.query_map(params![account, folder], |r| r.get(0)).map_err(err)?.filter_map(|r| r.ok()).collect();
        Ok(meta)
    }

    /// 本地已有的 UID，以及它们所属的 UIDVALIDITY（没有记录时为 None）
    pub fn known(&self, account: &str, folder: &str) -> Result<(Option<u32>, HashSet<u32>), String> {
        let m = self.folder_meta(account, folder)?;
        Ok((m.uidvalidity, m.known))
    }

    /// 零流量快跳命中时只刷新 checked_at，不需要重写任何邮件行
    pub fn touch_checked(&self, account: &str, folder: &str) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        conn.prepare_cached("UPDATE folders SET checked_at=?3 WHERE account=?1 AND folder=?2")
            .map_err(err)?
            .execute(params![account, folder, now_secs()])
            .map_err(err)?;
        Ok(())
    }

    /// 服务器上是否还有没载入本地的更早邮件
    pub fn has_more(&self, account: &str, folder: &str) -> bool {
        self.conn
            .lock()
            .unwrap()
            .query_row(
                "SELECT f.total > (SELECT COUNT(*) FROM mails_v2 m WHERE m.account=f.account AND m.folder=f.folder)
                 FROM folders f WHERE f.account=?1 AND f.folder=?2",
                params![account, folder],
                |r| r.get(0),
            )
            .unwrap_or(false)
    }

    /// 合并一次增量同步：支持全窗口同步与 CONDSTORE CHANGEDSINCE 增量标记更新
    pub fn apply_sync(&self, account: &str, folder: &str, sync: &FolderSync) -> Result<bool, String> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction().map_err(err)?;
        let mut changed = false;

        if sync.flag_deltas_only {
            // CONDSTORE 增量快路径：只更新服务器返回 CHANGEDSINCE 的那几封标记，不扫整个文件夹
            for &(uid, unread, starred) in &sync.window {
                let n = tx
                    .prepare_cached("UPDATE mails_v2 SET unread=?4, starred=?5 WHERE account=?1 AND folder=?2 AND uid=?3 AND (unread!=?4 OR starred!=?5)")
                    .map_err(err)?
                    .execute(params![account, folder, uid, unread as i32, starred as i32])
                    .map_err(err)?;
                if n > 0 {
                    changed = true;
                }
            }
            tx.prepare_cached(
                "UPDATE folders SET highest_modseq=?3, checked_at=?4 WHERE account=?1 AND folder=?2",
            )
            .map_err(err)?
            .execute(params![account, folder, sync.highest_modseq as i64, now_secs()])
            .map_err(err)?;
            tx.commit().map_err(err)?;
            return Ok(changed);
        }

        let old: Option<u32> = tx
            .query_row("SELECT uidvalidity FROM folders WHERE account=?1 AND folder=?2", params![account, folder], |r| r.get(0))
            .ok();
        if old != Some(sync.uidvalidity) {
            changed = true;
            let ids: Vec<i64> = {
                let mut stmt = tx.prepare("SELECT id FROM mails_v2 WHERE account=?1 AND folder=?2").map_err(err)?;
                let rows = stmt.query_map(params![account, folder], |r| r.get(0)).map_err(err)?;
                rows.filter_map(|r| r.ok()).collect()
            };
            for id in ids {
                Self::delete_by_id(&tx, id)?;
            }
        }
        let local: Vec<(i64, u32, bool, bool)> = {
            let mut stmt = tx
                .prepare_cached("SELECT id, uid, unread, starred FROM mails_v2 WHERE account=?1 AND folder=?2")
                .map_err(err)?;
            let rows = stmt
                .query_map(params![account, folder], |r| {
                    Ok((r.get(0)?, r.get(1)?, r.get::<_, i32>(2)? != 0, r.get::<_, i32>(3)? != 0))
                })
                .map_err(err)?;
            rows.filter_map(|r| r.ok()).collect()
        };
        let window: HashMap<u32, (bool, bool)> = sync.window.iter().map(|w| (w.0, (w.1, w.2))).collect();
        for (id, uid, old_unread, old_starred) in local {
            let Some(&(unread, starred)) = window.get(&uid) else {
                Self::delete_by_id(&tx, id)?;
                changed = true;
                continue;
            };
            if (old_unread, old_starred) != (unread, starred) {
                tx.prepare_cached("UPDATE mails_v2 SET unread=?2, starred=?3 WHERE id=?1")
                    .map_err(err)?
                    .execute(params![id, unread as i32, starred as i32])
                    .map_err(err)?;
                changed = true;
            }
        }
        for m in &sync.fresh {
            Self::insert_tx(&tx, account, folder, m)?;
            changed = true;
        }
        tx.prepare_cached(
            "INSERT OR REPLACE INTO folders(account,folder,uidvalidity,total,uidnext,highest_modseq,checked_at)
             VALUES(?1,?2,?3,?4,?5,?6,?7)",
        )
        .map_err(err)?
        .execute(params![
            account,
            folder,
            sync.uidvalidity,
            sync.total,
            sync.uidnext,
            sync.highest_modseq as i64,
            now_secs()
        ])
        .map_err(err)?;
        tx.commit().map_err(err)?;
        Ok(changed)
    }

    /// 合并服务端搜索拉回来的更早邮件（不删除现有窗口缓存，追加进本地供立即阅读与后续本地检索）
    pub fn upsert_mails(&self, account: &str, folder: &str, items: &[MailItem]) -> Result<Vec<MailSummary>, String> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction().map_err(err)?;
        for m in items {
            Self::insert_tx(&tx, account, folder, m)?;
        }
        tx.commit().map_err(err)?;
        let mut out = Vec::with_capacity(items.len());
        for m in items {
            out.push(MailSummary {
                account: account.to_string(),
                uid: m.uid,
                folder: folder.to_string(),
                message_id: m.message_id.clone(),
                references: m.references.clone(),
                from_name: m.from_name.clone(),
                from_address: m.from_address.clone(),
                to: m.to.clone(),
                cc: m.cc.clone(),
                delivered_to: m.delivered_to.clone(),
                subject: m.subject.clone(),
                preview: m.preview.clone(),
                date: m.date.clone(),
                ts: parse_rfc3339_ms(&m.date),
                unread: m.unread,
                starred: m.starred,
                attachments: m.attachments.clone(),
                security: m.security.clone(),
                unsubscribe: m.unsubscribe.clone(),
                labels: vec![],
            });
        }
        Ok(out)
    }

    /// 一次性为一组摘要回填标签列表（单条查询，避免 N+1）
    fn attach_labels(conn: &Connection, list: &mut [MailSummary]) -> Result<(), String> {
        if list.is_empty() {
            return Ok(());
        }
        let mut stmt = conn
            .prepare_cached("SELECT account, folder, uid, label_id FROM mail_labels")
            .map_err(err)?;
        let mut map: HashMap<(String, String, u32), Vec<String>> = HashMap::new();
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, u32>(2)?, r.get::<_, String>(3)?)))
            .map_err(err)?;
        for row in rows.flatten() {
            map.entry((row.0, row.1, row.2)).or_default().push(row.3);
        }
        if map.is_empty() {
            return Ok(());
        }
        for m in list.iter_mut() {
            if let Some(ls) = map.get(&(m.account.clone(), m.folder.clone(), m.uid)) {
                m.labels = ls.clone();
            }
        }
        Ok(())
    }

    /// 读取文件夹列表摘要（不含 body / html，IPC 传输体积降低 50~200 倍）
    pub fn load_folder(&self, account: &str, folder: &str) -> Result<Vec<MailSummary>, String> {
        let conn = self.conn.lock().unwrap();
        let sql = format!("SELECT {SUMMARY_COLS} FROM mails_v2 m WHERE m.account=?1 AND m.folder=?2 ORDER BY m.date_ts DESC, m.uid DESC");
        let mut stmt = conn.prepare_cached(&sql).map_err(err)?;
        let rows = stmt.query_map(params![account, folder], row_to_summary).map_err(err)?;
        let mut list: Vec<MailSummary> = rows.filter_map(|r| r.ok()).collect();
        Self::attach_labels(&conn, &mut list)?;
        Ok(list)
    }

    /// 按主键秒级加载单封邮件正文与 HTML（自动透明解压 zlib）
    pub fn get_body(&self, account: &str, folder: &str, uid: u32) -> Result<Option<MailBody>, String> {
        let conn = self.conn.lock().unwrap();
        conn.prepare_cached(
            "SELECT b.body, b.html, b.html_z FROM mails_v2 m JOIN mail_bodies b ON b.mail_id=m.id
             WHERE m.account=?1 AND m.folder=?2 AND m.uid=?3",
        )
        .map_err(err)?
        .query_row(params![account, folder, uid], |r| {
            let body: String = r.get(0)?;
            let raw: SqlValue = r.get(1)?;
            let z: i32 = r.get(2)?;
            Ok(MailBody { body, html: decode_html(raw, z) })
        })
        .optional()
        .map_err(err)
    }

    /// 批量加载多封邮件正文（会话展开或预取相邻邮件）
    pub fn get_bodies(&self, refs: &[(String, String, u32)]) -> Result<HashMap<String, MailBody>, String> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare_cached(
                "SELECT b.body, b.html, b.html_z FROM mails_v2 m JOIN mail_bodies b ON b.mail_id=m.id
                 WHERE m.account=?1 AND m.folder=?2 AND m.uid=?3",
            )
            .map_err(err)?;
        let mut out = HashMap::with_capacity(refs.len());
        for (account, folder, uid) in refs {
            if let Some(body) = stmt
                .query_row(params![account, folder, uid], |r| {
                    let body: String = r.get(0)?;
                    let raw: SqlValue = r.get(1)?;
                    let z: i32 = r.get(2)?;
                    Ok(MailBody { body, html: decode_html(raw, z) })
                })
                .optional()
                .map_err(err)?
            {
                out.insert(format!("{account}|{folder}|{uid}"), body);
            }
        }
        Ok(out)
    }

    /// 为“从邮件中发现联系人”提取每个发件人最近几封收件箱邮件的落款尾部（最多 12 行），不向前端传大正文
    pub fn contact_body_tails(&self) -> Result<HashMap<String, String>, String> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare_cached(
                "SELECT m.account, m.folder, m.uid, lower(m.from_address), b.body
                 FROM mails_v2 m JOIN mail_bodies b ON b.mail_id=m.id
                 WHERE m.folder='inbox' AND m.from_address != ''
                 ORDER BY m.date_ts DESC, m.uid DESC",
            )
            .map_err(err)?;
        let mut seen: HashMap<String, usize> = HashMap::new();
        let mut out = HashMap::new();
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, u32>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                ))
            })
            .map_err(err)?;
        for row in rows.flatten() {
            let (account, folder, uid, from, body) = row;
            let count = seen.entry(from).or_insert(0);
            if *count >= 3 {
                continue;
            }
            *count += 1;
            let tail = extract_tail_lines(&body);
            if !tail.is_empty() {
                out.insert(format!("{account}|{folder}|{uid}"), tail);
            }
        }
        Ok(out)
    }

    /// 全文搜索：支持 from:/to:/subject:/is:unread/is:starred/has:attachment/folder: 操作符，≥3 字走 FTS5，跨账号按时间戳倒序
    pub fn search(&self, query: &str, account: Option<&str>, has_attachment: bool) -> Result<Vec<MailSummary>, String> {
        let spec = parse_search(query, has_attachment);
        if spec.is_empty() {
            return Ok(vec![]);
        }
        let conn = self.conn.lock().unwrap();
        let mut sql = format!("SELECT {SUMMARY_COLS} FROM ");
        let mut binds: Vec<SqlValue> = Vec::new();
        let mut conds: Vec<String> = Vec::new();

        if !spec.fts_terms.is_empty() {
            sql.push_str("mails_fts_v2 f JOIN mails_v2 m ON m.id = f.rowid ");
            let match_expr = spec.fts_terms.iter().map(|t| fts_phrase(t)).collect::<Vec<_>>().join(" AND ");
            binds.push(SqlValue::Text(match_expr));
            conds.push(format!("mails_fts_v2 MATCH ?{}", binds.len()));
        } else {
            sql.push_str("mails_v2 m ");
        }

        if !spec.short_terms.is_empty() {
            sql.push_str("LEFT JOIN mail_bodies b ON b.mail_id = m.id ");
        }

        if let Some(acct) = account.filter(|a| !a.is_empty()) {
            binds.push(SqlValue::Text(acct.to_string()));
            conds.push(format!("m.account = ?{}", binds.len()));
        }
        if let Some(folder) = &spec.folder {
            binds.push(SqlValue::Text(folder.clone()));
            conds.push(format!("m.folder = ?{}", binds.len()));
        }
        if spec.has_att {
            conds.push("m.has_att = 1".into());
        }
        if let Some(u) = spec.unread {
            conds.push(format!("m.unread = {}", u as i32));
        }
        if let Some(st) = spec.starred {
            conds.push(format!("m.starred = {}", st as i32));
        }
        for v in &spec.from {
            binds.push(SqlValue::Text(escape_like(v)));
            let p = binds.len();
            conds.push(format!("(m.from_name LIKE ?{p} ESCAPE '\\' OR m.from_address LIKE ?{p} ESCAPE '\\')"));
        }
        for v in &spec.to {
            binds.push(SqlValue::Text(escape_like(v)));
            let p = binds.len();
            conds.push(format!("(m.to_addr LIKE ?{p} ESCAPE '\\' OR m.cc_addr LIKE ?{p} ESCAPE '\\')"));
        }
        for v in &spec.subject {
            binds.push(SqlValue::Text(escape_like(v)));
            let p = binds.len();
            conds.push(format!("m.subject LIKE ?{p} ESCAPE '\\'"));
        }
        for v in &spec.labels {
            binds.push(SqlValue::Text(escape_like(v)));
            let p1 = binds.len();
            binds.push(SqlValue::Text(v.clone()));
            let p2 = binds.len();
            conds.push(format!(
                "EXISTS(SELECT 1 FROM mail_labels ml JOIN labels l ON l.id=ml.label_id WHERE ml.account=m.account AND ml.folder=m.folder AND ml.uid=m.uid AND (l.name LIKE ?{p1} ESCAPE '\\' OR l.id=?{p2}))"
            ));
        }
        for v in &spec.short_terms {
            binds.push(SqlValue::Text(escape_like(v)));
            let p = binds.len();
            conds.push(format!(
                "(m.from_name LIKE ?{p} ESCAPE '\\' OR m.from_address LIKE ?{p} ESCAPE '\\' OR m.subject LIKE ?{p} ESCAPE '\\' OR m.to_addr LIKE ?{p} ESCAPE '\\' OR b.body LIKE ?{p} ESCAPE '\\')"
            ));
        }

        if !conds.is_empty() {
            sql.push_str("WHERE ");
            sql.push_str(&conds.join(" AND "));
        }
        sql.push_str(" ORDER BY m.date_ts DESC, m.uid DESC LIMIT 200");

        let mut stmt = conn.prepare(&sql).map_err(err)?;
        let rows = stmt
            .query_map(rusqlite::params_from_iter(binds.iter()), row_to_summary)
            .map_err(err)?;
        let mut list: Vec<MailSummary> = rows.filter_map(|r| r.ok()).collect();
        Self::attach_labels(&conn, &mut list)?;
        Ok(list)
    }

    /// 本地同步已读/星标状态：单条整数 UPDATE，不再整行读写大 JSON
    pub fn update_flag(&self, account: &str, folder: &str, uid: u32, flag: &str, on: bool) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        match flag {
            "seen" => {
                conn.prepare_cached("UPDATE mails_v2 SET unread=?4 WHERE account=?1 AND folder=?2 AND uid=?3")
                    .map_err(err)?
                    .execute(params![account, folder, uid, (!on) as i32])
                    .map_err(err)?;
            }
            "flagged" => {
                conn.prepare_cached("UPDATE mails_v2 SET starred=?4 WHERE account=?1 AND folder=?2 AND uid=?3")
                    .map_err(err)?
                    .execute(params![account, folder, uid, on as i32])
                    .map_err(err)?;
            }
            _ => {}
        }
        Ok(())
    }

    /// 邮件被删除或移走后清掉本地这几封
    pub fn delete_mails(&self, account: &str, folder: &str, uids: &[u32]) -> Result<(), String> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction().map_err(err)?;
        for uid in uids {
            Self::remove_tx(&tx, account, folder, *uid)?;
        }
        tx.prepare_cached("UPDATE folders SET total=MAX(0, total-?3) WHERE account=?1 AND folder=?2")
            .map_err(err)?
            .execute(params![account, folder, uids.len() as u32])
            .map_err(err)?;
        tx.commit().map_err(err)
    }

    /// 读取单封完整邮件（含解压后正文与附件元数据）
    pub fn get(&self, account: &str, folder: &str, uid: u32) -> Result<Option<MailItem>, String> {
        let conn = self.conn.lock().unwrap();
        let sql = format!(
            "SELECT {SUMMARY_COLS}, b.body, b.html, b.html_z FROM mails_v2 m
             LEFT JOIN mail_bodies b ON b.mail_id=m.id
             WHERE m.account=?1 AND m.folder=?2 AND m.uid=?3"
        );
        conn.prepare_cached(&sql)
            .map_err(err)?
            .query_row(params![account, folder, uid], |r| {
                let s = row_to_summary(r)?;
                let body: String = r.get::<_, Option<String>>(20)?.unwrap_or_default();
                let raw: SqlValue = r.get(21)?;
                let z: i32 = r.get::<_, Option<i32>>(22)?.unwrap_or(0);
                Ok(MailItem {
                    account: s.account,
                    uid: s.uid,
                    folder: s.folder,
                    message_id: s.message_id,
                    references: s.references,
                    from_name: s.from_name,
                    from_address: s.from_address,
                    to: s.to,
                    cc: s.cc,
                    delivered_to: s.delivered_to,
                    subject: s.subject,
                    preview: s.preview,
                    body,
                    html: decode_html(raw, z),
                    date: s.date,
                    unread: s.unread,
                    starred: s.starred,
                    attachments: s.attachments,
                    security: s.security,
                    unsubscribe: s.unsubscribe,
                })
            })
            .optional()
            .map_err(err)
    }

    /// 只读取某封邮件第 index 个附件的元数据（section/encoding/key），不触碰正文表
    pub fn get_attachment_meta(&self, account: &str, folder: &str, uid: u32, index: usize) -> Result<Option<AttachmentItem>, String> {
        let conn = self.conn.lock().unwrap();
        let json: Option<String> = conn
            .prepare_cached("SELECT attachments_json FROM mails_v2 WHERE account=?1 AND folder=?2 AND uid=?3")
            .map_err(err)?
            .query_row(params![account, folder, uid], |r| r.get(0))
            .optional()
            .map_err(err)?;
        let Some(json) = json else { return Ok(None) };
        let list: Vec<AttachmentItem> = serde_json::from_str(&json).unwrap_or_default();
        Ok(list.into_iter().nth(index))
    }

    /// 按 Message-ID 找收件箱里的邮件（走 idx_mails_v2_msgid 索引，O(log N)）
    pub fn find_received(&self, account: &str, message_id: &str) -> Option<u32> {
        self.conn
            .lock()
            .unwrap()
            .prepare_cached("SELECT uid FROM mails_v2 WHERE account=?1 AND folder='inbox' AND message_id=?2 LIMIT 1")
            .ok()?
            .query_row(params![account, message_id], |r| r.get(0))
            .ok()
    }

    /// 读取文件夹下所有完整邮件（供本地规则引擎一键整理存量收件箱使用，不需要解压 HTML）
    pub fn load_folder_for_rules(&self, account: &str, folder: &str) -> Result<Vec<MailItem>, String> {
        let conn = self.conn.lock().unwrap();
        let sql = format!(
            "SELECT {SUMMARY_COLS}, COALESCE(b.body, '') FROM mails_v2 m
             LEFT JOIN mail_bodies b ON b.mail_id=m.id
             WHERE m.account=?1 AND m.folder=?2 ORDER BY m.date_ts DESC, m.uid DESC"
        );
        let mut stmt = conn.prepare_cached(&sql).map_err(err)?;
        let rows = stmt
            .query_map(params![account, folder], |r| {
                let s = row_to_summary(r)?;
                let body: String = r.get(20)?;
                Ok(MailItem {
                    account: s.account,
                    uid: s.uid,
                    folder: s.folder,
                    message_id: s.message_id,
                    references: s.references,
                    from_name: s.from_name,
                    from_address: s.from_address,
                    to: s.to,
                    cc: s.cc,
                    delivered_to: s.delivered_to,
                    subject: s.subject,
                    preview: s.preview,
                    body,
                    html: None,
                    date: s.date,
                    unread: s.unread,
                    starred: s.starred,
                    attachments: s.attachments,
                    security: s.security,
                    unsubscribe: s.unsubscribe,
                })
            })
            .map_err(err)?;
        Ok(rows.filter_map(|r| r.ok()).collect())
    }

    // ------------------------------------------------------------ 自定义彩色标签（Labels）

    pub fn list_labels(&self) -> Result<Vec<LabelItem>, String> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare_cached("SELECT id, name, color FROM labels ORDER BY name ASC").map_err(err)?;
        let rows = stmt
            .query_map([], |r| Ok(LabelItem { id: r.get(0)?, name: r.get(1)?, color: r.get(2)? }))
            .map_err(err)?;
        Ok(rows.filter_map(|r| r.ok()).collect())
    }

    pub fn upsert_label(&self, id: &str, name: &str, color: &str) -> Result<LabelItem, String> {
        let trimmed = name.trim();
        if trimmed.is_empty() {
            return Err("标签名称不能为空".into());
        }
        let conn = self.conn.lock().unwrap();
        conn.prepare_cached("INSERT OR REPLACE INTO labels(id, name, color) VALUES(?1,?2,?3)")
            .map_err(err)?
            .execute(params![id, trimmed, color])
            .map_err(err)?;
        Ok(LabelItem { id: id.to_string(), name: trimmed.to_string(), color: color.to_string() })
    }

    pub fn delete_label(&self, id: &str) -> Result<(), String> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction().map_err(err)?;
        tx.execute("DELETE FROM mail_labels WHERE label_id=?1", params![id]).map_err(err)?;
        tx.execute("DELETE FROM labels WHERE id=?1", params![id]).map_err(err)?;
        tx.commit().map_err(err)
    }

    pub fn set_mail_label(&self, account: &str, folder: &str, uid: u32, label_id: &str, on: bool) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        if on {
            conn.prepare_cached("INSERT OR IGNORE INTO mail_labels(account, folder, uid, label_id) VALUES(?1,?2,?3,?4)")
                .map_err(err)?
                .execute(params![account, folder, uid, label_id])
                .map_err(err)?;
        } else {
            conn.prepare_cached("DELETE FROM mail_labels WHERE account=?1 AND folder=?2 AND uid=?3 AND label_id=?4")
                .map_err(err)?
                .execute(params![account, folder, uid, label_id])
                .map_err(err)?;
        }
        Ok(())
    }

    // ------------------------------------------------------------ 跟进提醒 / 等回复追踪（Follow-ups）

    pub fn set_follow_up(
        &self,
        account: &str,
        message_id: &str,
        folder: &str,
        uid: u32,
        subject: &str,
        peer: &str,
        due_at: i64,
    ) -> Result<FollowUpEntry, String> {
        let key = if message_id.trim().is_empty() {
            format!("uid:{folder}:{uid}")
        } else {
            message_id.trim().trim_matches(['<', '>']).to_string()
        };
        let now = now_secs();
        let conn = self.conn.lock().unwrap();
        conn.prepare_cached(
            "INSERT OR REPLACE INTO follow_ups(account, message_id, folder, uid, subject, peer, due_at, status, updated_at)
             VALUES(?1,?2,?3,?4,?5,?6,?7,'open',?8)",
        )
        .map_err(err)?
        .execute(params![account, key, folder, uid, subject, peer, due_at, now])
        .map_err(err)?;
        Ok(FollowUpEntry {
            account_id: account.to_string(),
            message_id: key,
            folder: folder.to_string(),
            uid,
            subject: subject.to_string(),
            peer: peer.to_string(),
            due_at,
            status: "open".into(),
            updated_at: now,
        })
    }

    pub fn list_follow_ups(&self) -> Result<Vec<FollowUpEntry>, String> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare_cached(
                "SELECT account, message_id, folder, uid, subject, peer, due_at, status, updated_at
                 FROM follow_ups
                 ORDER BY CASE status WHEN 'due' THEN 0 WHEN 'open' THEN 1 WHEN 'replied' THEN 2 ELSE 3 END, due_at ASC",
            )
            .map_err(err)?;
        let rows = stmt
            .query_map([], |r| {
                Ok(FollowUpEntry {
                    account_id: r.get(0)?,
                    message_id: r.get(1)?,
                    folder: r.get(2)?,
                    uid: r.get(3)?,
                    subject: r.get(4)?,
                    peer: r.get(5)?,
                    due_at: r.get(6)?,
                    status: r.get(7)?,
                    updated_at: r.get(8)?,
                })
            })
            .map_err(err)?;
        Ok(rows.filter_map(|r| r.ok()).collect())
    }

    pub fn update_follow_up_status(&self, account: &str, message_id: &str, status: &str) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        conn.prepare_cached("UPDATE follow_ups SET status=?3, updated_at=?4 WHERE account=?1 AND message_id=?2")
            .map_err(err)?
            .execute(params![account, message_id, status, now_secs()])
            .map_err(err)?;
        Ok(())
    }

    pub fn remove_follow_up(&self, account: &str, message_id: &str) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        conn.prepare_cached("DELETE FROM follow_ups WHERE account=?1 AND message_id=?2")
            .map_err(err)?
            .execute(params![account, message_id])
            .map_err(err)?;
        Ok(())
    }

    /// 扫描并原子将到期的 `open` 跟进标记为 `due`，返回刚到期的条目供后台弹桌面提醒
    pub fn trigger_due_follow_ups(&self, now_ms: i64) -> Result<Vec<FollowUpEntry>, String> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction().map_err(err)?;
        let list: Vec<FollowUpEntry> = {
            let mut stmt = tx
                .prepare_cached(
                    "SELECT account, message_id, folder, uid, subject, peer, due_at, status, updated_at
                     FROM follow_ups WHERE status='open' AND due_at<=?1 ORDER BY due_at ASC",
                )
                .map_err(err)?;
            let rows = stmt
                .query_map(params![now_ms], |r| {
                    Ok(FollowUpEntry {
                        account_id: r.get(0)?,
                        message_id: r.get(1)?,
                        folder: r.get(2)?,
                        uid: r.get(3)?,
                        subject: r.get(4)?,
                        peer: r.get(5)?,
                        due_at: r.get(6)?,
                        status: "due".into(),
                        updated_at: now_secs(),
                    })
                })
                .map_err(err)?;
            rows.filter_map(|r| r.ok()).collect()
        };
        for item in &list {
            tx.prepare_cached("UPDATE follow_ups SET status='due', updated_at=?3 WHERE account=?1 AND message_id=?2")
                .map_err(err)?
                .execute(params![item.account_id, item.message_id, now_secs()])
                .map_err(err)?;
        }
        tx.commit().map_err(err)?;
        Ok(list)
    }

    /// 新邮件到达收件箱时，若其 `references` 命中某条待跟进记录的 `message_id`，自动标记为 `replied`
    pub fn auto_resolve_replied_follow_ups(&self, account: &str, fresh: &[MailItem]) -> Result<u32, String> {
        let mut refs: HashSet<String> = HashSet::new();
        for m in fresh {
            for r in &m.references {
                let clean = r.trim().trim_matches(['<', '>']);
                if !clean.is_empty() {
                    refs.insert(clean.to_string());
                }
            }
        }
        if refs.is_empty() {
            return Ok(0);
        }
        let conn = self.conn.lock().unwrap();
        let mut resolved = 0u32;
        for id in refs {
            let n = conn
                .prepare_cached(
                    "UPDATE follow_ups SET status='replied', updated_at=?3
                     WHERE account=?1 AND message_id=?2 AND status IN ('open','due')",
                )
                .map_err(err)?
                .execute(params![account, id, now_secs()])
                .map_err(err)?;
            resolved += n as u32;
        }
        Ok(resolved)
    }

    // ------------------------------------------------------------ AI 邮件摘要缓存

    pub fn get_ai_summary(&self, account: &str, folder: &str, uid: u32) -> Result<Option<String>, String> {
        let conn = self.conn.lock().unwrap();
        conn.prepare_cached("SELECT summary FROM ai_summaries WHERE account=?1 AND folder=?2 AND uid=?3")
            .map_err(err)?
            .query_row(params![account, folder, uid], |r| r.get(0))
            .optional()
            .map_err(err)
    }

    pub fn save_ai_summary(&self, account: &str, folder: &str, uid: u32, summary: &str) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        conn.prepare_cached(
            "INSERT OR REPLACE INTO ai_summaries(account, folder, uid, summary, updated_at) VALUES(?1,?2,?3,?4,?5)",
        )
        .map_err(err)?
        .execute(params![account, folder, uid, summary, now_secs()])
        .map_err(err)?;
        Ok(())
    }

    // ------------------------------------------------------------ 离线待发箱 & 定时发送（Outbox）

    pub fn enqueue_outbox(
        &self,
        id: &str,
        account: &str,
        created_at: &str,
        send_at: i64,
        out: &OutMail,
        last_error: &str,
    ) -> Result<OutboxEntry, String> {
        let conn = self.conn.lock().unwrap();
        let json = serde_json::to_string(out).map_err(|e| e.to_string())?;
        let attempts: u32 = if send_at > 0 && last_error.is_empty() { 0 } else { 1 };
        conn.prepare_cached(
            "INSERT OR REPLACE INTO outbox(id, account, created_at, send_at, attempts, last_error, json) VALUES(?1,?2,?3,?4,?5,?6,?7)",
        )
        .map_err(err)?
        .execute(params![id, account, created_at, send_at, attempts, last_error, json])
        .map_err(err)?;
        Ok(OutboxEntry {
            id: id.to_string(),
            account_id: account.to_string(),
            created_at: created_at.to_string(),
            send_at,
            attempts,
            last_error: last_error.to_string(),
            out: out.clone(),
        })
    }

    fn read_outbox_rows(rows: impl Iterator<Item = rusqlite::Result<(String, String, String, i64, u32, String, String)>>) -> Vec<OutboxEntry> {
        rows.filter_map(|r| r.ok())
            .filter_map(|(id, account_id, created_at, send_at, attempts, last_error, json)| {
                let out: OutMail = serde_json::from_str(&json).ok()?;
                Some(OutboxEntry { id, account_id, created_at, send_at, attempts, last_error, out })
            })
            .collect()
    }

    pub fn list_outbox(&self) -> Result<Vec<OutboxEntry>, String> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare_cached("SELECT id, account, created_at, send_at, attempts, last_error, json FROM outbox ORDER BY CASE WHEN send_at>0 THEN 0 ELSE 1 END, send_at ASC, created_at DESC")
            .map_err(err)?;
        let rows = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?)))
            .map_err(err)?;
        Ok(Self::read_outbox_rows(rows))
    }

    /// 列出所有当前应发送的待发项：离线重发项（send_at = 0）或已到点的定时邮件（0 < send_at <= now_ms）
    pub fn list_due_outbox(&self, now_ms: i64) -> Result<Vec<OutboxEntry>, String> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare_cached("SELECT id, account, created_at, send_at, attempts, last_error, json FROM outbox WHERE send_at=0 OR send_at<=?1 ORDER BY send_at ASC, created_at ASC")
            .map_err(err)?;
        let rows = stmt
            .query_map(params![now_ms], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?)))
            .map_err(err)?;
        Ok(Self::read_outbox_rows(rows))
    }

    /// 仅列出已到点的定时发送邮件（供后台 10 秒调度器调用，不反复撞已失败的离线项）
    pub fn list_due_scheduled(&self, now_ms: i64) -> Result<Vec<OutboxEntry>, String> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare_cached("SELECT id, account, created_at, send_at, attempts, last_error, json FROM outbox WHERE send_at>0 AND send_at<=?1 AND attempts=0 ORDER BY send_at ASC")
            .map_err(err)?;
        let rows = stmt
            .query_map(params![now_ms], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?)))
            .map_err(err)?;
        Ok(Self::read_outbox_rows(rows))
    }

    pub fn get_outbox(&self, id: &str) -> Result<Option<OutboxEntry>, String> {
        let conn = self.conn.lock().unwrap();
        let row = conn
            .prepare_cached("SELECT id, account, created_at, send_at, attempts, last_error, json FROM outbox WHERE id=?1")
            .map_err(err)?
            .query_row(params![id], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, i64>(3)?,
                    r.get::<_, u32>(4)?,
                    r.get::<_, String>(5)?,
                    r.get::<_, String>(6)?,
                ))
            })
            .optional()
            .map_err(err)?;
        match row {
            Some((id, account_id, created_at, send_at, attempts, last_error, json)) => {
                let out: OutMail = serde_json::from_str(&json).map_err(|e| e.to_string())?;
                Ok(Some(OutboxEntry { id, account_id, created_at, send_at, attempts, last_error, out }))
            }
            None => Ok(None),
        }
    }

    pub fn record_outbox_failure(&self, id: &str, error: &str) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        conn.prepare_cached("UPDATE outbox SET attempts=attempts+1, last_error=?2 WHERE id=?1")
            .map_err(err)?
            .execute(params![id, error])
            .map_err(err)?;
        Ok(())
    }

    pub fn remove_outbox(&self, id: &str) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        conn.prepare_cached("DELETE FROM outbox WHERE id=?1").map_err(err)?.execute(params![id]).map_err(err)?;
        Ok(())
    }

    // ------------------------------------------------------------ 空间统计与维护

    pub fn storage_stats(&self) -> Result<StorageStats, String> {
        let conn = self.conn.lock().unwrap();
        let mail_count = conn.query_row("SELECT COUNT(*) FROM mails_v2", [], |r| r.get::<_, i64>(0)).unwrap_or(0).max(0) as u64;
        let (html_count, html_raw_bytes, html_stored_bytes): (u64, u64, u64) = conn
            .query_row(
                "SELECT COUNT(html), COALESCE(SUM(CASE WHEN html_raw_len>0 THEN html_raw_len ELSE LENGTH(CAST(html AS BLOB)) END), 0),
                        COALESCE(SUM(LENGTH(CAST(html AS BLOB))), 0)
                 FROM mail_bodies WHERE html IS NOT NULL",
                [],
                |r| {
                    Ok((
                        r.get::<_, i64>(0)?.max(0) as u64,
                        r.get::<_, i64>(1)?.max(0) as u64,
                        r.get::<_, i64>(2)?.max(0) as u64,
                    ))
                },
            )
            .unwrap_or((0, 0, 0));
        let outbox_count = conn.query_row("SELECT COUNT(*) FROM outbox", [], |r| r.get::<_, i64>(0)).unwrap_or(0).max(0) as u64;
        let file_len = |p: &Path| std::fs::metadata(p).map(|m| m.len()).unwrap_or(0);
        let mut wal = self.path.as_os_str().to_owned();
        wal.push("-wal");
        let db_bytes = file_len(&self.path) + file_len(Path::new(&wal));
        Ok(StorageStats { db_bytes, mail_count, html_count, html_raw_bytes, html_stored_bytes, outbox_count })
    }

    pub fn vacuum(&self) -> Result<StorageStats, String> {
        {
            let conn = self.conn.lock().unwrap();
            conn.execute_batch("PRAGMA optimize; VACUUM; PRAGMA wal_checkpoint(TRUNCATE);").map_err(err)?;
        }
        self.storage_stats()
    }

    pub fn optimize_on_exit(&self) {
        if let Ok(conn) = self.conn.lock() {
            let _ = conn.execute_batch("PRAGMA optimize;");
        }
    }

    // ------------------------------------------------------------ 只存本机的草稿和“标为未读”

    pub fn save_draft(&self, account: &str, address: &str, draft_id: &str, date: &str, out: &OutMail) -> Result<(), String> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction().map_err(err)?;
        let uid: u32 = tx
            .query_row(
                "SELECT COALESCE((SELECT uid FROM drafts WHERE account=?1 AND draft_id=?2),
                                 (SELECT MAX(unixepoch(), COALESCE(MAX(uid),0)+1) FROM drafts WHERE account=?1))",
                params![account, draft_id],
                |r| r.get(0),
            )
            .map_err(err)?;
        let from = out.from.clone().unwrap_or_else(|| address.to_string());
        let item = MailItem {
            account: String::new(),
            uid,
            folder: "drafts".into(),
            message_id: draft_message_id(draft_id).trim_matches(['<', '>']).to_string(),
            references: out.references.clone(),
            from_name: from.clone(),
            from_address: from,
            to: out.to.clone(),
            cc: out.cc.clone(),
            delivered_to: String::new(),
            subject: if out.subject.trim().is_empty() { "（无主题）".into() } else { out.subject.clone() },
            preview: out.text.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(80).collect(),
            body: out.text.clone(),
            html: out.html.clone(),
            date: date.to_string(),
            unread: false,
            starred: false,
            attachments: out
                .attachments
                .iter()
                .map(|a| AttachmentItem {
                    name: a.name.clone(),
                    size: a.data.trim_end_matches('=').len() * 3 / 4,
                    key: None,
                    section: None,
                    encoding: None,
                })
                .collect(),
            security: None,
            unsubscribe: None,
        };
        Self::insert_tx(&tx, account, "drafts", &item)?;
        tx.execute(
            "INSERT OR REPLACE INTO drafts(account,draft_id,uid,json) VALUES(?1,?2,?3,?4)",
            params![account, draft_id, uid, serde_json::to_string(out).map_err(|e| e.to_string())?],
        )
        .map_err(err)?;
        tx.commit().map_err(err)
    }

    pub fn load_draft(&self, account: &str, draft_id: &str) -> Result<Option<OutMail>, String> {
        let conn = self.conn.lock().unwrap();
        let json: Option<String> = conn
            .query_row("SELECT json FROM drafts WHERE account=?1 AND draft_id=?2", params![account, draft_id], |r| r.get(0))
            .optional()
            .map_err(err)?;
        json.map(|j| serde_json::from_str(&j).map_err(|e| e.to_string())).transpose()
    }

    pub fn draft_attachment(&self, account: &str, uid: u32, index: usize) -> Result<String, String> {
        let conn = self.conn.lock().unwrap();
        let json: String = conn
            .query_row("SELECT json FROM drafts WHERE account=?1 AND uid=?2", params![account, uid], |r| r.get(0))
            .map_err(err)?;
        let mut out: OutMail = serde_json::from_str(&json).map_err(|e| e.to_string())?;
        if index >= out.attachments.len() {
            return Err("附件不存在".into());
        }
        Ok(out.attachments.swap_remove(index).data)
    }

    pub fn discard_draft(&self, account: &str, draft_id: &str) -> Result<(), String> {
        let uid: Option<u32> = self
            .conn
            .lock()
            .unwrap()
            .query_row("SELECT uid FROM drafts WHERE account=?1 AND draft_id=?2", params![account, draft_id], |r| r.get(0))
            .optional()
            .map_err(err)?;
        uid.map_or(Ok(()), |uid| self.delete_drafts(account, &[uid]))
    }

    pub fn delete_drafts(&self, account: &str, uids: &[u32]) -> Result<(), String> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction().map_err(err)?;
        for uid in uids {
            Self::remove_tx(&tx, account, "drafts", *uid)?;
            tx.execute("DELETE FROM drafts WHERE account=?1 AND uid=?2", params![account, uid]).map_err(err)?;
        }
        tx.commit().map_err(err)
    }

    pub fn keep_unread(&self, account: &str, uids: &[u32], on: bool) -> Result<(), String> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction().map_err(err)?;
        let sql = if on {
            "INSERT OR IGNORE INTO kept_unread(account,uid) VALUES(?1,?2)"
        } else {
            "DELETE FROM kept_unread WHERE account=?1 AND uid=?2"
        };
        for uid in uids {
            tx.execute(sql, params![account, uid]).map_err(err)?;
        }
        tx.commit().map_err(err)
    }

    pub fn apply_kept_unread(&self, account: &str, sync: &mut FolderSync) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT uid FROM kept_unread WHERE account=?1").map_err(err)?;
        let kept: HashSet<u32> = stmt.query_map(params![account], |r| r.get(0)).map_err(err)?.filter_map(|r| r.ok()).collect();
        for w in sync.window.iter_mut().filter(|w| kept.contains(&w.0)) {
            w.1 = true;
        }
        for m in sync.fresh.iter_mut().filter(|m| kept.contains(&m.uid)) {
            m.unread = true;
        }
        Ok(())
    }

    /// 取出尚未回填安全/退订元数据的旧缓存邮件（按时间倒序优先回填最新邮件）
    pub fn pending_header_backfill(&self, account: &str, folder: &str, limit: usize) -> Result<Vec<BackfillRow>, String> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare(
                "SELECT m.uid, m.from_name, m.from_address, m.attachments_json, b.html, b.html_z
                 FROM mails_v2 m
                 LEFT JOIN mail_bodies b ON b.mail_id = m.id
                 WHERE m.account=?1 AND m.folder=?2 AND m.meta_ver=0
                 ORDER BY m.date_ts DESC, m.uid DESC
                 LIMIT ?3",
            )
            .map_err(err)?;
        let rows = stmt
            .query_map(params![account, folder, limit as i64], |r| {
                let atts_json: String = r.get(3)?;
                let atts: Vec<AttachmentItem> = serde_json::from_str(&atts_json).unwrap_or_default();
                let html_val: SqlValue = r.get(4)?;
                let html_z: i32 = r.get::<_, Option<i32>>(5)?.unwrap_or(0);
                Ok(BackfillRow {
                    uid: r.get(0)?,
                    from_name: r.get(1)?,
                    from_address: r.get(2)?,
                    html: decode_html(html_val, html_z),
                    attachment_names: atts.into_iter().map(|a| a.name).collect(),
                })
            })
            .map_err(err)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(err)
    }

    /// 写回回填后的安全检测与退订头，并置 meta_ver=1（每封邮件仅回填一次）
    pub fn apply_header_backfill(
        &self,
        account: &str,
        folder: &str,
        updates: &[(u32, Option<MailSecurity>, Option<UnsubscribeInfo>)],
    ) -> Result<usize, String> {
        if updates.is_empty() {
            return Ok(0);
        }
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction().map_err(err)?;
        let mut changed = 0usize;
        {
            let mut stmt = tx
                .prepare("UPDATE mails_v2 SET security_json=?1, unsub_json=?2, meta_ver=1 WHERE account=?3 AND folder=?4 AND uid=?5")
                .map_err(err)?;
            for (uid, sec, unsub) in updates {
                let sec_json = sec.as_ref().map(|s| serde_json::to_string(s).unwrap_or_default()).unwrap_or_default();
                let unsub_json = unsub.as_ref().map(|u| serde_json::to_string(u).unwrap_or_default()).unwrap_or_default();
                if !sec_json.is_empty() || !unsub_json.is_empty() {
                    changed += 1;
                }
                stmt.execute(params![sec_json, unsub_json, account, folder, uid]).map_err(err)?;
            }
        }
        tx.commit().map_err(err)?;
        Ok(changed)
    }

    pub fn delete_account(&self, account: &str) -> Result<(), String> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction().map_err(err)?;
        let ids: Vec<i64> = {
            let mut stmt = tx.prepare("SELECT id FROM mails_v2 WHERE account=?1").map_err(err)?;
            let rows = stmt.query_map(params![account], |r| r.get(0)).map_err(err)?;
            rows.filter_map(|r| r.ok()).collect()
        };
        for id in ids {
            Self::delete_by_id(&tx, id)?;
        }
        tx.execute("DELETE FROM drafts WHERE account=?1", params![account]).map_err(err)?;
        tx.execute("DELETE FROM kept_unread WHERE account=?1", params![account]).map_err(err)?;
        tx.execute("DELETE FROM outbox WHERE account=?1", params![account]).map_err(err)?;
        tx.execute("DELETE FROM ai_summaries WHERE account=?1", params![account]).map_err(err)?;
        tx.execute("DELETE FROM mail_labels WHERE account=?1", params![account]).map_err(err)?;
        tx.execute("DELETE FROM follow_ups WHERE account=?1", params![account]).map_err(err)?;
        tx.execute("DELETE FROM folders WHERE account=?1", params![account]).map_err(err)?;
        tx.commit().map_err(err)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mail::OutAttachment;
    use std::time::Instant;

    fn item(uid: u32, subject: &str, body: &str, att: bool) -> MailItem {
        item_dated(uid, subject, body, att, &format!("2026-12-22T00:00:{:02}Z", uid % 60))
    }

    fn item_dated(uid: u32, subject: &str, body: &str, att: bool, date: &str) -> MailItem {
        MailItem {
            account: String::new(),
            uid,
            folder: "inbox".into(),
            message_id: format!("<{uid}@t>"),
            references: vec![],
            from_name: "张三".into(),
            from_address: "zhangsan@example.com".into(),
            to: "me@example.com".into(),
            cc: String::new(),
            delivered_to: String::new(),
            subject: subject.into(),
            preview: body.chars().take(20).collect(),
            body: body.into(),
            html: None,
            date: date.into(),
            unread: true,
            starred: false,
            attachments: if att {
                vec![AttachmentItem { name: "a.pdf".into(), size: 1, key: None, section: Some("2".into()), encoding: Some("base64".into()) }]
            } else {
                vec![]
            },
            security: None,
            unsubscribe: None,
        }
    }

    fn open() -> (Store, std::path::PathBuf) {
        let path = std::env::temp_dir().join(format!("penguin-test-{}-{:?}.db", std::process::id(), std::thread::current().id()));
        let _ = std::fs::remove_file(&path);
        (Store::open(&path).unwrap(), path)
    }

    fn full(validity: u32, items: &[MailItem]) -> FolderSync {
        FolderSync {
            uidvalidity: validity,
            total: items.len() as u32,
            uidnext: items.iter().map(|m| m.uid).max().unwrap_or(0) + 1,
            highest_modseq: 10,
            flag_deltas_only: false,
            window: items.iter().map(|m| (m.uid, m.unread, m.starred)).collect(),
            fresh: items.to_vec(),
        }
    }

    #[test]
    fn incremental_sync_and_condstore_deltas() {
        let (s, path) = open();
        assert_eq!(s.known("a", "inbox").unwrap(), (None, HashSet::new()));
        assert!(!s.has_more("a", "inbox"));
        let mut first = full(7, &[item(1, "第一封邮件", "正文", false), item(2, "第二封邮件", "正文", false)]);
        first.total = 50;
        assert!(s.apply_sync("a", "inbox", &first).unwrap());
        assert_eq!(s.known("a", "inbox").unwrap(), (Some(7), HashSet::from([1, 2])));
        assert!(s.has_more("a", "inbox"));

        // CONDSTORE CHANGEDSINCE 增量只改第 2 封星标和已读
        let delta = FolderSync {
            uidvalidity: 7,
            total: 50,
            uidnext: 3,
            highest_modseq: 25,
            flag_deltas_only: true,
            window: vec![(2, false, true)],
            fresh: vec![],
        };
        assert!(s.apply_sync("a", "inbox", &delta).unwrap());
        let meta = s.folder_meta("a", "inbox").unwrap();
        assert_eq!(meta.highest_modseq, 25);
        let m2 = s.load_folder("a", "inbox").unwrap().into_iter().find(|m| m.uid == 2).unwrap();
        assert!(!m2.unread && m2.starred);

        // 什么都没变
        let same = FolderSync {
            uidvalidity: 7,
            total: 2,
            uidnext: 3,
            highest_modseq: 25,
            flag_deltas_only: false,
            window: vec![(1, true, false), (2, false, true)],
            fresh: vec![],
        };
        assert!(!s.apply_sync("a", "inbox", &same).unwrap());
        assert!(!s.has_more("a", "inbox"));

        // UIDVALIDITY 变化：旧缓存全部作废
        s.apply_sync("a", "inbox", &full(8, &[item(2, "换了一封", "正文", false)])).unwrap();
        let all = s.load_folder("a", "inbox").unwrap();
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].subject, "换了一封");
        drop(s);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn outbox_queue_and_scheduled_send_lifecycle() {
        let (s, path) = open();
        let out = OutMail {
            to: "a@b.com".into(),
            cc: String::new(),
            bcc: String::new(),
            subject: "离线待发".into(),
            text: "断网时先排队".into(),
            html: None,
            attachments: vec![],
            in_reply_to: None,
            references: vec![],
            forward: None,
            draft_id: None,
            from: None,
        };
        // 离线重发项（send_at = 0）+ 未来定时发送项（send_at = 2000）+ 已到期定时项（send_at = 1000）
        s.enqueue_outbox("ob1", "me@qq.com", "2026-12-23T01:00:00Z", 0, &out, "网络超时").unwrap();
        s.enqueue_outbox("sch_future", "me@qq.com", "2026-12-23T01:01:00Z", 2_000, &out, "").unwrap();
        s.enqueue_outbox("sch_due", "me@qq.com", "2026-12-23T01:02:00Z", 1_000, &out, "").unwrap();

        let all = s.list_outbox().unwrap();
        assert_eq!(all.len(), 3);
        let due_all = s.list_due_outbox(1_500).unwrap();
        assert_eq!(due_all.iter().map(|e| e.id.as_str()).collect::<Vec<_>>(), vec!["ob1", "sch_due"]);
        let due_sched = s.list_due_scheduled(1_500).unwrap();
        assert_eq!(due_sched.iter().map(|e| e.id.as_str()).collect::<Vec<_>>(), vec!["sch_due"]);

        s.record_outbox_failure("ob1", "仍离线").unwrap();
        let got = s.get_outbox("ob1").unwrap().unwrap();
        assert_eq!((got.attempts, got.last_error.as_str()), (2, "仍离线"));
        s.remove_outbox("ob1").unwrap();
        s.remove_outbox("sch_due").unwrap();
        s.remove_outbox("sch_future").unwrap();
        assert!(s.list_outbox().unwrap().is_empty());

        // AI 摘要缓存、标签筛选与跟进自动回复消解
        s.save_ai_summary("me@qq.com", "inbox", 10, "• 结论：周五下午三点开会").unwrap();
        assert_eq!(s.get_ai_summary("me@qq.com", "inbox", 10).unwrap().as_deref(), Some("• 结论：周五下午三点开会"));

        s.apply_sync("me@qq.com", "inbox", &full(1, &[item(10, "报价确认", "请查看方案", false)])).unwrap();
        s.upsert_label("lbl-inv", "发票", "#ea580c").unwrap();
        s.set_mail_label("me@qq.com", "inbox", 10, "lbl-inv", true).unwrap();
        let labeled = s.search("label:发票", Some("me@qq.com"), false).unwrap();
        assert_eq!(labeled.len(), 1);
        assert_eq!(labeled[0].labels, vec!["lbl-inv"]);

        s.set_follow_up("me@qq.com", "sent-1@qq.com", "sent", 5, "合作方案", "boss@corp.com", 1000).unwrap();
        let due = s.trigger_due_follow_ups(1500).unwrap();
        assert_eq!(due.len(), 1);
        assert_eq!(due[0].status, "due");
        let mut reply = item(11, "Re: 合作方案", "好的", false);
        reply.references = vec!["sent-1@qq.com".into()];
        assert_eq!(s.auto_resolve_replied_follow_ups("me@qq.com", &[reply]).unwrap(), 1);
        assert_eq!(s.list_follow_ups().unwrap()[0].status, "replied");

        s.delete_account("me@qq.com").unwrap();
        assert!(s.get_ai_summary("me@qq.com", "inbox", 10).unwrap().is_none());
        assert!(s.list_follow_ups().unwrap().is_empty());
        drop(s);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn local_drafts_and_kept_unread() {
        let (s, path) = open();
        let mut out = OutMail {
            to: "a@b.com".into(),
            cc: String::new(),
            bcc: "c@d.com".into(),
            subject: String::new(),
            text: "草稿正文内容".into(),
            html: None,
            attachments: vec![OutAttachment { name: "a.txt".into(), data: "aGVsbG8=".into() }],
            in_reply_to: Some("x@y".into()),
            references: vec!["r0@y".into(), "x@y".into()],
            forward: None,
            draft_id: Some("d1".into()),
            from: None,
        };
        s.save_draft("c", "me@x.com", "d1", "2026-12-22T00:00:00Z", &out).unwrap();
        s.save_draft("c", "me@x.com", "d2", "2026-12-22T00:00:01Z", &out).unwrap();
        out.subject = "改过".into();
        s.save_draft("c", "me@x.com", "d1", "2026-12-22T00:00:02Z", &out).unwrap();
        let list = s.load_folder("c", "drafts").unwrap();
        assert_eq!(list.iter().map(|m| m.subject.as_str()).collect::<Vec<_>>(), ["改过", "（无主题）"]);
        assert_eq!(list[0].attachments[0].size, 5);
        assert_eq!(s.search("草稿正文内容", None, false).unwrap().len(), 2);
        let back = s.load_draft("c", "d1").unwrap().unwrap();
        assert_eq!((back.bcc.as_str(), back.in_reply_to.as_deref(), back.attachments.len()), ("c@d.com", Some("x@y"), 1));
        assert_eq!(s.draft_attachment("c", list[0].uid, 0).unwrap(), "aGVsbG8=");
        s.discard_draft("c", "d1").unwrap();
        s.discard_draft("c", "没有这份").unwrap();
        assert!(s.load_draft("c", "d1").unwrap().is_none());
        s.delete_drafts("c", &[list[1].uid]).unwrap();
        assert!(s.load_folder("c", "drafts").unwrap().is_empty());

        s.keep_unread("c", &[1, 2], true).unwrap();
        s.keep_unread("c", &[2], false).unwrap();
        let mut sync = FolderSync {
            uidvalidity: 1,
            total: 2,
            uidnext: 3,
            highest_modseq: 0,
            flag_deltas_only: false,
            window: vec![(1, false, false), (2, false, false)],
            fresh: vec![],
        };
        s.apply_kept_unread("c", &mut sync).unwrap();
        assert_eq!(sync.window, [(1, true, false), (2, false, false)]);

        s.apply_sync("c", "inbox", &full(1, &[item(4, "主题", "正文", true)])).unwrap();
        assert_eq!(s.find_received("c", "<4@t>"), Some(4));
        assert_eq!(s.find_received("c", "none"), None);
        assert!(s.get("c", "inbox", 4).unwrap().is_some() && s.get("c", "inbox", 5).unwrap().is_none());
        assert_eq!(s.get_body("c", "inbox", 4).unwrap().unwrap().body, "正文");
        assert_eq!(s.get_attachment_meta("c", "inbox", 4, 0).unwrap().unwrap().section.as_deref(), Some("2"));
        drop(s);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn cache_search_flags_and_delete() {
        let (s, path) = open();
        s.apply_sync(
            "a@qq.com",
            "inbox",
            &full(
                1,
                &[
                    item_dated(1, "季度财务报表", "请查收附件中的第三季度财务数据", true, "2026-12-20T08:00:00Z"),
                    item_dated(2, "周末聚餐", "大家周六晚上一起吃饭", false, "2026-12-21T08:00:00Z"),
                    item_dated(3, "Invoice 2026", "Please find the invoice attached", true, "2026-12-22T08:00:00Z"),
                ],
            ),
        )
        .unwrap();
        let mut other = item_dated(999, "另一个账号的财务邮件", "财务审批流程", false, "2026-12-19T08:00:00Z");
        other.from_name = "李四".into();
        other.from_address = "lisi@corp.com".into();
        s.apply_sync("b@163.com", "inbox", &full(1, &[other])).unwrap();

        let all = s.load_folder("a@qq.com", "inbox").unwrap();
        assert_eq!(all.iter().map(|m| m.uid).collect::<Vec<_>>(), vec![3, 2, 1]);
        assert!(all.iter().all(|m| m.account == "a@qq.com"));

        let r = s.search("财务报表", Some("a@qq.com"), false).unwrap();
        assert_eq!(r.len(), 1);
        assert_eq!(r[0].uid, 1);
        assert_eq!(s.search("INVOICE", None, false).unwrap().len(), 1);
        let both = s.search("财务", None, false).unwrap();
        assert_eq!(both.len(), 2);
        assert_eq!(both[0].account, "a@qq.com");
        assert_eq!(both[1].account, "b@163.com");

        assert_eq!(s.search("from:lisi@corp.com", None, false).unwrap().len(), 1);
        assert_eq!(s.search("subject:Invoice has:attachment", None, false).unwrap().len(), 1);
        assert_eq!(s.search("is:starred", None, false).unwrap().len(), 0);
        assert!(s.search("a\"b", None, false).is_ok());
        assert!(s.search("100%_", None, false).unwrap().is_empty());

        s.update_flag("a@qq.com", "inbox", 2, "seen", true).unwrap();
        s.update_flag("a@qq.com", "inbox", 2, "flagged", true).unwrap();
        let m = s.load_folder("a@qq.com", "inbox").unwrap().into_iter().find(|m| m.uid == 2).unwrap();
        assert!(!m.unread && m.starred);
        assert_eq!(s.search("is:starred", None, false).unwrap().len(), 1);
        assert_eq!(s.search("is:read", Some("a@qq.com"), false).unwrap().len(), 1);

        s.delete_mails("a@qq.com", "inbox", &[1]).unwrap();
        assert!(s.search("财务报表", None, false).unwrap().is_empty());

        s.apply_sync("a@qq.com", "inbox", &full(1, &[item(9, "新邮件", "内容", false)])).unwrap();
        assert_eq!(s.load_folder("a@qq.com", "inbox").unwrap().len(), 1);

        s.delete_account("a@qq.com").unwrap();
        assert!(s.load_folder("a@qq.com", "inbox").unwrap().is_empty());
        assert_eq!(s.load_folder("b@163.com", "inbox").unwrap().len(), 1);
        drop(s);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn migrates_v1_database_without_data_loss() {
        let path = std::env::temp_dir().join(format!("penguin-migrate-{}.db", std::process::id()));
        let _ = std::fs::remove_file(&path);
        {
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch(
                "CREATE TABLE mails(account TEXT NOT NULL, folder TEXT NOT NULL, uid INTEGER NOT NULL, has_att INTEGER NOT NULL DEFAULT 0, text TEXT NOT NULL, json TEXT NOT NULL, PRIMARY KEY(account, folder, uid));
                 CREATE VIRTUAL TABLE mails_fts USING fts5(account UNINDEXED, folder UNINDEXED, uid UNINDEXED, text, tokenize='trigram');
                 CREATE TABLE folders(account TEXT NOT NULL, folder TEXT NOT NULL, uidvalidity INTEGER NOT NULL, total INTEGER NOT NULL, PRIMARY KEY(account, folder));
                 PRAGMA user_version=1;",
            )
            .unwrap();
            let mut old_mail = item(42, "旧版本缓存邮件", "这是一封旧版本迁移过来的邮件正文", true);
            old_mail.html = Some("<p>旧版本 HTML 正文，迁移后自动压缩存储</p>".repeat(20));
            let json = serde_json::to_string(&old_mail).unwrap();
            conn.execute("INSERT INTO mails VALUES('u@qq.com','inbox',42,1,'旧版本缓存邮件',?1)", params![json]).unwrap();
            conn.execute("INSERT INTO folders VALUES('u@qq.com','inbox',7,1)", []).unwrap();
        }
        let s = Store::open(&path).unwrap();
        let list = s.load_folder("u@qq.com", "inbox").unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].uid, 42);
        let body = s.get_body("u@qq.com", "inbox", 42).unwrap().unwrap();
        assert_eq!(body.body, "这是一封旧版本迁移过来的邮件正文");
        assert!(body.html.unwrap().contains("迁移后自动压缩存储"));
        assert_eq!(s.search("迁移过来", None, false).unwrap().len(), 1);
        drop(s);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn scale_benchmark_1000_html_mails_with_compression() {
        let (s, path) = open();
        let big_html = format!(
            "<html><body><h1>2026 季度报告</h1><table>{}</table></body></html>",
            (0..120).map(|k| format!("<tr><td>指标 #{k}</td><td>收入增长 {}%</td><td>状态正常</td></tr>", k % 97)).collect::<String>()
        );
        let mut items = Vec::with_capacity(1000);
        for i in 1..=1000u32 {
            let mut m = item_dated(
                i,
                &format!("性能基准测试邮件 #{i}"),
                "请查收详细报告，如有问题请随时联系。\n\n张三\n星云科技有限公司\n产品总监\n138 0013 8000",
                i % 5 == 0,
                &format!("2026-12-{:02}T{:02}:{:02}:00Z", 1 + (i % 28), i % 24, i % 60),
            );
            m.html = Some(big_html.clone());
            items.push(m);
        }
        let full_ipc_bytes = serde_json::to_vec(&items).unwrap().len();
        s.apply_sync("bench@qq.com", "inbox", &full(1, &items)).unwrap();

        let stats = s.vacuum().unwrap();
        let compress_ratio = stats.html_raw_bytes as f64 / stats.html_stored_bytes.max(1) as f64;

        let t0 = Instant::now();
        let summaries = s.load_folder("bench@qq.com", "inbox").unwrap();
        let load_ms = t0.elapsed().as_secs_f64() * 1000.0;
        let summary_ipc_bytes = serde_json::to_vec(&summaries).unwrap().len();

        let t1 = Instant::now();
        let same = FolderSync {
            uidvalidity: 1,
            total: 1000,
            uidnext: 1001,
            highest_modseq: 10,
            flag_deltas_only: false,
            window: items.iter().map(|m| (m.uid, m.unread, m.starred)).collect(),
            fresh: vec![],
        };
        assert!(!s.apply_sync("bench@qq.com", "inbox", &same).unwrap());
        let noop_sync_ms = t1.elapsed().as_secs_f64() * 1000.0;

        let t2 = Instant::now();
        s.update_flag("bench@qq.com", "inbox", 500, "seen", true).unwrap();
        let flag_ms = t2.elapsed().as_secs_f64() * 1000.0;

        let t3 = Instant::now();
        let body = s.get_body("bench@qq.com", "inbox", 500).unwrap().unwrap();
        let body_ms = t3.elapsed().as_secs_f64() * 1000.0;
        assert_eq!(body.html.as_deref(), Some(big_html.as_str()));

        let t4 = Instant::now();
        let hits = s.search("基准测试邮件 #999", Some("bench@qq.com"), false).unwrap();
        let search_ms = t4.elapsed().as_secs_f64() * 1000.0;
        assert_eq!(hits.len(), 1);

        let ipc_ratio = full_ipc_bytes as f64 / summary_ipc_bytes as f64;
        println!(
            "[BENCH 1000 HTML mails] IPC: {:.2}MB -> {:.2}MB ({:.1}x) | HTML disk: {:.2}MB -> {:.2}MB ({:.1}x zlib) | DB file: {:.2}MB | load: {:.2}ms | noop_sync: {:.2}ms | flag: {:.2}ms | body+unzip: {:.2}ms | fts: {:.2}ms",
            full_ipc_bytes as f64 / 1_048_576.0,
            summary_ipc_bytes as f64 / 1_048_576.0,
            ipc_ratio,
            stats.html_raw_bytes as f64 / 1_048_576.0,
            stats.html_stored_bytes as f64 / 1_048_576.0,
            compress_ratio,
            stats.db_bytes as f64 / 1_048_576.0,
            load_ms,
            noop_sync_ms,
            flag_ms,
            body_ms,
            search_ms
        );
        assert!(ipc_ratio > 15.0);
        assert!(compress_ratio > 5.0, "expected >5x HTML compression, got {compress_ratio:.1}x");
        drop(s);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn header_backfill_populates_legacy_rows_once() {
        let (s, path) = open();
        let mut m = item(10, "Substack 周刊", "本周精选", false);
        m.html = Some(r#"<footer><a href="https://substack.com/unsub/1">Unsubscribe</a></footer>"#.into());
        s.apply_sync("u@qq.com", "inbox", &full(1, &[m])).unwrap();
        // 模拟从 0.4.1 升级：旧行 meta_ver = 0
        s.conn.lock().unwrap().execute("UPDATE mails_v2 SET meta_ver = 0 WHERE uid = 10", []).unwrap();

        let pending = s.pending_header_backfill("u@qq.com", "inbox", 50).unwrap();
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].uid, 10);
        assert!(pending[0].html.as_deref().unwrap().contains("Unsubscribe"));

        let unsub = UnsubscribeInfo {
            http: Some("https://substack.com/unsub/1".into()),
            mailto: None,
            one_click: true,
        };
        let n = s.apply_header_backfill("u@qq.com", "inbox", &[(10, None, Some(unsub.clone()))]).unwrap();
        assert_eq!(n, 1);
        assert!(s.pending_header_backfill("u@qq.com", "inbox", 50).unwrap().is_empty());

        let loaded = s.load_folder("u@qq.com", "inbox").unwrap();
        assert_eq!(loaded[0].unsubscribe, Some(unsub));
        drop(s);
        let _ = std::fs::remove_file(path);
    }
}
