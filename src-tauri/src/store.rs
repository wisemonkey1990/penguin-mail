use crate::mail::{draft_message_id, AttachmentItem, FolderSync, MailItem, OutMail};
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::Mutex;

/// 1：邮件增加 references 字段
const CACHE_VERSION: i32 = 1;

/// 本地邮件缓存：离线可读、启动秒开、支持全文搜索
pub struct Store(Mutex<Connection>);

fn err(e: rusqlite::Error) -> String {
    format!("本地缓存错误：{e}")
}

impl Store {
    pub fn open(path: &Path) -> Result<Self, String> {
        let conn = Connection::open(path).map_err(err)?;
        conn.execute_batch(
            "PRAGMA journal_mode=WAL;
             CREATE TABLE IF NOT EXISTS mails(
                account TEXT NOT NULL, folder TEXT NOT NULL, uid INTEGER NOT NULL,
                has_att INTEGER NOT NULL DEFAULT 0, text TEXT NOT NULL, json TEXT NOT NULL,
                PRIMARY KEY(account, folder, uid));
             CREATE VIRTUAL TABLE IF NOT EXISTS mails_fts USING fts5(
                account UNINDEXED, folder UNINDEXED, uid UNINDEXED, text, tokenize='trigram');
             CREATE TABLE IF NOT EXISTS folders(
                account TEXT NOT NULL, folder TEXT NOT NULL,
                uidvalidity INTEGER NOT NULL, total INTEGER NOT NULL,
                PRIMARY KEY(account, folder));
             -- 下面两张表是服务器上没有的数据（仅 Cloud Mail 账号），不能当缓存清掉
             CREATE TABLE IF NOT EXISTS drafts(
                account TEXT NOT NULL, draft_id TEXT NOT NULL, uid INTEGER NOT NULL, json TEXT NOT NULL,
                PRIMARY KEY(account, draft_id));
             CREATE TABLE IF NOT EXISTS kept_unread(
                account TEXT NOT NULL, uid INTEGER NOT NULL, PRIMARY KEY(account, uid));",
        )
        .map_err(err)?;
        // 缓存格式升级：旧缓存照常显示，但下次同步会重新下载，补齐新增的字段
        let version: i32 = conn.query_row("PRAGMA user_version", [], |r| r.get(0)).map_err(err)?;
        if version < CACHE_VERSION {
            conn.execute_batch(&format!("DELETE FROM folders; PRAGMA user_version={CACHE_VERSION};")).map_err(err)?;
        }
        Ok(Store(Mutex::new(conn)))
    }

    fn searchable(m: &MailItem) -> String {
        format!("{}\n{}\n{}\n{}\n{}", m.from_name, m.from_address, m.subject, m.to, m.body)
    }

    fn insert(tx: &Transaction, account: &str, folder: &str, m: &MailItem) -> Result<(), String> {
        let text = Self::searchable(m);
        let json = serde_json::to_string(m).map_err(|e| e.to_string())?;
        tx.execute(
            "INSERT OR REPLACE INTO mails(account,folder,uid,has_att,text,json) VALUES(?1,?2,?3,?4,?5,?6)",
            params![account, folder, m.uid, !m.attachments.is_empty() as i32, text, json],
        )
        .map_err(err)?;
        tx.execute(
            "INSERT INTO mails_fts(account,folder,uid,text) VALUES(?1,?2,?3,?4)",
            params![account, folder, m.uid, text],
        )
        .map_err(err)?;
        Ok(())
    }

    fn remove(conn: &Connection, account: &str, folder: &str, uid: u32) -> Result<(), String> {
        for table in ["mails", "mails_fts"] {
            conn.execute(
                &format!("DELETE FROM {table} WHERE account=?1 AND folder=?2 AND uid=?3"),
                params![account, folder, uid],
            )
            .map_err(err)?;
        }
        Ok(())
    }

    /// 本地已有的 UID，以及它们所属的 UIDVALIDITY（没有记录时为 None）
    pub fn known(&self, account: &str, folder: &str) -> Result<(Option<u32>, HashSet<u32>), String> {
        let conn = self.0.lock().unwrap();
        let validity = conn
            .query_row("SELECT uidvalidity FROM folders WHERE account=?1 AND folder=?2", params![account, folder], |r| r.get(0))
            .ok();
        let mut stmt = conn.prepare("SELECT uid FROM mails WHERE account=?1 AND folder=?2").map_err(err)?;
        let uids = stmt.query_map(params![account, folder], |r| r.get(0)).map_err(err)?.filter_map(|r| r.ok()).collect();
        Ok((validity, uids))
    }

