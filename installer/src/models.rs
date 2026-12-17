use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

const THINKING_TOKENS: &[&str] = &[
    "low", "medium", "high", "xhigh", "minimal", "max", "default", "none",
];

/// 当前现役主力基础模型预设，确保未产生本地会话记录的模型（如刚上线模型）也能在设置面板中直接配置
pub const BUILTIN_ACTIVE_BASE_MODELS: &[&str] = &[
    "Claude Opus 5.5",
    "Claude Sonnet 5.5",
    "Gemini 4 Carbon",
    "Gemini 4 Hydrogen",
    "Gemini 4 Neon",
];

#[derive(Debug, Clone, Default)]
pub struct LocalModelsSummary {
    pub base_models: Vec<String>,
    pub recent_model: Option<String>,
}

/// 将原始模型 ID（如 gemini-4-neon-xhigh、gemini-4-hydrogen-tiered-high、claude-opus-5-5-high）格式化为友好显示名
pub fn format_model_display_name(raw_id: &str) -> String {
    let mut tokens: Vec<&str> = raw_id
        .trim()
        .split('-')
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("tiered"))
        .collect();
    if tokens.is_empty() {
        return String::new();
    }

    if tokens.len() > 2
        && (tokens[tokens.len() - 1].eq_ignore_ascii_case("n")
            || tokens[tokens.len() - 1].eq_ignore_ascii_case("default"))
    {
        tokens.pop();
    }

    let is_claude = tokens[0].eq_ignore_ascii_case("claude");
    let mut out = Vec::new();
    let mut i = 0usize;
    while i < tokens.len() {
        let t = tokens[i];
        if is_claude
            && i + 1 < tokens.len()
            && t.chars().all(|c| c.is_ascii_digit())
            && tokens[i + 1].chars().all(|c| c.is_ascii_digit())
        {
            out.push(format!("{}.{}", t, tokens[i + 1]));
            i += 2;
            continue;
        }
        if t.chars().all(|c| c.is_ascii_digit() || c == '.') {
            out.push(t.to_string());
        } else if t.eq_ignore_ascii_case("gpt") {
            out.push("GPT".to_string());
        } else if t.eq_ignore_ascii_case("xhigh") {
            out.push("XHigh".to_string());
        } else {
            let mut chars = t.chars();
            if let Some(first) = chars.next() {
                let mut s = first.to_uppercase().to_string();
                s.push_str(&chars.as_str().to_lowercase());
                out.push(s);
            }
        }
        i += 1;
    }
    out.join(" ")
}

/// 规范化基础模型名：剥离末尾独立的思考等级词（兼容无括号 High 及带括号 (High) 形式）
pub fn normalize_base_model_name(input: &str) -> String {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return "Gemini".to_string();
    }
    let formatted = if trimmed.contains('-') && !trimmed.contains(' ') {
        format_model_display_name(trimmed)
    } else {
        trimmed.to_string()
    };
    let mut words: Vec<&str> = formatted.split_whitespace().collect();
    while words.len() > 1 {
        let raw_last = words[words.len() - 1];
        let stripped = raw_last
            .trim_matches(|c| matches!(c, '(' | ')' | '[' | ']' | ','))
            .to_ascii_lowercase();
        if THINKING_TOKENS.contains(&stripped.as_str()) {
            words.pop();
        } else {
            break;
        }
    }
    if words.is_empty() {
        "Gemini".to_string()
    } else {
        words.join(" ")
    }
}

/// 判断模型名是否属于已下线或内部非对话模型（如 Gemini 3.x Flash、Argon、Claude 4.x、Worker/Orchestrator/Agent 或独立 Tiered 条目）
pub fn is_deprecated_base_model(model_name: &str) -> bool {
    let trimmed = model_name.trim();
    if trimmed.is_empty() {
        return false;
    }
    let tokens: Vec<String> = trimmed
        .split(|c: char| c.is_whitespace() || matches!(c, '-' | '_' | '(' | ')' | '[' | ']' | ','))
        .filter(|s| !s.is_empty())
        .map(|s| s.to_ascii_lowercase())
        .collect();
    if tokens.is_empty() {
        return false;
    }
    if tokens
        .iter()
        .any(|t| matches!(t.as_str(), "tiered" | "argon" | "worker" | "orchestrator" | "agent"))
    {
        return true;
    }
    let is_gemini = tokens.first().map(|t| t == "gemini").unwrap_or(false);
    let has_flash = tokens.iter().any(|t| t == "flash");
    let is_v3 = tokens.iter().any(|t| t == "3" || t.starts_with("3."));
    if is_gemini && has_flash && is_v3 {
        return true;
    }
    let is_claude = tokens.first().map(|t| t == "claude").unwrap_or(false);
    let is_v4 = tokens.iter().any(|t| t == "4" || t.starts_with("4."));
    is_claude && is_v4
}

