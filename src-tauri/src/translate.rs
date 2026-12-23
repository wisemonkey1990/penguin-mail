//! 调用兼容 OpenAI 格式的大模型接口。只在用户点“翻译”、测试或获取模型列表时联网。

use serde_json::{json, Map, Value};
use std::net::IpAddr;
use std::sync::LazyLock;
use std::time::Duration;
use tauri::Url;
use ureq::tls::{RootCerts, TlsConfig, TlsProvider};

const KEYRING_SERVICE: &str = "penguin-mail-translate";

/// 本机或局域网地址：允许 http，也不强制要密钥（如 Ollama）
fn is_local(url: &Url) -> bool {
    let host = url.host_str().unwrap_or("").trim_matches(['[', ']']);
    host == "localhost"
        || match host.parse::<IpAddr>() {
            Ok(IpAddr::V4(ip)) => ip.is_loopback() || ip.is_private(),
            Ok(IpAddr::V6(ip)) => ip.is_loopback(),
            Err(_) => false,
        }
}

/// 规范化接口地址。公网地址必须是 https，否则密钥和正文会明文传输
pub fn parse_base(base: &str) -> Result<Url, String> {
    let text = base.trim().trim_end_matches('/').trim_end_matches("/chat/completions").trim_end_matches('/');
    let url = Url::parse(text).map_err(|_| "接口地址不正确，应以 https:// 开头".to_string())?;
    if url.host_str().is_none() || !url.username().is_empty() || url.password().is_some() || url.query().is_some() {
        return Err("接口地址不正确".into());
    }
    match url.scheme() {
        "https" => Ok(url),
        "http" if is_local(&url) => Ok(url),
        "http" => Err("公网接口必须使用 https，否则密钥和邮件内容会明文传输".into()),
        _ => Err("接口地址不正确，应以 https:// 开头".into()),
    }
}

/// 密钥按服务商（协议+域名+端口）分开存：改了地址，旧密钥不会被发给新的服务商
fn key_entry(url: &Url) -> Result<keyring::Entry, String> {
    keyring::Entry::new(KEYRING_SERVICE, &url.origin().ascii_serialization()).map_err(|e| e.to_string())
}

/// key 为空时删除已保存的密钥
pub fn save_key(base: &str, key: &str) -> Result<(), String> {
    let entry = key_entry(&parse_base(base)?)?;
    let key = key.trim();
    if key.is_empty() {
        return match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(format!("删除密钥失败：{e}")),
        };
    }
    if !key.bytes().all(|b| b.is_ascii_graphic()) {
        return Err("密钥里有空格或中文，请重新复制".into());
    }
    entry.set_password(key).map_err(|e| format!("保存密钥失败：{e}"))
}

pub fn has_key(base: &str) -> bool {
    parse_base(base).and_then(|u| key_entry(&u)).is_ok_and(|e| e.get_password().is_ok())
}

pub fn load_key(base: &str) -> Result<Option<String>, String> {
    let url = parse_base(base)?;
    match key_entry(&url)?.get_password() {
        Ok(k) => Ok(Some(k)),
        Err(keyring::Error::NoEntry) if is_local(&url) => Ok(None),
        Err(keyring::Error::NoEntry) => Err("还没有保存这个服务的 API 密钥".into()),
        Err(e) => Err(format!("读取密钥失败：{e}")),
    }
}

/// 翻译不需要“思考”，关掉能快很多也省钱。各家开关写法不同
fn no_thinking(url: &Url) -> Map<String, Value> {
    let host = url.host_str().unwrap_or("");
    let extra = if host.ends_with("deepseek.com") {
        json!({ "thinking": { "type": "disabled" } })
    } else if host.ends_with("aliyuncs.com") {
        json!({ "enable_thinking": false })
    } else if url.port() == Some(11434) {
        json!({ "reasoning_effort": "none" })
    } else {
        json!({})
    };
    extra.as_object().cloned().unwrap_or_default()
}

/// 全局复用翻译 HTTP 客户端，并行分段翻译时复用 TCP/TLS 连接
static HTTP: LazyLock<ureq::Agent> = LazyLock::new(|| {
    ureq::Agent::config_builder()
        .timeout_connect(Some(Duration::from_secs(15)))
        // 本机小模型可能很慢
        .timeout_global(Some(Duration::from_secs(180)))
        .http_status_as_error(false)
        // 不跟随跳转：正文只发给用户填写的地址
        .max_redirects(0)
        .max_redirects_will_error(false)
        .tls_config(TlsConfig::builder().provider(TlsProvider::NativeTls).root_certs(RootCerts::PlatformVerifier).build())
        .build()
        .into()
});

