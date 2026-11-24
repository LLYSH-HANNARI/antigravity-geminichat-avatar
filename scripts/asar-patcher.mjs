import fs from "fs";
import path from "path";
import crypto from "crypto";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, "..");

const DEFAULT_ASAR_PATH = path.join(
  process.env.LOCALAPPDATA || "C:\\Users\\LLYSH\\AppData\\Local",
  "Programs",
  "antigravity",
  "resources",
  "app.asar"
);

const PATCH_TEMPLATE_PATH = path.join(PROJECT_ROOT, "src", "geminiChatAvatar.patch.js");
const DEFAULT_AVATAR_PATH = path.join(PROJECT_ROOT, "assets", "BE2.png");

const HOOK_START = "// === GEMINICHAT AVATAR PATCH START ===";
const HOOK_END = "// === GEMINICHAT AVATAR PATCH END ===";
const HOOK_BLOCK = `${HOOK_START}\ntry { require("./geminiChatAvatar.js").attachGeminiChatAvatar(); } catch (err) { console.warn("[GeminiChatAvatar] attach failed:", err); }\n${HOOK_END}\n`;

const ASAR_BLOCK_SIZE = 4 * 1024 * 1024;

/**
 * 计算 Buffer 的 SHA256 完整性结构（Electron ASAR v3+ integrity 规范）
 * @param {Buffer} buf
 */
function computeIntegrity(buf) {
  const fullHash = crypto.createHash("sha256").update(buf).digest("hex");
  const blocks = [];
  for (let i = 0; i < buf.length; i += ASAR_BLOCK_SIZE) {
    const slice = buf.subarray(i, Math.min(i + ASAR_BLOCK_SIZE, buf.length));
    blocks.push(crypto.createHash("sha256").update(slice).digest("hex"));
  }
  if (blocks.length === 0) {
    blocks.push(fullHash);
  }
  return {
    algorithm: "SHA256",
    hash: fullHash,
    blockSize: ASAR_BLOCK_SIZE,
    blocks,
  };
}

/**
 * 解析 ASAR 归档文件，返回 Header JSON 树与数据区起始偏移量
 * @param {Buffer} asarBuf
 */
function parseAsarArchive(asarBuf) {
  const headerPayloadSize = asarBuf.readUInt32LE(4);
  const strLen = asarBuf.readUInt32LE(12);
  const headerJsonStr = asarBuf.subarray(16, 16 + strLen).toString("utf-8");
  const headerTree = JSON.parse(headerJsonStr);
  const dataBaseOffset = 8 + headerPayloadSize;
  return { headerTree, dataBaseOffset };
}

/**
 * 从已解析的 ASAR 中读取指定文件内容
 * @param {object} headerTree
 * @param {Buffer} asarBuf
 * @param {number} dataBaseOffset
 * @param {string} relPath
 */
function readAsarFile(headerTree, asarBuf, dataBaseOffset, relPath) {
  const parts = relPath.split("/").filter(Boolean);
  let node = headerTree;
  for (const part of parts) {
    node = node?.files?.[part];
  }
  if (!node || typeof node.offset === "undefined") {
    throw new Error(`ASAR 内找不到目标文件: ${relPath}`);
  }
  const start = dataBaseOffset + Number(node.offset);
  const end = start + node.size;
  return asarBuf.subarray(start, end);
}

/**
 * 基于原 ASAR 重建新的 ASAR Buffer（支持替换现有文件、新增文件节点或删除文件节点）
 * @param {object} rootTree
 * @param {Buffer} originalAsarBuf
 * @param {number} dataBaseOffset
 * @param {Map<string, Buffer>} replacements
 * @param {Set<string>} deletions
 */
