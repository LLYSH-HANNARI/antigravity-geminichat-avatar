# Antigravity GeminiChat Avatar (v2.0.0)

为 **Antigravity 2.0** 对话流中的 AI 回复提供 **Discord 两栏式圆形头像、按模型单独配置、会话名字固化** 以及 **原生 Sidecar 控制面板** 的独立插件项目。

采用独立 Rust 安装器 + ASAR 轻量引导垫片（`dist/main.js` + `dist/geminiChatAvatar.js`），可与 `antigravity-Shittim Chest-animation`、`antigravity-effort-slider` 等其他补丁项目**零冲突共存运行**。

## 第一步：安装指南

### 方式一：独立安装包（推荐）

1. 前往 [**GitHub Releases**](https://github.com/LLYSH-HANNARI/antigravity-geminichat-avatar/releases/latest) 下载对应平台安装包，或使用本地编译产物 `installer/target/release/ag-geminichat-avatar.exe`：
   - Windows x64：`ag-geminichat-avatar-win-x64.exe`
   - macOS Apple Silicon：`ag-geminichat-avatar-macos-arm64`
   - macOS Intel：`ag-geminichat-avatar-macos-x64`
   - Linux x64：`ag-geminichat-avatar-linux-x64`
2. **Windows 用户**：双击运行或命令行执行 `ag-geminichat-avatar.exe install`，程序将自动部署插件至 `%USERPROFILE%\.gemini\config\plugins\antigravity-geminichat-avatar\` 并就地注入 `app.asar`。
3. **macOS / Linux 用户**：
   ```bash
   chmod +x ag-geminichat-avatar-*
   ./ag-geminichat-avatar-* install
   ```

### 方式二：开发者本地热加载模式

在仓库根目录双击运行 [`scripts/install.bat`](scripts/install.bat)（会打包运行时并调用 `ag-geminichat-avatar.exe install --dev "%CD%"`）。

## 核心特性

- **原生 Sidecar 控制面板（`Overview → Plugins → 对话头像`）**：
  - 自动跟随 Antigravity 深色 / 浅色主题，无额外遮挡弹窗；
  - 支持拖放或点击上传 PNG / JPG / WebP / GIF 图片替换默认头像（托管至 `%APPDATA%/Antigravity/geminichat-avatar/avatars/`，原图移动或删除不失效）；
  - **圆形头像尺寸滑块**（`24px` ~ `56px`）与**模型名称开关**（实时显隐 AI 名字下方的模型胶囊标签）。
- **「单独设置」按基础模型独立配置**：
  - 自动扫描本地会话 `.db` 生成基础模型列表（自动合并 `Low / Medium / High / XHigh` 等思考等级，例如 `Gemini 4 Neon`、`Claude Opus 5.5`）；
  - 支持刷新模型列表及手动添加自定义模型，每个模型可独立设置**专属头像**与**专属显示名称**。
- **名字修改与会话轮次固化**：
  - 支持将全局或单模型名称修改为任意自定义昵称；
  - **装插件前的历史对话**默认显示 `Gemini`；**装插件后产生的每条 AI 回复**会在首次出现时将当时的名字固化到 `session-names.json` 中，后续改名绝不影响历史会话。
- **12 小时自动同步更新 & 双保险自愈**：
  - 后台每 12 小时自动监听 `LLYSH-HANNARI/antigravity-geminichat-avatar` GitHub Release（自动继承系统代理并支持镜像前缀），校验更新后弹出原生系统通知；
  - 通过 `SessionStart` hook 与纯内存 `electron-updater` 接力监听，在官方客户端更新后自动就地重注入。
- **精确二次确认卸载**：
  - 面板最底部提供红色卸载按钮，弹窗二次确认（默认勾选同时清除自定义头像与历史配置）；
  - 卸载逻辑与命令行 `ag-geminichat-avatar uninstall` 完全一致，**只剥离本插件，绝不误伤其他插件**。

## 常用命令行

```bash
ag-geminichat-avatar install [--dev <repo>] [--no-relaunch]
ag-geminichat-avatar uninstall [--keep-config]
ag-geminichat-avatar repair
ag-geminichat-avatar update [--force]
ag-geminichat-avatar status
```