/// 从单个 .db / .db-wal 二进制字节流中提取 Protobuf field 28 (0xe2 0x01 <len> <modelId> 0xf2 0x01) 记录的完整显示模型名
pub fn extract_display_models_from_bytes(buf: &[u8]) -> Vec<String> {
    let mut models = Vec::new();
    if buf.len() < 10 {
        return models;
    }
    let mut i = 0usize;
    while i + 6 < buf.len() {
        if buf[i] == 0xe2 && buf[i + 1] == 0x01 {
            let len = buf[i + 2] as usize;
            if (6..=64).contains(&len)
                && i + 3 + len + 1 < buf.len()
                && buf[i + 3 + len] == 0xf2
                && buf[i + 4 + len] == 0x01
            {
                if let Ok(candidate) = std::str::from_utf8(&buf[i + 3..i + 3 + len]) {
                    let lower = candidate.to_ascii_lowercase();
                    let valid_prefix = lower.starts_with("gemini")
                        || lower.starts_with("claude")
                        || lower.starts_with("gpt")
                        || (lower.starts_with('o')
                            && lower.chars().nth(1).map(|c| c.is_ascii_digit()).unwrap_or(false));
                    if valid_prefix
                        && candidate
                            .chars()
                            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
                    {
                        let formatted = format_model_display_name(candidate);
                        if !formatted.is_empty() {
                            models.push(formatted);
                        }
                        i += 3 + len;
                        continue;
                    }
                }
            }
        }
        i += 1;
    }
    models
}

/// 从单个 .db / .db-wal 二进制字节流中提取基础模型名
#[cfg(test)]
pub fn extract_base_models_from_bytes(buf: &[u8]) -> Vec<String> {
    extract_display_models_from_bytes(buf)
        .into_iter()
        .map(|m| normalize_base_model_name(&m))
        .collect()
}

