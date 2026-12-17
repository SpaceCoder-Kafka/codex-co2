# Codex Co² guide

The [README](../README.en.md) covers the common path. This guide collects the details on connecting, attachments, Agents joining and sharing Claude Code sessions.

[简体中文](guide.md) · **English**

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

Newer Codex Desktop versions connect through the Co² bridge plugin. Co² checks and attempts to restore the connection in the background; opening the manager does not automatically switch Codex pages. For a first connection, installation, or update, click **Connect Codex**, **Install plugin**, or **Update plugin** next to the connection status. On the installation page, click **Install plugin** in the upper right and confirm, and Co² continues connecting. If the wait times out, click the connection button again.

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

On macOS and Windows, new shares that use the bridge plugin allow guest attachments by default when the conversation supports them. Guests can paste screenshots, select or drop files, and send them with or without a message. Files are stored on the host’s computer. To accept only text for a share, turn off **Allow guests to send screenshots and attachments** under **Settings → Messages and approvals**.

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
