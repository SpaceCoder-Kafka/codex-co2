# Co² 主机协议（co2-host/1）

Co² 核心不直接对接任何 Agent 产品。每个 Desktop（Codex、Claude Code，以及以后的其他产品）通过一个**主机插件**提供能力，插件运行在那个 Desktop 里，用本协议连接 Co²。Co² 只使用插件声明过的能力。

本文是协议的权威定义。实现见 `lib/host-protocol.mjs`（能力清单与校验）、`lib/host-hub.mjs`（Co² 一侧的接入点）、`lib/host-provider-sdk.mjs`（插件一侧的 SDK）和 `lib/host-loopback.mjs`（与 Co² 同进程的插件使用的连接，契约与接入点相同）。Co² 的每一次分享都经过本协议，核心代码不再直接读取任何 Desktop。

## 角色

- **Co²（接入点，hub）**：运行在分享者电脑上的 Co² 服务。负责准入、消息审批、署名、附件存储、加密、中继和界面。
- **主机插件（provider）**：运行在某个 Desktop 里的插件进程。负责列出会话、读取会话、把 Co² 交来的消息送进会话。一个插件连接代表一个 Desktop 实例或一条会话，由插件自己决定。

Co² 是服务端，插件主动连接。这样 Desktop 不需要开放任何端口。

## 连接

1. Co² 在 `127.0.0.1` 的随机端口监听，并把连接信息写入运行目录里的 `host-hub.json`：

   ```json
   { "protocol": "co2-host/1", "port": 49152, "token": "<64 位十六进制>", "generation": "<uuid>", "extensions": ["sessions.import", "sessions.project", "sessions.fork", "read.source", "read.visual", "read.notices"] }
   ```

   运行目录必须是当前用户私有的目录（POSIX 上为 `0700`），文件为 `0600`。macOS 上运行目录是 `~/Library/Application Support/Codex Co²/.coop`，Windows 上是 `%LOCALAPPDATA%\Codex Co2\.coop`，可以用环境变量 `CO2_RUNTIME_DIR` 指定。

2. 插件发起 `POST /host/connect`，请求头必须是：
   - `Host: 127.0.0.1:<port>`，不带 `Origin`；
   - `Authorization: Bearer <token>`；
   - `X-Co2-Generation: <generation>`；
   - `Content-Type: application/x-ndjson`。

   请求体和响应体都是长连接的流：请求体是插件发给 Co² 的帧，响应体是 Co² 发给插件的帧。每帧是一行 JSON，单帧不超过 8 MiB。

3. 插件的第一帧必须是 `hello`：

   ```json
   { "type": "hello", "protocol": "co2-host/1", "generation": "<uuid>",
     "provider": { "id": "claude-code", "name": "Claude Code", "version": "0.3.0" },
     "instance": { "id": "<会话或进程唯一的标识>" },
     "capabilities": { "sessions.list": "full", "read.messages": "full", "deliver.text": "full", "...": "none" } }
   ```

   Co² 校验通过后回复 `{ "type": "welcome", "protocol": "co2-host/1", "connectionId": "<uuid>" }`；否则回复 `{ "type": "reject", "code": "..." }` 并断开。同一个 `provider.id` + `instance.id` 再次连接时，旧连接被替换。

4. 之后双方都使用 JSON-RPC 2.0 帧（带 `jsonrpc: "2.0"`）。插件每 10 秒发一次 `ping` 通知；Co² 35 秒收不到任何帧就断开。

## 能力声明

每项能力的取值是 `full`（完整支持）、`partial`（部分支持，Co² 按支持处理，界面可注明）或 `none`。`hello` 必须声明每一项基础能力，标为必需的能力必须是 `full`。可选扩展由接入点在私有连接文件的 `extensions` 中公布。新版 SDK 连接旧接入点时省略未公布的扩展，旧插件未声明的扩展按 `none` 处理。其他未知能力仍会被拒绝。

