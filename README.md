<h1 align="center">Codex Co²</h1>

<p align="center">
  <strong>共享一条 Codex 会话，一起推进工作。</strong><br>
  团队成员用浏览器加入你正在进行的 Codex 会话，直接与同一个 AI 编程 Agent 对话。
</p>

<p align="center">
  <img src="assets/promotional_banner_cn.png" alt="Codex Co² — share the same Codex conversation and collaborate in a browser" width="100%">
</p>

<p align="center">
  <a href="https://github.com/SpaceCoder-Kafka/codex-co2/releases/tag/v0.7.0"><img src="https://img.shields.io/badge/release-v0.7.0-2563eb" alt="发布版本 v0.7.0"></a>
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

1. 打开 Co²。首次连接 Codex 时，按连接状态旁的提示安装插件或点击「连接 Codex」，然后选择一条会话。
2. 生成邀请，私下发给同事。
3. 批准同事加入。对方用浏览器打开即可，无需安装，也无需登录 Codex。

<details>
<summary>如何连接 Codex 或安装桥接插件？</summary>

最新版本的 Codex Desktop 需要通过 Co² 桥接插件接入。Co² 会检查并尝试在后台恢复连接；普通打开管理窗口不会自动切换 Codex 页面。需要首次连接、安装或更新时，点击连接状态旁的 **「连接 Codex」／「安装插件」／「更新插件」**。安装页面打开后，点右上角的 **「安装插件」（Install plugin）** 并确认，Co² 会继续连接。如果等待超时，可再次点击连接按钮。

连接恢复后，已经停止的共享需要重新分享；已发送的消息不会自动重发。

![Codex 桥接插件安装页，右上角是 Install plugin 按钮](assets/install-bridge-plugin.png)

</details>

在 macOS 和 Windows 上通过桥接插件新建共享时，支持附件的会话默认允许访客粘贴截图、选择或拖入文件，单独发送或附上文字。文件保存在分享者的电脑上。要让本次共享只接收文字，可在 Co²「设置 → 消息与审批」中关闭「允许访客发送截图/附件」。

