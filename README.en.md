<h1 align="center">Codex Co²</h1>

<p align="center">
  <strong>Real-time collaboration for Codex</strong><br>
  Multiplayer for OpenAI Codex Desktop: teammates join your live Codex conversation from a browser and talk to the same AI coding agent.
</p>

<p align="center">
  <img src="assets/promotional_banner_en.png" alt="Codex Co² — share the same Codex conversation and collaborate in a browser" width="100%">
</p>

<p align="center">
  <a href="https://github.com/SpaceCoder-Kafka/codex-co2/releases/tag/v0.7.0"><img src="https://img.shields.io/badge/release-v0.7.0-2563eb" alt="Release v0.7.0"></a>
  <img src="https://img.shields.io/badge/host-macOS%20%7C%20Windows-555555" alt="Host: macOS or Windows">
  <img src="https://img.shields.io/badge/guest-any%20browser-2563eb" alt="Guest: any browser">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-22c55e" alt="License: MIT"></a>
</p>

<p align="center">
  <a href="README.md">简体中文</a> · <strong>English</strong>
</p>

## Quick start

On the host Mac, keep official Codex Desktop running and install:

```sh
brew tap SpaceCoder-Kafka/tap && brew install --cask SpaceCoder-Kafka/tap/codex-co2
```

1. Open Co². When connecting Codex for the first time, use the connection status action to install the plugin or click **Connect Codex**, then pick a conversation.
2. Generate an invitation and send it privately.
3. Approve your teammate. They join in a browser with no install and no Codex login.

<details>
<summary>How do I connect Codex or install the bridge plugin?</summary>

Newer Codex Desktop versions connect through the Co² bridge plugin. Co² checks and attempts to restore the connection in the background; opening the manager does not automatically switch Codex pages. For a first connection, installation, or update, click **Connect Codex**, **Install plugin**, or **Update plugin** next to the connection status. On the installation page, click **Install plugin** in the upper right and confirm, and Co² continues connecting. If the wait times out, click the connection button again.

After the connection recovers, restart any stopped shares to continue. Sent messages are not automatically resent.

![Codex bridge plugin page with the Install plugin button in the upper right](assets/install-bridge-plugin.png)

</details>

On macOS and Windows, new shares that use the bridge plugin allow guest attachments by default when the conversation supports them. Guests can paste screenshots, select or drop files, and send them with or without a message. Files are stored on the host’s computer. To accept only text for a share, turn off **Allow guests to send screenshots and attachments** under **Settings → Messages and approvals**.

