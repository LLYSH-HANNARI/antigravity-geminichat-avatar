"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.attachGeminiChatAvatar = attachGeminiChatAvatar;
exports.initGeminiChatAvatarRuntime = initGeminiChatAvatarRuntime;
exports.normalizeBaseModelName = normalizeBaseModelName;

const electron = require("electron");
const fs = require("fs");
const path = require("path");
const os = require("os");

/**
 * 默认头像热加载路径与 Base64 内联保底占位符：
 * 若通过 loader-shim 运行，优先使用 runtimeCtx.assetsDir/BE2.png；
 * 若通过旧 scripts/asar-patcher.mjs 注入，也会自动替换为真实路径与 Base64 数据。
 */
const DEFAULT_AVATAR_PATH = "__GEMINICHAT_AVATAR_PATH__";
const DEFAULT_AVATAR_BASE64 = "__GEMINICHAT_AVATAR_BASE64__";

const FIXED_AVATAR_SIZE = 50;

const DEFAULT_CONFIG = {
  enabled: true,
  speakerName: "Gemini",
  showModelName: true,
  perModelEnabled: false,
  defaultAvatarFile: "",
  modelSettings: {},
};

/** 外部注入的运行时上下文（由 loader-shim 传入） */
let runtimeCtx = null;

/** 已挂载窗口控制器集合，配置变更时实时广播 */
const activeWindowControllers = new Set();

/** 头像 Data URL 缓存：key -> dataUrl */
const avatarUrlCache = new Map();

/** 最近一次已广播的配置序列化指纹，防止 fs.watch 产生重复广播 */
let lastBroadcastFingerprint = "";
let configWatcherStarted = false;

/** 缓存已解析的历史会话数据库信息：{ mtimeMs, birthtimeMs, modelName, orderedModels } */
const convDbInfoCache = new Map();
/** 缓存会话特征文本 -> 会话文件名，避免重复全量扫描 */
const snippetToFileCache = new Map();

/** 思考等级后缀词（大小写不敏感，仅在末尾作为独立词剥离） */
const THINKING_LEVEL_TOKENS = new Set([
  "low",
  "medium",
  "high",
  "xhigh",
  "minimal",
  "max",
  "default",
  "none",
]);

/**
 * 接收 loader-shim 注入的运行时目录上下文
 * @param {object} ctx
 */
function initGeminiChatAvatarRuntime(ctx) {
  if (ctx && typeof ctx === "object") {
    runtimeCtx = ctx;
  }
}

/**
 * 获取 Electron userData 根目录（用于迁移旧版单文件配置）
 */
function getElectronUserDataRoot() {
  try {
    if (electron.app && typeof electron.app.getPath === "function") {
      return electron.app.getPath("userData");
    }
  } catch (_) {
    // Fallback below
  }
  return os.homedir();
}

/**
 * 获取独立用户数据目录（%APPDATA%/Antigravity/geminichat-avatar/）
 */
function getUserDataDir() {
  const envDir = process.env.AG_GEMINICHAT_USER_DATA_DIR;
  if (envDir && envDir.trim()) {
    return envDir.trim();
  }
  const base = getElectronUserDataRoot();
  if (base === os.homedir()) {
    return path.join(base, ".geminichat-avatar");
  }
  return path.join(base, "geminichat-avatar");
}

function getConfigFilePath() {
  return path.join(getUserDataDir(), "config.json");
}

function getSessionNamesFilePath() {
  return path.join(getUserDataDir(), "session-names.json");
}

function getAvatarsDir() {
  return path.join(getUserDataDir(), "avatars");
}

/**
 * 获取 Antigravity 本地会话存储目录
 */
function getConversationsDir() {
  const envDir = process.env.AG_GEMINICHAT_CONVERSATIONS_DIR;
  if (envDir && envDir.trim()) {
    return envDir.trim();
  }
  return path.join(os.homedir(), ".gemini", "antigravity", "conversations");
}

/**
 * 根据文件扩展名推断图片 MIME 类型
 * @param {string} filePath
 */
function detectMimeType(filePath) {
  const ext = path.extname(String(filePath || "")).toLowerCase();
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  if (ext === ".gif") return "image/gif";
  if (ext === ".svg") return "image/svg+xml";
  return "image/png";
}

/**
 * 将原始模型 ID（如 gemini-4-neon-xhigh、claude-sonnet-5-5-high）格式化为友好显示名
 * @param {string} rawId
 */
function formatModelDisplayName(rawId) {
  if (!rawId) return "";
  const tokens = String(rawId)
    .trim()
    .split("-")
    .filter(Boolean);
  if (tokens.length === 0) return "";

  // 去掉末尾无意义的占位后缀（如 -n、-default）
  if (tokens.length > 2 && /^(n|default)$/i.test(tokens[tokens.length - 1])) {
    tokens.pop();
  }

  const out = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    // 将 claude-sonnet-5-5 合并成 5.5
    if (
      /^\d+$/.test(t) &&
      i + 1 < tokens.length &&
      /^\d+$/.test(tokens[i + 1]) &&
      tokens[0].toLowerCase() === "claude"
    ) {
      out.push(`${t}.${tokens[i + 1]}`);
      i += 1;
      continue;
    }
    if (/^\d+(?:\.\d+)?$/.test(t)) {
      out.push(t);
    } else if (/^gpt$/i.test(t)) {
      out.push("GPT");
    } else if (/^xhigh$/i.test(t)) {
      out.push("XHigh");
    } else {
      out.push(t.charAt(0).toUpperCase() + t.slice(1).toLowerCase());
    }
  }
  return out.join(" ");
}

/**
 * 将完整模型显示名或原始 ID 规范化为基础模型名（剥离末尾 Low/Medium/High/XHigh 等思考等级）
 * 例："Gemini 4 Neon XHigh" -> "Gemini 4 Neon"；"claude-opus-5-5-high" -> "Claude Opus 5.5"
 * @param {string} modelNameOrId
 */
function normalizeBaseModelName(modelNameOrId) {
  const raw = String(modelNameOrId || "").trim();
  if (!raw) return "Gemini";
  const formatted =
    raw.includes("-") && !raw.includes(" ") ? formatModelDisplayName(raw) : raw;
  const words = formatted.split(/\s+/).filter(Boolean);
  while (words.length > 1 && THINKING_LEVEL_TOKENS.has(words[words.length - 1].toLowerCase())) {
    words.pop();
  }
  return words.join(" ") || "Gemini";
}

/**
 * 规范化并校验新版配置对象
 * @param {object} raw
 */
function normalizeConfig(raw) {
  const incoming = raw && typeof raw === "object" ? raw : {};
  const cfg = {
    enabled: typeof incoming.enabled === "boolean" ? incoming.enabled : DEFAULT_CONFIG.enabled,
    speakerName: DEFAULT_CONFIG.speakerName,
    showModelName:
      typeof incoming.showModelName === "boolean"
        ? incoming.showModelName
        : DEFAULT_CONFIG.showModelName,
    perModelEnabled:
      typeof incoming.perModelEnabled === "boolean"
        ? incoming.perModelEnabled
        : DEFAULT_CONFIG.perModelEnabled,
    defaultAvatarFile: "",
    modelSettings: {},
  };

  const rawSpeaker = typeof incoming.speakerName === "string" ? incoming.speakerName.trim() : "";
  cfg.speakerName = rawSpeaker ? rawSpeaker.slice(0, 32) : DEFAULT_CONFIG.speakerName;

  if (typeof incoming.defaultAvatarFile === "string") {
    const safeBase = path.basename(incoming.defaultAvatarFile.trim());
    if (safeBase && safeBase !== "." && safeBase !== "..") {
      cfg.defaultAvatarFile = safeBase;
    }
  }

  if (incoming.modelSettings && typeof incoming.modelSettings === "object" && !Array.isArray(incoming.modelSettings)) {
    for (const [k, v] of Object.entries(incoming.modelSettings)) {
      const baseKey = normalizeBaseModelName(k);
      if (!baseKey || !v || typeof v !== "object") continue;
      const entry = {};
      if (typeof v.speakerName === "string" && v.speakerName.trim()) {
        entry.speakerName = v.speakerName.trim().slice(0, 32);
      }
      if (typeof v.avatarFile === "string" && v.avatarFile.trim()) {
        const safeFile = path.basename(v.avatarFile.trim());
        if (safeFile && safeFile !== "." && safeFile !== "..") {
          entry.avatarFile = safeFile;
        }
      }
      if (v.manual === true) {
        entry.manual = true;
      }
      cfg.modelSettings[baseKey] = entry;
    }
  }

  return cfg;
}

