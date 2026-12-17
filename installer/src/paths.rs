use anyhow::{bail, Context, Result};
use std::env;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const DETACHED_PROCESS: u32 = 0x0000_0008;
#[cfg(target_os = "windows")]
const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
#[cfg(target_os = "windows")]
pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;

pub const PLUGIN_ID: &str = "antigravity-geminichat-avatar";

pub fn binary_file_name() -> &'static str {
    if cfg!(windows) {
        "ag-geminichat-avatar.exe"
    } else {
        "ag-geminichat-avatar"
    }
}

pub fn current_platform_key() -> &'static str {
    #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
    return "win32-x64";
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    return "darwin-arm64";
    #[cfg(all(target_os = "macos", target_arch = "x86_64"))]
    return "darwin-x64";
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    return "linux-x64";
    #[cfg(not(any(
        all(target_os = "windows", target_arch = "x86_64"),
        all(target_os = "macos", target_arch = "aarch64"),
        all(target_os = "macos", target_arch = "x86_64"),
        all(target_os = "linux", target_arch = "x86_64"),
    )))]
    return "unknown";
}

pub fn gemini_config_dir() -> Result<PathBuf> {
    if let Ok(v) = env::var("AG_GEMINICHAT_CONFIG_DIR") {
        let trimmed = v.trim();
        if !trimmed.is_empty() {
            return Ok(PathBuf::from(trimmed));
        }
    }
    let home = dirs::home_dir().context("无法解析用户主目录")?;
    Ok(home.join(".gemini").join("config"))
}

pub fn plugin_root() -> Result<PathBuf> {
    if let Ok(v) = env::var("AG_GEMINICHAT_PLUGIN_ROOT") {
        let trimmed = v.trim();
        if !trimmed.is_empty() {
            return Ok(PathBuf::from(trimmed));
        }
    }
    Ok(gemini_config_dir()?.join("plugins").join(PLUGIN_ID))
}

pub fn plugin_binary_path(root: &Path) -> PathBuf {
    root.join("bin").join(binary_file_name())
}

/// 获取独立用户数据目录（%APPDATA%/Antigravity/geminichat-avatar）
pub fn user_data_dir() -> Result<PathBuf> {
    if let Ok(v) = env::var("AG_GEMINICHAT_USER_DATA_DIR") {
        let trimmed = v.trim();
        if !trimmed.is_empty() {
            return Ok(PathBuf::from(trimmed));
        }
    }
    if let Some(cfg_dir) = dirs::config_dir() {
        return Ok(cfg_dir.join("Antigravity").join("geminichat-avatar"));
    }
    let home = dirs::home_dir().context("无法解析用户主目录")?;
    Ok(home.join(".geminichat-avatar"))
}

pub fn avatar_config_path() -> Result<PathBuf> {
    Ok(user_data_dir()?.join("config.json"))
}

pub fn session_names_path() -> Result<PathBuf> {
    Ok(user_data_dir()?.join("session-names.json"))
}

pub fn avatars_dir() -> Result<PathBuf> {
    Ok(user_data_dir()?.join("avatars"))
}

pub const SHITTIM_PLUGIN_ID: &str = "antigravity-shittim-chest";

pub fn shittim_plugin_root() -> Result<PathBuf> {
    if let Ok(v) = env::var("AG_SHITTIM_PLUGIN_ROOT") {
        let trimmed = v.trim();
        if !trimmed.is_empty() {
            return Ok(PathBuf::from(trimmed));
        }
    }
    Ok(gemini_config_dir()?.join("plugins").join(SHITTIM_PLUGIN_ID))
}

pub fn shittim_config_path() -> Result<PathBuf> {
    if let Ok(v) = env::var("AG_SHITTIM_USER_DATA_DIR") {
        let trimmed = v.trim();
        if !trimmed.is_empty() {
            return Ok(PathBuf::from(trimmed).join("shittim-config.json"));
        }
    }
    if let Some(parent) = user_data_dir()?.parent() {
        return Ok(parent.join("shittim-config.json"));
    }
    if let Some(cfg_dir) = dirs::config_dir() {
        return Ok(cfg_dir.join("Antigravity").join("shittim-config.json"));
    }
    let home = dirs::home_dir().context("无法解析用户主目录")?;
    Ok(home.join(".shittim-config.json"))
}

