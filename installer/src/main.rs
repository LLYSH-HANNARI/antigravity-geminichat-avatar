mod asar;
mod lifecycle;
mod models;
mod patcher;
mod paths;
mod plugin;
mod sidecar;
mod updater;

use anyhow::Result;
use clap::{Parser, Subcommand};
use lifecycle::{
    handle_cleanup_after_pid, handle_deferred_swap, handle_hook_session_start, handle_watch_update,
};
use patcher::{inspect_asar, inspect_asar_fast, patch_asar_in_place, unpatch_asar_in_place, LOADER_VERSION};
use paths::{
    detect_asar_path, is_safe_plugin_dir_to_delete, is_safe_user_data_dir_to_delete,
    plugin_binary_path, plugin_root, relaunch_antigravity, user_data_dir,
};
use plugin::{
    clear_pending_update_fields, ensure_session_baseline, extract_runtime_zip_atomic,
    install_self_binary, read_runtime_version, read_state, write_plugin_manifests, write_state,
    DEFAULT_VERSION, EMBEDDED_RUNTIME_ZIP,
};
use serde::Serialize;
use std::env;
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use updater::check_and_apply_update;

#[cfg(target_os = "windows")]
use paths::CREATE_NO_WINDOW;
#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[derive(Parser)]
#[command(
    name = "ag-geminichat-avatar",
    version = DEFAULT_VERSION,
    about = "Antigravity 2.0 对话头像插件安装、Sidecar 服务、自动更新与精确卸载引擎"
)]
struct Cli {
    #[command(subcommand)]
    command: Option<Commands>,
}

