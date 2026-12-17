import fs from "fs";
import path from "path";
import zlib from "zlib";
import crypto from "crypto";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, "..");

/** 运行时依赖的资源文件 */
const RUNTIME_ASSETS = ["DefaultAvatar_Gemini.jpg", "DefaultAvatar_Claude.jpg"];

/** 预计算标准 IEEE 802.3 CRC32 查找表 */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * 使用纯 Node.js 生成标准 ZIP Buffer（Deflate + UTF-8 文件名 bit 11 标记）
 * @param {Array<{ name: string, data: Buffer }>} entries
 */
function buildZipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  const dosTime = 0;
  const dosDate = ((2026 - 1980) << 9) | (11 << 5) | 24;
  const utf8Flag = 0x0800;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name.replace(/\\/g, "/"), "utf8");
    const rawBuf = entry.data;
    const crc = crc32(rawBuf);
    const compressed = zlib.deflateRawSync(rawBuf, { level: 9 });
    const useDeflate = compressed.length < rawBuf.length;
    const method = useDeflate ? 8 : 0;
    const payload = useDeflate ? compressed : rawBuf;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(utf8Flag, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(rawBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, payload);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE((3 << 8) | 20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(utf8Flag, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(rawBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + payload.length;
  }

  const centralDirBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDirBuf, eocd]);
}

function sha256File(filePath) {
  const buf = fs.readFileSync(filePath);
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function readVersionMeta() {
  const versionPath = path.join(PROJECT_ROOT, "version.json");
  if (!fs.existsSync(versionPath)) {
    throw new Error(`找不到版本配置文件: ${versionPath}`);
  }
  return JSON.parse(fs.readFileSync(versionPath, "utf8"));
}

function packageRuntime(outDir) {
  const meta = readVersionMeta();
  const runtimeJsPath = path.join(PROJECT_ROOT, "src", "geminiChatAvatar.patch.js");
  const reconcilerJsPath = path.join(PROJECT_ROOT, "src", "idleStateReconciler.cjs");
  const sidecarHtmlPath = path.join(PROJECT_ROOT, "src", "sidecar-panel.html");

  if (!fs.existsSync(runtimeJsPath)) {
    throw new Error(`找不到运行时主脚本: ${runtimeJsPath}`);
  }
  if (!fs.existsSync(reconcilerJsPath)) {
    throw new Error(`找不到状态协调模块: ${reconcilerJsPath}`);
  }
  if (!fs.existsSync(sidecarHtmlPath)) {
    throw new Error(`找不到侧边栏控制面板 HTML: ${sidecarHtmlPath}`);
  }

  const entries = [
    { name: "geminiChatAvatar.js", data: fs.readFileSync(runtimeJsPath) },
    { name: "idleStateReconciler.cjs", data: fs.readFileSync(reconcilerJsPath) },
    { name: "sidecar-panel.html", data: fs.readFileSync(sidecarHtmlPath) },
    {
      name: "runtime-meta.json",
      data: Buffer.from(
        JSON.stringify(
          {
            version: meta.version,
            loaderVersion: meta.loaderVersion,
            builtAt: new Date().toISOString(),
          },
          null,
          2
        ),
        "utf8"
      ),
    },
  ];

  for (const fileName of RUNTIME_ASSETS) {
    const assetPath = path.join(PROJECT_ROOT, "assets", fileName);
    if (!fs.existsSync(assetPath)) {
      throw new Error(`缺少运行时必须素材: ${assetPath}`);
    }
    entries.push({
      name: `assets/${fileName}`,
      data: fs.readFileSync(assetPath),
    });
  }

  const zipBuf = buildZipBuffer(entries);
  const embeddedPath = path.join(PROJECT_ROOT, "installer", "embedded", "geminichat-avatar-runtime.zip");
  fs.mkdirSync(path.dirname(embeddedPath), { recursive: true });
  fs.writeFileSync(embeddedPath, zipBuf);
  console.log(`[package-runtime] 已生成内嵌运行时包: ${embeddedPath} (${zipBuf.length} bytes)`);

  if (outDir) {
    const resolvedOutDir = path.resolve(outDir);
    fs.mkdirSync(resolvedOutDir, { recursive: true });
    const outZipPath = path.join(resolvedOutDir, "geminichat-avatar-runtime.zip");
    fs.writeFileSync(outZipPath, zipBuf);
    console.log(`[package-runtime] 已输出发布运行时包: ${outZipPath}`);
  }
}

function extractReleaseNotes(version, explicitNotesFile) {
  const candidatePath = explicitNotesFile
    ? path.resolve(explicitNotesFile)
    : path.join(PROJECT_ROOT, "docs", `antigravity-geminichat-avatarVer.${version}.md`);
  if (!fs.existsSync(candidatePath)) {
    return `GeminiChat Avatar Ver.${version}`;
  }
  const lines = fs
    .readFileSync(candidatePath, "utf8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("## ") && !l.startsWith("### "));
  return lines.slice(0, 4).join(" ").slice(0, 240);
}

function generateManifest(releaseDir, notesFile) {
  const meta = readVersionMeta();
  const dir = path.resolve(releaseDir);
  const runtimeZipPath = path.join(dir, "geminichat-avatar-runtime.zip");
  if (!fs.existsSync(runtimeZipPath)) {
    throw new Error(`Release 目录缺少 geminichat-avatar-runtime.zip: ${runtimeZipPath}`);
  }

  const binaryMap = {
    "win32-x64": "ag-geminichat-avatar-win-x64.exe",
    "darwin-arm64": "ag-geminichat-avatar-macos-arm64",
    "darwin-x64": "ag-geminichat-avatar-macos-x64",
    "linux-x64": "ag-geminichat-avatar-linux-x64",
  };

  const binaries = {};
  for (const [platformKey, assetName] of Object.entries(binaryMap)) {
    const fullPath = path.join(dir, assetName);
    if (fs.existsSync(fullPath)) {
      binaries[platformKey] = {
        asset: assetName,
        sha256: sha256File(fullPath),
      };
    }
  }

  const manifest = {
    version: meta.version,
    loaderVersion: meta.loaderVersion,
    publishedAt: new Date().toISOString(),
    releaseNotes: extractReleaseNotes(meta.version, notesFile),
    runtime: {
      asset: "geminichat-avatar-runtime.zip",
      sha256: sha256File(runtimeZipPath),
    },
    binaries,
  };

  const manifestPath = path.join(dir, "manifest.json");
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), "utf8");
  console.log(`[package-runtime] 已生成 Release manifest: ${manifestPath}`);
}

function main() {
  const args = process.argv.slice(2);
  const manifestIdx = args.indexOf("--manifest");
  if (manifestIdx !== -1) {
    const releaseDir = args[manifestIdx + 1];
    if (!releaseDir) {
      throw new Error("请提供 --manifest <releaseDir>");
    }
    const notesIdx = args.indexOf("--notes-file");
    const notesFile = notesIdx !== -1 ? args[notesIdx + 1] : "";
    generateManifest(releaseDir, notesFile);
    return;
  }

  const outIdx = args.indexOf("--out");
  const outDir = outIdx !== -1 ? args[outIdx + 1] : "";
  packageRuntime(outDir);
}

main();
