const I18N = {
  zh: {
    docTitle: "GeminiChat Avatar — Antigravity 对话头像在线演示",
    navGithub: "GitHub",
    navDownload: "下载安装包",
    themeToDark: "切换暗色",
    themeToLight: "切换亮色",
    themeToggleTitle: "切换亮色/暗色主题",
    heroTitle: "给 Antigravity 对话流加上头像与模型标签",
    heroLead:
      "自动区分 Gemini 与 Claude 默认形象，支持按模型独立配置，历史回复的名字与模型记录保持固化不变。",
    tabActiveTitle: "✦ 修复搜索防抖与竞态",
    statusPlaying: "演示播放中",
    statusReduced: "静态预览",
    convActive: "修复搜索防抖与竞态",
    convSecond: "Markdown 快捷键支持",
    convThird: "本地离线缓存同步",
    composerPlaceholder: "Ask anything, @ to mention, / for actions",
    stageDisclaimer: "以上同会话切换模型仅为演示效果，实际对话中切勿中途切换模型，否则你的额度会如奶油般融化。",
    footerCredit:
      "内置默认头像原案版权归 Bilibili UP 主 ZipZipPipe 所有，本项目为非官方开源社区插件。",
    turns: [
      {
        family: "gemini",
        speaker: "氖基米",
        modelLabel: "Gemini 4 Neon High",
        avatar: "./assets/DefaultAvatar_Gemini.jpg",
        userText: "nebula-notes 里快速输入关键词搜索时，偶尔会闪回上一条旧结果，帮我看下怎么防抖并取消过期请求？",
        replyParagraphs: [
          "这是典型的异步请求竞态：前一次慢请求在后一次请求返回之后才 resolve，把列表覆盖回旧数据。用防抖配合 AbortController 即可彻底解决：",
        ],
        codeBlock: `let controller = null;
async function searchNotes(query) {
  controller?.abort();
  controller = new AbortController();
  const res = await fetch(\`/api/notes?q=\${encodeURIComponent(query)}\`, {
    signal: controller.signal,
  });
  return res.json();
}`,
        replyTail: "在输入回调里加 200ms debounce，组件卸载时同步调用 controller?.abort() 即可。",
      },
      {
        family: "claude",
        speaker: "Claude",
        modelLabel: "Claude Sonnet 5.5 High",
        avatar: "./assets/DefaultAvatar_Claude.jpg",
        userText: "切你来复核一下这段实现，还有没有边界情况容易踩坑？",
        replyParagraphs: [
          "整体很干净，建议补两个边界细节：一是在 catch 里静默忽略 error.name === 'AbortError'，避免把正常取消误报成网络异常。",
          "二是清空输入框时直接重置本地列表并取消在途请求，不要再发一条空查询，体验会顺滑很多。",
        ],
      },
      {
        family: "gemini",
        speaker: "Gemini",
        modelLabel: "Gemini 4 Carbon Medium",
        avatar: "./assets/DefaultAvatar_Gemini.jpg",
        userText: "好主意，按这两个点把空输入分支和 AbortError 单测补齐吧。",
        replyParagraphs: [
          "已补充空关键词短路逻辑、AbortError 静默过滤以及竞态回放测试。",
          "3 组搜索用例全部通过，快速连续键入时结果列表不再回跳。",
        ],
      },
    ],
  },
  en: {
    docTitle: "GeminiChat Avatar — Antigravity Chat Avatar Live Demo",
    navGithub: "GitHub",
    navDownload: "Download",
    themeToDark: "Dark",
    themeToLight: "Light",
    themeToggleTitle: "Toggle light / dark theme",
    heroTitle: "Circular avatars and model badges for Antigravity chat",
    heroLead:
      "Automatically distinguishes Gemini and Claude defaults, supports per-model overrides, and locks names and model badges on past replies.",
    tabActiveTitle: "✦ Fix search debounce & race",
    statusPlaying: "Playing demo",
    statusReduced: "Static preview",
    convActive: "Fix search debounce & race",
    convSecond: "Markdown keyboard shortcuts",
    convThird: "Offline cache sync",
    composerPlaceholder: "Ask anything, @ to mention, / for actions",
    stageDisclaimer: "Mid-chat model switching above is for demo purposes only—avoid switching models inside a live thread, or your quota will melt like butter.",
    footerCredit:
      "Built-in default avatar artwork belongs to Bilibili creator ZipZipPipe. Unofficial open-source community plugin.",
    turns: [
      {
        family: "gemini",
        speaker: "Gemini",
        modelLabel: "Gemini 4 Neon High",
        avatar: "./assets/DefaultAvatar_Gemini.jpg",
        userText: "Typing fast in nebula-notes search sometimes flashes stale results. Can we debounce and cancel stale requests?",
        replyParagraphs: [
          "Classic async race condition: an earlier slow request resolves after a newer one and overwrites the list. Pair a short debounce with AbortController:",
        ],
        codeBlock: `let controller = null;
async function searchNotes(query) {
  controller?.abort();
  controller = new AbortController();
  const res = await fetch(\`/api/notes?q=\${encodeURIComponent(query)}\`, {
    signal: controller.signal,
  });
  return res.json();
}`,
        replyTail: "Debounce input by 200ms and call controller?.abort() on unmount so stale responses never commit.",
      },
      {
        family: "claude",
        speaker: "Claude",
        modelLabel: "Claude Sonnet 5.5 High",
        avatar: "./assets/DefaultAvatar_Claude.jpg",
        userText: "Could you review this snippet for edge cases before we wire it in?",
        replyParagraphs: [
          "Clean approach. Two edge cases worth guarding: ignore error.name === 'AbortError' in your catch block so cancellations don't trigger error toasts.",
          "Also short-circuit when the query is cleared—abort any in-flight request and reset local state immediately instead of firing an empty search.",
        ],
      },
      {
        family: "gemini",
        speaker: "Gemini",
        modelLabel: "Gemini 4 Carbon Medium",
        avatar: "./assets/DefaultAvatar_Gemini.jpg",
        userText: "Makes sense. Let's add both guards and a race-condition unit test.",
        replyParagraphs: [
          "Added the empty-query fast path, AbortError filtering, and an out-of-order response test.",
          "All 3 search test cases pass—rapid typing stays rock-solid with zero result flicker.",
        ],
      },
    ],
  },
};

