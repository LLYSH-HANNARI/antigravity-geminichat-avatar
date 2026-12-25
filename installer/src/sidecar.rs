use crate::models::{
    discover_local_models_summary_with_options, is_deprecated_base_model, normalize_base_model_name,
    LocalModelsSummary,
};
use crate::patcher::{inspect_asar_fast, patch_asar_in_place, sha256_bytes, LOADER_VERSION};
use crate::paths::{
    avatar_config_path, avatars_dir, conversations_dir, detect_asar_path, gemini_config_dir,
    plugin_binary_path, plugin_root, relaunch_antigravity, shittim_config_path,
    shittim_plugin_root, user_data_dir, SHITTIM_PLUGIN_ID,
};
use crate::plugin::{
    clear_pending_update_fields, read_runtime_version, read_state, write_plugin_manifests,
    write_state,
};
use crate::run_uninstall;
use crate::updater::{check_and_apply_update, is_newer_version, now_millis};
use anyhow::{bail, Context, Result};
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::env;
use std::fs;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant, SystemTime};

#[cfg(target_os = "windows")]
use crate::paths::CREATE_NO_WINDOW;
#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

const MAX_BODY_BYTES: usize = 16 * 1024 * 1024;
const MAX_AVATAR_BYTES: usize = 10 * 1024 * 1024;
const MODELS_CACHE_TTL: Duration = Duration::from_secs(30);
const DEFAULT_GEMINI_TARGET: &str = "__default_gemini__";
const DEFAULT_CLAUDE_TARGET: &str = "__default_claude__";

struct AsarStatusCacheEntry {
    asar_path: PathBuf,
    file_len: u64,
    modified: Option<SystemTime>,
    value: Value,
}

struct ModelsCacheEntry {
    conv_dir: PathBuf,
    scanned_at: Instant,
    summary: LocalModelsSummary,
}

struct HostDarkCacheEntry {
    path: PathBuf,
    file_len: u64,
    modified: Option<SystemTime>,
    is_dark: bool,
}

static ASAR_STATUS_CACHE: OnceLock<Mutex<Option<AsarStatusCacheEntry>>> = OnceLock::new();
static MODELS_SUMMARY_CACHE: OnceLock<Mutex<Option<ModelsCacheEntry>>> = OnceLock::new();
static HOST_DARK_CACHE: OnceLock<Mutex<Option<HostDarkCacheEntry>>> = OnceLock::new();

fn invalidate_asar_status_cache() {
    if let Some(lock) = ASAR_STATUS_CACHE.get() {
        if let Ok(mut guard) = lock.lock() {
            *guard = None;
        }
    }
}

fn get_cached_models_summary(force_refresh: bool) -> LocalModelsSummary {
    let Ok(conv_dir) = conversations_dir() else {
        return LocalModelsSummary::default();
    };
    let lock = MODELS_SUMMARY_CACHE.get_or_init(|| Mutex::new(None));
    if !force_refresh {
        if let Ok(guard) = lock.lock() {
            if let Some(entry) = guard.as_ref() {
                if entry.conv_dir == conv_dir && entry.scanned_at.elapsed() < MODELS_CACHE_TTL {
                    return entry.summary.clone();
                }
            }
        }
    }
    let summary = discover_local_models_summary_with_options(&conv_dir, force_refresh);
    if let Ok(mut guard) = lock.lock() {
        *guard = Some(ModelsCacheEntry {
            conv_dir,
            scanned_at: Instant::now(),
            summary: summary.clone(),
        });
    }
    summary
}

/// 清理 avatars/ 目录中已不再被 config.json 引用的孤儿图片文件，防止频繁换图/重置/删模型造成磁盘堆积
fn prune_orphan_avatar_files(cfg: &Value) {
    let Ok(dir) = avatars_dir() else {
        return;
    };
    if !dir.exists() {
        return;
    }
    let mut active: HashSet<String> = HashSet::new();
    if let Some(obj) = cfg.as_object() {
        for key in ["defaultAvatarFile", "claudeDefaultAvatarFile"] {
            if let Some(def_file) = obj.get(key).and_then(|v| v.as_str()) {
                let clean = sanitize_avatar_file_name(def_file);
                if !clean.is_empty() {
                    active.insert(clean);
                }
            }
        }
        if let Some(ms) = obj.get("modelSettings").and_then(|v| v.as_object()) {
            for entry in ms.values() {
                if let Some(af) = entry.get("avatarFile").and_then(|v| v.as_str()) {
                    let clean = sanitize_avatar_file_name(af);
                    if !clean.is_empty() {
                        active.insert(clean);
                    }
                }
            }
        }
    }

    if let Ok(entries) = fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if !p.is_file() {
                continue;
            }
            if let Some(name) = p.file_name().and_then(|s| s.to_str()) {
                if !active.contains(name) {
                    let _ = fs::remove_file(&p);
                }
            }
        }
    }
}

/// 检测磁盘是否存在尚未退出切换的 staged ASAR 或新版引擎二进制
fn has_pending_staged_swap(root: &Path) -> bool {
    let local_bin = plugin_binary_path(root);
    if Path::new(&format!("{}.new", local_bin.display())).exists() {
        return true;
    }
    if let Ok(asar_path) = detect_asar_path(None) {
        if Path::new(&format!("{}.geminichat-staged", asar_path.display())).exists() {
            return true;
        }
    }
    false
}

struct SidecarConfig {
    token: Option<String>,
}

fn default_away_easter_egg_config() -> Value {
    json!({
        "enabled": false
    })
}

fn normalize_away_easter_egg(raw: Option<&Value>) -> Value {
    let enabled = raw
        .and_then(|v| v.as_object())
        .and_then(|obj| obj.get("enabled"))
        .and_then(|b| b.as_bool())
        .unwrap_or(false);
    json!({
        "enabled": enabled
    })
}

fn default_avatar_config() -> Value {
    json!({
        "enabled": true,
        "speakerName": "Gemini",
        "showModelName": true,
        "perModelEnabled": false,
        "defaultAvatarFile": "",
        "claudeDefaultAvatarFile": "",
        "modelSettings": {},
        "awayEasterEgg": default_away_easter_egg_config()
    })
}

fn sanitize_avatar_file_name(raw: &str) -> String {
    Path::new(raw.trim())
        .file_name()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty() && *s != "." && *s != "..")
        .unwrap_or("")
        .to_string()
}

