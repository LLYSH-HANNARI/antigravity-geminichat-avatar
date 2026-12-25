/* __AG_GEMINICHAT_AVATAR_LOADER_START__ */
/* __AG_GEMINICHAT_LOADER_VERSION=2__ */
"use strict";

/**
 * Antigravity 2.0 对话头像插件（GeminiChat Avatar）极简 ASAR 引导垫片 (Loader v2)
 *
 * 职责：
 * 1. 联动 ~/.gemini/config/config.json 插件开关与 ~/.gemini/config/plugins/antigravity-geminichat-avatar 目录状态，
 *    禁用或卸载删目录后立即静默退出，绝不干扰官方原版与其他插件；
 * 2. 按优先级加载外置运行时：--dev 本地仓库 -> runtime/geminiChatAvatar.js -> backup/geminiChatAvatar.js（Crash Guard）；
 * 3. 维护 12 小时自动检查 GitHub Release 更新调度、去重后的 Electron 原生系统通知、deferred-swap 与官方更新纯内存接力监听；
 * 4. 冷启动与触发重启前自动清理已生效的 pendingUpdateVersion / pendingUpdateNotes / pendingLoaderUpgrade，防止弹窗死循环。
 */

const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const { execFile, spawn } = require("child_process");
const electronMod = require("electron");
const { app, Notification } = electronMod;

const PLUGIN_ID = "antigravity-geminichat-avatar";
const LOADER_VERSION = 2;
const DEFAULT_VERSION = "2.1.3";
const ONE_HOUR_MS = 60 * 60 * 1000;
const INITIAL_UPDATE_CHECK_DELAY_MS = 9000;

let cachedRuntimeMod = null;
let cachedRuntimeActive = false;
let checkInFlight = null;
let lastNotifiedVersion = "";

/**
 * 获取配置根目录（~/.gemini/config 或 AG_GEMINICHAT_CONFIG_DIR 测试覆盖）
 */
function getGeminiConfigDir() {
  const envCfg = process.env.AG_GEMINICHAT_CONFIG_DIR;
  if (envCfg && envCfg.trim()) {
    return envCfg.trim();
  }
  return path.join(os.homedir(), ".gemini", "config");
}

/**
 * 获取插件安装根目录
 */
function getPluginRoot() {
  const envRoot = process.env.AG_GEMINICHAT_PLUGIN_ROOT;
  if (envRoot && envRoot.trim()) {
    return envRoot.trim();
  }
  return path.join(getGeminiConfigDir(), "plugins", PLUGIN_ID);
}

/**
 * 获取原生引擎二进制路径
 */
function getBinaryPath() {
  const binName = process.platform === "win32" ? "ag-geminichat-avatar.exe" : "ag-geminichat-avatar";
  return path.join(getPluginRoot(), "bin", binName);
}

function getStatePath() {
  return path.join(getPluginRoot(), "state.json");
}

/**
 * 语义化版本严格比较：仅当 remote 严格高于 local 时返回 true
 */
function isNewerVersion(remote, local) {
  function parse(raw) {
    const clean = String(raw || "").trim().replace(/^[vV]+/, "");
    const core = clean.split(/[-+]/)[0] || clean;
    const parts = core.split(".");
    return [
      parseInt(parts[0], 10) || 0,
      parseInt(parts[1], 10) || 0,
      parseInt(parts[2], 10) || 0,
    ];
  }
  const r = parse(remote);
  const l = parse(local);
  for (let i = 0; i < 3; i += 1) {
    if (r[i] !== l[i]) return r[i] > l[i];
  }
  return false;
}

/**
 * 读取当前磁盘 runtime-meta.json 的实际运行版本号
 */
function readRunningRuntimeVersion() {
  try {
    const metaPath = path.join(getPluginRoot(), "runtime", "runtime-meta.json");
    if (fs.existsSync(metaPath)) {
      const parsed = JSON.parse(fs.readFileSync(metaPath, "utf8"));
      if (parsed && typeof parsed.version === "string" && parsed.version.trim()) {
        return parsed.version.trim();
      }
    }
  } catch (_) {
    // Fallback below
  }
  return DEFAULT_VERSION;
}

/**
 * 安全读取插件状态 state.json
 */