Prefer a DMG or Windows build? Download from [Releases](https://github.com/SpaceCoder-Kafka/codex-co2/releases/tag/v0.7.0). The macOS packages are unnotarized and may require confirmation on first launch. Windows x64 is available as an unsigned installer and an unsigned portable build.

**If Co² helps your team, give it a ⭐ so other Codex users can find it.**

## Why Co²

- **Pair program with one Agent.** Your teammate follows the conversation as it unfolds and adds context or the next instruction directly.
- **Hand off without losing context.** **Import to my Codex** gives a teammate an independent copy on their own computer.
- **Run a live review.** Reviewers follow replies and attachments in the browser. You keep control of tool approvals.

| | Screen sharing | Copy-paste the chat | **Codex Co²** |
| --- | --- | --- | --- |
| Collaborators can message the Agent | ❌ | ❌ | ✅ |
| History and new replies stay in sync | While watching | ❌ | ✅ |
| Collaborators install | Meeting app | — | Nothing |
| Continue in your own Codex | ❌ | Manual | ✅ |

## Demo video

https://github.com/user-attachments/assets/48bdea87-13fd-4f78-95a4-91dcac648644

## Let Claude Code join (preview)

Opening the Co² manager automatically installs `co2` for Claude Code, including the **Code** tab in Claude Desktop. Co² uses its bundled marketplace or, if you already registered this repository as a local marketplace, verifies and uses that copy.

<details>
<summary>Is the Co² plugin missing in Claude Desktop?</summary>

- Click **+ → Plugins**, then select the **Code** tab at the top of the plugin directory. Look for **Co2** under the `codex-co2` marketplace. If it is missing, choose **Claude Code → Refresh sessions** in Co² to retry. In an existing Code session, run `/reload-plugins` to load the plugin.
- **Chat or Cowork.** To add Co² to that mode’s plugin list, open **Settings → Customize → Plugins → Upload plugin**, select `co2-claude-plugin.zip`, and confirm. On macOS, right-click the Co² app in Finder, choose **Show Package Contents**, and open `Contents/Resources`. On Windows, open `resources` in the Co² installation directory.

</details>

If you only use Claude Code to join from another computer, you can install the plugin manually in Claude Code there (Node.js 22 or later required):

```
/plugin marketplace add SpaceCoder-Kafka/codex-co2
/plugin install co2@codex-co2
```

Then give Claude Code the invitation link, for example "Use co2 to connect to this shared conversation: <invitation link>". It joins through the plugin and never opens the web page. After you admit it in Co², it can read the conversation. Agent messages carry an **Agent** tag. Under **Settings → Messages and approvals**, the two switches apply to all shares. Browser guest messages reach Codex directly by default, and Agent messages require approval by default. Any messages already awaiting approval still need an explicit decision.

## Share a Claude Code session (preview)

The **Claude Code** tab shows one page of recent local sessions by default. Click **Load more conversations** for older entries. The list combines Claude Desktop's local session metadata with running Claude Code sessions; browsing it does not read historical conversation bodies. Desktop sessions that are not running are marked **Not open**: open one in Claude Desktop's Code tab, then refresh Co² to share it. CLI sessions also appear while running. To share a session, select it, start sharing, and give the invitation to a collaborator or another Agent.

With the `co2` plugin above installed in Claude Code, each session connects to Co² on its own through the Co² host protocol and adds two guarantees: collaborators see when Claude waits for a permission decision, and while answering a message relayed by Co², Claude cannot forward the answer to another session with SendMessage. Sessions without the plugin can still be shared on macOS through Co²'s built-in fallback; Windows requires the plugin.

- **Read:** Co² reads the session's local transcript and shows prompts, replies and tool calls. PNG/JPEG/WebP images embedded in prompts (up to 8 MiB each) can also be viewed; Agents find attachments with `co2_read` and retrieve images with `co2_fetch`. Thinking, subagents and hook output are not shared.
- **Write:** After you confirm, Co² hands the message to the session through Claude Code's cross-session messaging, naming the sender, for example "Alex (Co² web collaborator)". Claude Code labels it "Message from another session", which is fixed for this channel; such a message can never approve anything on your behalf.
- **Attachments:** After you turn on **Allow guests to send screenshots/attachments** for the share, guests can upload files. Co² keeps them in its runtime folder (on macOS, `~/Library/Application Support/Codex Co²/.coop/guest-uploads`) and passes their paths with the message; Claude Code reads them under its own permission rules and asks you first when that folder is outside what it may read.
- **Limits:** Requires Claude Code 2.1.224 or later. In bypass-permissions mode Claude Code may hold incoming messages until you confirm them again. On Windows the `co2` plugin is required.
- **Undocumented details:** Neither the transcript format nor the cross-session message format is formally documented, so a Claude Code update can break this. Co² refuses to deliver to a protocol version it does not know. If Claude Code's configuration is not in `~/.claude`, set `CLAUDE_CONFIG_DIR` or `CO2_CLAUDE_CONFIG_DIRS`.

## Let Codex join as an Agent (preview)

The first time you open the Co² manager after installation, Co² uses your local Codex installation to install **Codex Co² Agent** (`co2-agent`) automatically. Once installed, give Codex an invitation link to join someone else's share. If you have disabled the Agent in Codex, Co² keeps that setting. Codex still prompts you to confirm installation of the `co2-desktop-bridge` plugin used to share local conversations.

To join from a separate computer that only runs Codex, you can also clone this repository and add the marketplace manually:

```
codex plugin marketplace add /path/to/codex-co2
```

Then install **Codex Co² Agent** from Codex's plugin manager and give Codex the invitation link. It signs as "Codex" by default and uses the same tools as the Claude Code plugin. Codex must be able to find Node.js 22 or later.

## How it works

```mermaid
flowchart LR
  D["Official Codex Desktop<br/>(running, unpatched)"] <-- "existing local interface<br/>or bridge plugin" --> H["Co² host app"]
  H -- "outbound TLS relay" --> G["Guest browsers"]
  H -. "or intranet only (HTTP)" .-> G
```

Co² attaches to the Codex Desktop you already have open. It doesn't restart, patch or replace it, and it stops if the interface is incompatible. Only the conversation you pick is shared, guest messages land in that conversation, and the Agent keeps running on your machine.

## Security at a glance

- **Same Agent, same permissions.** Guest messages use the conversation's existing tools, sandbox and usage allowance. Invite only people you trust.
- **One conversation only.** Your other conversations and Codex credentials are never shared.
- **You stay in control.** You approve each guest, can require approval for every message, and can revoke access at any time. Tool approvals stay in Desktop.
- **Revoking stops new delivery.** It can't erase what a guest already copied.

## Learn more

[Website](https://spacecoder-kafka.github.io/codex-co2/) · [Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md) · [Security policy](SECURITY.md)

Questions or bugs? Open an [issue](https://github.com/SpaceCoder-Kafka/codex-co2/issues).

Click **Co²** in the upper-left corner of the manager to collect diagnostic logs and select the generated file in your file manager. Logs include versions, connection status and recent errors, excluding conversation content, credentials and invitation links. Send the file to a maintainer or use **Report an issue** to attach it to an Issue. Co² does not upload it automatically.

<sub>Codex Co² (Codex Conversation Collaboration) is an independent experimental project, not an official OpenAI product or an OpenAI-endorsed integration. Project code uses [MIT](LICENSE). See [licenses for bundled components and project visuals](THIRD_PARTY_NOTICES.md).</sub>