fn normalize_avatar_config(raw: &Value) -> Value {
    let mut cfg = default_avatar_config();
    let Some(dst) = cfg.as_object_mut() else {
        return cfg;
    };
    if let Some(src) = raw.as_object() {
        if let Some(v) = src.get("enabled").and_then(|b| b.as_bool()) {
            dst.insert("enabled".to_string(), json!(v));
        }
        if let Some(v) = src.get("showModelName").and_then(|b| b.as_bool()) {
            dst.insert("showModelName".to_string(), json!(v));
        }
        if let Some(v) = src.get("perModelEnabled").and_then(|b| b.as_bool()) {
            dst.insert("perModelEnabled".to_string(), json!(v));
        }
        if let Some(name) = src.get("speakerName").and_then(|s| s.as_str()) {
            let trimmed: String = name.trim().chars().take(32).collect();
            dst.insert(
                "speakerName".to_string(),
                json!(if trimmed.is_empty() {
                    "Gemini".to_string()
                } else {
                    trimmed
                }),
            );
        }
        if let Some(file) = src.get("defaultAvatarFile").and_then(|s| s.as_str()) {
            dst.insert(
                "defaultAvatarFile".to_string(),
                json!(sanitize_avatar_file_name(file)),
            );
        }
        if let Some(file) = src.get("claudeDefaultAvatarFile").and_then(|s| s.as_str()) {
            dst.insert(
                "claudeDefaultAvatarFile".to_string(),
                json!(sanitize_avatar_file_name(file)),
            );
        }
        if let Some(ms) = src.get("modelSettings").and_then(|v| v.as_object()) {
            let mut next_ms: Map<String, Value> = Map::new();
            // 先处理旧别名键（如 "Gemini 4 Neon"），再处理规范键（如 "Gemini Neon"），
            // 确保规范键字段优先且不丢失旧键上独有的 avatarFile / speakerName。
            let mut legacy_pairs: Vec<(&String, &Map<String, Value>, String)> = Vec::new();
            let mut canonical_pairs: Vec<(&String, &Map<String, Value>, String)> = Vec::new();
            for (k, v) in ms {
                let Some(obj) = v.as_object() else {
                    continue;
                };
                // 自动清理旧版手动添加条目与已下线模型条目（3.x Flash / 独立 Tiered）
                if obj.get("manual").and_then(|b| b.as_bool()) == Some(true) {
                    continue;
                }
                let base_key = normalize_base_model_name(k);
                if is_deprecated_base_model(k) || is_deprecated_base_model(&base_key) {
                    continue;
                }
                if k == &base_key {
                    canonical_pairs.push((k, obj, base_key));
                } else {
                    legacy_pairs.push((k, obj, base_key));
                }
            }
            for (_k, obj, base_key) in legacy_pairs.into_iter().chain(canonical_pairs.into_iter()) {
                let target = next_ms
                    .entry(base_key)
                    .or_insert_with(|| Value::Object(Map::new()));
                if let Some(entry) = target.as_object_mut() {
                    if let Some(sn) = obj.get("speakerName").and_then(|s| s.as_str()) {
                        let t: String = sn.trim().chars().take(32).collect();
                        if !t.is_empty() {
                            entry.insert("speakerName".to_string(), json!(t));
                        }
                    }
                    if let Some(af) = obj.get("avatarFile").and_then(|s| s.as_str()) {
                        let sf = sanitize_avatar_file_name(af);
                        if !sf.is_empty() {
                            entry.insert("avatarFile".to_string(), json!(sf));
                        }
                    }
                }
            }
            next_ms.retain(|_, v| v.as_object().map(|o| !o.is_empty()).unwrap_or(false));
            dst.insert("modelSettings".to_string(), Value::Object(next_ms));
        }
        if let Some(away_val) = src.get("awayEasterEgg") {
            dst.insert(
                "awayEasterEgg".to_string(),
                normalize_away_easter_egg(Some(away_val)),
            );
        }
    }
    cfg
}

fn build_asar_status_json() -> Value {
    let lock = ASAR_STATUS_CACHE.get_or_init(|| Mutex::new(None));
    match detect_asar_path(None) {
        Ok(asar_path) => {
            let meta = fs::metadata(&asar_path).ok();
            let file_len = meta.as_ref().map(|m| m.len()).unwrap_or(0);
            let modified = meta.as_ref().and_then(|m| m.modified().ok());
            if meta.is_some() {
                if let Ok(guard) = lock.lock() {
                    if let Some(cached) = guard.as_ref() {
                        if cached.asar_path == asar_path
                            && cached.file_len == file_len
                            && cached.modified == modified
                        {
                            return cached.value.clone();
                        }
                    }
                }
            }

            let val = match inspect_asar_fast(&asar_path) {
                Ok(info) => {
                    let outdated = info
                        .loader_version
                        .map(|v| v < LOADER_VERSION)
                        .unwrap_or(true);
                    let needs_repair = info.exists && (!info.patched || outdated);
                    json!({
                        "exists": info.exists,
                        "patched": info.patched,
                        "loaderVersion": info.loader_version,
                        "expectedLoaderVersion": LOADER_VERSION,
                        "appVersion": info.app_version,
                        "needsRepair": needs_repair,
                        "asarPath": asar_path,
                        "error": Value::Null,
                    })
                }
                Err(e) => json!({
                    "exists": asar_path.exists(),
                    "patched": false,
                    "loaderVersion": Value::Null,
                    "expectedLoaderVersion": LOADER_VERSION,
                    "appVersion": Value::Null,
                    "needsRepair": true,
                    "asarPath": asar_path,
                    "error": format!("{e:#}"),
                }),
            };

            if meta.is_some() {
                if let Ok(mut guard) = lock.lock() {
                    *guard = Some(AsarStatusCacheEntry {
                        asar_path,
                        file_len,
                        modified,
                        value: val.clone(),
                    });
                }
            }
            val
        }
        Err(e) => json!({
            "exists": false,
            "patched": false,
            "loaderVersion": Value::Null,
            "expectedLoaderVersion": LOADER_VERSION,
            "appVersion": Value::Null,
            "needsRepair": false,
            "asarPath": "",
            "error": format!("{e:#}"),
        }),
    }
}

fn read_avatar_config() -> Value {
    let Ok(cfg_path) = avatar_config_path() else {
        return default_avatar_config();
    };
    if let Ok(raw) = fs::read_to_string(&cfg_path) {
        if let Ok(parsed) = serde_json::from_str::<Value>(&raw) {
            let normalized = normalize_avatar_config(&parsed);
            // 若旧配置包含已移除的 manual 或已下线模型条目，自动回写并回收孤儿头像
            let had_stale_model_entries = parsed
                .get("modelSettings")
                .and_then(|v| v.as_object())
                .zip(normalized.get("modelSettings").and_then(|v| v.as_object()))
                .map(|(old_ms, new_ms)| old_ms != new_ms)
                .unwrap_or(false);
            if had_stale_model_entries {
                if let Ok(saved) = write_avatar_config_full(&normalized) {
                    prune_orphan_avatar_files(&saved);
                    return saved;
                }
            }
            return normalized;
        }
    }
    default_avatar_config()
}

fn write_avatar_config_full(cfg: &Value) -> Result<Value> {
    let normalized = normalize_avatar_config(cfg);
    let cfg_path = avatar_config_path()?;
    if let Some(parent) = cfg_path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = cfg_path.with_extension("json.tmp");
    fs::write(&tmp, serde_json::to_string_pretty(&normalized)?)?;
    fs::rename(&tmp, &cfg_path).or_else(|_| fs::write(&cfg_path, serde_json::to_string_pretty(&normalized)?))?;
    Ok(normalized)
}

fn write_merged_avatar_config(partial: &Map<String, Value>) -> Result<Value> {
    let mut cur = read_avatar_config();
    if let Some(obj) = cur.as_object_mut() {
        for (k, v) in partial {
            if k == "awayEasterEgg" {
                if let (Some(cur_away), Some(in_away)) = (
                    obj.get_mut("awayEasterEgg").and_then(|x| x.as_object_mut()),
                    v.as_object(),
                ) {
                    for (ak, av) in in_away {
                        cur_away.insert(ak.clone(), av.clone());
                    }
                    continue;
                }
            }
            obj.insert(k.clone(), v.clone());
        }
    }
    write_avatar_config_full(&cur)
}

fn is_shittim_chest_installed_and_enabled() -> bool {
    let Ok(s_root) = shittim_plugin_root() else {
        return false;
    };
    if !s_root.join("plugin.json").exists() {
        return false;
    }
    if let Ok(cfg_dir) = gemini_config_dir() {
        if let Ok(raw) = fs::read_to_string(cfg_dir.join("config.json")) {
            if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                if val
                    .get("plugins")
                    .and_then(|p| p.get(SHITTIM_PLUGIN_ID))
                    .and_then(|e| e.get("enabled"))
                    .and_then(|b| b.as_bool())
                    == Some(false)
                {
                    return false;
                }
            }
        }
    }
    true
}

fn sync_shittim_avatar_switch(custom_avatar_enabled: bool) {
    if !is_shittim_chest_installed_and_enabled() {
        return;
    }
    let Ok(cfg_path) = shittim_config_path() else {
        return;
    };
    let mut val = fs::read_to_string(&cfg_path)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .unwrap_or_else(|| json!({}));
    if let Some(obj) = val.as_object_mut() {
        obj.insert("showGeminiAvatar".to_string(), json!(!custom_avatar_enabled));
        if let Some(parent) = cfg_path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        if let Ok(serialized) = serde_json::to_string_pretty(&val) {
            let _ = fs::write(&cfg_path, serialized);
        }
    }
}

