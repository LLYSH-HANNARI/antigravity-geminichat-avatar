use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

/// Electron ASAR v3+ 标准 4MB 分块校验大小
const ASAR_BLOCK_SIZE: usize = 4 * 1024 * 1024;
/// ASAR Header JSON 安全体积上限（防止损坏或半写入 Pickle 头触发 OOM）
const MAX_ASAR_HEADER_JSON_BYTES: u64 = 64 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FileIntegrity {
    pub algorithm: String,
    pub hash: String,
    #[serde(rename = "blockSize")]
    pub block_size: usize,
    pub blocks: Vec<String>,
}

/// ASAR 归档头节点（兼容目录、普通文件、unpacked、executable、symlink）
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AsarNode {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub files: Option<BTreeMap<String, AsarNode>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub offset: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unpacked: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub executable: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub link: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub integrity: Option<FileIntegrity>,
}

pub struct AsarArchive<'a> {
    pub raw: &'a [u8],
    pub header: AsarNode,
    pub data_base_offset: usize,
}

/// 计算字节流的 SHA256 与 4MB 块校验信息
pub fn compute_integrity(data: &[u8]) -> FileIntegrity {
    let full_hash = hex::encode(Sha256::digest(data));
    let mut blocks = Vec::new();
    if data.is_empty() {
        blocks.push(full_hash.clone());
    } else {
        for chunk in data.chunks(ASAR_BLOCK_SIZE) {
            blocks.push(hex::encode(Sha256::digest(chunk)));
        }
    }
    FileIntegrity {
        algorithm: "SHA256".to_string(),
        hash: full_hash,
        block_size: ASAR_BLOCK_SIZE,
        blocks,
    }
}

