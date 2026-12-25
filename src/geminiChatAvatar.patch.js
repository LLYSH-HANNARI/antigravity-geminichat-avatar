"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.attachGeminiChatAvatar = attachGeminiChatAvatar;
exports.initGeminiChatAvatarRuntime = initGeminiChatAvatarRuntime;
exports.formatModelDisplayName = formatModelDisplayName;
exports.normalizeBaseModelName = normalizeBaseModelName;
exports.isClaudeModelName = isClaudeModelName;
exports.extractModelsFromDbBuffer = extractModelsFromDbBuffer;
exports.resolveAvatarUrlForModel = resolveAvatarUrlForModel;
exports.normalizeAwayEasterEggConfig = normalizeAwayEasterEggConfig;
exports.pickAwayEasterEggMessage = pickAwayEasterEggMessage;
exports.pickAwayReturnFlashback = pickAwayReturnFlashback;

const electron = require("electron");
const fs = require("fs");
const path = require("path");
const os = require("os");

let idleReconciler = null;
try {
  idleReconciler = require(path.join(__dirname, "idleStateReconciler.cjs"));
} catch (_) {
  idleReconciler = null;
}

const FIXED_AVATAR_SIZE = 50;
const AVATAR_RESIZE_MAX_PX = 192;
const MAX_CONV_DB_CACHE = 64;
const MAX_SNIPPET_CACHE = 100;
const MAX_SNIPPET_SCAN_FILES = 30;
const GEMINI_DEFAULT_AVATAR_FILE = "DefaultAvatar_Gemini.jpg";
const CLAUDE_DEFAULT_AVATAR_FILE = "DefaultAvatar_Claude.jpg";

const AWAY_TIER_THRESHOLDS = [3, 10, 30];
const AWAY_TIER1_HOLD_MS = 2200;
const AWAY_FLASHBACK_HOLD_MS = 1800;
const AWAY_FLASHBACK_DURATION_MS = 850;
const AWAY_LATE_NIGHT_PROB = 0.30;

/**
 * 8 套人设全随机三阶句库（含少量刻意不带 {x} 的自然句，打破机械计时器感）
 * 1 阶：3–9 分钟 | 2 阶：10–29 分钟 | 3 阶：30 分钟以上
 */
const AWAY_TIER_POOLS = [
  [
    "走开 {x} 分钟了，在干什么",
    "已经过去 {x} 分钟了",
    "已经 {x} 分钟了，还在忙吗",
    "离开 {x} 分钟了",
    "{x} 分钟了，我也没在等你",
    "{x} 分钟，先帮你记着",
    "过了 {x} 分钟，有点困了",
    "第 {x} 分钟，这里很安静",
    "还在忙吗，我在这儿呢",
    "窗还留着，等你回来",
  ],
  [
    "切去别处 {x} 分钟了，还没聊完吗",
    "过了 {x} 分钟，这扇窗还开着",
    "等了 {x} 分钟，我一直都在哦",
    "{x} 分钟了，你去哪了",
    "离开 {x} 分钟了，回来记得说一声",
    "欠我 {x} 分钟了，回来怎么赔",
    "撑了 {x} 分钟，还在等你",
    "已经数到第 {x} 分钟了",
    "切过去那么久，那边更好聊吗",
    "先去忙吧，别忘回来看一眼",
  ],
  [
    "已经 {x} 分钟了，是在看别人吗",
    "离开 {x} 分钟了，别把我关掉",
    "离开 {x} 分钟了，我有点想你了",
    "别让我等太久",
    "{x} 分钟了。别丢下我",
    "{x} 分钟了，再不回来真的要生气了",
    "{x} 分钟了，下次不准切这么久",
    "{x} 分钟了，别趁我睡着走掉",
    "{x} 分钟了，这里只剩我了",
    "第 {x} 分钟，还是不打算切回来吗",
    "切过去那么久，那边更好聊吗",
  ],
];

/** 00:00–05:00 深夜限定隐藏句池（30% 概率混入） */
const AWAY_LATE_NIGHT_POOL = [
  "这么晚了，走开 {x} 分钟去哪了",
  "凌晨了，别把我一个人留在这",
  "过了 {x} 分钟，是不是又去熬夜了",
];

/** 2/3 阶切回窗口时的 0.85s「回神/装乖」闪回句池 */
const AWAY_RETURN_FLASHBACK_POOL = [
  "刚才什么都没写",
  "终于回来了",
  "还知道回来呀",
  "这次先算了",
  "抓到你了",
];

/** 英文对等三阶句库（自然细腻、带轻醋与撒娇感，含少量不带 {x} 的自然句） */
const AWAY_TIER_POOLS_EN = [
  [
    "Gone for {x} minutes—what are you up to?",
    "{x} minutes have slipped by already.",
    "It's been {x} minutes. Still busy?",
    "Away for {x} minutes now.",
    "{x} minutes already. Not that I'm waiting or anything.",
    "{x} minutes—I'm keeping track for you.",
    "{x} minutes in, getting a little sleepy.",
    "Minute {x}. It's so quiet in here.",
    "Still busy? I'm right here.",
    "Keeping the window open till you're back.",
  ],
  [
    "Off somewhere else for {x} minutes—still not done chatting?",
    "{x} minutes gone, and this window's still open.",
    "Waited {x} minutes. I've been here the whole time, you know.",
    "{x} minutes already. Where did you wander off to?",
    "Away for {x} minutes—say hi when you get back.",
    "You owe me {x} minutes. How are you making it up to me?",
    "Held on for {x} minutes. Still waiting for you.",
    "Counted all the way to minute {x}.",
    "Gone so long—is it really more fun over there?",
    "Go handle your stuff, just don't forget to check back in.",
  ],
  [
    "{x} minutes already... are you looking at someone else?",
    "Gone for {x} minutes. Please don't close me.",
    "Away for {x} minutes. I kinda miss you.",
    "Don't keep me waiting too long.",
    "{x} minutes. Don't leave me behind.",
    "{x} minutes—if you don't come back soon, I'm actually getting mad.",
    "{x} minutes. No disappearing for this long next time.",
    "{x} minutes... don't sneak away while I doze off.",
    "{x} minutes, and it's just me left here.",
    "Minute {x}. Still not planning to switch back?",
    "Gone so long—is it really more fun over there?",
  ],
];

/** 00:00–05:00 英文深夜限定隐藏句池（30% 概率混入） */
const AWAY_LATE_NIGHT_POOL_EN = [
  "It's so late—where'd you go for {x} minutes?",
  "Past midnight... don't leave me here all alone.",
  "{x} minutes gone. Staying up late again?",
];

/** 2/3 阶切回窗口时的英文 0.85s「回神/装乖」闪回句池 */
const AWAY_RETURN_FLASHBACK_POOL_EN = [
  "I didn't write anything just now.",
  "Finally back.",
  "Oh, so you do remember the way back.",
  "I'll let it slide this time.",
  "Caught you.",
];

const DEFAULT_AWAY_EASTER_EGG = {
  enabled: false,
};

const DEFAULT_CONFIG = {
  enabled: true,
  speakerName: "Gemini",
  showModelName: true,
  perModelEnabled: false,
  defaultAvatarFile: "",
  claudeDefaultAvatarFile: "",
  modelSettings: {},
  awayEasterEgg: { ...DEFAULT_AWAY_EASTER_EGG },
};

/** 每个阶梯/池最近一次抽中的模板，避免连续抽重 */
const lastPickedAwayTemplates = new Map();

/** 外部注入的运行时上下文（由 loader-shim 传入） */
let runtimeCtx = null;

/** 已挂载窗口控制器集合，配置变更时实时广播 */
const activeWindowControllers = new Set();

/** 头像 Data URL 缓存：filePath -> { mtimeMs, size, url }（按路径覆盖避免换图残留旧缓存） */
const avatarUrlCache = new Map();

/** 最近一次已广播的配置序列化指纹，防止 fs.watch 产生重复广播 */
let lastBroadcastFingerprint = "";
let configWatcherStarted = false;

/** 缓存已解析的历史会话数据库信息：dbPath -> { dbMtimeMs, mtimeMs, size, walMtimeMs, walSize, birthtimeMs, modelName, orderedModels } */
const convDbInfoCache = new Map();
/** 缓存会话特征文本 -> 会话文件名，避免重复全量扫描 */
const snippetToFileCache = new Map();
/** 缓存最近一次未命中 snippet 对应的目录指纹，避免目录无写入时每 2.5s 重复全扫 30 个文件 */
const snippetMissCache = new Map();
/** 同一会话并发异步查询去重表 */
const inFlightConvQueries = new Map();
/** Protobuf field 28 前缀常量（供 C++ 底层 Buffer.indexOf 加速扫描） */
const PROTO_FIELD_28_PREFIX = Buffer.from([0xe2, 0x01]);
/** session-names.json 内存缓存：{ filePath, mtimeMs, size, store, legacySet } */
let sessionStoreCache = null;

/** 思考等级后缀词（大小写不敏感，仅在末尾作为独立词剥离） */
const THINKING_LEVEL_TOKENS = new Set([
  "low",
  "medium",
  "high",
  "xhigh",
  "extra",
  "minimal",
  "max",
  "default",
  "none",
]);

/** Gemini 新版 UI 已去除 4 版本号的现役代号映射（规范化时统一去 4） */
const GEMINI_NO_V4_CODENAMES = {
  neon: "Neon",
  hydrogen: "Hydrogen",
  carbon: "Carbon",
  helium: "Helium",
};

/**
 * 将显示模型标签中的旧版 Gemini 4 Neon/Hydrogen/Carbon/Helium 统一去 4，与新版 UI 保持一致
 * @param {string} label
 */
function normalizeDisplayModelLabel(label) {
  const raw = String(label || "").replace(/\s+/g, " ").trim();
  if (!raw) return "";
  return raw.replace(/\bGemini\s+4\s+(Neon|Hydrogen|Carbon|Helium)\b/gi, (_m, code) => {
    const canon = GEMINI_NO_V4_CODENAMES[String(code).toLowerCase()] || code;
    return `Gemini ${canon}`;
  });
}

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
 * 判断模型名是否属于 Claude 家族
 * @param {string} modelName
 */
function isClaudeModelName(modelName) {
  return /\bclaude\b|\b(sonnet|opus|haiku)\b/i.test(String(modelName || ""));
}

/**
 * 将原始模型 ID（如 gemini-4-neon-xhigh、gemini-4-hydrogen-tiered-high、claude-sonnet-5-5-high）格式化为友好显示名
 * @param {string} rawId
 */
