use crate::models::{discover_local_base_models, normalize_base_model_name};
use crate::paths::{
    avatar_config_path, avatars_dir, conversations_dir, detect_asar_path, gemini_config_dir,
    plugin_root, relaunch_antigravity, shittim_config_path, shittim_plugin_root, user_data_dir,
    SHITTIM_PLUGIN_ID,
};
use crate::plugin::{read_state, write_state};
use crate::run_uninstall;
use crate::updater::{check_and_apply_update, now_millis};
use anyhow::{bail, Context, Result};
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::env;
use std::fs;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::thread;
use std::time::Duration;

#[cfg(target_os = "windows")]
use crate::paths::CREATE_NO_WINDOW;
#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

const MAX_BODY_BYTES: usize = 16 * 1024 * 1024;
const MAX_AVATAR_BYTES: usize = 10 * 1024 * 1024;

struct SidecarConfig {
    token: Option<String>,
}

fn default_avatar_config() -> Value {
    json!({
        "enabled": true,
        "speakerName": "Gemini",
        "showModelName": true,
        "perModelEnabled": false,
        "defaultAvatarFile": "",
        "modelSettings": {}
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
        if let Some(ms) = src.get("modelSettings").and_then(|v| v.as_object()) {
            let mut next_ms = Map::new();
            for (k, v) in ms {
                let base_key = normalize_base_model_name(k);
                let Some(obj) = v.as_object() else {
                    continue;
                };
                let mut entry = Map::new();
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
                if obj.get("manual").and_then(|b| b.as_bool()) == Some(true) {
                    entry.insert("manual".to_string(), json!(true));
                }
                next_ms.insert(base_key, Value::Object(entry));
            }
            dst.insert("modelSettings".to_string(), Value::Object(next_ms));
        }
    }
    cfg
}

fn read_avatar_config() -> Value {
    let Ok(cfg_path) = avatar_config_path() else {
        return default_avatar_config();
    };
    if let Ok(raw) = fs::read_to_string(&cfg_path) {
        if let Ok(parsed) = serde_json::from_str::<Value>(&raw) {
            return normalize_avatar_config(&parsed);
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
    if let Ok(cfg_dir) = gemini_config_dir() {
        let path = cfg_dir.join("config.json");
        if let Ok(raw) = fs::read_to_string(path) {
            if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                let mode = val
                    .get("userSettings")
                    .and_then(|u| u.get("themeMode"))
                    .and_then(|t| t.as_str())
                    .unwrap_or("");
                if mode.contains("LIGHT") {
                    return false;
                }
                if mode.contains("DARK") {
                    return true;
                }
            }
        }
    }
    true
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

fn send_response(stream: &mut TcpStream, status: &str, content_type: &str, body: &[u8]) {
    let header = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n",
        body.len()
    );
    let _ = stream.write_all(header.as_bytes());
    let _ = stream.write_all(body);
    let _ = stream.flush();
}

fn send_json(stream: &mut TcpStream, status: &str, val: &Value) {
    let body = serde_json::to_vec(val).unwrap_or_else(|_| b"{}".to_vec());
    send_response(stream, status, "application/json; charset=utf-8", &body);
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
                Ok(Some((bytes, mime))) => send_response(&mut stream, "200 OK", mime, &bytes),
                Ok(None) => send_response(&mut stream, "404 Not Found", "text/plain", b"Not found"),
                Err(_) => send_response(&mut stream, "400 Bad Request", "text/plain", b"Bad request"),
            }
        }
        ("GET", p) if p.starts_with("/avatars/") => {
            let name = &p["/avatars/".len()..];
            match resolve_uploaded_avatar_bytes(name) {
                Ok(Some((bytes, mime))) => send_response(&mut stream, "200 OK", mime, &bytes),
                Ok(None) => send_response(&mut stream, "404 Not Found", "text/plain", b"Not found"),
                Err(_) => send_response(&mut stream, "400 Bad Request", "text/plain", b"Bad request"),
            }
        }
        ("GET", "/api/state") => {
            let st = read_state(&root);
            let is_dev_mode = st
                .dev_repo_root
                .as_deref()
                .map(|s| !s.trim().is_empty())
                .unwrap_or(false);
            let mut update_val = serde_json::to_value(&st).unwrap_or_else(|_| json!({}));
            if let Some(obj) = update_val.as_object_mut() {
                obj.insert("isDevMode".to_string(), json!(is_dev_mode));
            }
            let discovered = conversations_dir()
                .map(|d| discover_local_base_models(&d))
                .unwrap_or_default();
            send_json(
                &mut stream,
                "200 OK",
                &json!({
                    "ok": true,
                    "config": read_avatar_config(),
                    "updateState": update_val,
                    "discoveredModels": discovered,
                    "hostIsDark": detect_host_is_dark(),
                    "systemLang": detect_system_lang(),
                    "userDataDir": user_data_dir().ok(),
                }),
            );
        }
        ("POST", "/api/config") => {
            let parsed: Value = serde_json::from_slice(body_slice).unwrap_or_else(|_| json!({}));
            let partial = parsed.as_object().cloned().unwrap_or_default();
            let toggled_enabled = partial.get("enabled").and_then(|b| b.as_bool());
            match write_merged_avatar_config(&partial) {
                Ok(next_cfg) => {
                    if let Some(en) = toggled_enabled {
                        sync_shittim_avatar_switch(en);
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
            let file_name = if target_model.is_empty() {
                format!("default-{ts}.{ext}")
            } else {
                let slug: String = normalize_base_model_name(target_model)
                    .chars()
                    .map(|c| if c.is_ascii_alphanumeric() { c.to_ascii_lowercase() } else { '-' })
                    .collect();
                format!("model-{slug}-{ts}.{ext}")
            };
            if let Err(e) = fs::write(dir.join(&file_name), &decoded) {
                send_json(&mut stream, "500 Internal Server Error", &json!({ "ok": false, "error": e.to_string() }));
                return;
            }

            let mut cur = read_avatar_config();
            if let Some(obj) = cur.as_object_mut() {
                if target_model.is_empty() {
                    if let Some(old_file) = obj.get("defaultAvatarFile").and_then(|s| s.as_str()) {
                        let old_clean = sanitize_avatar_file_name(old_file);
                        if !old_clean.is_empty() && old_clean != file_name {
                            let _ = fs::remove_file(dir.join(old_clean));
                        }
                    }
                    obj.insert("defaultAvatarFile".to_string(), json!(file_name));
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
                            if let Some(old_file) = entry_obj.get("avatarFile").and_then(|s| s.as_str()) {
                                let old_clean = sanitize_avatar_file_name(old_file);
                                if !old_clean.is_empty() && old_clean != file_name {
                                    let _ = fs::remove_file(dir.join(old_clean));
                                }
                            }
                            entry_obj.insert("avatarFile".to_string(), json!(file_name));
                        }
                    }
                }
            }
            match write_avatar_config_full(&cur) {
                Ok(next_cfg) => send_json(&mut stream, "200 OK", &json!({ "ok": true, "config": next_cfg })),
                Err(e) => send_json(&mut stream, "500 Internal Server Error", &json!({ "ok": false, "error": e.to_string() })),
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
                if target_model.is_empty() {
                    obj.insert("defaultAvatarFile".to_string(), json!(""));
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
                Ok(next_cfg) => send_json(&mut stream, "200 OK", &json!({ "ok": true, "config": next_cfg })),
                Err(e) => send_json(&mut stream, "500 Internal Server Error", &json!({ "ok": false, "error": e.to_string() })),
            }
        }
        ("POST", "/api/models/refresh") => {
            let discovered = conversations_dir()
                .map(|d| discover_local_base_models(&d))
                .unwrap_or_default();
            send_json(&mut stream, "200 OK", &json!({ "ok": true, "discoveredModels": discovered }));
        }
        ("POST", "/api/models/add") => {
            let parsed: Value = serde_json::from_slice(body_slice).unwrap_or_else(|_| json!({}));
            let raw_name = parsed.get("modelName").and_then(|s| s.as_str()).unwrap_or("").trim();
            if raw_name.is_empty() {
                send_json(&mut stream, "400 Bad Request", &json!({ "ok": false, "error": "模型名称不能为空" }));
                return;
            }
            let base_key = normalize_base_model_name(raw_name);
            let mut cur = read_avatar_config();
            if let Some(obj) = cur.as_object_mut() {
                if let Some(ms) = obj.entry("modelSettings").or_insert_with(|| json!({})).as_object_mut() {
                    let entry = ms.entry(base_key).or_insert_with(|| json!({})).as_object_mut();
                    if let Some(e) = entry {
                        e.insert("manual".to_string(), json!(true));
                    }
                }
            }
            match write_avatar_config_full(&cur) {
                Ok(next_cfg) => send_json(&mut stream, "200 OK", &json!({ "ok": true, "config": next_cfg })),
                Err(e) => send_json(&mut stream, "500 Internal Server Error", &json!({ "ok": false, "error": e.to_string() })),
            }
        }
        ("POST", "/api/models/remove") => {
            let parsed: Value = serde_json::from_slice(body_slice).unwrap_or_else(|_| json!({}));
            let raw_name = parsed.get("modelName").and_then(|s| s.as_str()).unwrap_or("").trim();
            let base_key = normalize_base_model_name(raw_name);
            let mut cur = read_avatar_config();
            if let Some(obj) = cur.as_object_mut() {
                if let Some(ms) = obj.get_mut("modelSettings").and_then(|v| v.as_object_mut()) {
                    ms.remove(&base_key);
                }
            }
            match write_avatar_config_full(&cur) {
                Ok(next_cfg) => send_json(&mut stream, "200 OK", &json!({ "ok": true, "config": next_cfg })),
                Err(e) => send_json(&mut stream, "500 Internal Server Error", &json!({ "ok": false, "error": e.to_string() })),
            }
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
        ("POST", "/api/uninstall") => {
            let parsed: Value = serde_json::from_slice(body_slice).unwrap_or_else(|_| json!({}));
            let keep_config = parsed
                .get("keepConfig")
                .and_then(|b| b.as_bool())
                .unwrap_or(false);
            match run_uninstall(None, keep_config, |_| {}) {
                Ok(val) => {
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
        let mut resp = String::new();
        let _ = stream.read_to_string(&mut resp);
        resp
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
        fs::write(root.join("runtime").join("assets").join("BE2.png"), b"PNGDATA").unwrap();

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
        assert!(r5.contains(r#""Gemini 4 Neon""#));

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

        env::remove_var("AG_SHITTIM_USER_DATA_DIR");
        env::remove_var("AG_GEMINICHAT_CONFIG_DIR");
        env::remove_var("AG_GEMINICHAT_PLUGIN_ROOT");
        env::remove_var("AG_GEMINICHAT_USER_DATA_DIR");
        let _ = fs::remove_dir_all(&base);
    }
}
