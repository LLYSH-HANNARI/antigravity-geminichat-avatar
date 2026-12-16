use crate::patcher::{sha256_bytes, stage_patched_asar, LOADER_VERSION};
use crate::paths::{current_platform_key, detect_asar_path, plugin_binary_path, plugin_root};
use crate::plugin::{
    clear_pending_update_fields, extract_runtime_zip_atomic, read_state, write_plugin_manifests,
    write_state, DEFAULT_VERSION, REPO_URL,
};
use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::env;
use std::fs;
use std::io::Read;
use std::path::Path;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const ONE_HOUR_MS: u64 = 60 * 60 * 1000;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssetMeta {
    pub asset: String,
    pub sha256: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseManifest {
    pub version: String,
    pub loader_version: u32,
    #[serde(default)]
    pub release_notes: Option<String>,
    pub runtime: AssetMeta,
    #[serde(default)]
    pub binaries: BTreeMap<String, AssetMeta>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateResult {
    pub ok: bool,
    pub status: String, // "throttled" | "up_to_date" | "updated" | "updated_staged"
    pub version: Option<String>,
    pub notes: Option<String>,
    pub loader_upgrade: bool,
    pub error: Option<String>,
}

pub fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn parse_semver(ver: &str) -> Option<(u64, u64, u64)> {
    let clean = ver.trim().trim_start_matches(['v', 'V']);
    let core = clean.split(['-', '+']).next()?;
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next().unwrap_or("0").parse::<u64>().ok()?;
    let patch = parts.next().unwrap_or("0").parse::<u64>().ok()?;
    Some((major, minor, patch))
}

pub fn is_newer_version(remote: &str, local: &str) -> bool {
    match (parse_semver(remote), parse_semver(local)) {
        (Some(r), Some(l)) => r > l,
        _ => remote.trim() != local.trim() && !remote.trim().is_empty(),
    }
}

pub fn is_throttled(last_check_at: u64, check_interval_hours: u64, now_ms: u64) -> bool {
    if last_check_at == 0 {
        return false;
    }
    let interval_ms = check_interval_hours.max(1).saturating_mul(ONE_HOUR_MS);
    now_ms.saturating_sub(last_check_at) < interval_ms
}

pub fn apply_mirror(mirror_prefix: &str, raw_url: &str) -> String {
    let prefix = mirror_prefix.trim();
    if prefix.is_empty() {
        return raw_url.to_string();
    }
    if prefix.ends_with('/') {
        format!("{prefix}{raw_url}")
    } else {
        format!("{prefix}/{raw_url}")
    }
}

#[cfg(windows)]
fn detect_windows_system_proxy() -> Option<String> {
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let key = hkcu
        .open_subkey("Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings")
        .ok()?;
    let enabled: u32 = key.get_value("ProxyEnable").ok()?;
    if enabled == 0 {
        return None;
    }
    let server: String = key.get_value("ProxyServer").ok()?;
    let trimmed = server.trim();
    if trimmed.is_empty() {
        return None;
    }
    let selected = if trimmed.contains('=') {
        trimmed
            .split(';')
            .find_map(|part| {
                let p = part.trim();
                p.strip_prefix("https=")
                    .or_else(|| p.strip_prefix("http="))
            })
            .unwrap_or("")
            .trim()
    } else {
        trimmed
    };
    if selected.is_empty() {
        None
    } else if selected.contains("://") {
        Some(selected.to_string())
    } else {
        Some(format!("http://{selected}"))
    }
}

#[cfg(not(windows))]
fn detect_windows_system_proxy() -> Option<String> {
    None
}

fn build_http_agent() -> ureq::Agent {
    let mut builder = ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(12))
        .timeout_read(Duration::from_secs(45))
        .user_agent(&format!("ag-geminichat-avatar/{DEFAULT_VERSION}"));

    let env_proxy = env::var("HTTPS_PROXY")
        .or_else(|_| env::var("https_proxy"))
        .or_else(|_| env::var("HTTP_PROXY"))
        .or_else(|_| env::var("http_proxy"))
        .ok()
        .filter(|s| !s.trim().is_empty());

    if let Some(proxy_str) = env_proxy.or_else(detect_windows_system_proxy) {
        if let Ok(proxy) = ureq::Proxy::new(&proxy_str) {
            builder = builder.proxy(proxy);
        }
    }
    builder.build()
}

fn fetch_bytes(agent: &ureq::Agent, url: &str) -> Result<Vec<u8>> {
    let resp = agent
        .get(url)
        .call()
        .with_context(|| format!("请求 {url} 失败"))?;
    let mut buf = Vec::new();
    resp.into_reader()
        .take(64 * 1024 * 1024)
        .read_to_end(&mut buf)?;
    Ok(buf)
}

fn fetch_manifest(agent: &ureq::Agent, mirror_prefix: &str) -> Result<ReleaseManifest> {
    let latest_manifest_url = apply_mirror(
        mirror_prefix,
        &format!("{REPO_URL}/releases/latest/download/manifest.json"),
    );

    if let Ok(bytes) = fetch_bytes(agent, &latest_manifest_url) {
        if let Ok(manifest) = serde_json::from_slice::<ReleaseManifest>(&bytes) {
            return Ok(manifest);
        }
    }

    if mirror_prefix.trim().is_empty() {
        let api_url = "https://api.github.com/repos/LLYSH-HANNARI/antigravity-geminichat-avatar/releases/latest";
        if let Ok(api_bytes) = fetch_bytes(agent, api_url) {
            if let Ok(val) = serde_json::from_slice::<serde_json::Value>(&api_bytes) {
                if let Some(tag) = val.get("tag_name").and_then(|t| t.as_str()) {
                    let tag_manifest_url =
                        format!("{REPO_URL}/releases/download/{tag}/manifest.json");
                    let bytes = fetch_bytes(agent, &tag_manifest_url)?;
                    return serde_json::from_slice::<ReleaseManifest>(&bytes)
                        .context("解析 Release manifest.json 失败");
                }
            }
        }
    }

    bail!("无法获取 GitHub Release manifest.json，请检查网络、系统代理或镜像前缀配置")
}

pub fn check_and_apply_update(
    background: bool,
    force: bool,
    explicit_asar: Option<&Path>,
) -> Result<UpdateResult> {
    let root = plugin_root()?;
    let mut state = read_state(&root);
    let now = now_millis();

    if background
        && !force
        && is_throttled(state.last_check_at, state.check_interval_hours, now)
    {
        return Ok(UpdateResult {
            ok: true,
            status: "throttled".to_string(),
            version: None,
            notes: None,
            loader_upgrade: false,
            error: None,
        });
    }

    let agent = build_http_agent();
    let manifest = fetch_manifest(&agent, &state.mirror_prefix)?;

    state.last_check_at = now;
    if !is_newer_version(&manifest.version, &state.version) {
        // 若当前已是最新版本且无待替换 staged 文件，顺手清理历史残留的 pending 标记
        let local_bin = plugin_binary_path(&root);
        let has_new_bin = Path::new(&format!("{}.new", local_bin.display())).exists();
        let has_staged_asar = detect_asar_path(explicit_asar)
            .ok()
            .map(|p| Path::new(&format!("{}.geminichat-staged", p.display())).exists())
            .unwrap_or(false);
        if !has_new_bin && !has_staged_asar {
            let stale_pending = state
                .pending_update_version
                .as_deref()
                .map(|pv| !is_newer_version(pv, &state.version))
                .unwrap_or(false);
            if stale_pending && !state.pending_loader_upgrade {
                clear_pending_update_fields(&mut state);
            }
        }
        write_state(&root, &state)?;
        return Ok(UpdateResult {
            ok: true,
            status: "up_to_date".to_string(),
            version: Some(state.version.clone()),
            notes: None,
            loader_upgrade: false,
            error: None,
        });
    }

    let tag = if manifest.version.starts_with('v') {
        manifest.version.clone()
    } else {
        format!("v{}", manifest.version)
    };

    let runtime_url = apply_mirror(
        &state.mirror_prefix,
        &format!("{REPO_URL}/releases/download/{tag}/{}", manifest.runtime.asset),
    );
    let runtime_zip = fetch_bytes(&agent, &runtime_url)?;
    let actual_runtime_hash = sha256_bytes(&runtime_zip);
    if !actual_runtime_hash.eq_ignore_ascii_case(&manifest.runtime.sha256) {
        bail!(
            "geminichat-avatar-runtime.zip SHA256 校验失败 (预期 {}, 实际 {})",
            manifest.runtime.sha256,
            actual_runtime_hash
        );
    }

    extract_runtime_zip_atomic(&runtime_zip, &root)?;

    let need_loader_upgrade =
        manifest.loader_version > LOADER_VERSION || manifest.loader_version > state.loader_version;
    let mut has_new_binary = false;
    let platform_key = current_platform_key();
    if let Some(bin_meta) = manifest.binaries.get(platform_key) {
        let local_bin = plugin_binary_path(&root);
        let local_bin_hash = fs::read(&local_bin)
            .map(|b| sha256_bytes(&b))
            .unwrap_or_default();
        if !local_bin_hash.eq_ignore_ascii_case(&bin_meta.sha256) {
            let bin_url = apply_mirror(
                &state.mirror_prefix,
                &format!("{REPO_URL}/releases/download/{tag}/{}", bin_meta.asset),
            );
            let bin_bytes = fetch_bytes(&agent, &bin_url)?;
            let actual_bin_hash = sha256_bytes(&bin_bytes);
            if !actual_bin_hash.eq_ignore_ascii_case(&bin_meta.sha256) {
                bail!("引擎二进制 {} SHA256 校验失败", bin_meta.asset);
            }
            let new_bin_path = Path::new(&format!("{}.new", local_bin.display())).to_path_buf();
            if let Some(p) = new_bin_path.parent() {
                fs::create_dir_all(p)?;
            }
            fs::write(&new_bin_path, &bin_bytes)?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let mut perms = fs::metadata(&new_bin_path)?.permissions();
                perms.set_mode(0o755);
                fs::set_permissions(&new_bin_path, perms)?;
            }
            has_new_binary = true;
        }
    }

    // 关键：仅当未下载新版二进制且确实需要升级 Loader 时，才由当前进程生成 staged ASAR；
    // 若已下载新版二进制（.new），必须留给 deferred-swap 先替换新二进制再由新二进制执行 `--repair-after-bin-swap`，
    // 防止旧进程把旧版 LOADER_SHIM_TEMPLATE 写入 staged ASAR 覆盖新引导器。
    if need_loader_upgrade && !has_new_binary {
        if let Ok(asar_path) = detect_asar_path(explicit_asar) {
            if asar_path.exists() {
                let _ = stage_patched_asar(&asar_path);
            }
        }
    }
    let need_staged_swap = need_loader_upgrade || has_new_binary;

    state.version = manifest.version.clone();
    state.pending_update_version = Some(manifest.version.clone());
    state.pending_update_notes = manifest.release_notes.clone();
    state.pending_loader_upgrade = need_staged_swap;
    write_state(&root, &state)?;
    write_plugin_manifests(&root, &manifest.version)?;

    Ok(UpdateResult {
        ok: true,
        status: if need_staged_swap {
            "updated_staged".to_string()
        } else {
            "updated".to_string()
        },
        version: Some(manifest.version),
        notes: manifest.release_notes,
        loader_upgrade: need_staged_swap,
        error: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn semver_and_throttle_checks() {
        assert!(is_newer_version("2.0.1", "2.0.0"));
        assert!(is_newer_version("v2.1.0", "2.0.9"));
        assert!(!is_newer_version("2.0.0", "2.0.0"));
        assert!(!is_newer_version("1.9.9", "2.0.0"));

        assert!(!is_throttled(0, 12, 1_000_000));
        assert!(is_throttled(1_000_000, 12, 1_000_000 + 11 * ONE_HOUR_MS));
        assert!(!is_throttled(1_000_000, 12, 1_000_000 + 12 * ONE_HOUR_MS));
    }

    #[test]
    fn mirror_url_formatting() {
        assert_eq!(
            apply_mirror("", "https://github.com/a/b"),
            "https://github.com/a/b"
        );
        assert_eq!(
            apply_mirror("https://gh-proxy.com/", "https://github.com/a/b"),
            "https://gh-proxy.com/https://github.com/a/b"
        );
        assert_eq!(
            apply_mirror("https://gh-proxy.com", "https://github.com/a/b"),
            "https://gh-proxy.com/https://github.com/a/b"
        );
    }
}
