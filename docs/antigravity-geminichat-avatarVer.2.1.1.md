## [Ver.2.1.1] - 2026-12-17

### Fixed
- 修复 Sidecar 控制面板「单独设置」区域头像每 3.5 秒定时闪烁的问题：将模型列表渲染由每次轮询清空重建（`innerHTML = ""`）改为按基础模型键值复用的增量 DOM 更新，仅在头像 URL 真正变化时才更新 `img.src`；同时为 Sidecar 静态资源 `/assets/*` 与带时间戳的上传头像 `/avatars/*` 返回浏览器缓存响应头（替代 `no-store`）

### Changed
- 「单独设置」本地模型自动扫描新增已下线模型过滤：忽略已下线的 Gemini 3.x Flash 系列模型（如 `Gemini 3.8 Flash`、`Gemini 3.6 Flash`）及历史配置中残留的独立 `Tiered` 条目，同时保留 `-tiered-` 原始路由 ID 自动归并到对应正式模型（如 `Gemini 4 Hydrogen`）；历史对话气泡上的已记录模型标签不受影响
- 配置规范化加载时自动清理旧版残留的 `manual` 手动条目与已下线模型配置，并回收不再被引用的孤儿头像文件

### Removed
- 移除「单独设置」面板中的手动添加模型名称输入框、按钮及旧手动条目的移除按钮
- 移除后端已失效的 `POST /api/models/add`、`POST /api/models/remove` 接口与配置中的 `manual` 字段处理代码
