use std::collections::BTreeSet;
use std::fs;
use std::path::Path;

const THINKING_TOKENS: &[&str] = &[
    "low", "medium", "high", "xhigh", "minimal", "max", "default", "none",
];

/// 将原始模型 ID（如 gemini-4-neon-xhigh、claude-opus-5-5-high）格式化为友好显示名
pub fn format_model_display_name(raw_id: &str) -> String {
    let mut tokens: Vec<&str> = raw_id
        .trim()
        .split('-')
        .filter(|s| !s.is_empty())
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

/// 规范化基础模型名：剥离末尾独立的思考等级词（Low/Medium/High/XHigh 等）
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
        let last = words[words.len() - 1].to_ascii_lowercase();
        if THINKING_TOKENS.contains(&last.as_str()) {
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

/// 从单个 .db 二进制字节流中提取 Protobuf field 28 (0xe2 0x01 <len> <modelId> 0xf2 0x01) 记录的所有基础模型
pub fn extract_base_models_from_bytes(buf: &[u8]) -> Vec<String> {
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
                        models.push(normalize_base_model_name(candidate));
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

/// 扫描本地会话目录，提取去重且按名称排序的基础模型列表（最多扫描最近 80 个 .db）
pub fn discover_local_base_models(conversations_dir: &Path) -> Vec<String> {
    if !conversations_dir.exists() {
        return Vec::new();
    }
    let Ok(entries) = fs::read_dir(conversations_dir) else {
        return Vec::new();
    };
    let mut db_files: Vec<(std::path::PathBuf, std::time::SystemTime)> = entries
        .filter_map(|e| e.ok())
        .map(|e| e.path())
        .filter(|p| p.extension().and_then(|s| s.to_str()) == Some("db"))
        .map(|p| {
            let mtime = p
                .metadata()
                .and_then(|m| m.modified())
                .unwrap_or(std::time::UNIX_EPOCH);
            (p, mtime)
        })
        .collect();

    db_files.sort_by(|a, b| b.1.cmp(&a.1));

    let mut set = BTreeSet::new();
    for (path, _) in db_files.into_iter().take(80) {
        if let Ok(bytes) = fs::read(&path) {
            for m in extract_base_models_from_bytes(&bytes) {
                set.insert(m);
            }
        }
    }
    set.into_iter().collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_merges_thinking_levels_and_keeps_model_body() {
        assert_eq!(
            normalize_base_model_name("gemini-4-neon-xhigh"),
            "Gemini 4 Neon"
        );
        assert_eq!(
            normalize_base_model_name("gemini-4-neon-medium"),
            "Gemini 4 Neon"
        );
        assert_eq!(
            normalize_base_model_name("claude-opus-5-5-high"),
            "Claude Opus 5.5"
        );
        assert_eq!(
            normalize_base_model_name("Gemini 3.8 Flash High"),
            "Gemini 3.8 Flash"
        );
        assert_eq!(
            normalize_base_model_name("Gemini Pro Agent"),
            "Gemini Pro Agent"
        );
    }

    #[test]
    fn extract_models_from_protobuf_pattern() {
        let mut buf = vec![0x00, 0x11, 0x22];
        let id = b"gemini-4-argon-high";
        buf.push(0xe2);
        buf.push(0x01);
        buf.push(id.len() as u8);
        buf.extend_from_slice(id);
        buf.push(0xf2);
        buf.push(0x01);
        buf.push(0x99);

        let models = extract_base_models_from_bytes(&buf);
        assert_eq!(models, vec!["Gemini 4 Argon".to_string()]);
    }
}
