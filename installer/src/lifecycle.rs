use crate::asar::AsarReader;
use crate::patcher::{inspect_asar_fast, patch_asar_in_place, sha256_file, write_asar_safely};
use crate::paths::{
    detect_asar_path, gemini_config_dir, is_safe_plugin_dir_to_delete, plugin_root,
    spawn_detached_executable, PLUGIN_ID,
};
use crate::plugin::{clear_pending_update_fields, read_state, write_state};
use anyhow::{Context, Result};
use std::fs;
use std::io::{self, Read};
use std::path::Path;
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant, SystemTime};

#[cfg(target_os = "windows")]
use crate::paths::CREATE_NO_WINDOW;
#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

/// 校验插件是否真实有效安装且未被用户禁用
pub fn is_plugin_legitimately_installed_in(root: &Path, config_dir: &Path) -> bool {
    if !root.join("plugin.json").exists()
        || !root.join("hooks.json").exists()
        || !root.join("runtime").join("geminiChatAvatar.js").exists()
    {
        return false;
    }

    let cfg_path = config_dir.join("config.json");
    if let Ok(raw) = fs::read_to_string(&cfg_path) {
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) {
            if val
                .get("plugins")
                .and_then(|p| p.get(PLUGIN_ID))
                .and_then(|entry| entry.get("enabled"))
                .and_then(|b| b.as_bool())
                == Some(false)
            {
                return false;
            }
        }
    }
    true
}

pub fn is_plugin_legitimately_installed(root: &Path) -> bool {
    let Ok(cfg_dir) = gemini_config_dir() else {
        return false;
    };
    is_plugin_legitimately_installed_in(root, &cfg_dir)
}

/// SessionStart Hook 兜底自愈：若检测到官方更新覆盖了 app.asar，立即就地重注入
pub fn handle_hook_session_start(explicit_asar: Option<&Path>) -> Result<()> {
    let mut _stdin_buf = String::new();
    let _ = io::stdin().read_to_string(&mut _stdin_buf);

    let Ok(root) = plugin_root() else {
        println!("{{}}");
        return Ok(());
    };
    if !is_plugin_legitimately_installed(&root) {
        println!("{{}}");
        return Ok(());
    }

    let Ok(asar_path) = detect_asar_path(explicit_asar) else {
        println!("{{}}");
        return Ok(());
    };
    if !asar_path.exists() {
        println!("{{}}");
        return Ok(());
    }

    let Ok(info) = inspect_asar_fast(&asar_path) else {
        println!("{{}}");
        return Ok(());
    };
    if info.patched {
        println!("{{}}");
        return Ok(());
    }

    match patch_asar_in_place(&asar_path) {
        Ok(report) => {
            let mut state = read_state(&root);
            state.last_repaired_fingerprint = Some(report.sha256);
            let _ = write_state(&root, &state);

            let notice = serde_json::json!({
                "injectSteps": [
                    {
                        "systemMessage": {
                            "systemMessage": "",
                            "metadata": {
                                "user_markdown": format!(
                                    "> **对话头像插件 (v{}) 已完成自动修复**\n> 检测到 Antigravity 客户端刚刚完成了版本更新，已自动重新注入头像引导层（保留现有头像与配置），**重启 Antigravity 后即可恢复显示**。",
                                    state.version
                                )
                            }
                        }
                    }
                ]
            });
            println!("{notice}");
        }
        Err(_) => {
            println!("{{}}");
        }
    }
    Ok(())
}

