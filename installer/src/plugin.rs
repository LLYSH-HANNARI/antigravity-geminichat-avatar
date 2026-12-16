use crate::patcher::LOADER_VERSION;
use crate::paths::{conversations_dir, plugin_binary_path, session_names_path, PLUGIN_ID};
use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use std::env;
use std::fs;
use std::io;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};
use zip::ZipArchive;

/// 编译期内嵌的离线运行时包（构建时由 package-runtime.mjs 生成）
pub const EMBEDDED_RUNTIME_ZIP: &[u8] = include_bytes!(env!("GEMINICHAT_RUNTIME_ZIP_PATH"));
pub const DEFAULT_VERSION: &str = env!("CARGO_PKG_VERSION");
pub const REPO_URL: &str = "https://github.com/LLYSH-HANNARI/antigravity-geminichat-avatar";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginState {
    pub version: String,
    pub loader_version: u32,
    pub auto_update: bool,
    pub check_interval_hours: u64,
    pub mirror_prefix: String,
    pub last_check_at: u64,
    pub pending_update_version: Option<String>,
    pub pending_update_notes: Option<String>,
    pub pending_loader_upgrade: bool,
    pub dev_repo_root: Option<String>,
    pub last_repaired_fingerprint: Option<String>,
}

impl Default for PluginState {
    fn default() -> Self {
        Self {
            version: DEFAULT_VERSION.to_string(),
            loader_version: LOADER_VERSION,
            auto_update: true,
            check_interval_hours: 12,
            mirror_prefix: String::new(),
            last_check_at: 0,
            pending_update_version: None,
            pending_update_notes: None,
            pending_loader_upgrade: false,
            dev_repo_root: None,
            last_repaired_fingerprint: None,
        }
    }
}

pub fn read_state(plugin_root: &Path) -> PluginState {
    let state_path = plugin_root.join("state.json");
    if let Ok(raw) = fs::read_to_string(&state_path) {
        if let Ok(parsed) = serde_json::from_str::<PluginState>(&raw) {
            return parsed;
        }
    }
    PluginState::default()
}

pub fn write_state(plugin_root: &Path, state: &PluginState) -> Result<()> {
    fs::create_dir_all(plugin_root)?;
    let state_path = plugin_root.join("state.json");
    let tmp_path = plugin_root.join("state.json.tmp");
    let json = serde_json::to_string_pretty(state)?;
    fs::write(&tmp_path, &json)?;
    if fs::rename(&tmp_path, &state_path).is_err() {
        fs::write(&state_path, &json)?;
        let _ = fs::remove_file(&tmp_path);
    }
    Ok(())
}

/// 清理 state.json 中已失效或已触发重启的待生效更新标记，返回是否发生了状态变更
pub fn clear_pending_update_fields(state: &mut PluginState) -> bool {
    if state.pending_update_version.is_none()
        && state.pending_update_notes.is_none()
        && !state.pending_loader_upgrade
    {
        return false;
    }
    state.pending_update_version = None;
    state.pending_update_notes = None;
    state.pending_loader_upgrade = false;
    true
}

/// 读取当前磁盘 runtime 实际部署的版本（优先 runtime-meta.json，回退内置版本）
pub fn read_runtime_version(plugin_root: &Path) -> String {
    let meta_path = plugin_root.join("runtime").join("runtime-meta.json");
    if let Ok(raw) = fs::read_to_string(meta_path) {
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) {
            if let Some(ver) = val.get("version").and_then(|v| v.as_str()) {
                let trimmed = ver.trim();
                if !trimmed.is_empty() {
                    return trimmed.to_string();
                }
            }
        }
    }
    DEFAULT_VERSION.to_string()
}

fn rename_with_retry(from: &Path, to: &Path) -> std::io::Result<()> {
    let mut last_err = None;
    for attempt in 0..10 {
        match fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(err) => {
                last_err = Some(err);
                if attempt < 9 {
                    std::thread::sleep(std::time::Duration::from_millis(120));
                }
            }
        }
    }
    Err(last_err.unwrap())
}

fn copy_dir_recursive(src: &Path, dst: &Path) -> io::Result<()> {
    fs::create_dir_all(dst)?;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let ty = entry.file_type()?;
        let dst_path = dst.join(entry.file_name());
        if ty.is_dir() {
            copy_dir_recursive(&entry.path(), &dst_path)?;
        } else {
            fs::copy(entry.path(), &dst_path)?;
        }
    }
    Ok(())
}