function buildPatchedAsarBuffer(rootTree, originalAsarBuf, dataBaseOffset, replacements, deletions = new Set()) {
  const dataChunks = [];
  let currentOffset = 0n;

  function cloneAndRepackNode(node, currentPath) {
    if (node.files) {
      const nextFiles = {};
      const entries = Object.entries(node.files);

      // 若是 dist 目录，检查是否有需要新增写入的文件（如 dist/geminiChatAvatar.js）
      if (currentPath === "dist") {
        for (const [repPath] of replacements.entries()) {
          if (repPath.startsWith("dist/") && !repPath.slice(5).includes("/")) {
            const fileName = repPath.slice(5);
            if (!node.files[fileName] && !deletions.has(repPath)) {
              entries.push([fileName, { size: 0, offset: "0" }]);
            }
          }
        }
      }

      for (const [name, child] of entries) {
        const childPath = currentPath ? `${currentPath}/${name}` : name;
        if (deletions.has(childPath)) {
          continue;
        }
        nextFiles[name] = cloneAndRepackNode(child, childPath);
      }
      return { files: nextFiles };
    }

    if (node.link !== undefined || node.unpacked) {
      return { ...node };
    }

    let fileBuf;
    if (replacements.has(currentPath)) {
      fileBuf = replacements.get(currentPath);
    } else {
      const origOffset = BigInt(node.offset);
      const start = Number(BigInt(dataBaseOffset) + origOffset);
      const end = start + node.size;
      fileBuf = originalAsarBuf.subarray(start, end);
    }

    const newNode = {
      ...node,
      size: fileBuf.length,
      offset: currentOffset.toString(),
      integrity: computeIntegrity(fileBuf),
    };

    dataChunks.push(fileBuf);
    currentOffset += BigInt(fileBuf.length);
    return newNode;
  }

  const newRootTree = cloneAndRepackNode(rootTree, "");
  const headerJsonBytes = Buffer.from(JSON.stringify(newRootTree), "utf-8");
  const strLen = headerJsonBytes.length;

  const paddingBytes = (4 - (strLen % 4)) % 4;
  const alignedStrAreaSize = 4 + strLen + paddingBytes;
  const headerPayloadSize = 4 + alignedStrAreaSize;

  const pickleHeader = Buffer.alloc(16 + strLen + paddingBytes);
  pickleHeader.writeUInt32LE(4, 0);
  pickleHeader.writeUInt32LE(headerPayloadSize, 4);
  pickleHeader.writeUInt32LE(alignedStrAreaSize, 8);
  pickleHeader.writeUInt32LE(strLen, 12);
  headerJsonBytes.copy(pickleHeader, 16);

  return Buffer.concat([pickleHeader, ...dataChunks]);
}

/**
 * 构建注入了默认头像路径与 Base64 保底的 dist/geminiChatAvatar.js Buffer
 */
function buildAvatarModuleBuffer() {
  if (!fs.existsSync(PATCH_TEMPLATE_PATH)) {
    throw new Error(`找不到补丁模板文件: ${PATCH_TEMPLATE_PATH}`);
  }
  const avatarBase64 = fs.existsSync(DEFAULT_AVATAR_PATH)
    ? fs.readFileSync(DEFAULT_AVATAR_PATH).toString("base64")
    : "";
  const normalizedPath = DEFAULT_AVATAR_PATH.replace(/\\/g, "\\\\");

  let js = fs.readFileSync(PATCH_TEMPLATE_PATH, "utf-8");
  js = js.replace("__GEMINICHAT_AVATAR_PATH__", () => normalizedPath);
  js = js.replace("__GEMINICHAT_AVATAR_BASE64__", () => avatarBase64);
  return Buffer.from(js, "utf-8");
}

/**
 * 在 dist/main.js 末尾幂等挂载或移除本插件 hook
 * @param {string} mainJsText
 * @param {boolean} attach
 */
function transformMainJs(mainJsText, attach) {
  const startIdx = mainJsText.indexOf(HOOK_START);
  const endIdx = mainJsText.indexOf(HOOK_END);
  let stripped = mainJsText;
  if (startIdx !== -1 && endIdx !== -1 && endIdx >= startIdx) {
    const afterEnd = endIdx + HOOK_END.length;
    const trimEnd = mainJsText[afterEnd] === "\n" ? afterEnd + 1 : afterEnd;
    stripped = mainJsText.slice(0, startIdx) + mainJsText.slice(trimEnd);
  }
  if (!attach) {
    return stripped;
  }
  const sep = stripped.endsWith("\n") ? "" : "\n";
  return `${stripped}${sep}${HOOK_BLOCK}`;
}

/**
 * 安全写入 ASAR（支持 Windows 运行中重命名绕过锁定）
 * @param {string} targetPath
 * @param {Buffer} dataBuf
 */
function writeAsarSafely(targetPath, dataBuf) {
  const tempNewPath = `${targetPath}.geminichat.new`;
  const lockedOldPath = `${targetPath}.geminichat.locked`;
  fs.writeFileSync(tempNewPath, dataBuf);

  try {
    fs.copyFileSync(tempNewPath, targetPath);
    fs.unlinkSync(tempNewPath);
    return { mode: "direct" };
  } catch (directErr) {
    try {
      if (fs.existsSync(lockedOldPath)) {
        try {
          fs.unlinkSync(lockedOldPath);
        } catch (_) {
          // ignore
        }
      }
      fs.renameSync(targetPath, lockedOldPath);
      fs.renameSync(tempNewPath, targetPath);
      return { mode: "rename-bypass" };
    } catch (_) {
      if (fs.existsSync(tempNewPath)) {
        fs.unlinkSync(tempNewPath);
      }
      throw new Error(
        `写入 ${targetPath} 失败（${directErr.code || directErr.message}），请先完全退出 Antigravity 后重试。`
      );
    }
  }
}