#[cfg(windows)]
fn detect_system_lang() -> &'static str {
    extern "system" {
        fn GetUserDefaultLocaleName(lp_locale_name: *mut u16, cch_locale_name: i32) -> i32;
    }
    let mut buf = [0u16; 85];
    let len = unsafe { GetUserDefaultLocaleName(buf.as_mut_ptr(), buf.len() as i32) };
    if len > 1 {
        let locale = String::from_utf16_lossy(&buf[..(len as usize - 1)]).to_ascii_lowercase();
        if locale.starts_with("zh") {
            return "zh";
        }
    }
    "en"
}

#[cfg(not(windows))]
fn detect_system_lang() -> &'static str {
    for key in ["LC_ALL", "LC_MESSAGES", "LANG"] {
        if let Ok(val) = env::var(key) {
            let trimmed = val.trim().to_ascii_lowercase();
            if !trimmed.is_empty() {
                if trimmed.starts_with("zh") {
                    return "zh";
                }
                return "en";
            }
        }
    }
    "en"
}

fn detect_host_is_dark() -> bool {
    let lock = HOST_DARK_CACHE.get_or_init(|| Mutex::new(None));
    let Ok(cfg_dir) = gemini_config_dir() else {
        return true;
    };
    let path = cfg_dir.join("config.json");
    let Ok(meta) = fs::metadata(&path) else {
        // 文件被删除或不可读时必须失效缓存并回退默认暗色
        let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        *guard = None;
        return true;
    };
    let file_len = meta.len();
    let modified = meta.modified().ok();
    {
        let guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(cached) = guard.as_ref() {
            if cached.path == path && cached.file_len == file_len && cached.modified == modified {
                return cached.is_dark;
            }
        }
    }

    let Ok(raw) = fs::read_to_string(&path) else {
        // 瞬时读锁或读取失败时不写入缓存，回退默认暗色
        return true;
    };
    let Ok(val) = serde_json::from_str::<Value>(&raw) else {
        // 半写入或非法 JSON 时不写入缓存，回退默认暗色
        return true;
    };
    let mut is_dark = true;
    let mode = val
        .get("userSettings")
        .and_then(|u| u.get("themeMode"))
        .and_then(|t| t.as_str())
        .unwrap_or("");
    if mode.contains("LIGHT") {
        is_dark = false;
    } else if mode.contains("DARK") {
        is_dark = true;
    }
    let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    *guard = Some(HostDarkCacheEntry {
        path,
        file_len,
        modified,
        is_dark,
    });
    is_dark
}

fn resolve_sidecar_html(root: &Path) -> Result<Vec<u8>> {
    let state = read_state(root);
    let mut candidates = Vec::new();
    if let Some(dev_repo) = state.dev_repo_root.as_deref() {
        if !dev_repo.trim().is_empty() {
            candidates.push(PathBuf::from(dev_repo).join("src").join("sidecar-panel.html"));
        }
    }
    candidates.push(root.join("runtime").join("sidecar-panel.html"));
    candidates.push(root.join("backup").join("sidecar-panel.html"));

    for p in candidates {
        if p.exists() {
            return fs::read(&p).with_context(|| format!("读取 {} 失败", p.display()));
        }
    }
    Ok(b"<!DOCTYPE html><html><body style=\"font-family:sans-serif;padding:16px;\">GeminiChat Avatar Sidecar HTML not found.</body></html>".to_vec())
}

fn resolve_preload_js() -> Vec<u8> {
    if let Ok(cfg_dir) = gemini_config_dir() {
        let sdk_preload = cfg_dir.join("node_modules").join("sidecar_sdk").join("preload.js");
        if let Ok(bytes) = fs::read(sdk_preload) {
            return bytes;
        }
    }
    br#"(function(){var t=new URLSearchParams(window.location.search).get('token');window.sidecar={fetch:function(u,o){o=o||{};var h=new Headers(o.headers||{});h.set('Content-Type','application/json');if(t)h.set('X-Sidecar-Token',t);return fetch(u,Object.assign({},o,{headers:h}));}};})();"#.to_vec()
}

fn percent_decode(input: &str) -> Result<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                anyhow::bail!("非法 URL 编码");
            }
            let hex_str = std::str::from_utf8(&bytes[i + 1..i + 3])?;
            let val = u8::from_str_radix(hex_str, 16)?;
            out.push(val);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).context("文件名不是合法 UTF-8")
}

fn mime_for_filename(name: &str) -> &'static str {
    let lower = name.to_ascii_lowercase();
    if lower.ends_with(".jpg") || lower.ends_with(".jpeg") {
        "image/jpeg"
    } else if lower.ends_with(".webp") {
        "image/webp"
    } else if lower.ends_with(".gif") {
        "image/gif"
    } else if lower.ends_with(".svg") {
        "image/svg+xml"
    } else {
        "image/png"
    }
}

fn validate_safe_file_name(encoded_name: &str) -> Result<String> {
    let name = percent_decode(encoded_name)?;
    if name.is_empty()
        || name.contains('/')
        || name.contains('\\')
        || name.contains("..")
        || name.contains('\0')
    {
        bail!("非法素材路径");
    }
    Ok(name)
}

fn resolve_asset_bytes(root: &Path, encoded_name: &str) -> Result<Option<(Vec<u8>, &'static str)>> {
    let name = validate_safe_file_name(encoded_name)?;
    let state = read_state(root);
    let mut dirs = Vec::new();
    if let Some(dev_repo) = state.dev_repo_root.as_deref() {
        if !dev_repo.trim().is_empty() {
            dirs.push(PathBuf::from(dev_repo).join("assets"));
        }
    }
    dirs.push(root.join("runtime").join("assets"));
    dirs.push(root.join("backup").join("assets"));

    let mime = mime_for_filename(&name);
    for dir in dirs {
        let p = dir.join(&name);
        if p.exists() && p.is_file() {
            return Ok(Some((fs::read(p)?, mime)));
        }
    }
    Ok(None)
}

fn resolve_uploaded_avatar_bytes(encoded_name: &str) -> Result<Option<(Vec<u8>, &'static str)>> {
    let name = validate_safe_file_name(encoded_name)?;
    let dir = avatars_dir()?;
    let p = dir.join(&name);
    if p.exists() && p.is_file() {
        return Ok(Some((fs::read(p)?, mime_for_filename(&name))));
    }
    Ok(None)
}

/// 校验图片二进制魔数并返回扩展名（仅支持 PNG / JPEG / WebP / GIF）
fn detect_image_magic_ext(bytes: &[u8]) -> Option<&'static str> {
    if bytes.len() >= 8 && &bytes[..8] == b"\x89PNG\r\n\x1a\n" {
        return Some("png");
    }
    if bytes.len() >= 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF {
        return Some("jpg");
    }
    if bytes.len() >= 6 && (&bytes[..6] == b"GIF87a" || &bytes[..6] == b"GIF89a") {
        return Some("gif");
    }
    if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some("webp");
    }
    None
}

fn send_cached_response(
    stream: &mut TcpStream,
    status: &str,
    content_type: &str,
    body: &[u8],
    cache_control: &str,
) {
    let header = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nCache-Control: {cache_control}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    let _ = stream.write_all(header.as_bytes());
    let _ = stream.write_all(body);
    let _ = stream.flush();
}

fn send_response(stream: &mut TcpStream, status: &str, content_type: &str, body: &[u8]) {
    send_cached_response(stream, status, content_type, body, "no-store");
}

fn send_json(stream: &mut TcpStream, status: &str, val: &Value) {
    let body = serde_json::to_vec(val).unwrap_or_else(|_| b"{}".to_vec());
    send_response(stream, status, "application/json; charset=utf-8", &body);
}

fn send_json_with_etag(
    stream: &mut TcpStream,
    if_none_match: Option<&str>,
    val: &Value,
) {
    let body = serde_json::to_vec(val).unwrap_or_else(|_| b"{}".to_vec());
    let digest = sha256_bytes(&body);
    let etag = format!("W/\"{}\"", &digest[..16]);
    if let Some(inm) = if_none_match {
        if inm.trim() == etag {
            let hdr = format!(
                "HTTP/1.1 304 Not Modified\r\nETag: {etag}\r\nCache-Control: no-cache\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            );
            let _ = stream.write_all(hdr.as_bytes());
            let _ = stream.flush();
            return;
        }
    }
    let hdr = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: application/json; charset=utf-8\r\nETag: {etag}\r\nCache-Control: no-cache\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    let _ = stream.write_all(hdr.as_bytes());
    let _ = stream.write_all(&body);
    let _ = stream.flush();
}

fn parse_query_params(query: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let mut kv = pair.splitn(2, '=');
        let k = kv.next().unwrap_or("");
        let v = kv.next().unwrap_or("");
        if let (Ok(dk), Ok(dv)) = (percent_decode(k), percent_decode(v)) {
            map.insert(dk.to_ascii_lowercase(), dv);
        }
    }
    map
}

