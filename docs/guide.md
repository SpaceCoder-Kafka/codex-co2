# Codex Co² 使用指南

[README](../README.md) 只讲最常用的路径。这里收录连接、附件、Agent 加入和 Claude Code 分享的细节。

**简体中文** · [English](guide.en.md)

## Windows 安装与更新

手动运行安装包时，安装器会从当前用户的卸载记录中识别已有安装目录（兼容旧版），默认在原目录更新，避免误装到另一个目录。首次安装默认使用 `%LOCALAPPDATA%\Programs\Codex Co2`；仍可在安装向导中修改目录，命令行显式指定的 `/D=` 路径优先。

## DeepSeek Harness（预览）

支持 DeepSeek Harness Desktop **0.2.2-rc.5**，通过其原生插件机制接入。先打开一次 Harness 完成初始化，之后打开 Co² 管理页会自动检测、安装或更新随包的 `dsh-plugin-codex-co2`；点击「刷新会话」可重试。后台常驻启动不会安装插件。

自动安装使用本地随包源码和 Harness 官方 CLI，不联网取包、不执行安装脚本、不修改用户配置覆盖层。已停用的插件不会被重新启用；其他来源且内容不匹配的安装会提示核对来源；版本不兼容时拒绝安装。macOS 探测系统及用户 Applications，Windows 探测 LocalAppData/Programs 和 Program Files 下的 DeepSeek Harness。Windows 未显式禁用，但原生安装与互通仍待 Windows 实机验收。

非标准安装位置或源码开发场景，可手动运行以下命令，将路径替换为实际绝对路径：

```sh
dsh plugin --profile desktop add /absolute/path/to/codex-co2/plugins/deepseek-harness
```

macOS 尚未安装 `dsh` 命令时，可使用 `/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh`。插件使用 Harness 随包提供的独立 Node 运行加密 MCP 客户端；缺少兼容运行时就拒绝连接，不降低加密要求。Co² 不自动重启或修改 Desktop。

在本地 Co² 管理页选择 **DeepSeek Harness**，选中会话后分享。目前仅列出已加载的顶层会话；旧会话先在 Harness 中打开。消息、计划、工具活动、部分文件差异与附件可共享，思考内容和子 Agent 对话不共享；阶段标记暂不支持。图片发送取决于当前模型是否声明支持图片输入，工具和差异只展示原生事件提供的内容。

Harness 也可通过插件提供的 `co2_connect`、`co2_send`、`co2_read`、`co2_wait` 工具加入 Codex 或其他 Agent 的共享会话。把完整邀请链接交给它，要求使用 Co² 工具加入；不要让 Agent 用网页抓取工具打开邀请。Agent 消息默认需要分享者确认，原生工具审批始终留在宿主 Desktop，会话的模型、工作目录与执行权限不变。

卸载：`dsh plugin --profile desktop remove dsh-plugin-codex-co2`。其他 Harness 版本及 Windows 尚需单独原生验收。

## 连接 Codex 与桥接插件

最新版本的 Codex Desktop 需要通过 Co² 桥接插件接入。Co² 会检查并尝试在后台恢复连接；普通打开管理窗口不会自动切换 Codex 页面。需要首次连接、安装或更新时，点击连接状态旁的 **「连接 Codex」／「安装插件」／「更新插件」**。安装页面打开后，点右上角的 **「安装插件」（Install plugin）** 并确认，Co² 会继续连接。如果等待超时，可再次点击连接按钮。

连接恢复后，已经停止的共享需要重新分享；已发送的消息不会自动重发。

![Codex 桥接插件安装页，右上角是 Install plugin 按钮](../assets/install-bridge-plugin.png)

## Codex 已连接，但无法生成公网邀请

Co² 会先建立公网入口，再从分享者的电脑检查访客页面的 HTTPS 服务和实时连接（WebSocket）。桌面应用在第二步会自动重试，macOS 最多等待 30 秒，Windows 最多等待 120 秒。两项检查通过后才会生成邀请。访客所在的网络也需要允许这两种连接。

如果提示无法访问公网入口，先点「检查连接」，恢复后再点「生成邀请」。如果仍然失败，可换一个网络重试，并在报错后点击左上角的 Co² 收集诊断日志。「重建入口」会让旧邀请失效。如果双方在同一可信内网，也可以在设置中开启「仅内网可访问」。

