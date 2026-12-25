use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::SystemTime;

const MAX_FILE_MODEL_CACHE_ENTRIES: usize = 256;

#[derive(Debug, Clone)]
struct FileModelCacheEntry {
    file_len: u64,
    modified: SystemTime,
    base_models: Vec<String>,
    last_display: Option<String>,
}

static FILE_MODEL_CACHE: OnceLock<Mutex<HashMap<PathBuf, FileModelCacheEntry>>> = OnceLock::new();

const THINKING_TOKENS: &[&str] = &[
    "low", "medium", "high", "xhigh", "extra", "minimal", "max", "default", "none",
];

/// Gemini 新版 UI 已去除 4 版本号的现役代号集合（规范化时统一去 4）
const GEMINI_NO_V4_CODENAMES: &[&str] = &["neon", "hydrogen", "carbon", "helium"];

/// 当前现役主力基础模型预设，确保未产生本地会话记录的模型（如刚上线模型）也能在设置面板中直接配置
pub const BUILTIN_ACTIVE_BASE_MODELS: &[&str] = &[
    "Claude Opus 5.5",
    "Claude Sonnet 5.5",
    "Gemini Carbon",
    "Gemini Helium",
    "Gemini Hydrogen",
    "Gemini Neon",
];

fn canonical_gemini_codename(token: &str) -> Option<&'static str> {
    match token.to_ascii_lowercase().as_str() {
        "neon" => Some("Neon"),
        "hydrogen" => Some("Hydrogen"),
        "carbon" => Some("Carbon"),
        "helium" => Some("Helium"),
        _ => None,
    }
}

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

    // 与新版 Antigravity UI 保持一致：对 Neon/Hydrogen/Carbon/Helium 统一去除旧版 4 版本号
    if tokens.len() >= 3
        && tokens[0].eq_ignore_ascii_case("gemini")
        && tokens[1] == "4"
        && GEMINI_NO_V4_CODENAMES
            .iter()
            .any(|c| tokens[2].eq_ignore_ascii_case(c))
    {
        tokens.remove(1);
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

/// 规范化基础模型名：
/// 1. 兼容 Orchestrator (Neon/Carbon/Hydrogen/Helium) 与 Orchestrator Gemini ... 路由名归一到底层模型；
/// 2. 剥离末尾独立的思考等级词（含 Extra / Extra High、无括号 High 及带括号 (High) 形式）；
/// 3. 对 Gemini 4 Neon/Hydrogen/Carbon/Helium 统一去 4，对齐新版 Antigravity UI 命名。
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

    let mut words: Vec<String> = formatted
        .split_whitespace()
        .map(|s| s.to_string())
        .collect();

    // 归一前导 Orchestrator：例如 "Orchestrator (Neon)" -> "Gemini Neon"、"Orchestrator Gemini 4 Neon High" -> "Gemini Neon"
    if words.len() >= 2 && words[0].eq_ignore_ascii_case("orchestrator") {
        if words.len() == 2 {
            let inner = words[1].trim_matches(|c| matches!(c, '(' | ')' | '[' | ']' | ','));
            if let Some(codename) = canonical_gemini_codename(inner) {
                return format!("Gemini {codename}");
            }
        }
        words.remove(0);
    }

    while words.len() > 1 {
        let stripped = words[words.len() - 1]
            .trim_matches(|c| matches!(c, '(' | ')' | '[' | ']' | ','))
            .to_ascii_lowercase();
        if THINKING_TOKENS.contains(&stripped.as_str()) {
            words.pop();
        } else {
            break;
        }
    }

    if words.len() == 3 && words[0].eq_ignore_ascii_case("gemini") && words[1] == "4" {
        if let Some(codename) = canonical_gemini_codename(&words[2]) {
            return format!("Gemini {codename}");
        }
    }
    if words.len() == 2 && words[0].eq_ignore_ascii_case("gemini") {
        if let Some(codename) = canonical_gemini_codename(&words[1]) {
            return format!("Gemini {codename}");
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

fn scan_file_models_cached(
    path: &Path,
    file_len: u64,
    modified: SystemTime,
    bypass_cache: bool,
) -> Option<(Vec<String>, Option<String>)> {
    let lock = FILE_MODEL_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if !bypass_cache {
        let guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = guard.get(path) {
            if entry.file_len == file_len && entry.modified == modified {
                return Some((entry.base_models.clone(), entry.last_display.clone()));
            }
        }
    }

    let bytes = fs::read(path).ok()?;
    let mut base_set = BTreeSet::new();
    let mut last_display = None;
    for display in extract_display_models_from_bytes(&bytes) {
        let base = normalize_base_model_name(&display);
        if !is_deprecated_base_model(&display) && !is_deprecated_base_model(&base) {
            base_set.insert(base);
            last_display = Some(display);
        }
    }
    let base_models: Vec<String> = base_set.into_iter().collect();

    let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    guard.insert(
        path.to_path_buf(),
        FileModelCacheEntry {
            file_len,
            modified,
            base_models: base_models.clone(),
            last_display: last_display.clone(),
        },
    );
    Some((base_models, last_display))
}

/// 扫描本地会话目录（支持按 `(path, len, modified)` 增量缓存，手动刷新可传 `bypass_file_cache = true` 穿透缓存）
pub fn discover_local_models_summary_with_options(
    conversations_dir: &Path,
    bypass_file_cache: bool,
) -> LocalModelsSummary {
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

    // 按会话主文件名合并 .db 与 .db-wal，复用 read_dir 阶段元数据避免二次 stat
    struct ConvEntry {
        db_file: Option<(PathBuf, u64, SystemTime)>,
        wal_file: Option<(PathBuf, u64, SystemTime)>,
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
        let meta = p.metadata().ok();
        let file_len = meta.as_ref().map(|m| m.len()).unwrap_or(0);
        let mtime = meta
            .and_then(|m| m.modified().ok())
            .unwrap_or(SystemTime::UNIX_EPOCH);
        let slot = conv_map.entry(base_id).or_insert(ConvEntry {
            db_file: None,
            wal_file: None,
            latest_mtime: SystemTime::UNIX_EPOCH,
        });
        if is_wal {
            slot.wal_file = Some((p, file_len, mtime));
        } else {
            slot.db_file = Some((p, file_len, mtime));
        }
        if mtime > slot.latest_mtime {
            slot.latest_mtime = mtime;
        }
    }

    let mut convs: Vec<ConvEntry> = conv_map.into_values().collect();
    convs.sort_by(|a, b| b.latest_mtime.cmp(&a.latest_mtime));

    let mut recent_model: Option<String> = None;
    let mut active_paths: HashSet<PathBuf> = HashSet::new();

    for conv in convs.into_iter().take(80) {
        let mut conv_last_display: Option<String> = None;
        if let Some((db_p, db_len, db_mtime)) = &conv.db_file {
            active_paths.insert(db_p.clone());
            if let Some((models, last_disp)) =
                scan_file_models_cached(db_p, *db_len, *db_mtime, bypass_file_cache)
            {
                for m in models {
                    set.insert(m);
                }
                if last_disp.is_some() {
                    conv_last_display = last_disp;
                }
            }
        }
        // WAL 保存最新未 checkpoint 的写入，优先级高于主 .db 文件
        if let Some((wal_p, wal_len, wal_mtime)) = &conv.wal_file {
            active_paths.insert(wal_p.clone());
            if let Some((models, last_disp)) =
                scan_file_models_cached(wal_p, *wal_len, *wal_mtime, bypass_file_cache)
            {
                for m in models {
                    set.insert(m);
                }
                if last_disp.is_some() {
                    conv_last_display = last_disp;
                }
            }
        }
        if recent_model.is_none() {
            if let Some(m) = conv_last_display {
                recent_model = Some(m);
            }
        }
    }

    if let Some(lock) = FILE_MODEL_CACHE.get() {
        let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        if guard.len() > MAX_FILE_MODEL_CACHE_ENTRIES {
            guard.retain(|k, _| active_paths.contains(k));
        }
    }

    LocalModelsSummary {
        base_models: set.into_iter().collect(),
        recent_model,
    }
}

/// 扫描本地会话目录（同时读取 .db 与活跃 SQLite WAL 文件 .db-wal），
/// 合并内置现役主力基础模型预设，返回按名称排序的去重基础模型列表与最近一次会话使用的真实完整模型名（最多扫描最近 80 个会话）
pub fn discover_local_models_summary(conversations_dir: &Path) -> LocalModelsSummary {
    discover_local_models_summary_with_options(conversations_dir, false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::env;

    #[test]
    fn normalize_merges_thinking_levels_tiered_and_parens() {
        assert_eq!(
            normalize_base_model_name("gemini-4-neon-xhigh"),
            "Gemini Neon"
        );
        assert_eq!(
            normalize_base_model_name("gemini-4-hydrogen-tiered-high"),
            "Gemini Hydrogen"
        );
        assert_eq!(
            format_model_display_name("gemini-4-hydrogen-tiered-high"),
            "Gemini Hydrogen High"
        );
        assert_eq!(
            format_model_display_name("gemini-4-neon-high"),
            "Gemini Neon High"
        );
        assert_eq!(
            normalize_base_model_name("gemini-helium-high"),
            "Gemini Helium"
        );
        assert_eq!(
            normalize_base_model_name("claude-opus-5-5-high"),
            "Claude Opus 5.5"
        );
        assert_eq!(
            normalize_base_model_name("Gemini 4 Neon (High)"),
            "Gemini Neon"
        );
        assert_eq!(
            normalize_base_model_name("Gemini Neon (High)"),
            "Gemini Neon"
        );
        assert_eq!(
            normalize_base_model_name("Gemini 4 Neon Extra"),
            "Gemini Neon"
        );
        assert_eq!(
            normalize_base_model_name("Gemini Neon (Extra High)"),
            "Gemini Neon"
        );
        assert_eq!(
            normalize_base_model_name("Orchestrator (Neon)"),
            "Gemini Neon"
        );
        assert_eq!(
            normalize_base_model_name("Orchestrator (Carbon)"),
            "Gemini Carbon"
        );
        assert_eq!(
            normalize_base_model_name("Orchestrator Gemini 4 Neon Extra"),
            "Gemini Neon"
        );
        assert_eq!(
            normalize_base_model_name("Orchestrator Gemini 4 Neon High"),
            "Gemini Neon"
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
        assert!(!is_deprecated_base_model("Gemini Hydrogen"));
        assert!(!is_deprecated_base_model("Gemini Neon"));
        assert!(!is_deprecated_base_model("Gemini Carbon"));
        assert!(!is_deprecated_base_model("Gemini Helium"));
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
                "Gemini Carbon".to_string(),
                "Gemini Helium".to_string(),
                "Gemini Hydrogen".to_string(),
                "Gemini Neon".to_string(),
            ]
        );
        assert_eq!(summary.recent_model.as_deref(), Some("Claude Opus 5.5 High"));

        // 二次缓存命中结果等价，且 bypass_file_cache=true 能捕获同目录新覆写 WAL
        let summary_cached = discover_local_models_summary(&tmp);
        assert_eq!(summary_cached.base_models, summary.base_models);
        assert_eq!(summary_cached.recent_model, summary.recent_model);

        fs::write(
            tmp.join("11111111-2222-3333-4444-555555555555.db-wal"),
            make_frame(b"gemini-4-neon-xhigh"),
        )
        .unwrap();
        let summary_forced = discover_local_models_summary_with_options(&tmp, true);
        assert_eq!(summary_forced.recent_model.as_deref(), Some("Gemini Neon XHigh"));

        let _ = fs::remove_dir_all(&tmp);
    }
}
