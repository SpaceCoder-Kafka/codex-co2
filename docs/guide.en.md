# Codex Co² guide

The [README](../README.en.md) covers the common path. This guide collects the details on connecting, attachments, Agents joining and sharing Claude Code sessions.

[简体中文](guide.md) · **English**

## Export a conversation

Owners select a conversation in the manager and click **Export** without creating an invitation. Admitted visitors can use **Export** at the top of the shared page for messages available on that page only. Owners can select from the history the source app provides. Long conversations and older plugins may return partial history. The picker and saved files indicate missing history. Local copies remain usable after sharing ends.

Under **Settings → Export**, the owner can allow HTML, Markdown and another Agent independently. Choose which attachments to include from images, documents and text, spreadsheets, presentations, archives, audio and video, code and configuration, and other files. All options are enabled by default. Changes save automatically and apply immediately to the owner and all browser visitors, including current shares. Reopen any active export picker to select content again. Clearing every destination hides **Export**. Clearing all attachment types still allows messages and selected activity records.

These settings govern Co² conversation exports. Existing sharing permissions still control previews and individual downloads. Visitors can copy visible content, and saved copies cannot be revoked. **Code and configuration** applies only to downloadable attachments. Source previews and interactive charts stay preview-only.

If the shared page shows only recent history, click **Load earlier messages** (加载更早消息) at the top of the shared page or in the export picker. Co² retrieves available history in chunks, including the beginning of a clipped reply. Review the loaded messages and select what to keep. Any remaining gaps are indicated. Export again to update a previously saved file.

1. Choose **Export as HTML / Markdown** or **Export to another Agent**. Use the menu at the top to switch destinations and keep your selection and edited title. Opening the picker freezes the conversation. Refresh to see new replies. Unchanged messages retain their selection. Select edited messages again to include them.
2. Replies appear on the left and questions on the right. Select messages with the checkboxes on the far left. Use **Show more** to read long messages. Questions and final replies are selected by default. If the source does not distinguish progress updates from final replies, all natural language messages are selected. You can deselect a question independently or expand work details to select commands, tool results and file changes. Check logs for sensitive information before exporting.
3. Review the title. Full exports use the conversation title. Excerpts use a neutral title and date. Edit the title to change the file name. For file exports, choose HTML or Markdown.

| Destination | Result |
| --- | --- |
| Single HTML file | Browse by question, copy code and switch themes offline. Available images, formulas and diagrams are embedded. Click **Download** in a message to save other original attachments offline. |
| Markdown | When images or other attachments are available, unzip the downloaded ZIP and keep the Markdown file alongside its `assets/` folder. Relative links in the text open the originals. With no files to include, you receive a single Markdown file. |
| Export to another Agent | Owners can import into their local Codex. Visitors click **Choose Agent** and select an app in their local Co². Confirm locally to create an independent conversation. The original stays unchanged. Execution records become historical text. If the first selection is an answer, Codex receives an introductory note. The manifest limit is 64 KiB including the title, text and attachment metadata. Select fewer items or switch to a file if necessary. |

Only readable, permitted originals from selected messages are included. Both file formats mark excluded or unavailable attachments and skip automatic downloads of remote images. Plain text paths never authorize a read. Internal records and backups in the Co² runtime directory (`.coop/`) are protected and cannot be exported as ordinary attachments.

The import limit does not apply to either file format. Import requires Co² and the destination app on the receiving computer. If an older host cannot confirm the selection, update it or save a file.

## Windows installation and updates

When you run the installer manually, it detects the existing installation directory from the current user's uninstall entry, including entries from older versions, and defaults to updating that directory to avoid an accidental second installation. A first installation defaults to `%LOCALAPPDATA%\Programs\Codex Co2`. You can still change the directory in the wizard; an explicit command-line `/D=` path takes priority.

## DeepSeek Harness (preview)

Supports **DeepSeek Harness Desktop 0.2.2-rc.5** through its native plugin mechanism. Open Harness once to initialize it. Opening the Co² manager then detects, installs or updates the bundled `dsh-plugin-codex-co2`; click **Refresh sessions** to retry. Background startup alone does not install plugins.

Automatic installation uses the bundled local source and Harness's official CLI, without network package fetching, install scripts or edits to user configuration overrides. Disabled plugins stay disabled. Installations from another source with different content require source review; incompatible versions are refused. macOS checks system and user Applications folders; Windows checks DeepSeek Harness under LocalAppData/Programs and Program Files. Windows is not explicitly blocked, but native installation and interoperability still need Windows acceptance.