    /// 服务器上是否还有没载入本地的更早邮件
    pub fn has_more(&self, account: &str, folder: &str) -> bool {
        self.0
            .lock()
            .unwrap()
            .query_row(
                "SELECT f.total > (SELECT COUNT(*) FROM mails m WHERE m.account=f.account AND m.folder=f.folder)
                 FROM folders f WHERE f.account=?1 AND f.folder=?2",
                params![account, folder],
                |r| r.get(0),
            )
            .unwrap_or(false)
    }

    /// 合并一次增量同步：去掉服务器上已没有的，更新标记，写入新邮件。返回本地内容是否有变化
    pub fn apply_sync(&self, account: &str, folder: &str, sync: &FolderSync) -> Result<bool, String> {
        let mut conn = self.0.lock().unwrap();
        let tx = conn.transaction().map_err(err)?;
        let mut changed = false;
        let old: Option<u32> = tx
            .query_row("SELECT uidvalidity FROM folders WHERE account=?1 AND folder=?2", params![account, folder], |r| r.get(0))
            .ok();
        if old != Some(sync.uidvalidity) {
            changed = true;
            for table in ["mails", "mails_fts"] {
                tx.execute(&format!("DELETE FROM {table} WHERE account=?1 AND folder=?2"), params![account, folder]).map_err(err)?;
            }
        }
        let local: Vec<(u32, String)> = {
            let mut stmt = tx.prepare("SELECT uid, json FROM mails WHERE account=?1 AND folder=?2").map_err(err)?;
            let rows = stmt.query_map(params![account, folder], |r| Ok((r.get(0)?, r.get(1)?))).map_err(err)?;
            rows.filter_map(|r| r.ok()).collect()
        };
        let window: HashMap<u32, (bool, bool)> = sync.window.iter().map(|w| (w.0, (w.1, w.2))).collect();
        for (uid, json) in local {
            let Some(&(unread, starred)) = window.get(&uid) else {
                Self::remove(&tx, account, folder, uid)?;
                changed = true;
                continue;
            };
            let mut m: MailItem = serde_json::from_str(&json).map_err(|e| e.to_string())?;
            if (m.unread, m.starred) != (unread, starred) {
                (m.unread, m.starred) = (unread, starred);
                let json = serde_json::to_string(&m).map_err(|e| e.to_string())?;
                tx.execute("UPDATE mails SET json=?4 WHERE account=?1 AND folder=?2 AND uid=?3", params![account, folder, uid, json])
                    .map_err(err)?;
                changed = true;
            }
        }
        for m in &sync.fresh {
            // 两次同步可能重叠，先清掉同一封，避免搜索索引里出现两份
            Self::remove(&tx, account, folder, m.uid)?;
            Self::insert(&tx, account, folder, m)?;
            changed = true;
        }
        tx.execute(
            "INSERT OR REPLACE INTO folders(account,folder,uidvalidity,total) VALUES(?1,?2,?3,?4)",
            params![account, folder, sync.uidvalidity, sync.total],
        )
        .map_err(err)?;
        tx.commit().map_err(err)?;
        Ok(changed)
    }

    pub fn load_folder(&self, account: &str, folder: &str) -> Result<Vec<MailItem>, String> {
        let conn = self.0.lock().unwrap();
        let mut stmt = conn
            .prepare("SELECT json FROM mails WHERE account=?1 AND folder=?2 ORDER BY uid DESC")
            .map_err(err)?;
        let rows = stmt.query_map(params![account, folder], |r| r.get::<_, String>(0)).map_err(err)?;
        Ok(rows
            .filter_map(|r| r.ok())
            .filter_map(|j| serde_json::from_str::<MailItem>(&j).ok())
            .map(|mut m| {
                m.account = account.to_string();
                m
            })
            .collect())
    }