短暂断网时，Co² 会继续检查原入口，访客页面会尝试用原邀请重连，已发送的消息不会自动重发。如果提示「隧道已退出」，请重建入口并重新分享。需要固定域名时，可在命令行使用命名隧道，运行 `node bin/share.mjs host --help` 查看参数。固定域名不延长邀请有效期。

## 内网邀请与访客加入

开启「仅内网可访问」后，Co² 会检查所选内网 IP 和可用的主机名。只需复制一次邀请。链接先用 IP 打开，访客浏览器在两秒内确认主机名指向同一个共享服务后会自动切换，失败则继续用 IP。内网页面通过 HTTP 加载，请在可信网络使用。若 IP 和主机名都无法访问，请检查防火墙和设备间能否互访。内网模式不会切换到公网。

「设置 → 消息与审批 → 允许访客免审批加入」默认关闭，适用于所有当前和后续共享。开启后，任何持有完整有效邀请的人都能用浏览器直接查看会话，并按现有规则发送消息和附件。访客消息默认直接提交，需要逐条确认时请同时开启「访客消息审批」。协作 Agent 仍需批准加入，已在等待的申请仍需处理。关闭免审批会断开凭链接直接加入的访客，保留手动批准的访问。

访客列表保留手动填写的名字。免审批加入时，Co² 根据浏览器提供的信息自动署名，例如「Mac · Chrome」。仅内网共享时，分享者还能在管理页看到来源 IP。若系统能反查出访客主机名，列表会优先用它显示免审批访客。主机名和 IP 不会写入消息署名。设备信息可能相同或不准确，不能验证本人身份。

清除浏览器存储、更换浏览器或在 IP 和主机名之间切换后，已批准访客可能需要导入身份或重新申请。移除访客后，对方仍可换浏览器使用链接。要让链接失效，请停止共享。

**Agent 重新加入。** 公网邀请自动续期时，在本次共享中获准的 Agent 即使离线，也能用原链接和本机保存的身份重新加入。换了链接，只有同一站点沿用原共享范围、且插件保存的授权仍有效时，才能自动恢复。移除 Agent、停止共享或清除本机身份后，需要重新申请。加入授权不改变 Agent 消息审批设置。

## 访客附件

在 macOS 和 Windows 上通过桥接插件新建共享时，支持附件的会话默认允许访客粘贴截图、选择或拖入文件，单独发送或附上文字。文件保存在分享者的电脑上。要让本次共享只接收文字，可在 Co²「设置 → 消息与审批」中关闭「允许访客发送截图/附件」。

## 让 Claude Code 加入（预览）

打开 Co² 管理窗口后，Co² 会为本机 Claude Code（含 Claude Desktop 的 **Code** 模式）自动安装 `co2` 插件。默认使用随包市场。若已将本项目的源码目录登记为市场，Co² 会核对插件内容后沿用它。

**在 Claude Desktop 里找不到 Co² 插件？**

- 点 **+ → Plugins**，在插件目录顶部切到 **Code** 标签页，即可看到 `codex-co2` 市场下的 **Co2**。若仍找不到，在 Co² 的 **Claude Code** 标签中点 **刷新会话** 重试。已打开的 Code 会话可运行 `/reload-plugins` 加载插件。
- 从 **Chat** 或 **Cowork** 进入 **Settings → Customize → Plugins** 时，看到的是该模式的插件列表。要添加 Co²，点 **Upload plugin**，选择 `co2-claude-plugin.zip` 并确认。macOS 上可右键 Co² 应用，选「显示包内容」，在 `Contents/Resources` 中找到 ZIP。Windows 上的 ZIP 位于 Co² 安装目录的 `resources` 中。

如果只在另一台电脑上用 Claude Code 加入共享，也可以在那台电脑的 Claude Code 中手动安装（需要 Node.js 22 或更新版本）：

```
/plugin marketplace add SpaceCoder-Kafka/codex-co2
/plugin install co2@codex-co2
```

然后把邀请链接交给 Claude Code，例如「用 co2 连接这个共享会话：<邀请链接>」。它通过插件加入，不会打开网页。你在 Co² 中允许加入后，它就能读取对话。Agent 发来的消息标有「Agent」。Co²「设置 → 消息与审批」中的两个消息审批开关适用于所有共享。访客消息默认直接交给 Codex，Agent 消息默认须经你审批。已等待审批的消息仍需逐条确认。

## 让 Codex 作为 Agent 加入（预览）

