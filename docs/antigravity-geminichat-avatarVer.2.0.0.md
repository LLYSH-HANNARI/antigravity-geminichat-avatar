## [Ver.2.0.0] - 2026-11-24

### Added
- 新增 Rust 独立安装与管理引擎 (`installer/`)，支持交互式向导及 `install` / `uninstall` / `repair` / `update` / `config` / `status` / `hook` / `watch-update` / `deferred-swap` / `cleanup-after-pid` / `sidecar` 全套子命令
- 新增与 `antigravity-Shittim Chest-animation` 的双向互斥联动：启用或禁用对话头像时自动同步更新 `shittim-config.json` 的 `showGeminiAvatar`，并在禁用时彻底移除注入样式以恢复主题自带头像
- 新增全局头像拖放/点击上传与「恢复默认」功能，图片安全托管至 `%APPDATA%/Antigravity/geminichat-avatar/avatars/`
- 新增「单独设置」功能：自动扫描本地 `.db` 并按基础模型合并思考等级（忽略 `Low/Medium/High/XHigh`），支持刷新列表、手动添加模型及为每个模型单独设置头像与名字
- 新增「显示模型名称」开关，实时控制是否显示 AI 名字下方的模型胶囊标签
- 新增基于 `session-names.json` 的轮次级名字固化机制：首次安装记录历史会话基线使旧回复保持 `Gemini`，装插件后的每条新回复按轮次永久固化当时名称
- 新增每 12 小时自动检查 `LLYSH-HANNARI/antigravity-geminichat-avatar` GitHub Release 更新机制（支持系统代理、镜像前缀与 SHA256 校验）及 `SessionStart` 官方更新自愈
- 新增底部红色卸载按钮与二次确认弹窗（支持勾选是否清除头像与历史记录），复用与 CLI 一致的精确卸载逻辑并在退出后自动清理自身残留目录
- 新增 `version.json`、`scripts/package-runtime.mjs`、`scripts/install.bat`、`scripts/restore.bat` 及多平台 `.github/workflows/release.yml`

### Changed
- 架构升级为 `src/loader-shim.js` ASAR 轻量引导垫片 + 外置 `runtime/` 热更新包，彻底兼容与 `antigravity-Shittim Chest-animation`、`antigravity-effort-slider` 共存
- 用户配置路径迁移至 `%APPDATA%/Antigravity/geminichat-avatar/config.json`，首次加载自动兼容迁移 v1.0.0 旧版配置

### Removed
- 移除旧版 `Ctrl+Shift+D` 悬浮设置弹窗，统一迁移至右侧原生 Sidecar 控制面板
