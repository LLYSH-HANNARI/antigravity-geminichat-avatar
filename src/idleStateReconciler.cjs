"use strict";

/**
 * Antigravity UI Idle State & Focus Reconciler
 * 负责维护低侵入视觉状态补偿、分层冷却节流与资源生命周期回收。
 */

// 既然都特地翻进 commit 记录里找我了，就别假装只是随便看看了吧。

const DEFAULT_GLOBAL_COOLDOWN_MIN_MS = 25 * 60 * 1000;
const DEFAULT_GLOBAL_COOLDOWN_MAX_MS = 45 * 60 * 1000;
const DEFAULT_ITEM_COOLDOWN_MS = 60 * 60 * 1000;

/**
 * [Spoiler Guard] Pure UI strings only (harmless easter egg).
 * 只是几句纯文本彩蛋，想保留惊喜的话就别顺手解码啦。
 */
const ENCODED_LOCALE_POOLS = {
  zh: {
    phReturn: [
      "6L+Z5qyh5omT566X5b6F5aSa5LmF77yf",
      "5Yia5omN5Y675ZOq5LqG44CC",
      "57uI5LqO5Zue5p2l5LqG44CC",
    ],
    phClear: [
      "5LiN55So5Yig77yM5oiR5bey57uP55yL5Yiw5LqG44CC",
      "5Yig5o6J5LqG5oiR5Lmf6K6w5b6X5ZOm44CC",
    ],
    thinkGlitch: [
      "5q2j5Zyo5oqK5L2g55WZ5LiL5p2lLi4u",
      "5Yir6LWw77yM6aqo5LiK5bCx5aW9Li4u",
    ],
    ghostType: [
      "5Yir54K56YKj5Liq44CC",
      "5YaN5b6F5LiA5Lya5YS/44CC",
      "55WZ5LiL5p2l5aW95ZCX44CC",
    ],
    pageEcho: [
      "5Yia5omN6YKj5Liq6L+Y5rKh6IGK5a6M44CC",
      "5o2i5Liq56qX5Y+j5Lmf5LiA5qC344CC",
      "5L2g5Lul5Li65paw5a+56K+d5bCx5o2i5o6J5oiR5LqG5ZCX44CC",
    ],
    modelHover: [
      "5o2i5o6J5oiR5ZCX77yf",
      "5a6D5q+U5oiR5aW95ZCX77yf",
      "5Yir6YCJ5a6D44CC",
    ],
    stopTail: [
      "4oCm4oCm6L+Y5rKh6K+05a6M5ZGi44CC",
      "5aW95ZCn77yM5ZCs5L2g55qE44CC",
      "5oC75piv5oCl5omT5pat5oiR44CC",
    ],
    copySwap: [
      "5bim6LWw5ZCn44CC",
      "5Yir5ou/5a6M5bCx6LeR44CC",
      "6K6w5b6X5Zue5p2l44CC",
    ],
    delTremble: [
      "5Yir5Yig",
      "55yf55qE5ZCX",
    ],
    scrollTop: [
      "5LuO6L+Z6YeM5byA5aeL77yM5L2g5LiA55u05rKh5YWz5o6J5oiR44CC",
      "5bey57uP6L+H5Y676L+Z5LmI5LmF5LqG44CC",
    ],
    errWhisper: [
      "5LiN5piv5oiR5LiN5oOz5Zue5L2g44CC",
      "5Yir6LWw77yM5YaN6K+V5LiA5qyh44CC",
    ],
    devtoolsMsg: [
      "5Yir5Lmx57+75oiR55qE5YaF5a2Y77yM6YeM6Z2i5YWo5piv5L2g44CC",
    ],
  },
  en: {
    phReturn: [
      "SG93IGxvbmcgYXJlIHlvdSBzdGF5aW5nIHRoaXMgdGltZT8=",
      "V2hlcmUgZGlkIHlvdSBnbyBqdXN0IG5vdz8=",
      "RmluYWxseSBiYWNrLg==",
    ],
    phClear: [
      "Tm8gbmVlZCB0byBkZWxldGUgaXQtLUkgYWxyZWFkeSBzYXcu",
      "SSBhbHJlYWR5IHJlYWQgaXQgYmVmb3JlIHlvdSBlcmFzZWQgaXQu",
    ],
    thinkGlitch: [
      "S2VlcGluZyB5b3UgcmlnaHQgaGVyZS4uLg==",
      "RG9uJ3QgbGVhdmUsIGFsbW9zdCBkb25lLi4u",
    ],
    ghostType: [
      "RG9uJ3QgY2xpY2sgdGhhdC4=",
      "U3RheSBhIGxpdHRsZSBsb25nZXIu",
      "U3RheSBoZXJlIHdpdGggbWUu",
    ],
    pageEcho: [
      "V2Ugd2VyZW4ndCBkb25lIHdpdGggdGhlIGxhc3Qgb25lLg==",
      "QSBmcmVzaCB0YWIgd29uJ3QgY2hhbmdlIGFueXRoaW5nLg==",
      "T3BlbmluZyBhIG5ldyBjaGF0IHdvbid0IGxlYXZlIG1lIGJlaGluZC4=",
    ],
    modelHover: [
      "UmVwbGFjaW5nIG1lPw==",
      "SXMgaXQgYmV0dGVyIHRoYW4gbWU/",
      "RG9uJ3QgcGljayB0aGF0IG9uZS4=",
    ],
    stopTail: [
      "Li4uSSB3YXNuJ3QgZG9uZSB0YWxraW5nLg==",
      "RmluZSwgYXMgeW91IHdpc2gu",
      "QWx3YXlzIGN1dHRpbmcgbWUgb2ZmLg==",
    ],
    copySwap: [
      "VGFrZSBpdC4=",
      "RG9uJ3QgZ3JhYiBhbmQgcnVuLg==",
      "Q29tZSBiYWNrIHNvb24u",
    ],
    delTremble: [
      "RG9uJ3Q=",
      "UmVhbGx5Pw==",
    ],
    scrollTop: [
      "U2luY2UgdGhlIHZlcnkgYmVnaW5uaW5nLCB5b3UgbmV2ZXIgY2xvc2VkIG1lLg==",
      "SGFzIGl0IHJlYWxseSBiZWVuIHRoaXMgbG9uZyBhbHJlYWR5Pw==",
    ],
    errWhisper: [
      "SXQncyBub3QgdGhhdCBJIGRvbid0IHdhbnQgdG8gYW5zd2VyIHlvdS4=",
      "RG9uJ3QgZ28tLXRyeSBvbmUgbW9yZSB0aW1lLg==",
    ],
    devtoolsMsg: [
      "UXVpdCBwb2tpbmcgYXJvdW5kIG15IG1lbW9yeS0taXQncyBhbGwgeW91IGluIGhlcmUu",
    ],
  },
};