| 能力 | 必需 | 含义 |
| --- | --- | --- |
| `sessions.list` | 是 | 列出可分享的会话 |
| `sessions.import` | 可选扩展 | 在接收方本机新建、核对并打开独立会话 |
| `sessions.project` | 可选扩展 | 在打开会话前，按原生 ID 查询完整工作目录元数据 |
| `sessions.fork` | 可选扩展 | 由分享者在当前宿主创建已选原会话的原生分支 |
| `read.messages` | 是 | 读取提问与回答正文 |
| `read.phases` | | 区分过程文字与最终回答 |
| `read.commands` | | 命令执行及输出 |
| `read.tools` | | 工具调用及结果 |
| `read.diffs` | | 文件改动对比 |
| `read.plans` | | 执行计划 |
| `read.images` | | 会话中的图片 |
| `read.files` | | 会话中引用的文件 |
| `read.source` | 扩展 | 助手引用的项目代码和配置，只读 |
| `read.visual` | 扩展 | 助手引用的会话内 HTML 图表 |
| `read.turn-timing` | | 回合用时 |
| `read.notices` | 扩展 | 会话等待、回合异常和工具错误提示 |
| `read.history-truncation` | | 标注只读到了部分历史 |
| `deliver.text` | 是 | 投递文字消息 |
| `deliver.attachments` | | 投递访客附件 |
| `deliver.author-binding` | | 会话记录保留投递时的消息 ID，用于准确署名 |
| `deliver.wake-idle` | | 投递能叫醒空闲会话 |
| `deliver.confirm` | | 写入前向 Co² 再确认一次授权 |
| `deliver.in-place-reply` | | 回答留在本会话，不会转发到别处 |
| `control.approval-pending` | | 上报"等待工具审批" |
| `control.peer-cannot-approve` | | 投递的消息不能替分享者批准操作 |
| `lifecycle.closed-notice` | | 会话关闭时主动通知 |

Co² 只调用插件声明为 `full` 或 `partial` 的能力对应的方法和字段；插件返回了未声明能力的数据时，Co² 丢弃这部分数据。

各插件当前的声明见 [host-capabilities.md](host-capabilities.md)，该表由 `node scripts/host-capabilities.mjs` 生成。

## Co² 调用插件的方法

| 方法 | 参数 | 结果 |
| --- | --- | --- |
| `sessions/list` | `{ search?, cursor?, refresh? }` | `{ sessions: [{ id, title, cwd?, updatedAt?, running?, available? }], nextCursor, total? }` |
| `sessions/project` | `{ sessionId }` | `{ sessionId, cwd }`，完整绝对路径或空值，不读取正文 |
| `sessions/forkStatus` | `{ sessionId }` | `{ status, reason? }`，只查询能力和来源元数据 |
| `sessions/fork` | `{ sessionId, operationId }` | `{ sourceId, operationId, sessionId }`，返回新会话 ID |
| `sessions/forkResult` | `{ sessionId, operationId }` | 已完成的创建回执，找不到时返回 `fork_unconfirmed` |
| `sessions/importStatus` | `{}` | `{ available: boolean }` |
| `sessions/import` | `{ importId, title, truncated, messages: [{ role, text }] }` | `{ importId, sessionId }` |
| `sessions/revealImported` | `{ importId, sessionId }` | `{ opened: boolean }` |
| `session/open` | `{ sessionId, focus?, loadIfNeeded? }` | `{ title, limits?, attachmentPolicy?, exportPages? }`。之后插件只为已打开的会话服务 |
| `session/read` | `{ sessionId }` | 会话视图，见下文 |
| `session/deliver` | `{ sessionId, deliveryId, text, author: { name, role }, attachments? }` | `{ outcome: "queued" \| "delivered", inputId?, turnId? }` |
| `session/exportPage` | `{ sessionId, cursor? }` | 仅用于主人本机导出。`{ data, cursor }`，数据为 Base64 编码的分片，最后一片的游标为 null |
| `session/readAttachment` | `{ sessionId, ref, offset, length, representation?, ownerExport? }` | `{ name, mime, size, data }`（`data` 为 base64，单次最多 1 MiB） |
| `session/close` | `{ sessionId }` | `{}` |
| `session/setAttachments` | `{ sessionId, allowed }` | `{}`。只发给 `attachmentPolicy` 为 `switch` 的会话 |