#[derive(Subcommand)]
enum Commands {
    /// 部署插件到 ~/.gemini/config/plugins/ 并就地注入 app.asar
    Install {
        #[arg(long)]
        asar: Option<PathBuf>,
        /// 开发者模式：绑定本地仓库目录实现 src/ 热加载
        #[arg(long)]
        dev: Option<PathBuf>,
        /// 安装完成后不自动重启 Antigravity
        #[arg(long)]
        no_relaunch: bool,
        #[arg(long)]
        json: bool,
    },
    /// 精确剥离 app.asar 中的对话头像补丁并卸载插件目录
    Uninstall {
        #[arg(long)]
        asar: Option<PathBuf>,
        #[arg(long)]
        keep_config: bool,
        #[arg(long)]
        json: bool,
    },
    /// 官方更新覆盖 app.asar 后，就地重注入（保留现有头像与配置）
    Repair {
        #[arg(long)]
        asar: Option<PathBuf>,
        #[arg(long)]
        json: bool,
    },
    /// 检查并拉取 GitHub Release 轻量更新包
    Update {
        #[arg(long)]
        background: bool,
        #[arg(long)]
        force: bool,
        #[arg(long)]
        asar: Option<PathBuf>,
        #[arg(long)]
        json: bool,
    },
    /// 修改自动更新与镜像配置
    Config {
        #[arg(long)]
        auto_update: Option<bool>,
        #[arg(long)]
        check_interval_hours: Option<u64>,
        #[arg(long)]
        mirror: Option<String>,
        #[arg(long)]
        clear_pending_update: bool,
        #[arg(long)]
        json: bool,
    },
    /// 使用当前引擎重新同步 plugin.json / hooks.json / sidecar.json（供自更新接力调用）
    SyncMetadata {
        #[arg(long)]
        version: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// 查看当前插件、ASAR 与共存状态
    Status {
        #[arg(long)]
        asar: Option<PathBuf>,
        #[arg(long)]
        json: bool,
    },
    /// 供 Antigravity hooks.json 调用的生命周期钩子
    Hook {
        #[arg(value_name = "EVENT")]
        event: String,
        #[arg(long)]
        asar: Option<PathBuf>,
    },
    /// 官方 quitAndInstall 更新接力监听守护
    WatchUpdate {
        #[arg(long)]
        asar: PathBuf,
        #[arg(long)]
        old_hash: String,
        #[arg(long)]
        pid: Option<u32>,
        #[arg(long, default_value_t = 180)]
        timeout: u64,
    },
    /// 重启时原子切换 staged app.asar 与新引擎二进制
    DeferredSwap {
        #[arg(long)]
        target: PathBuf,
        #[arg(long)]
        staged: Option<PathBuf>,
        #[arg(long)]
        new_bin: Option<PathBuf>,
        #[arg(long)]
        bin_target: Option<PathBuf>,
        #[arg(long)]
        repair_after_bin_swap: bool,
        #[arg(long)]
        relaunch: PathBuf,
        #[arg(long)]
        pid: Option<u32>,
    },
    /// 等待指定 PID 退出后清理插件目录（供 Sidecar 卸载后自清理使用）
    CleanupAfterPid {
        #[arg(long)]
        dir: PathBuf,
        #[arg(long)]
        pid: u32,
    },
    /// 启动右侧 Overview -> Plugins Sidecar 控制面板本地 HTTP 服务
    Sidecar {
        #[arg(long)]
        port: Option<u16>,
        #[arg(long)]
        token: Option<String>,
    },
    /// 输出引擎与内嵌运行时版本
    Version,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct StatusOutput {
    ok: bool,
    installed: bool,
    plugin_root: String,
    asar_path: String,
    state: plugin::PluginState,
    asar: patcher::AsarInspection,
}

#[cfg(windows)]
fn init_utf8_console() {
    extern "system" {
        fn SetConsoleOutputCP(code_page_id: u32) -> i32;
        fn SetConsoleCP(code_page_id: u32) -> i32;
    }
    unsafe {
        SetConsoleOutputCP(65001);
        SetConsoleCP(65001);
    }
}

#[cfg(not(windows))]
fn init_utf8_console() {}

pub fn run_install<F: Fn(&str)>(
    explicit_asar: Option<&PathBuf>,
    dev_repo: Option<&PathBuf>,
    no_relaunch: bool,
    log: F,
) -> Result<serde_json::Value> {
    let root = plugin_root()?;
    let asar_path = detect_asar_path(explicit_asar.map(|p| p.as_path()))?;
    if !asar_path.exists() {
        anyhow::bail!("未找到 Antigravity app.asar: {}", asar_path.display());
    }

    log(&format!("[1/6] 定位插件目录: {}", root.display()));
    log(&format!("[2/6] 解压内置离线运行时 (v{DEFAULT_VERSION})..."));
    extract_runtime_zip_atomic(EMBEDDED_RUNTIME_ZIP, &root)?;

    log("[3/6] 记录历史会话基线（保障装插件前的旧对话默认保持 Gemini）...");
    let _ = ensure_session_baseline();

    log("[4/6] 部署原生引擎、插件清单与 Sidecar 面板注册...");
    let bin_dest = install_self_binary(&root)?;
    write_plugin_manifests(&root, DEFAULT_VERSION)?;

    let mut state = read_state(&root);
    state.version = DEFAULT_VERSION.to_string();
    state.loader_version = LOADER_VERSION;
    state.pending_update_version = None;
    state.pending_update_notes = None;
    state.pending_loader_upgrade = false;
    state.dev_repo_root = dev_repo.map(|p| {
        let s = fs::canonicalize(p)
            .unwrap_or_else(|_| p.clone())
            .to_string_lossy()
            .to_string();
        s.strip_prefix(r"\\?\").unwrap_or(&s).to_string()
    });

    log(&format!("[5/6] 就地增量注入 Antigravity: {}", asar_path.display()));
    let report = patch_asar_in_place(&asar_path)?;
    state.last_repaired_fingerprint = Some(report.sha256.clone());
    write_state(&root, &state)?;

    log(&format!(
        "[完成] 已注入模块: {} (写入模式: {})",
        report.patched_files.join(", "),
        report.write_mode
    ));

    let mut relaunched = false;
    if !no_relaunch {
        log("[6/6] 正在重启 Antigravity 以应用对话头像插件...");
        relaunched = relaunch_antigravity(&asar_path, &log)?;
    } else {
        log("[6/6] 已按参数跳过自动重启 (--no-relaunch)。");
    }

    Ok(serde_json::json!({
        "ok": true,
        "version": DEFAULT_VERSION,
        "pluginRoot": root,
        "binaryPath": bin_dest,
        "asarPath": asar_path,
        "patchedFiles": report.patched_files,
        "writeMode": report.write_mode,
        "relaunched": relaunched,
        "devRepoRoot": state.dev_repo_root,
    }))
}

pub fn run_uninstall<F: Fn(&str)>(
    explicit_asar: Option<&PathBuf>,
    keep_config: bool,
    log: F,
) -> Result<serde_json::Value> {
    let root = plugin_root()?;
    let asar_path = detect_asar_path(explicit_asar.map(|p| p.as_path()))?;

    let mut restored_files = Vec::new();
    if asar_path.exists() {
        log(&format!("[1/3] 正在从 {} 精确剥离对话头像补丁...", asar_path.display()));
        restored_files = unpatch_asar_in_place(&asar_path)?;
        if restored_files.is_empty() {
            log("[提示] 目标 app.asar 未检测到对话头像补丁，跳过还原。");
        } else {
            log(&format!("[完成] 已精确还原: {}", restored_files.join(", ")));
        }
    }

    let mut self_inside_plugin_dir = false;
    if root.exists() {
        if !is_safe_plugin_dir_to_delete(&root) {
            anyhow::bail!("安全拦截：拒绝删除非本插件专属目录 {}", root.display());
        }
        log(&format!("[2/3] 清理插件目录: {}", root.display()));
        for f in ["hooks.json", "plugin.json", "state.json"] {
            let p = root.join(f);
            if p.exists() {
                let _ = fs::remove_file(&p);
            }
        }
        for sub in ["sidecars", "runtime", "backup", "staging", "assets"] {
            let p = root.join(sub);
            if p.exists() {
                let _ = fs::remove_dir_all(&p);
            }
        }
        if let Ok(cur_exe) = env::current_exe() {
            if cur_exe.starts_with(&root) {
                self_inside_plugin_dir = true;
            }
        }
        if !self_inside_plugin_dir {
            let _ = fs::remove_dir_all(&root);
        }
    }

    if !keep_config {
        if let Ok(data_dir) = user_data_dir() {
            if data_dir.exists() && is_safe_user_data_dir_to_delete(&data_dir) {
                log(&format!("[3/3] 清除用户头像与配置目录: {}", data_dir.display()));
                let _ = fs::remove_dir_all(&data_dir);
            }
        }
    } else {
        log("[3/3] 已按设置保留自定义头像与历史配置 (--keep-config)。");
    }

    Ok(serde_json::json!({
        "ok": true,
        "restoredFiles": restored_files,
        "pluginRoot": root,
        "keepConfig": keep_config,
        "selfInsidePluginDir": self_inside_plugin_dir,
    }))
}

fn schedule_self_cleanup_on_exit(dir: &Path) {
    if !is_safe_plugin_dir_to_delete(dir) {
        return;
    }
    #[cfg(target_os = "windows")]
    {
        let dir_str = dir.to_string_lossy().replace('"', "");
        let cmd_str = format!("ping -n 2 127.0.0.1 >nul & rmdir /S /Q \"{dir_str}\"");
        let _ = Command::new("cmd")
            .args(["/C", &cmd_str])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .spawn();
    }
    #[cfg(unix)]
    {
        let dir_str = dir.to_string_lossy().replace('\'', "'\\''");
        let cmd_str = format!("sleep 1; rm -rf '{dir_str}'");
        let _ = Command::new("sh")
            .args(["-c", &cmd_str])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn();
    }
}

fn read_line_trimmed() -> Result<String> {
    let mut buf = String::new();
    let bytes = io::stdin().read_line(&mut buf)?;
    if bytes == 0 {
        return Ok("__EOF__".to_string());
    }
    Ok(buf.trim().to_string())
}

fn pause_for_menu(prompt: &str) {
    println!();
    print!("{prompt}");
    let _ = io::stdout().flush();
    let _ = read_line_trimmed();
}

fn prompt_relaunch_and_return_to_menu(action_label: &str, asar_path: &Path) {
    println!();
    println!("================================================================");
    println!("  [完成] {action_label}已完成！");
    println!("  按 Enter 立即重启 Antigravity 并返回主菜单");
    println!("  （输入 n 回车可暂不重启，直接返回主菜单）");
    println!("================================================================");
    print!("请选择 [Enter 重启 / n 暂不重启]: ");
    let _ = io::stdout().flush();

    let Ok(ans) = read_line_trimmed() else {
        return;
    };
    if ans == "__EOF__" {
        return;
    }

    let lower = ans.to_ascii_lowercase();
    if lower.is_empty() || lower == "y" || lower == "yes" {
        if let Ok(root) = plugin_root() {
            let mut st = read_state(&root);
            if clear_pending_update_fields(&mut st) {
                let _ = write_state(&root, &st);
            }
        }
        match relaunch_antigravity(asar_path, |msg| println!("{msg}")) {
            Ok(true) => println!("[完成] Antigravity 已在后台独立重启，正在返回主菜单..."),
            Ok(false) => println!("[提示] 请手动启动 Antigravity 生效，正在返回主菜单..."),
            Err(err) => eprintln!("[警告] 重启 Antigravity 失败: {err:#}，请手动重启。"),
        }
    } else {
        println!("[提示] 已跳过重启，稍后手动重启 Antigravity 即可生效。正在返回主菜单...");
    }
}

fn run_interactive_wizard() -> Result<()> {
    let root = plugin_root()?;
    let asar_path = detect_asar_path(None)?;
    let mut pending_self_cleanup_dir: Option<PathBuf> = None;

    loop {
        let info = inspect_asar_fast(&asar_path)?;
        let plugin_manifest_exists = root.join("plugin.json").exists();
        let runtime_exists = root.join("runtime").join("geminiChatAvatar.js").exists();
        let is_installed = plugin_manifest_exists && runtime_exists && info.patched;
        let state = read_state(&root);

        println!();
        println!("================================================================");
        println!("   ANTIGRAVITY GEMINICHAT AVATAR // 对话头像插件安装与管理工具");
        println!("   内嵌版本: v{DEFAULT_VERSION} | 架构: 原生 Sidecar + 12h 自动更新 + 双保险自愈");
        println!("================================================================");
        if is_installed {
            println!(
                "[当前状态] 已安装 v{} (Antigravity: {})",
                state.version,
                info.app_version.as_deref().unwrap_or("未知")
            );
            println!("  插件目录: {}", root.display());
            println!(
                "  自动更新: {} (每 {} 小时)",
                if state.auto_update { "已启用" } else { "已关闭" },
                state.check_interval_hours
            );
        } else {
            println!(
                "[当前状态] 未安装 / 未注入 (Antigravity: {})",
                info.app_version.as_deref().unwrap_or("未知")
            );
            println!("  插件目录: {}", root.display());
        }
        if info.has_shittim_chest || info.has_effort_slider {
            println!("  共存检测: 检测到其他已安装补丁，已自动兼容共存");
        }
        println!();
        println!("请选择操作:");
        if is_installed {
            println!("  [1] 重新安装 / 覆盖为 v{DEFAULT_VERSION}");
        } else {
            println!("  [1] 安装对话头像插件 (v{DEFAULT_VERSION})");
        }
        println!("  [2] 仅修复 ASAR 引导层（保留现有头像与配置）");
        println!("  [3] 立即检查 GitHub Release 更新");
        if is_installed || info.patched || plugin_manifest_exists {
            println!("  [4] 卸载对话头像插件并精确还原（不误伤其他插件）");
        } else {
            println!("  [4] 清理残留并还原 Antigravity");
        }
        println!("  [0] 退出");
        println!();
        print!("请输入数字编号 (0-4) 后按 Enter: ");
        io::stdout().flush()?;

        let input = read_line_trimmed()?;
        if input == "__EOF__" {
            break;
        }
        if input.is_empty() {
            println!("[提示] 请输入数字编号 (0-4)，空回车不会触发安装或卸载。");
            continue;
        }

        println!();
        match input.as_str() {
            "1" => match run_install(None, None, true, |msg| println!("{msg}")) {
                Ok(_) => {
                    pending_self_cleanup_dir = None;
                    prompt_relaunch_and_return_to_menu("安装", &asar_path);
                }
                Err(err) => {
                    eprintln!("[错误] 安装失败: {err:#}");
                    pause_for_menu("按 Enter 返回主菜单...");
                }
            },
            "2" => {
                if !runtime_exists {
                    println!("[提示] 尚未部署外置运行时，请先选择 [1] 安装插件。");
                    pause_for_menu("按 Enter 返回主菜单...");
                    continue;
                }
                println!("[修复] 正在就地重注入 {} ...", asar_path.display());
                match patch_asar_in_place(&asar_path) {
                    Ok(report) => {
                        let mut next_state = read_state(&root);
                        next_state.last_repaired_fingerprint = Some(report.sha256.clone());
                        next_state.loader_version = LOADER_VERSION;
                        next_state.pending_loader_upgrade = false;
                        let _ = write_state(&root, &next_state);
                        let _ = write_plugin_manifests(&root, &next_state.version);
                        println!("[完成] 修复成功！注入模块: {}", report.patched_files.join(", "));
                        prompt_relaunch_and_return_to_menu("ASAR 修复", &asar_path);
                    }
                    Err(err) => {
                        eprintln!("[错误] 修复失败: {err:#}");
                        pause_for_menu("按 Enter 返回主菜单...");
                    }
                }
            }
            "3" => {
                if !plugin_manifest_exists {
                    println!("[提示] 请先选择 [1] 安装插件后，再检查更新。");
                    pause_for_menu("按 Enter 返回主菜单...");
                    continue;
                }
                println!("[更新] 正在连接 GitHub Release 检查更新...");
                match check_and_apply_update(false, true, None) {
                    Ok(res) => match res.status.as_str() {
                        "updated" | "updated_staged" => {
                            println!("[完成] 已下载并校验新版本 v{}！", res.version.unwrap_or_default());
                            prompt_relaunch_and_return_to_menu("版本更新", &asar_path);
                        }
                        _ => {
                            println!(
                                "[提示] 当前已是最新版本 (v{})。",
                                res.version.unwrap_or(state.version)
                            );
                            pause_for_menu("按 Enter 返回主菜单...");
                        }
                    },
                    Err(err) => {
                        eprintln!("[错误] 检查更新失败: {err:#}");
                        pause_for_menu("按 Enter 返回主菜单...");
                    }
                }
            }
            "4" => match run_uninstall(None, false, |msg| println!("{msg}")) {
                Ok(val) => {
                    if val.get("selfInsidePluginDir").and_then(|v| v.as_bool()) == Some(true) {
                        pending_self_cleanup_dir = Some(root.clone());
                    }
                    prompt_relaunch_and_return_to_menu("卸载与还原", &asar_path);
                }
                Err(err) => {
                    eprintln!("[错误] 卸载失败: {err:#}");
                    pause_for_menu("按 Enter 返回主菜单...");
                }
            },
            "0" | "q" | "Q" => {
                if let Some(dir) = pending_self_cleanup_dir.take() {
                    schedule_self_cleanup_on_exit(&dir);
                }
                println!("已退出。");
                break;
            }
            _ => {
                println!("[提示] 无效输入 \"{input}\"，请输入 0 到 4 之间的数字。");
            }
        }
    }

    Ok(())
}

fn main() {
    init_utf8_console();
    let cli = Cli::parse();

    let exit_code = match cli.command {
        None => match run_interactive_wizard() {
            Ok(_) => 0,
            Err(err) => {
                eprintln!("\n[错误] {err:#}");
                pause_for_menu("按 Enter 键退出...");
                1
            }
        },
        Some(Commands::Install {
            asar,
            dev,
            no_relaunch,
            json,
        }) => match run_install(asar.as_ref(), dev.as_ref(), no_relaunch, |msg| {
            if !json {
                println!("{msg}");
            }
        }) {
            Ok(val) => {
                if json {
                    println!("{val}");
                }
                0
            }
            Err(err) => {
                if json {
                    println!("{}", serde_json::json!({ "ok": false, "error": format!("{err:#}") }));
                } else {
                    eprintln!("[错误] {err:#}");
                }
                1
            }
        },
        Some(Commands::Uninstall {
            asar,
            keep_config,
            json,
        }) => match run_uninstall(asar.as_ref(), keep_config, |msg| {
            if !json {
                println!("{msg}");
            }
        }) {
            Ok(val) => {
                if json {
                    println!("{val}");
                }
                0
            }
            Err(err) => {
                if json {
                    println!("{}", serde_json::json!({ "ok": false, "error": format!("{err:#}") }));
                } else {
                    eprintln!("[错误] {err:#}");
                }
                1
            }
        },
        Some(Commands::Repair { asar, json }) => (|| -> Result<i32> {
            let root = plugin_root()?;
            let asar_path = detect_asar_path(asar.as_deref())?;
            let report = patch_asar_in_place(&asar_path)?;
            if root.exists() {
                let mut state = read_state(&root);
                state.last_repaired_fingerprint = Some(report.sha256.clone());
                state.loader_version = LOADER_VERSION;
                state.pending_loader_upgrade = false;
                let _ = write_state(&root, &state);
                let _ = write_plugin_manifests(&root, &state.version);
            }
            if json {
                println!(
                    "{}",
                    serde_json::json!({
                        "ok": true,
                        "asarPath": asar_path,
                        "loaderVersion": LOADER_VERSION,
                        "report": report,
                    })
                );
            } else {
                println!("[完成] 修复成功: {}", report.patched_files.join(", "));
            }
            Ok(0)
        })()
        .unwrap_or_else(|err| {
            if json {
                println!("{}", serde_json::json!({ "ok": false, "error": format!("{err:#}") }));
            } else {
                eprintln!("[错误] {err:#}");
            }
            1
        }),
        Some(Commands::Update {
            background,
            force,
            asar,
            json,
        }) => match check_and_apply_update(background, force, asar.as_deref()) {
            Ok(res) => {
                if json {
                    println!("{}", serde_json::to_string(&res).unwrap_or_default());
                } else {
                    println!("[更新状态] {} ({:?})", res.status, res.version);
                }
                0
            }
            Err(err) => {
                if json {
                    println!(
                        "{}",
                        serde_json::json!({ "ok": false, "status": "error", "error": format!("{err:#}") })
                    );
                } else {
                    eprintln!("[更新失败] {err:#}");
                }
                1
            }
        },
        Some(Commands::Config {
            auto_update,
            check_interval_hours,
            mirror,
            clear_pending_update,
            json,
        }) => (|| -> Result<i32> {
            let root = plugin_root()?;
            let mut state = read_state(&root);
            if let Some(v) = auto_update {
                state.auto_update = v;
            }
            if let Some(h) = check_interval_hours {
                state.check_interval_hours = h.max(1);
            }
            if let Some(m) = mirror {
                state.mirror_prefix = m.trim().to_string();
            }
            if clear_pending_update {
                clear_pending_update_fields(&mut state);
            }
            write_state(&root, &state)?;
            if json {
                println!("{}", serde_json::json!({ "ok": true, "state": state }));
            } else {
                println!("[完成] 已更新配置");
            }
            Ok(0)
        })()
        .unwrap_or_else(|err| {
            if json {
                println!("{}", serde_json::json!({ "ok": false, "error": format!("{err:#}") }));
            } else {
                eprintln!("[错误] {err:#}");
            }
            1
        }),
        Some(Commands::SyncMetadata { version, json }) => (|| -> Result<i32> {
            let root = plugin_root()?;
            let ver = version.unwrap_or_else(|| read_runtime_version(&root));
            write_plugin_manifests(&root, &ver)?;
            if json {
                println!("{}", serde_json::json!({ "ok": true, "version": ver }));
            } else {
                println!("[完成] 已同步插件元数据 (v{ver})");
            }
            Ok(0)
        })()
        .unwrap_or_else(|err| {
            if json {
                println!("{}", serde_json::json!({ "ok": false, "error": format!("{err:#}") }));
            } else {
                eprintln!("[错误] {err:#}");
            }
            1
        }),
        Some(Commands::Status { asar, json }) => (|| -> Result<i32> {
            let root = plugin_root()?;
            let asar_path = detect_asar_path(asar.as_deref())?;
            let state = read_state(&root);
            let asar_info = inspect_asar(&asar_path)?;
            let installed = root.join("plugin.json").exists() && plugin_binary_path(&root).exists();
            let out = StatusOutput {
                ok: true,
                installed,
                plugin_root: root.to_string_lossy().to_string(),
                asar_path: asar_path.to_string_lossy().to_string(),
                state,
                asar: asar_info,
            };
            if json {
                println!("{}", serde_json::to_string(&out)?);
            } else {
                println!(
                    "插件已部署: {} | ASAR 已注入: {} | 当前版本: v{} | 其他补丁共存: {}",
                    out.installed,
                    out.asar.patched,
                    out.state.version,
                    if out.asar.has_shittim_chest || out.asar.has_effort_slider {
                        "是"
                    } else {
                        "否"
                    }
                );
            }
            Ok(0)
        })()
        .unwrap_or_else(|err| {
            if json {
                println!("{}", serde_json::json!({ "ok": false, "error": format!("{err:#}") }));
            } else {
                eprintln!("[错误] {err:#}");
            }
            1
        }),
        Some(Commands::Hook { event, asar }) => {
            if event == "session-start" {
                let _ = handle_hook_session_start(asar.as_deref());
            } else {
                println!("{{}}");
            }
            0
        }
        Some(Commands::WatchUpdate {
            asar,
            old_hash,
            pid,
            timeout,
        }) => {
            let _ = handle_watch_update(&asar, &old_hash, pid, timeout);
            0
        }
        Some(Commands::DeferredSwap {
            target,
            staged,
            new_bin,
            bin_target,
            repair_after_bin_swap,
            relaunch,
            pid,
        }) => {
            let _ = handle_deferred_swap(
                &target,
                staged.as_deref(),
                new_bin.as_deref(),
                bin_target.as_deref(),
                repair_after_bin_swap,
                &relaunch,
                pid,
            );
            0
        }
        Some(Commands::CleanupAfterPid { dir, pid }) => {
            let _ = handle_cleanup_after_pid(&dir, pid);
            0
        }
        Some(Commands::Sidecar { port, token }) => {
            if let Err(err) = sidecar::run_sidecar_server(port, token) {
                eprintln!("[sidecar error] {err:#}");
                1
            } else {
                0
            }
        }
        Some(Commands::Version) => {
            println!("ag-geminichat-avatar v{DEFAULT_VERSION} (loaderVersion={LOADER_VERSION})");
            0
        }
    };

    std::process::exit(exit_code);
}
