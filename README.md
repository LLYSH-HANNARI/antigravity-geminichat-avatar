# Antigravity GeminiChat Avatar

<p align="center">
  <img src="./assets/gemini-svg.svg" alt="sleeping Gemini" />
</p>

给 Antigravity 2.0 的对话界面加上左侧圆形头像、自定义昵称和模型标签，所有设置直接放在右侧插件面板里，不用切弹窗也不用手动改配置。

插件通过独立的安装程序部署，和其他常见的 Antigravity 插件/补丁可以一起装，不会互相顶掉。

## 在线演示

点击下方预览图或直接访问 **[在线演示页面](https://llysh-hannari.github.io/antigravity-geminichat-avatar/)**，查看仿真 Antigravity 2.0 对话流与亮 / 暗双主题效果：

<p align="center">
  <a href="https://llysh-hannari.github.io/antigravity-geminichat-avatar/" target="_blank">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="./assets/demo-preview-dark.gif" />
      <source media="(prefers-color-scheme: light)" srcset="./assets/demo-preview-light.gif" />
      <img src="./assets/demo-preview-light.gif" alt="GeminiChat Avatar 在线演示预览（点击查看交互演示页）" width="880" />
    </picture>
  </a>
</p>

<p align="center">
  <sub>预览图随 GitHub 浅色 / 暗色主题自动切换 · <a href="./assets/demo-preview-light.gif">白天版 GIF</a> · <a href="./assets/demo-preview-dark.gif">黑夜版 GIF</a></sub>
</p>

> [!IMPORTANT]
> ### 免责声明
> 1. **Gemini 与 Claude 形象来源声明**：本项目内置的默认 Gemini 与 Claude 视觉形象仅出于作者个人喜好选用，与 Google、Anthropic 均无关联，亦未获得其官方认可或授权；上述形象原案出自哔哩哔哩（Bilibili）UP 主 **ZipZipPipe**，相关美术版权归原作者所有。
> 2. **第三方非官方属性**：本项目为个人及社区开源的第三方定制增强插件，与 Google / Google Antigravity、Anthropic 及其附属机构无任何官方合作、代理、关联或商业从属关系；本项目未获得上述机构的任何官方授权、背书、认证或许可，亦未接受任何官方或第三方机构的赞助。
> 3. **无官方专有源码**：本项目的 Rust 安装管理引擎、本地 Sidecar 控制面板服务、ASAR 引导垫片以及前端界面注入逻辑均由作者独立设计与编写，不包含上述公司的任何官方闭源商业代码、受保护源码或专有二进制资产。
> 4. **风险自负**：本项目仅供前端工程交流、交互设计探索与个人学习研究使用。安装过程会修改本地 Antigravity 客户端的 `app.asar` 以挂载前端界面，使用者在安装、运行或注入前需自行评估对本地软件运行环境的潜在影响，作者不对任何软件异常或使用后果承担担保责任；如需恢复官方原版，执行卸载即可还原。

## 安装

- **已验证版本**：Antigravity Desktop **2.40.1**（兼容 2.34.0+，仅支持桌面端）

去 [Releases](https://github.com/LLYSH-HANNARI/antigravity-geminichat-avatar/releases/latest) 下载对应系统的可执行文件：

- Windows (x64): `ag-geminichat-avatar-win-x64.exe`
- macOS (Apple Silicon): `ag-geminichat-avatar-macos-arm64`
- macOS (Intel): `ag-geminichat-avatar-macos-x64`
- Linux (x64): `ag-geminichat-avatar-linux-x64`

**Windows**：直接双击运行，按提示选安装就行；也可以在终端里跑 `ag-geminichat-avatar-win-x64.exe install`。

**macOS / Linux**：

```bash
chmod +x ag-geminichat-avatar-*
./ag-geminichat-avatar-* install
```

装完重启 Antigravity，在右侧 `Overview → Plugins → 对话头像` 就能打开设置面板。

## 能做什么

- **Gemini 与 Claude 默认头像独立设置，互不覆盖**
  没上传自定义头像时，Gemini 默认用内置 Gemini 头像，Claude 模型自动切换成内置 Claude 头像。面板中支持分别点击或拖入图片独立设置 Gemini 与 Claude 默认头像（支持 PNG / JPG / WebP / GIF），换图或重置时会自动清理孤儿旧文件，不会越积越多。
- **按模型单独配头像和名字**
  开启「单独设置」后会自动合并现役主力模型预设（`Gemini 4 Neon / Hydrogen / Carbon`、`Claude Opus 5.5 / Sonnet 5.5`）与本地活跃会话模型，自动合并同一模型的不同思考档位（Low / Medium / High / XHigh）及 `-tiered-` 路由变体，并过滤已下线的 `Argon`、`Gemini 3.x Flash`、`Claude 4.x` 及内部路由模型。
- **改名只影响新回复**
  装插件之前的旧对话默认保持 `Gemini`；装好之后的每条回复都会记住当时用的名字，之后再改名不会把历史记录一起改掉。名字下方默认显示这条回复实际用到的模型名称，不需要可以在面板里关掉。
- **自动双语适配**
  设置面板、系统更新通知与隐藏彩蛋句库均会随系统语言自动切换中文 / 英文。
- **自动检查更新 & 客户端升级后恢复**
  后台每 12 小时查一次 GitHub Release（自动走系统代理，国内也可以填镜像前缀），下好新版本会发系统通知，点一下即可重启生效。如果 Antigravity 客户端自己升级冲掉了引导补丁，一般会在下次开对话时自动补回，也可以在面板里点「修复 ASAR 引导」手动恢复。
- **随时干净卸载**
  面板底部有卸载按钮，确认弹窗里可以自己选是否保留上传过的头像和配置。卸载只清理这个插件自己的改动，不影响其他插件。
- **一点小东西**
  面板里藏了个叫「视线之外」的开关，默认关着。有兴趣的话可以打开感受一下，这里就不剧透了。

<details>
<summary>开发模式与常用命令行</summary>

### 本地源码热加载（Windows）

克隆仓库后直接双击 [`scripts/install.bat`](scripts/install.bat)，会自动打包运行时、编译安装器并以 `--dev` 模式挂载当前仓库。

如需手动打包与测试：

```bash
npm run check
npm run test-installer
npm run build-installer
```

### CLI 子命令

```bash
ag-geminichat-avatar install [--dev <repo>] [--no-relaunch]
ag-geminichat-avatar repair
ag-geminichat-avatar update [--force]
ag-geminichat-avatar status
ag-geminichat-avatar uninstall [--keep-config]
```

</details>

## 开源许可

本项目源代码采用 [MIT License](./LICENSE) 开源许可。

> 内置默认头像素材（`DefaultAvatar_Gemini.jpg`、`DefaultAvatar_Claude.jpg`）原案美术版权归哔哩哔哩（Bilibili）UP 主 **ZipZipPipe** 所有，不在上述 MIT 开源许可授权范围内。