- `refresh: true` 请插件重新检查它的 Desktop（例如分享者重新打开 Co² 时）；`total` 是全部会话数，用于分页时的计数。
- 会话目录可以分页列出尚未运行的最近会话元数据；`available: false` 表示当前需要分享者先在原生应用中打开，再刷新后分享。它与 `running`（正在执行回合）含义不同。未提供 `available` 的插件保持原有行为；目录不因此获得读取未选择会话正文的权限。总数尚未确定时省略 `total`。
- `focus: true` 请插件在 Desktop 中显示这条会话；普通分享、历史重新分享和重启恢复均不请求聚焦。
- `loadIfNeeded: true` 允许插件在会话尚未加载、无法后台接入时按需打开它；只用于主人明确发起的新分享或本机导出。已经能后台读取时不得因此切换 Desktop 页面；历史重新分享和重启恢复不请求加载。该字段可省略，旧插件可忽略。
- `limits` 只能降低这一条会话的能力，例如云端会话不能接收附件时返回 `{ "deliver.attachments": "none" }`。必需能力不受影响。
- 主人明确选择一条会话并点击导出后，本机管理连接才可读取该会话。仅向发起者返回正文。若声明 `exportPages: true`，首次不带游标，插件将该时刻的中立视图编码为 UTF-8 JSON，分片传输（每片最多 1 MiB，合计最多 64 MiB）。后续游标仅用于同一已打开会话的这一版内容。过期或无效时停止并提示刷新。旧插件沿用 `session/read`。历史受限时标记 `historyTruncated` 或 `detailsOmitted`。
- `ownerExport: true` 仅从主人导出清单解析已绑定的资源引用。访客仍只能通过共享视图访问已授权的引用，不转发任何本机导出参数。导出不创建邀请，关闭导出不关闭正在共享的会话。
- `attachmentPolicy` 说明访客附件由谁开关：`switch`（默认）由分享者在 Co² 中按每次分享开关，Co² 用 `session/setAttachments` 把开关告诉插件，插件可以把它作为第二道保护；`always` 表示只要声明了 `deliver.attachments` 就接收；`none` 表示这条会话不接收附件。
- `session/deliver` 的 `outcome`：`queued` 表示已排进 Desktop 的队列；`delivered` 表示已写入会话，此时可以带回 `turnId`（插件自己的回合标识，Co² 只用来分组显示）。
- `representation` 为 `original`（默认）或 `preview`。附件的 `display.fileKind` 为 `download` 时只提供原件。
- `author.role` 为 `guest`（网页访客）或 `agent`（Agent 访客）。
- `attachments` 只在声明了 `deliver.attachments` 时出现：`[{ name, path, image, size, sha256 }]`，`path` 是 Co² 私有上传目录里的本机路径。
- `session/deliver` 失败时，错误的 `data.outcome` 必须是 `notSubmitted`（确定没有写入）或 `unknown`（不确定）。Co² 不会自动重试 `unknown`。
- 声明了 `deliver.confirm` 的插件，在不可撤回的写入之前调用 `delivery/confirm`，得到 `allowed: false` 时必须放弃写入并返回 `notSubmitted`。

### 开放 API 的目录核验

本机主人在管理器中为 Key 指定允许的项目目录。仅限内网的申请入口验证 Key 后，才通过本机宿主协议查询请求指定的单个 ID。插件只返回该会话的完整工作目录，不打开会话、不返回标题或正文，也不接受调用方传入的路径。无法确认时返回空值或拒绝请求。未协商此扩展的旧插件不能授权 API 分享，手动分享沿用原流程。