fn handle_client(mut stream: TcpStream, cfg: Arc<SidecarConfig>) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(10)));

    let mut raw = Vec::new();
    let mut buf = [0u8; 8192];
    let mut header_end = None;

    loop {
        match stream.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                raw.extend_from_slice(&buf[..n]);
                if raw.len() > MAX_BODY_BYTES + 32 * 1024 {
                    send_json(&mut stream, "413 Payload Too Large", &json!({"error":"too large"}));
                    return;
                }
                if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                    header_end = Some(pos + 4);
                    break;
                }
            }
            Err(_) => return,
        }
    }

    let Some(hdr_end) = header_end else {
        return;
    };
    let hdr_text = String::from_utf8_lossy(&raw[..hdr_end]).into_owned();
    let mut lines = hdr_text.split("\r\n");
    let request_line = lines.next().unwrap_or("");
    let mut req_parts = request_line.split_whitespace();
    let method = req_parts.next().unwrap_or("GET").to_ascii_uppercase();
    let target = req_parts.next().unwrap_or("/").to_string();

    let mut headers = HashMap::new();
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }

    let content_len = headers
        .get("content-length")
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(0)
        .min(MAX_BODY_BYTES);

    while raw.len() < hdr_end + content_len {
        match stream.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => raw.extend_from_slice(&buf[..n]),
        }
    }
    let body_slice = &raw[hdr_end..raw.len().min(hdr_end + content_len)];

    let (path_only, query_str) = target.split_once('?').unwrap_or((&target, ""));
    let query_params = parse_query_params(query_str);

    if let Some(expected) = cfg.token.as_deref() {
        if !expected.is_empty() && (method != "GET" || path_only.starts_with("/api/") || path_only.starts_with("/avatars/")) {
            let provided = headers
                .get("x-sidecar-token")
                .map(|s| s.as_str())
                .or_else(|| query_params.get("token").map(|s| s.as_str()))
                .unwrap_or("");
            if provided != expected {
                send_json(&mut stream, "401 Unauthorized", &json!({"error":"unauthorized"}));
                return;
            }
        }
    }

    let Ok(root) = plugin_root() else {
        send_json(&mut stream, "500 Internal Server Error", &json!({"error":"plugin root unavailable"}));
        return;
    };

    match (method.as_str(), path_only) {
        ("GET", "/") | ("GET", "/index.html") => match resolve_sidecar_html(&root) {
            Ok(html) => send_response(&mut stream, "200 OK", "text/html; charset=utf-8", &html),
            Err(e) => send_json(&mut stream, "500 Internal Server Error", &json!({"error": e.to_string()})),
        },
        ("GET", "/preload.js") => {
            let js = resolve_preload_js();
            send_response(&mut stream, "200 OK", "application/javascript; charset=utf-8", &js);
        }
        ("GET", p) if p.starts_with("/assets/") => {
            let name = &p["/assets/".len()..];
            match resolve_asset_bytes(&root, name) {
                Ok(Some((bytes, mime))) => {
                    send_cached_response(&mut stream, "200 OK", mime, &bytes, "private, max-age=3600")
                }
                Ok(None) => send_response(&mut stream, "404 Not Found", "text/plain", b"Not found"),
                Err(_) => send_response(&mut stream, "400 Bad Request", "text/plain", b"Bad request"),
            }
        }
        ("GET", p) if p.starts_with("/avatars/") => {
            let name = &p["/avatars/".len()..];
            match resolve_uploaded_avatar_bytes(name) {
                Ok(Some((bytes, mime))) => send_cached_response(
                    &mut stream,
                    "200 OK",
                    mime,
                    &bytes,
                    "private, max-age=86400, immutable",
                ),
                Ok(None) => send_response(&mut stream, "404 Not Found", "text/plain", b"Not found"),
                Err(_) => send_response(&mut stream, "400 Bad Request", "text/plain", b"Bad request"),
            }
        }
        ("GET", "/api/state") => {
            let mut st = read_state(&root);
            let running_version = read_runtime_version(&root);
            // 自愈：先短路判断是否存在 pending_update_version，避免每 3.5s 闲置轮询无条件探测磁盘 staged/ASAR
            if st.pending_update_version.is_some()
                && !st.pending_loader_upgrade
                && !has_pending_staged_swap(&root)
            {
                let stale_pending = st
                    .pending_update_version
                    .as_deref()
                    .map(|pv| !is_newer_version(pv, &running_version))
                    .unwrap_or(false);
                if stale_pending && clear_pending_update_fields(&mut st) {
                    let _ = write_state(&root, &st);
                }
            }
            let is_dev_mode = st
                .dev_repo_root
                .as_deref()
                .map(|s| !s.trim().is_empty())
                .unwrap_or(false);
            let mut update_val = serde_json::to_value(&st).unwrap_or_else(|_| json!({}));
            if let Some(obj) = update_val.as_object_mut() {
                obj.insert("isDevMode".to_string(), json!(is_dev_mode));
                obj.insert("runningVersion".to_string(), json!(running_version));
            }
            let models_summary = get_cached_models_summary(false);
            send_json_with_etag(
                &mut stream,
                headers.get("if-none-match").map(|s| s.as_str()),
                &json!({
                    "ok": true,
                    "config": read_avatar_config(),
                    "updateState": update_val,
                    "discoveredModels": models_summary.base_models,
                    "recentModel": models_summary.recent_model,
                    "hostIsDark": detect_host_is_dark(),
                    "systemLang": detect_system_lang(),
                    "userDataDir": user_data_dir().ok(),
                    "asarStatus": build_asar_status_json(),
                }),
            );
        }
        ("POST", "/api/config") => {
            let parsed: Value = serde_json::from_slice(body_slice).unwrap_or_else(|_| json!({}));
            let partial = parsed.as_object().cloned().unwrap_or_default();
            let toggled_enabled = partial.get("enabled").and_then(|b| b.as_bool());
            let touched_avatars = partial.contains_key("defaultAvatarFile")
                || partial.contains_key("claudeDefaultAvatarFile")
                || partial.contains_key("modelSettings");
            match write_merged_avatar_config(&partial) {
                Ok(next_cfg) => {
                    if let Some(en) = toggled_enabled {
                        sync_shittim_avatar_switch(en);
                    }
                    if touched_avatars {
                        prune_orphan_avatar_files(&next_cfg);
                    }
                    send_json(&mut stream, "200 OK", &json!({ "ok": true, "config": next_cfg }));
                }
                Err(e) => send_json(&mut stream, "500 Internal Server Error", &json!({ "ok": false, "error": e.to_string() })),
            }
        }
        ("POST", "/api/avatars/upload") => {
            let parsed: Value = serde_json::from_slice(body_slice).unwrap_or_else(|_| json!({}));
            let target_model = parsed
                .get("targetModel")
                .and_then(|s| s.as_str())
                .unwrap_or("")
                .trim();
            let data_b64 = parsed
                .get("dataBase64")
                .and_then(|s| s.as_str())
                .unwrap_or("");
            let decoded = match B64.decode(data_b64.trim()) {
                Ok(b) => b,
                Err(_) => {
                    send_json(&mut stream, "400 Bad Request", &json!({ "ok": false, "error": "图片 Base64 解析失败" }));
                    return;
                }
            };
            if decoded.is_empty() || decoded.len() > MAX_AVATAR_BYTES {
                send_json(&mut stream, "400 Bad Request", &json!({ "ok": false, "error": "图片体积无效（上限 10MB）" }));
                return;
            }
            let Some(ext) = detect_image_magic_ext(&decoded) else {
                send_json(&mut stream, "400 Bad Request", &json!({ "ok": false, "error": "仅支持 PNG / JPG / WebP / GIF 图片" }));
                return;
            };
            let Ok(dir) = avatars_dir() else {
                send_json(&mut stream, "500 Internal Server Error", &json!({ "ok": false, "error": "头像目录不可用" }));
                return;
            };
            let _ = fs::create_dir_all(&dir);
            let ts = now_millis();
            let file_name = if target_model.is_empty() || target_model == DEFAULT_GEMINI_TARGET {
                format!("default-gemini-{ts}.{ext}")
            } else if target_model == DEFAULT_CLAUDE_TARGET {
                format!("default-claude-{ts}.{ext}")
            } else {
                let slug: String = normalize_base_model_name(target_model)
                    .chars()
                    .map(|c| if c.is_ascii_alphanumeric() { c.to_ascii_lowercase() } else { '-' })
                    .collect();
                format!("model-{slug}-{ts}.{ext}")
            };
            let new_file_path = dir.join(&file_name);
            if let Err(e) = fs::write(&new_file_path, &decoded) {
                send_json(&mut stream, "500 Internal Server Error", &json!({ "ok": false, "error": e.to_string() }));
                return;
            }

            let mut cur = read_avatar_config();
            if let Some(obj) = cur.as_object_mut() {
                if target_model.is_empty() || target_model == DEFAULT_GEMINI_TARGET {
                    obj.insert("defaultAvatarFile".to_string(), json!(file_name));
                } else if target_model == DEFAULT_CLAUDE_TARGET {
                    obj.insert("claudeDefaultAvatarFile".to_string(), json!(file_name));
                } else {
                    let base_key = normalize_base_model_name(target_model);
                    let ms = obj
                        .entry("modelSettings")
                        .or_insert_with(|| json!({}))
                        .as_object_mut();
                    if let Some(ms_obj) = ms {
                        let entry = ms_obj
                            .entry(base_key)
                            .or_insert_with(|| json!({}))
                            .as_object_mut();
                        if let Some(entry_obj) = entry {
                            entry_obj.insert("avatarFile".to_string(), json!(file_name));
                        }
                    }
                }
            }
            match write_avatar_config_full(&cur) {
                Ok(next_cfg) => {
                    prune_orphan_avatar_files(&next_cfg);
                    send_json(&mut stream, "200 OK", &json!({ "ok": true, "config": next_cfg }));
                }
                Err(e) => {
                    let _ = fs::remove_file(&new_file_path);
                    send_json(&mut stream, "500 Internal Server Error", &json!({ "ok": false, "error": e.to_string() }));
                }
            }
        }
        ("POST", "/api/avatars/reset") => {
            let parsed: Value = serde_json::from_slice(body_slice).unwrap_or_else(|_| json!({}));
            let target_model = parsed
                .get("targetModel")
                .and_then(|s| s.as_str())
                .unwrap_or("")
                .trim();
            let mut cur = read_avatar_config();
            if let Some(obj) = cur.as_object_mut() {
                if target_model.is_empty() || target_model == DEFAULT_GEMINI_TARGET {
                    obj.insert("defaultAvatarFile".to_string(), json!(""));
                } else if target_model == DEFAULT_CLAUDE_TARGET {
                    obj.insert("claudeDefaultAvatarFile".to_string(), json!(""));
                } else {
                    let base_key = normalize_base_model_name(target_model);
                    if let Some(ms) = obj.get_mut("modelSettings").and_then(|v| v.as_object_mut()) {
                        if let Some(entry) = ms.get_mut(&base_key).and_then(|v| v.as_object_mut()) {
                            entry.remove("avatarFile");
                        }
                    }
                }
            }
            match write_avatar_config_full(&cur) {
                Ok(next_cfg) => {
                    prune_orphan_avatar_files(&next_cfg);
                    send_json(&mut stream, "200 OK", &json!({ "ok": true, "config": next_cfg }));
                }
                Err(e) => send_json(&mut stream, "500 Internal Server Error", &json!({ "ok": false, "error": e.to_string() })),
            }
        }
        ("POST", "/api/models/refresh") => {
            let summary = get_cached_models_summary(true);
            send_json(
                &mut stream,
                "200 OK",
                &json!({
                    "ok": true,
                    "discoveredModels": summary.base_models,
                    "recentModel": summary.recent_model,
                }),
            );
        }
        ("POST", "/api/update/config") => {
            let parsed: Value = serde_json::from_slice(body_slice).unwrap_or_else(|_| json!({}));
            let mut st = read_state(&root);
            if let Some(v) = parsed.get("autoUpdate").and_then(|b| b.as_bool()) {
                st.auto_update = v;
            }
            if let Some(m) = parsed.get("mirrorPrefix").and_then(|s| s.as_str()) {
                st.mirror_prefix = m.trim().to_string();
            }
            if parsed.get("clearPendingUpdate").and_then(|b| b.as_bool()) == Some(true) {
                clear_pending_update_fields(&mut st);
            }
            if let Err(e) = write_state(&root, &st) {
                send_json(&mut stream, "500 Internal Server Error", &json!({ "ok": false, "error": e.to_string() }));
                return;
            }
            send_json(&mut stream, "200 OK", &json!({ "ok": true, "updateState": st }));
        }
        ("POST", "/api/update/check") => match check_and_apply_update(false, true, None) {
            Ok(res) => {
                let st = read_state(&root);
                send_json(&mut stream, "200 OK", &json!({ "ok": true, "result": res, "updateState": st }));
            }
            Err(e) => {
                let st = read_state(&root);
                send_json(&mut stream, "200 OK", &json!({ "ok": false, "error": format!("{e:#}"), "updateState": st }));
            }
        },
        ("POST", "/api/asar/repair") => {
            let asar_path = match detect_asar_path(None) {
                Ok(p) if p.exists() => p,
                Ok(p) => {
                    send_json(
                        &mut stream,
                        "200 OK",
                        &json!({
                            "ok": false,
                            "error": format!("未找到 Antigravity app.asar: {}", p.display()),
                            "asarStatus": build_asar_status_json(),
                        }),
                    );
                    return;
                }
                Err(e) => {
                    send_json(
                        &mut stream,
                        "200 OK",
                        &json!({
                            "ok": false,
                            "error": format!("{e:#}"),
                            "asarStatus": build_asar_status_json(),
                        }),
                    );
                    return;
                }
            };
            match patch_asar_in_place(&asar_path) {
                Ok(report) => {
                    invalidate_asar_status_cache();
                    let mut st = read_state(&root);
                    st.last_repaired_fingerprint = Some(report.sha256.clone());
                    st.loader_version = LOADER_VERSION;
                    st.pending_loader_upgrade = false;
                    let _ = write_state(&root, &st);
                    let _ = write_plugin_manifests(&root, &st.version);
                    send_json(
                        &mut stream,
                        "200 OK",
                        &json!({
                            "ok": true,
                            "report": report,
                            "asarStatus": build_asar_status_json(),
                            "updateState": st,
                        }),
                    );
                }
                Err(e) => {
                    send_json(
                        &mut stream,
                        "200 OK",
                        &json!({
                            "ok": false,
                            "error": format!("{e:#}"),
                            "asarStatus": build_asar_status_json(),
                        }),
                    );
                }
            }
        }
        ("POST", "/api/uninstall") => {
            let parsed: Value = serde_json::from_slice(body_slice).unwrap_or_else(|_| json!({}));
            let keep_config = parsed
                .get("keepConfig")
                .and_then(|b| b.as_bool())
                .unwrap_or(false);
            match run_uninstall(None, keep_config, |_| {}) {
                Ok(val) => {
                    invalidate_asar_status_cache();
                    // 若当前二进制位于插件目录内，派生独立进程等待当前 Sidecar 退出后删干净剩余 bin/
                    if val.get("selfInsidePluginDir").and_then(|v| v.as_bool()) == Some(true) {
                        if let Ok(cur_exe) = env::current_exe() {
                            let mut cmd = Command::new(&cur_exe);
                            cmd.args([
                                "cleanup-after-pid",
                                "--dir",
                                &root.to_string_lossy(),
                                "--pid",
                                &std::process::id().to_string(),
                            ])
                            .stdin(Stdio::null())
                            .stdout(Stdio::null())
                            .stderr(Stdio::null());
                            #[cfg(target_os = "windows")]
                            cmd.creation_flags(CREATE_NO_WINDOW);
                            let _ = cmd.spawn();
                        }
                    }
                    send_json(&mut stream, "200 OK", &val);
                }
                Err(e) => {
                    send_json(&mut stream, "500 Internal Server Error", &json!({ "ok": false, "error": format!("{e:#}") }));
                }
            }
        }
        ("POST", "/api/relaunch") => {
            // 触发重启前同步清理待生效更新标记，防止运行在旧版 Loader 下重启后重复弹出更新横幅
            if root.exists() {
                let mut st = read_state(&root);
                if clear_pending_update_fields(&mut st) {
                    let _ = write_state(&root, &st);
                }
            }
            let req_path = root.join(".relaunch-request");
            if root.exists() {
                let _ = fs::write(&req_path, now_millis().to_string());
            }
            send_json(&mut stream, "200 OK", &json!({ "ok": true }));
            thread::spawn(move || {
                thread::sleep(Duration::from_millis(1200));
                if req_path.exists() {
                    let _ = fs::remove_file(&req_path);
                }
                if let Ok(asar_path) = detect_asar_path(None) {
                    let _ = relaunch_antigravity(&asar_path, |_| {});
                }
            });
        }
        _ => send_response(&mut stream, "404 Not Found", "text/plain", b"Not found"),
    }
}

