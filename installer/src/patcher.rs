use crate::asar::{AsarArchive, AsarReader};
use anyhow::{bail, Context, Result};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File};
use std::io::Read;
use std::path::Path;

pub const LOADER_VERSION: u32 = 2;

const HOOK_START: &str = "// === GEMINICHAT AVATAR PATCH START ===";
const HOOK_END: &str = "// === GEMINICHAT AVATAR PATCH END ===";
const HOOK_BLOCK: &str = "// === GEMINICHAT AVATAR PATCH START ===\ntry { require(\"./geminiChatAvatar.js\").attachGeminiChatAvatar(); } catch (err) { console.warn(\"[GeminiChatAvatar] attach failed:\", err); }\n// === GEMINICHAT AVATAR PATCH END ===\n";

const LOADER_START_MARKER: &str = "/* __AG_GEMINICHAT_AVATAR_LOADER_START__ */";

/// 编译期直接内嵌标准引导垫片源码
const LOADER_SHIM_TEMPLATE: &str = include_str!("../../src/loader-shim.js");

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AsarInspection {
    pub exists: bool,
    pub patched: bool,
    pub loader_version: Option<u32>,
    pub app_version: Option<String>,
    pub sha256: Option<String>,
    pub has_shittim_chest: bool,
    pub has_effort_slider: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchReport {
    pub patched_files: Vec<String>,
    pub write_mode: String,
    pub sha256: String,
}

pub fn sha256_bytes(data: &[u8]) -> String {
    hex::encode(Sha256::digest(data))
}

/// 64KB 固定缓冲流式计算文件 SHA256，避免整包读入上百 MB app.asar
pub fn sha256_file(path: &Path) -> Result<String> {
    let mut file = File::open(path).with_context(|| format!("读取 {} 失败", path.display()))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file
            .read(&mut buf)
            .with_context(|| format!("流式读取 {} 失败", path.display()))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}

/// 在 dist/main.js 末尾幂等挂载或精确移除本插件 hook，绝不触碰其他插件代码
pub fn transform_main_js(main_js: &str, attach: bool) -> String {
    let mut stripped = main_js.to_string();
    if let (Some(start_idx), Some(end_idx)) = (stripped.find(HOOK_START), stripped.find(HOOK_END)) {
        if end_idx >= start_idx {
            let after_end = end_idx + HOOK_END.len();
            let trim_end = if stripped.as_bytes().get(after_end) == Some(&b'\n') {
                after_end + 1
            } else {
                after_end
            };
            let mut next = String::with_capacity(stripped.len());
            next.push_str(&stripped[..start_idx]);
            next.push_str(&stripped[trim_end..]);
            stripped = next;
        }
    }
    if !attach {
        return stripped;
    }
    if stripped.ends_with('\n') {
        format!("{stripped}{HOOK_BLOCK}")
    } else {
        format!("{stripped}\n{HOOK_BLOCK}")
    }
}

fn inspect_asar_with_hash(asar_path: &Path, compute_sha256: bool) -> Result<AsarInspection> {
    if !asar_path.exists() {
        return Ok(AsarInspection {
            exists: false,
            patched: false,
            loader_version: None,
            app_version: None,
            sha256: None,
            has_shittim_chest: false,
            has_effort_slider: false,
        });
    }
    let mut reader = AsarReader::open(asar_path)?;
    let sha256 = if compute_sha256 {
        Some(sha256_file(asar_path)?)
    } else {
        None
    };

    let app_version = reader
        .read_file("package.json")?
        .and_then(|b| serde_json::from_slice::<serde_json::Value>(&b).ok())
        .and_then(|v| {
            v.get("version")
                .and_then(|s| s.as_str())
                .map(|s| s.to_string())
        });

    let main_js = reader.read_file("dist/main.js")?.unwrap_or_default();
    let main_str = String::from_utf8_lossy(&main_js);
    let has_main_hook = main_str.contains(HOOK_START) && main_str.contains(HOOK_END);
    let has_effort_slider = main_str.contains("__AG_CODEX_EFFORT_SLIDER_MAIN_START__");

    let overlay = reader
        .read_file("dist/loadingOverlay.js")?
        .unwrap_or_default();
    let has_shittim_chest =
        String::from_utf8_lossy(&overlay).contains("__AG_SHITTIM_CHEST_LOADER_START__");

    let avatar_shim = reader
        .read_file("dist/geminiChatAvatar.js")?
        .unwrap_or_default();
    let avatar_str = String::from_utf8_lossy(&avatar_shim);
    let has_shim = avatar_str.contains(LOADER_START_MARKER);
    let loader_version = if has_shim {
        avatar_str
            .split("__AG_GEMINICHAT_LOADER_VERSION=")
            .nth(1)
            .and_then(|s| s.split("__").next())
            .and_then(|n| n.parse::<u32>().ok())
    } else {
        None
    };

    Ok(AsarInspection {
        exists: true,
        patched: has_main_hook && has_shim,
        loader_version,
        app_version,
        sha256,
        has_shittim_chest,
        has_effort_slider,
    })
}

/// 检查指定 app.asar 的注入与共存状态（含流式 SHA256，供 status 等需要完整摘要的命令使用）
pub fn inspect_asar(asar_path: &Path) -> Result<AsarInspection> {
    inspect_asar_with_hash(asar_path, true)
}

/// 快速检查指定 app.asar 的注入与共存状态（仅读头部与目标小文件，不计算整包 SHA256）
pub fn inspect_asar_fast(asar_path: &Path) -> Result<AsarInspection> {
    inspect_asar_with_hash(asar_path, false)
}

/// 对 ASAR 字节流执行就地增量注入（供单元测试与磁盘写入共用）
pub fn build_patched_asar_bytes(raw: &[u8]) -> Result<(Vec<u8>, Vec<String>)> {
    let archive = AsarArchive::parse(raw)?;
    let orig_main_bytes = archive
        .read_file("dist/main.js")?
        .context("目标 app.asar 缺少 dist/main.js")?;
    let orig_main_text =
        String::from_utf8(orig_main_bytes).context("dist/main.js 不是合法 UTF-8")?;
    let patched_main_text = transform_main_js(&orig_main_text, true);

    let mut replacements = BTreeMap::new();
    replacements.insert("dist/main.js".to_string(), patched_main_text.into_bytes());
    replacements.insert(
        "dist/geminiChatAvatar.js".to_string(),
        LOADER_SHIM_TEMPLATE.as_bytes().to_vec(),
    );

    let new_asar = archive.repack_with_changes(&replacements, &BTreeSet::new())?;
    Ok((
        new_asar,
        vec![
            "dist/main.js".to_string(),
            "dist/geminiChatAvatar.js".to_string(),
        ],
    ))
}

/// 对 ASAR 字节流执行精确卸载还原（仅剥离本插件标记与模块，绝不碰 Shittim Chest / effort-slider 等其他插件）
pub fn build_unpatched_asar_bytes(raw: &[u8]) -> Result<(Vec<u8>, Vec<String>)> {
    let archive = AsarArchive::parse(raw)?;
    let mut replacements = BTreeMap::new();
    let mut deletions = BTreeSet::new();
    let mut restored_files = Vec::new();

    if let Some(main_bytes) = archive.read_file("dist/main.js")? {
        let main_text = String::from_utf8(main_bytes).context("dist/main.js 不是合法 UTF-8")?;
        let clean_text = transform_main_js(&main_text, false);
        if clean_text != main_text {
            replacements.insert("dist/main.js".to_string(), clean_text.into_bytes());
            restored_files.push("dist/main.js".to_string());
        }
    }

    if archive.read_file("dist/geminiChatAvatar.js")?.is_some() {
        deletions.insert("dist/geminiChatAvatar.js".to_string());
        restored_files.push("dist/geminiChatAvatar.js".to_string());
    }

    if replacements.is_empty() && deletions.is_empty() {
        return Ok((raw.to_vec(), restored_files));
    }

    let new_asar = archive.repack_with_changes(&replacements, &deletions)?;
    Ok((new_asar, restored_files))
}

/// 安全写入目标 app.asar（Windows 占用时自动通过 rename 绕过）
pub fn write_asar_safely(target_path: &Path, data: &[u8]) -> Result<String> {
    let parent = target_path.parent().context("目标 ASAR 路径无效")?;
    let file_name = target_path
        .file_name()
        .and_then(|s| s.to_str())
        .context("目标 ASAR 文件名无效")?;
    let temp_new = parent.join(format!("{file_name}.geminichat.new"));
    let locked_old = parent.join(format!("{file_name}.geminichat.locked"));

    fs::write(&temp_new, data)
        .with_context(|| format!("写入临时文件 {} 失败", temp_new.display()))?;

    if fs::copy(&temp_new, target_path).is_ok() {
        let _ = fs::remove_file(&temp_new);
        return Ok("direct".to_string());
    }

    if locked_old.exists() {
        let _ = fs::remove_file(&locked_old);
    }
    if fs::rename(target_path, &locked_old).is_ok() {
        if fs::rename(&temp_new, target_path).is_ok() {
            return Ok("rename-bypass".to_string());
        }
        let _ = fs::rename(&locked_old, target_path);
    }

    let _ = fs::remove_file(&temp_new);
    bail!(
        "写入 {} 失败（文件被进程占用且无法重命名绕过）。请先退出 Antigravity 后重试。",
        target_path.display()
    );
}

/// 就地注入目标 app.asar
pub fn patch_asar_in_place(asar_path: &Path) -> Result<PatchReport> {
    let raw = fs::read(asar_path).with_context(|| format!("读取 {} 失败", asar_path.display()))?;
    let (new_asar, patched_files) = build_patched_asar_bytes(&raw)?;
    let sha256 = sha256_bytes(&new_asar);
    let write_mode = write_asar_safely(asar_path, &new_asar)?;
    Ok(PatchReport {
        patched_files,
        write_mode,
        sha256,
    })
}

/// 生成待重启切换的 staged ASAR 文件（app.asar.geminichat-staged）
pub fn stage_patched_asar(asar_path: &Path) -> Result<std::path::PathBuf> {
    let raw = fs::read(asar_path).with_context(|| format!("读取 {} 失败", asar_path.display()))?;
    let (new_asar, _) = build_patched_asar_bytes(&raw)?;
    let staged_path = Path::new(&format!("{}.geminichat-staged", asar_path.display())).to_path_buf();
    fs::write(&staged_path, &new_asar)
        .with_context(|| format!("写入 staged 文件 {} 失败", staged_path.display()))?;
    Ok(staged_path)
}

/// 就地还原目标 app.asar
pub fn unpatch_asar_in_place(asar_path: &Path) -> Result<Vec<String>> {
    let raw = fs::read(asar_path).with_context(|| format!("读取 {} 失败", asar_path.display()))?;
    let (new_asar, restored_files) = build_unpatched_asar_bytes(&raw)?;
    if !restored_files.is_empty() {
        let _ = write_asar_safely(asar_path, &new_asar)?;
    }
    Ok(restored_files)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::asar::tests::build_test_asar;

    const SAMPLE_MAIN_WITH_SLIDER: &[u8] = b"// antigravity main\n/* __AG_CODEX_EFFORT_SLIDER_MAIN_START__ */\nconsole.log('slider');\n/* __AG_CODEX_EFFORT_SLIDER_MAIN_END__ */\n";
    const SAMPLE_SHITTIM_OVERLAY: &[u8] = b"/* __AG_SHITTIM_CHEST_LOADER_START__ */\nexports.attachLoadingOverlay = () => {};\n";

    #[test]
    fn idempotent_patch_coexistence_and_exact_uninstall() {
        let raw = build_test_asar(&[
            ("package.json", br#"{"version":"2.34.0"}"# as &[u8]),
            ("dist/main.js", SAMPLE_MAIN_WITH_SLIDER),
            ("dist/loadingOverlay.js", SAMPLE_SHITTIM_OVERLAY),
        ]);

        // 1. 首次注入
        let (patched1, files1) = build_patched_asar_bytes(&raw).unwrap();
        assert_eq!(files1.len(), 2);
        let p1_arc = AsarArchive::parse(&patched1).unwrap();
        assert!(p1_arc.read_file("dist/geminiChatAvatar.js").unwrap().is_some());
        assert_eq!(
            p1_arc.read_file("dist/loadingOverlay.js").unwrap().unwrap(),
            SAMPLE_SHITTIM_OVERLAY
        );

        // 2. 二次幂等注入
        let (patched2, _) = build_patched_asar_bytes(&patched1).unwrap();
        let p2_arc = AsarArchive::parse(&patched2).unwrap();
        assert_eq!(
            p2_arc.read_file("dist/main.js").unwrap().unwrap(),
            p1_arc.read_file("dist/main.js").unwrap().unwrap()
        );

        // 3. 精确卸载，保留 effort-slider 与 Shittim Chest
        let (unpatched, restored) = build_unpatched_asar_bytes(&patched2).unwrap();
        assert_eq!(restored.len(), 2);
        let u_arc = AsarArchive::parse(&unpatched).unwrap();
        assert_eq!(
            u_arc.read_file("dist/main.js").unwrap().unwrap(),
            SAMPLE_MAIN_WITH_SLIDER
        );
        assert!(u_arc.read_file("dist/geminiChatAvatar.js").unwrap().is_none());
        assert_eq!(
            u_arc.read_file("dist/loadingOverlay.js").unwrap().unwrap(),
            SAMPLE_SHITTIM_OVERLAY
        );

        // 4. 校验 inspect_asar 与 inspect_asar_fast 字段全等且流式哈希与内存哈希一致
        let tmp = std::env::temp_dir().join(format!("geminichat_inspect_{}.asar", std::process::id()));
        fs::write(&tmp, &patched1).unwrap();
        let full = inspect_asar(&tmp).unwrap();
        let fast = inspect_asar_fast(&tmp).unwrap();
        assert_eq!(full.exists, fast.exists);
        assert_eq!(full.patched, fast.patched);
        assert_eq!(full.loader_version, fast.loader_version);
        assert_eq!(full.app_version, fast.app_version);
        assert_eq!(full.has_shittim_chest, fast.has_shittim_chest);
        assert_eq!(full.has_effort_slider, fast.has_effort_slider);
        assert_eq!(full.sha256.as_deref(), Some(sha256_bytes(&patched1).as_str()));
        assert!(fast.sha256.is_none());
        let _ = fs::remove_file(&tmp);
    }
}