    /// 全文搜索。关键词 ≥3 个字符走 FTS5 trigram 索引，更短的退回 LIKE
    pub fn search(&self, query: &str, account: Option<&str>, has_attachment: bool) -> Result<Vec<MailItem>, String> {
        let q = query.trim();
        if q.is_empty() {
            return Ok(vec![]);
        }
        let conn = self.0.lock().unwrap();
        let acct = account.unwrap_or("");
        let att = has_attachment as i32;
        let jsons: Vec<(String, String)> = if q.chars().count() >= 3 {
            let phrase = format!("\"{}\"", q.replace('"', "\"\""));
            let mut stmt = conn
                .prepare(
                    "SELECT m.account, m.json FROM mails_fts f JOIN mails m
                       ON m.account=f.account AND m.folder=f.folder AND m.uid=f.uid
                     WHERE mails_fts MATCH ?1 AND (?2='' OR m.account=?2) AND (?3=0 OR m.has_att=1)
                     ORDER BY m.uid DESC LIMIT 200",
                )
                .map_err(err)?;
            let rows = stmt
                .query_map(params![phrase, acct, att], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
                .map_err(err)?;
            rows.filter_map(|r| r.ok()).collect()
        } else {
            let like = format!("%{}%", q.replace('%', "\\%").replace('_', "\\_"));
            let mut stmt = conn
                .prepare(
                    "SELECT account, json FROM mails
                     WHERE text LIKE ?1 ESCAPE '\\' AND (?2='' OR account=?2) AND (?3=0 OR has_att=1)
                     ORDER BY uid DESC LIMIT 200",
                )
                .map_err(err)?;
            let rows = stmt
                .query_map(params![like, acct, att], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
                .map_err(err)?;
            rows.filter_map(|r| r.ok()).collect()
        };
        Ok(jsons
            .iter()
            .filter_map(|(a, j)| {
                let mut m: MailItem = serde_json::from_str(j).ok()?;
                m.account = a.clone();
                Some(m)
            })
            .collect())
    }

    /// 本地同步已读/星标状态，避免下次启动先看到旧状态
    pub fn update_flag(&self, account: &str, folder: &str, uid: u32, flag: &str, on: bool) -> Result<(), String> {
        let conn = self.0.lock().unwrap();
        let json: Option<String> = conn
            .query_row(
                "SELECT json FROM mails WHERE account=?1 AND folder=?2 AND uid=?3",
                params![account, folder, uid],
                |r| r.get(0),
            )
            .ok();
        let Some(json) = json else { return Ok(()) };
        let mut m: MailItem = serde_json::from_str(&json).map_err(|e| e.to_string())?;
        match flag {
            "seen" => m.unread = !on,
            "flagged" => m.starred = on,
            _ => {}
        }
        let json = serde_json::to_string(&m).map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE mails SET json=?4 WHERE account=?1 AND folder=?2 AND uid=?3",
            params![account, folder, uid, json],
        )
        .map_err(err)?;
        Ok(())
    }

    /// 邮件被删除或移走后清掉本地这几封
    pub fn delete_mails(&self, account: &str, folder: &str, uids: &[u32]) -> Result<(), String> {
        let mut conn = self.0.lock().unwrap();
        let tx = conn.transaction().map_err(err)?;
        for uid in uids {
            Self::remove(&tx, account, folder, *uid)?;
        }
        tx.execute(
            "UPDATE folders SET total=MAX(0, total-?3) WHERE account=?1 AND folder=?2",
            params![account, folder, uids.len() as u32],
        )
        .map_err(err)?;
        tx.commit().map_err(err)
    }

    pub fn get(&self, account: &str, folder: &str, uid: u32) -> Result<Option<MailItem>, String> {
        let conn = self.0.lock().unwrap();
        let json: Option<String> = conn
            .query_row("SELECT json FROM mails WHERE account=?1 AND folder=?2 AND uid=?3", params![account, folder, uid], |r| r.get(0))
            .optional()
            .map_err(err)?;
        json.map(|j| serde_json::from_str(&j).map_err(|e| e.to_string())).transpose()
    }

    /// 按 Message-ID 找收件箱里的邮件
    pub fn find_received(&self, account: &str, message_id: &str) -> Option<u32> {
        self.0
            .lock()
            .unwrap()
            .query_row(
                "SELECT uid FROM mails WHERE account=?1 AND folder='inbox' AND json_extract(json,'$.message_id')=?2 LIMIT 1",
                params![account, message_id],
                |r| r.get(0),
            )
            .ok()
    }

    // ------------------------------------------------------------ 只存本机的草稿和“标为未读”

    /// 存一份草稿：完整内容放 drafts，另在 mails 里放一条，列表和搜索就能照常显示
    pub fn save_draft(&self, account: &str, address: &str, draft_id: &str, date: &str, out: &OutMail) -> Result<(), String> {
        let mut conn = self.0.lock().unwrap();
        let tx = conn.transaction().map_err(err)?;
        // 编号用时间，删掉后不会再用到：界面会记住已删除的编号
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
            references: vec![],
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
                .map(|a| AttachmentItem { name: a.name.clone(), size: a.data.trim_end_matches('=').len() * 3 / 4, key: None })
                .collect(),
        };
        Self::remove(&tx, account, "drafts", uid)?;
        Self::insert(&tx, account, "drafts", &item)?;
        tx.execute(
            "INSERT OR REPLACE INTO drafts(account,draft_id,uid,json) VALUES(?1,?2,?3,?4)",
            params![account, draft_id, uid, serde_json::to_string(out).map_err(|e| e.to_string())?],
        )
        .map_err(err)?;
        tx.commit().map_err(err)
    }

