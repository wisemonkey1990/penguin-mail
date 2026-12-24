//! 本地自动化收件规则引擎（Auto-Triage）：
//! 新邮件到达收件箱时按用户自定义规则自动标星、标已读、移至垃圾邮件/已删除或静音桌面通知。
//! 规则存放在独立 `rules.json`（与 accounts.json 同级），清理邮件缓存不会丢失规则。

use crate::mail::MailItem;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum MatchField {
    From,
    To,
    Subject,
    Body,
    HasAttachment,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RuleCondition {
    pub field: MatchField,
    /// 匹配关键字（大小写不敏感子串）；当 field = HasAttachment 时忽略 value（或 "false" 表示无附件）
    #[serde(default)]
    pub value: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, Eq)]
pub struct RuleActions {
    #[serde(default)]
    pub mark_read: bool,
    #[serde(default)]
    pub star: bool,
    /// 可选移至 "junk" 或 "trash"
    #[serde(default)]
    pub move_to: Option<String>,
    /// 静音：不弹桌面新邮件通知
    #[serde(default)]
    pub mute: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct MailRule {
    pub id: String,
    pub name: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    /// 可选限定账号 id；为空表示对全部账号生效
    #[serde(default)]
    pub account_id: Option<String>,
    /// true = 满足全部条件（AND）；false = 满足任一条件（OR）
    #[serde(default = "default_true")]
    pub match_all: bool,
    #[serde(default)]
    pub conditions: Vec<RuleCondition>,
    #[serde(default)]
    pub actions: RuleActions,
}

fn default_true() -> bool {
    true
}

/// 一封邮件经过全部启用的规则评估后的汇总动作
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RuleOutcome {
    pub matched_rules: Vec<String>,
    pub mark_read: bool,
    pub star: bool,
    pub move_to: Option<String>,
    pub mute: bool,
}

#[cfg(test)]
impl RuleOutcome {
    pub fn has_any(&self) -> bool {
        !self.matched_rules.is_empty() && (self.mark_read || self.star || self.move_to.is_some() || self.mute)
    }
}

fn contains_ci(haystack: &str, needle: &str) -> bool {
    let n = needle.trim();
    if n.is_empty() {
        return false;
    }
    haystack.to_lowercase().contains(&n.to_lowercase())
}

fn condition_matches(cond: &RuleCondition, m: &MailItem) -> bool {
    match cond.field {
        MatchField::From => contains_ci(&m.from_name, &cond.value) || contains_ci(&m.from_address, &cond.value),
        MatchField::To => contains_ci(&m.to, &cond.value) || contains_ci(&m.cc, &cond.value) || contains_ci(&m.delivered_to, &cond.value),
        MatchField::Subject => contains_ci(&m.subject, &cond.value),
        MatchField::Body => contains_ci(&m.body, &cond.value) || contains_ci(&m.preview, &cond.value),
        MatchField::HasAttachment => {
            let want = !cond.value.trim().eq_ignore_ascii_case("false");
            !m.attachments.is_empty() == want
        }
    }
}

fn rule_matches(rule: &MailRule, account_id: &str, m: &MailItem) -> bool {
    if !rule.enabled || rule.conditions.is_empty() {
        return false;
    }
    if let Some(target) = rule.account_id.as_deref().filter(|s| !s.is_empty()) {
        if target != account_id {
            return false;
        }
    }
    if rule.match_all {
        rule.conditions.iter().all(|c| condition_matches(c, m))
    } else {
        rule.conditions.iter().any(|c| condition_matches(c, m))
    }
}

/// 评估某账号收到的一封邮件应执行的全部动作；顺序靠前的规则优先决定 `move_to`
pub fn evaluate(rules: &[MailRule], account_id: &str, m: &MailItem) -> RuleOutcome {
    let mut out = RuleOutcome::default();
    for rule in rules {
        if !rule_matches(rule, account_id, m) {
            continue;
        }
        out.matched_rules.push(rule.id.clone());
        out.mark_read |= rule.actions.mark_read;
        out.star |= rule.actions.star;
        out.mute |= rule.actions.mute;
        if out.move_to.is_none() {
            if let Some(dest) = rule.actions.move_to.as_deref() {
                if matches!(dest, "junk" | "trash") {
                    out.move_to = Some(dest.to_string());
                }
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mail::AttachmentItem;

    fn sample_mail() -> MailItem {
        MailItem {
            account: "a1".into(),
            uid: 42,
            folder: "inbox".into(),
            message_id: "<m42@example.com>".into(),
            references: vec![],
            from_name: "GitHub Notifications".into(),
            from_address: "notifications@github.com".into(),
            to: "dev@example.com".into(),
            cc: String::new(),
            delivered_to: String::new(),
            subject: "[penguin-mail] Release v1.0 Invoice".into(),
            preview: "Your monthly invoice is attached".into(),
            body: "Your monthly invoice is attached. Total: $49.".into(),
            html: None,
            date: "2026-12-23T10:00:00Z".into(),
            unread: true,
            starred: false,
            attachments: vec![AttachmentItem {
                name: "invoice.pdf".into(),
                size: 12000,
                key: None,
                section: None,
                encoding: None,
            }],
            security: None,
            unsubscribe: None,
        }
    }

    #[test]
    fn matches_and_merges_multiple_rules() {
        let m = sample_mail();
        let rules = vec![
            MailRule {
                id: "r1".into(),
                name: "账单标星".into(),
                enabled: true,
                account_id: None,
                match_all: true,
                conditions: vec![
                    RuleCondition { field: MatchField::Subject, value: "invoice".into() },
                    RuleCondition { field: MatchField::HasAttachment, value: "true".into() },
                ],
                actions: RuleActions { star: true, ..Default::default() },
            },
            MailRule {
                id: "r2".into(),
                name: "GitHub 静音并已读".into(),
                enabled: true,
                account_id: Some("a1".into()),
                match_all: false,
                conditions: vec![
                    RuleCondition { field: MatchField::From, value: "github.com".into() },
                    RuleCondition { field: MatchField::Subject, value: "不存在".into() },
                ],
                actions: RuleActions { mark_read: true, mute: true, move_to: Some("junk".into()), ..Default::default() },
            },
            MailRule {
                id: "r3".into(),
                name: "禁用规则".into(),
                enabled: false,
                account_id: None,
                match_all: true,
                conditions: vec![RuleCondition { field: MatchField::From, value: "github".into() }],
                actions: RuleActions { move_to: Some("trash".into()), ..Default::default() },
            },
        ];

        let out = evaluate(&rules, "a1", &m);
        assert!(out.has_any());
        assert_eq!(out.matched_rules, vec!["r1", "r2"]);
        assert!(out.star);
        assert!(out.mark_read);
        assert!(out.mute);
        assert_eq!(out.move_to.as_deref(), Some("junk"));

        // 账号不匹配时 r2 不触发，只命中 r1
        let other = evaluate(&rules, "a2", &m);
        assert_eq!(other.matched_rules, vec!["r1"]);
        assert!(other.star && !other.mute && other.move_to.is_none());
    }

    #[test]
    fn ignores_invalid_move_targets_and_empty_conditions() {
        let m = sample_mail();
        let rules = vec![
            MailRule {
                id: "empty".into(),
                name: "空条件".into(),
                enabled: true,
                account_id: None,
                match_all: true,
                conditions: vec![],
                actions: RuleActions { star: true, ..Default::default() },
            },
            MailRule {
                id: "bad-dest".into(),
                name: "非法目标".into(),
                enabled: true,
                account_id: None,
                match_all: true,
                conditions: vec![RuleCondition { field: MatchField::Body, value: "$49".into() }],
                actions: RuleActions { move_to: Some("sent".into()), ..Default::default() },
            },
        ];
        let out = evaluate(&rules, "a1", &m);
        assert_eq!(out.matched_rules, vec!["bad-dest"]);
        assert!(out.move_to.is_none());
        assert!(!out.has_any());
    }
}