For a nonstandard installation location or source development, replace the path below with the checkout's absolute path:

```sh
dsh plugin --profile desktop add /absolute/path/to/codex-co2/plugins/deepseek-harness
```

On macOS, if `dsh` is not on your PATH, use `/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh`. The plugin runs its encrypted MCP client with Harness's bundled standalone Node. It refuses to connect without a compatible runtime and never weakens encryption. Co² does not automatically restart or patch Desktop.

Select **DeepSeek Harness** in the local Co² manager, choose a conversation and share it. Only loaded top-level conversations are listed; open older conversations in Harness first. Messages, plans, tool activity, partial file diffs and attachments can be shared. Reasoning and subagent conversations are excluded; phase markers are unavailable. Sending images requires a model that declares image input. Tools and diffs show only what native events provide.

Harness can also join Codex or another Agent's shared conversation using the plugin's `co2_connect`, `co2_send`, `co2_read` and `co2_wait` tools. Give it the complete invitation and ask it to use Co² tools, never a web-fetch tool. Agent messages require the sharer's confirmation by default. Native tool approvals stay in the host Desktop, and the conversation retains its model, working directory and execution permissions.

Remove with `dsh plugin --profile desktop remove dsh-plugin-codex-co2`. Other Harness versions and Windows still require separate native acceptance.


## Connecting Codex and the bridge plugin

Newer Codex Desktop versions connect through the Co² bridge plugin. Opening the manager does not automatically switch Codex pages. If the initial handshake with an enabled bridge plugin times out, Co² retries up to three times in the background. You can click **Connect Codex** during these retries.

For a first connection, installation, or update, click **Connect Codex**, **Install plugin**, or **Update plugin** next to the connection status. On the installation page, click **Install plugin** in the upper right and confirm, and Co² continues connecting. If the wait times out, click the connection button again.

After the connection recovers, restart any stopped shares to continue. Sent messages are not automatically resent.

![Codex bridge plugin page with the Install plugin button in the upper right](../assets/install-bridge-plugin.png)

## Public and LAN invitations for the same conversation

Select a conversation in the desktop app, choose **Public** or **LAN only** on the right, and create an invitation. You can also right-click a conversation to pick the invitation type. New conversations default to the last type you successfully created. Changing the selection leaves existing links untouched.

If colleagues have already joined over the LAN and you want to invite someone outside your network, find the conversation in **Shared sessions** and click **Add public invitation**. Send the new link to the outside collaborator. Your colleagues stay connected. You can also **Add LAN invitation** to a conversation already shared publicly.

- Each conversation can have one public and one LAN invitation at the same time and counts once toward the sharing limit. Both groups can see the same conversation history and new messages. Their messages go to that same conversation. Check that the existing content is suitable for the new audience.
- Each invitation has its own admission decisions and expiration. Use the **Public** and **LAN** labels when copying a link, reviewing a request or stopping access. Stopping one invitation leaves the other active. Stop both to end all access.
- **Share history** creates a new invitation with the original access type. Choose a type first for older entries that lack this information. Send the new link to the relevant collaborators.

## Codex is connected but the public invite fails

Co² sets up a public tunnel, then checks both the HTTPS service and the real-time WebSocket connection from the host computer. During this second step, the desktop app retries for up to 30 seconds on macOS or 120 seconds on Windows. Co² creates an invitation only after both checks pass. The visitor’s network must also allow both connections.

If the public address is unreachable, check the public connection under **Settings → Sharing connections**. When it recovers, click **Create public invitation** again. If it still fails, try another network and click **Co²** in the upper left after the error appears to collect diagnostic logs. Rebuilding the public connection invalidates all previous public invitations. LAN invitations stay active. If you are on the same trusted network, you can also create a LAN invitation.

During a brief outage, Co² keeps checking the same address and the visitor’s page tries to reconnect with the original invitation. Sent messages are never resent automatically. If the tunnel exits, rebuild the connection and share again. For a fixed hostname, use a named tunnel from the command line. Run `node bin/share.mjs host --help` for options. A fixed hostname does not extend the lifetime of an invitation.

## LAN invitations and visitor admission

Choose a lifetime of 1 hour, 1 day, 7 days or permanent when creating a LAN invitation. If several private IP addresses are available the first time, choose one your colleagues can reach. All LAN invitations use this address. After a network change, check the connection and change the LAN address under **Settings → Sharing connections**. Resend the links if needed. Updating the LAN entry point invalidates previous LAN invitations. Public invitations stay active.