    pub fn load_draft(&self, account: &str, draft_id: &str) -> Result<Option<OutMail>, String> {
        let conn = self.0.lock().unwrap();
        let json: Option<String> = conn
            .query_row("SELECT json FROM drafts WHERE account=?1 AND draft_id=?2", params![account, draft_id], |r| r.get(0))
            .optional()
            .map_err(err)?;
        json.map(|j| serde_json::from_str(&j).map_err(|e| e.to_string())).transpose()
    }

    /// 取草稿的第 index 个附件（base64）
    pub fn draft_attachment(&self, account: &str, uid: u32, index: usize) -> Result<String, String> {
        let conn = self.0.lock().unwrap();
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
            .0
            .lock()
            .unwrap()
            .query_row("SELECT uid FROM drafts WHERE account=?1 AND draft_id=?2", params![account, draft_id], |r| r.get(0))
            .optional()
            .map_err(err)?;
        uid.map_or(Ok(()), |uid| self.delete_drafts(account, &[uid]))
    }

    pub fn delete_drafts(&self, account: &str, uids: &[u32]) -> Result<(), String> {
        let mut conn = self.0.lock().unwrap();
        let tx = conn.transaction().map_err(err)?;
        for uid in uids {
            Self::remove(&tx, account, "drafts", *uid)?;
            tx.execute("DELETE FROM drafts WHERE account=?1 AND uid=?2", params![account, uid]).map_err(err)?;
        }
        tx.commit().map_err(err)
    }

    /// 记住（或取消）哪些邮件被用户在本机标为未读
    pub fn keep_unread(&self, account: &str, uids: &[u32], on: bool) -> Result<(), String> {
        let mut conn = self.0.lock().unwrap();
        let tx = conn.transaction().map_err(err)?;
        let sql = if on { "INSERT OR IGNORE INTO kept_unread(account,uid) VALUES(?1,?2)" } else { "DELETE FROM kept_unread WHERE account=?1 AND uid=?2" };
        for uid in uids {
            tx.execute(sql, params![account, uid]).map_err(err)?;
        }
        tx.commit().map_err(err)
    }