function main() {
  const args = process.argv.slice(2);
  const command = args[0] || "install";
  const customAsarIdx = args.indexOf("--asar");
  const asarPath =
    customAsarIdx !== -1 && args[customAsarIdx + 1]
      ? path.resolve(args[customAsarIdx + 1])
      : DEFAULT_ASAR_PATH;
  const backupPath = `${asarPath}.geminichat-avatar.bak`;

  console.log("============================================================");
  console.log("   ANTIGRAVITY GEMINICHAT AVATAR // PLUGIN PATCHER v1.0     ");
  console.log("============================================================");
  console.log(`目标 ASAR 路径: ${asarPath}`);

  if (!fs.existsSync(asarPath)) {
    console.error(`[错误] 未找到目标文件: ${asarPath}`);
    process.exit(1);
  }

  if (command === "restore") {
    if (!fs.existsSync(backupPath)) {
      console.error(`[错误] 未找到备份文件: ${backupPath}`);
      process.exit(1);
    }
    const res = writeAsarSafely(asarPath, fs.readFileSync(backupPath));
    console.log(`[成功] 已从备份还原 app.asar (写入模式: ${res.mode})`);
    return;
  }

  // 直接基于当前 app.asar 进行插件化增删，不覆盖已安装的其他补丁（如 Shittim Chest）
  const currentAsarBuf = fs.readFileSync(asarPath);
  if (command === "install" && !fs.existsSync(backupPath)) {
    fs.writeFileSync(backupPath, currentAsarBuf);
    console.log(`[备份] 已创建挂载前 app.asar 快照 -> ${backupPath}`);
  }

  const { headerTree, dataBaseOffset } = parseAsarArchive(currentAsarBuf);
  const origMainJs = readAsarFile(headerTree, currentAsarBuf, dataBaseOffset, "dist/main.js").toString("utf-8");

  if (command === "uninstall") {
    const cleanMainJs = Buffer.from(transformMainJs(origMainJs, false), "utf-8");
    const replacements = new Map([["dist/main.js", cleanMainJs]]);
    const deletions = new Set(["dist/geminiChatAvatar.js"]);
    const newAsarBuf = buildPatchedAsarBuffer(headerTree, currentAsarBuf, dataBaseOffset, replacements, deletions);
    const writeRes = writeAsarSafely(asarPath, newAsarBuf);
    console.log(`[成功] 已卸载 GeminiChat Avatar 插件，其他补丁保持不变 (写入模式: ${writeRes.mode})`);
    return;
  }

  const patchedAvatarBuf = buildAvatarModuleBuffer();
  const patchedMainJs = Buffer.from(transformMainJs(origMainJs, true), "utf-8");
  const replacements = new Map([
    ["dist/geminiChatAvatar.js", patchedAvatarBuf],
    ["dist/main.js", patchedMainJs],
  ]);

  const newAsarBuf = buildPatchedAsarBuffer(headerTree, currentAsarBuf, dataBaseOffset, replacements);
  const verifyParsed = parseAsarArchive(newAsarBuf);
  const verifyNode = verifyParsed.headerTree?.files?.dist?.files?.["geminiChatAvatar.js"];
  if (!verifyNode || verifyNode.size !== patchedAvatarBuf.length) {
    throw new Error("重打包自检未通过：dist/geminiChatAvatar.js 节点大小不匹配！");
  }

  if (command === "dry-run") {
    console.log("[验证通过] Dry-run 插件封包自检成功！");
    console.log(`  -> 独立插件模块大小: ${patchedAvatarBuf.length} bytes`);
    console.log(`  -> 新 ASAR 总大小: ${newAsarBuf.length} bytes`);
    console.log(`  -> 默认头像路径: ${DEFAULT_AVATAR_PATH}`);
    return;
  }

  const writeRes = writeAsarSafely(asarPath, newAsarBuf);
  console.log(`[成功] GeminiChat Avatar 独立插件已挂载到 app.asar！(写入模式: ${writeRes.mode})`);
  console.log(`[快捷键] 重启 Antigravity 2.0 后，按 Ctrl+Shift+D 可打开独立头像设置面板`);
}

try {
  main();
} catch (err) {
  console.error(`\n[执行异常] ${err.message}`);
  process.exit(1);
}