fn read_u32_le(buf: &[u8], offset: usize) -> Result<u32> {
    let slice = buf
        .get(offset..offset + 4)
        .context("ASAR header truncated while reading u32")?;
    Ok(u32::from_le_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

/// 低内存只读 ASAR 解析器：仅读取 16 字节 Pickle 头与 JSON 文件树，按偏移 Seek 精确读取目标小文件
pub struct AsarReader {
    file: File,
    file_len: u64,
    pub header: AsarNode,
    pub data_base_offset: u64,
}

impl AsarReader {
    pub fn open(path: &Path) -> Result<Self> {
        let mut file =
            File::open(path).with_context(|| format!("打开 ASAR {} 失败", path.display()))?;
        let file_len = file
            .metadata()
            .with_context(|| format!("读取 ASAR 元数据 {} 失败", path.display()))?
            .len();
        if file_len < 16 {
            bail!("ASAR 文件过小（{file_len} bytes），不是合法归档");
        }
        let mut prefix = [0u8; 16];
        file.read_exact(&mut prefix)
            .context("读取 ASAR 16 字节头部失败")?;
        let header_payload_size = read_u32_le(&prefix, 4)? as u64;
        let str_len = read_u32_le(&prefix, 12)? as u64;
        if str_len > MAX_ASAR_HEADER_JSON_BYTES {
            bail!("ASAR header 体积超出安全上限：str_len={str_len}");
        }
        let json_end = 16u64
            .checked_add(str_len)
            .context("ASAR header length overflow")?;
        if json_end > file_len {
            bail!("ASAR header 越界：str_len={str_len}, total={file_len}");
        }
        let data_base_offset = 8u64
            .checked_add(header_payload_size)
            .context("ASAR data_base_offset overflow")?;
        if data_base_offset > file_len {
            bail!("ASAR data_base_offset 越界：offset={data_base_offset}, total={file_len}");
        }

        let mut header_bytes = vec![0u8; str_len as usize];
        file.read_exact(&mut header_bytes)
            .context("读取 ASAR header JSON 失败")?;
        let header_str =
            std::str::from_utf8(&header_bytes).context("ASAR header JSON 不是合法 UTF-8")?;
        let header: AsarNode =
            serde_json::from_str(header_str).context("解析 ASAR header JSON 失败")?;

        Ok(Self {
            file,
            file_len,
            header,
            data_base_offset,
        })
    }

    /// 零额外磁盘 I/O 遍历内存文件树，校验全部非 unpacked/非 symlink 节点偏移均不超过 file_len（拦截半截写入）
    pub fn validate_data_bounds(&self) -> Result<()> {
        fn check_node(node: &AsarNode, data_base: u64, file_len: u64, rel: &str) -> Result<()> {
            if let Some(children) = &node.files {
                for (name, child) in children {
                    let child_rel = if rel.is_empty() {
                        name.clone()
                    } else {
                        format!("{rel}/{name}")
                    };
                    check_node(child, data_base, file_len, &child_rel)?;
                }
                return Ok(());
            }
            if node.unpacked == Some(true) || node.link.is_some() {
                return Ok(());
            }
            let Some(offset_str) = node.offset.as_deref() else {
                return Ok(());
            };
            let Some(size) = node.size else {
                return Ok(());
            };
            let rel_offset: u64 = offset_str
                .parse()
                .with_context(|| format!("无效的 ASAR 节点 offset: {rel}={offset_str}"))?;
            let abs_start = data_base
                .checked_add(rel_offset)
                .with_context(|| format!("ASAR 节点 {rel} 起始偏移溢出"))?;
            let abs_end = abs_start
                .checked_add(size)
                .with_context(|| format!("ASAR 节点 {rel} 结束偏移溢出"))?;
            if abs_end > file_len {
                bail!("ASAR 节点 {rel} 数据越界 ({abs_start}..{abs_end} > {file_len})");
            }
            Ok(())
        }
        check_node(&self.header, self.data_base_offset, self.file_len, "")
    }

    /// 按相对路径 Seek 精确读取归档内的单个文件字节
    pub fn read_file(&mut self, rel_path: &str) -> Result<Option<Vec<u8>>> {
        let mut cur = &self.header;
        for part in rel_path.split('/').filter(|p| !p.is_empty()) {
            let Some(children) = &cur.files else {
                return Ok(None);
            };
            let Some(next) = children.get(part) else {
                return Ok(None);
            };
            cur = next;
        }
        if cur.unpacked == Some(true) || cur.link.is_some() {
            return Ok(None);
        }
        let (Some(offset_str), Some(size)) = (&cur.offset, cur.size) else {
            return Ok(None);
        };
        let rel_offset: u64 = offset_str
            .parse()
            .with_context(|| format!("无效的 ASAR 节点 offset: {offset_str}"))?;
        let abs_start = self
            .data_base_offset
            .checked_add(rel_offset)
            .context("ASAR 文件起始偏移溢出")?;
        let abs_end = abs_start
            .checked_add(size)
            .context("ASAR 文件结束偏移溢出")?;
        if abs_end > self.file_len {
            bail!(
                "ASAR 文件节点 {rel_path} 数据越界 ({abs_start}..{abs_end} > {})",
                self.file_len
            );
        }
        let size_usize = usize::try_from(size).context("ASAR 文件大小超出平台地址空间")?;
        self.file.seek(SeekFrom::Start(abs_start))?;
        let mut buf = vec![0u8; size_usize];
        self.file.read_exact(&mut buf)?;
        Ok(Some(buf))
    }
}

fn can_reuse_integrity(fi: &FileIntegrity, file_len: usize) -> bool {
    if fi.algorithm != "SHA256" || fi.hash.is_empty() || fi.block_size == 0 {
        return false;
    }
    let expected_blocks = if file_len == 0 {
        1
    } else {
        file_len.div_ceil(fi.block_size)
    };
    fi.blocks.len() == expected_blocks
}

impl<'a> AsarArchive<'a> {
    /// 解析 ASAR 归档文件（Chromium Pickle 16 字节头 + JSON 树）
    pub fn parse(raw: &'a [u8]) -> Result<Self> {
        if raw.len() < 16 {
            bail!("ASAR 文件过小（{} bytes），不是合法归档", raw.len());
        }
        let header_payload_size = read_u32_le(raw, 4)? as usize;
        let str_len = read_u32_le(raw, 12)? as usize;
        let json_end = 16usize
            .checked_add(str_len)
            .context("ASAR header length overflow")?;
        if json_end > raw.len() {
            bail!("ASAR header 越界：str_len={str_len}, total={}", raw.len());
        }
        let data_base_offset = 8usize
            .checked_add(header_payload_size)
            .context("ASAR data_base_offset overflow")?;
        if data_base_offset > raw.len() {
            bail!(
                "ASAR data_base_offset 越界：offset={data_base_offset}, total={}",
                raw.len()
            );
        }

        let header_str = std::str::from_utf8(&raw[16..json_end])
            .context("ASAR header JSON 不是合法 UTF-8")?;
        let header: AsarNode =
            serde_json::from_str(header_str).context("解析 ASAR header JSON 失败")?;

        Ok(Self {
            raw,
            header,
            data_base_offset,
        })
    }

    /// 按相对路径读取归档内的文件字节
    pub fn read_file(&self, rel_path: &str) -> Result<Option<Vec<u8>>> {
        let mut cur = &self.header;
        for part in rel_path.split('/').filter(|p| !p.is_empty()) {
            let Some(children) = &cur.files else {
                return Ok(None);
            };
            let Some(next) = children.get(part) else {
                return Ok(None);
            };
            cur = next;
        }
        if cur.unpacked == Some(true) || cur.link.is_some() {
            return Ok(None);
        }
        let (Some(offset_str), Some(size)) = (&cur.offset, cur.size) else {
            return Ok(None);
        };
        let rel_offset: usize = offset_str
            .parse()
            .with_context(|| format!("无效的 ASAR 节点 offset: {offset_str}"))?;
        let size_usize = usize::try_from(size).context("ASAR 文件大小超出平台地址空间")?;
        let abs_start = self
            .data_base_offset
            .checked_add(rel_offset)
            .context("ASAR 文件起始偏移溢出")?;
        let abs_end = abs_start
            .checked_add(size_usize)
            .context("ASAR 文件结束偏移溢出")?;
        if abs_end > self.raw.len() {
            bail!(
                "ASAR 文件节点 {rel_path} 数据越界 ({abs_start}..{abs_end} > {})",
                self.raw.len()
            );
        }
        Ok(Some(self.raw[abs_start..abs_end].to_vec()))
    }

    /// 就地替换/新增/删除指定路径文件并重新打包为标准 ASAR，未修改文件零拷贝引用并复用原 SHA256 integrity
    pub fn repack_with_changes(
        &self,
        replacements: &BTreeMap<String, Vec<u8>>,
        deletions: &BTreeSet<String>,
    ) -> Result<Vec<u8>> {
        let mut data_chunks: Vec<&[u8]> = Vec::new();
        let mut current_offset: u64 = 0;

        #[allow(clippy::too_many_arguments)]
        fn clone_node<'c>(
            node: &AsarNode,
            rel_path: &str,
            original_raw: &'c [u8],
            old_data_base: usize,
            replacements: &'c BTreeMap<String, Vec<u8>>,
            deletions: &BTreeSet<String>,
            data_chunks: &mut Vec<&'c [u8]>,
            current_offset: &mut u64,
        ) -> Result<AsarNode> {
            if let Some(children) = &node.files {
                let mut new_files = BTreeMap::new();
                for (name, child) in children {
                    let child_path = if rel_path.is_empty() {
                        name.clone()
                    } else {
                        format!("{rel_path}/{name}")
                    };
                    if deletions.contains(&child_path) {
                        continue;
                    }
                    let new_child = clone_node(
                        child,
                        &child_path,
                        original_raw,
                        old_data_base,
                        replacements,
                        deletions,
                        data_chunks,
                        current_offset,
                    )?;
                    new_files.insert(name.clone(), new_child);
                }

                // 若 replacements 中存在当前目录下的新增直接子文件，则一并写入
                let prefix = if rel_path.is_empty() {
                    String::new()
                } else {
                    format!("{rel_path}/")
                };
                for (rep_path, rep_bytes) in replacements {
                    if deletions.contains(rep_path) {
                        continue;
                    }
                    if let Some(rest) = rep_path.strip_prefix(&prefix) {
                        if !rest.is_empty() && !rest.contains('/') && !new_files.contains_key(rest) {
                            let integrity = compute_integrity(rep_bytes);
                            let added_node = AsarNode {
                                files: None,
                                size: Some(rep_bytes.len() as u64),
                                offset: Some(current_offset.to_string()),
                                unpacked: None,
                                executable: None,
                                link: None,
                                integrity: Some(integrity),
                            };
                            *current_offset += rep_bytes.len() as u64;
                            data_chunks.push(rep_bytes.as_slice());
                            new_files.insert(rest.to_string(), added_node);
                        }
                    }
                }

                return Ok(AsarNode {
                    files: Some(new_files),
                    size: None,
                    offset: None,
                    unpacked: None,
                    executable: None,
                    link: None,
                    integrity: None,
                });
            }

            if node.unpacked == Some(true) || node.link.is_some() {
                return Ok(node.clone());
            }

            let (file_slice, integrity): (&'c [u8], FileIntegrity) =
                if let Some(replaced) = replacements.get(rel_path) {
                    (replaced.as_slice(), compute_integrity(replaced))
                } else {
                    let old_off: usize = node
                        .offset
                        .as_deref()
                        .with_context(|| format!("节点 {rel_path} 缺少 offset"))?
                        .parse()
                        .with_context(|| format!("节点 {rel_path} offset 格式非法"))?;
                    let old_size = usize::try_from(
                        node.size
                            .with_context(|| format!("节点 {rel_path} 缺少 size"))?,
                    )?;
                    let start = old_data_base
                        .checked_add(old_off)
                        .context("ASAR 节点偏移溢出")?;
                    let end = start.checked_add(old_size).context("ASAR 节点长度溢出")?;
                    if end > original_raw.len() {
                        bail!("ASAR 节点 {rel_path} 越界");
                    }
                    let slice = &original_raw[start..end];
                    let reused = match &node.integrity {
                        Some(fi) if can_reuse_integrity(fi, slice.len()) => fi.clone(),
                        _ => compute_integrity(slice),
                    };
                    (slice, reused)
                };

            let new_node = AsarNode {
                files: None,
                size: Some(file_slice.len() as u64),
                offset: Some(current_offset.to_string()),
                unpacked: node.unpacked,
                executable: node.executable,
                link: node.link.clone(),
                integrity: Some(integrity),
            };
            *current_offset += file_slice.len() as u64;
            data_chunks.push(file_slice);
            Ok(new_node)
        }

        let new_root = clone_node(
            &self.header,
            "",
            self.raw,
            self.data_base_offset,
            replacements,
            deletions,
            &mut data_chunks,
            &mut current_offset,
        )?;

        let header_json = serde_json::to_vec(&new_root)?;
        let str_len = header_json.len();
        let padding_bytes = (4 - (str_len % 4)) % 4;
        let aligned_str_area_size = 4 + str_len + padding_bytes;
        let header_payload_size = 4 + aligned_str_area_size;

        let mut out = Vec::with_capacity(16 + str_len + padding_bytes + current_offset as usize);
        out.extend_from_slice(&4u32.to_le_bytes());
        out.extend_from_slice(&(header_payload_size as u32).to_le_bytes());
        out.extend_from_slice(&(aligned_str_area_size as u32).to_le_bytes());
        out.extend_from_slice(&(str_len as u32).to_le_bytes());
        out.extend_from_slice(&header_json);
        out.resize(out.len() + padding_bytes, 0u8);

        for chunk in data_chunks {
            out.extend_from_slice(chunk);
        }

        // 回读校验所有变更与删除均生效
        let verified = AsarArchive::parse(&out)?;
        for (rel_path, expected) in replacements {
            if deletions.contains(rel_path) {
                continue;
            }
            let actual = verified
                .read_file(rel_path)?
                .with_context(|| format!("重打包校验失败：找不到 {rel_path}"))?;
            if actual.len() != expected.len() {
                bail!(
                    "重打包校验失败：{rel_path} 长度不匹配 ({} != {})",
                    actual.len(),
                    expected.len()
                );
            }
        }
        for del_path in deletions {
            if verified.read_file(del_path)?.is_some() {
                bail!("重打包校验失败：{del_path} 未能成功删除");
            }
        }

        Ok(out)
    }
}

#[cfg(test)]
pub mod tests {
    use super::*;

    pub fn build_test_asar(files: &[(&str, &[u8])]) -> Vec<u8> {
        let mut root_files = BTreeMap::new();
        let mut dist_files = BTreeMap::new();
        let mut chunks = Vec::new();
        let mut offset = 0usize;

        for (rel, data) in files {
            let integrity = compute_integrity(data);
            let node = AsarNode {
                files: None,
                size: Some(data.len() as u64),
                offset: Some(offset.to_string()),
                unpacked: None,
                executable: None,
                link: None,
                integrity: Some(integrity),
            };
            offset += data.len();
            chunks.push(*data);
            if let Some(rest) = rel.strip_prefix("dist/") {
                dist_files.insert(rest.to_string(), node);
            } else {
                root_files.insert((*rel).to_string(), node);
            }
        }

        if !dist_files.is_empty() {
            root_files.insert(
                "dist".to_string(),
                AsarNode {
                    files: Some(dist_files),
                    size: None,
                    offset: None,
                    unpacked: None,
                    executable: None,
                    link: None,
                    integrity: None,
                },
            );
        }

        root_files.insert(
            "native.node".to_string(),
            AsarNode {
                files: None,
                size: Some(128),
                offset: None,
                unpacked: Some(true),
                executable: None,
                link: None,
                integrity: None,
            },
        );

        let root = AsarNode {
            files: Some(root_files),
            size: None,
            offset: None,
            unpacked: None,
            executable: None,
            link: None,
            integrity: None,
        };
        let header_json = serde_json::to_vec(&root).unwrap();
        let str_len = header_json.len();
        let pad = (4 - (str_len % 4)) % 4;
        let aligned = 4 + str_len + pad;
        let payload_size = 4 + aligned;

        let mut out = Vec::new();
        out.extend_from_slice(&4u32.to_le_bytes());
        out.extend_from_slice(&(payload_size as u32).to_le_bytes());
        out.extend_from_slice(&(aligned as u32).to_le_bytes());
        out.extend_from_slice(&(str_len as u32).to_le_bytes());
        out.extend_from_slice(&header_json);
        out.resize(out.len() + pad, 0);
        for c in chunks {
            out.extend_from_slice(c);
        }
        out
    }

    #[test]
    fn add_replace_and_delete_roundtrip() {
        let raw = build_test_asar(&[
            ("package.json", br#"{"version":"2.34.0"}"#),
            ("dist/main.js", b"console.log('main');"),
        ]);
        let parsed = AsarArchive::parse(&raw).unwrap();
        let mut repl = BTreeMap::new();
        repl.insert(
            "dist/main.js".to_string(),
            b"console.log('main-patched');".to_vec(),
        );
        repl.insert(
            "dist/geminiChatAvatar.js".to_string(),
            b"exports.attachGeminiChatAvatar = () => {};".to_vec(),
        );
        let added = parsed.repack_with_changes(&repl, &BTreeSet::new()).unwrap();
        let arc_added = AsarArchive::parse(&added).unwrap();
        assert_eq!(
            arc_added
                .read_file("dist/geminiChatAvatar.js")
                .unwrap()
                .unwrap(),
            b"exports.attachGeminiChatAvatar = () => {};"
        );

        let mut del = BTreeSet::new();
        del.insert("dist/geminiChatAvatar.js".to_string());
        let mut restore = BTreeMap::new();
        restore.insert("dist/main.js".to_string(), b"console.log('main');".to_vec());
        let deleted = arc_added.repack_with_changes(&restore, &del).unwrap();
        let arc_del = AsarArchive::parse(&deleted).unwrap();
        assert!(arc_del
            .read_file("dist/geminiChatAvatar.js")
            .unwrap()
            .is_none());
        assert_eq!(
            arc_del.read_file("dist/main.js").unwrap().unwrap(),
            b"console.log('main');"
        );
    }

    #[test]
    fn asar_reader_bounds_and_integrity_reuse() {
        let raw = build_test_asar(&[
            ("package.json", br#"{"version":"2.40.1"}"#),
            ("dist/main.js", b"console.log('main');"),
        ]);
        let tmp = std::env::temp_dir().join(format!("geminichat_asar_reader_{}.asar", std::process::id()));
        std::fs::write(&tmp, &raw).unwrap();

        let mut reader = AsarReader::open(&tmp).unwrap();
        reader.validate_data_bounds().unwrap();
        assert_eq!(
            reader.read_file("package.json").unwrap().unwrap(),
            br#"{"version":"2.40.1"}"#
        );
        assert_eq!(
            reader.read_file("dist/main.js").unwrap().unwrap(),
            b"console.log('main');"
        );
        assert!(reader.read_file("native.node").unwrap().is_none());

        // 截断尾部数据：AsarReader 头部仍可打开，但 validate_data_bounds 必须拦截
        let truncated = &raw[..raw.len() - 4];
        std::fs::write(&tmp, truncated).unwrap();
        let trunc_reader = AsarReader::open(&tmp).unwrap();
        assert!(trunc_reader.validate_data_bounds().is_err());

        // 畸形超大 str_len 头部：必须拒绝防止 OOM
        let mut huge_hdr = raw[..16].to_vec();
        huge_hdr[12..16].copy_from_slice(&(128u32 * 1024 * 1024).to_le_bytes());
        std::fs::write(&tmp, &huge_hdr).unwrap();
        assert!(AsarReader::open(&tmp).is_err());

        let _ = std::fs::remove_file(&tmp);

        // 验证 integrity 缺失或残缺时自动重算，合法时等价复用
        let mut parsed = AsarArchive::parse(&raw).unwrap();
        if let Some(pkg) = parsed.header.files.as_mut().and_then(|f| f.get_mut("package.json")) {
            pkg.integrity = Some(FileIntegrity {
                algorithm: "SHA256".to_string(),
                hash: "bad".to_string(),
                block_size: 0,
                blocks: vec![],
            });
        }
        let mut repl = BTreeMap::new();
        repl.insert("dist/main.js".to_string(), b"console.log('patched');".to_vec());
        let repacked = parsed.repack_with_changes(&repl, &BTreeSet::new()).unwrap();
        let verified = AsarArchive::parse(&repacked).unwrap();
        let pkg_node = verified.header.files.as_ref().unwrap().get("package.json").unwrap();
        let expected_pkg_int = compute_integrity(br#"{"version":"2.40.1"}"#);
        assert_eq!(pkg_node.integrity.as_ref().unwrap().hash, expected_pkg_int.hash);
        assert_eq!(pkg_node.integrity.as_ref().unwrap().blocks, expected_pkg_int.blocks);
    }
}