const THEME_STORAGE_KEY = "geminichat-demo-theme";
const ICON_MOON =
  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>';
const ICON_SUN =
  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"/></svg>';

const lang = String(navigator.language || "").toLowerCase().startsWith("zh") ? "zh" : "en";
const copy = I18N[lang] || I18N.en;
const prefersReducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
const systemDarkQuery = window.matchMedia("(prefers-color-scheme: dark)");

const chatFeedEl = document.getElementById("chatFeed");
const composerTextEl = document.getElementById("composerText");
const composerCaretEl = document.getElementById("composerCaret");
const composerModelDotEl = document.getElementById("composerModelDot");
const composerModelLabelEl = document.getElementById("composerModelLabel");
const composerSendBtnEl = document.getElementById("composerSendBtn");
const liveIndicatorEl = document.getElementById("liveIndicator");
const liveStatusTextEl = document.getElementById("liveStatusText");
const themeToggleBtn = document.getElementById("themeToggleBtn");
const themeIconEl = document.getElementById("themeIcon");
const themeTextEl = document.getElementById("themeText");

let isDark = document.documentElement.classList.contains("dark");

function applyTheme(nextIsDark, persist = false) {
  isDark = Boolean(nextIsDark);
  document.documentElement.classList.toggle("dark", isDark);
  themeIconEl.innerHTML = isDark ? ICON_SUN : ICON_MOON;
  themeTextEl.textContent = isDark ? copy.themeToLight : copy.themeToDark;
  themeToggleBtn.setAttribute("aria-pressed", String(isDark));
  themeToggleBtn.setAttribute("title", copy.themeToggleTitle);
  if (persist) {
    try {
      localStorage.setItem(THEME_STORAGE_KEY, isDark ? "dark" : "light");
    } catch (_) { }
  }
}