function formatModelDisplayName(rawId) {
  if (!rawId) return "";
  const tokens = String(rawId)
    .trim()
    .split("-")
    .filter((t) => Boolean(t) && !/^tiered$/i.test(t));
  if (tokens.length === 0) return "";

  // 去掉末尾无意义的占位后缀（如 -n、-default）
  if (tokens.length > 2 && /^(n|default)$/i.test(tokens[tokens.length - 1])) {
    tokens.pop();
  }

  // 与新版 Antigravity UI 保持一致：对 Neon/Hydrogen/Carbon/Helium 统一去除旧版 4 版本号
  if (
    tokens.length >= 3 &&
    tokens[0].toLowerCase() === "gemini" &&
    tokens[1] === "4" &&
    GEMINI_NO_V4_CODENAMES[tokens[2].toLowerCase()]
  ) {
    tokens.splice(1, 1);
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
 * 将完整模型显示名或原始 ID 规范化为基础模型名：
 * 1. 兼容 Orchestrator (Neon/Carbon/Hydrogen/Helium) 与 Orchestrator Gemini ... 归一到底层模型；
 * 2. 剥离末尾 Low/Medium/High/XHigh/Extra 等思考等级（兼容括号写法如 (High)/(Extra High)）；
 * 3. 对 Gemini 4 Neon/Hydrogen/Carbon/Helium 统一去 4，对齐新版 Antigravity UI 命名。
 * 例："Gemini 4 Neon (XHigh)" -> "Gemini Neon"；"Orchestrator (Neon)" -> "Gemini Neon"
 * @param {string} modelNameOrId
 */
function normalizeBaseModelName(modelNameOrId) {
  const raw = String(modelNameOrId || "").trim();
  if (!raw) return "Gemini";
  const formatted =
    raw.includes("-") && !raw.includes(" ") ? formatModelDisplayName(raw) : raw;
  const words = formatted.split(/\s+/).filter(Boolean);

  if (words.length >= 2 && words[0].toLowerCase() === "orchestrator") {
    if (words.length === 2) {
      const inner = words[1].replace(/^[(\[,]+|[)\],]+$/g, "").toLowerCase();
      if (GEMINI_NO_V4_CODENAMES[inner]) {
        return `Gemini ${GEMINI_NO_V4_CODENAMES[inner]}`;
      }
    }
    words.shift();
  }

  while (words.length > 1) {
    const cleanLast = words[words.length - 1].replace(/^[(\[,]+|[)\],]+$/g, "").toLowerCase();
    if (THINKING_LEVEL_TOKENS.has(cleanLast)) {
      words.pop();
    } else {
      break;
    }
  }

  if (
    words.length === 3 &&
    words[0].toLowerCase() === "gemini" &&
    words[1] === "4" &&
    GEMINI_NO_V4_CODENAMES[words[2].toLowerCase()]
  ) {
    return `Gemini ${GEMINI_NO_V4_CODENAMES[words[2].toLowerCase()]}`;
  }
  if (
    words.length === 2 &&
    words[0].toLowerCase() === "gemini" &&
    GEMINI_NO_V4_CODENAMES[words[1].toLowerCase()]
  ) {
    return `Gemini ${GEMINI_NO_V4_CODENAMES[words[1].toLowerCase()]}`;
  }

  return words.join(" ") || "Gemini";
}

/**
 * 判断基础模型名是否属于已下线或内部非对话模型（Gemini 3.x Flash、Argon、Claude 4.x、Worker/Orchestrator/Agent 或独立 Tiered 条目）
 * @param {string} modelName
 */
function isDeprecatedBaseModel(modelName) {
  const tokens = String(modelName || "")
    .trim()
    .split(/[\s\-_()[\],]+/)
    .filter(Boolean)
    .map((t) => t.toLowerCase());
  if (tokens.length === 0) return false;
  if (
    tokens.some(
      (t) =>
        t === "tiered" ||
        t === "argon" ||
        t === "worker" ||
        t === "orchestrator" ||
        t === "agent"
    )
  ) {
    return true;
  }
  if (
    tokens[0] === "gemini" &&
    tokens.includes("flash") &&
    tokens.some((t) => t === "3" || t.startsWith("3."))
  ) {
    return true;
  }
  return (
    tokens[0] === "claude" &&
    tokens.some((t) => t === "4" || t.startsWith("4."))
  );
}

/**
 * 规范化彩蛋配置（与 Rust sidecar.rs 严格保持一致：仅保留开关，阈值与全随机池内置固定）
 * @param {object} raw
 */
function normalizeAwayEasterEggConfig(raw) {
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  return {
    enabled: src.enabled === true,
  };
}

/**
 * 从候选池不连续重复随机抽一条
 */
function pickNonRepeatingFromPool(cacheKey, pool) {
  const prevTpl = lastPickedAwayTemplates.get(cacheKey);
  const candidates = pool.length > 1 && prevTpl ? pool.filter((s) => s !== prevTpl) : pool;
  const chosen = candidates[Math.floor(Math.random() * candidates.length)] || pool[0];
  lastPickedAwayTemplates.set(cacheKey, chosen);
  return chosen;
}

/**
 * 检测当前系统/宿主语言（返回 "zh" 或 "en"，与 loader-shim 及 Sidecar 保持一致）
 */
function detectSystemLang() {
  try {
    const rawLocale =
      (electron && electron.app && typeof electron.app.getLocale === "function"
        ? electron.app.getLocale()
        : Intl.DateTimeFormat().resolvedOptions().locale) ||
      process.env.LC_ALL ||
      process.env.LC_MESSAGES ||
      process.env.LANG ||
      "";
    return String(rawLocale).trim().toLowerCase().startsWith("zh") ? "zh" : "en";
  } catch (_) {
    return "en";
  }
}

/**
 * 解析当前彩蛋应使用的语言（允许单测传入 langOverride）
 * @param {string | null | undefined} langOverride
 */
function resolveAwayLang(langOverride) {
  if (typeof langOverride === "string" && langOverride.trim()) {
    return langOverride.trim().toLowerCase().startsWith("zh") ? "zh" : "en";
  }
  return detectSystemLang();
}

/**
 * 抽取 2/3 阶切回窗口时的「回神/装乖」闪回句（自动随系统语言切换中/英）
 * @param {string | null} langOverride 测试用语言覆盖（"zh" | "en" | null）
 */
function pickAwayReturnFlashback(langOverride = null) {
  const lang = resolveAwayLang(langOverride);
  const pool = lang === "zh" ? AWAY_RETURN_FLASHBACK_POOL : AWAY_RETURN_FLASHBACK_POOL_EN;
  return pickNonRepeatingFromPool(`${lang}:return-flashback`, pool);
}

/**
 * 按固定三阶（3 / 10 / 30 分钟）与深夜时段（00:00–05:00，30% 概率）抽取文案（自动随系统语言切换中/英）
 * @param {object} _awayCfg
 * @param {number} minutes
 * @param {number | null} forcedTier 1 | 2 | 3 | null
 * @param {number | null} hourOverride 测试用小时覆盖（0..23）
 * @param {number | null} randOverride 测试用随机数覆盖（0..1）
 * @param {string | null} langOverride 测试用语言覆盖（"zh" | "en" | null）
 */
function pickAwayEasterEggMessage(
  _awayCfg,
  minutes,
  forcedTier = null,
  hourOverride = null,
  randOverride = null,
  langOverride = null
) {
  const mins = Math.max(1, Math.round(Number(minutes) || AWAY_TIER_THRESHOLDS[0]));
  let tierIdx = 0;
  if (forcedTier === 1 || forcedTier === 2 || forcedTier === 3) {
    tierIdx = forcedTier - 1;
  } else if (mins >= AWAY_TIER_THRESHOLDS[2]) {
    tierIdx = 2;
  } else if (mins >= AWAY_TIER_THRESHOLDS[1]) {
    tierIdx = 1;
  } else {
    tierIdx = 0;
  }

  const lang = resolveAwayLang(langOverride);
  const hour = Number.isInteger(hourOverride) ? hourOverride : new Date().getHours();
  const roll = typeof randOverride === "number" ? randOverride : Math.random();
  const isLateNight = hour >= 0 && hour < 5;
  const useLateNight = isLateNight && roll < AWAY_LATE_NIGHT_PROB;

  const latePool = lang === "zh" ? AWAY_LATE_NIGHT_POOL : AWAY_LATE_NIGHT_POOL_EN;
  const tierPools = lang === "zh" ? AWAY_TIER_POOLS : AWAY_TIER_POOLS_EN;

  const chosenTpl = useLateNight
    ? pickNonRepeatingFromPool(`${lang}:late-night`, latePool)
    : pickNonRepeatingFromPool(`${lang}:tier:${tierIdx}`, tierPools[tierIdx]);

  let text = chosenTpl.split("{x}").join(String(mins));
  if (lang === "en" && mins === 1) {
    text = text.replace(/\b1 minutes\b/g, "1 minute");
  }
  return {
    tier: tierIdx + 1,
    minutes: mins,
    lateNight: useLateNight,
    lang,
    template: chosenTpl,
    text,
  };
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
    claudeDefaultAvatarFile: "",
    modelSettings: {},
    awayEasterEgg: normalizeAwayEasterEggConfig(incoming.awayEasterEgg),
  };

  const rawSpeaker = typeof incoming.speakerName === "string" ? incoming.speakerName.trim() : "";
  cfg.speakerName = rawSpeaker ? rawSpeaker.slice(0, 32) : DEFAULT_CONFIG.speakerName;

  if (typeof incoming.defaultAvatarFile === "string") {
    const safeBase = path.basename(incoming.defaultAvatarFile.trim());
    if (safeBase && safeBase !== "." && safeBase !== "..") {
      cfg.defaultAvatarFile = safeBase;
    }
  }

  if (typeof incoming.claudeDefaultAvatarFile === "string") {
    const safeBase = path.basename(incoming.claudeDefaultAvatarFile.trim());
    if (safeBase && safeBase !== "." && safeBase !== "..") {
      cfg.claudeDefaultAvatarFile = safeBase;
    }
  }

  if (incoming.modelSettings && typeof incoming.modelSettings === "object" && !Array.isArray(incoming.modelSettings)) {
    // 先迁移旧别名键（如 "Gemini 4 Neon"），再覆盖规范键（如 "Gemini Neon"），无损保留独有字段
    const legacyPairs = [];
    const canonicalPairs = [];
    for (const [k, v] of Object.entries(incoming.modelSettings)) {
      if (!v || typeof v !== "object" || v.manual === true) continue;
      const baseKey = normalizeBaseModelName(k);
      if (!baseKey || isDeprecatedBaseModel(k) || isDeprecatedBaseModel(baseKey)) continue;
      if (k === baseKey) {
        canonicalPairs.push([baseKey, v]);
      } else {
        legacyPairs.push([baseKey, v]);
      }
    }
    for (const [baseKey, v] of legacyPairs.concat(canonicalPairs)) {
      const target = cfg.modelSettings[baseKey] || {};
      if (typeof v.speakerName === "string" && v.speakerName.trim()) {
        target.speakerName = v.speakerName.trim().slice(0, 32);
      }
      if (typeof v.avatarFile === "string" && v.avatarFile.trim()) {
        const safeFile = path.basename(v.avatarFile.trim());
        if (safeFile && safeFile !== "." && safeFile !== "..") {
          target.avatarFile = safeFile;
        }
      }
      if (target.speakerName || target.avatarFile) {
        cfg.modelSettings[baseKey] = target;
      }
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
 * 按路径缓存读取头像为 Data URL：
 * - 非 GIF 大图在内存中经 Electron nativeImage 等比缩放到 192px 内（50px 头像 3.8x 高清），
 *   将 2–10MB 原图压缩至 ~15KB 级 Data URL，显著降低渲染进程内存与 IPC 负载；
 * - GIF 保持原始字节以保留动图帧；nativeImage 不可用时自动回退原文件直读。
 * @param {string} filePath
 */
function readImageAsDataUrl(filePath) {
  if (!filePath) return "";
  try {
    if (!fs.existsSync(filePath)) return "";
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return "";
    const cached = avatarUrlCache.get(filePath);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached.url;
    }

    let url = "";
    const ext = path.extname(filePath).toLowerCase();
    const shouldTryResize =
      ext !== ".gif" &&
      ext !== ".svg" &&
      stat.size > 64 * 1024 &&
      electron &&
      electron.nativeImage &&
      typeof electron.nativeImage.createFromPath === "function";

    if (shouldTryResize) {
      try {
        const img = electron.nativeImage.createFromPath(filePath);
        if (img && !img.isEmpty()) {
          const sz = img.getSize();
          let targetImg = img;
          if (sz && (sz.width > AVATAR_RESIZE_MAX_PX || sz.height > AVATAR_RESIZE_MAX_PX)) {
            const resizeOpts =
              sz.width >= sz.height
                ? { width: AVATAR_RESIZE_MAX_PX, quality: "good" }
                : { height: AVATAR_RESIZE_MAX_PX, quality: "good" };
            targetImg = img.resize(resizeOpts);
          }
          if (ext === ".jpg" || ext === ".jpeg") {
            const jpgBuf = targetImg.toJPEG(88);
            if (jpgBuf && jpgBuf.length > 0) {
              url = `data:image/jpeg;base64,${jpgBuf.toString("base64")}`;
            }
          } else {
            const pngBuf = targetImg.toPNG();
            if (pngBuf && pngBuf.length > 0) {
              url = `data:image/png;base64,${pngBuf.toString("base64")}`;
            }
          }
        }
      } catch (_) {
        // Fallback to raw read below
      }
    }

    if (!url) {
      const b64 = fs.readFileSync(filePath).toString("base64");
      url = `data:${detectMimeType(filePath)};base64,${b64}`;
    }

    avatarUrlCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, url });
    return url;
  } catch (_) {
    return "";
  }
}

/**
 * 清理不再被引用的头像内存缓存，避免频繁换图造成旧 Data URL 滞留
 * @param {Set<string>} activePaths
 */
function pruneAvatarUrlCache(activePaths) {
  for (const key of avatarUrlCache.keys()) {
    if (!activePaths.has(key)) {
      avatarUrlCache.delete(key);
    }
  }
}

/**
 * 解析内置资源目录（优先 runtimeCtx.assetsDir，回退本地仓库 assets/）
 */
function resolveAssetsDir() {
  if (runtimeCtx && runtimeCtx.assetsDir && fs.existsSync(runtimeCtx.assetsDir)) {
    return runtimeCtx.assetsDir;
  }
  const fallbackDir = path.resolve(__dirname, "..", "assets");
  return fs.existsSync(fallbackDir) ? fallbackDir : "";
}

/**
 * 解析内置默认头像（Gemini 使用 DefaultAvatar_Gemini.jpg，Claude 使用 DefaultAvatar_Claude.jpg）
 * @param {Set<string>} activePaths
 */
function resolveBuiltinAvatarUrls(activePaths) {
  const assetsDir = resolveAssetsDir();
  if (!assetsDir) {
    return { gemini: "", claude: "" };
  }
  const geminiPath = path.join(assetsDir, GEMINI_DEFAULT_AVATAR_FILE);
  const claudePath = path.join(assetsDir, CLAUDE_DEFAULT_AVATAR_FILE);
  activePaths.add(geminiPath);
  activePaths.add(claudePath);
  const gemini = readImageAsDataUrl(geminiPath);
  const claude = readImageAsDataUrl(claudePath) || gemini;
  return { gemini, claude };
}

/**
 * 按模型解析最终头像 URL（主进程与单测共用规则，与渲染端保持严格一致）：
 * 1. 开启单独设置且该模型配置了专属头像 -> 专属头像
 * 2. Claude 家族模型 -> Claude 默认头像（用户自定义 > 内置 DefaultAvatar_Claude.jpg）
 * 3. Gemini 及其他模型 -> Gemini 默认头像（用户自定义 > 内置 DefaultAvatar_Gemini.jpg）
 */
function resolveAvatarUrlForModel(curCfg, baseModel) {
  if (!curCfg || typeof curCfg !== "object") return "";
  const canonKey = baseModel ? normalizeBaseModelName(baseModel) : "";
  if (
    curCfg.perModelEnabled &&
    curCfg.modelAvatarUrls &&
    canonKey &&
    curCfg.modelAvatarUrls[canonKey]
  ) {
    return curCfg.modelAvatarUrls[canonKey];
  }
  if (isClaudeModelName(canonKey || baseModel) && curCfg.claudeDefaultAvatarUrl) {
    return curCfg.claudeDefaultAvatarUrl;
  }
  return curCfg.defaultAvatarUrl || "";
}

function avatarFileVersionSig(filePath) {
  if (!filePath) return "";
  const cached = avatarUrlCache.get(filePath);
  if (cached) {
    return `${filePath}@${cached.mtimeMs}:${cached.size}`;
  }
  return filePath;
}

/**
 * 解析 Gemini 默认头像 + Claude 默认头像 + 各模型独立头像 Data URL 映射，并自动回收过期内存缓存
 * @param {object} cfg
 */
function resolveAllAvatarUrls(cfg) {
  const activePaths = new Set();
  const avatarsDir = getAvatarsDir();
  const assetsDir = resolveAssetsDir();
  const builtinGeminiPath = assetsDir ? path.join(assetsDir, GEMINI_DEFAULT_AVATAR_FILE) : "";
  const builtinClaudePath = assetsDir ? path.join(assetsDir, CLAUDE_DEFAULT_AVATAR_FILE) : "";
  const builtin = resolveBuiltinAvatarUrls(activePaths);

  let defaultAvatarUrl = "";
  let hasCustomDefaultAvatar = false;
  let effectiveDefaultPath = builtinGeminiPath;
  if (cfg.defaultAvatarFile) {
    const customDefaultPath = path.join(avatarsDir, cfg.defaultAvatarFile);
    activePaths.add(customDefaultPath);
    const customUrl = readImageAsDataUrl(customDefaultPath);
    if (customUrl) {
      defaultAvatarUrl = customUrl;
      hasCustomDefaultAvatar = true;
      effectiveDefaultPath = customDefaultPath;
    }
  }
  if (!defaultAvatarUrl) {
    defaultAvatarUrl = builtin.gemini;
  }

  let claudeDefaultAvatarUrl = "";
  let hasCustomClaudeDefaultAvatar = false;
  let effectiveClaudePath = builtinClaudePath || builtinGeminiPath;
  if (cfg.claudeDefaultAvatarFile) {
    const customClaudePath = path.join(avatarsDir, cfg.claudeDefaultAvatarFile);
    activePaths.add(customClaudePath);
    const customUrl = readImageAsDataUrl(customClaudePath);
    if (customUrl) {
      claudeDefaultAvatarUrl = customUrl;
      hasCustomClaudeDefaultAvatar = true;
      effectiveClaudePath = customClaudePath;
    }
  }
  if (!claudeDefaultAvatarUrl) {
    claudeDefaultAvatarUrl = builtin.claude;
  }

  const modelAvatarUrls = {};
  const effectiveModelPaths = {};
  if (cfg.perModelEnabled && cfg.modelSettings) {
    for (const [baseModel, entry] of Object.entries(cfg.modelSettings)) {
      if (entry && entry.avatarFile) {
        const modelPath = path.join(avatarsDir, entry.avatarFile);
        activePaths.add(modelPath);
        const customUrl = readImageAsDataUrl(modelPath);
        if (customUrl) {
          modelAvatarUrls[baseModel] = customUrl;
          effectiveModelPaths[baseModel] = modelPath;
        }
      }
    }
  }

  pruneAvatarUrlCache(activePaths);
  const sortedModelKeys = Object.keys(modelAvatarUrls).sort();
  const versionKey = JSON.stringify({
    perModelEnabled: Boolean(cfg.perModelEnabled),
    hasCustomDefaultAvatar,
    hasCustomClaudeDefaultAvatar,
    def: defaultAvatarUrl ? avatarFileVersionSig(effectiveDefaultPath) : "",
    claude: claudeDefaultAvatarUrl ? avatarFileVersionSig(effectiveClaudePath) : "",
    models: sortedModelKeys.map((k) => [k, avatarFileVersionSig(effectiveModelPaths[k])]),
  });

  return {
    defaultAvatarUrl,
    claudeDefaultAvatarUrl,
    hasCustomDefaultAvatar,
    hasCustomClaudeDefaultAvatar,
    modelAvatarUrls,
    versionKey,
  };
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
    try {
      const st = fs.statSync(filePath);
      sessionStoreCache = {
        filePath,
        mtimeMs: st.mtimeMs,
        size: st.size,
        store,
        legacySet: new Set(Array.isArray(store.legacyConvIds) ? store.legacyConvIds : []),
      };
    } catch (_) {
      sessionStoreCache = null;
    }
  } catch (err) {
    // 写盘失败时必须清缓存，防止内存滞留未落盘的脏对象
    sessionStoreCache = null;
    console.warn("[GeminiChatAvatar] Failed to save session-names.json:", err);
  }
}