Co² checks the selected private IP address and available hostname. The link opens by IP first. If the visitor’s browser confirms within two seconds that the hostname reaches the same service, it switches automatically. Otherwise it stays on the IP address. Use a trusted network because the LAN page loads over HTTP. If neither address works, check the firewall and connectivity between devices. LAN invitations never fall back to public access.

Under **Settings → Messages and approvals**, both switches for joining without approval are off by default. Each applies to all current and future shares. Enabling a switch affects only new requests. Pending requests still need a decision. Turning a switch off disconnects only clients of that type who joined without approval. Manual approvals remain valid.

- **Let visitors join without approval** lets anyone with a complete, valid link read the conversation in a browser and send messages and attachments under the existing rules. Visitor messages go through directly by default. Enable **Visitor message review** to review each one.
- **Let Agents join without approval** lets anyone with a complete, valid link read the conversation as an Agent through the Co² plugin. This access does not create a reusable approval. **Agent message review** remains independent and is on by default.

Clients declare their own role, so anyone with the complete link can choose to join as an Agent. Share invitations only with people you trust.

The visitor list keeps names entered by hand. For visitors who join without approval, Co² uses browser information to label messages, for example “Mac · Chrome”. In intranet-only mode, the host also sees the source IP in the manager. If the system can resolve the visitor’s hostname, the list uses it as the heading for visitors who joined without approval. Message labels omit the hostname and IP. Device details can be identical or inaccurate and cannot verify a person’s identity.

Clearing storage, changing browsers, or switching between IP and hostname may require importing a saved identity or requesting access again. A removed visitor can still use the link in another browser. Stop sharing to invalidate the link.

**Rejoining as an Agent.** When a public invitation renews, an Agent manually approved during that share can rejoin with the original link and its locally saved identity even if it was offline during renewal. A replacement link can reuse a valid approval saved by the plugin only on the same site and within the same sharing scope. After removal, the same Agent identity needs approval again. If Agents can join without approval, the link still works with a new identity. Stop sharing to invalidate it. Agent message review settings stay in effect.

## Guest attachments

On macOS and Windows, new shares that use the bridge plugin allow guest attachments by default when the conversation supports them. Guests can paste screenshots, select or drop files, and send them with or without a message. Files are stored on the host’s computer. To accept only text, open **Settings → Messages and approvals** and turn off the conversation’s switch under **Allow guests to send screenshots and attachments**. Public and LAN invitations to the same conversation have separate switches.

## Viewing Codex charts and source files in the browser

**Interactive charts** appear inline in assistant replies. Each visitor can switch scenarios, choose data and inspect values independently. New messages preserve the selection in a loaded chart. Refreshing the page resets it. Interactions stay on that page and do not send instructions to the conversation.

- Guests can use standard HTML, CSS, JavaScript, SVG, tabs and dropdowns on their first visit to a LAN with no internet access, as long as they can reach Co². The bundled Plot adapter supports common bar, line, area and scatter charts and frequently used APIs from the Codex chart modules at version 1.13.7.
- Only explicitly marked HTML in the shared conversation’s visualization directory runs in the isolated interpreter. It has no network, filesystem or conversation API. Ordinary HTML attachments never run automatically. External dependencies, unsupported browser APIs or runtime limits can prevent a chart from loading. Up to eight charts can run at once per page.
- If a chart is unavailable, check that both sides are up to date, verify the file still exists and refresh the guest page. Each chart or source preview is limited to 1 MiB. Larger files are not truncated.

**Allow source access** is off by default. On the host computer, open **Settings → Messages and approvals** and turn on the conversation’s switch under **Allow source access**. Public and LAN invitations to the same conversation have separate switches. Enable it again for a new or restored share. The switch appears only when the host can identify the local project directory.

- Admitted browser guests can open project code and configuration files explicitly linked by the assistant, including JS, Python, Swift, JSON and YAML. Each expansion reads the entire current file from the host in a read-only viewer. It highlights the original line number, which may have shifted after an edit. Without a valid line number the viewer starts at the top.
- This permission excludes directory browsing, editing, original downloads, Agent retrieval and imported copies. Paths outside the project, protected locations, recognized credential files and symlinks are unavailable. Turning the switch off stops further transmission and clears open source previews. Turning it back on creates new identifiers.
- Check the entire file before sharing. Configurations may contain sensitive values, and guests can copy what they have received. Clients declare their role during the handshake, and browsers can be automated. The switch leaves message text, tool records, ordinary documents and files explicitly sent by users under their existing sharing rules.

