# 主机能力矩阵

> 本文件由 `node scripts/host-capabilities.mjs` 根据主机插件和本机接收插件的声明生成，请勿手工修改。导入目标还需在接收端检查可用性。协议定义见 [host-protocol.md](host-protocol.md)。

✅ 完整支持　⚠️ 部分支持　❌ 不支持。单条会话还可以在打开时降低能力（例如云端会话不能接收附件）。

| 能力 | Codex | Claude Code 插件 | Claude Code（Co² 内置后备） | DeepSeek Harness 插件 |
| --- | --- | --- | --- | --- |
| 列出可分享的会话（`sessions.list`） · 必需 | ✅ | ✅ 仅插件所在的运行会话；最近会话目录由 Co² 内置提供 | ✅ 最近会话分页；待打开的 Desktop 会话需先在原生应用中打开 | ✅ 仅当前 Desktop 已加载的顶层会话；历史会话先在原生应用打开 |
| 导入并打开独立会话（`sessions.import`） | ✅ 本机内置接收插件，通过官方 Desktop CLI 导入并核对历史 | ❌ | ⚠️ 本机接收插件仅新建独立项目，需兼容的本地记录格式和 Claude Desktop 的 Code 模式 | ✅ 本机插件保存并核对原生会话，需已连接的 Desktop 客户端定位会话 |
| 读取提问与回答正文（`read.messages`） · 必需 | ✅ | ✅ | ✅ | ✅ |
| 区分过程文字与最终回答（`read.phases`） | ✅ | ❌ | ❌ | ❌ |
| 命令执行及输出（`read.commands`） | ✅ | ✅ | ✅ | ⚠️ 已记录的命令输出；不读取输出溢出文件 |
| 工具调用及结果（`read.tools`） | ⚠️ 工具结果取决于原生读回 | ✅ | ✅ | ⚠️ 已记录的文字结果，不展开子 Agent 内容或专用卡片 |
| 文件改动对比（`read.diffs`） | ✅ | ❌ | ❌ | ⚠️ 仅文件工具记录的实际修改元数据 |
| 执行计划（`read.plans`） | ✅ | ❌ | ❌ | ✅ |
| 会话中的图片（`read.images`） | ⚠️ 桌面桥读取本机图片和可确认的引用 | ⚠️ 原生提问中的内嵌 PNG/JPEG/WebP（每张最多 8 MiB）及访客上传的图片 | ⚠️ 原生提问中的内嵌 PNG/JPEG/WebP（每张最多 8 MiB）及访客上传的图片 | ⚠️ 仅所分享会话中已记录的图片附件 |
| 会话中引用的文件（`read.files`） | ⚠️ 桌面桥依赖原件链接或可验证的附件记录 | ⚠️ 仅访客上传的文件 | ⚠️ 仅访客上传的文件 | ⚠️ 仅所分享会话中已记录的文件附件 |
| 预览引用的项目代码和配置（`read.source`） | ⚠️ 本地项目，仅已授权浏览器 | ❌ | ❌ | ❌ |
| 显示会话内的交互图表（`read.visual`） | ⚠️ 本会话的标准 HTML 可视化 | ❌ | ❌ | ❌ |
| 回合用时（`read.turn-timing`） | ✅ | ❌ | ❌ | ✅ |
| 标注只读到了部分历史（`read.history-truncation`） | ✅ | ✅ | ✅ | ✅ |
| 投递文字消息（`deliver.text`） · 必需 | ✅ | ✅ | ✅ | ✅ |
| 投递访客附件（`deliver.attachments`） | ✅ 仅本机会话 | ✅ | ✅ | ⚠️ 本地附件；图片受当前模型能力限制 |
| 按消息 ID 准确署名（`deliver.author-binding`） | ⚠️ 原生记录提供投递 ID 时按 ID 署名 | ✅ | ✅ | ✅ |
| 叫醒空闲会话（`deliver.wake-idle`） | ✅ | ✅ | ✅ | ✅ |
| 写入前再确认一次授权（`deliver.confirm`） | ✅ | ✅ | ✅ | ✅ |
| 回答留在本会话（`deliver.in-place-reply`） | ✅ | ✅ 钩子拒绝转发 | ⚠️ 靠消息内说明约束模型 | ⚠️ 投递到原会话，不能约束任意第三方工具的转发 |
| 上报等待工具审批（`control.approval-pending`） | ✅ 仅显示有待审批，不含内容 | ⚠️ 优先读取原生等待原因，旧记录依赖审批标记时序 | ❌ | ✅ |
| 投递的消息不能替分享者批准操作（`control.peer-cannot-approve`） | ✅ | ✅ | ✅ | ✅ |
| 会话关闭时主动通知（`lifecycle.closed-notice`） | ✅ | ✅ | ✅ | ✅ |
