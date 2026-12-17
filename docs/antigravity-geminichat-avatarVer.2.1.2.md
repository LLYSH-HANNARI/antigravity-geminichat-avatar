## [Ver.2.1.2] - 2026-12-17

### Added
- 「默认头像与全局名称」模块新增独立「Claude 默认头像」设置槽位（`claudeDefaultAvatarFile`），支持与「Gemini 默认头像」分别点击/拖拽上传及单独恢复默认，互不覆盖；顶部实时预览与「单独设置」未配置专属头像的模型条目同步按家族展示对应默认头像

### Fixed
- 修复「单独设置」模型列表缺失 `Claude Sonnet 5.5` 与 `Gemini 4 Carbon` 的问题：内置现役主力基础模型预设（`Claude Opus 5.5`、`Claude Sonnet 5.5`、`Gemini 4 Carbon`、`Gemini 4 Hydrogen`、`Gemini 4 Neon`）并与本地会话扫描结果自动合并去重，确保尚未产生本地会话记录的新模型也能直接配置
- 修复已下线 `Argon` 系列及内部/旧版模型残留出现在「单独设置」列表中的问题：扩展下线与无效模型过滤规则，统一屏蔽 `Argon`、`Claude 4.x`、`Worker`、`Orchestrator`、`Agent` 等条目，并在读取配置时自动清理残留项与孤儿头像文件（历史对话气泡上的已记录模型标签不受影响）

### Changed
- 调整头像解析回退优先级：当未命中单模型专属头像时，Claude 家族模型直接回退至 Claude 默认头像（用户自定义优先，否则内置 `DefaultAvatar_Claude.jpg`），Gemini 及其他非 Claude 模型回退至 Gemini 默认头像（用户自定义优先，否则内置 `DefaultAvatar_Gemini.jpg`）