pub fn conversations_dir() -> Result<PathBuf> {
    if let Ok(v) = env::var("AG_GEMINICHAT_CONVERSATIONS_DIR") {
        let trimmed = v.trim();
        if !trimmed.is_empty() {
            return Ok(PathBuf::from(trimmed));
        }
    }
    let home = dirs::home_dir().context("无法解析用户主目录")?;
    Ok(home.join(".gemini").join("antigravity").join("conversations"))
}

/// 卸载路径硬校验：仅允许删除本插件专属目录，绝不误删父级 plugins/ 或其他插件目录
pub fn is_safe_plugin_dir_to_delete(dir: &Path) -> bool {
    let Some(name) = dir.file_name().and_then(|s| s.to_str()) else {
        return false;
    };
    if name.eq_ignore_ascii_case("plugins") || name.eq_ignore_ascii_case("config") {
        return false;
    }
    if name == PLUGIN_ID {
        return true;
    }
    if let Ok(env_root) = env::var("AG_GEMINICHAT_PLUGIN_ROOT") {
        let trimmed = env_root.trim();
        if !trimmed.is_empty() && Path::new(trimmed) == dir {
            return true;
        }
    }
    false
}

/// 用户数据目录删除守卫：仅允许删除 geminichat-avatar 专属数据目录
pub fn is_safe_user_data_dir_to_delete(dir: &Path) -> bool {
    let Some(name) = dir.file_name().and_then(|s| s.to_str()) else {
        return false;
    };
    if name.eq_ignore_ascii_case("Antigravity") || name.eq_ignore_ascii_case("Roaming") {
        return false;
    }
    if name == "geminichat-avatar" || name == ".geminichat-avatar" {
        return true;
    }
    if let Ok(env_dir) = env::var("AG_GEMINICHAT_USER_DATA_DIR") {
        let trimmed = env_dir.trim();
        if !trimmed.is_empty() && Path::new(trimmed) == dir {
            return true;
        }
    }
    false
}

/// 跨平台探测 Antigravity app.asar 路径（支持 --asar 与环境变量覆盖）
pub fn detect_asar_path(explicit: Option<&Path>) -> Result<PathBuf> {
    if let Some(p) = explicit {
        return Ok(p.to_path_buf());
    }
    if let Ok(v) = env::var("AG_GEMINICHAT_ASAR_PATH") {
        let trimmed = v.trim();
        if !trimmed.is_empty() {
            return Ok(PathBuf::from(trimmed));
        }
    }

    let mut candidates = Vec::new();

    #[cfg(target_os = "windows")]
    {
        if let Some(local_app) = dirs::data_local_dir() {
            candidates.push(
                local_app
                    .join("Programs")
                    .join("antigravity")
                    .join("resources")
                    .join("app.asar"),
            );
            candidates.push(
                local_app
                    .join("Programs")
                    .join("Antigravity")
                    .join("resources")
                    .join("app.asar"),
            );
        }
        if let Ok(pf) = env::var("ProgramFiles") {
            candidates.push(
                PathBuf::from(pf)
                    .join("Antigravity")
                    .join("resources")
                    .join("app.asar"),
            );
        }
    }

    #[cfg(target_os = "macos")]
    {
        candidates.push(PathBuf::from(
            "/Applications/Antigravity.app/Contents/Resources/app.asar",
        ));
        if let Some(home) = dirs::home_dir() {
            candidates.push(home.join("Applications/Antigravity.app/Contents/Resources/app.asar"));
        }
    }

    #[cfg(target_os = "linux")]
    {
        candidates.push(PathBuf::from("/opt/Antigravity/resources/app.asar"));
        candidates.push(PathBuf::from("/usr/lib/antigravity/resources/app.asar"));
        candidates.push(PathBuf::from("/usr/share/antigravity/resources/app.asar"));
        if let Some(home) = dirs::home_dir() {
            candidates.push(home.join(".local/share/antigravity/resources/app.asar"));
        }
    }

    for cand in &candidates {
        if cand.exists() {
            return Ok(cand.clone());
        }
    }

    if let Some(first) = candidates.into_iter().next() {
        return Ok(first);
    }
    bail!("未能探测到 Antigravity 的 app.asar 路径，请使用 --asar 显式指定")
}

