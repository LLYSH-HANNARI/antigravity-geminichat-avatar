## [Ver.2.1.0] - 2026-12-16

### Added
- 新增按模型家族自动匹配内置默认头像：未上传自定义全局头像时，Gemini 及其他模型默认使用 `DefaultAvatar_Gemini.jpg`，Claude 家族模型自动使用 `DefaultAvatar_Claude.jpg`；插件图标同步切换为 `DefaultAvatar_Gemini.jpg`
- 新增 Sidecar 控制面板「ASAR 引导状态」实时检测与一键无损修复能力（`/api/asar/repair`）
- 新增 Sidecar 控制面板「视线之外（Away Easter Egg）」单开关彩蛋与三阶视觉覆盖层动效
- 新增 `sync-metadata` 子命令与 `config --clear-pending-update` 参数，用于自更新二进制接力刷新插件清单及清理残留待重启标记
- 新增 Sidecar `/api/state` 真实模型汇总字段（`recentModel`）与 `runningVersion`，预览卡片动态展示本地最近使用的真实模型

### Fixed
- 修复自更新后 `pendingUpdateVersion` 未清理导致的重启无限弹窗/更新横幅死循环：升级引导垫片至 `LOADER_VERSION = 2`，在冷启动（无待切换 staged 包时）、`triggerRelaunch` 与 Sidecar `POST /api/relaunch` 同步清理待生效标记，并在 Sidecar 与通知层新增语义化版本比较与同版本去重
- 修复更新同时包含新版二进制与 Loader 升级时，旧进程提前用旧模板生成 `app.asar.geminichat-staged` 导致跳过新二进制 `--repair-after-bin-swap` 的缺陷；修复 `repair` 命令未同步回写 `state.loader_version` 的问题
- 修复第二栏模型显示失真与新会话读取不到真实模型的问题：主进程与 Rust 扫描器同步补读 SQLite WAL（`.db-wal`），`formatModelDisplayName` 过滤内部路由段 `-tiered-`，`normalizeBaseModelName` 兼容带括号思考等级（如 `(High)`）；渲染层改为优先读取 `[data-testid="model-selector-trigger"]` 及 React Fiber（兼容 Orchestrator 真实规划模型），支持按历史 `orderedModels` 还原多模型对话，并对早期因 WAL 盲区误锁为泛指 `Gemini` 的轮次自动修正模型字段
- 修复更换、重置头像或移除自定义模型时 `avatars/` 目录遗留旧图片导致磁盘不断堆积的问题，改为在每次配置/头像变更后统一回收未被引用的孤儿图片文件
- 修复 Sidecar 面板每 3.5 秒轮询 `/api/state` 时反复全量读取 `app.asar` 计算 SHA-256 及重扫 80 个 `.db` 文件造成的性能与磁盘 I/O 开销，为 ASAR 状态与模型扫描结果引入按文件元信息/TTL 缓存，并在面板不可见或卸载后暂停轮询
- 修复渲染端 `MutationObserver` / `ResizeObserver` 随切页累积、`did-navigate-in-page` 每次切会话重复灌入完整脚本与 Base64 头像、`web-contents-created` 永久累积监听以及缓存无上限增长等内存与性能问题

### Changed
- 头像加载链路新增按文件路径覆盖的缓存与内存端等比缩略（非 GIF 大图缩至 192px 内），大幅降低渲染进程内存占用与 IPC 传输体积
- 将构建产物 `installer/embedded/geminichat-avatar-runtime.zip` 移出 Git 版本追踪并加入 `.gitignore`，由本地脚本与 GitHub Actions CI 按需生成
- 更新插件与文档描述文案为「两栏式圆形头像」

### Removed
- 移除已弃用的 v1.0 独立补丁脚本 `scripts/asar-patcher.mjs` 及其对应的旧版 npm scripts
- 移除 `src/geminiChatAvatar.patch.js` 与 `src/loader-shim.js` 中未使用的 v1.0 占位符、死参数与废弃桥接代码
- 移除旧版默认头像素材 `assets/BE2.png`