/// 原子解压 runtime zip 到 staging/ -> 校验核心入口 -> 旧 runtime/ 移入 backup/ -> 切换 staging/ 为 runtime/
pub fn extract_runtime_zip_atomic(zip_bytes: &[u8], plugin_root: &Path) -> Result<()> {
    let reader = io::Cursor::new(zip_bytes);
    let mut archive = ZipArchive::new(reader).context("打开 runtime zip 失败")?;

    let staging_dir = plugin_root.join("staging");
    let runtime_dir = plugin_root.join("runtime");
    let backup_dir = plugin_root.join("backup");

    if staging_dir.exists() {
        fs::remove_dir_all(&staging_dir)?;
    }
    fs::create_dir_all(&staging_dir)?;

    for i in 0..archive.len() {
        let mut file = archive.by_index(i)?;
        let Some(rel_path) = file.enclosed_name().map(|p| p.to_path_buf()) else {
            bail!("检测到非法 ZIP 路径穿越条目");
        };
        let out_path = staging_dir.join(&rel_path);
        if file.is_dir() {
            fs::create_dir_all(&out_path)?;
        } else {
            if let Some(parent) = out_path.parent() {
                fs::create_dir_all(parent)?;
            }
            let mut out_file = fs::File::create(&out_path)?;
            io::copy(&mut file, &mut out_file)?;
        }
    }

    if !staging_dir.join("geminiChatAvatar.js").exists()
        || !staging_dir.join("sidecar-panel.html").exists()
    {
        let _ = fs::remove_dir_all(&staging_dir);
        bail!("runtime zip 缺少 geminiChatAvatar.js 或 sidecar-panel.html");
    }

    if runtime_dir.exists() {
        if backup_dir.exists() {
            let _ = fs::remove_dir_all(&backup_dir);
        }
        if rename_with_retry(&runtime_dir, &backup_dir).is_err() {
            copy_dir_recursive(&runtime_dir, &backup_dir).context("备份旧 runtime 目录失败")?;
        }
    }
    if rename_with_retry(&staging_dir, &runtime_dir).is_err() {
        copy_dir_recursive(&staging_dir, &runtime_dir).context("切换新 runtime 目录失败")?;
        let _ = fs::remove_dir_all(&staging_dir);
    }

    // 同步插件页图标至 assets/logo.jpg（使用 Gemini 默认头像），并清理旧版 logo.png
    let icon_src = runtime_dir.join("assets").join("DefaultAvatar_Gemini.jpg");
    if icon_src.exists() {
        let plugin_assets = plugin_root.join("assets");
        fs::create_dir_all(&plugin_assets)?;
        let _ = fs::copy(&icon_src, plugin_assets.join("logo.jpg"));
        let legacy_logo = plugin_assets.join("logo.png");
        if legacy_logo.exists() {
            let _ = fs::remove_file(legacy_logo);
        }
    }

    Ok(())
}

/// 首次安装时创建历史会话基线（若已存在 session-names.json 则原样保留）
pub fn ensure_session_baseline_at(session_file: &Path, conv_dir: &Path) -> Result<()> {
    if session_file.exists() {
        return Ok(());
    }
    let mut legacy_ids = BTreeSet::new();
    if conv_dir.exists() {
        if let Ok(entries) = fs::read_dir(conv_dir) {
            for entry in entries.flatten() {
                let p = entry.path();
                if let Some(ext) = p.extension().and_then(|s| s.to_str()) {
                    if ext.eq_ignore_ascii_case("db") || ext.eq_ignore_ascii_case("pb") {
                        if let Some(stem) = p.file_stem().and_then(|s| s.to_str()) {
                            if stem.len() == 36 && stem.chars().filter(|c| *c == '-').count() == 4 {
                                legacy_ids.insert(stem.to_ascii_lowercase());
                            }
                        }
                    }
                }
            }
        }
    }
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    if let Some(parent) = session_file.parent() {
        fs::create_dir_all(parent)?;
    }
    let initial = serde_json::json!({
        "schemaVersion": 1,
        "installedAt": now_ms,
        "legacyConvIds": legacy_ids.into_iter().collect::<Vec<String>>(),
        "sessions": {}
    });
    fs::write(session_file, serde_json::to_string_pretty(&initial)?)?;
    Ok(())
}

pub fn ensure_session_baseline() -> Result<()> {
    let session_file = session_names_path()?;
    let conv_dir = conversations_dir()?;
    ensure_session_baseline_at(&session_file, &conv_dir)
}