/**
 * 迁移 v1.0.0 旧版配置文件（%APPDATA%/Antigravity/geminichat-avatar-config.json）
 */
function migrateLegacyConfigIfNeeded() {
  const newPath = getConfigFilePath();
  if (fs.existsSync(newPath)) {
    return;
  }
  const legacyPath = path.join(getElectronUserDataRoot(), "geminichat-avatar-config.json");
  if (!fs.existsSync(legacyPath)) {
    return;
  }
  try {
    const legacy = JSON.parse(fs.readFileSync(legacyPath, "utf8"));
    let defaultAvatarFile = "";
    const oldAvatarPath =
      typeof legacy.customAvatarPath === "string" ? legacy.customAvatarPath.trim() : "";
    if (oldAvatarPath && fs.existsSync(oldAvatarPath)) {
      const avatarsDir = getAvatarsDir();
      fs.mkdirSync(avatarsDir, { recursive: true });
      const ext = path.extname(oldAvatarPath) || ".png";
      const targetName = `default-migrated${ext.toLowerCase()}`;
      fs.copyFileSync(oldAvatarPath, path.join(avatarsDir, targetName));
      defaultAvatarFile = targetName;
    }
    const migrated = normalizeConfig({
      enabled: legacy.enabled,
      avatarSize: legacy.avatarSize,
      speakerName: legacy.speakerName,
      showModelName: true,
      perModelEnabled: false,
      defaultAvatarFile,
      modelSettings: {},
    });
    fs.mkdirSync(path.dirname(newPath), { recursive: true });
    fs.writeFileSync(newPath, JSON.stringify(migrated, null, 2), "utf8");
  } catch (_) {
    // Ignore migration errors
  }
}

/**
 * 读取本地持久化配置
 */
function loadConfig() {
  try {
    migrateLegacyConfigIfNeeded();
    const filePath = getConfigFilePath();
    if (fs.existsSync(filePath)) {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
      return normalizeConfig(parsed);
    }
  } catch (_) {
    // Ignore corrupt config and use defaults
  }
  return normalizeConfig(DEFAULT_CONFIG);
}

/**
 * 读取头像文件为 Data URL（带 mtimeMs + size 自动失效缓存）
 * @param {string} filePath
 */
function readImageAsDataUrl(filePath) {
  if (!filePath) return "";
  try {
    if (!fs.existsSync(filePath)) return "";
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return "";
    const cacheKey = `${filePath}|${stat.mtimeMs}|${stat.size}`;
    if (avatarUrlCache.has(cacheKey)) {
      return avatarUrlCache.get(cacheKey);
    }
    const b64 = fs.readFileSync(filePath).toString("base64");
    const url = `data:${detectMimeType(filePath)};base64,${b64}`;
    if (avatarUrlCache.size > 64) {
      avatarUrlCache.clear();
    }
    avatarUrlCache.set(cacheKey, url);
    return url;
  } catch (_) {
    return "";
  }
}

/**
 * 解析默认内置头像 Data URL（runtimeCtx.assetsDir/BE2.png -> DEFAULT_AVATAR_PATH -> Base64 保底）
 */
function resolveBuiltinAvatarUrl() {
  if (runtimeCtx && runtimeCtx.assetsDir) {
    const p = path.join(runtimeCtx.assetsDir, "BE2.png");
    const url = readImageAsDataUrl(p);
    if (url) return url;
  }
  if (DEFAULT_AVATAR_PATH && !DEFAULT_AVATAR_PATH.startsWith("__GEMINICHAT_")) {
    const url = readImageAsDataUrl(DEFAULT_AVATAR_PATH);
    if (url) return url;
  }
  if (DEFAULT_AVATAR_BASE64 && !DEFAULT_AVATAR_BASE64.startsWith("__GEMINICHAT_")) {
    return `data:image/png;base64,${DEFAULT_AVATAR_BASE64}`;
  }
  return "";
}

/**
 * 解析全局默认头像 + 各模型独立头像 Data URL 映射
 * @param {object} cfg
 */
function resolveAllAvatarUrls(cfg) {
  const avatarsDir = getAvatarsDir();
  let defaultAvatarUrl = "";
  if (cfg.defaultAvatarFile) {
    defaultAvatarUrl = readImageAsDataUrl(path.join(avatarsDir, cfg.defaultAvatarFile));
  }
  if (!defaultAvatarUrl) {
    defaultAvatarUrl = resolveBuiltinAvatarUrl();
  }

  const modelAvatarUrls = {};
  if (cfg.perModelEnabled && cfg.modelSettings) {
    for (const [baseModel, entry] of Object.entries(cfg.modelSettings)) {
      if (entry && entry.avatarFile) {
        const customUrl = readImageAsDataUrl(path.join(avatarsDir, entry.avatarFile));
        if (customUrl) {
          modelAvatarUrls[baseModel] = customUrl;
        }
      }
    }
  }

  return { defaultAvatarUrl, modelAvatarUrls };
}

/**
 * 扫描当前 conversations 目录已有会话 UUID，供首次初始化历史基线使用
 */
function scanExistingConvIds() {
  const out = [];
  const dir = getConversationsDir();
  if (!fs.existsSync(dir)) return out;
  const uuidRe = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(?:db|pb)$/i;
  const seen = new Set();
  try {
    for (const name of fs.readdirSync(dir)) {
      const m = name.match(uuidRe);
      if (m) {
        const id = m[1].toLowerCase();
        if (!seen.has(id)) {
          seen.add(id);
          out.push(id);
        }
      }
    }
  } catch (_) {
    // Ignore scan failure
  }
  return out;
}

/**
 * 原子写入 session-names.json（先写 .tmp 再 rename 覆盖，避免主进程读取半截 JSON）
 * @param {object} store
 */
