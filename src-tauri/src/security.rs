//! 离线钓鱼邮件检测 + SPF/DKIM/DMARC 认证头解析 + RFC 2369/8058 一键退订头解析。
//! 借鉴 DaMail 规则设计：纯离线本地计算，零网络开销、零模型费用。
//! - 认证结果只认最上面那条 `Authentication-Results` 的 authserv-id（防止发件人伪造），且只用“失败”加分、不用“通过”减分
//! - 得分 < 30 为 safe，30..60 为 suspicious，>= 60 为 dangerous

use serde::{Deserialize, Serialize};
use std::net::IpAddr;

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
pub struct MailSecurity {
    /// "safe" | "suspicious" | "dangerous"
    #[serde(default)]
    pub verdict: String,
    #[serde(default)]
    pub score: u16,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub spf: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dkim: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dmarc: Option<String>,
    /// 命中的中文风险说明（为空表示未检出风险）
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub reasons: Vec<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
pub struct UnsubscribeInfo {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub http: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mailto: Option<String>,
    #[serde(default)]
    pub one_click: bool,
}

impl UnsubscribeInfo {
    pub fn is_empty(&self) -> bool {
        self.http.is_none() && self.mailto.is_none()
    }
}

const FREEMAIL: &[&str] = &[
    "qq.com", "foxmail.com", "163.com", "126.com", "yeah.net", "sina.com", "sohu.com",
    "gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "msn.com",
    "icloud.com", "me.com", "yahoo.com", "proton.me", "protonmail.com", "aliyun.com",
];

const BRANDS: &[(&str, &[&str], &[&str])] = &[
    ("Apple / iCloud", &["apple", "icloud"], &["apple.com", "icloud.com", "me.com"]),
    ("Microsoft", &["microsoft", "office365", "onedrive"], &["microsoft.com", "live.com", "office.com", "office365.com"]),
    ("Google", &["google", "gmail"], &["google.com", "accounts.google.com", "youtube.com"]),
    ("PayPal", &["paypal"], &["paypal.com"]),
    ("GitHub", &["github"], &["github.com"]),
    ("Amazon", &["amazon", "aws"], &["amazon.com", "amazon.cn", "amazonaws.com"]),
    ("支付宝", &["支付宝", "alipay"], &["alipay.com", "antgroup.com"]),
    ("微信 / 腾讯", &["微信", "wechat", "腾讯", "tencent"], &["qq.com", "tencent.com", "weixin.qq.com"]),
    ("阿里云", &["阿里云", "aliyun"], &["aliyun.com", "alibaba-inc.com", "alibabacloud.com"]),
    ("银行/财务", &["工商银行", "建设银行", "招商银行", "中国银行", "农业银行", "citibank", "hsbc"], &["icbc.com.cn", "ccb.com", "cmbchina.com", "boc.cn", "abchina.com", "citi.com", "hsbc.com"]),
];

const DANGEROUS_EXTS: &[&str] = &[
    "exe", "bat", "cmd", "com", "scr", "pif", "msi", "msp", "vbs", "vbe",
    "js", "jse", "wsf", "wsh", "ps1", "hta", "lnk", "iso", "img", "cab",
    "reg", "jar", "chm", "html", "htm", "svg",
];

/// 从原始邮件字节中提取头部区块并按 RFC 5322 展开折行（最多看前 128 KB）
pub fn unfold_headers(raw: &[u8]) -> String {
    let slice = &raw[..raw.len().min(128 * 1024)];
    let text = String::from_utf8_lossy(slice);
    let end = text
        .find("\r\n\r\n")
        .or_else(|| text.find("\n\n"))
        .unwrap_or(text.len());
    let head = &text[..end];
    let mut out = String::with_capacity(head.len());
    for line in head.lines() {
        let line = line.trim_end_matches('\r');
        if line.starts_with(' ') || line.starts_with('\t') {
            out.push(' ');
            out.push_str(line.trim());
        } else {
            if !out.is_empty() {
                out.push('\n');
            }
            out.push_str(line);
        }
    }
    out
}

fn find_header_values(unfolded: &str, name: &str) -> Vec<String> {
    let prefix = format!("{}:", name.to_ascii_lowercase());
    let mut out = Vec::new();
    for line in unfolded.lines() {
        if line.len() >= prefix.len() && line[..prefix.len()].eq_ignore_ascii_case(&prefix) {
            out.push(line[prefix.len()..].trim().to_string());
        }
    }
    out
}

/// 解析 RFC 2369 `List-Unsubscribe` 与 RFC 8058 `List-Unsubscribe-Post`
pub fn parse_unsubscribe(unfolded: &str) -> UnsubscribeInfo {
    let mut info = UnsubscribeInfo::default();
    let Some(unsub) = find_header_values(unfolded, "List-Unsubscribe").into_iter().next() else {
        return info;
    };
    let mut accept_uri = |uri: &str| {
        let uri = uri.trim();
        if uri.is_empty() || uri.len() > 2000 {
            return;
        }
        let low = uri.to_ascii_lowercase();
        if low.starts_with("https://") {
            if info.http.as_deref().is_none_or(|u| !u.to_ascii_lowercase().starts_with("https://")) {
                info.http = Some(uri.to_string());
            }
        } else if low.starts_with("http://") {
            if info.http.is_none() {
                info.http = Some(uri.to_string());
            }
        } else if low.starts_with("mailto:") && info.mailto.is_none() {
            info.mailto = Some(uri.to_string());
        }
    };
    let mut rest = unsub.as_str();
    let mut found_bracket = false;
    while let Some(s) = rest.find('<') {
        rest = &rest[s + 1..];
        let Some(e) = rest.find('>') else { break };
        found_bracket = true;
        accept_uri(&rest[..e]);
        rest = &rest[e + 1..];
    }
    // 兼容少数未加尖括号的发信方（直接写 List-Unsubscribe: https://...）
    if !found_bracket {
        for tok in unsub.split(|c: char| c == ',' || c.is_whitespace()) {
            accept_uri(tok.trim_matches(['<', '>', '"', '\'']));
        }
    }
    if let Some(post) = find_header_values(unfolded, "List-Unsubscribe-Post").into_iter().next() {
        if post.to_ascii_lowercase().contains("list-unsubscribe=one-click")
            && info.http.as_deref().is_some_and(|u| u.to_ascii_lowercase().starts_with("https://"))
        {
            info.one_click = true;
        }
    }
    info
}

fn truncate_utf8(s: &str, max_bytes: usize) -> &str {
    if s.len() <= max_bytes {
        return s;
    }
    let mut i = max_bytes;
    while i > 0 && !s.is_char_boundary(i) {
        i -= 1;
    }
    &s[..i]
}

fn strip_tags_compact(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut in_tag = false;
    for ch in s.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => in_tag = false,
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// 当邮件没有标准 `List-Unsubscribe` 邮件头时，从 HTML 正文页脚兜底识别明确的“退订 / Unsubscribe”链接
pub fn extract_html_unsubscribe(html: &str) -> Option<String> {
    let slice = truncate_utf8(html, 512 * 1024);
    let low = slice.to_ascii_lowercase();
    let mut pos = 0usize;
    let mut candidate: Option<String> = None;

    const TEXT_KEYS: &[&str] = &[
        "退订",
        "取消订阅",
        "不再接收",
        "停止接收",
        "取消关注",
        "unsubscribe",
        "opt out",
        "opt-out",
        "manage preferences",
        "email preferences",
        "subscription preferences",
    ];
    const URL_HINTS: &[&str] = &["unsubscribe", "optout", "opt-out", "unsub", "cancel_sub", "tuiding"];
    const SOFT_TEXT: &[&str] = &["退", "订阅", "unsub", "opt", "preference", "setting", "manage", "这里", "此", "点", "here", "click"];

    while pos < low.len() {
        let Some(rel) = low[pos..].find("<a") else { break };
        let start = pos + rel;
        let next_b = low.as_bytes().get(start + 2).copied().unwrap_or(b'>');
        if !matches!(next_b, b' ' | b'\t' | b'\r' | b'\n' | b'>') {
            pos = start + 2;
            continue;
        }
        let Some(gt_rel) = low[start..].find('>') else { break };
        let tag_end = start + gt_rel;
        let tag = &slice[start..tag_end];
        let tag_low = &low[start..tag_end];
        pos = tag_end + 1;

        let Some(href_rel) = tag_low.find("href=") else { continue };
        let after_eq = tag[href_rel + 5..].trim_start();
        let raw_href = if let Some(rest) = after_eq.strip_prefix('"') {
            rest.split_once('"').map(|(h, _)| h).unwrap_or(rest)
        } else if let Some(rest) = after_eq.strip_prefix('\'') {
            rest.split_once('\'').map(|(h, _)| h).unwrap_or(rest)
        } else {
            after_eq.split_once(char::is_whitespace).map(|(h, _)| h).unwrap_or(after_eq)
        };
        let decoded = raw_href.trim().replace("&amp;", "&");
        if decoded.is_empty() || decoded.len() > 2000 {
            continue;
        }
        let norm = if decoded.starts_with("//") { format!("https:{decoded}") } else { decoded };
        let Ok(url) = tauri::Url::parse(&norm) else { continue };
        if !matches!(url.scheme(), "http" | "https") {
            continue;
        }

        let Some(close_rel) = low[pos..].find("</a>") else { break };
        let inner = &slice[pos..pos + close_rel];
        let text = strip_tags_compact(inner);
        let text_low = text.to_ascii_lowercase();
        let text_chars = text.chars().count();

        let exact_text = text_chars > 0 && text_chars <= 48 && TEXT_KEYS.iter().any(|k| text_low.contains(k));
        let url_low = url.as_str().to_ascii_lowercase();
        let url_hint = URL_HINTS.iter().any(|k| url_low.contains(k))
            && text_chars <= 48
            && (text_chars == 0 || SOFT_TEXT.iter().any(|k| text_low.contains(k)));

        if exact_text || url_hint {
            candidate = Some(url.to_string());
        }
    }
    candidate
}

/// 合并邮件头退订信息与 HTML 页脚退订链接（高危钓鱼邮件禁用 HTML 兜底，避免把钓鱼链接包装成退订入口）
pub fn merge_unsubscribe(mut header: UnsubscribeInfo, html: Option<&str>, allow_html_fallback: bool) -> Option<UnsubscribeInfo> {
    if header.http.is_none() && allow_html_fallback {
        if let Some(url) = html.and_then(extract_html_unsubscribe) {
            header.http = Some(url);
        }
    }
    if header.is_empty() { None } else { Some(header) }
}

fn extract_auth_value(lower_vals: &str, key: &str) -> Option<String> {
    let needle = format!("{key}=");
    let mut pos = 0;
    while let Some(rel) = lower_vals[pos..].find(&needle) {
        let abs = pos + rel;
        let boundary_ok = abs == 0 || !lower_vals.as_bytes()[abs - 1].is_ascii_alphanumeric();
        if boundary_ok {
            let val: String = lower_vals[abs + needle.len()..]
                .chars()
                .take_while(|c| c.is_ascii_alphabetic())
                .collect();
            if !val.is_empty() {
                return Some(val);
            }
        }
        pos = abs + needle.len();
    }
    None
}

fn extract_all_dkim(lower_vals: &str) -> Vec<String> {
    let mut out = Vec::new();
    let needle = "dkim=";
    let mut pos = 0;
    while let Some(rel) = lower_vals[pos..].find(needle) {
        let abs = pos + rel;
        let boundary_ok = abs == 0 || !lower_vals.as_bytes()[abs - 1].is_ascii_alphanumeric();
        if boundary_ok {
            let val: String = lower_vals[abs + needle.len()..]
                .chars()
                .take_while(|c| c.is_ascii_alphabetic())
                .collect();
            if !val.is_empty() {
                out.push(val);
            }
        }
        pos = abs + needle.len();
    }
    out
}

/// 只认最顶层收件服务器的 `Authentication-Results` authserv-id，忽略可能由发件人伪造的下方记录
pub fn parse_auth_results(unfolded: &str) -> (Option<String>, Option<String>, Option<String>) {
    let headers = find_header_values(unfolded, "Authentication-Results");
    let Some(first) = headers.first() else {
        return (None, None, None);
    };
    let Some((top_id_raw, _)) = first.split_once(';') else {
        return (None, None, None);
    };
    let top_id = top_id_raw.split_whitespace().collect::<Vec<_>>().join(" ").to_ascii_lowercase();
    if top_id.is_empty() {
        return (None, None, None);
    }

    let mut spf: Option<String> = None;
    let mut dkim_list: Vec<String> = Vec::new();
    let mut dmarc: Option<String> = None;

    for raw in &headers {
        let Some((id_raw, body)) = raw.split_once(';') else { continue };
        let id = id_raw.split_whitespace().collect::<Vec<_>>().join(" ").to_ascii_lowercase();
        if id != top_id {
            continue;
        }
        let low = body.to_ascii_lowercase();
        if spf.is_none() {
            spf = extract_auth_value(&low, "spf");
        }
        dkim_list.extend(extract_all_dkim(&low));
        if dmarc.is_none() {
            dmarc = extract_auth_value(&low, "dmarc");
        }
    }
    let dkim = if dkim_list.is_empty() {
        None
    } else if dkim_list.iter().any(|v| v == "pass") {
        Some("pass".to_string())
    } else {
        dkim_list.into_iter().next()
    };
    (spf, dkim, dmarc)
}

fn domain_of(addr: &str) -> String {
    addr.rsplit('@').next().unwrap_or("").trim().trim_end_matches('>').to_ascii_lowercase()
}

fn base_domain(host: &str) -> String {
    let h = host.trim().trim_matches(['[', ']']).trim_end_matches('.').to_ascii_lowercase();
    if h.parse::<IpAddr>().is_ok() {
        return h;
    }
    let parts: Vec<&str> = h.split('.').collect();
    if parts.len() <= 2 {
        return h;
    }
    let last2 = format!("{}.{}", parts[parts.len() - 2], parts[parts.len() - 1]);
    let sld = matches!(
        last2.as_str(),
        "com.cn" | "net.cn" | "org.cn" | "gov.cn" | "edu.cn" | "co.uk" | "org.uk" | "com.hk" | "com.tw" | "co.jp" | "com.au" | "com.sg"
    );
    if sld && parts.len() >= 3 {
        format!("{}.{last2}", parts[parts.len() - 3])
    } else {
        last2
    }
}

fn under_domain(host: &str, domain: &str) -> bool {
    host == domain || host.ends_with(&format!(".{domain}"))
}

fn extract_reply_to_domain(unfolded: &str) -> Option<String> {
    let v = find_header_values(unfolded, "Reply-To").into_iter().next()?;
    let addr = v
        .split(['<', '>', ',', ';', ' '])
        .find(|tok| tok.contains('@'))?;
    let d = domain_of(addr);
    if d.is_empty() { None } else { Some(d) }
}

/// 扫描 HTML 中的 `<a href="...">text</a>`，检查 IP 直连 / userinfo 欺骗 / punycode / 文本域名与真实 href 不符
fn scan_html_links(html: &str) -> (bool, bool, bool, bool) {
    let mut has_ip = false;
    let mut has_userinfo = false;
    let mut has_punycode = false;
    let mut has_mismatch = false;

    let slice = truncate_utf8(html, 256 * 1024);
    let low = slice.to_ascii_lowercase();
    let mut pos = 0;
    let mut checked = 0usize;

    while checked < 80 {
        let Some(rel) = low[pos..].find("<a ") else { break };
        let start = pos + rel;
        let Some(gt_rel) = low[start..].find('>') else { break };
        let tag_end = start + gt_rel;
        let tag = &slice[start..tag_end];
        let tag_low = &low[start..tag_end];

        pos = tag_end + 1;
        let Some(href_rel) = tag_low.find("href=") else { continue };
        let after_eq = tag[href_rel + 5..].trim_start();
        let (href, _) = if let Some(rest) = after_eq.strip_prefix('"') {
            rest.split_once('"').unwrap_or((rest, ""))
        } else if let Some(rest) = after_eq.strip_prefix('\'') {
            rest.split_once('\'').unwrap_or((rest, ""))
        } else {
            after_eq.split_once(char::is_whitespace).unwrap_or((after_eq, ""))
        };
        let href = href.trim();
        let norm = if href.starts_with("//") { format!("https:{href}") } else { href.to_string() };
        let Ok(url) = tauri::Url::parse(&norm) else { continue };
        if !matches!(url.scheme(), "http" | "https") {
            continue;
        }
        checked += 1;
        if !url.username().is_empty() {
            has_userinfo = true;
        }
        if let Some(host) = url.host_str() {
            let h = host.trim_matches(['[', ']']).to_ascii_lowercase();
            if h.parse::<IpAddr>().is_ok() {
                has_ip = true;
            }
            if h.contains("xn--") {
                has_punycode = true;
            }
            // 检查链接可见文本是否伪装成另一个 http(s) 域名
            if let Some(close_rel) = low[pos..].find("</a>") {
                let inner = &slice[pos..pos + close_rel];
                let trimmed = inner.trim();
                if !trimmed.contains('<') && (trimmed.starts_with("http://") || trimmed.starts_with("https://")) {
                    if let Ok(text_url) = tauri::Url::parse(trimmed) {
                        if let Some(th) = text_url.host_str() {
                            if base_domain(th) != base_domain(&h) {
                                has_mismatch = true;
                            }
                        }
                    }
                }
            }
        }
    }
    (has_ip, has_userinfo, has_punycode, has_mismatch)
}

/// 综合离线安全评估（仅针对非自己发送的收件箱/垃圾箱邮件，草稿/已发送不做风险告警）
pub fn analyze_mail(
    unfolded_headers: &str,
    from_name: &str,
    from_address: &str,
    html: Option<&str>,
    attachment_names: &[String],
) -> MailSecurity {
    let (spf, dkim, dmarc) = parse_auth_results(unfolded_headers);
    let mut score: u16 = 0;
    let mut reasons: Vec<String> = Vec::new();

    if dmarc.as_deref() == Some("fail") {
        score += 35;
        reasons.push("DMARC 发件域名认证失败，发件人地址可能被伪造".into());
    } else if matches!(spf.as_deref(), Some("fail" | "softfail")) && dkim.as_deref() != Some("pass") {
        score += 30;
        reasons.push("SPF 认证未通过且无有效 DKIM 签名".into());
    }

    let from_dom = domain_of(from_address);
    let from_base = base_domain(&from_dom);

    if from_dom.contains("xn--") {
        score += 30;
        reasons.push("发件人域名包含 Punycode 编码字符（常见仿冒域名手法）".into());
    }

    // 显示名疑似冒充知名品牌，但发件域既非品牌官方域，或是免费个人邮箱
    let name_low = from_name.to_ascii_lowercase();
    if !name_low.is_empty() && !from_dom.is_empty() {
        let is_free = FREEMAIL.iter().any(|f| from_dom == *f);
        for &(label, tokens, official_domains) in BRANDS {
            if tokens.iter().any(|t| name_low.contains(t)) {
                let official = !is_free && official_domains.iter().any(|d| under_domain(&from_dom, d));
                if !official {
                    score += 35;
                    reasons.push(format!("发件人名称提及「{label}」，但实际发件域名为 {from_dom}"));
                    break;
                }
            }
        }
    }

    // Reply-To 指向完全不同的域名
    if let Some(reply_dom) = extract_reply_to_domain(unfolded_headers) {
        if !from_base.is_empty() && base_domain(&reply_dom) != from_base {
            let reply_free = FREEMAIL.iter().any(|f| reply_dom == *f);
            if reply_free && !FREEMAIL.iter().any(|f| from_dom == *f) {
                score += 25;
                reasons.push(format!("回复地址指向个人免费邮箱（{reply_dom}），与发件域不一致"));
            }
        }
    }

    // HTML 链接风险扫描
    if let Some(h) = html {
        let (has_ip, has_userinfo, has_punycode, has_mismatch) = scan_html_links(h);
        if has_userinfo {
            score += 35;
            reasons.push("邮件中包含带 @ 伪装域名的欺骗性链接".into());
        }
        if has_mismatch {
            score += 30;
            reasons.push("邮件中链接显示的网址与实际跳转域名不一致".into());
        }
        if has_ip {
            score += 25;
            reasons.push("邮件中包含直接指向 IP 地址的外部链接".into());
        }
        if has_punycode {
            score += 25;
            reasons.push("邮件中包含 Punycode 仿冒域名链接".into());
        }
    }

    // 高危附件扩展名检测
    let bad_att = attachment_names.iter().find(|n| {
        std::path::Path::new(n)
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|ext| DANGEROUS_EXTS.contains(&ext.to_ascii_lowercase().as_str()))
    });
    if let Some(att) = bad_att {
        score += 30;
        reasons.push(format!("包含可执行或脚本类高危附件（{att}），请勿轻易打开"));
    }

    let verdict = if score >= 60 {
        "dangerous"
    } else if score >= 30 {
        "suspicious"
    } else {
        "safe"
    };

    MailSecurity {
        verdict: verdict.to_string(),
        score,
        spf,
        dkim,
        dmarc,
        reasons,
    }
}

/// 校验一键退订 URL 是否安全（仅允许公网 https://，防止内网 SSRF）
pub fn validate_one_click_url(raw: &str) -> Result<tauri::Url, String> {
    let url = tauri::Url::parse(raw.trim()).map_err(|_| "退订链接格式不正确".to_string())?;
    if url.scheme() != "https" {
        return Err("一键退订只支持 https 链接".into());
    }
    let host = url.host_str().ok_or("退订链接缺少域名")?.trim_matches(['[', ']']).to_ascii_lowercase();
    if host == "localhost" || host.ends_with(".local") || host.ends_with(".internal") {
        return Err("不允许向本机或内网地址发送退订请求".into());
    }
    if let Ok(ip) = host.parse::<IpAddr>() {
        let forbidden = match ip {
            IpAddr::V4(v4) => v4.is_loopback() || v4.is_private() || v4.is_link_local() || v4.is_unspecified(),
            IpAddr::V6(v6) => v6.is_loopback() || v6.is_unspecified(),
        };
        if forbidden {
            return Err("不允许向私网 IP 发送退订请求".into());
        }
    }
    Ok(url)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_top_auth_results_and_ignores_spoofed_lower_headers() {
        let raw = concat!(
            "Authentication-Results: mx.qq.com; spf=fail smtp.mailfrom=evil.com; dkim=none; dmarc=fail\r\n",
            "Authentication-Results: forged.evil.com; spf=pass; dkim=pass; dmarc=pass\r\n",
            "From: \"PayPal Support\" <billing@gmail.com>\r\n",
            "Reply-To: scammer@163.com\r\n",
            "\r\n",
            "body"
        );
        let head = unfold_headers(raw.as_bytes());
        let sec = analyze_mail(
            &head,
            "PayPal Support",
            "billing@gmail.com",
            Some(r#"<a href="https://evil.xyz/login">https://www.paypal.com/verify</a>"#),
            &["invoice.exe".into()],
        );
        assert_eq!(sec.spf.as_deref(), Some("fail"));
        assert_eq!(sec.dmarc.as_deref(), Some("fail"));
        assert_eq!(sec.verdict, "dangerous");
        assert!(sec.score >= 100);
        assert!(sec.reasons.len() >= 4);
    }

    #[test]
    fn parses_rfc8058_one_click_unsubscribe_headers() {
        let raw = concat!(
            "List-Unsubscribe: <mailto:unsub@substack.com?subject=unsubscribe>,\r\n",
            " <https://substack.com/unsubscribe/abc123>\r\n",
            "List-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n",
            "\r\nhello"
        );
        let head = unfold_headers(raw.as_bytes());
        let u = parse_unsubscribe(&head);
        assert_eq!(u.http.as_deref(), Some("https://substack.com/unsubscribe/abc123"));
        assert_eq!(u.mailto.as_deref(), Some("mailto:unsub@substack.com?subject=unsubscribe"));
        assert!(u.one_click);
    }

    #[test]
    fn rejects_ssrf_in_one_click_unsubscribe() {
        assert!(validate_one_click_url("https://substack.com/unsub").is_ok());
        assert!(validate_one_click_url("http://substack.com/unsub").is_err());
        assert!(validate_one_click_url("https://127.0.0.1/unsub").is_err());
        assert!(validate_one_click_url("https://192.168.1.1/unsub").is_err());
        assert!(validate_one_click_url("https://localhost/unsub").is_err());
    }

    #[test]
    fn parses_bare_header_and_html_footer_unsubscribe_fallback() {
        let bare = unfold_headers(b"List-Unsubscribe: https://news.example.com/unsub?id=1\r\n\r\nhi");
        let u = parse_unsubscribe(&bare);
        assert_eq!(u.http.as_deref(), Some("https://news.example.com/unsub?id=1"));
        assert!(!u.one_click);

        let html = r#"
            <div><a href="https://blog.example.com/post/1">阅读全文</a></div>
            <footer>不想再收到？<a href="https://blog.example.com/unsub?uid=42&amp;tok=abc"><span>退订此类邮件</span></a></footer>
        "#;
        let merged = merge_unsubscribe(UnsubscribeInfo::default(), Some(html), true).unwrap();
        assert_eq!(merged.http.as_deref(), Some("https://blog.example.com/unsub?uid=42&tok=abc"));
        assert!(!merged.one_click);

        // 高危钓鱼邮件禁用 HTML 页脚退订兜底
        assert!(merge_unsubscribe(UnsubscribeInfo::default(), Some(html), false).is_none());
    }
}