/// 扫描本地会话目录（同时读取 .db 与活跃 SQLite WAL 文件 .db-wal），
/// 合并内置现役主力基础模型预设，返回按名称排序的去重基础模型列表与最近一次会话使用的真实完整模型名（最多扫描最近 80 个会话）
pub fn discover_local_models_summary(conversations_dir: &Path) -> LocalModelsSummary {
    let mut set: BTreeSet<String> = BUILTIN_ACTIVE_BASE_MODELS
        .iter()
        .map(|s| (*s).to_string())
        .collect();

    if !conversations_dir.exists() {
        return LocalModelsSummary {
            base_models: set.into_iter().collect(),
            recent_model: None,
        };
    }
    let Ok(entries) = fs::read_dir(conversations_dir) else {
        return LocalModelsSummary {
            base_models: set.into_iter().collect(),
            recent_model: None,
        };
    };

    // 按会话主文件名合并 .db 与 .db-wal，以两者最新修改时间排序
    struct ConvEntry {
        db_path: Option<PathBuf>,
        wal_path: Option<PathBuf>,
        latest_mtime: SystemTime,
    }

    let mut conv_map: BTreeMap<String, ConvEntry> = BTreeMap::new();
    for entry in entries.flatten() {
        let p = entry.path();
        let Some(fname) = p.file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        let (base_id, is_wal) = if let Some(stem) = fname.strip_suffix(".db-wal") {
            (stem.to_string(), true)
        } else if let Some(stem) = fname.strip_suffix(".db") {
            (stem.to_string(), false)
        } else {
            continue;
        };
        let mtime = p
            .metadata()
            .and_then(|m| m.modified())
            .unwrap_or(SystemTime::UNIX_EPOCH);
        let slot = conv_map.entry(base_id).or_insert(ConvEntry {
            db_path: None,
            wal_path: None,
            latest_mtime: SystemTime::UNIX_EPOCH,
        });
        if is_wal {
            slot.wal_path = Some(p);
        } else {
            slot.db_path = Some(p);
        }
        if mtime > slot.latest_mtime {
            slot.latest_mtime = mtime;
        }
    }

    let mut convs: Vec<ConvEntry> = conv_map.into_values().collect();
    convs.sort_by(|a, b| b.latest_mtime.cmp(&a.latest_mtime));

    let mut recent_model: Option<String> = None;

    for conv in convs.into_iter().take(80) {
        let mut conv_last_display: Option<String> = None;
        if let Some(db_p) = &conv.db_path {
            if let Ok(bytes) = fs::read(db_p) {
                for display in extract_display_models_from_bytes(&bytes) {
                    let base = normalize_base_model_name(&display);
                    if !is_deprecated_base_model(&base) {
                        set.insert(base);
                        conv_last_display = Some(display);
                    }
                }
            }
        }
        // WAL 保存最新未 checkpoint 的写入，优先级高于主 .db 文件
        if let Some(wal_p) = &conv.wal_path {
            if let Ok(bytes) = fs::read(wal_p) {
                for display in extract_display_models_from_bytes(&bytes) {
                    let base = normalize_base_model_name(&display);
                    if !is_deprecated_base_model(&base) {
                        set.insert(base);
                        conv_last_display = Some(display);
                    }
                }
            }
        }
        if recent_model.is_none() {
            if let Some(m) = conv_last_display {
                recent_model = Some(m);
            }
        }
    }

    LocalModelsSummary {
        base_models: set.into_iter().collect(),
        recent_model,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::env;

    #[test]
    fn normalize_merges_thinking_levels_tiered_and_parens() {
        assert_eq!(
            normalize_base_model_name("gemini-4-neon-xhigh"),
            "Gemini 4 Neon"
        );
        assert_eq!(
            normalize_base_model_name("gemini-4-hydrogen-tiered-high"),
            "Gemini 4 Hydrogen"
        );
        assert_eq!(
            format_model_display_name("gemini-4-hydrogen-tiered-high"),
            "Gemini 4 Hydrogen High"
        );
        assert_eq!(
            normalize_base_model_name("claude-opus-5-5-high"),
            "Claude Opus 5.5"
        );
        assert_eq!(
            normalize_base_model_name("Gemini 4 Neon (High)"),
            "Gemini 4 Neon"
        );
        assert_eq!(
            normalize_base_model_name("Claude Opus 5.5 (Medium)"),
            "Claude Opus 5.5"
        );
        assert_eq!(
            normalize_base_model_name("Gemini Pro Agent"),
            "Gemini Pro Agent"
        );
        assert!(is_deprecated_base_model("Gemini 3.8 Flash"));
        assert!(is_deprecated_base_model("Gemini 3.6 Flash"));
        assert!(is_deprecated_base_model("Gemini 4 Argon"));
        assert!(is_deprecated_base_model("Gemini 4 Argon Tiered"));
        assert!(is_deprecated_base_model("Gemini 4 Hydrogen Tiered"));
        assert!(is_deprecated_base_model("Tiered"));
        assert!(is_deprecated_base_model("Claude Opus 4.6 Thinking"));
        assert!(is_deprecated_base_model("Gemini Flash Worker Agy"));
        assert!(is_deprecated_base_model("Gemini Pro Agent"));
        assert!(is_deprecated_base_model("Gemini Pro Orchestrator Neon"));
        assert!(!is_deprecated_base_model("Gemini 4 Hydrogen"));
        assert!(!is_deprecated_base_model("Gemini 4 Neon"));
        assert!(!is_deprecated_base_model("Gemini 4 Carbon"));
        assert!(!is_deprecated_base_model("Claude Opus 5.5"));
        assert!(!is_deprecated_base_model("Claude Sonnet 5.5"));
    }

    #[test]
    fn extract_models_from_protobuf_pattern_and_wal() {
        let make_frame = |id: &[u8]| {
            let mut buf = vec![0x00, 0x11, 0x22];
            buf.push(0xe2);
            buf.push(0x01);
            buf.push(id.len() as u8);
            buf.extend_from_slice(id);
            buf.push(0xf2);
            buf.push(0x01);
            buf.push(0x99);
            buf
        };

        let models = extract_base_models_from_bytes(&make_frame(b"gemini-4-argon-high"));
        assert_eq!(models, vec!["Gemini 4 Argon".to_string()]);

        let tmp = env::temp_dir().join(format!("geminichat_wal_scan_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();

        // 模拟主 .db 包含已下线的 3.8 Flash、Argon、Claude 4.6 与内部 Worker，.db-wal 包含最新活跃模型记录
        let mut db_bytes = b"SQLite format 3\0".to_vec();
        db_bytes.extend_from_slice(&make_frame(b"gemini-3.8-flash-high"));
        db_bytes.extend_from_slice(&make_frame(b"gemini-3.6-flash-medium"));
        db_bytes.extend_from_slice(&make_frame(b"gemini-4-argon-high"));
        db_bytes.extend_from_slice(&make_frame(b"claude-opus-4-6-thinking"));
        db_bytes.extend_from_slice(&make_frame(b"gemini-flash-worker-agy"));
        db_bytes.extend_from_slice(&make_frame(b"gemini-4-hydrogen-tiered-high"));
        fs::write(tmp.join("11111111-2222-3333-4444-555555555555.db"), db_bytes).unwrap();
        fs::write(
            tmp.join("11111111-2222-3333-4444-555555555555.db-wal"),
            make_frame(b"claude-opus-5-5-high"),
        )
        .unwrap();

        let summary = discover_local_models_summary(&tmp);
        assert_eq!(
            summary.base_models,
            vec![
                "Claude Opus 5.5".to_string(),
                "Claude Sonnet 5.5".to_string(),
                "Gemini 4 Carbon".to_string(),
                "Gemini 4 Hydrogen".to_string(),
                "Gemini 4 Neon".to_string(),
            ]
        );
        assert_eq!(summary.recent_model.as_deref(), Some("Claude Opus 5.5 High"));

        let _ = fs::remove_dir_all(&tmp);
    }
}