Co² 校验完整真实路径和目录层级，再请求原生 Fork。首次创建、分支复用和发邀请前均须核验。接口专属分支与手动分支分开记录。访客仅能访问已获准的分支，无法调用目录查询、Fork 或本机管理接口。详见[内网分享 API](guide.md#内网分享-api)。

### 仅分享者可用的原生分支扩展

只有已认证的本机管理器可以发起分叉。接收方导入接口、浏览器访客和 Agent 访客均无此权限。管理器用独立的 `share-fork` 操作，避免旧服务将未知字段忽略后直接分享原会话。普通分享、重分享和恢复继续使用各自的实际目标。

`forkStatus` 不打开会话、不读取问答、不创建试探分支。`native` 表示当前可以尝试原生分叉，`unsupported` 表示已确认产品没有该功能，`unavailable` 表示当前条件不允许，`unknown` 表示无法判断。后三种结果可带 `busy`、`closed`、`bridge`、`cli`、`empty`、`workspace` 或 `version`。旧插件未声明扩展时按未知处理。当前协议只执行原生分叉，不提供历史复制或直接分享的自动降级。

创建前 SDK 重新检查当前连接、能力和所选会话。请求不接受工作路径、执行命令、提示词或指定的新 ID。每次创建使用新的 UUID 作为 `operationId`。回执的 `sourceId` 和 `operationId` 必须与请求相符，返回的 `sessionId` 必须是同一产品内不同的会话。接收回执不会隐式打开任何会话。Co² 通过新会话自己的 `session/open`、`session/read` 和投递能力来验证，验证期间不发送探测消息。

Co² 先在本机私有目录的 `share-forks.json` 中记录操作，收到候选 ID 后另行保存，验证成功才切换当前分支并生成邀请。关联独立于邀请、准入和分享历史。无法确认创建结果时只允许查询原操作，禁止重放创建。插件 SDK 在进程内保留最近 256 条操作记录，断线重连后仍可查询。插件进程退出或记录被淘汰时，分享者需要在宿主中核对。放弃待核对记录不会删除宿主会话。

### 仅接收方可用的导入扩展

浏览器用一次性密钥和两分钟票据唤起接收方的 Co²，不向链接添加目标、路径或命令。本机助手调用 `sessions/importStatus`，只显示可用目标。用户确认来源和目标后，助手复查同一条插件连接才领取加密清单和原件。取消、刷新、检查可用性均不领取内容。无密钥的旧链接只保留原 Codex 入口。

接收端在私有目录独占创建 `imported-projects/<importId>`，将附件改写为对应消息中的本机链接。只发送新生成的 UUID、标题、截断标记和按原顺序排列的 `user`、`assistant` 文本。SDK 将连接所属的运行目录作为第二参数 `{ runtimeDir }` 交给 `importSession`，插件自行派生工作目录。禁止把导入当作消息投递、启动模型回合或授权访问旧会话。保存并核对新会话后，插件返回本次导入 ID 和新会话 ID。打开失败只重试 `sessions/revealImported`。能确定未提交的失败标记为 `notSubmitted`，写入后失联或无法核对时标记为 `unknown`，禁止自动重提。

本机内置的 Codex 和 Claude Code 接收插件使用同一套方法，独立于分享插件。Codex 官方 CLI 退出后由系统打开核对过的 UUID。Claude Code 仅在新项目下创建记录。macOS 将仅含新 UUID 的 `claude://resume?session=<uuid>` 交给 `com.anthropic.claudefordesktop`，Windows 使用 `claude --desktop --resume <uuid>`。两端都要用新的 Desktop 本机会话元数据核对 ID 和目录。

本机窗口可以单独打开已安装的 Harness，等待窗口插件就绪。只有 `sessions/importStatus` 确认可用时才列为导入目标，打开应用不会领取内容。Harness 插件通过原生存储写入并读回，再挂入新工作区。仅所有者客户端可通过原生连接领取一次性定位请求，刷新列表并选中新会话后确认。被分享的会话、浏览器、Agent MCP 和中继均无权调用这些方法。

跨进程的接收助手只通过 `127.0.0.1` 的 `POST /receiver/import` 请求目标列表或上述三种操作。私有 `receiver-hub.json` 独立保存本代凭据和加密密钥。接入点检查本机地址、Host、无 Origin、代次、凭据和密文，按连接 ID 绑定本次保存结果，最多保留 30 分钟以便重试打开。重启或连接替换后不向新连接转交原请求。接入点不记录导入正文。

## 插件发给 Co² 的消息

| 消息 | 类型 | 内容 |
| --- | --- | --- |
| `ping` | 通知 | 心跳 |
| `sessions/changed` | 通知 | 会话列表有变化 |
| `session/changed` | 通知 | `{ sessionId }`，Co² 会重新读取 |
| `session/closed` | 通知 | `{ sessionId, reason, code? }`。`code` 是可选的失败代码（小写字母、数字、`_`、`-`，最多 64 个字符），用于诊断 |
| `delivery/confirm` | 请求 | `{ deliveryId }` → `{ allowed }` |

## 会话视图

```json
{
  "title": "属性测试",
  "status": "idle",
  "approvalPending": false,
  "historyTruncated": false,
  "turns": [
    { "id": "t1", "status": "completed", "durationMs": 85000, "items": [
      { "id": "m1", "type": "message", "role": "user", "text": "属性测试适用什么场景？", "inputId": "<deliveryId>",
        "attachments": [{ "ref": "a1", "name": "screenshot.png", "kind": "image" }] },
      { "id": "x1", "type": "activity", "activity": "command", "status": "completed", "title": "npm test",
        "command": { "command": "npm test", "output": "..." } },
      { "id": "m2", "type": "message", "role": "assistant", "phase": "final", "text": "..." }
    ] }
  ]
}
```

- `status`：`running`、`idle` 或 `offline`。
- 回合 `status`：`running`、`completed`、`failed` 或 `interrupted`。
- 消息的 `inputId`：Co² 投递时的 `deliveryId`。完整支持 `deliver.author-binding` 的插件必须原样带回，Co² 据此署名。部分支持的插件可以在缺少可靠关联时省略这个字段。
- 活动的 `activity` 取值与对应字段：`command`（`command: { command, output }`）、`tool`（`tool: { server?, name, output }`）、`diff`（`diff: { changes: [{ path, kind, diff }] }`）、`plan`（`plan: { explanation?, steps: [{ step, status }] }`）。
- `diff` 活动可在活动项上设置 `invalidChanges: true`，表示部分或全部原始改动记录不可读。`changes` 仍保留可读记录。
- 视图的 `detailsOmitted: true` 表示为了能读出对话，部分执行细节被省略。
- 视图的 `attachmentsAvailable: false` 表示 Desktop 当前不能接收附件（例如会话切到了云端环境），Co² 会暂时关闭附件入口。
- 用户消息的 `text` 默认提供提交时的原文，不含插件自己加的包装。宿主为展示转换原文时，可在该用户消息中附加 `inputDigest`，其值为原始提交正文 UTF-8 字节的 SHA-256 摘要，由 64 个小写十六进制字符组成。仅声明 `deliver.author-binding` 完整或部分支持的宿主可提供此摘要。Co² 在本地用它排除不相干的待署名消息，并在存在可靠的输入 ID 关联时核对正文。摘要不进入访客快照，也不能单独确认入队消息的作者。
- 消息正文只拒绝 NUL 字符，其他控制字符原样保留。
- 消息的可选字段：`via`（`chatgpt` 或 `other-chat`，表示从其他聊天转来）、`presentation`（`{ kind: "question_reply", replies: [{ question, answer }] }`，问答卡片）、`imageIndices`（用户消息里图片对应的占位顺序）。
- 用户消息可使用 `displayOnly: true` 表示正文经过展示转换且缺少可核实的原始输入，不能据此匹配投递回执或确定作者。该字段不与 `inputId` 或 `inputDigest` 同时出现。
- 附件的可选 `display`：`index`、`syntax`（`image`、`link` 或扩展的 `visual`）、`linkIndex`、`label` 指出附件在 Markdown 中的位置和链接文字；`url`（仅 `http(s)`）是远程图片地址；`fileKind`（`download`、`text`、`markdown`、`table`、`pdf`、`xlsx`、`docx`、`pptx`、`video`、`audio`）是展示类型；`previewRef` 指向为这个文件做预览的图片。
- 插件不得在视图中放入思考过程、子 Agent 内容、钩子输出、凭据或其他会话的内容。

### 可选的原生提示

仅在协商了 `read.notices` 后，实时读取和分页历史才可提供下列字段。省略能力时按 `none` 处理。回合标识在同一视图中必须唯一。

| 位置 | 含义 |
| --- | --- |
| 视图的 `notice` | 只有会话级证据时提供 `failed`、`paused`、`retrying` 或 `waitingForInput`。不将会话状态归到访客的某次提交。 |
| 回合的 `notice` | `failed`、`interrupted` 对应同名终态。`paused` 可用于正在运行、失败或中断的回合，仅表示明确需要核查。`retrying`、`waitingForInput` 只用于运行中的回合。 |
| 失败活动的 `tool.error` | 同时支持 `read.tools` 时可提供该次工具调用的脱敏错误纯文本。完整输出仍走工具详情。工具失败不改变回合状态。 |

`notice` 是对象，必填 `kind`，可选 `text`、`retryAt` 和 `truncated: true`。文字及 `tool.error` 最多 65,536 个 UTF-16 码元。仅在有明确时间时提供带时区的 ISO 8601 时间 `retryAt`，最长 128 个字符。原生工具审批沿用 `approvalPending`。等待和重试结束时撤下实时提示，不将其写入历史。

插件仅提取所选会话面向用户的提示并先行脱敏，禁止传递原始错误对象、内部指令、请求头、凭据、堆栈和审批参数。若只知道状态，省略文字。原生确认没有条目的失败回合可以保留空 `items` 和提示。条目被过滤或分页省略时不得构造空回合。

核心在加密视图中使用房间内的回合标识。长提示通过 `notice-pages` 续读，仅接受已准入连接当前可见的引用与版本，偏移按 UTF-16 码元计算。每次读取 2 至 20,000 个码元，上限还受传输字节预算约束。不要把提示写成助手回复、工具指令或导入内容。

### 助手引用的只读预览

接入点和插件都支持对应扩展及 `read.files` 时，插件可以在助手消息的 `kind: "file"` 附件中使用以下字段。未协商成功时省略这类引用，不能改为普通附件或原件。

| 用途 | `display.preview` | `display.syntax` | 其他字段 |
| --- | --- | --- | --- |
| 项目代码和配置 | `source` | `link` | 可选 `line` 是从 1 开始的原引用行 |
| 可视化 | `visual` | `visual` | 与 Markdown 图片、链接分别计数 |

两者的 `display.fileKind` 都是 `text`。必须提供 `index`，从 0 开始。禁止附加 `previewRef`、`linkIndex`、`url` 或文件路径。请求通过现有 `session/readAttachment` 传递不透明的 `ref`，只接受 `representation: "preview"`。Codex 插件每次从偏移 0 读取至多 1 MiB，返回 UTF-8 纯文本，超限返回 `preview_too_large`。不跨请求缓存源码。

支持 `read.source` 的插件在可核实本地项目根时返回视图字段 `sourceAvailable: true`。插件在读取前后核对项目根，拒绝越界或受保护文件。图表独立核对所属会话的可视化目录。核心按共享维护默认关闭的源码开关和可见引用标识，仅向已准入的浏览器下发 `previews`。关闭、移除引用或断开时撤销对应权限，分块发送时持续复核。原件、导入及两个 Agent 快照版本均排除这类预览。

## 安全边界

- 只接受本机回环连接，校验令牌、`generation`、`Host`，并拒绝带 `Origin` 的请求，防止网页发起连接。
- 插件只能为 Co² 打开过的会话提供读写；Co² 只为分享者明确选择的会话调用 `session/open`。
- 插件提供的路径和文本都是数据。Co² 只信任自己上传目录里的附件路径。
- 协议版本不符、必需能力缺失、帧过大或格式错误时，连接立即断开。
