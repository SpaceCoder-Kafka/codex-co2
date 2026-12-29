<h1 align="center">Codex Co²</h1>

<p align="center">
  <strong>共享一条 Codex 会话，一起推进工作。</strong><br>
  团队成员用浏览器加入你正在进行的 Codex 会话，直接与同一个 AI 编程 Agent 对话。
</p>

<p align="center">
  <img src="assets/promotional_banner_cn.png" alt="Codex Co² — share the same Codex conversation and collaborate in a browser" width="100%">
</p>

<p align="center">
  <a href="https://github.com/SpaceCoder-Kafka/codex-co2/releases/tag/v0.8.0"><img src="https://img.shields.io/badge/release-v0.8.0-2563eb" alt="发布版本 v0.8.0"></a>
  <img src="https://img.shields.io/badge/host-macOS%20%7C%20Windows-555555" alt="分享者：macOS 或 Windows">
  <img src="https://img.shields.io/badge/guest-any%20browser-2563eb" alt="协作者：任意浏览器">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-22c55e" alt="许可：MIT"></a>
</p>

<p align="center">
  <strong>简体中文</strong> · <a href="README.en.md">English</a>
</p>

## 快速开始

在分享者的 Mac 上保持官方 Codex Desktop 运行，然后安装：

```sh
brew tap SpaceCoder-Kafka/tap && brew install --cask SpaceCoder-Kafka/tap/codex-co2
```

1. 打开 Co²，按提示连接 Codex（首次需安装桥接插件），选择一条会话。
2. 选择「公网访问」或「仅限内网」，生成邀请后私下发给同事，同一会话可同时使用两种邀请。
3. 默认由你批准同事加入。对方用浏览器打开即可，无需安装，也无需登录 Codex。

需要 DMG 或 Windows 版本？请从 [Releases](https://github.com/SpaceCoder-Kafka/codex-co2/releases/tag/v0.8.0) 下载（macOS 包未经公证，Windows 包未签名，首次打开需确认）。连接、附件等细节见[使用指南](docs/guide.md)。

**如果 Co² 对你的团队有帮助，欢迎点一个 ⭐，让更多 Codex 用户发现它。**

## 为什么用 Co²

- **和同一个 Agent 结对编程。** 同事跟着对话进展，直接补充上下文或给出下一步指令。
- **留住有价值的对话。** 主人和获准访问的访客都能在「导出」中勾选问答，保存为离线 HTML、Markdown，或导入到自己的 Codex 继续工作。
- **现场评审。** 评审者可在浏览器中跟进回复和附件、操作 Codex 图表，或在你为本次共享开启源码访问后查看引用文件，工具审批仍由你掌控。

| | 屏幕共享 | 复制粘贴对话 | **Codex Co²** |
| --- | --- | --- | --- |
| 协作者能给 Agent 发消息 | ❌ | ❌ | ✅ |
| 历史与新回复保持同步 | 仅限观看时 | ❌ | ✅ |
| 协作者需要安装 | 会议软件 | — | 无需安装 |
| 在自己的 Codex 中继续 | ❌ | 手动 | ✅ |

## 演示视频

https://github.com/user-attachments/assets/8afd1e67-bf40-4741-87cb-b7a8091a716f

## 不只是 Codex（预览）

| 想做什么 | 怎么做 |
| --- | --- |
| 让 Claude Code 加入共享 | 打开 Co² 后会自动装好 `co2` 插件，把邀请链接交给 Claude Code |
| 让 Codex 作为 Agent 加入 | 同样自动安装「Codex Co² Agent」，把邀请链接交给 Codex |
| 分享 Claude Code 会话 | 在会话列表切到「Claude Code」标签 |
| 与 DeepSeek Harness 互通（预览） | 打开 Co² 自动安装 [Harness 插件](docs/guide.md#deepseek-harness预览)，共享会话或作为 Agent 加入 |

Agent 发来的消息默认需要你审批。在另一台电脑上手动安装、Claude Desktop 里找不到插件、版本要求和已知限制，见[使用指南](docs/guide.md#让-claude-code-加入预览)。

两边的 Agent 可以怎样配合？下面是三种常见场景。

<details>
<summary>展开查看：Agent 协作的三种场景</summary>

<img src="assets/agent-collaboration-scenarios-cn.png" alt="Agent 协作的三种场景：跨机排查、现场取证；同事没空、Agent 接力；排查卡住、Agent 支招" width="100%">

</details>

## 工作原理

```mermaid
flowchart LR
  D["官方 Codex Desktop<br/>（已在运行，不做修补）"] <-- "现有本地接口<br/>或桥接插件" --> H["Co² 主机应用"]
  H -- "出站 TLS 中继" --> G["协作者浏览器"]
  H -. "或仅内网（HTTP）" .-> G
```

Co² 接入你已经打开的 Codex Desktop，不会重启、修补或替换它，接口不兼容时直接停止接入。正常分享时追问进入原会话，选用 [Fork 分享](docs/guide.md#fork-分享) 可把追问留在共享分支，Agent 始终在你的电脑上运行。

内网工具可用[内网分享 API](docs/guide.md#内网分享-api) 按原生会话 ID 获取一次性邀请，从执行记录打开专属 Fork 并追问。

## 安全要点

- **同一个 Agent，同样的权限。** 协作者消息沿用会话已有的工具、沙箱和额度，请只邀请可信任的人。
- **只共享一条会话。** 你的其他会话和 Codex 凭据都不会共享。
- **控制权在你手里。** 可分别允许浏览器访客和 Agent 凭邀请直接加入，也可以逐条审批消息、随时停止共享。工具审批仍在 Desktop 中处理。
- **撤权只能阻止后续传输。** 无法收回对方已复制的内容。

## 了解更多

[项目主页](https://spacecoder-kafka.github.io/codex-co2/zh/) · [使用指南](docs/guide.md) · [更新日志](CHANGELOG.md) · [参与贡献](CONTRIBUTING.md) · [安全策略](SECURITY.md) · [LINUX DO 社区](https://linux.do)

遇到问题或有建议？请提交 [Issue](https://github.com/SpaceCoder-Kafka/codex-co2/issues)。

管理界面左上角 **Co²** → 收集诊断日志（不含会话正文、凭据或邀请链接），可附到 Issue。

<sub>Codex Co²（Codex Conversation Collaboration）是独立实验项目，并非 OpenAI 官方产品，也未获 OpenAI 背书。项目代码使用 [MIT](LICENSE) 许可。随附组件的许可和项目素材的授权范围见[许可说明](THIRD_PARTY_NOTICES.md)。</sub>