    /// 服务器只知道已读，把本机标为未读的改回来
    pub fn apply_kept_unread(&self, account: &str, sync: &mut FolderSync) -> Result<(), String> {
        let conn = self.0.lock().unwrap();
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

    pub fn delete_account(&self, account: &str) -> Result<(), String> {
        let conn = self.0.lock().unwrap();
        conn.execute("DELETE FROM drafts WHERE account=?1", params![account]).map_err(err)?;
        conn.execute("DELETE FROM kept_unread WHERE account=?1", params![account]).map_err(err)?;
        conn.execute("DELETE FROM mails WHERE account=?1", params![account]).map_err(err)?;
        conn.execute("DELETE FROM mails_fts WHERE account=?1", params![account]).map_err(err)?;
        conn.execute("DELETE FROM folders WHERE account=?1", params![account]).map_err(err)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mail::OutAttachment;

    fn item(uid: u32, subject: &str, body: &str, att: bool) -> MailItem {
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
            date: String::new(),
            unread: true,
            starred: false,
            attachments: if att { vec![AttachmentItem { name: "a.pdf".into(), size: 1, key: None }] } else { vec![] },
        }
    }

    fn open() -> (Store, std::path::PathBuf) {
        let path = std::env::temp_dir().join(format!("penguin-test-{}-{:?}.db", std::process::id(), std::thread::current().id()));
        let _ = std::fs::remove_file(&path);
        (Store::open(&path).unwrap(), path)
    }

    /// 模拟一次同步：items 全部是新下载的
    fn full(validity: u32, items: &[MailItem]) -> FolderSync {
        FolderSync {
            uidvalidity: validity,
            total: items.len() as u32,
            window: items.iter().map(|m| (m.uid, m.unread, m.starred)).collect(),
            fresh: items.to_vec(),
        }
    }

    #[test]
    fn incremental_sync_merges_into_cache() {
        let (s, path) = open();
        assert_eq!(s.known("a", "inbox").unwrap(), (None, HashSet::new()));
        assert!(!s.has_more("a", "inbox"));
        let mut first = full(7, &[item(1, "第一封邮件", "正文", false), item(2, "第二封邮件", "正文", false)]);
        first.total = 50;
        assert!(s.apply_sync("a", "inbox", &first).unwrap());
        assert_eq!(s.known("a", "inbox").unwrap(), (Some(7), HashSet::from([1, 2])));
        assert!(s.has_more("a", "inbox"));

        // 什么都没变
        let same = FolderSync { uidvalidity: 7, total: 2, window: vec![(1, true, false), (2, true, false)], fresh: vec![] };
        assert!(!s.apply_sync("a", "inbox", &same).unwrap());
        assert!(!s.has_more("a", "inbox"));

        // 第 1 封在别处删了，第 2 封在别处读了，来了第 3 封；同一封重复写入也不会搜出两份
        for _ in 0..2 {
            let next = FolderSync {
                uidvalidity: 7,
                total: 2,
                window: vec![(2, false, true), (3, true, false)],
                fresh: vec![item(3, "第三封邮件", "正文", false)],
            };
            assert!(s.apply_sync("a", "inbox", &next).unwrap());
        }
        let all = s.load_folder("a", "inbox").unwrap();
        assert_eq!(all.iter().map(|m| (m.uid, m.unread, m.starred)).collect::<Vec<_>>(), vec![(3, true, false), (2, false, true)]);
        assert_eq!(s.search("第三封邮件", None, false).unwrap().len(), 1);
        assert!(s.search("第一封邮件", None, false).unwrap().is_empty());

        // UIDVALIDITY 变化：旧缓存全部作废
        s.apply_sync("a", "inbox", &full(8, &[item(2, "换了一封", "正文", false)])).unwrap();
        let all = s.load_folder("a", "inbox").unwrap();
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].subject, "换了一封");
        drop(s);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn local_drafts_and_kept_unread() {
        let (s, path) = open();
        let mut out = OutMail {
            to: "a@b.com".into(), cc: String::new(), bcc: "c@d.com".into(), subject: String::new(), text: "草稿正文内容".into(), html: None,
            attachments: vec![OutAttachment { name: "a.txt".into(), data: "aGVsbG8=".into() }],
            in_reply_to: Some("x@y".into()), forward: None, draft_id: Some("d1".into()), from: None,
        };
        s.save_draft("c", "me@x.com", "d1", "2026-12-22T00:00:00Z", &out).unwrap();
        s.save_draft("c", "me@x.com", "d2", "2026-12-22T00:00:01Z", &out).unwrap();
        out.subject = "改过".into();
        s.save_draft("c", "me@x.com", "d1", "2026-12-22T00:00:02Z", &out).unwrap();
        // 反复保存同一份草稿只有一条，密送、附件、回复关系都还在
        let list = s.load_folder("c", "drafts").unwrap();
        assert_eq!(list.iter().map(|m| m.subject.as_str()).collect::<Vec<_>>(), ["（无主题）", "改过"]);
        assert_eq!(list[1].attachments[0].size, 5);
        assert_eq!(s.search("草稿正文内容", None, false).unwrap().len(), 2);
        let back = s.load_draft("c", "d1").unwrap().unwrap();
        assert_eq!((back.bcc.as_str(), back.in_reply_to.as_deref(), back.attachments.len()), ("c@d.com", Some("x@y"), 1));
        assert_eq!(s.draft_attachment("c", list[1].uid, 0).unwrap(), "aGVsbG8=");
        s.discard_draft("c", "d1").unwrap();
        s.discard_draft("c", "没有这份").unwrap();
        assert!(s.load_draft("c", "d1").unwrap().is_none());
        s.delete_drafts("c", &[list[0].uid]).unwrap();
        assert!(s.load_folder("c", "drafts").unwrap().is_empty());

        s.keep_unread("c", &[1, 2], true).unwrap();
        s.keep_unread("c", &[2], false).unwrap();
        let mut sync = FolderSync { uidvalidity: 1, total: 2, window: vec![(1, false, false), (2, false, false)], fresh: vec![] };
        s.apply_kept_unread("c", &mut sync).unwrap();
        assert_eq!(sync.window, [(1, true, false), (2, false, false)]);

        s.apply_sync("c", "inbox", &full(1, &[item(4, "主题", "正文", true)])).unwrap();
        assert_eq!(s.find_received("c", "<4@t>"), Some(4));
        assert_eq!(s.find_received("c", "none"), None);
        assert!(s.get("c", "inbox", 4).unwrap().is_some() && s.get("c", "inbox", 5).unwrap().is_none());
        drop(s);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn cache_search_flags_and_delete() {
        let (s, path) = open();
        s.apply_sync("a@qq.com", "inbox", &full(1, &[
            item(1, "季度财务报表", "请查收附件中的第三季度财务数据", true),
            item(2, "周末聚餐", "大家周六晚上一起吃饭", false),
            item(3, "Invoice 2026", "Please find the invoice attached", true),
        ])).unwrap();
        s.apply_sync("b@163.com", "inbox", &full(1, &[item(1, "另一个账号的财务邮件", "财务审批流程", false)])).unwrap();

        // 读取缓存：按 UID 倒序，并带上账号
        let all = s.load_folder("a@qq.com", "inbox").unwrap();
        assert_eq!(all.iter().map(|m| m.uid).collect::<Vec<_>>(), vec![3, 2, 1]);
        assert!(all.iter().all(|m| m.account == "a@qq.com"));

        // ≥3 个字符：走 FTS5 trigram，中文子串可命中
        let r = s.search("财务报表", Some("a@qq.com"), false).unwrap();
        assert_eq!(r.len(), 1);
        assert_eq!(r[0].uid, 1);
        // 英文不区分大小写
        assert_eq!(s.search("INVOICE", None, false).unwrap().len(), 1);
        // 不限账号时跨账号命中
        // 2 个字符走 LIKE：账号 a 一封（财务报表/财务数据是同一封）+ 账号 b 一封
        assert_eq!(s.search("财务", None, false).unwrap().len(), 2);
        // 限定账号
        assert_eq!(s.search("财务", Some("b@163.com"), false).unwrap().len(), 1);
        // 仅有附件
        let with_att = s.search("财务", None, true).unwrap();
        assert_eq!(with_att.len(), 1);
        assert_eq!(with_att[0].account, "a@qq.com");
        // 含引号等特殊字符不应报错
        assert!(s.search("a\"b", None, false).is_ok());
        assert!(s.search("100%_", None, false).unwrap().is_empty());

        // 标记同步到缓存
        s.update_flag("a@qq.com", "inbox", 2, "seen", true).unwrap();
        s.update_flag("a@qq.com", "inbox", 2, "flagged", true).unwrap();
        let m = s.load_folder("a@qq.com", "inbox").unwrap().into_iter().find(|m| m.uid == 2).unwrap();
        assert!(!m.unread && m.starred);

        // 删除后搜索也应消失
        s.delete_mails("a@qq.com", "inbox", &[1]).unwrap();
        assert!(s.search("财务报表", None, false).unwrap().is_empty());

        // 重新同步后只剩服务器上还有的
        s.apply_sync("a@qq.com", "inbox", &full(1, &[item(9, "新邮件", "内容", false)])).unwrap();
        assert_eq!(s.load_folder("a@qq.com", "inbox").unwrap().len(), 1);

        // 移除账号只清除该账号
        s.delete_account("a@qq.com").unwrap();
        assert!(s.load_folder("a@qq.com", "inbox").unwrap().is_empty());
        assert_eq!(s.load_folder("b@163.com", "inbox").unwrap().len(), 1);
        drop(s);
        let _ = std::fs::remove_file(path);
    }
}