需要 DMG 或 Windows 版本？请从 [Releases](https://github.com/SpaceCoder-Kafka/codex-co2/releases/tag/v0.7.0) 下载。macOS 安装包尚未经过公证，首次打开时需要确认。Windows x64 提供安装版和便携版，均未签名。

**如果 Co² 对你的团队有帮助，欢迎点一个 ⭐，让更多 Codex 用户发现它。**

## 为什么用 Co²

- **和同一个 Agent 结对编程。** 同事跟着对话进展，直接补充上下文或给出下一步指令。
- **交接工作不丢上下文。** 通过「导入到我的 Codex」，同事可以在自己电脑上得到一份独立副本继续推进。
- **现场评审。** 评审者在浏览器中跟进回复和附件，工具审批仍由你掌控。

| | 屏幕共享 | 复制粘贴对话 | **Codex Co²** |
| --- | --- | --- | --- |
| 协作者能给 Agent 发消息 | ❌ | ❌ | ✅ |
| 历史与新回复保持同步 | 仅限观看时 | ❌ | ✅ |
| 协作者需要安装 | 会议软件 | — | 无需安装 |
| 在自己的 Codex 中继续 | ❌ | 手动 | ✅ |

## 演示视频

https://github.com/user-attachments/assets/48bdea87-13fd-4f78-95a4-91dcac648644

## 让 Claude Code 加入（预览）

打开 Co² 管理窗口后，Co² 会为本机 Claude Code（含 Claude Desktop 的 **Code** 模式）自动安装 `co2` 插件。默认使用随包市场。若已将本项目的源码目录登记为市场，Co² 会核对插件内容后沿用它。

<details>
<summary>在 Claude Desktop 里找不到 Co² 插件？</summary>

- 点 **+ → Plugins**，在插件目录顶部切到 **Code** 标签页，即可看到 `codex-co2` 市场下的 **Co2**。若仍找不到，在 Co² 的 **Claude Code** 标签中点 **刷新会话** 重试。已打开的 Code 会话可运行 `/reload-plugins` 加载插件。
- 从 **Chat** 或 **Cowork** 进入 **Settings → Customize → Plugins** 时，看到的是该模式的插件列表。要添加 Co²，点 **Upload plugin**，选择 `co2-claude-plugin.zip` 并确认。macOS 上可右键 Co² 应用，选「显示包内容」，在 `Contents/Resources` 中找到 ZIP。Windows 上的 ZIP 位于 Co² 安装目录的 `resources` 中。

</details>

如果只在另一台电脑上用 Claude Code 加入共享，也可以在那台电脑的 Claude Code 中手动安装（需要 Node.js 22 或更新版本）：

```
/plugin marketplace add SpaceCoder-Kafka/codex-co2
/plugin install co2@codex-co2
```

然后把邀请链接交给 Claude Code，例如「用 co2 连接这个共享会话：<邀请链接>」。它通过插件加入，不会打开网页。你在 Co² 中允许加入后，它就能读取对话。Agent 发来的消息标有「Agent」。Co²「设置 → 消息与审批」中的两个开关适用于所有共享。访客消息默认直接交给 Codex，Agent 消息默认须经你审批。已等待审批的消息仍需逐条确认。

## 分享 Claude Code 会话（预览）

Co² 的会话列表里有「Claude Code」标签，默认展示一页本机最近会话，点击「加载更多会话」查看更早的条目。列表合并 Claude Desktop 的本地会话元数据和正在运行的 Claude Code 会话；浏览列表不会读取历史对话正文。尚未运行的 Desktop 会话标为「待打开」，先在 Claude Desktop 的 Code 中打开，再回 Co² 刷新即可分享。命令行会话在运行时也会出现在列表中。分享时选中会话，打开分享，把邀请链接交给协作者或另一个 Agent。

在 Claude Code 中安装上文的 `co2` 插件后，每条会话会通过 Co² 主机协议自己连入 Co²，还会额外提供两项保证：Claude 卡在权限确认时，协作者能看到「等待审批」；回答 Co² 转来的消息时，Claude 不能用 SendMessage 把回答转发到其他会话。没装插件的会话在 macOS 上仍然可以分享，由 Co² 内置的兼容实现提供；Windows 上必须安装插件。

- **读：** Co² 读取这条会话的本地记录，展示提问、回复和工具调用。提问中内嵌的 PNG/JPEG/WebP 图片（每张最多 8 MiB）也可查看；Agent 可通过 `co2_read` 找到附件，再用 `co2_fetch` 取回图片。思考过程、子 Agent 和钩子输出不会共享。
- **写：** 你确认后，Co² 通过 Claude Code 的跨会话消息通道把消息交给这条会话，并在并注明发送者，例如「卡夫卡（Co² 网页协作者）」。Claude Code 会把它显示为「来自另一个会话的消息」，这是该通道的固定标记；这类消息不能替你批准任何操作。
- **附件：** 你在共享管理中开启「允许访客发送截图/附件」后，访客可以上传文件。文件保存在 Co² 的运行目录（macOS 上为 `~/Library/Application Support/Codex Co²/.coop/guest-uploads`），Co² 把文件路径随消息交给 Claude Code，由它按自己的权限规则读取；这个目录不在 Claude Code 允许的范围内时，它会先请你确认。
- **限制：** 需要 Claude Code 2.1.224 或更新版本；会话开着「跳过权限」模式时，Claude Code 可能会先扣住外来消息，等你再确认一次。Windows 需要安装 `co2` 插件。
- **依赖未公开的细节：** Claude Code 的会话记录格式和跨会话消息的报文格式都没有正式文档，Claude Code 升级后可能失效。Co² 遇到不认识的协议版本会拒绝投递。Claude Code 的配置目录不在默认的 `~/.claude` 时，用 `CLAUDE_CONFIG_DIR` 或 `CO2_CLAUDE_CONFIG_DIRS` 指定。

## 让 Codex 作为 Agent 加入（预览）

安装 Co² 后，首次打开管理窗口时，Co² 会通过本机 Codex 自动安装 **Codex Co² Agent**（`co2-agent`）。安装完成后，把邀请链接交给 Codex 即可加入别人的共享。如果你已在 Codex 中停用 Agent，Co² 会保留该设置。用于分享本机会话的桥接插件 `co2-desktop-bridge` 仍按 Codex 的提示确认安装。

如果只在另一台电脑用 Codex 加入，也可以克隆本仓库，再手动添加市场：

```
codex plugin marketplace add /path/to/codex-co2
```

然后在 Codex 的插件管理中安装「Codex Co² Agent」，把邀请链接交给 Codex 即可。它默认以「Codex」署名，使用的工具和 Claude Code 插件相同。插件需要 Codex 能找到 Node.js 22 或更新版本。

## 工作原理

```mermaid
flowchart LR
  D["官方 Codex Desktop<br/>（已在运行，不做修补）"] <-- "现有本地接口<br/>或桥接插件" --> H["Co² 主机应用"]
  H -- "出站 TLS 中继" --> G["协作者浏览器"]
  H -. "或仅内网（HTTP）" .-> G
```

Co² 接入你已经打开的 Codex Desktop，不会重启、修补或替换它；接口不兼容时直接停止接入。只共享你选中的那条会话，协作者的消息进入原会话，Agent 始终在你的电脑上运行。

## 安全要点

- **同一个 Agent，同样的权限。** 协作者消息沿用会话已有的工具、沙箱和额度，请只邀请可信任的人。
- **只共享一条会话。** 你的其他会话和 Codex 凭据都不会共享。
- **控制权在你手里。** 每位协作者都需你批准；可以要求逐条审批消息，也可以随时撤销访问。工具审批仍在 Desktop 中处理。
- **撤权只能阻止后续传输。** 无法收回对方已复制的内容。

## 了解更多

[项目主页](https://spacecoder-kafka.github.io/codex-co2/zh/) · [更新日志](CHANGELOG.md) · [参与贡献](CONTRIBUTING.md) · [安全策略](SECURITY.md)

遇到问题或有建议？请提交 [Issue](https://github.com/SpaceCoder-Kafka/codex-co2/issues)。

点击管理界面左上角的 **Co²** 可收集诊断日志，并在文件管理器中选中生成的文件。日志包含版本、连接状态和最近的错误记录，不包含会话正文、凭据或邀请链接。你可以将文件发给维护者，或通过「反馈问题」附到 Issue；Co² 不会自动上传。

<sub>Codex Co²（Codex Conversation Collaboration）是独立实验项目，并非 OpenAI 官方产品，也未获 OpenAI 背书。项目代码使用 [MIT](LICENSE) 许可。随附组件的许可和项目素材的授权范围见[许可说明](THIRD_PARTY_NOTICES.md)。</sub>