function readStateSafe() {
  const fallback = {
    version: DEFAULT_VERSION,
    loaderVersion: LOADER_VERSION,
    autoUpdate: true,
    checkIntervalHours: 12,
    mirrorPrefix: "",
    lastCheckAt: 0,
    pendingUpdateVersion: null,
    pendingUpdateNotes: null,
    pendingLoaderUpgrade: false,
    devRepoRoot: null,
    isDevMode: false,
  };
  try {
    const statePath = getStatePath();
    if (!fs.existsSync(statePath)) {
      return fallback;
    }
    const parsed = JSON.parse(fs.readFileSync(statePath, "utf8"));
    const devRepoRoot =
      typeof parsed.devRepoRoot === "string" && parsed.devRepoRoot.trim()
        ? parsed.devRepoRoot.trim()
        : null;
    return {
      version: typeof parsed.version === "string" && parsed.version ? parsed.version : DEFAULT_VERSION,
      loaderVersion: Number(parsed.loaderVersion || LOADER_VERSION),
      autoUpdate: parsed.autoUpdate !== false,
      checkIntervalHours: Number(parsed.checkIntervalHours || 12),
      mirrorPrefix: typeof parsed.mirrorPrefix === "string" ? parsed.mirrorPrefix : "",
      lastCheckAt: Number(parsed.lastCheckAt || 0),
      pendingUpdateVersion: parsed.pendingUpdateVersion || null,
      pendingUpdateNotes: parsed.pendingUpdateNotes || null,
      pendingLoaderUpgrade: Boolean(parsed.pendingLoaderUpgrade),
      devRepoRoot,
      isDevMode: Boolean(devRepoRoot),
    };
  } catch (_) {
    return fallback;
  }
}

/**
 * 原子局部更新 state.json（仅覆写明确传入字段，保留其余字段）
 */
function writeStatePatchSafe(patch) {
  try {
    const statePath = getStatePath();
    if (!fs.existsSync(statePath)) {
      return;
    }
    const rawObj = JSON.parse(fs.readFileSync(statePath, "utf8"));
    if (!rawObj || typeof rawObj !== "object") {
      return;
    }
    if (patch && patch.clearPendingUpdate) {
      rawObj.pendingUpdateVersion = null;
      rawObj.pendingUpdateNotes = null;
      rawObj.pendingLoaderUpgrade = false;
    }
    const nextText = JSON.stringify(rawObj, null, 2) + "\n";
    const tmpPath = `${statePath}.tmp`;
    fs.writeFileSync(tmpPath, nextText, "utf8");
    try {
      fs.renameSync(tmpPath, statePath);
    } catch (_) {
      fs.writeFileSync(statePath, nextText, "utf8");
      try {
        fs.unlinkSync(tmpPath);
      } catch (_) {}
    }
  } catch (_) {
    // Ignore write failure
  }
}

/**
 * 清理已生效或已触发重启的待生效更新标记，阻断重启后重复弹窗
 */
function clearPendingUpdateStateSafe() {
  try {
    const cur = readStateSafe();
    if (!cur.pendingUpdateVersion && !cur.pendingUpdateNotes && !cur.pendingLoaderUpgrade) {
      return;
    }
    writeStatePatchSafe({ clearPendingUpdate: true });
  } catch (_) {
    // Ignore cleanup errors
  }
}

/**
 * 判断磁盘是否存在尚未退出切换的 staged ASAR 或新版引擎二进制
 */
function hasPendingStagedSwap() {
  try {
    const resourcesDir = process.resourcesPath || "";
    const asarPath = resourcesDir ? path.join(resourcesDir, "app.asar") : "";
    const stagedAsar = asarPath ? `${asarPath}.geminichat-staged` : "";
    const newBinPath = `${getBinaryPath()}.new`;
    return Boolean(
      (stagedAsar && fs.existsSync(stagedAsar)) || (newBinPath && fs.existsSync(newBinPath))
    );
  } catch (_) {
    return false;
  }
}

/**
 * 检查插件目录是否存在且未在 Antigravity config.json 中被禁用
 */