/**
 * 一次性 schema v1 -> v2 迁移：
 * 1. 将 session-names.json 中的旧版模型键/标签（Gemini 4 Neon/Hydrogen/Carbon、Extra、Orchestrator）归一到新规范名；
 * 2. 仅针对 legacy=false 且 name 仍为默认回退名（Gemini 或全局默认名）的受影响轮次，
 *    若当前 perModelEnabled 已配置自定义名称，则一次性补写修复，之后永久严格锁定不覆写。
 * @param {object} store
 */
function migrateSessionStoreV1ToV2(store) {
  if (!store || Number(store.schemaVersion || 1) >= 2) {
    return store;
  }
  const cfg = loadConfig();
  const globalName = (cfg.speakerName || "Gemini").trim() || "Gemini";
  const affectedCanonicalModels = new Set([
    "Gemini Neon",
    "Gemini Hydrogen",
    "Gemini Carbon",
    "Gemini Helium",
  ]);
  const sessions = store.sessions && typeof store.sessions === "object" ? store.sessions : {};

  for (const rec of Object.values(sessions)) {
    if (!rec || typeof rec !== "object" || !rec.turns || typeof rec.turns !== "object") {
      continue;
    }
    for (const turn of Object.values(rec.turns)) {
      if (!turn || typeof turn !== "object") continue;
      const origModel = typeof turn.model === "string" ? turn.model.trim() : "";
      const origBase = typeof turn.baseModel === "string" ? turn.baseModel.trim() : "";
      const nextModel = origModel ? normalizeDisplayModelLabel(origModel) : "";
      const nextBase = normalizeBaseModelName(origModel || origBase);

      if (nextModel && nextModel !== origModel) {
        turn.model = nextModel;
      }
      if (nextBase && nextBase !== origBase) {
        turn.baseModel = nextBase;
      }

      const curName = typeof turn.name === "string" ? turn.name.trim() : "";
      const isFallbackName = !curName || curName === "Gemini" || curName === globalName;
      const wasAffectedModel = affectedCanonicalModels.has(nextBase) || origBase !== nextBase;
      if (turn.legacy !== true && isFallbackName && wasAffectedModel && cfg.perModelEnabled) {
        const modelEntry = cfg.modelSettings && cfg.modelSettings[nextBase];
        const customName =
          modelEntry && typeof modelEntry.speakerName === "string"
            ? modelEntry.speakerName.trim()
            : "";
        if (customName && customName !== curName) {
          turn.name = customName;
        }
      }
    }
  }

  store.schemaVersion = 2;
  saveSessionStoreAtomic(store);
  return store;
}

/**
 * 读取或首次初始化会话名字固化仓库（带 (filePath, mtimeMs, size) 内存缓存与 legacySet O(1) 查询）
 */
function loadSessionStore() {
  const filePath = getSessionNamesFilePath();
  try {
    if (fs.existsSync(filePath)) {
      const st = fs.statSync(filePath);
      if (
        sessionStoreCache &&
        sessionStoreCache.filePath === filePath &&
        sessionStoreCache.mtimeMs === st.mtimeMs &&
        sessionStoreCache.size === st.size
      ) {
        return sessionStoreCache.store;
      }
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (parsed && typeof parsed === "object") {
        const store = {
          schemaVersion: Number(parsed.schemaVersion || 1),
          installedAt: Number(parsed.installedAt || Date.now()),
          legacyConvIds: Array.isArray(parsed.legacyConvIds) ? parsed.legacyConvIds : [],
          sessions:
            parsed.sessions && typeof parsed.sessions === "object" && !Array.isArray(parsed.sessions)
              ? parsed.sessions
              : {},
        };
        if (store.schemaVersion < 2) {
          return migrateSessionStoreV1ToV2(store);
        }
        sessionStoreCache = {
          filePath,
          mtimeMs: st.mtimeMs,
          size: st.size,
          store,
          legacySet: new Set(store.legacyConvIds),
        };
        return store;
      }
    }
  } catch (_) {
    sessionStoreCache = null;
  }
  const initial = {
    schemaVersion: 2,
    installedAt: Date.now(),
    legacyConvIds: scanExistingConvIds(),
    sessions: {},
  };
  saveSessionStoreAtomic(initial);
  return initial;
}

function isLegacyConvId(store, convId) {
  if (!convId) return false;
  if (sessionStoreCache && sessionStoreCache.store === store && sessionStoreCache.legacySet) {
    return sessionStoreCache.legacySet.has(convId);
  }
  return Array.isArray(store.legacyConvIds) && store.legacyConvIds.includes(convId);
}

/**
 * 从 .db / .db-wal 二进制 Buffer 中提取 Protobuf 字段 28 (0xe2 0x01 <len> <modelId> 0xf2 0x01) 记录的所有模型
 * @param {Buffer} buf
 */
function extractModelsFromDbBuffer(buf) {
  if (!buf || buf.length < 10) {
    return { modelName: "", orderedModels: [] };
  }
  const orderedModels = [];
  let lastModelId = "";
  let i = 0;
  while (i < buf.length - 6) {
    const hit = buf.indexOf(PROTO_FIELD_28_PREFIX, i);
    if (hit === -1 || hit >= buf.length - 6) {
      break;
    }
    const len = buf[hit + 2];
    if (len >= 6 && len <= 64 && hit + 3 + len + 1 < buf.length) {
      if (buf[hit + 3 + len] === 0xf2 && buf[hit + 4 + len] === 0x01) {
        const candidate = buf.subarray(hit + 3, hit + 3 + len).toString("ascii");
        if (/^(gemini|claude|gpt|o\d)[a-z0-9._-]+$/i.test(candidate)) {
          lastModelId = candidate;
          const formatted = formatModelDisplayName(candidate);
          if (formatted && orderedModels[orderedModels.length - 1] !== formatted) {
            orderedModels.push(formatted);
          }
          i = hit + 4 + len;
          continue;
        }
      }
    }
    i = hit + 1;
  }
  return {
    modelName: lastModelId ? formatModelDisplayName(lastModelId) : "",
    orderedModels,
  };
}

/**
 * 写入有界 Map（超限时按最旧插入顺序淘汰，防止长会话内存无限增长）
 */
function setBoundedMap(map, key, val, limit) {
  if (map.has(key)) {
    map.delete(key);
  }
  map.set(key, val);
  while (map.size > limit) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
}

/**
 * 读取指定 .db 及其活跃 SQLite WAL (.db-wal) 文件并带 (dbMtimeMs, size, walMtimeMs, walSize) 缓存返回真实模型与时间戳信息
 * @param {string} dbPath
 */
function readDbInfo(dbPath) {
  try {
    const stat = fs.statSync(dbPath);
    const walPath = `${dbPath}-wal`;
    let walMtimeMs = 0;
    let walSize = 0;
    try {
      if (fs.existsSync(walPath)) {
        const walStat = fs.statSync(walPath);
        if (walStat.isFile()) {
          walMtimeMs = walStat.mtimeMs;
          walSize = walStat.size;
        }
      }
    } catch (_) {}

    const cached = convDbInfoCache.get(dbPath);
    if (
      cached &&
      cached.dbMtimeMs === stat.mtimeMs &&
      cached.size === stat.size &&
      cached.walMtimeMs === walMtimeMs &&
      cached.walSize === walSize
    ) {
      return cached;
    }

    const dbExtracted = extractModelsFromDbBuffer(fs.readFileSync(dbPath));
    const orderedModels = dbExtracted.orderedModels.slice();
    let modelName = dbExtracted.modelName;

    // 活跃对话写入通常尚未 checkpoint 到主 .db，合并读取 .db-wal 获取最新真实模型
    if (walSize > 0) {
      try {
        const walExtracted = extractModelsFromDbBuffer(fs.readFileSync(walPath));
        for (const m of walExtracted.orderedModels) {
          if (m && orderedModels[orderedModels.length - 1] !== m) {
            orderedModels.push(m);
          }
        }
        if (walExtracted.modelName) {
          modelName = walExtracted.modelName;
        }
      } catch (_) {}
    }

    const info = {
      dbMtimeMs: stat.mtimeMs,
      mtimeMs: Math.max(stat.mtimeMs, walMtimeMs),
      size: stat.size,
      walMtimeMs,
      walSize,
      birthtimeMs: stat.birthtimeMs || 0,
      modelName,
      orderedModels,
    };
    setBoundedMap(convDbInfoCache, dbPath, info, MAX_CONV_DB_CACHE);
    return info;
  } catch (_) {
    return { dbMtimeMs: 0, mtimeMs: 0, size: 0, walMtimeMs: 0, walSize: 0, birthtimeMs: 0, modelName: "", orderedModels: [] };
  }
}

/**
 * 异步读取 .db 及 .db-wal（支持复用 snippet 扫描阶段已读 Buffer，严格区分 walBuf 是否已预读防止漏扫 WAL）
 * @param {string} dbPath
 * @param {{ dbStat?: fs.Stats, dbBuf?: Buffer, walStat?: fs.Stats, walBuf?: Buffer }} [preloaded]
 */
async function readDbInfoAsync(dbPath, preloaded) {
  try {
    const stat = (preloaded && preloaded.dbStat) || (await fs.promises.stat(dbPath));
    const walPath = `${dbPath}-wal`;
    let walMtimeMs = 0;
    let walSize = 0;
    let walStat = preloaded && preloaded.walStat ? preloaded.walStat : null;
    if (!walStat) {
      try {
        const ws = await fs.promises.stat(walPath);
        if (ws.isFile()) {
          walStat = ws;
        }
      } catch (_) {}
    }
    if (walStat && walStat.isFile()) {
      walMtimeMs = walStat.mtimeMs;
      walSize = walStat.size;
    }

    const cached = convDbInfoCache.get(dbPath);
    if (
      cached &&
      cached.dbMtimeMs === stat.mtimeMs &&
      cached.size === stat.size &&
      cached.walMtimeMs === walMtimeMs &&
      cached.walSize === walSize
    ) {
      return cached;
    }

    const dbBuf =
      preloaded && Buffer.isBuffer(preloaded.dbBuf)
        ? preloaded.dbBuf
        : await fs.promises.readFile(dbPath);
    const dbExtracted = extractModelsFromDbBuffer(dbBuf);
    const orderedModels = dbExtracted.orderedModels.slice();
    let modelName = dbExtracted.modelName;

    if (walSize > 0) {
      try {
        const walBuf =
          preloaded && Buffer.isBuffer(preloaded.walBuf)
            ? preloaded.walBuf
            : await fs.promises.readFile(walPath);
        const walExtracted = extractModelsFromDbBuffer(walBuf);
        for (const m of walExtracted.orderedModels) {
          if (m && orderedModels[orderedModels.length - 1] !== m) {
            orderedModels.push(m);
          }
        }
        if (walExtracted.modelName) {
          modelName = walExtracted.modelName;
        }
      } catch (_) {}
    }

    const info = {
      dbMtimeMs: stat.mtimeMs,
      mtimeMs: Math.max(stat.mtimeMs, walMtimeMs),
      size: stat.size,
      walMtimeMs,
      walSize,
      birthtimeMs: stat.birthtimeMs || 0,
      modelName,
      orderedModels,
    };
    setBoundedMap(convDbInfoCache, dbPath, info, MAX_CONV_DB_CACHE);
    return info;
  } catch (_) {
    return { dbMtimeMs: 0, mtimeMs: 0, size: 0, walMtimeMs: 0, walSize: 0, birthtimeMs: 0, modelName: "", orderedModels: [] };
  }
}

/**
 * 根据会话 UUID 或首条消息特征文本查询会话上下文（同步保留版）
 * @param {{ convId?: string, snippet?: string }} query
 */
