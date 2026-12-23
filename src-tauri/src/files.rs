//! 附件落盘与系统打开。附件名和内容都来自邮件，不可信。
use std::fs;
use std::path::{Path, PathBuf};

/// 可以直接打开的类型：只放行文档、图片、音视频和压缩包。
/// 程序、脚本、快捷方式、网页等双击就可能执行代码的一律只能保存。
const OPENABLE: &[&str] = &[
    "pdf", "txt", "csv", "md", "log", "json", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "wps", "et", "dps", "odt", "ods",
    "odp", "rtf", "ofd", "epub", "png", "jpg", "jpeg", "gif", "bmp", "webp", "tif", "tiff", "heic", "mp3", "wav", "m4a", "flac",
    "mp4", "mov", "mkv", "avi", "webm", "zip", "rar", "7z", "eml", "ics", "vcf",
];

pub fn can_open(name: &str) -> bool {
    let ext = Path::new(name).extension().and_then(|e| e.to_str()).unwrap_or("").to_lowercase();
    OPENABLE.contains(&ext.as_str())
}

/// 去掉路径分隔符、控制字符和会颠倒显示顺序的字符（例如把 exe 伪装成 pdf）
pub fn safe_name(name: &str) -> String {
    let s: String = name
        .chars()
        .filter(|c| !c.is_control() && !matches!(c, '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}'))
        .map(|c| if "\\/:*?\"<>|".contains(c) { '_' } else { c })
        .collect();
    let s = s.trim().trim_end_matches(['.', ' ']);
    let stem = s.split('.').next().unwrap_or("").trim().to_uppercase();
    let reserved = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || (stem.len() == 4 && (stem.starts_with("COM") || stem.starts_with("LPT")) && stem.ends_with(|c: char| c.is_ascii_digit()));
    let s = if s.is_empty() { "附件".to_string() } else if reserved { format!("_{s}") } else { s.to_string() };
    // 太长时保留扩展名
    let n = s.chars().count();
    if n <= 120 {
        return s;
    }
    let ext: String = Path::new(&s).extension().and_then(|e| e.to_str()).map(|e| format!(".{}", e.chars().take(10).collect::<String>())).unwrap_or_default();
    format!("{}{ext}", s.chars().take(100).collect::<String>())
}

/// 同名文件自动加 (1)、(2)…
pub fn unique_path(dir: &Path, name: &str) -> PathBuf {
    let p = Path::new(name);
    let stem = p.file_stem().and_then(|s| s.to_str()).unwrap_or("附件");
    let ext = p.extension().and_then(|s| s.to_str()).map(|e| format!(".{e}")).unwrap_or_default();
    let mut path = dir.join(name);
    let mut n = 1;
    while path.exists() {
        path = dir.join(format!("{stem} ({n}){ext}"));
        n += 1;
    }
    path
}

/// 写入附件，并标记为“来自互联网”：Office 会用受保护的视图打开，程序运行前系统会警告
pub fn write_download(path: &Path, data: &[u8]) -> Result<(), String> {
    fs::write(path, data).map_err(|e| format!("保存附件失败：{e}"))?;
    #[cfg(windows)]
    {
        let mut zone = path.as_os_str().to_owned();
        zone.push(":Zone.Identifier");
        // U 盘等 FAT 分区不支持，忽略
        let _ = fs::write(zone, "[ZoneTransfer]\r\nZoneId=3\r\n");
    }
    Ok(())
}

/// 清理上次直接打开附件留下的临时文件；还被占用的下次再清
pub fn clean_opened(dir: &Path) {
    for sub in fs::read_dir(dir).into_iter().flatten().flatten() {
        for file in fs::read_dir(sub.path()).into_iter().flatten().flatten() {
            if let Ok(meta) = file.metadata() {
                let mut perm = meta.permissions();
                #[allow(clippy::permissions_set_readonly_false)]
                perm.set_readonly(false);
                let _ = fs::set_permissions(file.path(), perm);
            }
            let _ = fs::remove_file(file.path());
        }
        let _ = fs::remove_dir(sub.path());
    }
}

/// 用系统默认程序打开网址或文件。直接调用系统接口，不经过命令行，不存在参数注入
#[cfg(windows)]
pub fn shell_open(target: &str) -> Result<(), String> {
    use windows_sys::Win32::UI::Shell::ShellExecuteW;
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
    let wide = |s: &str| s.encode_utf16().chain(Some(0)).collect::<Vec<u16>>();
    let (verb, file) = (wide("open"), wide(target));
    // SAFETY：两个字符串都以 0 结尾，且在调用期间有效
    let r = unsafe {
        ShellExecuteW(std::ptr::null_mut(), verb.as_ptr(), file.as_ptr(), std::ptr::null(), std::ptr::null(), SW_SHOWNORMAL)
    } as isize;
    match r {
        r if r > 32 => Ok(()),
        31 => Err("没有能打开它的程序".into()),
        r => Err(format!("系统无法打开（错误 {r}）")),
    }
}

#[cfg(not(windows))]
pub fn shell_open(target: &str) -> Result<(), String> {
    std::process::Command::new("xdg-open").arg(target).spawn().map(|_| ()).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_document_types_open_directly() {
        for ok in ["报表.XLSX", "a.b.pdf", "照片.jpg"] {
            assert!(can_open(ok), "{ok}");
        }
        for bad in ["a.exe", "a.pdf.exe", "a.js", "a.lnk", "a.html", "a.svg", "a.docm", "a.iso", "pdf", ".pdf", ""] {
            assert!(!can_open(bad), "{bad}");
        }
    }

    #[test]
    fn file_names_are_made_safe() {
        assert_eq!(safe_name("..\\..\\a/b.pdf"), ".._.._a_b.pdf");
        assert_eq!(safe_name("a.exe. . "), "a.exe");
        assert_eq!(safe_name("发票\u{202e}fdp.exe"), "发票fdp.exe");
        assert_eq!(safe_name("con.txt"), "_con.txt");
        assert_eq!(safe_name("file.pdf:evil"), "file.pdf_evil");
        assert_eq!(safe_name("  "), "附件");
        let long = safe_name(&format!("{}.pdf", "长".repeat(300)));
        assert!(long.chars().count() < 120 && long.ends_with(".pdf"));
    }

    #[test]
    fn write_unique_and_clean() {
        let dir = std::env::temp_dir().join(format!("penguin-files-{}", std::process::id()));
        let sub = dir.join("one");
        fs::create_dir_all(&sub).unwrap();
        write_download(&sub.join("a.txt"), b"hi").unwrap();
        assert_eq!(unique_path(&sub, "a.txt"), sub.join("a (1).txt"));
        #[cfg(windows)]
        assert!(fs::read_to_string(sub.join("a.txt:Zone.Identifier")).unwrap().contains("ZoneId=3"));
        let mut perm = fs::metadata(sub.join("a.txt")).unwrap().permissions();
        perm.set_readonly(true);
        fs::set_permissions(sub.join("a.txt"), perm).unwrap();
        clean_opened(&dir);
        assert!(!sub.exists());
        let _ = fs::remove_dir(dir);
    }
}