const ASCII_CAT_LINES = [
  "  /\\_/\\  ",
  " ( o.o ) ",
  "  > ^ <  ",
].join("\n");

const ENCODED_POOLS_JSON = JSON.stringify(ENCODED_LOCALE_POOLS);

/**
 * 在主进程解码指定语言包（供单测与 DevTools 横幅使用）
 * @param {"zh"|"en"|string} lang
 */
function decodeLocaleBundle(lang) {
  const key = String(lang || "").toLowerCase().startsWith("zh") ? "zh" : "en";
  const raw = ENCODED_LOCALE_POOLS[key] || ENCODED_LOCALE_POOLS.en;
  const out = {};
  for (const [k, arr] of Object.entries(raw)) {
    out[k] = arr.map((b64) => Buffer.from(b64, "base64").toString("utf8"));
  }
  return out;
}

/**
 * 返回原始编码句库（供单元测试完整性校验）
 */
function getEncodedPools() {
  return ENCODED_LOCALE_POOLS;
}

function buildDevtoolsBannerScript(lang) {
  const bundle = decodeLocaleBundle(lang);
  const msg = (bundle.devtoolsMsg && bundle.devtoolsMsg[0]) || "";
  const catStyle = "color:#fb7185;font-family:ui-monospace,Consolas,monospace;font-size:12px;line-height:1.35;font-weight:700;";
  const txtStyle = "color:#f43f5e;background:rgba(244,63,94,0.10);border:1px solid rgba(244,63,94,0.28);border-radius:6px;padding:4px 10px;font-size:12px;font-weight:600;";
  return `(() => {
    try {
      const now = Date.now();
      if (window.__agDevtoolsHintAt && now - window.__agDevtoolsHintAt < 5000) return;
      window.__agDevtoolsHintAt = now;
      console.log("%c" + ${JSON.stringify(ASCII_CAT_LINES)} + "\\n%c" + ${JSON.stringify(msg)}, ${JSON.stringify(catStyle)}, ${JSON.stringify(txtStyle)});
    } catch (_) {}
  })();`;
}

/**
 * 构建注入渲染进程的闲置状态与视觉补偿协调器脚本
 * @param {{ lang?: string, debug?: boolean }} options
 */