/// 官方 quitAndInstall 接力监听：元数据预检 + 流式哈希 + 全树边界稳定性校验，等待新版 app.asar 完整落盘后重注入
pub fn handle_watch_update(
    asar_path: &Path,
    old_hash: &str,
    _pid: Option<u32>,
    timeout_secs: u64,
) -> Result<()> {
    let deadline = Instant::now() + Duration::from_secs(timeout_secs.max(30));
    let mut consecutive_valid = 0u8;
    let mut last_unchanged_meta: Option<(u64, Option<SystemTime>)> = None;
    let mut unchanged_ticks = 0u8;
    let mut prev_valid_hash: Option<String> = None;
    let mut prev_valid_meta: Option<(u64, Option<SystemTime>)> = None;

    while Instant::now() < deadline {
        thread::sleep(Duration::from_millis(500));

        let Ok(meta) = fs::metadata(asar_path) else {
            consecutive_valid = 0;
            prev_valid_hash = None;
            prev_valid_meta = None;
            continue;
        };
        let cur_meta = (meta.len(), meta.modified().ok());

        // 若元数据与上次确认等于 old_hash 时完全一致，跳过读盘；每 10 tick (5s) 做一次兜底流式哈希校验防同秒同长替换
        if last_unchanged_meta == Some(cur_meta) && unchanged_ticks < 10 {
            unchanged_ticks += 1;
            consecutive_valid = 0;
            prev_valid_hash = None;
            prev_valid_meta = None;
            continue;
        }
        unchanged_ticks = 0;

        let Ok(cur_hash) = sha256_file(asar_path) else {
            consecutive_valid = 0;
            prev_valid_hash = None;
            prev_valid_meta = None;
            continue;
        };
        if cur_hash == old_hash {
            last_unchanged_meta = Some(cur_meta);
            consecutive_valid = 0;
            prev_valid_hash = None;
            prev_valid_meta = None;
            continue;
        }
        last_unchanged_meta = None;

        let Ok(mut reader) = AsarReader::open(asar_path) else {
            consecutive_valid = 0;
            prev_valid_hash = None;
            prev_valid_meta = None;
            continue;
        };
        if reader.validate_data_bounds().is_err()
            || !matches!(reader.read_file("dist/main.js"), Ok(Some(_)))
        {
            consecutive_valid = 0;
            prev_valid_hash = None;
            prev_valid_meta = None;
            continue;
        }

        if prev_valid_hash.as_deref() == Some(cur_hash.as_str())
            && prev_valid_meta == Some(cur_meta)
        {
            consecutive_valid += 1;
        } else {
            consecutive_valid = 1;
            prev_valid_hash = Some(cur_hash);
            prev_valid_meta = Some(cur_meta);
        }
        if consecutive_valid < 2 {
            continue;
        }

        if let Ok(info) = inspect_asar_fast(asar_path) {
            if info.patched {
                return Ok(());
            }
        }

        if let Ok(root) = plugin_root() {
            if !is_plugin_legitimately_installed(&root) {
                return Ok(());
            }
        } else {
            return Ok(());
        }

        if let Ok(report) = patch_asar_in_place(asar_path) {
            if let Ok(root) = plugin_root() {
                let mut state = read_state(&root);
                state.last_repaired_fingerprint = Some(report.sha256);
                let _ = write_state(&root, &state);
            }
            return Ok(());
        }
    }

    Ok(())
}

pub fn is_pid_alive(pid: u32) -> bool {
    #[cfg(windows)]
    {
        if let Ok(out) = Command::new("tasklist")
            .args(["/FI", &format!("PID eq {pid}"), "/NH"])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
        {
            let text = String::from_utf8_lossy(&out.stdout);
            return text.contains(&pid.to_string());
        }
        false
    }
    #[cfg(unix)]
    {
        Command::new("kill")
            .args(["-0", &pid.to_string()])
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
    }
}