themeToggleBtn.addEventListener("click", (event) => {
  const nextIsDark = !isDark;
  if (!document.startViewTransition || prefersReducedMotion) {
    applyTheme(nextIsDark, true);
    return;
  }

  const rect = themeToggleBtn.getBoundingClientRect();
  const x = event && typeof event.clientX === "number" && event.clientX > 0
    ? event.clientX
    : rect.left + rect.width / 2;
  const y = event && typeof event.clientY === "number" && event.clientY > 0
    ? event.clientY
    : rect.top + rect.height / 2;
  const endRadius = Math.hypot(
    Math.max(x, window.innerWidth - x),
    Math.max(y, window.innerHeight - y)
  );

  const transition = document.startViewTransition(() => {
    applyTheme(nextIsDark, true);
  });

  transition.ready.then(() => {
    document.documentElement.animate(
      {
        clipPath: [
          `circle(0px at ${x}px ${y}px)`,
          `circle(${endRadius}px at ${x}px ${y}px)`,
        ],
      },
      {
        duration: 480,
        easing: "cubic-bezier(0.32, 0.72, 0, 1)",
        pseudoElement: "::view-transition-new(root)",
      }
    );
  });
});

systemDarkQuery.addEventListener("change", (e) => {
  try {
    if (!localStorage.getItem(THEME_STORAGE_KEY)) {
      applyTheme(e.matches, false);
    }
  } catch (_) {
    applyTheme(e.matches, false);
  }
});

function applyI18n() {
  document.documentElement.lang = lang === "zh" ? "zh-CN" : "en";
  document.title = copy.docTitle;
  document.querySelectorAll("[data-i18n]").forEach((el) => {
    const key = el.getAttribute("data-i18n");
    if (key && copy[key] !== undefined) {
      el.textContent = copy[key];
    }
  });
  setComposerPlaceholder();
}

function setComposerPlaceholder() {
  composerTextEl.textContent = copy.composerPlaceholder;
  composerTextEl.classList.add("is-placeholder");
  composerCaretEl.classList.remove("is-active");
  composerSendBtnEl.classList.remove("is-ready");
}

function setComposerModel(turn) {
  composerModelLabelEl.textContent = turn.modelLabel;
  composerModelDotEl.className = `model-dot ${turn.family === "claude" ? "is-claude" : "is-gemini"}`;
}