fn request(url: &Url, path: &str, key: Option<&str>, body: Option<&Value>) -> Result<(u16, String), String> {
    let agent = &*HTTP;
    let full = format!("{}{path}", url.as_str().trim_end_matches('/'));
    let auth = key.map(|k| format!("Bearer {k}"));
    let sent = match body {
        Some(b) => {
            let mut r = agent.post(&full);
            if let Some(a) = &auth {
                r = r.header("Authorization", a);
            }
            // 直接发字符串会带 Content-Length；send_json 是分块传输，有的兼容服务不支持
            r.header("Content-Type", "application/json").send(b.to_string())
        }
        None => {
            let mut r = agent.get(&full);
            if let Some(a) = &auth {
                r = r.header("Authorization", a);
            }
            r.call()
        }
    };
    let fail = |e: ureq::Error| match e {
        ureq::Error::Timeout(_) => "翻译服务没有及时响应，请稍后重试".to_string(),
        e => format!("连接翻译服务失败：{e}"),
    };
    let mut res = sent.map_err(fail)?;
    let status = res.status().as_u16();
    let text = res.body_mut().read_to_string().map_err(fail)?;
    Ok((status, text))
}

fn explain(status: u16, body: &str) -> String {
    let detail = serde_json::from_str::<Value>(body)
        .ok()
        .and_then(|v| {
            let m = v.pointer("/error/message").or_else(|| v.get("message")).or_else(|| v.get("error"))?;
            m.as_str().map(|s| s.chars().take(160).collect::<String>())
        })
        .unwrap_or_default();
    let reason = match status {
        401 | 403 => "API 密钥无效或没有权限",
        402 => "账户余额不足",
        404 => "接口地址或模型名称不正确",
        429 => "请求太频繁或额度已用完",
        300..=399 => "接口地址发生跳转，请填写最终地址",
        500..=599 => "翻译服务暂时不可用",
        _ => "翻译服务拒绝了请求",
    };
    if detail.is_empty() { format!("{reason}（{status}）") } else { format!("{reason}（{status}：{detail}）") }
}

pub fn chat(base: &str, key: Option<&str>, model: &str, system: &str, user: &str) -> Result<String, String> {
    let url = parse_base(base)?;
    let mut body = json!({
        "model": model,
        "stream": false,
        "messages": [{ "role": "system", "content": system }, { "role": "user", "content": user }],
    });
    let extra = no_thinking(&url);
    let plain = body.clone();
    body.as_object_mut().unwrap().extend(extra.clone());
    let (mut status, mut text) = request(&url, "/chat/completions", key, Some(&body))?;
    // 有的模型不认识关闭思考的参数，去掉再试一次
    if status == 400 && !extra.is_empty() {
        (status, text) = request(&url, "/chat/completions", key, Some(&plain))?;
    }
    if status == 429 || status >= 500 {
        std::thread::sleep(Duration::from_secs(2));
        (status, text) = request(&url, "/chat/completions", key, Some(&body))?;
    }
    if status != 200 {
        return Err(explain(status, &text));
    }
    serde_json::from_str::<Value>(&text)
        .ok()
        .and_then(|v| v.pointer("/choices/0/message/content")?.as_str().map(str::to_string))
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| "翻译服务返回的内容无法识别，请检查接口地址".to_string())
}