/// 根据 app.asar 路径反推 Antigravity 主程序可执行文件
pub fn detect_antigravity_executable(asar_path: &Path) -> Option<PathBuf> {
    let resources_dir = asar_path.parent()?;
    let app_root = resources_dir.parent()?;

    #[cfg(target_os = "windows")]
    {
        let exe = app_root.join("Antigravity.exe");
        if exe.exists() {
            return Some(exe);
        }
    }

    #[cfg(target_os = "macos")]
    {
        let exe = app_root.join("MacOS").join("Antigravity");
        if exe.exists() {
            return Some(exe);
        }
    }

    #[cfg(target_os = "linux")]
    {
        let exe = app_root.join("antigravity");
        if exe.exists() {
            return Some(exe);
        }
    }

    None
}

/// 以完全脱离当前控制台的方式启动外部可执行文件
pub fn spawn_detached_executable(exe: &Path) -> Result<()> {
    #[cfg(target_os = "windows")]
    {
        Command::new(exe)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP)
            .spawn()
            .with_context(|| format!("启动 {} 失败", exe.display()))?;
        return Ok(());
    }

    #[cfg(target_os = "macos")]
    {
        if let Some(app_bundle) = exe
            .parent()
            .and_then(|p| p.parent())
            .and_then(|p| p.parent())
        {
            if app_bundle.extension().and_then(|s| s.to_str()) == Some("app") {
                Command::new("open")
                    .arg(app_bundle)
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .spawn()
                    .with_context(|| format!("启动 {} 失败", app_bundle.display()))?;
                return Ok(());
            }
        }
        Command::new(exe)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .with_context(|| format!("启动 {} 失败", exe.display()))?;
        return Ok(());
    }

    #[cfg(target_os = "linux")]
    {
        Command::new(exe)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .with_context(|| format!("启动 {} 失败", exe.display()))?;
        return Ok(());
    }
}

/// 重启 Antigravity 客户端
pub fn relaunch_antigravity<F: Fn(&str)>(asar_path: &Path, log: F) -> Result<bool> {
    let Some(exe) = detect_antigravity_executable(asar_path) else {
        log("[提示] 未找到 Antigravity 主程序，请手动重启 Antigravity 生效。");
        return Ok(false);
    };

    #[cfg(target_os = "windows")]
    {
        log("[重启] 正在关闭运行中的 Antigravity 窗口...");
        let _ = Command::new("taskkill")
            .args(["/IM", "Antigravity.exe", "/T", "/F"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .status();
        std::thread::sleep(std::time::Duration::from_millis(800));
        log(&format!("[重启] 正在后台独立启动 {}", exe.display()));
        spawn_detached_executable(&exe)?;
        return Ok(true);
    }

    #[cfg(target_os = "macos")]
    {
        log("[重启] 正在重启 Antigravity.app...");
        let _ = Command::new("pkill")
            .args(["-x", "Antigravity"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
        std::thread::sleep(std::time::Duration::from_millis(800));
        spawn_detached_executable(&exe)?;
        return Ok(true);
    }

    #[cfg(target_os = "linux")]
    {
        log("[重启] 正在重启 Antigravity...");
        let _ = Command::new("pkill")
            .args(["-x", "antigravity"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
        std::thread::sleep(std::time::Duration::from_millis(800));
        spawn_detached_executable(&exe)?;
        return Ok(true);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn delete_guard_blocks_parent_and_other_plugins() {
        let plugins_dir = PathBuf::from("test-home")
            .join(".gemini")
            .join("config")
            .join("plugins");
        assert!(is_safe_plugin_dir_to_delete(
            &plugins_dir.join("antigravity-geminichat-avatar")
        ));
        assert!(!is_safe_plugin_dir_to_delete(&plugins_dir));
        assert!(!is_safe_plugin_dir_to_delete(
            &plugins_dir.join("antigravity-shittim-chest")
        ));
        assert!(!is_safe_plugin_dir_to_delete(
            &plugins_dir.join("antigravity-effort-slider")
        ));

        let antigravity_dir = PathBuf::from("test-home")
            .join("AppData")
            .join("Roaming")
            .join("Antigravity");
        assert!(is_safe_user_data_dir_to_delete(
            &antigravity_dir.join("geminichat-avatar")
        ));
        assert!(!is_safe_user_data_dir_to_delete(&antigravity_dir));
    }
}