/// 启动 Sidecar 本地 HTTP 服务器
pub fn run_sidecar_server(port_override: Option<u16>, token_override: Option<String>) -> Result<()> {
    let port = port_override
        .or_else(|| {
            env::var("ANTIGRAVITY_SIDECAR_WEB_PORT")
                .ok()
                .and_then(|s| s.trim().parse::<u16>().ok())
        })
        .unwrap_or(0);
    let token = token_override
        .or_else(|| env::var("ANTIGRAVITY_SIDECAR_UI_TOKEN").ok())
        .filter(|s| !s.trim().is_empty());

    let listener = TcpListener::bind(("127.0.0.1", port))
        .with_context(|| format!("Sidecar 监听 127.0.0.1:{port} 失败"))?;
    let local_addr = listener.local_addr()?;
    println!("[sidecar] listening on 127.0.0.1:{}", local_addr.port());
    let _ = std::io::stdout().flush();

    let cfg = Arc::new(SidecarConfig { token });
    for incoming in listener.incoming() {
        if let Ok(stream) = incoming {
            let cfg_clone = Arc::clone(&cfg);
            thread::spawn(move || handle_client(stream, cfg_clone));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn send_raw_http(port: u16, req: &str) -> String {
        let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
        stream.write_all(req.as_bytes()).unwrap();
        stream.flush().unwrap();
        let mut resp = Vec::new();
        let _ = stream.read_to_end(&mut resp);
        String::from_utf8_lossy(&resp).into_owned()
    }

    #[test]
    fn sidecar_http_auth_upload_per_model_and_config_sync() {
        let base = env::temp_dir().join(format!("geminichat_sidecar_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let root = base.join("plugin");
        let user_data = base.join("userdata");
        fs::create_dir_all(root.join("runtime").join("assets")).unwrap();
        fs::create_dir_all(&user_data).unwrap();

        fs::write(root.join("runtime").join("sidecar-panel.html"), b"<html>ok</html>").unwrap();
        fs::write(
            root.join("runtime").join("assets").join("DefaultAvatar_Gemini.jpg"),
            b"\xFF\xD8\xFFfake-jpg",
        )
        .unwrap();
        fs::write(
            root.join("runtime").join("runtime-meta.json"),
            r#"{"version":"2.1.2","loaderVersion":2}"#,
        )
        .unwrap();

        env::set_var("AG_GEMINICHAT_PLUGIN_ROOT", &root);
        env::set_var("AG_GEMINICHAT_USER_DATA_DIR", &user_data);

        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let cfg = Arc::new(SidecarConfig {
            token: Some("secret-tok".to_string()),
        });
        let cfg_t1 = Arc::clone(&cfg);
        thread::spawn(move || {
            for inc in listener.incoming().take(6) {
                if let Ok(s) = inc {
                    let c = Arc::clone(&cfg_t1);
                    thread::spawn(move || handle_client(s, c));
                }
            }
        });

        // 1. 无 token 访问 /api/state -> 401
        let r1 = send_raw_http(port, "GET /api/state HTTP/1.1\r\nHost: localhost\r\n\r\n");
        assert!(r1.starts_with("HTTP/1.1 401"));
        assert!(matches!(detect_system_lang(), "zh" | "en"));

        // 2. 路径穿越拦截 -> 400
        let r2 = send_raw_http(port, "GET /assets/..%2Fsecret HTTP/1.1\r\nHost: localhost\r\n\r\n");
        assert!(r2.starts_with("HTTP/1.1 400"));

        // 3. 带 token 修改 showModelName 与 speakerName
        let body = r#"{"showModelName":false,"speakerName":"Arona"}"#;
        let r3 = send_raw_http(
            port,
            &format!(
                "POST /api/config HTTP/1.1\r\nHost: localhost\r\nX-Sidecar-Token: secret-tok\r\nContent-Length: {}\r\n\r\n{}",
                body.len(),
                body
            ),
        );
        assert!(r3.starts_with("HTTP/1.1 200"));
        assert!(r3.contains(r#""showModelName":false"#));
        assert!(r3.contains(r#""speakerName":"Arona""#));

        // 4. 上传非法非图片数据 -> 400
        let bad_upload = r#"{"targetModel":"","dataBase64":"bm90LWEtcG5n"}"#;
        let r4 = send_raw_http(
            port,
            &format!(
                "POST /api/avatars/upload HTTP/1.1\r\nHost: localhost\r\nX-Sidecar-Token: secret-tok\r\nContent-Length: {}\r\n\r\n{}",
                bad_upload.len(),
                bad_upload
            ),
        );
        assert!(r4.starts_with("HTTP/1.1 400"));

        // 5. 上传合法 PNG 魔数头像到特定模型并合并思考等级
        let png_b64 = B64.encode(b"\x89PNG\r\n\x1a\nfake-png-body");
        let good_upload = format!(r#"{{"targetModel":"Gemini 4 Neon XHigh","dataBase64":"{png_b64}"}}"#);
        let r5 = send_raw_http(
            port,
            &format!(
                "POST /api/avatars/upload HTTP/1.1\r\nHost: localhost\r\nX-Sidecar-Token: secret-tok\r\nContent-Length: {}\r\n\r\n{}",
                good_upload.len(),
                good_upload
            ),
        );
        assert!(r5.starts_with("HTTP/1.1 200"));
        assert!(r5.contains(r#""Gemini Neon""#));

        // 5b. 验证孤儿头像文件回收：上传 -> 重置头像后旧文件必须立即从磁盘删除
        let avatars_path = user_data.join("avatars");
        let count_avatar_files = || -> usize {
            fs::read_dir(&avatars_path)
                .map(|rd| rd.flatten().filter(|e| e.path().is_file()).count())
                .unwrap_or(0)
        };
        assert_eq!(count_avatar_files(), 1, "上传后 avatars/ 应有 1 个文件");
        // 额外塞入一个历史遗留孤儿文件
        fs::write(avatars_path.join("orphan-stale.png"), b"stale").unwrap();
        assert_eq!(count_avatar_files(), 2);

        let l_gc = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let p_gc = l_gc.local_addr().unwrap().port();
        let c_gc = Arc::clone(&cfg);
        thread::spawn(move || {
            for inc in l_gc.incoming().take(1) {
                if let Ok(s) = inc {
                    let cc = Arc::clone(&c_gc);
                    thread::spawn(move || handle_client(s, cc));
                }
            }
        });
        let reset_body = r#"{"targetModel":"Gemini 4 Neon"}"#;
        let r_reset = send_raw_http(
            p_gc,
            &format!(
                "POST /api/avatars/reset HTTP/1.1\r\nHost: localhost\r\nX-Sidecar-Token: secret-tok\r\nContent-Length: {}\r\n\r\n{}",
                reset_body.len(),
                reset_body
            ),
        );
        assert!(r_reset.starts_with("HTTP/1.1 200"));
        assert_eq!(count_avatar_files(), 0, "重置模型头像后应回收原图及所有孤儿文件");

        // 6. 双向联动：启用/禁用对话头像时同步更新 shittim-config.json 的 showGeminiAvatar
        let cfg_dir = base.join("gemcfg");
        let shittim_root = cfg_dir.join("plugins").join(SHITTIM_PLUGIN_ID);
        fs::create_dir_all(&shittim_root).unwrap();
        fs::write(shittim_root.join("plugin.json"), b"{}").unwrap();
        let shittim_cfg = base.join("shittim-config.json");
        fs::write(&shittim_cfg, r#"{"bootEnabled":true,"showGeminiAvatar":true}"#).unwrap();
        env::set_var("AG_GEMINICHAT_CONFIG_DIR", &cfg_dir);
        env::set_var("AG_SHITTIM_USER_DATA_DIR", &base);

        // 先通过 listener 再接 2 个请求：重新绑定测试联动
        let l2 = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let p2 = l2.local_addr().unwrap().port();
        let c2 = Arc::clone(&cfg);
        thread::spawn(move || {
            for inc in l2.incoming().take(2) {
                if let Ok(s) = inc {
                    let cc = Arc::clone(&c2);
                    thread::spawn(move || handle_client(s, cc));
                }
            }
        });

        let en_body = r#"{"enabled":true}"#;
        let _ = send_raw_http(
            p2,
            &format!(
                "POST /api/config HTTP/1.1\r\nHost: localhost\r\nX-Sidecar-Token: secret-tok\r\nContent-Length: {}\r\n\r\n{}",
                en_body.len(),
                en_body
            ),
        );
        let s_after_on: Value = serde_json::from_str(&fs::read_to_string(&shittim_cfg).unwrap()).unwrap();
        assert_eq!(s_after_on["showGeminiAvatar"], json!(false));
        assert_eq!(s_after_on["bootEnabled"], json!(true));

        let dis_body = r#"{"enabled":false}"#;
        let _ = send_raw_http(
            p2,
            &format!(
                "POST /api/config HTTP/1.1\r\nHost: localhost\r\nX-Sidecar-Token: secret-tok\r\nContent-Length: {}\r\n\r\n{}",
                dis_body.len(),
                dis_body
            ),
        );
        let s_after_off: Value = serde_json::from_str(&fs::read_to_string(&shittim_cfg).unwrap()).unwrap();
        assert_eq!(s_after_off["showGeminiAvatar"], json!(true));

        // 7. 彩蛋单开关配置合并校验（兼容忽略旧版多余字段）
        let l3 = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let p3 = l3.local_addr().unwrap().port();
        let c3 = Arc::clone(&cfg);
        thread::spawn(move || {
            for inc in l3.incoming().take(1) {
                if let Ok(s) = inc {
                    let cc = Arc::clone(&c3);
                    thread::spawn(move || handle_client(s, cc));
                }
            }
        });

        let away_body = r#"{"awayEasterEgg":{"enabled":true,"preset":"meta","thresholdMinutes":15}}"#;
        let r_away = send_raw_http(
            p3,
            &format!(
                "POST /api/config HTTP/1.1\r\nHost: localhost\r\nX-Sidecar-Token: secret-tok\r\nContent-Length: {}\r\n\r\n{}",
                away_body.len(),
                away_body
            ),
        );
        assert!(r_away.starts_with("HTTP/1.1 200"));
        assert!(r_away.contains(r#""awayEasterEgg":{"enabled":true}"#));

        // 8. ASAR 引导状态探测与 /api/asar/repair 一键就地修复
        let test_asar_path = base.join("app.asar");
        let raw_asar = crate::asar::tests::build_test_asar(&[
            ("package.json", br#"{"version":"2.34.0"}"# as &[u8]),
            ("dist/main.js", b"// clean antigravity main\n"),
        ]);
        fs::write(&test_asar_path, &raw_asar).unwrap();
        env::set_var("AG_GEMINICHAT_ASAR_PATH", &test_asar_path);

        let l4 = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let p4 = l4.local_addr().unwrap().port();
        let c4 = Arc::clone(&cfg);
        thread::spawn(move || {
            for inc in l4.incoming().take(2) {
                if let Ok(s) = inc {
                    let cc = Arc::clone(&c4);
                    thread::spawn(move || handle_client(s, cc));
                }
            }
        });

        let r_state_before = send_raw_http(
            p4,
            "GET /api/state HTTP/1.1\r\nHost: localhost\r\nX-Sidecar-Token: secret-tok\r\n\r\n",
        );
        assert!(r_state_before.starts_with("HTTP/1.1 200"));
        assert!(r_state_before.contains(r#""needsRepair":true"#));
        assert!(r_state_before.contains(r#""patched":false"#));

        let r_repair = send_raw_http(
            p4,
            "POST /api/asar/repair HTTP/1.1\r\nHost: localhost\r\nX-Sidecar-Token: secret-tok\r\nContent-Length: 2\r\n\r\n{}",
        );
        assert!(r_repair.starts_with("HTTP/1.1 200"));
        assert!(r_repair.contains(r#""ok":true"#));
        assert!(r_repair.contains(r#""patched":true"#));
        assert!(r_repair.contains(r#""needsRepair":false"#));

        // 9. 验证更新防死循环闭环：同版本残留 pendingUpdateVersion 在 /api/state 自愈清空，
        //    较高版本 pendingUpdateVersion 可通过 /api/update/config clearPendingUpdate 显式清理
        let mut stale_st = read_state(&root);
        stale_st.version = "2.1.2".to_string();
        stale_st.pending_update_version = Some("2.1.2".to_string());
        stale_st.pending_update_notes = Some("stale".to_string());
        stale_st.pending_loader_upgrade = false;
        write_state(&root, &stale_st).unwrap();

        let l5 = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let p5 = l5.local_addr().unwrap().port();
        let c5 = Arc::clone(&cfg);
        thread::spawn(move || {
            for inc in l5.incoming().take(8) {
                if let Ok(s) = inc {
                    let cc = Arc::clone(&c5);
                    thread::spawn(move || handle_client(s, cc));
                }
            }
        });

        let r_healed = send_raw_http(
            p5,
            "GET /api/state HTTP/1.1\r\nHost: localhost\r\nX-Sidecar-Token: secret-tok\r\n\r\n",
        );
        assert!(r_healed.starts_with("HTTP/1.1 200"));
        assert!(r_healed.contains(r#""runningVersion":"2.1.2""#));
        assert!(r_healed.contains(r#""pendingUpdateVersion":null"#));
        assert_eq!(read_state(&root).pending_update_version, None);

        let mut future_st = read_state(&root);
        future_st.pending_update_version = Some("2.2.0".to_string());
        future_st.pending_loader_upgrade = true;
        write_state(&root, &future_st).unwrap();

        let clr_body = r#"{"clearPendingUpdate":true}"#;
        let r_clr = send_raw_http(
            p5,
            &format!(
                "POST /api/update/config HTTP/1.1\r\nHost: localhost\r\nX-Sidecar-Token: secret-tok\r\nContent-Length: {}\r\n\r\n{}",
                clr_body.len(),
                clr_body
            ),
        );
        assert!(r_clr.starts_with("HTTP/1.1 200"));
        let st_after_clr = read_state(&root);
        assert_eq!(st_after_clr.pending_update_version, None);
        assert!(!st_after_clr.pending_loader_upgrade);

        // 10. 验证已移除的 /api/models/add 返回 404，且旧配置中残留的 manual / 3.8 Flash / Tiered 条目自动清理
        let r_removed_ep = send_raw_http(
            p5,
            "POST /api/models/add HTTP/1.1\r\nHost: localhost\r\nX-Sidecar-Token: secret-tok\r\nContent-Length: 24\r\n\r\n{\"modelName\":\"Custom X\"}",
        );
        assert!(r_removed_ep.starts_with("HTTP/1.1 404"));

        let r_asset = send_raw_http(
            p5,
            "GET /assets/DefaultAvatar_Gemini.jpg HTTP/1.1\r\nHost: localhost\r\n\r\n",
        );
        assert!(r_asset.starts_with("HTTP/1.1 200"));
        assert!(r_asset.contains("Cache-Control: private, max-age=3600"));

        let cleaned = normalize_avatar_config(&json!({
            "modelSettings": {
                "Gemini 4 Neon": { "speakerName": "OldNeon", "avatarFile": "keep-neon.webp" },
                "Gemini Neon": { "speakerName": "Neon" },
                "Gemini 4 Carbon": { "speakerName": "Carbon" },
                "Gemini 4 Hydrogen": { "speakerName": "Hydrogen", "avatarFile": "keep-h.webp" },
                "Claude Sonnet 5.5": { "speakerName": "Sonnet" },
                "Gemini 3.8 Flash": { "speakerName": "OldFlash" },
                "Gemini 4 Argon": { "speakerName": "OldArgon" },
                "Claude Opus 4.6 Thinking": { "speakerName": "OldClaude" },
                "Gemini Flash Worker Agy": { "speakerName": "Worker" },
                "Gemini 4 Hydrogen Tiered": { "speakerName": "OldTiered" },
                "Manual Ghost": { "speakerName": "Ghost", "manual": true }
            }
        }));
        let ms = cleaned["modelSettings"].as_object().unwrap();
        assert_eq!(ms["Gemini Neon"]["speakerName"], json!("Neon"));
        assert_eq!(ms["Gemini Neon"]["avatarFile"], json!("keep-neon.webp"));
        assert_eq!(ms["Gemini Carbon"]["speakerName"], json!("Carbon"));
        assert_eq!(ms["Gemini Hydrogen"]["speakerName"], json!("Hydrogen"));
        assert_eq!(ms["Gemini Hydrogen"]["avatarFile"], json!("keep-h.webp"));
        assert!(ms.contains_key("Claude Sonnet 5.5"));
        assert!(!ms.contains_key("Gemini 4 Neon"));
        assert!(!ms.contains_key("Gemini 4 Carbon"));
        assert!(!ms.contains_key("Gemini 4 Hydrogen"));
        assert!(!ms.contains_key("Gemini 3.8 Flash"));
        assert!(!ms.contains_key("Gemini 4 Argon"));
        assert!(!ms.contains_key("Claude Opus 4.6 Thinking"));
        assert!(!ms.contains_key("Gemini Flash Worker Agy"));
        assert!(!ms.contains_key("Gemini 4 Hydrogen Tiered"));
        assert!(!ms.contains_key("Manual Ghost"));

        // 11. 验证 Gemini 与 Claude 默认头像独立上传、互不覆盖、孤儿回收保护及单独重置
        let gemini_def_upload =
            format!(r#"{{"targetModel":"__default_gemini__","dataBase64":"{png_b64}"}}"#);
        let r_def_g = send_raw_http(
            p5,
            &format!(
                "POST /api/avatars/upload HTTP/1.1\r\nHost: localhost\r\nX-Sidecar-Token: secret-tok\r\nContent-Length: {}\r\n\r\n{}",
                gemini_def_upload.len(),
                gemini_def_upload
            ),
        );
        assert!(r_def_g.starts_with("HTTP/1.1 200"));
        assert!(r_def_g.contains("default-gemini-"));

        let claude_def_upload =
            format!(r#"{{"targetModel":"__default_claude__","dataBase64":"{png_b64}"}}"#);
        let r_def_c = send_raw_http(
            p5,
            &format!(
                "POST /api/avatars/upload HTTP/1.1\r\nHost: localhost\r\nX-Sidecar-Token: secret-tok\r\nContent-Length: {}\r\n\r\n{}",
                claude_def_upload.len(),
                claude_def_upload
            ),
        );
        assert!(r_def_c.starts_with("HTTP/1.1 200"));
        assert!(r_def_c.contains("default-claude-"));
        assert_eq!(count_avatar_files(), 2, "Gemini 与 Claude 默认头像文件应同时保留");

        let reset_claude_body = r#"{"targetModel":"__default_claude__"}"#;
        let r_reset_c = send_raw_http(
            p5,
            &format!(
                "POST /api/avatars/reset HTTP/1.1\r\nHost: localhost\r\nX-Sidecar-Token: secret-tok\r\nContent-Length: {}\r\n\r\n{}",
                reset_claude_body.len(),
                reset_claude_body
            ),
        );
        assert!(r_reset_c.starts_with("HTTP/1.1 200"));
        assert!(r_reset_c.contains(r#""claudeDefaultAvatarFile":"""#));
        assert_eq!(count_avatar_files(), 1, "仅重置 Claude 默认头像时应保留 Gemini 默认头像文件");

        let reset_gemini_body = r#"{"targetModel":"__default_gemini__"}"#;
        let r_reset_g = send_raw_http(
            p5,
            &format!(
                "POST /api/avatars/reset HTTP/1.1\r\nHost: localhost\r\nX-Sidecar-Token: secret-tok\r\nContent-Length: {}\r\n\r\n{}",
                reset_gemini_body.len(),
                reset_gemini_body
            ),
        );
        assert!(r_reset_g.starts_with("HTTP/1.1 200"));
        assert_eq!(count_avatar_files(), 0, "两者均重置后 avatars/ 应为空");

        // 12. 验证 GET /api/state ETag / 304 缓存闭环与写后失效
        let l6 = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let p6 = l6.local_addr().unwrap().port();
        let c6 = Arc::clone(&cfg);
        thread::spawn(move || {
            for inc in l6.incoming().take(4) {
                if let Ok(s) = inc {
                    let cc = Arc::clone(&c6);
                    thread::spawn(move || handle_client(s, cc));
                }
            }
        });
        let r_etag_1 = send_raw_http(
            p6,
            "GET /api/state HTTP/1.1\r\nHost: localhost\r\nX-Sidecar-Token: secret-tok\r\n\r\n",
        );
        assert!(r_etag_1.starts_with("HTTP/1.1 200"));
        let etag_val = r_etag_1
            .lines()
            .find_map(|l| l.strip_prefix("ETag: ").or_else(|| l.strip_prefix("etag: ")))
            .expect("GET /api/state 应返回 ETag")
            .trim()
            .to_string();
        let r_etag_304 = send_raw_http(
            p6,
            &format!(
                "GET /api/state HTTP/1.1\r\nHost: localhost\r\nX-Sidecar-Token: secret-tok\r\nIf-None-Match: {etag_val}\r\n\r\n"
            ),
        );
        assert!(r_etag_304.starts_with("HTTP/1.1 304"));
        let mut_body = r#"{"speakerName":"ETagChanged"}"#;
        let r_mut = send_raw_http(
            p6,
            &format!(
                "POST /api/config HTTP/1.1\r\nHost: localhost\r\nX-Sidecar-Token: secret-tok\r\nContent-Length: {}\r\n\r\n{}",
                mut_body.len(),
                mut_body
            ),
        );
        assert!(r_mut.starts_with("HTTP/1.1 200"));
        let r_etag_after = send_raw_http(
            p6,
            &format!(
                "GET /api/state HTTP/1.1\r\nHost: localhost\r\nX-Sidecar-Token: secret-tok\r\nIf-None-Match: {etag_val}\r\n\r\n"
            ),
        );
        assert!(r_etag_after.starts_with("HTTP/1.1 200"));
        assert!(r_etag_after.contains(r#""speakerName":"ETagChanged""#));

        env::remove_var("AG_GEMINICHAT_ASAR_PATH");
        env::remove_var("AG_SHITTIM_USER_DATA_DIR");
        env::remove_var("AG_GEMINICHAT_CONFIG_DIR");
        env::remove_var("AG_GEMINICHAT_PLUGIN_ROOT");
        env::remove_var("AG_GEMINICHAT_USER_DATA_DIR");
        let _ = fs::remove_dir_all(&base);
    }
}