function scrollFeedToBottom() {
  chatFeedEl.scrollTop = chatFeedEl.scrollHeight;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function appendUserMessage(text) {
  const bubble = document.createElement("div");
  bubble.className = "msg-user";
  bubble.textContent = text;
  chatFeedEl.appendChild(bubble);
  scrollFeedToBottom();
  return bubble;
}

function createAssistantTurn(turn) {
  const wrapper = document.createElement("article");
  wrapper.className = "msg-ai";

  const avatar = document.createElement("img");
  avatar.className = "ai-avatar";
  avatar.src = turn.avatar;
  avatar.alt = `${turn.speaker} avatar`;
  avatar.width = 50;
  avatar.height = 50;

  const body = document.createElement("div");
  body.className = "ai-body";

  const header = document.createElement("div");
  header.className = "ai-header";

  const speaker = document.createElement("div");
  speaker.className = "ai-speaker";
  speaker.textContent = turn.speaker;

  const pill = document.createElement("div");
  pill.className = `ai-model-pill ${turn.family === "claude" ? "is-claude" : "is-gemini"}`;
  pill.textContent = turn.modelLabel;

  header.appendChild(speaker);
  header.appendChild(pill);

  const content = document.createElement("div");
  content.className = "ai-content";

  body.appendChild(header);
  body.appendChild(content);

  wrapper.appendChild(avatar);
  wrapper.appendChild(body);
  chatFeedEl.appendChild(wrapper);
  scrollFeedToBottom();

  return content;
}

async function streamIntoElement(el, text, charDelayMs) {
  const textNode = document.createTextNode("");
  const cursor = document.createElement("span");
  cursor.className = "stream-cursor";
  el.appendChild(textNode);
  el.appendChild(cursor);

  const chars = Array.from(text);
  for (let i = 0; i < chars.length; i += 1) {
    textNode.nodeValue += chars[i];
    if (i % 3 === 0) scrollFeedToBottom();
    const ch = chars[i];
    const extra = /[，。！？,.?!\n]/.test(ch) ? charDelayMs * 2.4 : 0;
    await sleep(charDelayMs + extra);
  }
  cursor.remove();
  scrollFeedToBottom();
}

async function typeIntoComposer(text) {
  composerTextEl.classList.remove("is-placeholder");
  composerTextEl.textContent = "";
  composerCaretEl.classList.add("is-active");
  composerSendBtnEl.classList.remove("is-ready");

  const chars = Array.from(text);
  for (let i = 0; i < chars.length; i += 1) {
    composerTextEl.textContent += chars[i];
    if (i > 4) composerSendBtnEl.classList.add("is-ready");
    await sleep(lang === "zh" ? 32 : 18);
  }
  await sleep(300);
  setComposerPlaceholder();
}

function renderStaticSnapshot() {
  chatFeedEl.innerHTML = "";
  const turns = copy.turns;
  turns.forEach((turn) => {
    appendUserMessage(turn.userText);
    const content = createAssistantTurn(turn);
    turn.replyParagraphs.forEach((pText) => {
      const p = document.createElement("p");
      p.textContent = pText;
      content.appendChild(p);
    });
    if (turn.codeBlock) {
      const pre = document.createElement("pre");
      pre.className = "ai-code-block";
      pre.textContent = turn.codeBlock;
      content.appendChild(pre);
    }
    if (turn.replyTail) {
      const p = document.createElement("p");
      p.textContent = turn.replyTail;
      content.appendChild(p);
    }
  });
  setComposerModel(turns[turns.length - 1]);
  scrollFeedToBottom();
}

async function runPlaybackLoop() {
  const turns = copy.turns;
  const total = turns.length;

  while (true) {
    chatFeedEl.innerHTML = "";
    setComposerModel(turns[0]);
    setComposerPlaceholder();

    await sleep(500);

    for (let idx = 0; idx < total; idx += 1) {
      const turn = turns[idx];
      setComposerModel(turn);

      await typeIntoComposer(turn.userText);
      appendUserMessage(turn.userText);

      await sleep(360);
      const contentEl = createAssistantTurn(turn);

      for (const paragraph of turn.replyParagraphs) {
        const p = document.createElement("p");
        contentEl.appendChild(p);
        await streamIntoElement(p, paragraph, lang === "zh" ? 25 : 14);
      }

      if (turn.codeBlock) {
        await sleep(200);
        const pre = document.createElement("pre");
        pre.className = "ai-code-block";
        contentEl.appendChild(pre);
        await streamIntoElement(pre, turn.codeBlock, 9);
      }

      if (turn.replyTail) {
        await sleep(160);
        const tail = document.createElement("p");
        contentEl.appendChild(tail);
        await streamIntoElement(tail, turn.replyTail, lang === "zh" ? 25 : 14);
      }

      await sleep(idx === total - 1 ? 3600 : 1100);
    }
  }
}

applyI18n();
applyTheme(isDark, false);
if (prefersReducedMotion) {
  liveIndicatorEl.classList.add("is-static");
  liveStatusTextEl.textContent = copy.statusReduced;
  renderStaticSnapshot();
} else {
  void runPlaybackLoop();
}