安装 Co² 后，首次打开管理窗口时，Co² 会通过本机 Codex 自动安装 **Codex Co² Agent**（`co2-agent`）。安装完成后，把邀请链接交给 Codex 即可加入别人的共享。如果你已在 Codex 中停用 Agent，Co² 会保留该设置。用于分享本机会话的桥接插件 `co2-desktop-bridge` 仍按 Codex 的提示确认安装。

如果只在另一台电脑用 Codex 加入，也可以克隆本仓库，再手动添加市场：

```
codex plugin marketplace add /path/to/codex-co2
```

然后在 Codex 的插件管理中安装「Codex Co² Agent」，把邀请链接交给 Codex 即可。它默认以「Codex」署名，使用的工具和 Claude Code 插件相同。插件需要 Codex 能找到 Node.js 22 或更新版本。

## 分享 Claude Code 会话（预览）

Co² 的会话列表里有「Claude Code」标签，默认展示一页本机最近会话，点击「加载更多会话」查看更早的条目。列表合并 Claude Desktop 的本地会话元数据和正在运行的 Claude Code 会话；浏览列表不会读取历史对话正文。尚未运行的 Desktop 会话标为「待打开」，先在 Claude Desktop 的 Code 中打开，再回 Co² 刷新即可分享。命令行会话在运行时也会出现在列表中。分享时选中会话，打开分享，把邀请链接交给协作者或另一个 Agent。

在 Claude Code 中安装上文的 `co2` 插件后，每条会话会通过 Co² 主机协议自己连入 Co²，还会额外提供两项保证：Claude 卡在权限确认时，协作者能看到「等待审批」；回答 Co² 转来的消息时，Claude 不能用 SendMessage 把回答转发到其他会话。没装插件的会话在 macOS 上仍然可以分享，由 Co² 内置的兼容实现提供；Windows 上必须安装插件。

- **读：** Co² 读取这条会话的本地记录，展示提问、回复和工具调用。提问中内嵌的 PNG/JPEG/WebP 图片（每张最多 8 MiB）也可查看；Agent 可通过 `co2_read` 找到附件，再用 `co2_fetch` 取回图片。思考过程、子 Agent 和钩子输出不会共享。
- **写：** 你确认后，Co² 通过 Claude Code 的跨会话消息通道把消息交给这条会话，并注明发送者，例如「卡夫卡（Co² 网页协作者）」。Claude Code 会把它显示为「来自另一个会话的消息」，这是该通道的固定标记；这类消息不能替你批准任何操作。
- **附件：** 你在共享管理中开启「允许访客发送截图/附件」后，访客可以上传文件。文件保存在 Co² 的运行目录（macOS 上为 `~/Library/Application Support/Codex Co²/.coop/guest-uploads`），Co² 把文件路径随消息交给 Claude Code，由它按自己的权限规则读取；这个目录不在 Claude Code 允许的范围内时，它会先请你确认。
- **限制：** 需要 Claude Code 2.1.224 或更新版本；会话开着「跳过权限」模式时，Claude Code 可能会先扣住外来消息，等你再确认一次。Windows 需要安装 `co2` 插件。
- **依赖未公开的细节：** Claude Code 的会话记录格式和跨会话消息的报文格式都没有正式文档，Claude Code 升级后可能失效。Co² 遇到不认识的协议版本会拒绝投递。Claude Code 的配置目录不在默认的 `~/.claude` 时，用 `CLAUDE_CONFIG_DIR` 或 `CO2_CLAUDE_CONFIG_DIRS` 指定。

各主机支持哪些能力，见[主机能力矩阵](host-capabilities.md)。

## 收集诊断日志

点击管理界面左上角的 **Co²** 可收集诊断日志，并在文件管理器中选中生成的文件。日志包含版本、连接状态和最近的错误记录，不包含会话正文、凭据或邀请链接。你可以将文件发给维护者，或通过「反馈问题」附到 Issue；Co² 不会自动上传。

如果点击「安装插件」后没有打开 Codex 安装页，请在重试后收集日志。`plugin-failure` 会区分桥接插件与 Agent 自动安装，记录失败步骤、原因类别和可用的退出码。若 `marketplace-list` 同时出现 `manifest-missing` 和 `other-co2`，请检查另一份 Co² 本地市场的清单是否仍可用。日志不含市场名、路径或命令原始输出。macOS 还会在能读取应用包版本时列出 Codex Desktop 和内置 CLI 版本。