/// 重启延迟原子替换：等待旧 Antigravity 退出释放锁 -> 替换 staged app.asar 与新二进制 -> 重新拉起 Antigravity
pub fn handle_deferred_swap(
    target_asar: &Path,
    staged_asar: Option<&Path>,
    new_bin: Option<&Path>,
    bin_target: Option<&Path>,
    repair_after_bin_swap: bool,
    relaunch_exe: &Path,
    pid: Option<u32>,
) -> Result<()> {
    if let Some(p) = pid {
        let wait_deadline = Instant::now() + Duration::from_secs(15);
        while Instant::now() < wait_deadline && is_pid_alive(p) {
            thread::sleep(Duration::from_millis(250));
        }
    } else {
        thread::sleep(Duration::from_millis(1000));
    }

    if let Some(staged) = staged_asar {
        if staged.exists() {
            let bytes = fs::read(staged)
                .with_context(|| format!("读取 staged ASAR {} 失败", staged.display()))?;
            for attempt in 0..10 {
                if write_asar_safely(target_asar, &bytes).is_ok() {
                    let _ = fs::remove_file(staged);
                    break;
                }
                if attempt < 9 {
                    thread::sleep(Duration::from_millis(350));
                }
            }
        }
    }

    let mut swapped_bin_path = None;
    if let (Some(nb), Some(bt)) = (new_bin, bin_target) {
        if nb.exists() {
            let old_bin = Path::new(&format!("{}.old", bt.display())).to_path_buf();
            let _ = fs::remove_file(&old_bin);
            if bt.exists() {
                let _ = fs::rename(bt, &old_bin);
            }
            if fs::rename(nb, bt).is_ok() {
                swapped_bin_path = Some(bt.to_path_buf());
            }
        }
    }

    if let Some(bin) = swapped_bin_path {
        let mut cmd = Command::new(&bin);
        if repair_after_bin_swap {
            cmd.args([
                "repair",
                "--asar",
                &target_asar.to_string_lossy(),
                "--json",
            ]);
        } else {
            // 新版二进制接力刷新插件清单，避免旧进程遗留过时 metadata
            cmd.args(["sync-metadata", "--json"]);
        }
        cmd.stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        #[cfg(target_os = "windows")]
        cmd.creation_flags(CREATE_NO_WINDOW);
        let _ = cmd.status();
    }

    // 必须在上述新二进制 repair/sync-metadata 完成后再重读并清理待重启标记，防止回写旧 loader_version
    if let Ok(root) = plugin_root() {
        let mut state = read_state(&root);
        if clear_pending_update_fields(&mut state) {
            let _ = write_state(&root, &state);
        }
    }

    if relaunch_exe.exists() {
        let _ = spawn_detached_executable(relaunch_exe);
    }
    Ok(())
}

/// 等待指定 PID（例如 Sidecar 进程）退出后清理自身残留插件目录
pub fn handle_cleanup_after_pid(dir: &Path, pid: u32) -> Result<()> {
    if !is_safe_plugin_dir_to_delete(dir) {
        return Ok(());
    }
    let deadline = Instant::now() + Duration::from_secs(30 * 60);
    while Instant::now() < deadline && is_pid_alive(pid) {
        thread::sleep(Duration::from_secs(1));
    }
    for _ in 0..5 {
        if !dir.exists() || fs::remove_dir_all(dir).is_ok() {
            break;
        }
        thread::sleep(Duration::from_millis(400));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plugin_legitimacy_checks_reject_residual_and_disabled() {
        let base = std::env::temp_dir().join(format!("geminichat_legit_{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let cfg_dir = base.join("cfg");
        let root = cfg_dir.join("plugins").join(PLUGIN_ID);
        fs::create_dir_all(root.join("bin")).unwrap();
        fs::write(root.join("bin").join("ag-geminichat-avatar.exe"), b"exe").unwrap();

        assert!(!is_plugin_legitimately_installed_in(&root, &cfg_dir));

        fs::create_dir_all(root.join("runtime")).unwrap();
        fs::write(root.join("plugin.json"), b"{}").unwrap();
        fs::write(root.join("hooks.json"), b"{}").unwrap();
        fs::write(root.join("runtime").join("geminiChatAvatar.js"), b"").unwrap();
        assert!(is_plugin_legitimately_installed_in(&root, &cfg_dir));

        fs::write(
            cfg_dir.join("config.json"),
            format!(r#"{{"plugins":{{"{PLUGIN_ID}":{{"enabled":false}}}}}}"#),
        )
        .unwrap();
        assert!(!is_plugin_legitimately_installed_in(&root, &cfg_dir));

        let _ = fs::remove_dir_all(&base);
    }
}