pub fn models(base: &str, key: Option<&str>) -> Result<Vec<String>, String> {
    let (status, text) = request(&parse_base(base)?, "/models", key, None)?;
    if status != 200 {
        return Err(explain(status, &text));
    }
    let v: Value = serde_json::from_str(&text).map_err(|_| "这个服务没有提供模型列表，请手动填写".to_string())?;
    let mut list: Vec<String> = v["data"].as_array().into_iter().flatten().filter_map(|m| m["id"].as_str().map(str::to_string)).collect();
    list.sort();
    Ok(list)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;

    /// 依次返回给定响应的假服务器，返回收到的请求原文
    fn serve(replies: Vec<(u16, &'static str)>) -> (String, std::thread::JoinHandle<Vec<String>>) {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}/v1/", l.local_addr().unwrap());
        let h = std::thread::spawn(move || {
            let mut seen = vec![];
            for (code, body) in replies {
                let (mut s, _) = l.accept().unwrap();
                let (mut buf, mut chunk) = (Vec::new(), [0u8; 4096]);
                loop {
                    let n = s.read(&mut chunk).unwrap();
                    buf.extend_from_slice(&chunk[..n]);
                    let t = String::from_utf8_lossy(&buf).to_string();
                    let Some(head) = t.find("\r\n\r\n") else { continue };
                    let low = t.to_lowercase();
                    let len = low.split("content-length: ").nth(1).and_then(|x| x.split("\r\n").next()?.parse::<usize>().ok()).unwrap_or(0);
                    if n == 0 || buf.len() >= head + 4 + len {
                        break;
                    }
                }
                seen.push(String::from_utf8_lossy(&buf).to_string());
                let loc = if code == 307 { "Location: http://127.0.0.1:1/\r\n" } else { "" };
                write!(s, "HTTP/1.1 {code} X\r\n{loc}Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
            }
            seen
        });
        (base, h)
    }

    #[test]
    fn base_url_rules() {
        assert_eq!(parse_base(" https://a.com/v1/chat/completions/ ").unwrap().as_str(), "https://a.com/v1");
        for good in ["https://api.deepseek.com", "http://localhost:11434/v1", "http://192.168.1.6:11434/v1", "http://[::1]:1/v1"] {
            assert!(parse_base(good).is_ok(), "{good}");
        }
        for bad in ["http://api.deepseek.com", "api.deepseek.com", "file:///c:/a", "https://u:p@a.com", "http://localhost.evil.com", ""] {
            assert!(parse_base(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn thinking_is_turned_off_per_vendor() {
        let f = |u: &str| Value::Object(no_thinking(&Url::parse(u).unwrap())).to_string();
        assert!(f("https://api.deepseek.com").contains("disabled"));
        assert!(f("https://x.cn-beijing.maas.aliyuncs.com/compatible-mode/v1").contains("enable_thinking"));
        assert_eq!(f("https://api.openai.com/v1"), "{}");
    }

    #[test]
    fn chat_sends_key_and_reads_reply() {
        let (base, h) = serve(vec![(200, r#"{"choices":[{"message":{"content":"hi"}}]}"#)]);
        assert_eq!(chat(&base, Some("sk-1"), "m", "s", "你好").unwrap(), "hi");
        let req = h.join().unwrap().remove(0);
        assert!(req.starts_with("POST /v1/chat/completions "));
        assert!(req.to_lowercase().contains("authorization: bearer sk-1"));
        assert!(req.contains("你好") && req.contains(r#""model":"m""#));
    }

    #[test]
    fn errors_are_explained_and_redirects_not_followed() {
        let (base, h) = serve(vec![(401, r#"{"error":{"message":"bad key"}}"#), (307, "")]);
        let e = chat(&base, None, "m", "s", "u").unwrap_err();
        assert!(e.contains("密钥无效") && e.contains("bad key"), "{e}");
        let e = chat(&base, None, "m", "s", "u").unwrap_err();
        assert!(e.contains("跳转"), "{e}");
        h.join().unwrap();
    }

    /// 需要联网，手动运行：cargo test --lib live -- --ignored
    #[test]
    #[ignore]
    fn live_tls_and_auth_error() {
        for base in ["https://api.deepseek.com", "https://dashscope.aliyuncs.com/compatible-mode/v1"] {
            let e = chat(base, Some("sk-invalid"), "deepseek-flash", "s", "hello").unwrap_err();
            println!("{base} -> {e}");
            assert!(e.contains("密钥无效"), "{e}");
        }
    }

    #[test]
    fn busy_server_is_retried_and_models_listed() {
        let (base, h) = serve(vec![(503, "{}"), (200, r#"{"choices":[{"message":{"content":"ok"}}]}"#), (200, r#"{"data":[{"id":"b"},{"id":"a"}]}"#)]);
        assert_eq!(chat(&base, None, "m", "s", "u").unwrap(), "ok");
        assert_eq!(models(&base, None).unwrap(), ["a", "b"]);
        h.join().unwrap();
    }
}