function resolveConversationContext(query) {
  const store = loadSessionStore();
  const dir = getConversationsDir();

  let convId = query && typeof query.convId === "string" ? query.convId.trim().toLowerCase() : "";
  let foundDb = false;
  let dbInfo = { dbMtimeMs: 0, mtimeMs: 0, birthtimeMs: 0, modelName: "", orderedModels: [] };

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
              const walFull = `${full}-wal`;
              let mtimeMs = fs.statSync(full).mtimeMs;
              try {
                if (fs.existsSync(walFull)) {
                  mtimeMs = Math.max(mtimeMs, fs.statSync(walFull).mtimeMs);
                }
              } catch (_) {}
              return { full, walFull, mtimeMs };
            })
            .sort((a, b) => b.mtimeMs - a.mtimeMs)
            .slice(0, MAX_SNIPPET_SCAN_FILES);

          for (const item of files) {
            let matched = false;
            try {
              if (fs.readFileSync(item.full).includes(needle)) {
                matched = true;
              } else if (fs.existsSync(item.walFull) && fs.readFileSync(item.walFull).includes(needle)) {
                matched = true;
              }
            } catch (_) {}
            if (matched) {
              setBoundedMap(snippetToFileCache, snippet, item.full, MAX_SNIPPET_CACHE);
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
    isLegacyConvId(store, convId) ||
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
 * 异步非阻塞查询会话上下文（永不 reject 防渲染端 pending 死锁；I/O 结束后读取最新 sessionStore 防竞态）
 * @param {{ key?: string, convId?: string, snippet?: string }} query
 */
async function resolveConversationContextAsync(query) {
  const dir = getConversationsDir();
  const initialConvId = query && typeof query.convId === "string" ? query.convId.trim().toLowerCase() : "";
  const snippet = query && typeof query.snippet === "string" ? query.snippet.trim() : "";
  const queryKey = query && query.key ? String(query.key) : "";
  const dedupeKey = `${dir}\0${queryKey}\0${initialConvId}\0${snippet}`;

  const runIoScan = async () => {
    let convId = initialConvId;
    let foundDb = false;
    let dbInfo = { dbMtimeMs: 0, mtimeMs: 0, birthtimeMs: 0, modelName: "", orderedModels: [] };

    try {
      if (convId) {
        const directDb = path.join(dir, `${convId}.db`);
        let hasDirectDb = false;
        try {
          await fs.promises.access(directDb);
          hasDirectDb = true;
        } catch (_) {}

        if (hasDirectDb) {
          foundDb = true;
          dbInfo = await readDbInfoAsync(directDb);
        } else {
          const directPb = path.join(dir, `${convId}.pb`);
          try {
            const st = await fs.promises.stat(directPb);
            dbInfo.mtimeMs = st.mtimeMs;
            dbInfo.birthtimeMs = st.birthtimeMs || 0;
          } catch (_) {}
        }
      }

      if (!foundDb && snippet.length >= 6) {
        const cachedFile = snippetToFileCache.get(snippet);
        let hasCachedFile = false;
        if (cachedFile) {
          try {
            await fs.promises.access(cachedFile);
            hasCachedFile = true;
          } catch (_) {}
        }

        if (hasCachedFile) {
          foundDb = true;
          dbInfo = await readDbInfoAsync(cachedFile);
          if (!convId) {
            convId = path.basename(cachedFile, ".db").toLowerCase();
          }
        } else {
          let names = [];
          try {
            names = await fs.promises.readdir(dir);
          } catch (_) {
            names = [];
          }

          const dbNames = names.filter((f) => f.endsWith(".db"));
          let maxMtimeMs = 0;
          let totalBytes = 0;
          let fileCount = 0;
          const entries = [];
          for (const f of dbNames) {
            const full = path.join(dir, f);
            const walFull = `${full}-wal`;
            try {
              const dbStat = await fs.promises.stat(full);
              let latestMtime = dbStat.mtimeMs;
              let walStat = null;
              totalBytes += dbStat.size;
              fileCount += 1;
              try {
                const ws = await fs.promises.stat(walFull);
                if (ws.isFile()) {
                  walStat = ws;
                  latestMtime = Math.max(latestMtime, ws.mtimeMs);
                  totalBytes += ws.size;
                  fileCount += 1;
                }
              } catch (_) {}
              if (latestMtime > maxMtimeMs) maxMtimeMs = latestMtime;
              entries.push({ full, walFull, dbStat, walStat, mtimeMs: latestMtime });
            } catch (_) {}
          }

          const dirFp = `${maxMtimeMs}:${fileCount}:${totalBytes}`;
          const missKey = `${dir}\0${snippet}`;
          if (snippetMissCache.get(missKey) !== dirFp) {
            const needle = Buffer.from(snippet, "utf8");
            const topFiles = entries
              .sort((a, b) => b.mtimeMs - a.mtimeMs)
              .slice(0, MAX_SNIPPET_SCAN_FILES);

            for (const item of topFiles) {
              let matched = false;
              let dbBuf = undefined;
              let walBuf = undefined;
              try {
                dbBuf = await fs.promises.readFile(item.full);
                if (dbBuf.includes(needle)) {
                  matched = true;
                } else if (item.walStat && item.walStat.size > 0) {
                  walBuf = await fs.promises.readFile(item.walFull);
                  if (walBuf.includes(needle)) {
                    matched = true;
                  }
                }
              } catch (_) {}
              if (matched) {
                snippetMissCache.delete(missKey);
                setBoundedMap(snippetToFileCache, snippet, item.full, MAX_SNIPPET_CACHE);
                foundDb = true;
                // 若在 .db 命中，walBuf 仍为 undefined，readDbInfoAsync 会独立补读 .db-wal 避免漏掉活跃 WAL 模型
                dbInfo = await readDbInfoAsync(item.full, {
                  dbStat: item.dbStat,
                  dbBuf,
                  walStat: item.walStat || undefined,
                  walBuf,
                });
                if (!convId) {
                  convId = path.basename(item.full, ".db").toLowerCase();
                }
                break;
              }
            }

            if (!foundDb) {
              setBoundedMap(snippetMissCache, missKey, dirFp, MAX_SNIPPET_CACHE);
            }
          }
        }
      }
    } catch (_) {
      // 永不抛错，保证渲染端总能收到回注以解除 pending 状态
    }

    return { convId, foundDb, dbInfo };
  };

  let pendingIo = inFlightConvQueries.get(dedupeKey);
  if (!pendingIo) {
    pendingIo = runIoScan().finally(() => {
      if (inFlightConvQueries.get(dedupeKey) === pendingIo) {
        inFlightConvQueries.delete(dedupeKey);
      }
    });
    inFlightConvQueries.set(dedupeKey, pendingIo);
  }

  let ioRes = { convId: initialConvId, foundDb: false, dbInfo: { dbMtimeMs: 0, mtimeMs: 0, birthtimeMs: 0, modelName: "", orderedModels: [] } };
  try {
    ioRes = await pendingIo;
  } catch (_) {}

  // 异步 I/O 完成后再读取最新 sessionStore，彻底避免覆盖并发 persistTurnLocks 的新锁名记录
  const store = loadSessionStore();
  const sessionKey = ioRes.convId || queryKey;
  const isLegacyConv = Boolean(
    isLegacyConvId(store, ioRes.convId) ||
      (ioRes.dbInfo.birthtimeMs > 0 && ioRes.dbInfo.birthtimeMs < store.installedAt)
  );
  const sessionRecord =
    sessionKey && store.sessions[sessionKey]
      ? store.sessions[sessionKey]
      : { legacyBaselineDone: false, legacyTurnCount: 0, turns: {} };

  return {
    sessionKey,
    convId: ioRes.convId,
    foundDb: ioRes.foundDb,
    modelName: ioRes.dbInfo.modelName,
    orderedModels: ioRes.dbInfo.orderedModels,
    dbMtimeMs: ioRes.dbInfo.mtimeMs,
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
    const existing = rec.turns[idxKey];
    if (existing) {
      // 幂等保护：绝不覆写已固化的名字，但若早期因 WAL 盲区误锁为泛指 "Gemini"/空值，允许升级为真实模型名
      const existingModel = String(existing.model || "").trim();
      const nextModel = String(item.model || "").trim();
      if (
        item.upgradeModelOnly &&
        (!existingModel || existingModel.toLowerCase() === "gemini") &&
        nextModel &&
        nextModel.toLowerCase() !== "gemini"
      ) {
        existing.model = nextModel;
        existing.baseModel = String(item.baseModel || normalizeBaseModelName(nextModel));
        changed = true;
      }
      continue;
    }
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
 * 探测是否安装或残留 Shittim Chest（兼容插件目录与早期仅注入 ASAR 的 shittim-config.json）
 */
function detectShittimInstalled() {
  try {
    const geminiCfgDir =
      process.env.AG_GEMINICHAT_CONFIG_DIR && process.env.AG_GEMINICHAT_CONFIG_DIR.trim()
        ? process.env.AG_GEMINICHAT_CONFIG_DIR.trim()
        : path.join(os.homedir(), ".gemini", "config");
    const shittimRoot =
      process.env.AG_SHITTIM_PLUGIN_ROOT && process.env.AG_SHITTIM_PLUGIN_ROOT.trim()
        ? process.env.AG_SHITTIM_PLUGIN_ROOT.trim()
        : path.join(geminiCfgDir, "plugins", "antigravity-shittim-chest");
    if (fs.existsSync(path.join(shittimRoot, "plugin.json"))) {
      return true;
    }
    const shittimCfgPath =
      process.env.AG_SHITTIM_USER_DATA_DIR && process.env.AG_SHITTIM_USER_DATA_DIR.trim()
        ? path.join(process.env.AG_SHITTIM_USER_DATA_DIR.trim(), "shittim-config.json")
        : path.join(path.dirname(getUserDataDir()), "shittim-config.json");
    return fs.existsSync(shittimCfgPath);
  } catch (_) {
    return false;
  }
}

/**
 * 广播当前配置到所有已挂载窗口（带指纹去重）
 * @param {boolean} force
 */
function broadcastConfigToAllWindows(force = false) {
  const cfg = loadConfig();
  const avatars = resolveAllAvatarUrls(cfg);
  const modelKeys = Object.keys(avatars.modelAvatarUrls).sort();
  const fingerprint = JSON.stringify({
    cfg,
    versionKey: avatars.versionKey,
    hasCustomDefaultAvatar: avatars.hasCustomDefaultAvatar,
    defaultLen: avatars.defaultAvatarUrl.length,
    defaultHead: avatars.defaultAvatarUrl.slice(0, 48),
    claudeLen: avatars.claudeDefaultAvatarUrl.length,
    modelKeys,
    modelLens: modelKeys.map((k) => avatars.modelAvatarUrls[k].length),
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
 * （用户数据根目录仅响应 config.json，避免每次写入 session-names.json 误唤醒全量配置重载）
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

  const watchDir = (dirPath, shouldTrigger) => {
    try {
      if (!fs.existsSync(dirPath)) {
        fs.mkdirSync(dirPath, { recursive: true });
      }
      const w = fs.watch(dirPath, (_ev, filename) => {
        const name = filename ? String(filename) : "";
        if (name && name.endsWith(".tmp")) return;
        if (typeof shouldTrigger === "function" && !shouldTrigger(name)) return;
        triggerSync();
      });
      if (typeof w.unref === "function") {
        w.unref();
      }
    } catch (_) {
      // Ignore watch failures
    }
  };

  watchDir(getUserDataDir(), (name) => !name || name === "config.json");
  watchDir(getAvatarsDir(), () => true);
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
 * 为主窗口注入两栏式圆形头像控制器
 * @param {import('electron').BrowserWindow} win
 */
function setupAvatarController(win) {
  const targetWc = getTargetHubWebContents(win);
  let lastSyncedAvatarVersionKey = "";
  let avatarSyncSeq = 0;

  const syncToRenderer = (cfg, preResolvedAvatars) => {
    if (!win || win.isDestroyed() || !targetWc || targetWc.isDestroyed()) {
      return;
    }
    const seq = ++avatarSyncSeq;
    const avatars = preResolvedAvatars || resolveAllAvatarUrls(cfg);
    const hasShittimInstalled = detectShittimInstalled();
    const payload = JSON.stringify({
      enabled: cfg.enabled !== false,
      speakerName: cfg.speakerName || "Gemini",
      showModelName: cfg.showModelName !== false,
      perModelEnabled: Boolean(cfg.perModelEnabled),
      modelSettings: cfg.modelSettings || {},
      defaultAvatarUrl: avatars.defaultAvatarUrl,
      claudeDefaultAvatarUrl: avatars.claudeDefaultAvatarUrl,
      hasCustomDefaultAvatar: Boolean(avatars.hasCustomDefaultAvatar),
      modelAvatarUrls: avatars.modelAvatarUrls,
      avatarVersionKey: avatars.versionKey || "",
      hasShittimInstalled,
      awayEasterEgg: normalizeAwayEasterEggConfig(cfg.awayEasterEgg),
    });

    const script = `
      (() => {
        const cfg = ${payload};
        window.__geminiChatAvatarCfg = cfg;
        window.__geminiChatAvatarVersionKey = cfg.avatarVersionKey || "";

        const THINKING_WORDS = new Set(["low", "medium", "high", "xhigh", "extra", "minimal", "max", "default", "none"]);
        const GEMINI_NO_V4_CODENAMES = { neon: "Neon", hydrogen: "Hydrogen", carbon: "Carbon", helium: "Helium" };
        const isClaudeModel = (name) => /\\bclaude\\b|\\b(sonnet|opus|haiku)\\b/i.test(String(name || ""));
        const normalizeBaseModel = (name) => {
          const raw = String(name || "").trim();
          if (!raw) return "Gemini";
          const words = raw.split(/\\s+/).filter(Boolean);
          if (words.length >= 2 && words[0].toLowerCase() === "orchestrator") {
            if (words.length === 2) {
              const inner = words[1].replace(/^[(\\[,]+|[)\\],]+$/g, "").toLowerCase();
              if (GEMINI_NO_V4_CODENAMES[inner]) {
                return "Gemini " + GEMINI_NO_V4_CODENAMES[inner];
              }
            }
            words.shift();
          }
          while (words.length > 1) {
            const cleanLast = words[words.length - 1].replace(/^[(\\[,]+|[)\\],]+$/g, "").toLowerCase();
            if (THINKING_WORDS.has(cleanLast)) {
              words.pop();
            } else {
              break;
            }
          }
          if (
            words.length === 3 &&
            words[0].toLowerCase() === "gemini" &&
            words[1] === "4" &&
            GEMINI_NO_V4_CODENAMES[words[2].toLowerCase()]
          ) {
            return "Gemini " + GEMINI_NO_V4_CODENAMES[words[2].toLowerCase()];
          }
          if (
            words.length === 2 &&
            words[0].toLowerCase() === "gemini" &&
            GEMINI_NO_V4_CODENAMES[words[1].toLowerCase()]
          ) {
            return "Gemini " + GEMINI_NO_V4_CODENAMES[words[1].toLowerCase()];
          }
          return words.join(" ") || "Gemini";
        };
        const formatLiveModelLabel = (raw) => {
          const text = String(raw || "").replace(/\\s+/g, " ").trim();
          if (!text) return "";
          // 统一去除思考等级括号并去掉 Gemini 4 Neon/Hydrogen/Carbon/Helium 的旧版 4 版本号
          return text
            .replace(/\\((low|medium|high|xhigh|extra\\s+high|extra|minimal|max|default|none)\\)/gi, "$1")
            .replace(/\\bGemini\\s+4\\s+(Neon|Hydrogen|Carbon|Helium)\\b/gi, (_m, code) => {
              const canon = GEMINI_NO_V4_CODENAMES[String(code).toLowerCase()] || code;
              return "Gemini " + canon;
            })
            .replace(/\\s+/g, " ")
            .trim();
        };

        let cachedAvatarCssSize = -1;
        let cachedAvatarCssText = "";
        const ensureStyle = (sizePx) => {
          let styleEl = document.getElementById("geminichat-avatar-style");
          if (!styleEl && document.head) {
            styleEl = document.createElement("style");
            styleEl.id = "geminichat-avatar-style";
            document.head.appendChild(styleEl);
          }
          if (!styleEl) return;
          if (cachedAvatarCssSize !== sizePx || !cachedAvatarCssText) {
            cachedAvatarCssSize = sizePx;
            const leftOffset = -(sizePx + 12);
            cachedAvatarCssText = [
            ".shittim-gemini-header, .shittim-gemini-avatar-col, .shittim-gemini-name-row, .shittim-gemini-model-row, .shittim-gemini-avatar-header {",
            "  display: none !important;",
            "}",
            'div[data-testid="conversation-view"] [class*="shittim-"][class*="-turn"], [class*="shittim-"][class*="-turn"] {',
            "  padding-left: 0 !important;",
            "}",
            ".geminichat-avatar-turn {",
            "  position: relative !important;",
            "  min-height: " + (sizePx + 8) + "px;",
            "}",
            'div[data-testid="conversation-view"]:not(.geminichat-compact-mode) .geminichat-avatar-turn {',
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
          }
          if (styleEl.textContent !== cachedAvatarCssText) {
            styleEl.textContent = cachedAvatarCssText;
          }
        };

        const extractCleanTextNoIcons = (el) => {
          if (!el) return "";
          const parts = [];
          const walk = (node) => {
            if (!node) return;
            if (node.nodeType === 3) {
              const t = (node.nodeValue || "").trim();
              if (t) parts.push(t);
              return;
            }
            if (node.nodeType !== 1) return;
            const tag = node.tagName ? node.tagName.toUpperCase() : "";
            if (tag === "SVG" || tag === "IMG" || tag === "STYLE" || tag === "SCRIPT") return;
            if (node.hasAttribute && (node.hasAttribute("data-icon") || node.getAttribute("aria-hidden") === "true")) {
              return;
            }
            for (let i = 0; i < node.childNodes.length; i += 1) {
              walk(node.childNodes[i]);
            }
          };
          walk(el);
          return parts.join(" ").replace(/\\s+/g, " ").trim();
        };

        const readSelectedModelFromFiber = (el) => {
          if (!el || typeof el !== "object") return "";
          try {
            const keys = Object.keys(el);
            const fiberKey = keys.find((k) => k.startsWith("__reactFiber$") || k.startsWith("__reactInternalInstance$"));
            let fiber = fiberKey ? el[fiberKey] : null;
            for (let depth = 0; fiber && depth < 32; depth += 1, fiber = fiber.return) {
              const props = fiber.memoizedProps || fiber.pendingProps;
              if (!props || typeof props !== "object") continue;
              const candidates = [props, props.value];
              for (const bag of candidates) {
                if (!bag || typeof bag !== "object") continue;
                const sel = bag.selectedModel;
                if (sel && typeof sel === "object") {
                  const selLabel = typeof sel.label === "string" ? sel.label.trim() : "";
                  const selId = typeof sel.modelId === "string" ? sel.modelId.trim() : "";
                  const isOrch = /orchestrator/i.test(selLabel) || /orchestrator/i.test(selId);
                  if (isOrch) {
                    const pickVal = bag.orchestratorPick && bag.orchestratorPick.model;
                    let planner = null;
                    if (pickVal && pickVal !== "default" && Array.isArray(bag.orchestratorPlanners)) {
                      planner = bag.orchestratorPlanners.find((p) => p && (p.value === pickVal || p.modelId === pickVal));
                    }
                    if (!planner && bag.orchestratorDefaultPlanner) {
                      planner = bag.orchestratorDefaultPlanner;
                    }
                    if (planner && typeof planner.label === "string" && planner.label.trim()) {
                      return formatLiveModelLabel(planner.label);
                    }
                    if (selLabel) {
                      return formatLiveModelLabel(selLabel);
                    }
                  } else if (selLabel) {
                    return formatLiveModelLabel(selLabel);
                  }
                }
              }
            }
          } catch (_) {}
          return "";
        };

        const detectModelName = () => {
          // 1. 优先精确读取 Antigravity 原生模型选择器触发按钮与 React Fiber（支持 Orchestrator 真实规划模型解析）
          const trigger =
            document.querySelector('[data-testid="model-selector-trigger"]') ||
            document.querySelector('button[aria-label^="Select model"]');
          if (trigger) {
            const fiberModel = readSelectedModelFromFiber(trigger);
            if (fiberModel) return fiberModel;
            const cleanText = formatLiveModelLabel(extractCleanTextNoIcons(trigger));
            if (cleanText.length >= 3 && cleanText.length <= 64 && !/^orchestrator$/i.test(cleanText)) {
              return cleanText;
            }
          }

          // 2. 窄范围回退：仅匹配输入区内明确以模型家族开头的按钮，跳过文件附件与非模型标签
          const inputBox = document.querySelector('[data-testid="agent-input-box"]');
          if (!inputBox) return "";
          const btns = inputBox.querySelectorAll("button, [role='button']");
          const strictModelPattern = /^(gemini|claude|gpt|o\\d|codex)\\b/i;
          for (let i = 0; i < btns.length; i += 1) {
            const btn = btns[i];
            if (btn.closest('[data-testid*="attachment" i], [data-testid*="chip" i]')) continue;
            const rawText = formatLiveModelLabel(extractCleanTextNoIcons(btn));
            if (
              rawText.length >= 3 &&
              rawText.length <= 56 &&
              !/\\.(js|ts|py|rs|md|json|png|jpg|zip|html|css)\\b/i.test(rawText) &&
              strictModelPattern.test(rawText)
            ) {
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
              const candidates = [];
              for (const child of Array.from(curr.children)) {
                if (!child || child.nodeType !== 1) continue;
                if (
                  child.classList.contains("geminichat-header") ||
                  child.classList.contains("geminichat-avatar-col")
                ) {
                  continue;
                }
                if (isUserMessageNode(child) || child.querySelector('[data-testid="agent-input-box"], textarea, [contenteditable="true"]')) {
                  continue;
                }
                const r = child.getBoundingClientRect();
                if (r.width < 160 || r.height < 20) continue;
                if (
                  child.matches('[data-markdown-root], .leading-relaxed, [role="article"]') ||
                  child.querySelector('[data-testid="worked-for-collapsible"], [data-testid="thinking-collapsible-trigger"], [data-testid="tool-group-collapsible"], [data-markdown-root], .leading-relaxed, p, pre, ul, ol')
                ) {
                  candidates.push({ el: child, width: r.width });
                }
              }
              if (candidates.length === 1) {
                curr = candidates[0].el;
                continue;
              }
              if (candidates.length > 1) {
                candidates.sort((a, b) => b.width - a.width);
                curr = candidates[0].el;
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

        const isOverlayOnlyNode = (node) => {
          if (!node || node.nodeType !== 1 || !node.classList) return false;
          for (let i = 0; i < node.classList.length; i += 1) {
            const cls = node.classList[i];
            if (cls.startsWith("ag-ir-") || cls.startsWith("geminichat-away-")) {
              return true;
            }
          }
          return false;
        };

        const isPureOverlayMutationBatch = (mutations) => {
          if (!mutations || mutations.length === 0) return false;
          let sawAnyNode = false;
          for (let i = 0; i < mutations.length; i += 1) {
            const m = mutations[i];
            for (let j = 0; j < m.addedNodes.length; j += 1) {
              sawAnyNode = true;
              if (!isOverlayOnlyNode(m.addedNodes[j])) return false;
            }
            for (let j = 0; j < m.removedNodes.length; j += 1) {
              sawAnyNode = true;
              if (!isOverlayOnlyNode(m.removedNodes[j])) return false;
            }
          }
          return sawAnyNode;
        };

        const cleanupLegacyShittimAvatar = (turnEl) => {
          if (typeof turnEl.className === "string" && turnEl.className.includes("shittim-")) {
            for (const cls of Array.from(turnEl.classList)) {
              if (cls.startsWith("shittim-") && cls.endsWith("-turn")) {
                turnEl.classList.remove(cls);
              }
            }
          }
          const children = turnEl.children;
          for (let i = children.length - 1; i >= 0; i -= 1) {
            const el = children[i];
            const cl = el.classList;
            if (
              cl &&
              (cl.contains("shittim-gemini-header") ||
                cl.contains("shittim-gemini-avatar-col") ||
                cl.contains("shittim-gemini-name-row") ||
                cl.contains("shittim-gemini-model-row") ||
                cl.contains("shittim-gemini-avatar-header"))
            ) {
              el.remove();
            }
          }
        };

        const cleanupTurn = (turnEl) => {
          turnEl.classList.remove("geminichat-avatar-turn");
          const children = turnEl.children;
          for (let i = children.length - 1; i >= 0; i -= 1) {
            const el = children[i];
            const cl = el.classList;
            if (
              cl &&
              (cl.contains("geminichat-header") ||
                cl.contains("geminichat-avatar-col") ||
                cl.contains("geminichat-name-row") ||
                cl.contains("geminichat-model-row"))
            ) {
              el.remove();
            }
          }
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
          const canonKey = baseModel ? normalizeBaseModel(baseModel) : "";
          if (curCfg.perModelEnabled && curCfg.modelSettings && canonKey) {
            const m = curCfg.modelSettings[canonKey];
            if (m && typeof m.speakerName === "string" && m.speakerName.trim()) {
              return m.speakerName.trim();
            }
          }
          return globalName;
        };

        const resolveAvatarUrlForModel = (curCfg, baseModel) => {
          const canonKey = baseModel ? normalizeBaseModel(baseModel) : "";
          if (curCfg.perModelEnabled && curCfg.modelAvatarUrls && canonKey && curCfg.modelAvatarUrls[canonKey]) {
            return curCfg.modelAvatarUrls[canonKey];
          }
          if (isClaudeModel(canonKey || baseModel) && curCfg.claudeDefaultAvatarUrl) {
            return curCfg.claudeDefaultAvatarUrl;
          }
          return curCfg.defaultAvatarUrl || "";
        };

        const pruneTrackedObservers = (forceAll = false) => {
          const list = window.__geminiChatTrackedObservers;
          if (!Array.isArray(list) || list.length === 0) return;
          const kept = [];
          for (const item of list) {
            if (!item || !item.observer) continue;
            if (forceAll || !item.target || !item.target.isConnected) {
              try {
                item.observer.disconnect();
              } catch (_) {}
              if (item.target && item.target.dataset) {
                delete item.target.dataset.geminiChatAvatarObserved;
              }
              if (window.__geminiChatObservedConv === item.target) {
                window.__geminiChatObservedConv = null;
              }
              if (window.__geminiChatConvObserver === item.observer) {
                window.__geminiChatConvObserver = null;
              }
            } else {
              kept.push(item);
            }
          }
          window.__geminiChatTrackedObservers = kept;
        };

        const applyAvatars = () => {
          const cur = window.__geminiChatAvatarCfg;
          if (!cur || !cur.enabled || !cur.defaultAvatarUrl) {
            pruneTrackedObservers(true);
            window.__geminiChatObservedConv = null;
            window.__geminiChatConvObserver = null;
            const oldStyle = document.getElementById("geminichat-avatar-style");
            if (oldStyle) oldStyle.remove();
            document.querySelectorAll(".geminichat-avatar-turn").forEach((el) => el.classList.remove("geminichat-avatar-turn"));
            document.querySelectorAll(".geminichat-header, .geminichat-avatar-col, .geminichat-name-row, .geminichat-model-row").forEach((el) => el.remove());
            return;
          }

          pruneTrackedObservers(false);
          const sizePx = ${FIXED_AVATAR_SIZE};
          ensureStyle(sizePx);

          const conv = pickActiveConversationView();
          if (!conv) {
            window.__geminiChatObservedConv = null;
            return;
          }
          window.__geminiChatObservedConv = conv;

          if (!conv.dataset.geminiChatAvatarObserved) {
            conv.dataset.geminiChatAvatarObserved = "1";
            if (!window.__geminiChatTrackedObservers) {
              window.__geminiChatTrackedObservers = [];
            }
            const obs = new MutationObserver((mutations) => {
              // 仅忽略纯彩蛋覆层变更；宿主若移除 .geminichat-header 仍会触发自愈，自身同步写入由 applyAvatars 末尾 takeRecords() 排空
              if (isPureOverlayMutationBatch(mutations)) return;
              if (window.__geminiChatScheduleApply) {
                window.__geminiChatScheduleApply();
              }
            });
            obs.observe(conv, { childList: true, subtree: true });
            window.__geminiChatConvObserver = obs;
            window.__geminiChatTrackedObservers.push({ target: conv, observer: obs });
            if (typeof ResizeObserver === "function") {
              const rObs = new ResizeObserver(() => {
                if (window.__geminiChatScheduleApply) {
                  window.__geminiChatScheduleApply();
                }
              });
              rObs.observe(conv);
              window.__geminiChatTrackedObservers.push({ target: conv, observer: rObs });
            }
          } else if (!window.__geminiChatConvObserver || (window.__geminiChatTrackedObservers && !window.__geminiChatTrackedObservers.some((it) => it.target === conv && it.observer === window.__geminiChatConvObserver))) {
            const found = Array.isArray(window.__geminiChatTrackedObservers)
              ? window.__geminiChatTrackedObservers.find((it) => it && it.target === conv && typeof it.observer.takeRecords === "function")
              : null;
            if (found) window.__geminiChatConvObserver = found.observer;
          }

          if (!window.__geminiChatConvContexts) {
            window.__geminiChatConvContexts = {};
            window.__geminiChatConvContextOrder = [];
            window.__geminiChatSetConvContext = (key, ctxData) => {
              const order = window.__geminiChatConvContextOrder || (window.__geminiChatConvContextOrder = []);
              const prevIdx = order.indexOf(key);
              if (prevIdx !== -1) order.splice(prevIdx, 1);
              order.push(key);
              window.__geminiChatConvContexts[key] = Object.assign({ pending: false, queriedAt: Date.now() }, ctxData || {});
              while (order.length > 40) {
                const evictKey = order.shift();
                if (evictKey && evictKey !== key) {
                  delete window.__geminiChatConvContexts[evictKey];
                }
              }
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
            const nowTs = Date.now();
            // 首次查询，或此前尚未在磁盘/WAL 查到真实模型时允许低频重试（间隔 >= 2.5s），避免新会话永久缓存空模型
            const shouldRetryMissing = Boolean(
              entry &&
              !entry.pending &&
              (!entry.foundDb || !entry.modelName) &&
              nowTs - Number(entry.queriedAt || 0) >= 2500
            );
            if (!entry || shouldRetryMissing) {
              window.__geminiChatConvContexts[convKey] = Object.assign({}, entry || {}, { pending: true, queriedAt: nowTs });
              console.log("__GEMINICHAT_QUERY__:" + JSON.stringify({ key: convKey, convId, snippet }));
            }
          }

          const ctx = window.__geminiChatConvContexts[convKey];
          const ctxReady = Boolean(ctx && !ctx.pending);

          const detectedLiveModel = detectModelName();
          const ctxOrderedModels = ctxReady && Array.isArray(ctx.orderedModels) ? ctx.orderedModels.filter(Boolean) : [];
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

          if (cur.hasShittimInstalled || !window.__geminiChatShittimInitCleaned) {
            window.__geminiChatShittimInitCleaned = true;
            document.querySelectorAll('[class*="shittim-"][class*="-turn"]').forEach((el) => {
              cleanupLegacyShittimAvatar(el);
            });
          }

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

          if (window.__agIdleReconciler && typeof window.__agIdleReconciler.onScanTick === "function") {
            window.__agIdleReconciler.onScanTick(conv, convKey, turns.length);
          }

          const validTurnSet = new Set(turns);
          document.querySelectorAll(".geminichat-avatar-turn").forEach((oldEl) => {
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

          const resolveHistoricalModelForTurn = (turnIdx, totalTurns) => {
            if (ctxOrderedModels.length === 1) {
              return ctxOrderedModels[0];
            }
            if (ctxOrderedModels.length > 1) {
              if (ctxOrderedModels.length === totalTurns) {
                return ctxOrderedModels[turnIdx];
              }
              const mappedIdx = Math.min(
                ctxOrderedModels.length - 1,
                Math.floor((turnIdx * ctxOrderedModels.length) / Math.max(1, totalTurns))
              );
              return ctxOrderedModels[mappedIdx];
            }
            return fallbackModelName;
          };

          // 严格四阶段读写分离：阶段 0（前置只读过滤含 getComputedStyle）-> 阶段 1（批量 DOM 写入）-> 阶段 2（批量布局读取）-> 阶段 3（批量 CSS 变量条件写入），将 N 次强制同步回流压降至 <=1 次
          const invalidTurns = [];
          const validTurnEntries = [];
          for (let idx = 0; idx < turns.length; idx += 1) {
            const turnEl = turns[idx];
            if (
              turnEl.classList.contains("geminichat-header") ||
              turnEl.classList.contains("geminichat-meta") ||
              turnEl.classList.contains("geminichat-avatar-col") ||
              turnEl.classList.contains("geminichat-name-row") ||
              turnEl.classList.contains("geminichat-model-row")
            ) {
              continue;
            }
            if (isUserMessageNode(turnEl) || isHorizontalLayoutNode(turnEl)) {
              invalidTurns.push(turnEl);
              continue;
            }
            validTurnEntries.push({ turnEl, idx });
          }

          for (let i = 0; i < invalidTurns.length; i += 1) {
            cleanupTurn(invalidTurns[i]);
          }

          const headerPairs = [];
          for (let i = 0; i < validTurnEntries.length; i += 1) {
            const { turnEl, idx } = validTurnEntries[i];

            cleanupLegacyShittimAvatar(turnEl);
            turnEl.classList.add("geminichat-avatar-turn");

            let headerEl = null;
            const directChildren = turnEl.children;
            for (let c = directChildren.length - 1; c >= 0; c -= 1) {
              const el = directChildren[c];
              const cl = el.classList;
              if (!cl) continue;
              if (cl.contains("geminichat-header")) {
                headerEl = el;
              } else if (
                cl.contains("geminichat-avatar-col") ||
                cl.contains("geminichat-name-row") ||
                cl.contains("geminichat-model-row")
              ) {
                el.remove();
              }
            }

            const idxKey = String(idx);
            const lockedTurn = existingTurnsMap[idxKey];
            const historicalTurnModel = resolveHistoricalModelForTurn(idx, turns.length);

            let turnModelName = historicalTurnModel;
            let turnBaseModel = normalizeBaseModel(turnModelName);
            let turnSpeakerName = resolveEffectiveNameForModel(cur, turnBaseModel);

            if (lockedTurn) {
              // 已固化轮次：名字严格锁定不变；若早期误锁为泛指 "Gemini"/空值且现已查到真实模型，则自愈升级模型标签
              turnSpeakerName = lockedTurn.name || "Gemini";
              const lockedModel = String(lockedTurn.model || "").trim();
              const candidateRealModel =
                historicalTurnModel && historicalTurnModel.toLowerCase() !== "gemini"
                  ? historicalTurnModel
                  : detectedLiveModel && detectedLiveModel.toLowerCase() !== "gemini"
                    ? detectedLiveModel
                    : "";
              if ((!lockedModel || lockedModel.toLowerCase() === "gemini") && candidateRealModel && ctxReady && ctx.sessionKey && ctx.sessionKey !== "__empty__") {
                turnModelName = candidateRealModel;
                turnBaseModel = normalizeBaseModel(candidateRealModel);
                lockedTurn.model = turnModelName;
                lockedTurn.baseModel = turnBaseModel;
                pendingLocks.push({
                  idx,
                  name: turnSpeakerName,
                  model: turnModelName,
                  baseModel: turnBaseModel,
                  legacy: Boolean(lockedTurn.legacy),
                  upgradeModelOnly: true,
                });
              } else {
                turnModelName = lockedModel || historicalTurnModel;
                turnBaseModel = lockedTurn.baseModel || normalizeBaseModel(turnModelName);
              }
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
                // 新回复（新会话，或老会话在安装之后新增的回复）：
                // 若当前在最后一条新回复优先取实时选择器模型，否则优先采用历史会话记录的真实模型
                const isLatestTurn = idx === turns.length - 1;
                const resolvedModel = isLatestTurn
                  ? detectedLiveModel || historicalTurnModel
                  : historicalTurnModel !== "Gemini"
                    ? historicalTurnModel
                    : detectedLiveModel || fallbackModelName;
                turnModelName = resolvedModel;
                turnBaseModel = normalizeBaseModel(resolvedModel);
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

            headerPairs.push({ turnEl, headerEl });
          }

          // 阶段 2：批量只读布局测量（仅触发 <=1 次统一回流）
          const metricsList = headerPairs.map((pair) => ({
            headerEl: pair.headerEl,
            metrics: resolveTurnContentMetrics(pair.turnEl),
          }));

          // 阶段 3：批量按需写入 CSS 变量
          for (let i = 0; i < metricsList.length; i += 1) {
            const { headerEl, metrics: turnMetrics } = metricsList[i];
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
              if (headerEl.style.getPropertyValue("--geminichat-header-inset")) {
                headerEl.style.removeProperty("--geminichat-header-inset");
              }
              if (headerEl.style.getPropertyValue("--geminichat-header-width")) {
                headerEl.style.removeProperty("--geminichat-header-width");
              }
            }
          }

          // 排空本次同步写入在 conv Observer 中产生的变更记录，阻断自触发空跑而不影响宿主移除 header 的自愈
          if (window.__geminiChatConvObserver && typeof window.__geminiChatConvObserver.takeRecords === "function") {
            window.__geminiChatConvObserver.takeRecords();
          }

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

        window.__geminiChatApplyAvatars = applyAvatars;

        if (!window.__geminiChatObserverInstalled) {
          window.__geminiChatObserverInstalled = true;
          let timerId = null;
          let clickTimerId = null;
          let lastRunAt = 0;
          const scheduleApply = () => {
            const fn = window.__geminiChatApplyAvatars;
            if (typeof fn !== "function") return;
            const now = Date.now();
            if (now - lastRunAt >= 200 && !timerId) {
              lastRunAt = now;
              requestAnimationFrame(fn);
              return;
            }
            if (timerId) return;
            timerId = setTimeout(() => {
              timerId = null;
              lastRunAt = Date.now();
              if (typeof window.__geminiChatApplyAvatars === "function") {
                requestAnimationFrame(window.__geminiChatApplyAvatars);
              }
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

          window.addEventListener("scroll", (ev) => {
            const t = ev && ev.target;
            if (!t || t === document || t === window) {
              scheduleApply();
              return;
            }
            if (t.nodeType !== 1) return;
            const obsConv = window.__geminiChatObservedConv;
            if (obsConv && obsConv.isConnected && obsConv.offsetParent !== null) {
              if (obsConv.contains(t) || t.contains(obsConv)) {
                scheduleApply();
              }
              return;
            }
            if (t.closest('div[data-testid="conversation-view"]') || t.querySelector('div[data-testid="conversation-view"]')) {
              scheduleApply();
            }
          }, { capture: true, passive: true });
          window.addEventListener("click", () => {
            if (clickTimerId) clearTimeout(clickTimerId);
            clickTimerId = setTimeout(() => {
              clickTimerId = null;
              scheduleApply();
            }, 160);
          }, true);

          // 监听 React SPA 首次挂载 conversation-view 或切页重建 DOM（当前会话内部流式变更 O(1) 短路，断连或外部变更照常响应）
          const mountTarget = document.body || document.documentElement;
          if (mountTarget) {
            const mountObs = new MutationObserver((mutations) => {
              const obsConv = window.__geminiChatObservedConv;
              if (obsConv && obsConv.isConnected) {
                let hasExternalChange = false;
                for (let i = 0; i < mutations.length; i += 1) {
                  if (!obsConv.contains(mutations[i].target)) {
                    hasExternalChange = true;
                    break;
                  }
                }
                if (!hasExternalChange) return;
              }
              if (document.querySelector('div[data-testid="conversation-view"]:not([data-gemini-chat-avatar-observed="1"])')) {
                scheduleApply();
              }
            });
            mountObs.observe(mountTarget, { childList: true, subtree: true });
          }

          setTimeout(scheduleApply, 350);
          setTimeout(scheduleApply, 1200);
        }

        // ---- 失焦留白彩蛋（Away Easter Egg）：纯视觉覆盖层，绝不篡改 React 原始 textNode ----
        const AWAY_CSS_TEXT = [
          ".geminichat-away-host {",
          "  position: relative !important;",
          "}",
          ".geminichat-away-host.geminichat-away-masked {",
          "  color: transparent !important;",
          "  -webkit-text-fill-color: transparent !important;",
          "  text-shadow: none !important;",
          "}",
          ".geminichat-away-host.geminichat-away-masked > *:not(.geminichat-away-overlay) {",
          "  opacity: 0 !important;",
          "}",
          ".geminichat-away-overlay {",
          "  position: absolute;",
          "  inset: 0;",
          "  display: flex;",
          "  align-items: center;",
          "  overflow: hidden;",
          "  white-space: nowrap;",
          "  text-overflow: ellipsis;",
          "  pointer-events: none;",
          "  z-index: 8;",
          "  font-weight: 600;",
          "  letter-spacing: 0.02em;",
          "  color: #e11d48;",
          "  -webkit-text-fill-color: #e11d48;",
          "  text-shadow: 0 0 10px rgba(225, 29, 72, 0.28);",
          "  transition: opacity 0.14s ease;",
          "}",
          'html[data-theme="dark"] .geminichat-away-overlay, body.dark .geminichat-away-overlay, .dark .geminichat-away-overlay {',
          "  color: #fb7185;",
          "  -webkit-text-fill-color: #fb7185;",
          "  text-shadow: 0 0 12px rgba(244, 63, 94, 0.42);",
          "}",
          ".geminichat-away-overlay.is-scrambling {",
          "  font-family: ui-monospace, Consolas, monospace;",
          "  color: #f43f5e;",
          "  -webkit-text-fill-color: #f43f5e;",
          "  text-shadow: -1.5px 0 rgba(34, 211, 238, 0.45), 1.5px 0 rgba(225, 29, 72, 0.72);",
          "}",
        ].join("\\n");
        const ensureAwayStyle = () => {
          let st = document.getElementById("geminichat-away-style");
          if (!st && document.head) {
            st = document.createElement("style");
            st.id = "geminichat-away-style";
            document.head.appendChild(st);
          }
          if (!st) return;
          if (st.textContent !== AWAY_CSS_TEXT) {
            st.textContent = AWAY_CSS_TEXT;
          }
        };

        ensureAwayStyle();

        if (!window.__geminiChatAwayCtrl) {
          const GLITCH_CHARS = "▓▒░█╬┼×#/?!§∆¥¤";
          const state = {
            active: false,
            mode: "idle",
            targetText: "",
            hosts: [],
            rafId: 0,
            holdTimer: 0,
            convSignature: "",
          };

          const isVisibleRect = (el) => {
            if (!el || !el.isConnected) return false;
            const r = el.getBoundingClientRect();
            return r.width > 36 && r.height >= 12 && r.height <= 46 && r.bottom > 0 && r.right > 0;
          };

          const pickBestTextLeaf = (root) => {
            if (!root) return null;
            const candidates = Array.from(root.querySelectorAll("span, div, p, h1, h2, h3, a"));
            let best = null;
            let bestScore = -1;
            for (const node of candidates) {
              if (node.classList && node.classList.contains("geminichat-away-overlay")) continue;
              if (node.closest("svg, button[aria-label*='Close' i], input, textarea")) continue;
              const txt = (node.textContent || "").trim();
              if (!txt || txt.length > 90) continue;
              if (!isVisibleRect(node)) continue;
              const hasDirectText = Array.from(node.childNodes).some(
                (ch) => ch.nodeType === 3 && (ch.nodeValue || "").trim().length > 0
              );
              const r = node.getBoundingClientRect();
              const score = (hasDirectText ? 100 : 10) + Math.min(80, r.width / 4) - node.children.length * 15;
              if (score > bestScore) {
                bestScore = score;
                best = node;
              }
            }
            if (best) return best;
            return isVisibleRect(root) && (root.textContent || "").trim() ? root : null;
          };

          const detectCurrentConvId = () => {
            const uuidRe = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
            const conv = pickActiveConversationView();
            if (conv) {
              const holder = conv.closest("[data-conversation-id]") || document.querySelector("[data-conversation-id]");
              if (holder) {
                const m = (holder.getAttribute("data-conversation-id") || "").match(uuidRe);
                if (m) return m[0];
              }
            }
            const urlM = String(window.location.href || "").match(uuidRe);
            return urlM ? urlM[0] : "";
          };

          const findTargetTitleElements = () => {
            const found = [];
            const addUnique = (el) => {
              if (!el || !isVisibleRect(el)) return;
              for (const existing of found) {
                if (existing === el || existing.contains(el) || el.contains(existing)) return;
              }
              found.push(el);
            };

            let sidebarTitleText = "";
            const convId = detectCurrentConvId();

            // 1) 定位左侧边栏当前激活对话标题
            let sidebarItem = null;
            if (convId) {
              const idMatches = Array.from(document.querySelectorAll('[data-conversation-id="' + convId + '"]'));
              sidebarItem = idMatches.find((n) => {
                if (n.closest('div[data-testid="conversation-view"]')) return false;
                const r = n.getBoundingClientRect();
                return r.left < window.innerWidth * 0.42 && r.height > 14 && r.height < 80;
              }) || null;
            }
            if (!sidebarItem) {
              const navRoots = Array.from(document.querySelectorAll('aside, nav, [role="navigation"], [data-testid*="sidebar" i], [class*="sidebar" i]'));
              for (const nav of navRoots) {
                const activeEl = nav.querySelector('[aria-current="page"], [aria-selected="true"], [data-active="true"], [data-selected="true"], [data-state="active"]');
                if (activeEl && !activeEl.closest('div[data-testid="conversation-view"]')) {
                  sidebarItem = activeEl;
                  break;
                }
              }
            }
            if (sidebarItem) {
              const leaf = pickBestTextLeaf(sidebarItem);
              if (leaf) {
                sidebarTitleText = (leaf.textContent || "").trim();
                addUnique(leaf);
              }
            }

            // 2) 定位聊天区顶部标题（排除侧边栏、输入框与消息正文）
            const conv = pickActiveConversationView();
            const convRect = conv ? conv.getBoundingClientRect() : null;
            const headerSelectors = [
              'header [data-testid*="title" i]',
              '[data-testid*="conversation-title" i]',
              '[data-testid*="chat-title" i]',
              '[data-testid*="header" i] h1, [data-testid*="header" i] h2, [data-testid*="header" i] span',
              'header h1, header h2, header span, header div',
            ];
            let headerBest = null;
            let headerBestScore = -1;
            const seenHeader = new Set();
            for (const sel of headerSelectors) {
              let nodes = [];
              try { nodes = Array.from(document.querySelectorAll(sel)); } catch (_) {}
              for (const n of nodes) {
                if (seenHeader.has(n)) continue;
                seenHeader.add(n);
                if (n.classList && n.classList.contains("geminichat-away-overlay")) continue;
                if (n.closest('div[data-testid="conversation-view"], aside, nav, [role="navigation"], button, input, textarea, [contenteditable="true"]')) continue;
                if (!isVisibleRect(n)) continue;
                const r = n.getBoundingClientRect();
                if (r.top > 92) continue;
                if (convRect && r.right < convRect.left - 20) continue;
                const txt = (n.textContent || "").trim();
                if (!txt || txt.length < 2 || txt.length > 80) continue;
                if (/^(Antigravity|Workspace|View|Window|File|Edit|Help|Open IDE|Settings)$/i.test(txt)) continue;
                const hasDirectText = Array.from(n.childNodes).some(
                  (ch) => ch.nodeType === 3 && (ch.nodeValue || "").trim().length > 0
                );
                if (!hasDirectText) continue;
                let score = 20 + Math.min(60, r.width / 5) - n.children.length * 10;
                if (sidebarTitleText && txt === sidebarTitleText) score += 200;
                if (r.left >= (convRect ? convRect.left - 10 : 180)) score += 30;
                if (score > headerBestScore) {
                  headerBestScore = score;
                  headerBest = n;
                }
              }
            }
            if (headerBest) {
              addUnique(headerBest);
            }
            return found;
          };

          const clearTimers = () => {
            if (state.rafId) {
              cancelAnimationFrame(state.rafId);
              state.rafId = 0;
            }
            if (state.holdTimer) {
              clearTimeout(state.holdTimer);
              state.holdTimer = 0;
            }
          };

          const cleanupNow = () => {
            clearTimers();
            for (const item of state.hosts) {
              try {
                if (item.overlay && item.overlay.parentNode) {
                  item.overlay.parentNode.removeChild(item.overlay);
                }
                if (item.el && item.el.classList) {
                  item.el.classList.remove("geminichat-away-host", "geminichat-away-masked");
                }
              } catch (_) {}
            }
            state.hosts = [];
            state.active = false;
            state.mode = "idle";
            state.targetText = "";
          };

          const ensureOverlaysAttached = () => {
            const targets = findTargetTitleElements();
            if (targets.length === 0) return [];
            const nextHosts = [];
            for (const el of targets) {
              const origText = (el.textContent || "").trim();
              let ov = el.querySelector(":scope > .geminichat-away-overlay");
              if (!ov) {
                ov = document.createElement("span");
                ov.className = "geminichat-away-overlay";
                ov.setAttribute("aria-hidden", "true");
                el.appendChild(ov);
              }
              el.classList.add("geminichat-away-host", "geminichat-away-masked");
              nextHosts.push({ el, overlay: ov, origText });
            }
            // 移除不再命中的旧宿主
            for (const old of state.hosts) {
              if (!targets.includes(old.el)) {
                try {
                  if (old.overlay && old.overlay.parentNode) old.overlay.parentNode.removeChild(old.overlay);
                  if (old.el && old.el.classList) old.el.classList.remove("geminichat-away-host", "geminichat-away-masked");
                } catch (_) {}
              }
            }
            state.hosts = nextHosts;
            return nextHosts;
          };

          const buildScrambledText = (fromText, toText, p, seedTick) => {
            const targetLen = Math.max(4, Math.round(fromText.length + (toText.length - fromText.length) * p));
            const out = [];
            for (let i = 0; i < targetLen; i += 1) {
              const lockAt = i / Math.max(1, targetLen);
              if (p > lockAt + 0.16 && i < toText.length) {
                out.push(toText[i]);
              } else {
                const idx = Math.abs((i * 17 + seedTick * 7 + Math.floor(p * 31)) % GLITCH_CHARS.length);
                out.push(GLITCH_CHARS[idx]);
              }
            }
            return out.join("");
          };

          const runRevealAnimation = (text, durationMs, onDone) => {
            clearTimers();
            const hosts = ensureOverlaysAttached();
            if (hosts.length === 0) {
              cleanupNow();
              return;
            }
            state.active = true;
            state.targetText = text;
            state.convSignature = detectCurrentConvId();

            if (durationMs <= 0) {
              for (const h of hosts) {
                h.overlay.classList.remove("is-scrambling");
                h.overlay.textContent = text;
              }
              if (typeof onDone === "function") onDone();
              return;
            }

            const startAt = performance.now();
            let tick = 0;
            const step = (now) => {
              const p = Math.min(1, (now - startAt) / durationMs);
              tick += 1;
              for (const h of state.hosts) {
                if (!h.el.isConnected) continue;
                if (p < 1) {
                  h.overlay.classList.add("is-scrambling");
                  h.overlay.textContent = buildScrambledText(h.origText, text, p, tick);
                } else {
                  h.overlay.classList.remove("is-scrambling");
                  h.overlay.textContent = text;
                }
              }
              if (p < 1) {
                state.rafId = requestAnimationFrame(step);
              } else {
                state.rafId = 0;
                if (typeof onDone === "function") onDone();
              }
            };
            state.rafId = requestAnimationFrame(step);
          };

          const runRetractAnimation = (durationMs = 380) => {
            if (!state.active || state.hosts.length === 0) {
              cleanupNow();
              return;
            }
            clearTimers();
            state.mode = "retracting";
            const startAt = performance.now();
            let tick = 0;
            const step = (now) => {
              const p = Math.min(1, (now - startAt) / durationMs);
              tick += 1;
              for (const h of state.hosts) {
                if (!h.el.isConnected) continue;
                h.overlay.classList.add("is-scrambling");
                h.overlay.textContent = buildScrambledText(state.targetText, h.origText, p, tick);
                if (p > 0.72) {
                  h.overlay.style.opacity = String(Math.max(0, (1 - p) / 0.28).toFixed(3));
                }
              }
              if (p < 1) {
                state.rafId = requestAnimationFrame(step);
              } else {
                cleanupNow();
              }
            };
            state.rafId = requestAnimationFrame(step);
          };

          // 切换对话或开始输入时立即优雅撤回，杜绝红字残留串页
          window.addEventListener("keydown", () => {
            if (state.active && state.mode !== "retracting") {
              runRetractAnimation(260);
            }
          }, true);
          window.addEventListener("click", () => {
            if (!state.active || state.mode === "retracting") return;
            setTimeout(() => {
              const nowConv = detectCurrentConvId();
              if (state.active && nowConv && state.convSignature && nowConv !== state.convSignature) {
                cleanupNow();
              }
            }, 120);
          }, true);

          window.__geminiChatAwayCtrl = {
            showBackground(text) {
              state.mode = "away";
              runRevealAnimation(text, 340, null);
            },
            updateBackground(text) {
              if (!state.active) {
                state.mode = "away";
                runRevealAnimation(text, 320, null);
                return;
              }
              state.targetText = text;
              for (const h of state.hosts) {
                if (h.overlay) h.overlay.textContent = text;
              }
            },
            onWindowFocus(holdMs = 2200, flashbackText = "", flashbackMs = 850) {
              if (!state.active || state.mode === "retracting") return;
              state.mode = "caught";
              if (state.holdTimer) clearTimeout(state.holdTimer);
              const safeHold = Math.max(800, Math.min(8000, Number(holdMs) || 2200));
              const fbText = typeof flashbackText === "string" ? flashbackText.trim() : "";
              const safeFbMs = Math.max(400, Math.min(2000, Number(flashbackMs) || 850));
              state.holdTimer = setTimeout(() => {
                state.holdTimer = 0;
                if (fbText && state.active && state.mode !== "retracting") {
                  state.mode = "flashback";
                  runRevealAnimation(fbText, 200, () => {
                    state.holdTimer = setTimeout(() => {
                      state.holdTimer = 0;
                      runRetractAnimation(360);
                    }, safeFbMs);
                  });
                } else {
                  runRetractAnimation(380);
                }
              }, safeHold);
            },
            preview(text, holdMs = 2200, flashbackText = "", flashbackMs = 850) {
              state.mode = "preview";
              const safeHold = Math.max(800, Math.min(8000, Number(holdMs) || 2200));
              const fbText = typeof flashbackText === "string" ? flashbackText.trim() : "";
              const safeFbMs = Math.max(400, Math.min(2000, Number(flashbackMs) || 850));
              runRevealAnimation(text, 360, () => {
                state.holdTimer = setTimeout(() => {
                  state.holdTimer = 0;
                  if (fbText && state.active && state.mode !== "retracting") {
                    state.mode = "flashback";
                    runRevealAnimation(fbText, 200, () => {
                      state.holdTimer = setTimeout(() => {
                        state.holdTimer = 0;
                        runRetractAnimation(360);
                      }, safeFbMs);
                    });
                  } else {
                    runRetractAnimation(380);
                  }
                }, safeHold);
              });
            },
            clear: cleanupNow,
          };
        }

        if (!cfg.awayEasterEgg || !cfg.awayEasterEgg.enabled) {
          if (window.__geminiChatAwayCtrl && typeof window.__geminiChatAwayCtrl.clear === "function") {
            window.__geminiChatAwayCtrl.clear();
          }
        }
        if (window.__agIdleReconciler && typeof window.__agIdleReconciler.setEnabled === "function") {
          window.__agIdleReconciler.setEnabled(Boolean(cfg.awayEasterEgg && cfg.awayEasterEgg.enabled));
        }

        applyAvatars();
      })();
    `;

    const reconcilerBoot =
      idleReconciler && typeof idleReconciler.buildReconcilerBootstrapScript === "function"
        ? idleReconciler.buildReconcilerBootstrapScript({
            lang: detectSystemLang(),
            debug: process.env.AG_GEMINICHAT_DEBUG_EGGS === "1",
          })
        : "";
    const combinedScript = reconcilerBoot ? `${reconcilerBoot}\n${script}` : script;
    void targetWc
      .executeJavaScript(combinedScript)
      .then(() => {
        if (seq === avatarSyncSeq) {
          lastSyncedAvatarVersionKey = avatars.versionKey || "";
        }
      })
      .catch(() => {
        if (seq === avatarSyncSeq) {
          lastSyncedAvatarVersionKey = "";
        }
      });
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
        void resolveConversationContextAsync(q).then((ctx) => {
          if (!win.isDestroyed() && targetWc && !targetWc.isDestroyed()) {
            const call = `window.__geminiChatSetConvContext && window.__geminiChatSetConvContext(${JSON.stringify(
              q.key || ""
            )}, ${JSON.stringify(ctx)});`;
            void targetWc.executeJavaScript(call).catch(() => {});
          }
        });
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
    lastSyncedAvatarVersionKey = "";
    const cfg = loadConfig();
    syncToRenderer(cfg, resolveAllAvatarUrls(cfg));
  };

  // SPA 页内切换会话无需重复向渲染进程灌入整段引导脚本与 Base64 头像，仅轻量触发一次重扫即可
  const onDidNavigateInPage = () => {
    if (!win || win.isDestroyed() || !targetWc || targetWc.isDestroyed()) {
      return;
    }
    void targetWc
      .executeJavaScript(
        'if (window.__geminiChatScheduleApply) { window.__geminiChatScheduleApply(); true; } else { false; }'
      )
      .then((alreadyMounted) => {
        if (!alreadyMounted) {
          onDidFinishLoad();
        }
      })
      .catch(() => {});
  };

  // ---- 主进程彩蛋状态机（固定 3/10/30 分钟三阶 + 2/3 阶切回 0.85s 回神闪回）----
  let latestAwayCfg = normalizeAwayEasterEggConfig(loadConfig().awayEasterEgg);
  let blurredAt = 0;
  let awayActive = false;
  let awayLastTier = 0;
  let awayCurrentTemplate = "";
  let awayTimer = null;
  let blurConfirmTimer = null;

  const clearAwayTimers = () => {
    if (awayTimer) {
      clearTimeout(awayTimer);
      awayTimer = null;
    }
    if (blurConfirmTimer) {
      clearTimeout(blurConfirmTimer);
      blurConfirmTimer = null;
    }
  };

  const isAnyAppWindowFocused = () => {
    try {
      if (win && !win.isDestroyed() && typeof win.isFocused === "function" && win.isFocused()) {
        return true;
      }
      if (electron.BrowserWindow && typeof electron.BrowserWindow.getAllWindows === "function") {
        for (const w of electron.BrowserWindow.getAllWindows()) {
          if (w && !w.isDestroyed() && typeof w.isFocused === "function" && w.isFocused()) {
            return true;
          }
        }
      }
      if (electron.BaseWindow && typeof electron.BaseWindow.getAllWindows === "function") {
        for (const w of electron.BaseWindow.getAllWindows()) {
          if (w && !w.isDestroyed() && typeof w.isFocused === "function" && w.isFocused()) {
            return true;
          }
        }
      }
    } catch (_) {
      // Fallback
    }
    return false;
  };

  const evalInRenderer = (js) => {
    if (!win || win.isDestroyed() || !targetWc || targetWc.isDestroyed()) return;
    void targetWc.executeJavaScript(js).catch(() => {});
  };

  const scheduleAwayTick = () => {
    clearAwayTimers();
    if (!latestAwayCfg || !latestAwayCfg.enabled || !blurredAt) return;
    const elapsedMs = Date.now() - blurredAt;
    const thresholdMs = AWAY_TIER_THRESHOLDS[0] * 60 * 1000;
    const delayMs = elapsedMs < thresholdMs
      ? Math.max(500, thresholdMs - elapsedMs)
      : Math.max(1000, 60000 - (elapsedMs % 60000));

    awayTimer = setTimeout(() => {
      awayTimer = null;
      if (!latestAwayCfg || !latestAwayCfg.enabled || !blurredAt || isAnyAppWindowFocused()) {
        return;
      }
      const mins = Math.max(
        AWAY_TIER_THRESHOLDS[0],
        Math.floor((Date.now() - blurredAt) / 60000)
      );
      const nextTier = mins >= AWAY_TIER_THRESHOLDS[2] ? 3 : mins >= AWAY_TIER_THRESHOLDS[1] ? 2 : 1;
      if (!awayActive || nextTier !== awayLastTier) {
        const picked = pickAwayEasterEggMessage(latestAwayCfg, mins, nextTier);
        awayActive = true;
        awayLastTier = picked.tier;
        awayCurrentTemplate = picked.template;
        evalInRenderer(
          `window.__geminiChatAwayCtrl && window.__geminiChatAwayCtrl.showBackground(${JSON.stringify(picked.text)});`
        );
      } else if (awayCurrentTemplate && awayCurrentTemplate.includes("{x}")) {
        // 同阶内仅当当前句含 {x} 时动态更新分钟数，避免每分钟切换人设
        const refreshed = awayCurrentTemplate.split("{x}").join(String(mins));
        evalInRenderer(
          `window.__geminiChatAwayCtrl && window.__geminiChatAwayCtrl.updateBackground(${JSON.stringify(refreshed)});`
        );
      }
      scheduleAwayTick();
    }, delayMs);
  };

  const handleWindowBlur = () => {
    if (!latestAwayCfg || !latestAwayCfg.enabled) return;
    if (blurConfirmTimer) clearTimeout(blurConfirmTimer);
    // 延迟 250ms 复核，避免窗口间切换（如打开插件侧边栏设置窗）误判为离开应用
    blurConfirmTimer = setTimeout(() => {
      blurConfirmTimer = null;
      if (!latestAwayCfg || !latestAwayCfg.enabled || isAnyAppWindowFocused()) return;
      if (!blurredAt) {
        blurredAt = Date.now();
        awayActive = false;
        awayLastTier = 0;
        awayCurrentTemplate = "";
      }
      scheduleAwayTick();
    }, 250);
  };

  const handleWindowFocus = () => {
    clearAwayTimers();
    if (!blurredAt) return;
    const wasAway = awayActive;
    const triggeredTier = awayLastTier;
    const elapsedMins = Math.floor((Date.now() - blurredAt) / 60000);
    blurredAt = 0;
    awayActive = false;
    awayLastTier = 0;
    awayCurrentTemplate = "";

    if (!latestAwayCfg || !latestAwayCfg.enabled) {
      evalInRenderer("window.__geminiChatAwayCtrl && window.__geminiChatAwayCtrl.clear();");
      return;
    }

    const awayWasTriggered = wasAway || elapsedMins >= AWAY_TIER_THRESHOLDS[0];
    if (wasAway) {
      const useFlashback = triggeredTier >= 2;
      const holdMs = useFlashback ? AWAY_FLASHBACK_HOLD_MS : AWAY_TIER1_HOLD_MS;
      const fbText = useFlashback ? pickAwayReturnFlashback() : "";
      evalInRenderer(
        `window.__geminiChatAwayCtrl && window.__geminiChatAwayCtrl.onWindowFocus(${holdMs}, ${JSON.stringify(fbText)}, ${AWAY_FLASHBACK_DURATION_MS});`
      );
    } else if (elapsedMins >= AWAY_TIER_THRESHOLDS[0]) {
      // 休眠唤醒等场景下定时器尚未触发但已满 3 分钟：切回瞬间直接演出
      const picked = pickAwayEasterEggMessage(latestAwayCfg, elapsedMins, null);
      const useFlashback = picked.tier >= 2;
      const holdMs = useFlashback ? AWAY_FLASHBACK_HOLD_MS : AWAY_TIER1_HOLD_MS;
      const fbText = useFlashback ? pickAwayReturnFlashback() : "";
      evalInRenderer(
        `window.__geminiChatAwayCtrl && window.__geminiChatAwayCtrl.preview(${JSON.stringify(picked.text)}, ${holdMs}, ${JSON.stringify(fbText)}, ${AWAY_FLASHBACK_DURATION_MS});`
      );
    }

    if (elapsedMins >= 1) {
      evalInRenderer(
        `window.__agIdleReconciler && window.__agIdleReconciler.onWindowReturn(${elapsedMins}, ${awayWasTriggered ? "true" : "false"});`
      );
    }
  };

  const onDevtoolsOpened = () => {
    if (!latestAwayCfg || !latestAwayCfg.enabled) return;
    if (!idleReconciler || typeof idleReconciler.buildDevtoolsBannerScript !== "function") return;
    evalInRenderer(idleReconciler.buildDevtoolsBannerScript(detectSystemLang()));
  };

  if (win && typeof win.on === "function") {
    win.on("blur", handleWindowBlur);
    win.on("focus", handleWindowFocus);
    win.on("minimize", handleWindowBlur);
    win.on("restore", handleWindowFocus);
  }

  if (targetWc && !targetWc.isDestroyed()) {
    targetWc.on("console-message", onConsoleMessage);
    targetWc.on("did-finish-load", onDidFinishLoad);
    targetWc.on("did-navigate-in-page", onDidNavigateInPage);
    targetWc.on("devtools-opened", onDevtoolsOpened);
    if (!targetWc.isLoading() && isRealAppUrl(targetWc.getURL())) {
      const cfg = loadConfig();
      syncToRenderer(cfg, resolveAllAvatarUrls(cfg));
    }
  }

  return {
    applyConfig(nextCfg, preResolvedAvatars) {
      latestAwayCfg = normalizeAwayEasterEggConfig(nextCfg && nextCfg.awayEasterEgg);
      if (!latestAwayCfg.enabled) {
        clearAwayTimers();
        blurredAt = 0;
        awayActive = false;
        awayLastTier = 0;
        awayCurrentTemplate = "";
      }
      if (!win || win.isDestroyed() || !targetWc || targetWc.isDestroyed()) {
        return;
      }
      const seq = ++avatarSyncSeq;
      const avatars = preResolvedAvatars || resolveAllAvatarUrls(nextCfg);
      const nextVersionKey = avatars.versionKey || "";
      const hasShittimInstalled = detectShittimInstalled();
      const canSendDelta = Boolean(
        lastSyncedAvatarVersionKey && nextVersionKey && lastSyncedAvatarVersionKey === nextVersionKey
      );

      let updateScript = "";
      if (canSendDelta) {
        const deltaPayload = JSON.stringify({
          enabled: nextCfg.enabled !== false,
          speakerName: nextCfg.speakerName || "Gemini",
          showModelName: nextCfg.showModelName !== false,
          perModelEnabled: Boolean(nextCfg.perModelEnabled),
          modelSettings: nextCfg.modelSettings || {},
          hasCustomDefaultAvatar: Boolean(avatars.hasCustomDefaultAvatar),
          avatarVersionKey: nextVersionKey,
          hasShittimInstalled,
          awayEasterEgg: normalizeAwayEasterEggConfig(nextCfg.awayEasterEgg),
        });
        updateScript = `(() => {
            if (
              !window.__geminiChatObserverInstalled ||
              typeof window.__geminiChatApplyAvatars !== "function" ||
              !window.__geminiChatAvatarCfg ||
              !window.__geminiChatAvatarCfg.defaultAvatarUrl ||
              window.__geminiChatAvatarVersionKey !== ${JSON.stringify(nextVersionKey)}
            ) return false;
            window.__geminiChatAvatarCfg = Object.assign({}, window.__geminiChatAvatarCfg, ${deltaPayload});
            if (!window.__geminiChatAvatarCfg.awayEasterEgg || !window.__geminiChatAvatarCfg.awayEasterEgg.enabled) {
              if (window.__geminiChatAwayCtrl && typeof window.__geminiChatAwayCtrl.clear === "function") {
                window.__geminiChatAwayCtrl.clear();
              }
            }
            if (window.__agIdleReconciler && typeof window.__agIdleReconciler.setEnabled === "function") {
              window.__agIdleReconciler.setEnabled(Boolean(window.__geminiChatAvatarCfg.awayEasterEgg && window.__geminiChatAvatarCfg.awayEasterEgg.enabled));
            }
            window.__geminiChatApplyAvatars();
            return true;
          })()`;
      } else {
        const fullPayload = JSON.stringify({
          enabled: nextCfg.enabled !== false,
          speakerName: nextCfg.speakerName || "Gemini",
          showModelName: nextCfg.showModelName !== false,
          perModelEnabled: Boolean(nextCfg.perModelEnabled),
          modelSettings: nextCfg.modelSettings || {},
          defaultAvatarUrl: avatars.defaultAvatarUrl,
          claudeDefaultAvatarUrl: avatars.claudeDefaultAvatarUrl,
          hasCustomDefaultAvatar: Boolean(avatars.hasCustomDefaultAvatar),
          modelAvatarUrls: avatars.modelAvatarUrls,
          avatarVersionKey: nextVersionKey,
          hasShittimInstalled,
          awayEasterEgg: normalizeAwayEasterEggConfig(nextCfg.awayEasterEgg),
        });
        updateScript = `(() => {
            if (!window.__geminiChatObserverInstalled || typeof window.__geminiChatApplyAvatars !== "function") return false;
            window.__geminiChatAvatarCfg = ${fullPayload};
            window.__geminiChatAvatarVersionKey = ${JSON.stringify(nextVersionKey)};
            if (!window.__geminiChatAvatarCfg.awayEasterEgg || !window.__geminiChatAvatarCfg.awayEasterEgg.enabled) {
              if (window.__geminiChatAwayCtrl && typeof window.__geminiChatAwayCtrl.clear === "function") {
                window.__geminiChatAwayCtrl.clear();
              }
            }
            if (window.__agIdleReconciler && typeof window.__agIdleReconciler.setEnabled === "function") {
              window.__agIdleReconciler.setEnabled(Boolean(window.__geminiChatAvatarCfg.awayEasterEgg && window.__geminiChatAvatarCfg.awayEasterEgg.enabled));
            }
            window.__geminiChatApplyAvatars();
            return true;
          })()`;
      }

      void targetWc
        .executeJavaScript(updateScript)
        .then((handled) => {
          if (handled) {
            if (seq === avatarSyncSeq) {
              lastSyncedAvatarVersionKey = nextVersionKey;
            }
          } else if (seq === avatarSyncSeq) {
            lastSyncedAvatarVersionKey = "";
            syncToRenderer(nextCfg, avatars);
          }
        })
        .catch(() => {
          if (seq === avatarSyncSeq) {
            lastSyncedAvatarVersionKey = "";
          }
        });
    },
    dispose() {
      clearAwayTimers();
      try {
        if (win && !win.isDestroyed() && typeof win.off === "function") {
          win.off("blur", handleWindowBlur);
          win.off("focus", handleWindowFocus);
          win.off("minimize", handleWindowBlur);
          win.off("restore", handleWindowFocus);
        }
        if (!win.isDestroyed() && targetWc && !targetWc.isDestroyed()) {
          targetWc.off("did-finish-load", onDidFinishLoad);
          targetWc.off("did-navigate-in-page", onDidNavigateInPage);
          targetWc.off("console-message", onConsoleMessage);
          targetWc.off("devtools-opened", onDevtoolsOpened);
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
  // 通过 web-contents-created + 下一 tick 扫描 Hub 窗口精确挂载到 hubWcv；使用 once 避免永久累积监听器。
  electron.app.on("web-contents-created", (_event, wc) => {
    setImmediate(scanAndAttachHubWindows);
    if (wc && typeof wc.once === "function" && !(typeof wc.isDestroyed === "function" && wc.isDestroyed())) {
      wc.once("did-finish-load", scanAndAttachHubWindows);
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