function saveSessionStoreAtomic(store) {
  try {
    const filePath = getSessionNamesFilePath();
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const tmpPath = `${filePath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(store, null, 2), "utf8");
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    console.warn("[GeminiChatAvatar] Failed to save session-names.json:", err);
  }
}

/**
 * 读取或首次初始化会话名字固化仓库
 */
function loadSessionStore() {
  const filePath = getSessionNamesFilePath();
  if (fs.existsSync(filePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (parsed && typeof parsed === "object") {
        return {
          schemaVersion: Number(parsed.schemaVersion || 1),
          installedAt: Number(parsed.installedAt || Date.now()),
          legacyConvIds: Array.isArray(parsed.legacyConvIds) ? parsed.legacyConvIds : [],
          sessions:
            parsed.sessions && typeof parsed.sessions === "object" && !Array.isArray(parsed.sessions)
              ? parsed.sessions
              : {},
        };
      }
    } catch (_) {
      // Fall through to recreate
    }
  }
  const initial = {
    schemaVersion: 1,
    installedAt: Date.now(),
    legacyConvIds: scanExistingConvIds(),
    sessions: {},
  };
  saveSessionStoreAtomic(initial);
  return initial;
}

/**
 * 从 .db 二进制 Buffer 中提取 Protobuf 字段 28 (0xe2 0x01 <len> <modelId> 0xf2 0x01) 记录的所有模型
 * @param {Buffer} buf
 */
function extractModelsFromDbBuffer(buf) {
  if (!buf || buf.length < 10) {
    return { modelName: "", orderedModels: [] };
  }
  const orderedModels = [];
  let lastModelId = "";
  for (let i = 0; i < buf.length - 6; i += 1) {
    if (buf[i] === 0xe2 && buf[i + 1] === 0x01) {
      const len = buf[i + 2];
      if (len >= 6 && len <= 64 && i + 3 + len + 1 < buf.length) {
        if (buf[i + 3 + len] === 0xf2 && buf[i + 4 + len] === 0x01) {
          const candidate = buf.subarray(i + 3, i + 3 + len).toString("ascii");
          if (/^(gemini|claude|gpt|o\d)[a-z0-9._-]+$/i.test(candidate)) {
            lastModelId = candidate;
            const formatted = formatModelDisplayName(candidate);
            if (formatted && orderedModels[orderedModels.length - 1] !== formatted) {
              orderedModels.push(formatted);
            }
            i += 3 + len;
          }
        }
      }
    }
  }
  return {
    modelName: lastModelId ? formatModelDisplayName(lastModelId) : "",
    orderedModels,
  };
}

/**
 * 读取指定 .db 文件并带 mtimeMs 缓存返回模型与时间戳信息
 * @param {string} dbPath
 */
function readDbInfo(dbPath) {
  try {
    const stat = fs.statSync(dbPath);
    const cached = convDbInfoCache.get(dbPath);
    if (cached && cached.mtimeMs === stat.mtimeMs) {
      return cached;
    }
    const extracted = extractModelsFromDbBuffer(fs.readFileSync(dbPath));
    const info = {
      mtimeMs: stat.mtimeMs,
      birthtimeMs: stat.birthtimeMs || 0,
      modelName: extracted.modelName,
      orderedModels: extracted.orderedModels,
    };
    convDbInfoCache.set(dbPath, info);
    return info;
  } catch (_) {
    return { mtimeMs: 0, birthtimeMs: 0, modelName: "", orderedModels: [] };
  }
}

/**
 * 根据会话 UUID 或首条消息特征文本查询会话上下文（模型记录 + 是否历史会话 + 已固化轮次）
 * @param {{ convId?: string, snippet?: string }} query
 */
function resolveConversationContext(query) {
  const store = loadSessionStore();
  const dir = getConversationsDir();

  let convId = query && typeof query.convId === "string" ? query.convId.trim().toLowerCase() : "";
  let foundDb = false;
  let dbInfo = { mtimeMs: 0, birthtimeMs: 0, modelName: "", orderedModels: [] };

  if (fs.existsSync(dir)) {
    if (convId) {
      const directDb = path.join(dir, `${convId}.db`);
      if (fs.existsSync(directDb)) {
        foundDb = true;
        dbInfo = readDbInfo(directDb);
      } else {
        const directPb = path.join(dir, `${convId}.pb`);
        if (fs.existsSync(directPb)) {
          try {
            const st = fs.statSync(directPb);
            dbInfo.mtimeMs = st.mtimeMs;
            dbInfo.birthtimeMs = st.birthtimeMs || 0;
          } catch (_) {}
        }
      }
    }

    const snippet = query && typeof query.snippet === "string" ? query.snippet.trim() : "";
    if (!foundDb && snippet.length >= 6) {
      const cachedFile = snippetToFileCache.get(snippet);
      if (cachedFile && fs.existsSync(cachedFile)) {
        foundDb = true;
        dbInfo = readDbInfo(cachedFile);
        if (!convId) {
          convId = path.basename(cachedFile, ".db").toLowerCase();
        }
      } else {
        try {
          const needle = Buffer.from(snippet, "utf8");
          const files = fs
            .readdirSync(dir)
            .filter((f) => f.endsWith(".db"))
            .map((f) => {
              const full = path.join(dir, f);
              return { full, mtimeMs: fs.statSync(full).mtimeMs };
            })
            .sort((a, b) => b.mtimeMs - a.mtimeMs);

          for (const item of files) {
            const buf = fs.readFileSync(item.full);
            if (buf.includes(needle)) {
              snippetToFileCache.set(snippet, item.full);
              if (snippetToFileCache.size > 200) snippetToFileCache.clear();
              foundDb = true;
              dbInfo = readDbInfo(item.full);
              if (!convId) {
                convId = path.basename(item.full, ".db").toLowerCase();
              }
              break;
            }
          }
        } catch (_) {
          // Ignore scan errors
        }
      }
    }
  }

  const sessionKey = convId || (query && query.key ? String(query.key) : "");
  const isLegacyConv = Boolean(
    (convId && store.legacyConvIds.includes(convId)) ||
      (dbInfo.birthtimeMs > 0 && dbInfo.birthtimeMs < store.installedAt)
  );
  const sessionRecord =
    sessionKey && store.sessions[sessionKey]
      ? store.sessions[sessionKey]
      : { legacyBaselineDone: false, legacyTurnCount: 0, turns: {} };

  return {
    sessionKey,
    convId,
    foundDb,
    modelName: dbInfo.modelName,
    orderedModels: dbInfo.orderedModels,
    dbMtimeMs: dbInfo.mtimeMs,
    installedAt: store.installedAt,
    isLegacyConv,
    sessionRecord,
  };
}

/**
 * 持久化单条或批量轮次的固化名字（幂等：已固化的 idx 永不覆盖）
 * @param {{ sessionKey: string, markLegacyBaseline?: boolean, legacyTurnCount?: number, locks: Array<{ idx: number, name: string, model: string, baseModel: string, legacy: boolean }> }} payload
 */
function persistTurnLocks(payload) {
  if (!payload || !payload.sessionKey || payload.sessionKey === "__empty__") {
    return null;
  }
  const store = loadSessionStore();
  const key = String(payload.sessionKey);
  if (!store.sessions[key] || typeof store.sessions[key] !== "object") {
    store.sessions[key] = { legacyBaselineDone: false, legacyTurnCount: 0, turns: {} };
  }
  const rec = store.sessions[key];
  if (!rec.turns || typeof rec.turns !== "object") {
    rec.turns = {};
  }

  let changed = false;
  if (payload.markLegacyBaseline && !rec.legacyBaselineDone) {
    rec.legacyBaselineDone = true;
    rec.legacyTurnCount = Math.max(Number(rec.legacyTurnCount || 0), Number(payload.legacyTurnCount || 0));
    changed = true;
  }

  const locks = Array.isArray(payload.locks) ? payload.locks : [];
  for (const item of locks) {
    if (!item || typeof item.idx !== "number" || item.idx < 0) continue;
    const idxKey = String(item.idx);
    // 幂等保护：已固化的轮次名字绝不覆盖
    if (rec.turns[idxKey]) continue;
    rec.turns[idxKey] = {
      name: String(item.name || "Gemini").slice(0, 32),
      model: String(item.model || ""),
      baseModel: String(item.baseModel || ""),
      lockedAt: Date.now(),
      legacy: Boolean(item.legacy),
    };
    changed = true;
  }

  if (changed) {
    saveSessionStoreAtomic(store);
  }
  return rec;
}

/**
 * 广播当前配置到所有已挂载窗口（带指纹去重）
 * @param {boolean} force
 */
function broadcastConfigToAllWindows(force = false) {
  const cfg = loadConfig();
  const avatars = resolveAllAvatarUrls(cfg);
  const fingerprint = JSON.stringify({
    cfg,
    defaultLen: avatars.defaultAvatarUrl.length,
    defaultHead: avatars.defaultAvatarUrl.slice(0, 48),
    modelKeys: Object.keys(avatars.modelAvatarUrls).sort(),
    modelLens: Object.values(avatars.modelAvatarUrls).map((u) => u.length),
  });
  if (!force && fingerprint === lastBroadcastFingerprint) {
    return;
  }
  lastBroadcastFingerprint = fingerprint;

  for (const ctrl of activeWindowControllers) {
    try {
      ctrl.applyConfig(cfg, avatars);
    } catch (_) {
      // Ignore destroyed windows
    }
  }
}

/**
 * 监听 %APPDATA%/Antigravity/geminichat-avatar 目录，Sidecar 修改配置或上传头像后实时热同步
 */
function startConfigWatcher() {
  if (configWatcherStarted) return;
  configWatcherStarted = true;
  let debounceTimer = null;
  const triggerSync = () => {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      broadcastConfigToAllWindows(false);
    }, 70);
  };

  const watchDir = (dirPath) => {
    try {
      if (!fs.existsSync(dirPath)) {
        fs.mkdirSync(dirPath, { recursive: true });
      }
      const w = fs.watch(dirPath, (_ev, filename) => {
        if (filename && String(filename).endsWith(".tmp")) return;
        triggerSync();
      });
      if (typeof w.unref === "function") {
        w.unref();
      }
    } catch (_) {
      // Ignore watch failures
    }
  };

  watchDir(getUserDataDir());
  watchDir(getAvatarsDir());
}

/**
 * 获取宿主 dist/utils.js（优先使用 loader-shim 注入的 hostUtils，兼容直接内嵌模式）
 */
function getHostUtils() {
  if (runtimeCtx && runtimeCtx.hostUtils) {
    return runtimeCtx.hostUtils;
  }
  try {
    return require("./utils");
  } catch (_) {
    return null;
  }
}

/**
 * 枚举所有候选 Hub 主窗口（兼容 Antigravity 2.34.0 BaseWindow + WebContentsView 与传统 BrowserWindow）
 */
function listCandidateHubWindows() {
  const utilsMod = getHostUtils();
  if (utilsMod && typeof utilsMod.getHubWindows === "function") {
    try {
      const list = utilsMod.getHubWindows();
      if (Array.isArray(list) && list.length > 0) {
        return list;
      }
    } catch (_) {
      // Fallback below
    }
  }
  const seen = new Set();
  const out = [];
  const addAll = (wins) => {
    if (!Array.isArray(wins)) return;
    for (const w of wins) {
      if (w && !seen.has(w)) {
        seen.add(w);
        out.push(w);
      }
    }
  };
  try {
    if (electron.BaseWindow && typeof electron.BaseWindow.getAllWindows === "function") {
      addAll(electron.BaseWindow.getAllWindows());
    }
  } catch (_) {}
  try {
    if (electron.BrowserWindow && typeof electron.BrowserWindow.getAllWindows === "function") {
      addAll(electron.BrowserWindow.getAllWindows());
    }
  } catch (_) {}
  return out;
}

/**
 * 获取主窗口实际承载 Hub UI 的 WebContents（兼容 BaseWindow + WebContentsView 架构）
 * @param {import('electron').BrowserWindow | import('electron').BaseWindow} win
 * @returns {import('electron').WebContents | null}
 */
function getTargetHubWebContents(win) {
  if (!win) {
    return null;
  }
  try {
    const utilsMod = getHostUtils();
    if (utilsMod && typeof utilsMod.getHubWebContents === "function") {
      const hubWc = utilsMod.getHubWebContents(win);
      if (hubWc) {
        return hubWc;
      }
    }
  } catch (_) {
    // Ignore when ./utils is unavailable
  }
  return win.webContents || null;
}

/**
 * 判断 WebContents 当前 URL 是否已进入真实应用页面
 * @param {string} url
 * @returns {boolean}
 */
function isRealAppUrl(url) {
  if (typeof url !== "string") {
    return false;
  }
  const trimmed = url.trim().toLowerCase();
  if (!trimmed) {
    return false;
  }
  return !trimmed.startsWith("about:");
}

/**
 * 为主窗口注入 Discord 两栏式头像控制器
 * @param {import('electron').BrowserWindow} win
 */
function setupAvatarController(win) {
  const targetWc = getTargetHubWebContents(win);
  const syncToRenderer = (cfg, preResolvedAvatars) => {
    if (!win || win.isDestroyed() || !targetWc || targetWc.isDestroyed()) {
      return;
    }
    const avatars = preResolvedAvatars || resolveAllAvatarUrls(cfg);
    const payload = JSON.stringify({
      enabled: cfg.enabled !== false,
      speakerName: cfg.speakerName || "Gemini",
      showModelName: cfg.showModelName !== false,
      perModelEnabled: Boolean(cfg.perModelEnabled),
      modelSettings: cfg.modelSettings || {},
      defaultAvatarUrl: avatars.defaultAvatarUrl,
      modelAvatarUrls: avatars.modelAvatarUrls,
    });

    const script = `
      (() => {
        const cfg = ${payload};
        window.__geminiChatAvatarCfg = cfg;

        const THINKING_WORDS = new Set(["low", "medium", "high", "xhigh", "minimal", "max", "default", "none"]);
        const normalizeBaseModel = (name) => {
          const raw = String(name || "").trim();
          if (!raw) return "Gemini";
          const words = raw.split(/\\s+/).filter(Boolean);
          while (words.length > 1 && THINKING_WORDS.has(words[words.length - 1].toLowerCase())) {
            words.pop();
          }
          return words.join(" ") || "Gemini";
        };

        const ensureStyle = (sizePx) => {
          let styleEl = document.getElementById("geminichat-avatar-style");
          if (!styleEl && document.head) {
            styleEl = document.createElement("style");
            styleEl.id = "geminichat-avatar-style";
            document.head.appendChild(styleEl);
          }
          if (!styleEl) return;
          const leftOffset = -(sizePx + 12);
          styleEl.textContent = [
            ".shittim-gemini-header, .shittim-gemini-avatar-col, .shittim-gemini-name-row, .shittim-gemini-model-row, .shittim-gemini-avatar-header {",
            "  display: none !important;",
            "}",
            'div[data-testid="conversation-view"] .shittim-discord-turn, div.shittim-discord-turn {',
            "  padding-left: 0 !important;",
            "}",
            ".geminichat-discord-turn {",
            "  position: relative !important;",
            "  min-height: " + (sizePx + 8) + "px;",
            "}",
            'div[data-testid="conversation-view"]:not(.geminichat-compact-mode) .geminichat-discord-turn {',
            "  overflow: visible !important;",
            "}",
            ".geminichat-header {",
            "  position: relative;",
            "  display: block;",
            "  width: var(--geminichat-header-width, 100%);",
            "  margin: 0 0 6px var(--geminichat-header-inset, 0px);",
            "  box-sizing: border-box;",
            "  align-self: stretch;",
            "  flex-shrink: 0;",
            "  overflow: visible !important;",
            "  text-align: left;",
            "  user-select: none;",
            "}",
            ".geminichat-avatar-col {",
            "  position: absolute;",
            "  left: " + leftOffset + "px;",
            "  top: 4px;",
            "  width: " + (sizePx + 2) + "px;",
            "  height: " + (sizePx + 2) + "px;",
            "  pointer-events: none;",
            "  z-index: 2;",
            "  user-select: none;",
            "}",
            ".geminichat-avatar-img {",
            "  width: " + sizePx + "px;",
            "  height: " + sizePx + "px;",
            "  border-radius: 50%;",
            "  object-fit: cover;",
            "  display: block;",
            "  border: 1px solid rgba(255, 255, 255, 0.22);",
            "  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.28);",
            "}",
            ".geminichat-meta {",
            "  display: block;",
            "  min-width: 0;",
            "}",
            ".geminichat-name-row {",
            "  font-size: 18px;",
            "  font-weight: 700;",
            "  line-height: 24px;",
            "  margin: 2px 0 3px 0;",
            "  color: inherit;",
            "  letter-spacing: 0.4px;",
            "  opacity: 0.98;",
            "  user-select: none;",
            "  text-align: left;",
            "}",
            ".geminichat-model-row {",
            "  display: inline-flex;",
            "  align-items: center;",
            '  font-family: ui-monospace, "Cascadia Mono", Consolas, monospace;',
            "  font-size: 10.5px;",
            "  font-weight: 600;",
            "  line-height: 15px;",
            "  letter-spacing: 0.4px;",
            "  text-transform: uppercase;",
            "  padding: 1.5px 9px;",
            "  margin: 0;",
            "  border-radius: 999px;",
            "  background: rgba(143, 211, 244, 0.14);",
            "  border: 1px solid rgba(143, 211, 244, 0.28);",
            "  color: inherit;",
            "  opacity: 0.92;",
            "  user-select: none;",
            "  text-align: left;",
            "}",
            ".geminichat-model-row.is-hidden {",
            "  display: none !important;",
            "}",
            ".geminichat-compact-mode .geminichat-header {",
            "  display: flex;",
            "  flex-direction: row;",
            "  align-items: flex-start;",
            "  gap: 10px;",
            "  margin: 4px 0 8px 0;",
            "}",
            ".geminichat-compact-mode .geminichat-avatar-col {",
            "  position: relative;",
            "  left: auto;",
            "  top: auto;",
            "  flex-shrink: 0;",
            "}",
            ".geminichat-compact-mode .geminichat-meta {",
            "  display: flex;",
            "  flex-direction: column;",
            "  align-items: flex-start;",
            "  justify-content: flex-start;",
            "  padding-top: 2px;",
            "}",
            ".geminichat-compact-mode .geminichat-name-row {",
            "  line-height: 24px;",
            "  margin: 0 0 3px 0;",
            "}",
            ".geminichat-compact-mode .geminichat-model-row {",
            "  line-height: 15px;",
            "  margin: 0;",
            "}"
          ].join(" ");
        };

        const detectModelName = () => {
          const inputBox = document.querySelector('[data-testid="agent-input-box"]');
          if (!inputBox) return "";
          const btns = inputBox.querySelectorAll("button, [role='button']");
          const modelPattern = /(gemini|claude|gpt|hydrogen|argon|neon|sonnet|opus|flash|pro|thinking)/i;
          for (let i = 0; i < btns.length; i += 1) {
            const rawText = (btns[i].innerText || btns[i].textContent || "").replace(/\\s+/g, " ").trim();
            if (rawText.length >= 3 && rawText.length <= 64 && modelPattern.test(rawText)) {
              return rawText;
            }
          }
          return "";
        };

        const isUserMessageNode = (node) => {
          if (!node || node.nodeType !== 1) return false;
          if (node.matches('[role="article"][aria-label="User message"], [data-testid="user-input-step"]')) {
            return true;
          }
          return Boolean(node.querySelector('[role="article"][aria-label="User message"], [data-testid="user-input-step"]'));
        };

        const isHorizontalLayoutNode = (el) => {
          if (!el || el.nodeType !== 1) return false;
          const cs = getComputedStyle(el);
          if (cs.display === "grid" || cs.display === "inline-grid") return true;
          if (cs.display.includes("flex") && cs.flexDirection.startsWith("row")) return true;
          return false;
        };

        const resolveSafeVerticalTurnContainer = (rootNode) => {
          let curr = rootNode;
          for (let depth = 0; curr && depth < 6; depth += 1) {
            if (isHorizontalLayoutNode(curr)) {
              const candidates = Array.from(curr.children).filter((child) => {
                if (!child || child.nodeType !== 1) return false;
                if (
                  child.classList.contains("geminichat-header") ||
                  child.classList.contains("geminichat-avatar-col")
                ) {
                  return false;
                }
                if (isUserMessageNode(child) || child.querySelector('[data-testid="agent-input-box"], textarea, [contenteditable="true"]')) {
                  return false;
                }
                const r = child.getBoundingClientRect();
                if (r.width < 160 || r.height < 20) return false;
                return Boolean(
                  child.matches('[data-markdown-root], .leading-relaxed, [role="article"]') ||
                  child.querySelector('[data-testid="worked-for-collapsible"], [data-testid="thinking-collapsible-trigger"], [data-testid="tool-group-collapsible"], [data-markdown-root], .leading-relaxed, p, pre, ul, ol')
                );
              });
              if (candidates.length === 1) {
                curr = candidates[0];
                continue;
              }
              if (candidates.length > 1) {
                candidates.sort((a, b) => b.getBoundingClientRect().width - a.getBoundingClientRect().width);
                curr = candidates[0];
                continue;
              }
              return null;
            }

            const currRect = curr.getBoundingClientRect();
            const visibleChildren = Array.from(curr.children).filter((child) => {
              if (!child || child.nodeType !== 1) return false;
              if (child.classList.contains("geminichat-header") || child.classList.contains("geminichat-avatar-col")) {
                return false;
              }
              const cCs = getComputedStyle(child);
              if (cCs.display === "none" || cCs.visibility === "hidden") return false;
              const cr = child.getBoundingClientRect();
              return cr.width >= 10 && cr.height >= 10;
            });
            if (visibleChildren.length === 1) {
              const only = visibleChildren[0];
              const onlyRect = only.getBoundingClientRect();
              if (
                !isUserMessageNode(only) &&
                !only.querySelector('[data-testid="agent-input-box"]') &&
                onlyRect.width >= 180 &&
                onlyRect.height >= 20 &&
                (curr.matches('[data-testid="autoscroll-viewport"]') || onlyRect.left - currRect.left >= 16 || currRect.width - onlyRect.width >= 36)
              ) {
                curr = only;
                continue;
              }
            }
            break;
          }
          if (!curr || isHorizontalLayoutNode(curr) || curr.matches('[data-testid="autoscroll-viewport"]')) {
            return null;
          }
          return curr;
        };

        const isAssistantTurnNode = (node) => {
          if (!node || node.nodeType !== 1) return false;
          if (
            node.classList.contains("geminichat-header") ||
            node.classList.contains("geminichat-meta") ||
            node.classList.contains("geminichat-avatar-col") ||
            node.classList.contains("geminichat-name-row") ||
            node.classList.contains("geminichat-model-row")
          ) {
            return false;
          }
          const cs = getComputedStyle(node);
          if (cs.display === "none" || cs.visibility === "hidden" || cs.position === "fixed" || cs.position === "sticky") {
            return false;
          }
          if (isUserMessageNode(node)) return false;
          if (node.querySelector('[data-testid="agent-input-box"], textarea, [contenteditable="true"]')) {
            return false;
          }
          if (node.querySelector('[data-testid="tool-group-collapsible"], [data-testid="worked-for-collapsible"], [data-testid="thinking-collapsible-trigger"]')) {
            return true;
          }
          const article = node.matches('[role="article"]') ? node : node.querySelector('[role="article"]');
          if (article && article.getAttribute("aria-label") !== "User message") {
            return true;
          }
          const rect = node.getBoundingClientRect();
          if (rect.width < 180 || rect.height < 24) return false;
          return Boolean(node.querySelector("p, pre, ul, ol, h1, h2, h3, blockquote"));
        };

        const resolveTurnRootFromAnchor = (anchor, conv, excludeSelector) => {
          let curr = anchor;
          let best = anchor;
          while (curr && curr.parentElement && curr.parentElement !== conv) {
            const parent = curr.parentElement;
            if (
              parent.matches('[data-testid="autoscroll-viewport"], [role="log"], [role="feed"]') ||
              parent.querySelector('[data-testid="agent-input-box"], textarea, [contenteditable="true"]') ||
              isUserMessageNode(parent) ||
              parent.querySelectorAll('[role="article"]').length > 1 ||
              (excludeSelector && parent.querySelectorAll(excludeSelector).length > 1)
            ) {
              break;
            }
            const pCs = getComputedStyle(parent);
            if (pCs.overflowY === "auto" || pCs.overflowY === "scroll" || pCs.overflowY === "overlay") {
              break;
            }
            const currRect = curr.getBoundingClientRect();
            const parentRect = parent.getBoundingClientRect();
            if (currRect.width >= 180 && parentRect.width - currRect.width >= 36 && currRect.left - parentRect.left >= 16) {
              break;
            }
            best = parent;
            curr = parent;
          }
          return best;
        };

        const collectAssistantTurnNodes = (conv) => {
          const rawTurnSet = new Set();

          const aiAnchors = Array.from(
            conv.querySelectorAll('[data-testid="worked-for-collapsible"], [data-testid="thinking-collapsible-trigger"], [data-testid="tool-group-collapsible"]')
          );
          aiAnchors.forEach((anchor) => {
            if (anchor.closest('[data-testid="agent-input-box"]')) return;
            const turnRoot = resolveTurnRootFromAnchor(
              anchor,
              conv,
              '[data-testid="worked-for-collapsible"]'
            );
            if (turnRoot && !isUserMessageNode(turnRoot) && !turnRoot.querySelector('[data-testid="agent-input-box"]')) {
              rawTurnSet.add(turnRoot);
            }
          });

          let feedContainer = null;
          if (rawTurnSet.size > 0) {
            feedContainer = Array.from(rawTurnSet)[0].parentElement;
          } else {
            const userAnchor = conv.querySelector('[role="article"][aria-label="User message"], [data-testid="user-input-step"]');
            if (userAnchor) {
              const userTurn = resolveTurnRootFromAnchor(userAnchor, conv, '[role="article"][aria-label="User message"]');
              if (userTurn && userTurn.parentElement && userTurn.parentElement !== conv) {
                feedContainer = userTurn.parentElement;
              }
            }
          }

          if (feedContainer) {
            if (!feedContainer.dataset.geminiChatFeedObserved) {
              feedContainer.dataset.geminiChatFeedObserved = "1";
              const convObs = new MutationObserver(() => {
                if (window.__geminiChatScheduleApply) {
                  window.__geminiChatScheduleApply();
                }
              });
              convObs.observe(feedContainer, { childList: true });
            }

            Array.from(feedContainer.children).forEach((child) => {
              if (rawTurnSet.has(child)) return;
              if (isAssistantTurnNode(child)) {
                rawTurnSet.add(child);
              }
            });
          }

          const safeTurns = new Set();
          rawTurnSet.forEach((candidate) => {
            const safeNode = resolveSafeVerticalTurnContainer(candidate);
            if (safeNode && !isUserMessageNode(safeNode) && !safeNode.querySelector('[data-testid="agent-input-box"]')) {
              safeTurns.add(safeNode);
            }
          });

          // 按文档流顺序排序，保证 idx 稳定对应单条 AI 回复轮次
          const arr = Array.from(safeTurns);
          arr.sort((a, b) => {
            if (a === b) return 0;
            const pos = a.compareDocumentPosition(b);
            if (pos & Node.DOCUMENT_POSITION_FOLLOWING) return -1;
            if (pos & Node.DOCUMENT_POSITION_PRECEDING) return 1;
            return 0;
          });
          return arr;
        };

        const cleanupLegacyShittimAvatar = (turnEl) => {
          if (turnEl.classList.contains("shittim-discord-turn")) {
            turnEl.classList.remove("shittim-discord-turn");
          }
          turnEl.querySelectorAll(":scope > .shittim-gemini-header, :scope > .shittim-gemini-avatar-col, :scope > .shittim-gemini-name-row, :scope > .shittim-gemini-model-row, :scope > .shittim-gemini-avatar-header").forEach((el) => el.remove());
        };

        const cleanupTurn = (turnEl) => {
          turnEl.classList.remove("geminichat-discord-turn");
          turnEl.querySelectorAll(":scope > .geminichat-header, :scope > .geminichat-avatar-col, :scope > .geminichat-name-row, :scope > .geminichat-model-row").forEach((el) => el.remove());
        };

        const pickActiveConversationView = () => {
          const views = Array.from(document.querySelectorAll('div[data-testid="conversation-view"]'));
          let best = null;
          let bestArea = 0;
          for (const v of views) {
            const r = v.getBoundingClientRect();
            const cs = getComputedStyle(v);
            if (cs.display === "none" || cs.visibility === "hidden" || r.width < 200 || r.height < 150) {
              continue;
            }
            const area = r.width * r.height;
            if (area > bestArea) {
              bestArea = area;
              best = v;
            }
          }
          return best;
        };

        const resolveEffectiveNameForModel = (curCfg, baseModel) => {
          const globalName = (curCfg.speakerName || "Gemini").trim() || "Gemini";
          if (curCfg.perModelEnabled && curCfg.modelSettings && baseModel) {
            const m = curCfg.modelSettings[baseModel];
            if (m && typeof m.speakerName === "string" && m.speakerName.trim()) {
              return m.speakerName.trim();
            }
          }
          return globalName;
        };

        const resolveAvatarUrlForModel = (curCfg, baseModel) => {
          if (curCfg.perModelEnabled && curCfg.modelAvatarUrls && baseModel && curCfg.modelAvatarUrls[baseModel]) {
            return curCfg.modelAvatarUrls[baseModel];
          }
          return curCfg.defaultAvatarUrl || "";
        };

        const applyAvatars = () => {
          const cur = window.__geminiChatAvatarCfg;
          if (!cur || !cur.enabled || !cur.defaultAvatarUrl) {
            const oldStyle = document.getElementById("geminichat-avatar-style");
            if (oldStyle) oldStyle.remove();
            document.querySelectorAll(".geminichat-discord-turn").forEach((el) => el.classList.remove("geminichat-discord-turn"));
            document.querySelectorAll(".geminichat-header, .geminichat-avatar-col, .geminichat-name-row, .geminichat-model-row").forEach((el) => el.remove());
            return;
          }

          const sizePx = ${FIXED_AVATAR_SIZE};
          ensureStyle(sizePx);

          const conv = pickActiveConversationView();
          if (!conv) return;

          if (!conv.dataset.geminiChatAvatarObserved) {
            conv.dataset.geminiChatAvatarObserved = "1";
            const obs = new MutationObserver(() => {
              if (window.__geminiChatScheduleApply) {
                window.__geminiChatScheduleApply();
              }
            });
            obs.observe(conv, { childList: true, subtree: true });
            if (typeof ResizeObserver === "function") {
              const rObs = new ResizeObserver(() => {
                if (window.__geminiChatScheduleApply) {
                  window.__geminiChatScheduleApply();
                }
              });
              rObs.observe(conv);
            }
          }

          if (!window.__geminiChatConvContexts) {
            window.__geminiChatConvContexts = {};
            window.__geminiChatSetConvContext = (key, ctxData) => {
              window.__geminiChatConvContexts[key] = Object.assign({ pending: false }, ctxData || {});
              if (window.__geminiChatScheduleApply) {
                window.__geminiChatScheduleApply();
              }
            };
          }

          const extractConvId = () => {
            const uuidRe = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
            const urlMatch = (window.location.href || "").match(uuidRe);
            if (urlMatch) return urlMatch[0].toLowerCase();
            const elWithId = conv.closest("[data-conversation-id]") || document.querySelector("[data-conversation-id]");
            if (elWithId) {
              const m = (elWithId.getAttribute("data-conversation-id") || "").match(uuidRe);
              if (m) return m[0].toLowerCase();
            }
            return "";
          };

          const extractFirstUserSnippet = () => {
            const firstUser = conv.querySelector('[role="article"][aria-label="User message"], [data-testid="user-input-step"]');
            if (!firstUser) return "";
            const raw = (firstUser.innerText || firstUser.textContent || "").replace(/\\s+/g, " ").trim();
            return raw.slice(0, 48);
          };

          const convId = extractConvId();
          const snippet = extractFirstUserSnippet();
          const convKey = convId || snippet || "__empty__";

          if (window.__geminiChatLastConvKey !== convKey) {
            window.__geminiChatLastConvKey = convKey;
            if (window.__geminiChatScheduleApply) {
              setTimeout(window.__geminiChatScheduleApply, 160);
              setTimeout(window.__geminiChatScheduleApply, 360);
            }
          }

          if (convKey !== "__empty__") {
            const entry = window.__geminiChatConvContexts[convKey];
            if (!entry) {
              window.__geminiChatConvContexts[convKey] = { pending: true };
              console.log("__GEMINICHAT_QUERY__:" + JSON.stringify({ key: convKey, convId, snippet }));
            }
          }

          const ctx = window.__geminiChatConvContexts[convKey];
          const ctxReady = Boolean(ctx && !ctx.pending);

          const detectedLiveModel = detectModelName();
          let fallbackModelName = "Gemini";
          if (ctxReady) {
            if (ctx.modelName) {
              fallbackModelName = ctx.modelName;
            } else if (detectedLiveModel) {
              fallbackModelName = detectedLiveModel;
            }
          } else if (detectedLiveModel) {
            fallbackModelName = detectedLiveModel;
          }

          document.querySelectorAll(".shittim-discord-turn").forEach((el) => {
            cleanupLegacyShittimAvatar(el);
          });

          const resolveTurnContentMetrics = (turnEl) => {
            const turnRect = turnEl.getBoundingClientRect();
            const contentEl = turnEl.querySelector(
              '[data-testid="worked-for-collapsible"], [data-testid="thinking-collapsible-trigger"], [data-testid="tool-group-collapsible"], [data-markdown-root], .leading-relaxed, [role="article"]'
            );
            if (contentEl) {
              const cRect = contentEl.getBoundingClientRect();
              if (cRect.width >= 160 && cRect.left - turnRect.left > 20) {
                return {
                  effectiveLeft: cRect.left,
                  insetPx: Math.round(cRect.left - turnRect.left),
                  widthPx: Math.round(cRect.width)
                };
              }
            }
            return { effectiveLeft: turnRect.left, insetPx: 0, widthPx: 0 };
          };

          const rawTurns = collectAssistantTurnNodes(conv);
          const candidateTurns = rawTurns.filter((node) => {
            if (node.matches('[data-testid="autoscroll-viewport"]')) return false;
            for (const other of rawTurns) {
              if (other !== node && other.contains(node)) return false;
            }
            const cs = getComputedStyle(node);
            if (cs.display === "none" || cs.visibility === "hidden" || cs.position === "fixed" || cs.position === "sticky") return false;
            const r = node.getBoundingClientRect();
            return r.width >= 160 && r.height >= 24;
          });

          const WORK_BLOCK_SELECTOR =
            '[data-testid="worked-for-collapsible"], [data-testid="thinking-collapsible-trigger"], [data-testid="tool-group-collapsible"]';
          const isWorkBlockNode = (el) =>
            Boolean(el && (el.matches(WORK_BLOCK_SELECTOR) || el.querySelector(WORK_BLOCK_SELECTOR)));
          const userNodes = Array.from(
            conv.querySelectorAll('[role="article"][aria-label="User message"], [data-testid="user-input-step"]')
          );
          const timeline = [];
          userNodes.forEach((el) => timeline.push({ type: "user", el }));
          candidateTurns.forEach((el) => timeline.push({ type: "assistant", el }));
          timeline.sort((a, b) => {
            if (a.el === b.el) return a.type === "user" ? -1 : 1;
            const pos = a.el.compareDocumentPosition(b.el);
            if (pos & Node.DOCUMENT_POSITION_FOLLOWING) return -1;
            if (pos & Node.DOCUMENT_POSITION_PRECEDING) return 1;
            return 0;
          });
          const turns = [];
          let hasHeaderSinceLastUser = false;
          for (const item of timeline) {
            if (item.type === "user") {
              hasHeaderSinceLastUser = false;
              continue;
            }
            if (isWorkBlockNode(item.el)) {
              turns.push(item.el);
              hasHeaderSinceLastUser = true;
            } else if (!hasHeaderSinceLastUser) {
              turns.push(item.el);
              hasHeaderSinceLastUser = true;
            }
          }

          if (turns.length > 0) {
            const vhNow = window.innerHeight || 1;
            const sampleTurn =
              turns.find((t) => {
                const tr = t.getBoundingClientRect();
                return tr.bottom > 0 && tr.top < vhNow;
              }) || turns[0];
            const sampleMetrics = resolveTurnContentMetrics(sampleTurn);
            const viewportEl = conv.querySelector('[data-testid="autoscroll-viewport"]') || conv;
            let clipLeft = Math.max(conv.getBoundingClientRect().left, viewportEl.getBoundingClientRect().left);
            let anc = sampleTurn.parentElement;
            for (let d = 0; anc && d < 8 && anc !== conv; d += 1, anc = anc.parentElement) {
              const ox = getComputedStyle(anc).overflowX;
              if (ox === "hidden" || ox === "clip") {
                clipLeft = Math.max(clipLeft, anc.getBoundingClientRect().left);
              }
            }
            const leftSpace = sampleMetrics.effectiveLeft - clipLeft;
            conv.classList.toggle("geminichat-compact-mode", leftSpace < sizePx + 16);
          }

          const validTurnSet = new Set(turns);
          document.querySelectorAll(".geminichat-discord-turn").forEach((oldEl) => {
            if (!validTurnSet.has(oldEl)) {
              cleanupTurn(oldEl);
            }
          });

          const pendingLocks = [];
          let needMarkLegacyBaseline = false;
          const sessionRec = ctxReady && ctx.sessionRecord ? ctx.sessionRecord : null;
          const existingTurnsMap = (sessionRec && sessionRec.turns) || {};
          const isLegacyConv = Boolean(ctxReady && ctx.isLegacyConv);
          const legacyBaselineDone = Boolean(sessionRec && sessionRec.legacyBaselineDone);
          const dbNeverModifiedAfterInstall = Boolean(
            ctxReady && ctx.dbMtimeMs > 0 && ctx.installedAt > 0 && ctx.dbMtimeMs <= ctx.installedAt
          );

          turns.forEach((turnEl, idx) => {
            if (
              turnEl.classList.contains("geminichat-header") ||
              turnEl.classList.contains("geminichat-meta") ||
              turnEl.classList.contains("geminichat-avatar-col") ||
              turnEl.classList.contains("geminichat-name-row") ||
              turnEl.classList.contains("geminichat-model-row")
            ) {
              return;
            }
            if (isUserMessageNode(turnEl) || isHorizontalLayoutNode(turnEl)) {
              cleanupTurn(turnEl);
              return;
            }

            cleanupLegacyShittimAvatar(turnEl);
            turnEl.classList.add("geminichat-discord-turn");
            turnEl.querySelectorAll(":scope > .geminichat-avatar-col, :scope > .geminichat-name-row, :scope > .geminichat-model-row").forEach((el) => el.remove());

            const idxKey = String(idx);
            const lockedTurn = existingTurnsMap[idxKey];

            let turnModelName = fallbackModelName;
            let turnBaseModel = normalizeBaseModel(turnModelName);
            let turnSpeakerName = resolveEffectiveNameForModel(cur, turnBaseModel);

            if (lockedTurn) {
              // 已固化轮次：名字与模型锁定不变
              turnSpeakerName = lockedTurn.name || "Gemini";
              turnModelName = lockedTurn.model || fallbackModelName;
              turnBaseModel = lockedTurn.baseModel || normalizeBaseModel(turnModelName);
            } else if (ctxReady && ctx.sessionKey && ctx.sessionKey !== "__empty__") {
              const treatAsLegacy = isLegacyConv && (!legacyBaselineDone || dbNeverModifiedAfterInstall);
              if (treatAsLegacy) {
                turnSpeakerName = "Gemini";
                needMarkLegacyBaseline = true;
                const lockItem = {
                  idx,
                  name: "Gemini",
                  model: turnModelName,
                  baseModel: turnBaseModel,
                  legacy: true,
                };
                pendingLocks.push(lockItem);
                existingTurnsMap[idxKey] = lockItem;
              } else {
                // 新回复（新会话，或老会话在安装之后新增的回复）：优先取实时选择器模型，固化当前名字
                const liveModel = detectedLiveModel || fallbackModelName;
                turnModelName = liveModel;
                turnBaseModel = normalizeBaseModel(liveModel);
                turnSpeakerName = resolveEffectiveNameForModel(cur, turnBaseModel);
                const lockItem = {
                  idx,
                  name: turnSpeakerName,
                  model: turnModelName,
                  baseModel: turnBaseModel,
                  legacy: false,
                };
                pendingLocks.push(lockItem);
                existingTurnsMap[idxKey] = lockItem;
              }
            }

            const avatarUrl = resolveAvatarUrlForModel(cur, turnBaseModel);

            let headerEl = turnEl.querySelector(":scope > .geminichat-header");
            if (!headerEl) {
              headerEl = document.createElement("div");
              headerEl.className = "geminichat-header";

              const avatarCol = document.createElement("div");
              avatarCol.className = "geminichat-avatar-col";
              const img = document.createElement("img");
              img.className = "geminichat-avatar-img";
              img.src = avatarUrl;
              img.alt = turnSpeakerName;
              avatarCol.appendChild(img);

              const metaCol = document.createElement("div");
              metaCol.className = "geminichat-meta";

              const nameRow = document.createElement("div");
              nameRow.className = "geminichat-name-row";
              nameRow.textContent = turnSpeakerName;

              const modelRow = document.createElement("div");
              modelRow.className = "geminichat-model-row";
              modelRow.classList.toggle("is-hidden", cur.showModelName === false);
              modelRow.textContent = turnModelName;

              metaCol.appendChild(nameRow);
              metaCol.appendChild(modelRow);
              headerEl.appendChild(avatarCol);
              headerEl.appendChild(metaCol);
              turnEl.prepend(headerEl);
            } else {
              const img = headerEl.querySelector(".geminichat-avatar-img");
              if (img && img.src !== avatarUrl) {
                img.src = avatarUrl;
              }
              if (img && img.alt !== turnSpeakerName) {
                img.alt = turnSpeakerName;
              }
              const nameRow = headerEl.querySelector(".geminichat-name-row");
              if (nameRow && nameRow.textContent !== turnSpeakerName) {
                nameRow.textContent = turnSpeakerName;
              }
              const modelRow = headerEl.querySelector(".geminichat-model-row");
              if (modelRow) {
                modelRow.classList.toggle("is-hidden", cur.showModelName === false);
                if (modelRow.textContent !== turnModelName) {
                  modelRow.textContent = turnModelName;
                }
              }
            }

            const turnMetrics = resolveTurnContentMetrics(turnEl);
            if (turnMetrics.insetPx > 20) {
              const nextInset = turnMetrics.insetPx + "px";
              const nextWidth = turnMetrics.widthPx + "px";
              if (headerEl.style.getPropertyValue("--geminichat-header-inset") !== nextInset) {
                headerEl.style.setProperty("--geminichat-header-inset", nextInset);
              }
              if (headerEl.style.getPropertyValue("--geminichat-header-width") !== nextWidth) {
                headerEl.style.setProperty("--geminichat-header-width", nextWidth);
              }
            } else {
              headerEl.style.removeProperty("--geminichat-header-inset");
              headerEl.style.removeProperty("--geminichat-header-width");
            }
          });

          if (ctxReady && ctx.sessionKey && (pendingLocks.length > 0 || (isLegacyConv && !legacyBaselineDone && turns.length > 0))) {
            if (!ctx.sessionRecord) ctx.sessionRecord = { legacyBaselineDone: false, legacyTurnCount: 0, turns: {} };
            ctx.sessionRecord.turns = existingTurnsMap;
            if (needMarkLegacyBaseline) {
              ctx.sessionRecord.legacyBaselineDone = true;
              ctx.sessionRecord.legacyTurnCount = Math.max(Number(ctx.sessionRecord.legacyTurnCount || 0), turns.length);
            }
            console.log(
              "__GEMINICHAT_LOCK_TURNS__:" +
                JSON.stringify({
                  sessionKey: ctx.sessionKey,
                  markLegacyBaseline: needMarkLegacyBaseline,
                  legacyTurnCount: turns.length,
                  locks: pendingLocks,
                })
            );
          }
        };

        if (!window.__geminiChatObserverInstalled) {
          window.__geminiChatObserverInstalled = true;
          let timerId = null;
          let lastRunAt = 0;
          const scheduleApply = () => {
            const now = Date.now();
            if (now - lastRunAt >= 200 && !timerId) {
              lastRunAt = now;
              requestAnimationFrame(applyAvatars);
              return;
            }
            if (timerId) return;
            timerId = setTimeout(() => {
              timerId = null;
              lastRunAt = Date.now();
              requestAnimationFrame(applyAvatars);
            }, 200);
          };
          window.__geminiChatScheduleApply = scheduleApply;

          const themeObs = new MutationObserver(scheduleApply);
          themeObs.observe(document.documentElement, {
            attributes: true,
            attributeFilter: ["class", "style", "data-theme", "data-color-mode"]
          });
          if (document.body) {
            themeObs.observe(document.body, {
              attributes: true,
              attributeFilter: ["class", "style", "data-theme", "data-color-mode"]
            });
          }
          if (window.matchMedia) {
            const mq = window.matchMedia("(prefers-color-scheme: dark)");
            if (typeof mq.addEventListener === "function") {
              mq.addEventListener("change", scheduleApply);
            }
          }

          window.addEventListener("scroll", scheduleApply, { capture: true, passive: true });
          window.addEventListener("click", () => setTimeout(scheduleApply, 160), true);

          // 监听 React SPA 首次挂载 conversation-view 或切页重建 DOM
          const mountTarget = document.body || document.documentElement;
          if (mountTarget) {
            const mountObs = new MutationObserver(() => {
              if (document.querySelector('div[data-testid="conversation-view"]:not([data-gemini-chat-avatar-observed="1"])')) {
                scheduleApply();
              }
            });
            mountObs.observe(mountTarget, { childList: true, subtree: true });
          }

          setTimeout(scheduleApply, 350);
          setTimeout(scheduleApply, 1200);
        }

        applyAvatars();
      })();
    `;

    void targetWc.executeJavaScript(script).catch(() => {});
  };

  const onConsoleMessage = (eventOrLevel, _level, messageArg) => {
    const message =
      typeof eventOrLevel === "object" && eventOrLevel !== null
        ? eventOrLevel.message
        : messageArg;
    if (typeof message !== "string") {
      return;
    }

    if (message.startsWith("__GEMINICHAT_QUERY__:")) {
      try {
        const q = JSON.parse(message.slice("__GEMINICHAT_QUERY__:".length));
        const ctx = resolveConversationContext(q);
        if (!win.isDestroyed() && targetWc && !targetWc.isDestroyed()) {
          const call = `window.__geminiChatSetConvContext && window.__geminiChatSetConvContext(${JSON.stringify(
            q.key || ""
          )}, ${JSON.stringify(ctx)});`;
          void targetWc.executeJavaScript(call).catch(() => {});
        }
      } catch (_) {
        // Ignore malformed query
      }
      return;
    }

    if (message.startsWith("__GEMINICHAT_LOCK_TURNS__:")) {
      try {
        const payload = JSON.parse(message.slice("__GEMINICHAT_LOCK_TURNS__:".length));
        persistTurnLocks(payload);
      } catch (_) {
        // Ignore malformed lock payload
      }
    }
  };

  const onDidFinishLoad = () => {
    const cfg = loadConfig();
    syncToRenderer(cfg, resolveAllAvatarUrls(cfg));
  };

  if (targetWc && !targetWc.isDestroyed()) {
    targetWc.on("console-message", onConsoleMessage);
    targetWc.on("did-finish-load", onDidFinishLoad);
    targetWc.on("did-navigate-in-page", onDidFinishLoad);
    if (!targetWc.isLoading() && isRealAppUrl(targetWc.getURL())) {
      const cfg = loadConfig();
      syncToRenderer(cfg, resolveAllAvatarUrls(cfg));
    }
  }

  return {
    applyConfig(nextCfg, preResolvedAvatars) {
      syncToRenderer(nextCfg, preResolvedAvatars);
    },
    dispose() {
      try {
        if (!win.isDestroyed() && targetWc && !targetWc.isDestroyed()) {
          targetWc.off("did-finish-load", onDidFinishLoad);
          targetWc.off("did-navigate-in-page", onDidFinishLoad);
          targetWc.off("console-message", onConsoleMessage);
        }
      } catch (_) {
        // Ignore destroyed webContents
      }
    },
  };
}

/**
 * 挂载单个 Hub 窗口（支持 BaseWindow + WebContentsView 与 BrowserWindow）
 * @param {import('electron').BrowserWindow | import('electron').BaseWindow} win
 */
function attachToWindow(win) {
  if (!win || win.isDestroyed() || win.__geminiChatAvatarAttached) {
    return;
  }
  const targetWc = getTargetHubWebContents(win);
  if (!targetWc || (typeof targetWc.isDestroyed === "function" && targetWc.isDestroyed())) {
    // hubWcv 可能尚未绑定到 BaseWindow，暂不标记，待下一 tick 重试
    return;
  }
  win.__geminiChatAvatarAttached = true;

  const avatarCtrl = setupAvatarController(win);

  const controllerHandle = {
    applyConfig(nextCfg, preResolvedAvatars) {
      avatarCtrl.applyConfig(nextCfg, preResolvedAvatars);
    },
  };
  activeWindowControllers.add(controllerHandle);

  win.once("closed", () => {
    activeWindowControllers.delete(controllerHandle);
    avatarCtrl.dispose();
  });
}

/**
 * 启动防双开同步：若同时安装了什亭之匣且本插件处于启用状态，确保 shittim-config.json 的 showGeminiAvatar 为 false
 */
function syncInitialShittimMutualExclusion() {
  try {
    const cfg = loadConfig();
    if (!cfg || cfg.enabled === false) {
      return;
    }
    const geminiCfgDir =
      process.env.AG_GEMINICHAT_CONFIG_DIR && process.env.AG_GEMINICHAT_CONFIG_DIR.trim()
        ? process.env.AG_GEMINICHAT_CONFIG_DIR.trim()
        : path.join(os.homedir(), ".gemini", "config");
    const shittimRoot = path.join(geminiCfgDir, "plugins", "antigravity-shittim-chest");
    if (!fs.existsSync(path.join(shittimRoot, "plugin.json"))) {
      return;
    }
    const rootCfgPath = path.join(geminiCfgDir, "config.json");
    if (fs.existsSync(rootCfgPath)) {
      const rootCfg = JSON.parse(fs.readFileSync(rootCfgPath, "utf8"));
      if (rootCfg?.plugins?.["antigravity-shittim-chest"]?.enabled === false) {
        return;
      }
    }
    const shittimCfgPath =
      process.env.AG_SHITTIM_USER_DATA_DIR && process.env.AG_SHITTIM_USER_DATA_DIR.trim()
        ? path.join(process.env.AG_SHITTIM_USER_DATA_DIR.trim(), "shittim-config.json")
        : path.join(path.dirname(getUserDataDir()), "shittim-config.json");
    if (!fs.existsSync(shittimCfgPath)) {
      return;
    }
    const shittimCfg = JSON.parse(fs.readFileSync(shittimCfgPath, "utf8"));
    if (shittimCfg && typeof shittimCfg === "object" && shittimCfg.showGeminiAvatar !== false) {
      shittimCfg.showGeminiAvatar = false;
      fs.writeFileSync(shittimCfgPath, JSON.stringify(shittimCfg, null, 2), "utf8");
    }
  } catch (_) {
    // Ignore cross-plugin sync failures
  }
}

/**
 * 入口函数：由 dist/main.js 挂载调用，独立运行且可与其他补丁共存
 */
function attachGeminiChatAvatar() {
  if (globalThis.__geminiChatAvatarGlobalHooked) {
    return;
  }
  globalThis.__geminiChatAvatarGlobalHooked = true;

  // 确保首次加载即建立历史会话基线、防双开互斥与配置文件目录监听
  loadSessionStore();
  syncInitialShittimMutualExclusion();
  startConfigWatcher();

  const scanAndAttachHubWindows = () => {
    try {
      for (const win of listCandidateHubWindows()) {
        attachToWindow(win);
      }
    } catch (_) {
      // Ignore if called before windows exist
    }
  };

  scanAndAttachHubWindows();

  electron.app.on("browser-window-created", (_event, win) => {
    attachToWindow(win);
    setImmediate(scanAndAttachHubWindows);
  });

  // 关键：Antigravity 2.34.0 使用 BaseWindow + WebContentsView，不触发 browser-window-created，
  // 通过 web-contents-created + 下一 tick 扫描 Hub 窗口精确挂载到 hubWcv。
  electron.app.on("web-contents-created", (_event, wc) => {
    setImmediate(scanAndAttachHubWindows);
    if (wc && typeof wc.on === "function" && !(typeof wc.isDestroyed === "function" && wc.isDestroyed())) {
      wc.on("did-finish-load", scanAndAttachHubWindows);
    }
  });

  if (typeof electron.app.whenReady === "function") {
    electron.app
      .whenReady()
      .then(() => {
        setTimeout(scanAndAttachHubWindows, 800);
        setTimeout(scanAndAttachHubWindows, 2500);
      })
      .catch(() => {});
  }
}