/// 写入严格符合 Antigravity 插件规范的 plugin.json、hooks.json 与 sidecars/avatar_panel/sidecar.json
pub fn write_plugin_manifests(plugin_root: &Path, version: &str) -> Result<()> {
    fs::create_dir_all(plugin_root)?;

    let plugin_json = serde_json::json!({
        "name": PLUGIN_ID,
        "displayName": "对话头像 (GeminiChat Avatar)",
        "description": "Antigravity 2.0 对话流两栏式圆形头像、按模型单独配置、会话名字固化、Sidecar 面板与自动更新插件",
        "version": version,
        "logo": "assets/logo.jpg",
        "homepage": REPO_URL,
        "repository": {
            "type": "git",
            "url": format!("{REPO_URL}.git")
        }
    });
    fs::write(
        plugin_root.join("plugin.json"),
        serde_json::to_string_pretty(&plugin_json)?,
    )?;

    let hook_cmd = if cfg!(windows) {
        ".\\bin\\ag-geminichat-avatar.exe hook session-start"
    } else {
        "./bin/ag-geminichat-avatar hook session-start"
    };
    let hooks_json = serde_json::json!({
        "geminichat-avatar-auto-heal": {
            "SessionStart": [
                {
                    "type": "command",
                    "command": hook_cmd,
                    "timeout": 10
                }
            ]
        }
    });
    fs::write(
        plugin_root.join("hooks.json"),
        serde_json::to_string_pretty(&hooks_json)?,
    )?;

    // 注册右侧 Overview -> Plugins 原生 Sidecar 控制面板
    let sidecar_dir = plugin_root.join("sidecars").join("avatar_panel");
    fs::create_dir_all(&sidecar_dir)?;
    let bin_path = plugin_binary_path(plugin_root);
    let sidecar_json = serde_json::json!({
        "command": bin_path.to_string_lossy(),
        "args": ["sidecar"],
        "restart_policy": "always",
        "display_name": "对话头像控制面板",
        "description": "设置对话头像、按模型单独配置、模型名称开关、名字修改与插件更新/卸载",
        "has_web_ui": true,
        "agent_permissions": {
            "allows_user_interactions": false
        },
        "ui_config": {
            "display_name": "对话头像控制面板",
            "views": [
                {
                    "path": "/",
                    "entrypoint": "SIDECAR_UI_ENTRYPOINT_AUX_PANE",
                    "title": "对话头像"
                }
            ]
        }
    });
    fs::write(
        sidecar_dir.join("sidecar.json"),
        serde_json::to_string_pretty(&sidecar_json)?,
    )?;

    Ok(())
}

/// 将当前自身可执行文件部署到 <pluginRoot>/bin/
pub fn install_self_binary(plugin_root: &Path) -> Result<std::path::PathBuf> {
    let dest = plugin_binary_path(plugin_root);
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent)?;
    }
    let current_exe = env::current_exe().context("获取当前可执行文件路径失败")?;
    if current_exe != dest {
        if dest.exists() {
            let old = dest.with_extension("old");
            let _ = fs::remove_file(&old);
            if fs::rename(&dest, &old).is_err() {
                let fallback_old = dest.with_extension(format!("old.{}", std::process::id()));
                let _ = fs::rename(&dest, &fallback_old);
            }
        }
        fs::copy(&current_exe, &dest)
            .with_context(|| format!("复制引擎到 {} 失败", dest.display()))?;
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut perms = fs::metadata(&dest)?.permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&dest, perms)?;
    }

    Ok(dest)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use zip::write::SimpleFileOptions;

    #[test]
    fn reject_zip_slip_path_traversal() {
        let mut buf = Vec::new();
        {
            let mut zw = zip::ZipWriter::new(io::Cursor::new(&mut buf));
            zw.start_file("../evil.txt", SimpleFileOptions::default())
                .unwrap();
            zw.write_all(b"boom").unwrap();
            zw.finish().unwrap();
        }
        let tmp = env::temp_dir().join(format!("geminichat_zipslip_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();
        let res = extract_runtime_zip_atomic(&buf, &tmp);
        assert!(res.is_err());
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn baseline_init_records_legacy_ids_without_overwriting_existing() {
        let tmp = env::temp_dir().join(format!("geminichat_baseline_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let conv_dir = tmp.join("convs");
        fs::create_dir_all(&conv_dir).unwrap();
        let uuid = "11111111-2222-3333-4444-555555555555";
        fs::write(conv_dir.join(format!("{uuid}.db")), b"db").unwrap();

        let session_file = tmp.join("session-names.json");
        ensure_session_baseline_at(&session_file, &conv_dir).unwrap();
        let content1 = fs::read_to_string(&session_file).unwrap();
        assert!(content1.contains(uuid));

        // 已存在时不覆盖
        fs::write(&session_file, r#"{"schemaVersion":1,"installedAt":123,"legacyConvIds":[],"sessions":{}}"#).unwrap();
        ensure_session_baseline_at(&session_file, &conv_dir).unwrap();
        let content2 = fs::read_to_string(&session_file).unwrap();
        assert!(content2.contains(r#""installedAt":123"#));

        let _ = fs::remove_dir_all(&tmp);
    }
}