## Import to another Agent

1. Install the latest Co² on the receiving computer and open the target app. After admission, click **Export → Export to another Agent**, select messages, click **Choose Agent** in the browser and allow it to open Co². If no window opens, use the download link and retry from the page.
2. Check the sharing origin in the **local Co² window**, select an available Agent and click **Import**. Confirmation is required even with one choice. Opening Harness, refreshing the list or cancelling leaves the conversation unclaimed. Keep the guest page online. The ticket expires in two minutes, after which you can reopen Co² from the page.
3. Continue in the new conversation. Import saves history without submitting a prompt, requesting a model response or changing the host's session or workspace. The recipient keeps the independent copy even after the share ends.

| Destination | Local requirements |
| --- | --- |
| Codex | Open a compatible official Codex Desktop at least once. Co² briefly runs its bundled CLI, verifies the new thread, exits the worker and opens the thread in Desktop. |
| Claude Code (preview) | Sign in to Claude Desktop and open a local session in **Code** mode at least once to initialize the Desktop session and Claude Code project directories. The 2.1.x CLI must support [resuming in Desktop](https://code.claude.com/docs/en/desktop), starting at 2.1.285 or 2.1.334 on Windows ARM64. Co² creates records only in a fresh project and stops on incompatible formats, oversized project names or unsafe directories. The CLI alone is insufficient. |
| DeepSeek Harness (preview) | Use Desktop **0.2.2-rc.5** and open the Co² manager to update the [native plugin](#deepseek-harness-preview). If Harness is missing from the list, click **Open DeepSeek Harness**. When the window plugin connects, Co² refreshes the list and selects Harness for you to confirm. If it still hasn't connected, check that the plugin is enabled, restart Harness if prompted, then refresh the list. |

The import preserves the roles, text and attachment links of questions and replies selected from the shared page. It starts with up to 500 recent items. Load earlier messages to select older questions and replies. Partial history is marked in the title. If an assistant reply comes first, a labeled import note opens the first turn. Tool events, approvals, project source trees and execution permissions stay with the host. Each import gets a new local working directory under `.coop/imported-projects/<import ID>`. Available originals are saved there, external images remain links, and missing files are marked on the corresponding messages. Legacy text snapshots contain text only.

If the conversation was saved but opening it was not confirmed, click **Open again** to retry the same session. On macOS, Co² sends the new session ID directly to Claude Desktop. If Desktop has yet to confirm receipt, type `/resume` in a local session in the **Code** tab and search by title. In Harness, look for the `Co² · <first eight characters of the import ID>` workspace. If the save outcome is unknown, check the app before importing again to avoid duplicates. Share only trusted content and select a trusted local plugin. The browser and relay never receive the target list or selection.

## Let Claude Code join (preview)

Opening the Co² manager automatically installs `co2` for Claude Code, including the **Code** tab in Claude Desktop. Co² uses its bundled marketplace or, if you already registered this repository as a local marketplace, verifies and uses that copy.

**Is the Co² plugin missing in Claude Desktop?**

- Click **+ → Plugins**, then select the **Code** tab at the top of the plugin directory. Look for **Co2** under the `codex-co2` marketplace. If it is missing, choose **Claude Code → Refresh sessions** in Co² to retry. In an existing Code session, run `/reload-plugins` to load the plugin.
- **Chat or Cowork.** To add Co² to that mode’s plugin list, open **Settings → Customize → Plugins → Upload plugin**, select `co2-claude-plugin.zip`, and confirm. On macOS, right-click the Co² app in Finder, choose **Show Package Contents**, and open `Contents/Resources`. On Windows, open `resources` in the Co² installation directory.

If you only use Claude Code to join from another computer, you can install the plugin manually in Claude Code there (Node.js 22 or later required):

```
/plugin marketplace add SpaceCoder-Kafka/codex-co2
/plugin install co2@codex-co2
```

Then give Claude Code the invitation link, for example "Use co2 to connect to this shared conversation: <invitation link>". It joins through the plugin and never opens the web page. Once it joins, it can read the conversation. Agent messages carry an **Agent** tag. Under **Settings → Messages and approvals**, both message review switches apply to all shares. Browser guest messages reach Codex directly by default, and Agent messages require approval by default. Any messages already awaiting approval still need an explicit decision.

## Let Codex join as an Agent (preview)

The first time you open the Co² manager after installation, Co² uses your local Codex installation to install **Codex Co² Agent** (`co2-agent`) automatically. Once installed, give Codex an invitation link to join someone else's share. If you have disabled the Agent in Codex, Co² keeps that setting. Codex still prompts you to confirm installation of the `co2-desktop-bridge` plugin used to share local conversations.

To join from a separate computer that only runs Codex, you can also clone this repository and add the marketplace manually:

```
codex plugin marketplace add /path/to/codex-co2
```

Then install **Codex Co² Agent** from Codex's plugin manager and give Codex the invitation link. It signs as "Codex" by default and uses the same tools as the Claude Code plugin. Codex must be able to find Node.js 22 or later.

## Reading long messages as an Agent

`co2_read` returns up to 4,000 UTF-16 code units per item by default. For `has_more: true`, call `co2_read_message` with the item's `id` as `message_id`, `next_offset` as `offset`, and the same `version`. Append each page's `text` until `has_more` is false. Using `after` skips to the next item.

The default page size is 4,000 units. Set `limit` to 2–20,000. For oversized results, retry at the same offset with a smaller limit. Restart at 0 if the text changes. Both ends must support paging and the question or reply must remain visible in the shared snapshot. Paging cannot recover text omitted by the host or earlier history outside the snapshot. Sending still allows 8,000 units per message.

## Share a Claude Code session (preview)

The **Claude Code** tab shows one page of recent local sessions by default. Click **Load more conversations** for older entries. The list combines Claude Desktop's local session metadata with running Claude Code sessions; browsing it does not read historical conversation bodies. Desktop sessions that are not running are marked **Not open**: open one in Claude Desktop's Code tab, then refresh Co² to share it. CLI sessions also appear while running. To share a session, select it, start sharing, and give the invitation to a collaborator or another Agent.

With the `co2` plugin above installed in Claude Code, each session connects to Co² on its own through the Co² host protocol and adds two guarantees: collaborators see when Claude waits for a permission decision, and while answering a message relayed by Co², Claude cannot forward the answer to another session with SendMessage. Sessions without the plugin can still be shared on macOS through Co²'s built-in fallback; Windows requires the plugin.

- **Read:** Co² reads the session's local transcript and shows prompts, replies and tool calls. PNG/JPEG/WebP images embedded in prompts (up to 8 MiB each) can also be viewed; Agents find attachments with `co2_read` and retrieve images with `co2_fetch`. Thinking, subagents and hook output are not shared.
- **Write:** After you confirm, Co² hands the message to the session through Claude Code's cross-session messaging, naming the sender, for example "Alex (Co² web collaborator)". Claude Code labels it "Message from another session", which is fixed for this channel; such a message can never approve anything on your behalf.
- **Attachments:** After you turn on **Allow guests to send screenshots/attachments** for the share, guests can upload files. Co² keeps them in its runtime folder (on macOS, `~/Library/Application Support/Codex Co²/.coop/guest-uploads`) and passes their paths with the message; Claude Code reads them under its own permission rules and asks you first when that folder is outside what it may read.
- **Limits:** Requires Claude Code 2.1.224 or later. In bypass-permissions mode Claude Code may hold incoming messages until you confirm them again. On Windows the `co2` plugin is required.
- **Undocumented details:** Neither the transcript format nor the cross-session message format is formally documented, so a Claude Code update can break this. Co² refuses to deliver to a protocol version it does not know. If Claude Code's configuration is not in `~/.claude`, set `CLAUDE_CONFIG_DIR` or `CO2_CLAUDE_CONFIG_DIRS`.

For what each host supports, see the [host capability matrix](host-capabilities.md) (Chinese).

## Collecting diagnostic logs

Click **Co²** in the upper-left corner of the manager to collect diagnostic logs and select the generated file in your file manager. Logs include versions, connection status and recent errors, excluding conversation content, credentials and invitation links. Send the file to a maintainer or use **Report an issue** to attach it to an Issue. Co² does not upload it automatically.

If **Install plugin** does not open the Codex installation page, collect logs after retrying. Each `plugin-failure` identifies the bridge or automatic Agent installation and records the failed step, reason category and exit code when available. If `marketplace-list` shows both `manifest-missing` and `other-co2`, check whether another local Co² marketplace still has a readable manifest. Logs omit marketplace names, paths and raw command output. On macOS, they also include the Codex Desktop and bundled CLI versions when available from the app bundle.