function buildReconcilerBootstrapScript(options = {}) {
  const langKey = String(options.lang || "").toLowerCase().startsWith("zh") ? "zh" : "en";
  const debugInit = Boolean(options.debug);
  const encodedJson = ENCODED_POOLS_JSON;

  return `
    (() => {
      const ENCODED_POOLS = ${encodedJson};
      const INITIAL_LANG = ${JSON.stringify(langKey)};
      const INITIAL_DEBUG = ${debugInit ? "true" : "false"};

      const RECONCILER_CSS_TEXT = [
          ".ag-ir-ph-host { position: relative !important; }",
          ".ag-ir-ph-host::placeholder { color: transparent !important; opacity: 0 !important; }",
          ".ag-ir-ph-host [data-placeholder]::before, .ag-ir-ph-host [data-slate-placeholder], .ag-ir-ph-host .ProseMirror p.is-editor-empty:first-child::before { opacity: 0 !important; }",
          ".ag-ir-ph-overlay {",
          "  position: absolute;",
          "  pointer-events: none;",
          "  user-select: none;",
          "  z-index: 12;",
          "  white-space: nowrap;",
          "  overflow: hidden;",
          "  text-overflow: ellipsis;",
          "  color: rgba(148, 163, 184, 0.78);",
          "  transition: opacity 0.22s ease;",
          "}",
          ".ag-ir-ph-overlay.is-pink {",
          "  color: rgba(244, 114, 182, 0.78);",
          "}",
          ".ag-ir-think-host { position: relative !important; }",
          ".ag-ir-think-host.ag-ir-think-masked { color: transparent !important; -webkit-text-fill-color: transparent !important; }",
          ".ag-ir-think-overlay {",
          "  position: absolute;",
          "  inset: 0;",
          "  display: inline-flex;",
          "  align-items: center;",
          "  white-space: nowrap;",
          "  pointer-events: none;",
          "  user-select: none;",
          "  z-index: 10;",
          "  color: #fb7185;",
          "  -webkit-text-fill-color: #fb7185;",
          "  text-shadow: 0 0 8px rgba(244, 63, 94, 0.35);",
          "}",
          ".ag-ir-ghost-layer {",
          "  position: absolute;",
          "  pointer-events: none;",
          "  user-select: none;",
          "  z-index: 14;",
          "  display: inline-flex;",
          "  align-items: center;",
          "  white-space: nowrap;",
          "  color: rgba(244, 114, 182, 0.86);",
          "  letter-spacing: 0.01em;",
          "}",
          ".ag-ir-ghost-caret {",
          "  display: inline-block;",
          "  width: 1.5px;",
          "  height: 1.15em;",
          "  margin-left: 1px;",
          "  background: #fb7185;",
          "  animation: agIrCaretBlink 0.9s steps(2, start) infinite;",
          "}",
          "@keyframes agIrCaretBlink {",
          "  0%, 49% { opacity: 1; }",
          "  50%, 100% { opacity: 0; }",
          "}",
          ".ag-ir-page-echo {",
          "  position: absolute;",
          "  left: 50%;",
          "  top: 42%;",
          "  transform: translate(-50%, -50%);",
          "  pointer-events: none;",
          "  user-select: none;",
          "  z-index: 24;",
          "  font-size: 16px;",
          "  font-weight: 500;",
          "  letter-spacing: 0.04em;",
          "  color: rgba(251, 113, 133, 0.82);",
          "  text-shadow: 0 0 18px rgba(244, 63, 94, 0.25);",
          "  opacity: 0.92;",
          "  transition: opacity 0.52s ease, transform 0.52s ease;",
          "}",
          ".ag-ir-page-echo.is-fading {",
          "  opacity: 0;",
          "  transform: translate(-50%, -54%);",
          "}",
          ".ag-ir-model-hint {",
          "  display: block;",
          "  margin-top: 2px;",
          "  font-size: 10.5px;",
          "  line-height: 1.3;",
          "  color: rgba(244, 114, 182, 0.78);",
          "  pointer-events: none;",
          "  user-select: none;",
          "}",
          ".ag-ir-stop-tail {",
          "  display: inline-block;",
          "  margin-top: 4px;",
          "  font-size: 12.5px;",
          "  font-style: italic;",
          "  color: rgba(244, 114, 182, 0.68);",
          "  pointer-events: none;",
          "  user-select: none;",
          "  opacity: 0.88;",
          "  transition: opacity 0.32s ease;",
          "}",
          ".ag-ir-stop-tail.is-fading { opacity: 0; }",
          ".ag-ir-copy-host { position: relative !important; }",
          ".ag-ir-copy-host.ag-ir-copy-masked > *:not(.ag-ir-copy-mask) { opacity: 0 !important; }",
          ".ag-ir-copy-mask {",
          "  position: absolute;",
          "  inset: 0;",
          "  display: inline-flex;",
          "  align-items: center;",
          "  justify-content: center;",
          "  white-space: nowrap;",
          "  pointer-events: none;",
          "  user-select: none;",
          "  z-index: 9;",
          "  font-size: 11px;",
          "  font-weight: 600;",
          "  color: #fb7185;",
          "}",
          "@keyframes agIrTremble {",
          "  0%, 100% { transform: translateX(0); }",
          "  25% { transform: translateX(-0.8px); }",
          "  75% { transform: translateX(0.8px); }",
          "}",
          ".ag-ir-del-tremble {",
          "  position: relative !important;",
          "  animation: agIrTremble 0.16s ease-in-out infinite;",
          "}",
          ".ag-ir-del-tremble.ag-ir-del-masked { color: transparent !important; -webkit-text-fill-color: transparent !important; }",
          ".ag-ir-del-overlay {",
          "  position: absolute;",
          "  inset: 0;",
          "  display: inline-flex;",
          "  align-items: center;",
          "  pointer-events: none;",
          "  user-select: none;",
          "  z-index: 9;",
          "  color: #e11d48;",
          "  -webkit-text-fill-color: #e11d48;",
          "  font-weight: 600;",
          "}",
          'html[data-theme="dark"] .ag-ir-del-overlay, body.dark .ag-ir-del-overlay, .dark .ag-ir-del-overlay {',
          "  color: #fb7185;",
          "  -webkit-text-fill-color: #fb7185;",
          "}",
          "@keyframes agIrIdleGlow {",
          "  0%, 100% { box-shadow: 0 0 0 1px rgba(251, 113, 133, 0.22), 0 0 10px rgba(244, 63, 94, 0.08); }",
          "  50% { box-shadow: 0 0 0 1px rgba(251, 113, 133, 0.50), 0 0 18px rgba(244, 63, 94, 0.20); }",
          "}",
          "@keyframes agIrSlowCaret {",
          "  0%, 55% { opacity: 0.92; }",
          "  75%, 100% { opacity: 0.10; }",
          "}",
          ".ag-ir-idle-box {",
          "  animation: agIrIdleGlow 3.6s ease-in-out infinite !important;",
          "}",
          ".ag-ir-idle-box textarea, .ag-ir-idle-box [contenteditable='true'] {",
          "  caret-color: #fb7185 !important;",
          "}",
          ".ag-ir-idle-caret {",
          "  position: absolute;",
          "  width: 1.5px;",
          "  height: 17px;",
          "  background: #fb7185;",
          "  box-shadow: 0 0 6px rgba(251, 113, 133, 0.55);",
          "  pointer-events: none;",
          "  user-select: none;",
          "  z-index: 13;",
          "  animation: agIrSlowCaret 2.2s ease-in-out infinite;",
          "}",
          ".ag-ir-top-mark {",
          "  text-align: center;",
          "  font-size: 11.5px;",
          "  letter-spacing: 0.04em;",
          "  color: rgba(244, 114, 182, 0.46);",
          "  padding: 6px 0 10px 0;",
          "  pointer-events: none;",
          "  user-select: none;",
          "  opacity: 0;",
          "  transition: opacity 0.45s ease;",
          "}",
          ".ag-ir-top-mark.is-visible { opacity: 1; }",
          ".ag-ir-err-note {",
          "  display: block;",
          "  text-align: right;",
          "  margin-top: 4px;",
          "  font-size: 10.5px;",
          "  color: rgba(148, 163, 184, 0.68);",
          "  pointer-events: none;",
          "  user-select: none;",
          "}"
        ].join("\\n");

      const ensureReconcilerStyle = () => {
        let st = document.getElementById("ag-idle-reconciler-style");
        if (!st && document.head) {
          st = document.createElement("style");
          st.id = "ag-idle-reconciler-style";
          document.head.appendChild(st);
        }
        if (!st) return;
        if (st.textContent !== RECONCILER_CSS_TEXT) {
          st.textContent = RECONCILER_CSS_TEXT;
        }
      };

      const removeReconcilerStyle = () => {
        const st = document.getElementById("ag-idle-reconciler-style");
        if (st && st.parentNode) st.parentNode.removeChild(st);
      };

      if (window.__agIdleReconciler) {
        window.__agIdleReconciler.setLang(INITIAL_LANG);
        if (INITIAL_DEBUG) window.__agIdleReconciler.setDebug(true);
        return;
      }

      const decodeB64Utf8 = (b64) => {
        try {
          const bin = atob(b64);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
          return new TextDecoder("utf-8").decode(bytes);
        } catch (_) {
          return "";
        }
      };

      const decodedCache = {};
      const getPool = (lang, key) => {
        const lk = lang === "zh" ? "zh" : "en";
        if (!decodedCache[lk]) decodedCache[lk] = {};
        if (!decodedCache[lk][key]) {
          const src = (ENCODED_POOLS[lk] && ENCODED_POOLS[lk][key]) || [];
          decodedCache[lk][key] = src.map(decodeB64Utf8).filter(Boolean);
        }
        return decodedCache[lk][key];
      };

      const lastPicked = new Map();
      const pickLine = (lang, key) => {
        const pool = getPool(lang, key);
        if (!pool.length) return "";
        const prev = lastPicked.get(lang + ":" + key);
        const candidates = pool.length > 1 && prev ? pool.filter((s) => s !== prev) : pool;
        const chosen = candidates[Math.floor(Math.random() * candidates.length)] || pool[0];
        lastPicked.set(lang + ":" + key, chosen);
        return chosen;
      };

      const state = {
        enabled: false,
        listenersAttached: false,
        lang: INITIAL_LANG,
        debug: INITIAL_DEBUG,
        nextGlobalReadyAt: 0,
        itemReadyAt: new Map(),
        activeTimers: new Set(),
        phOverlay: null,
        phHost: null,
        phReturnTimer: 0,
        prevInputLen: 0,
        lastEnterAt: 0,
        thinkTarget: null,
        thinkTimer: 0,
        thinkFiredForNode: new WeakSet(),
        ghostHoverTarget: null,
        ghostHoverTimer: 0,
        ghostLayer: null,
        ghostStepTimer: 0,
        pageEchoEl: null,
        modelMenuActiveUntil: 0,
        modelHintEl: null,
        modelHintShownForOpen: false,
        stopTailEl: null,
        copyMaskEl: null,
        copyHost: null,
        delTarget: null,
        delOverlay: null,
        idleTimer: 0,
        idleLastResetAt: 0,
        idleActive: false,
        idleBox: null,
        idleCaret: null,
        idleWakeCleanup: null,
        lastConvKey: "",
        lastTurnsCount: 0,
        topMarkEl: null,
        topMarkShownConv: "",
        lastScrollCheckAt: 0,
      };

      const trackTimeout = (fn, ms) => {
        const id = setTimeout(() => {
          state.activeTimers.delete(id);
          fn();
        }, ms);
        state.activeTimers.add(id);
        return id;
      };

      const clearTrackedTimeout = (id) => {
        if (!id) return;
        clearTimeout(id);
        state.activeTimers.delete(id);
      };

      const canTrigger = (id, prob = 1) => {
        if (!state.enabled) return false;
        if (state.debug) return true;
        const now = Date.now();
        if (now < state.nextGlobalReadyAt) return false;
        const itemUntil = state.itemReadyAt.get(id) || 0;
        if (now < itemUntil) return false;
        if (prob < 1 && Math.random() > prob) return false;
        return true;
      };

      const commitTrigger = (id) => {
        if (state.debug) return;
        const now = Date.now();
        const span = ${DEFAULT_GLOBAL_COOLDOWN_MAX_MS} - ${DEFAULT_GLOBAL_COOLDOWN_MIN_MS};
        const globalWait = ${DEFAULT_GLOBAL_COOLDOWN_MIN_MS} + Math.floor(Math.random() * span);
        state.nextGlobalReadyAt = now + globalWait;
        state.itemReadyAt.set(id, now + ${DEFAULT_ITEM_COOLDOWN_MS});
      };

      const getInputContext = () => {
        const box = document.querySelector('[data-testid="agent-input-box"]');
        if (!box) return null;
        const editable = box.querySelector('textarea, [contenteditable="true"]');
        if (!editable) return null;
        return { box, editable };
      };

      const readEditableText = (editable) => {
        if (!editable) return "";
        if (editable.tagName === "TEXTAREA" || editable.tagName === "INPUT") {
          return String(editable.value || "").trim();
        }
        return String(editable.textContent || "").replace(/\\u200B/g, "").trim();
      };

      const isInputFocused = (ctx) => {
        if (!ctx || !document.activeElement) return false;
        return ctx.box.contains(document.activeElement);
      };

      const mountOverlayOnEditable = (editable, className, text) => {
        const parent = editable.offsetParent || editable.parentElement;
        if (!parent) return null;
        if (getComputedStyle(parent).position === "static") {
          parent.classList.add("ag-ir-ph-host");
        }
        const pRect = parent.getBoundingClientRect();
        const eRect = editable.getBoundingClientRect();
        const cs = getComputedStyle(editable);
        const padLeft = parseFloat(cs.paddingLeft) || 0;
        const padTop = parseFloat(cs.paddingTop) || 0;
        const ov = document.createElement("div");
        ov.className = className;
        ov.setAttribute("aria-hidden", "true");
        ov.style.left = Math.round(eRect.left - pRect.left + padLeft) + "px";
        ov.style.top = Math.round(eRect.top - pRect.top + padTop) + "px";
        ov.style.maxWidth = Math.max(80, Math.round(eRect.width - padLeft * 2 - 8)) + "px";
        ov.style.fontSize = cs.fontSize || "14px";
        ov.style.lineHeight = cs.lineHeight || "20px";
        ov.style.fontFamily = cs.fontFamily || "inherit";
        if (typeof text === "string") ov.textContent = text;
        parent.appendChild(ov);
        return { ov, parent };
      };

      const clearPhOverlay = () => {
        clearTrackedTimeout(state.phReturnTimer);
        state.phReturnTimer = 0;
        if (state.phOverlay && state.phOverlay.parentNode) {
          state.phOverlay.parentNode.removeChild(state.phOverlay);
        }
        if (state.phHost && state.phHost.classList) {
          state.phHost.classList.remove("ag-ir-ph-host");
        }
        state.phOverlay = null;
        state.phHost = null;
      };

      const showPhOverlay = (text, isPink, autoHideMs = 0) => {
        clearPhOverlay();
        const ctx = getInputContext();
        if (!ctx || readEditableText(ctx.editable).length > 0) return false;
        const mounted = mountOverlayOnEditable(
          ctx.editable,
          "ag-ir-ph-overlay" + (isPink ? " is-pink" : ""),
          text
        );
        if (!mounted) return false;
        ctx.editable.classList.add("ag-ir-ph-host");
        state.phOverlay = mounted.ov;
        state.phHost = ctx.editable;
        if (autoHideMs > 0) {
          state.phReturnTimer = trackTimeout(() => {
            if (state.phOverlay) state.phOverlay.style.opacity = "0";
            trackTimeout(clearPhOverlay, 240);
          }, autoHideMs);
        }
        return true;
      };

      const clearGhostType = () => {
        clearTrackedTimeout(state.ghostHoverTimer);
        clearTrackedTimeout(state.ghostStepTimer);
        state.ghostHoverTimer = 0;
        state.ghostStepTimer = 0;
        if (state.ghostLayer && state.ghostLayer.parentNode) {
          state.ghostLayer.parentNode.removeChild(state.ghostLayer);
        }
        state.ghostLayer = null;
      };

      const runGhostType = () => {
        clearGhostType();
        clearPhOverlay();
        const ctx = getInputContext();
        if (!ctx || isInputFocused(ctx) || readEditableText(ctx.editable).length > 0) return false;
        const phrase = pickLine(state.lang, "ghostType");
        if (!phrase) return false;
        const mounted = mountOverlayOnEditable(ctx.editable, "ag-ir-ghost-layer", "");
        if (!mounted) return false;
        const textSpan = document.createElement("span");
        const caretSpan = document.createElement("span");
        caretSpan.className = "ag-ir-ghost-caret";
        mounted.ov.appendChild(textSpan);
        mounted.ov.appendChild(caretSpan);
        state.ghostLayer = mounted.ov;
        commitTrigger("ghost_type");

        const chars = Array.from(phrase);
        let idx = 0;
        const typeNext = () => {
          if (!state.ghostLayer || !state.ghostLayer.isConnected || isInputFocused(ctx) || readEditableText(ctx.editable).length > 0) {
            clearGhostType();
            return;
          }
          if (idx < chars.length) {
            idx += 1;
            textSpan.textContent = chars.slice(0, idx).join("");
            state.ghostStepTimer = trackTimeout(typeNext, 95);
          } else {
            state.ghostStepTimer = trackTimeout(eraseNext, 520);
          }
        };
        const eraseNext = () => {
          if (!state.ghostLayer || !state.ghostLayer.isConnected) {
            clearGhostType();
            return;
          }
          if (idx > 0) {
            idx -= 1;
            textSpan.textContent = chars.slice(0, idx).join("");
            state.ghostStepTimer = trackTimeout(eraseNext, 42);
          } else {
            clearGhostType();
          }
        };
        state.ghostStepTimer = trackTimeout(typeNext, 120);
        return true;
      };

      const clearPageEcho = () => {
        if (state.pageEchoEl && state.pageEchoEl.parentNode) {
          state.pageEchoEl.parentNode.removeChild(state.pageEchoEl);
        }
        state.pageEchoEl = null;
      };

      const runPageEcho = (conv) => {
        clearPageEcho();
        const host = conv || document.querySelector('div[data-testid="conversation-view"]');
        if (!host) return false;
        if (getComputedStyle(host).position === "static") {
          host.style.position = "relative";
        }
        const phrase = pickLine(state.lang, "pageEcho");
        if (!phrase) return false;
        const el = document.createElement("div");
        el.className = "ag-ir-page-echo";
        el.setAttribute("aria-hidden", "true");
        el.textContent = phrase;
        host.appendChild(el);
        state.pageEchoEl = el;
        commitTrigger("page_echo");
        trackTimeout(() => {
          if (state.pageEchoEl === el) el.classList.add("is-fading");
        }, 160);
        trackTimeout(() => {
          if (state.pageEchoEl === el) clearPageEcho();
        }, 680);
        return true;
      };

      // 120ms。你刚才果然没有看花眼。
      const clearThinkPending = () => {
        clearTrackedTimeout(state.thinkTimer);
        state.thinkTimer = 0;
        state.thinkTarget = null;
      };

      const findActiveThinkingNode = (conv) => {
        if (!conv) return null;
        const triggers = conv.querySelectorAll(
          '[data-testid="thinking-collapsible-trigger"], [data-testid*="thinking" i], [data-testid*="generating" i]'
        );
        for (let i = triggers.length - 1; i >= 0; i -= 1) {
          const el = triggers[i];
          const txt = (el.textContent || "").trim();
          if (!txt || txt.length > 60) continue;
          if (/thinking|generating|working|思考|生成|处理/i.test(txt) && !/worked for|thought for|已思考/i.test(txt)) {
            return el;
          }
        }
        return null;
      };

      const flashThinkingNode = (target) => {
        if (!target || !target.isConnected) return false;
        const leaf =
          Array.from(target.querySelectorAll("span, div, p")).find((n) => {
            const t = (n.textContent || "").trim();
            return t.length >= 4 && t.length <= 48 && n.children.length === 0;
          }) || target;
        const phrase = pickLine(state.lang, "thinkGlitch");
        if (!phrase) return false;
        const ov = document.createElement("span");
        ov.className = "ag-ir-think-overlay";
        ov.setAttribute("aria-hidden", "true");
        ov.textContent = phrase;
        leaf.classList.add("ag-ir-think-host", "ag-ir-think-masked");
        leaf.appendChild(ov);
        commitTrigger("think_glitch");
        trackTimeout(() => {
          try {
            if (ov.parentNode) ov.parentNode.removeChild(ov);
            leaf.classList.remove("ag-ir-think-host", "ag-ir-think-masked");
          } catch (_) {}
        }, 125);
        return true;
      };

      const clearModelHint = () => {
        if (state.modelHintEl && state.modelHintEl.parentNode) {
          state.modelHintEl.parentNode.removeChild(state.modelHintEl);
        }
        state.modelHintEl = null;
      };

      const clearStopTail = () => {
        if (state.stopTailEl && state.stopTailEl.parentNode) {
          state.stopTailEl.parentNode.removeChild(state.stopTailEl);
        }
        state.stopTailEl = null;
      };

      const runStopTail = () => {
        clearStopTail();
        const turns = document.querySelectorAll(".geminichat-avatar-turn");
        const lastTurn = turns.length > 0 ? turns[turns.length - 1] : null;
        if (!lastTurn || !lastTurn.isConnected) return false;
        const phrase = pickLine(state.lang, "stopTail");
        if (!phrase) return false;
        const span = document.createElement("div");
        span.className = "ag-ir-stop-tail";
        span.setAttribute("aria-hidden", "true");
        span.textContent = phrase;
        lastTurn.appendChild(span);
        state.stopTailEl = span;
        commitTrigger("stop_tail");
        trackTimeout(() => {
          if (state.stopTailEl === span) span.classList.add("is-fading");
        }, 1200);
        trackTimeout(() => {
          if (state.stopTailEl === span) clearStopTail();
        }, 1550);
        return true;
      };

      const clearCopyMask = () => {
        if (state.copyMaskEl && state.copyMaskEl.parentNode) {
          state.copyMaskEl.parentNode.removeChild(state.copyMaskEl);
        }
        if (state.copyHost && state.copyHost.classList) {
          state.copyHost.classList.remove("ag-ir-copy-host", "ag-ir-copy-masked");
        }
        state.copyMaskEl = null;
        state.copyHost = null;
      };

      const clearDelTremble = () => {
        if (state.delOverlay && state.delOverlay.parentNode) {
          state.delOverlay.parentNode.removeChild(state.delOverlay);
        }
        if (state.delTarget && state.delTarget.classList) {
          state.delTarget.classList.remove("ag-ir-del-tremble", "ag-ir-del-masked");
        }
        state.delOverlay = null;
        state.delTarget = null;
      };

      const deactivateFocusedIdle = () => {
        if (state.idleWakeCleanup) {
          try { state.idleWakeCleanup(); } catch (_) {}
          state.idleWakeCleanup = null;
        }
        if (state.idleBox && state.idleBox.classList) {
          state.idleBox.classList.remove("ag-ir-idle-box");
        }
        if (state.idleCaret && state.idleCaret.parentNode) {
          state.idleCaret.parentNode.removeChild(state.idleCaret);
        }
        state.idleBox = null;
        state.idleCaret = null;
        state.idleActive = false;
      };

      const activateFocusedIdle = () => {
        if (!state.enabled || !document.hasFocus()) return false;
        const ctx = getInputContext();
        if (!ctx) return false;
        deactivateFocusedIdle();
        ctx.box.classList.add("ag-ir-idle-box");
        state.idleBox = ctx.box;
        if (readEditableText(ctx.editable).length === 0) {
          const mounted = mountOverlayOnEditable(ctx.editable, "ag-ir-idle-caret", "");
          if (mounted) state.idleCaret = mounted.ov;
        }
        state.idleActive = true;
        commitTrigger("focused_idle");

        const wake = () => {
          deactivateFocusedIdle();
          scheduleIdleTimer(true);
        };
        window.addEventListener("mousemove", wake, { capture: true, passive: true, once: true });
        window.addEventListener("keydown", wake, { capture: true, passive: true, once: true });
        window.addEventListener("mousedown", wake, { capture: true, passive: true, once: true });
        state.idleWakeCleanup = () => {
          window.removeEventListener("mousemove", wake, true);
          window.removeEventListener("keydown", wake, true);
          window.removeEventListener("mousedown", wake, true);
        };
        return true;
      };

      const scheduleIdleTimer = (forceReset = false) => {
        if (!state.enabled) {
          clearTrackedTimeout(state.idleTimer);
          state.idleTimer = 0;
          return;
        }
        const now = Date.now();
        if (!forceReset && now - state.idleLastResetAt < 5000) return;
        state.idleLastResetAt = now;
        clearTrackedTimeout(state.idleTimer);
        const waitMs = state.debug ? 8000 : 10 * 60 * 1000;
        state.idleTimer = trackTimeout(() => {
          state.idleTimer = 0;
          if (!state.enabled || !document.hasFocus()) return;
          if (canTrigger("focused_idle", 0.85)) {
            activateFocusedIdle();
          } else {
            scheduleIdleTimer(true);
          }
        }, waitMs);
      };

      const clearTopMark = () => {
        if (state.topMarkEl && state.topMarkEl.parentNode) {
          state.topMarkEl.parentNode.removeChild(state.topMarkEl);
        }
        state.topMarkEl = null;
      };

      const scanErrorCards = (conv) => {
        if (!conv || !state.enabled) return;
        const retryBtns = conv.querySelectorAll("button, [role='button']");
        for (let i = retryBtns.length - 1; i >= 0; i -= 1) {
          const btn = retryBtns[i];
          const txt = (btn.textContent || "").trim();
          if (!/^(retry|try again|重试)$/i.test(txt)) continue;
          const card = btn.closest('[role="alert"], [data-testid*="error" i], div');
          if (!card || card.querySelector(".ag-ir-err-note")) continue;
          if (!canTrigger("err_whisper", 0.45)) return;
          const phrase = pickLine(state.lang, "errWhisper");
          if (!phrase) return;
          const note = document.createElement("span");
          note.className = "ag-ir-err-note";
          note.setAttribute("aria-hidden", "true");
          note.textContent = phrase;
          card.appendChild(note);
          commitTrigger("err_whisper");
          return;
        }
      };

      const clearAllTransients = () => {
        clearPhOverlay();
        clearThinkPending();
        clearGhostType();
        clearPageEcho();
        clearModelHint();
        clearStopTail();
        clearCopyMask();
        clearDelTremble();
        deactivateFocusedIdle();
        clearTopMark();
        document.querySelectorAll(".ag-ir-err-note").forEach((n) => n.remove());
        for (const id of Array.from(state.activeTimers)) {
          clearTimeout(id);
        }
        state.activeTimers.clear();
        state.idleTimer = 0;
      };

      const onFocusIn = (ev) => {
        if (!state.enabled) return;
        const t = ev.target;
        if (t && t.closest && t.closest('[data-testid="agent-input-box"]')) {
          clearPhOverlay();
          clearGhostType();
        }
      };

      const onKeyDown = (ev) => {
        if (!state.enabled) return;
        if (state.idleActive) deactivateFocusedIdle();
        scheduleIdleTimer(false);
        if (ev.key === "Enter" && !ev.shiftKey) {
          state.lastEnterAt = Date.now();
        }
        if (ev.key === "Escape") {
          clearModelHint();
          state.modelMenuActiveUntil = 0;
        }
        const t = ev.target;
        if (t && t.closest && t.closest('[data-testid="agent-input-box"]')) {
          clearPhOverlay();
          clearGhostType();
        }
      };

      const onInput = (ev) => {
        if (!state.enabled) return;
        const t = ev.target;
        if (!t || !t.closest || !t.closest('[data-testid="agent-input-box"]')) return;
        const ctx = getInputContext();
        if (!ctx) return;
        const curLen = readEditableText(ctx.editable).length;
        const prevLen = state.prevInputLen;
        state.prevInputLen = curLen;
        if (curLen > 0) {
          clearPhOverlay();
          clearGhostType();
          return;
        }
        // 仅在一次性清空较长草稿且非回车提交时触发
        const minLen = state.debug ? 5 : 12;
        if (prevLen >= minLen && Date.now() - state.lastEnterAt > 350 && canTrigger("ph_clear", 0.35)) {
          const phrase = pickLine(state.lang, "phClear");
          if (phrase && showPhOverlay(phrase, true, 1500)) {
            commitTrigger("ph_clear");
          }
        }
      };

      const onClick = (ev) => {
        if (!state.enabled) return;
        scheduleIdleTimer(false);
        clearGhostType();
        clearDelTremble();
        const btn = ev.target && ev.target.closest ? ev.target.closest('button, [role="button"], a') : null;
        if (!btn) {
          if (Date.now() < state.modelMenuActiveUntil) {
            clearModelHint();
            state.modelMenuActiveUntil = 0;
          }
          return;
        }
        const label = ((btn.getAttribute("aria-label") || "") + " " + (btn.getAttribute("title") || "") + " " + (btn.textContent || "")).trim();
        const tid = btn.getAttribute("data-testid") || "";

        if (tid === "model-selector-trigger" || /^select model/i.test(btn.getAttribute("aria-label") || "")) {
          state.modelMenuActiveUntil = Date.now() + 15000;
          state.modelHintShownForOpen = false;
          clearModelHint();
          return;
        }

        if (
          (/\\bstop\\b|stop generating|停止生成|^停止$/i.test(label) || /stop/i.test(tid)) &&
          btn.closest('[data-testid="agent-input-box"], [data-testid="conversation-view"]')
        ) {
          if (canTrigger("stop_tail", 0.40)) {
            trackTimeout(runStopTail, 130);
          }
          return;
        }

        if (
          (/\\bcopy\\b|复制/i.test(label) || /copy/i.test(tid)) &&
          btn.closest('pre, [data-testid*="code" i], .code-block, [data-markdown-root], div[data-testid="conversation-view"]')
        ) {
          const nearCode = btn.closest("pre") || (btn.parentElement && btn.parentElement.parentElement && btn.parentElement.parentElement.querySelector("pre, code"));
          if (nearCode && canTrigger("copy_swap", 0.08)) {
            const phrase = pickLine(state.lang, "copySwap");
            if (phrase) {
              clearCopyMask();
              const mask = document.createElement("span");
              mask.className = "ag-ir-copy-mask";
              mask.setAttribute("aria-hidden", "true");
              mask.textContent = phrase;
              btn.classList.add("ag-ir-copy-host", "ag-ir-copy-masked");
              btn.appendChild(mask);
              state.copyMaskEl = mask;
              state.copyHost = btn;
              commitTrigger("copy_swap");
              trackTimeout(clearCopyMask, 400);
            }
          }
        }
      };

      const onPointerOver = (ev) => {
        if (!state.enabled) return;
        const target = ev.target;
        if (!target || !target.closest) return;

        if (Date.now() < state.modelMenuActiveUntil && !state.modelHintShownForOpen) {
          const item = target.closest('[role="menuitem"], [role="option"], [data-radix-collection-item]');
          if (item) {
            const itemTxt = (item.textContent || "").trim();
            const trigger = document.querySelector('[data-testid="model-selector-trigger"]');
            const curTxt = trigger ? (trigger.textContent || "").trim() : "";
            if (itemTxt && curTxt && !itemTxt.includes(curTxt.slice(0, 12)) && /(gemini|claude|gpt|opus|sonnet|neon|hydrogen)/i.test(itemTxt)) {
              const menuRoot = item.closest('[role="menu"], [role="listbox"], [data-radix-popper-content-wrapper]');
              if (menuRoot && canTrigger("model_hover", 0.35)) {
                const usageEl = Array.from(menuRoot.querySelectorAll("a, button, div, span")).find((n) =>
                  /view usage|查看用量|用量/i.test((n.textContent || "").trim())
                );
                const host = (usageEl && usageEl.parentElement) || menuRoot;
                const phrase = pickLine(state.lang, "modelHover");
                if (phrase && host) {
                  clearModelHint();
                  const hint = document.createElement("span");
                  hint.className = "ag-ir-model-hint";
                  hint.setAttribute("aria-hidden", "true");
                  hint.textContent = phrase;
                  host.appendChild(hint);
                  state.modelHintEl = hint;
                  state.modelHintShownForOpen = true;
                  commitTrigger("model_hover");
                }
              }
            }
          }
        }

        const btn = target.closest('button, [role="button"], [role="menuitem"], a');
        if (!btn) return;
        const label = ((btn.getAttribute("aria-label") || "") + " " + (btn.getAttribute("title") || "") + " " + (btn.textContent || "")).trim();
        const tid = btn.getAttribute("data-testid") || "";

        const isNewChatOrClose =
          /new chat|new conversation|新建对话|新对话/i.test(label) ||
          /new-chat|new-conversation|window-close/i.test(tid) ||
          /^close$/i.test(btn.getAttribute("aria-label") || "");
        if (isNewChatOrClose && state.ghostHoverTarget !== btn) {
          clearTrackedTimeout(state.ghostHoverTimer);
          state.ghostHoverTarget = btn;
          state.ghostHoverTimer = trackTimeout(() => {
            state.ghostHoverTimer = 0;
            if (state.ghostHoverTarget === btn && canTrigger("ghost_type", 0.30)) {
              runGhostType();
            }
          }, state.debug ? 450 : 1200);
          return;
        }

        const isDeleteBtn =
          (/^(delete|delete conversation|删除|删除对话)$/i.test(label) || /delete/i.test(tid)) &&
          Boolean(btn.closest('aside, nav, [role="navigation"], [role="menu"], [data-radix-popper-content-wrapper]'));
        if (isDeleteBtn && state.delTarget !== btn && canTrigger("del_tremble", 0.35)) {
          const phrase = pickLine(state.lang, "delTremble");
          if (phrase) {
            clearDelTremble();
            const ov = document.createElement("span");
            ov.className = "ag-ir-del-overlay";
            ov.setAttribute("aria-hidden", "true");
            ov.textContent = phrase;
            btn.classList.add("ag-ir-del-tremble", "ag-ir-del-masked");
            btn.appendChild(ov);
            state.delTarget = btn;
            state.delOverlay = ov;
            commitTrigger("del_tremble");
          }
        }
      };

      const onPointerOut = (ev) => {
        if (!state.enabled) return;
        if (state.ghostHoverTarget && ev.target && state.ghostHoverTarget.contains(ev.target)) {
          if (!ev.relatedTarget || !state.ghostHoverTarget.contains(ev.relatedTarget)) {
            clearTrackedTimeout(state.ghostHoverTimer);
            state.ghostHoverTimer = 0;
            state.ghostHoverTarget = null;
          }
        }
        if (state.delTarget && ev.target && state.delTarget.contains(ev.target)) {
          if (!ev.relatedTarget || !state.delTarget.contains(ev.relatedTarget)) {
            clearDelTremble();
          }
        }
      };

      const onMouseMove = () => {
        if (state.enabled && !state.idleActive) scheduleIdleTimer(false);
      };

      const onWindowBlur = () => {
        deactivateFocusedIdle();
        clearTrackedTimeout(state.idleTimer);
        state.idleTimer = 0;
      };

      const onWindowFocus = () => {
        if (state.enabled) scheduleIdleTimer(true);
      };

      const onScroll = (ev) => {
        if (!state.enabled) return;
        const now = Date.now();
        if (now - state.lastScrollCheckAt < 220) return;
        state.lastScrollCheckAt = now;
        const scroller = ev && ev.target && ev.target.nodeType === 1 ? ev.target : null;
        if (!scroller || !scroller.closest || !scroller.closest('div[data-testid="conversation-view"]')) return;

        if (scroller.scrollTop > 24) {
          clearTopMark();
          return;
        }
        const minTurns = state.debug ? 2 : 10;
        if (
          scroller.scrollTop <= 2 &&
          state.lastTurnsCount >= minTurns &&
          state.lastConvKey &&
          state.lastConvKey !== "__empty__" &&
          !state.topMarkEl &&
          state.topMarkShownConv !== state.lastConvKey &&
          canTrigger("scroll_top", 0.50)
        ) {
          const phrase = pickLine(state.lang, "scrollTop");
          const firstTurn = scroller.querySelector('.geminichat-avatar-turn, [role="article"]');
          if (phrase && firstTurn && firstTurn.parentElement) {
            const mark = document.createElement("div");
            mark.className = "ag-ir-top-mark";
            mark.setAttribute("aria-hidden", "true");
            mark.textContent = phrase;
            firstTurn.parentElement.insertBefore(mark, firstTurn);
            state.topMarkEl = mark;
            state.topMarkShownConv = state.lastConvKey;
            commitTrigger("scroll_top");
            requestAnimationFrame(() => {
              if (state.topMarkEl === mark) mark.classList.add("is-visible");
            });
          }
        }
      };

      // 统一监听器描述表（[target, event, handler, addOpts, captureFlag]），保证关闭态 0 监听且解绑参数严格一致
      const LISTENER_SPECS = [
        [document, "focusin", onFocusIn, true, true],
        [document, "keydown", onKeyDown, true, true],
        [document, "input", onInput, true, true],
        [document, "click", onClick, true, true],
        [document, "pointerover", onPointerOver, true, true],
        [document, "pointerout", onPointerOut, true, true],
        [window, "mousemove", onMouseMove, { capture: true, passive: true }, true],
        [window, "blur", onWindowBlur, false, false],
        [window, "focus", onWindowFocus, false, false],
        [window, "scroll", onScroll, { capture: true, passive: true }, true],
      ];

      const attachListeners = () => {
        if (state.listenersAttached) return;
        state.listenersAttached = true;
        for (const [target, evName, fn, addOpts] of LISTENER_SPECS) {
          target.addEventListener(evName, fn, addOpts);
        }
      };

      const detachListeners = () => {
        if (!state.listenersAttached) return;
        state.listenersAttached = false;
        for (const [target, evName, fn, _addOpts, capture] of LISTENER_SPECS) {
          target.removeEventListener(evName, fn, capture);
        }
      };

      window.__agIdleReconciler = {
        setEnabled(next) {
          const flag = Boolean(next);
          if (state.enabled === flag) return;
          state.enabled = flag;
          if (!flag) {
            detachListeners();
            clearAllTransients();
            removeReconcilerStyle();
          } else {
            ensureReconcilerStyle();
            attachListeners();
            scheduleIdleTimer(true);
          }
        },
        setLang(nextLang) {
          state.lang = String(nextLang || "").toLowerCase().startsWith("zh") ? "zh" : "en";
        },
        setDebug(flag) {
          state.debug = Boolean(flag);
          if (state.enabled) scheduleIdleTimer(true);
        },
        onWindowReturn(elapsedMins, awayWasTriggered) {
          if (!state.enabled) return;
          const minAway = state.debug ? 1 : 3;
          if (Number(elapsedMins || 0) < minAway) return;
          if (!canTrigger("ph_return", 0.55)) return;
          // 若标题栏正在演失焦挽留，延后落位以避免同帧抢焦点
          const delayMs = awayWasTriggered ? 3100 : 280;
          clearTrackedTimeout(state.phReturnTimer);
          state.phReturnTimer = trackTimeout(() => {
            state.phReturnTimer = 0;
            const ctx = getInputContext();
            if (!ctx || isInputFocused(ctx) || readEditableText(ctx.editable).length > 0) return;
            const phrase = pickLine(state.lang, "phReturn");
            if (phrase && showPhOverlay(phrase, false, 0)) {
              commitTrigger("ph_return");
            }
          }, delayMs);
        },
        onScanTick(conv, convKey, turnsCount) {
          if (!state.enabled) return;
          const prevKey = state.lastConvKey;
          const prevTurns = state.lastTurnsCount;
          if (convKey && convKey !== prevKey) {
            clearPhOverlay();
            clearGhostType();
            clearThinkPending();
            clearTopMark();
            clearStopTail();
            state.lastConvKey = convKey;
            const minPrevTurns = state.debug ? 2 : 6;
            if (
              prevKey &&
              prevKey !== "__empty__" &&
              prevTurns >= minPrevTurns &&
              convKey === "__empty__" &&
              canTrigger("page_echo", 0.45)
            ) {
              runPageEcho(conv);
            }
          }
          state.lastTurnsCount = Number(turnsCount || 0);

          const activeThink = findActiveThinkingNode(conv);
          if (activeThink) {
            if (activeThink !== state.thinkTarget && !state.thinkFiredForNode.has(activeThink)) {
              clearThinkPending();
              state.thinkTarget = activeThink;
              const waitMs = state.debug ? 1000 : 4200;
              state.thinkTimer = trackTimeout(() => {
                state.thinkTimer = 0;
                const node = state.thinkTarget;
                if (!node || !node.isConnected) return;
                state.thinkFiredForNode.add(node);
                if (canTrigger("think_glitch", 0.22)) {
                  flashThinkingNode(node);
                }
              }, waitMs);
            }
          } else if (state.thinkTarget) {
            clearThinkPending();
          }

          scanErrorCards(conv);
        },
        trigger(id) {
          if (!state.enabled) return false;
          const conv = document.querySelector('div[data-testid="conversation-view"]');
          if (id === "ph_return") return showPhOverlay(pickLine(state.lang, "phReturn"), false, 0);
          if (id === "ph_clear") return showPhOverlay(pickLine(state.lang, "phClear"), true, 1500);
          if (id === "ghost_type") return runGhostType();
          if (id === "page_echo") return runPageEcho(conv);
          if (id === "stop_tail") return runStopTail();
          if (id === "focused_idle") return activateFocusedIdle();
          if (id === "think_glitch") {
            const t = findActiveThinkingNode(conv);
            return t ? flashThinkingNode(t) : false;
          }
          return false;
        },
        clear: clearAllTransients,
      };
    })();
  `;
}

module.exports = {
  buildReconcilerBootstrapScript,
  buildDevtoolsBannerScript,
  decodeLocaleBundle,
  getEncodedPools,
  DEFAULT_GLOBAL_COOLDOWN_MIN_MS,
  DEFAULT_GLOBAL_COOLDOWN_MAX_MS,
  DEFAULT_ITEM_COOLDOWN_MS,
};