function isPluginEnabledAndInstalled() {
  try {
    const pluginRoot = getPluginRoot();
    if (!fs.existsSync(pluginRoot) || !fs.existsSync(path.join(pluginRoot, "plugin.json"))) {
      return false;
    }
    const configPath = path.join(getGeminiConfigDir(), "config.json");
    if (fs.existsSync(configPath)) {
      const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
      if (
        parsed &&
        parsed.plugins &&
        parsed.plugins[PLUGIN_ID] &&
        parsed.plugins[PLUGIN_ID].enabled === false
      ) {
        return false;
      }
    }
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * 调用本地 Rust 原生引擎子命令并解析 JSON 返回
 * @param {string[]} args
 */
function runEngine(args) {
  return new Promise((resolve) => {
    const bin = getBinaryPath();
    if (!fs.existsSync(bin)) {
      resolve({ ok: false, error: "未找到本地更新引擎: " + bin });
      return;
    }
    execFile(bin, args, { windowsHide: true, timeout: 120000 }, (err, stdout, stderr) => {
      const text = String(stdout || "").trim();
      if (text) {
        try {
          resolve(JSON.parse(text));
          return;
        } catch (_) {
          // Fall through
        }
      }
      const errText = String(stderr || "").trim();
      resolve({ ok: false, error: errText || (err ? err.message : "更新引擎无返回") });
    });
  });
}

/**
 * 弹出 Antigravity 原生系统通知，点击后立即重启生效（同版本去重）
 * @param {string} version
 */
function showNativeUpdateNotification(version) {
  try {
    const verStr = String(version || "").trim();
    if (!verStr || lastNotifiedVersion === verStr) {
      return;
    }
    if (typeof Notification !== "function" || (Notification.isSupported && !Notification.isSupported())) {
      return;
    }
    lastNotifiedVersion = verStr;
    const rawLocale =
      (app && typeof app.getLocale === "function"
        ? app.getLocale()
        : Intl.DateTimeFormat().resolvedOptions().locale) || "";
    const isZh = String(rawLocale).toLowerCase().startsWith("zh");
    const notif = new Notification({
      title: isZh
        ? `对话头像插件已更新至 v${verStr}`
        : `GeminiChat Avatar updated to v${verStr}`,
      body: isZh
        ? "新版本已下载校验就绪，点击立即重启 Antigravity 生效。"
        : "New version verified and ready. Click to restart Antigravity.",
    });
    notif.on("click", () => {
      triggerRelaunch();
    });
    notif.show();
  } catch (err) {
    console.warn("[GeminiChatLoader] Failed to show native update notification:", err);
  }
}

/**
 * 重启 Antigravity 生效（重启前清理待生效标记；若存在 staged ASAR 或新版二进制则走 deferred-swap 原子切换）
 */
function triggerRelaunch() {
  try {
    // 触发重启前先清理 pendingUpdateVersion，防止重启加载新版后重复弹出就绪提示
    clearPendingUpdateStateSafe();

    const resourcesDir = process.resourcesPath || "";
    const asarPath = resourcesDir ? path.join(resourcesDir, "app.asar") : "";
    const stagedAsar = asarPath ? `${asarPath}.geminichat-staged` : "";
    const binPath = getBinaryPath();
    const newBinPath = `${binPath}.new`;

    const hasStagedAsar = Boolean(stagedAsar && fs.existsSync(stagedAsar));
    const hasNewBin = Boolean(newBinPath && fs.existsSync(newBinPath));

    if ((hasStagedAsar || hasNewBin) && fs.existsSync(binPath)) {
      const args = [
        "deferred-swap",
        "--target",
        asarPath,
        "--relaunch",
        process.execPath,
        "--pid",
        String(process.pid),
      ];
      if (hasStagedAsar) {
        args.push("--staged", stagedAsar);
      }
      if (hasNewBin) {
        args.push("--new-bin", newBinPath, "--bin-target", binPath);
        if (!hasStagedAsar) {
          args.push("--repair-after-bin-swap");
        }
      }
      const child = spawn(binPath, args, {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      });
      child.unref();
      app.exit(0);
      return;
    }

    app.relaunch();
    app.exit(0);
  } catch (err) {
    console.error("[GeminiChatLoader] triggerRelaunch failed:", err);
  }
}

/**
 * 同步分块流式计算文件 SHA256（固定 64KB 缓冲，避免整包读入上百 MB app.asar 造成内存峰值）
 * @param {string} filePath
 */
function sha256FileSync(filePath) {
  const hash = crypto.createHash("sha256");
  const chunk = Buffer.allocUnsafe(64 * 1024);
  const fd = fs.openSync(filePath, "r");
  try {
    let bytesRead = 0;
    while ((bytesRead = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0) {
      hash.update(bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

/**
 * 纯内存挂钩 electron-updater.autoUpdater.quitAndInstall：
 * 不修改 dist/updater.js，避免与 Shittim Chest 等其他补丁冲突。
 */
function hookOfficialUpdaterInMemory() {
  if (global.__agGeminiChatUpdaterHooked) {
    return;
  }
  global.__agGeminiChatUpdaterHooked = true;

  const spawnWatchRelay = () => {
    try {
      if (global.__agGeminiChatWatchSpawned) return;
      if (!isPluginEnabledAndInstalled()) return;
      const bin = getBinaryPath();
      const resourcesDir = process.resourcesPath || "";
      const asarPath = resourcesDir ? path.join(resourcesDir, "app.asar") : "";
      if (!fs.existsSync(bin) || !asarPath || !fs.existsSync(asarPath)) {
        return;
      }
      const oldHash = sha256FileSync(asarPath);
      global.__agGeminiChatWatchSpawned = true;
      const child = spawn(
        bin,
        [
          "watch-update",
          "--asar",
          asarPath,
          "--old-hash",
          oldHash,
          "--pid",
          String(process.pid),
          "--timeout",
          "180",
        ],
        {
          detached: true,
          stdio: "ignore",
          windowsHide: true,
        }
      );
      child.unref();
    } catch (err) {
      console.warn("[GeminiChatLoader] spawnWatchRelay failed:", err);
    }
  };

  try {
    const updaterPkg = require("electron-updater");
    const autoUpdater = updaterPkg && updaterPkg.autoUpdater;
    if (!autoUpdater || typeof autoUpdater.quitAndInstall !== "function") {
      return;
    }
    if (!autoUpdater.__geminiChatWrapped) {
      autoUpdater.__geminiChatWrapped = true;
      const origQuitAndInstall = autoUpdater.quitAndInstall.bind(autoUpdater);
      autoUpdater.quitAndInstall = function wrappedQuitAndInstall(...args) {
        spawnWatchRelay();
        return origQuitAndInstall(...args);
      };
    }
  } catch (_) {
    // electron-updater 不可用时静默降级为 SessionStart Hook 自愈
  }
}

async function checkForUpdate(force = false) {
  if (checkInFlight) {
    return checkInFlight;
  }
  const runningVerBeforeCheck = readRunningRuntimeVersion();
  checkInFlight = (async () => {
    const args = ["update", force ? "--force" : "--background", "--json"];
    const res = await runEngine(args);
    const nextState = readStateSafe();
    const enriched = Object.assign({}, res || {}, { state: nextState });
    if (
      res &&
      (res.status === "updated" || res.status === "updated_staged") &&
      res.version &&
      (res.loaderUpgrade || isNewerVersion(res.version, runningVerBeforeCheck))
    ) {
      showNativeUpdateNotification(res.version);
    }
    return enriched;
  })();
  try {
    return await checkInFlight;
  } finally {
    checkInFlight = null;
  }
}

/**
 * 在 app.asar/dist/ 上下文中安全加载宿主 dist/utils.js，透传给外置运行时使用
 */
function getHostUtilsSafe() {
  try {
    return require("./utils");
  } catch (_) {
    return null;
  }
}

/**
 * 解析并加载外置运行时模块（支持 --dev 仓库热加载 + 生产 runtime/ + backup/ Crash Guard）
 */
function resolveActiveRuntime() {
  if (!isPluginEnabledAndInstalled()) {
    cachedRuntimeActive = false;
    cachedRuntimeMod = null;
    return null;
  }
  if (cachedRuntimeMod && cachedRuntimeActive) {
    return cachedRuntimeMod;
  }

  const pluginRoot = getPluginRoot();
  const state = readStateSafe();
  const candidates = [];

  if (state.devRepoRoot) {
    const devJs = path.join(state.devRepoRoot, "src", "geminiChatAvatar.patch.js");
    if (fs.existsSync(devJs)) {
      candidates.push({
        entryPath: devJs,
        runtimeDir: path.join(state.devRepoRoot, "src"),
        assetsDir: path.join(state.devRepoRoot, "assets"),
        isDevMode: true,
        devRepoRoot: state.devRepoRoot,
      });
    }
  }

  const prodRuntimeDir = path.join(pluginRoot, "runtime");
  const prodJs = path.join(prodRuntimeDir, "geminiChatAvatar.js");
  if (fs.existsSync(prodJs)) {
    candidates.push({
      entryPath: prodJs,
      runtimeDir: prodRuntimeDir,
      assetsDir: path.join(prodRuntimeDir, "assets"),
      isDevMode: false,
      devRepoRoot: "",
    });
  }

  const backupDir = path.join(pluginRoot, "backup");
  const backupJs = path.join(backupDir, "geminiChatAvatar.js");
  if (fs.existsSync(backupJs)) {
    candidates.push({
      entryPath: backupJs,
      runtimeDir: backupDir,
      assetsDir: path.join(backupDir, "assets"),
      isDevMode: false,
      devRepoRoot: "",
    });
  }

  for (const candidate of candidates) {
    try {
      const loaded = require(candidate.entryPath);
      if (loaded && typeof loaded.attachGeminiChatAvatar === "function") {
        if (typeof loaded.initGeminiChatAvatarRuntime === "function") {
          loaded.initGeminiChatAvatarRuntime({
            pluginRoot,
            runtimeDir: candidate.runtimeDir,
            assetsDir: candidate.assetsDir,
            isDevMode: candidate.isDevMode,
            devRepoRoot: candidate.devRepoRoot,
            loaderVersion: LOADER_VERSION,
            version: state.version,
            hostUtils: getHostUtilsSafe(),
          });
        }
        cachedRuntimeMod = loaded;
        cachedRuntimeActive = true;
        return loaded;
      }
    } catch (err) {
      console.error("[GeminiChatLoader] Runtime load failed for", candidate.entryPath, err);
    }
  }

  cachedRuntimeActive = false;
  cachedRuntimeMod = null;
  return null;
}

/**
 * 启动后台 12 小时自动更新调度器（仅主进程执行一次）
 */
function ensureAutoUpdateScheduler() {
  if (global.__agGeminiChatUpdaterBootstrapped) {
    return;
  }
  global.__agGeminiChatUpdaterBootstrapped = true;

  if (!app || typeof app.whenReady !== "function") {
    return;
  }

  const runIfDue = async () => {
    try {
      if (!isPluginEnabledAndInstalled()) return;
      const st = readStateSafe();
      if (!st.autoUpdate || st.isDevMode) return;
      const intervalMs = Math.max(1, Number(st.checkIntervalHours || 12)) * ONE_HOUR_MS;
      if (st.lastCheckAt > 0 && Date.now() - st.lastCheckAt < intervalMs) {
        return;
      }
      await checkForUpdate(false);
    } catch (_) {
      // Ignore background check error
    }
  };

  app
    .whenReady()
    .then(() => {
      hookOfficialUpdaterInMemory();

      // 冷启动/手动重启完成后，若磁盘已无待切换的 staged ASAR 或新版二进制，自动清理残留待重启标记
      if (!hasPendingStagedSwap()) {
        clearPendingUpdateStateSafe();
      }

      // 监听 Sidecar 发起的优雅重启请求（<pluginRoot>/.relaunch-request）
      try {
        const rootDir = getPluginRoot();
        if (fs.existsSync(rootDir)) {
          let relaunchDebounce = null;
          const watcher = fs.watch(rootDir, (_ev, filename) => {
            if (filename && String(filename) !== ".relaunch-request") return;
            if (relaunchDebounce) clearTimeout(relaunchDebounce);
            relaunchDebounce = setTimeout(() => {
              const reqPath = path.join(rootDir, ".relaunch-request");
              if (!fs.existsSync(reqPath)) return;
              try {
                const rawTs = Number(fs.readFileSync(reqPath, "utf8").trim() || "0");
                fs.unlinkSync(reqPath);
                if (!rawTs || Math.abs(Date.now() - rawTs) < 15000) {
                  triggerRelaunch();
                }
              } catch (_) {
                // Ignore concurrent removal
              }
            }, 80);
          });
          if (typeof watcher.unref === "function") {
            watcher.unref();
          }
        }
      } catch (_) {
        // Ignore fs.watch setup error
      }

      const initialTimer = setTimeout(() => {
        void runIfDue();
      }, INITIAL_UPDATE_CHECK_DELAY_MS);
      if (typeof initialTimer.unref === "function") {
        initialTimer.unref();
      }
      const timer = setInterval(() => {
        void runIfDue();
      }, ONE_HOUR_MS);
      if (typeof timer.unref === "function") {
        timer.unref();
      }
    })
    .catch(() => {});
}

exports.attachGeminiChatAvatar = function attachGeminiChatAvatar() {
  ensureAutoUpdateScheduler();
  const rt = resolveActiveRuntime();
  if (rt && typeof rt.attachGeminiChatAvatar === "function") {
    return rt.attachGeminiChatAvatar();
  }
};
/* __AG_GEMINICHAT_AVATAR_LOADER_END__ */
