<h1 align="center">Codex Co²</h1>

<p align="center">
  <strong>Real-time collaboration for Codex</strong><br>
  Multiplayer for OpenAI Codex Desktop: teammates join your live Codex conversation from a browser and talk to the same AI coding agent.
</p>

<p align="center">
  <img src="assets/promotional_banner_en.png" alt="Codex Co² — share the same Codex conversation and collaborate in a browser" width="100%">
</p>

<p align="center">
  <a href="https://github.com/SpaceCoder-Kafka/codex-co2/releases/tag/v0.8.0"><img src="https://img.shields.io/badge/release-v0.8.0-2563eb" alt="Release v0.8.0"></a>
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

1. Open Co², connect Codex when prompted (the first time installs the bridge plugin), and pick a conversation.
2. Choose **Public** or **LAN only** and send the invitation privately. Both links can be active for the same conversation.
3. By default, you approve your teammate’s request to join. They use a browser with no install and no Codex login.

Prefer a DMG or Windows build? Download from [Releases](https://github.com/SpaceCoder-Kafka/codex-co2/releases/tag/v0.8.0) (macOS packages are unnotarized and Windows builds unsigned, so confirm on first launch). See the [guide](docs/guide.en.md) for connection, attachment and other details.

**If Co² helps your team, give it a ⭐ so other Codex users can find it.**

## Why Co²

- **Pair program with one Agent.** Your teammate follows the conversation as it unfolds and adds context or the next instruction directly.
- **Keep the conversations you value.** Owners and admitted visitors can use **Export** to select messages, save offline HTML or Markdown, or import a copy into their own Codex.
- **Run a live review.** Reviewers follow replies and attachments, interact with Codex charts, and read cited files if you enable source access for that share. You keep control of tool approvals.

| | Screen sharing | Copy-paste the chat | **Codex Co²** |
| --- | --- | --- | --- |
| Collaborators can message the Agent | ❌ | ❌ | ✅ |
| History and new replies stay in sync | While watching | ❌ | ✅ |
| Collaborators install | Meeting app | — | Nothing |
| Continue in your own Codex | ❌ | Manual | ✅ |

## Demo video

https://github.com/user-attachments/assets/8afd1e67-bf40-4741-87cb-b7a8091a716f

## Beyond Codex (preview)

| To do this | Do this |
| --- | --- |
| Let Claude Code join a share | Opening Co² installs the `co2` plugin automatically; give Claude Code the invitation link |
| Let Codex join as an Agent | **Codex Co² Agent** installs automatically too; give Codex the invitation link |
| Share a Claude Code session | Switch the conversation list to the **Claude Code** tab |
| Connect DeepSeek Harness (preview) | Opening Co² installs the [Harness plugin](docs/guide.en.md#deepseek-harness-preview) to share conversations or join as an Agent |

Agent messages require your approval by default. For manual installs on another computer, a missing plugin in Claude Desktop, version requirements and known limits, see the [guide](docs/guide.en.md#let-claude-code-join-preview).

How can the two Agents work together? Here are three common scenarios.

<details>
<summary>Expand: Three ways Agents collaborate</summary>

<img src="assets/agent-collaboration-scenarios-en.png" alt="Three ways Agents collaborate: debug across machines, handle a handoff when a teammate is busy, and get another Agent's debugging advice" width="100%">

</details>

## How it works

```mermaid
flowchart LR
  D["Official Codex Desktop<br/>(running, unpatched)"] <-- "existing local interface<br/>or bridge plugin" --> H["Co² host app"]
  H -- "outbound TLS relay" --> G["Guest browsers"]
  H -. "or intranet only (HTTP)" .-> G
```

Co² attaches to the Codex Desktop you already have open. It doesn't restart, patch or replace it, and it stops if the interface is incompatible. Direct invitations send replies to the original conversation, while [Share a fork](docs/guide.en.md#share-a-fork) keeps replies in a shared branch with the Agent still running on your machine.

LAN tools can use the [LAN share API](docs/guide.en.md#lan-share-api) to open a dedicated fork from a run record and ask follow-up questions with a one-time invitation.

## Security at a glance

- **Same Agent, same permissions.** Guest messages use the conversation's existing tools, sandbox and usage allowance. Invite only people you trust.
- **One conversation only.** Your other conversations and Codex credentials are never shared.
- **You stay in control.** You can allow browser visitors, Agents, or both to join directly by invitation, review individual messages, and stop sharing at any time. Tool approvals stay in Desktop.
- **Revoking stops new delivery.** It can't erase what a guest already copied.

## Learn more

[Website](https://spacecoder-kafka.github.io/codex-co2/) · [Guide](docs/guide.en.md) · [Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md) · [Security policy](SECURITY.md) · [LINUX DO community](https://linux.do)

Questions or bugs? Open an [issue](https://github.com/SpaceCoder-Kafka/codex-co2/issues).

Click **Co²** in the upper-left corner of the manager to collect diagnostic logs (no conversation content, credentials or invitation links) to attach to an issue.

<sub>Codex Co² (Codex Conversation Collaboration) is an independent experimental project, not an official OpenAI product or an OpenAI-endorsed integration. Project code uses [MIT](LICENSE). See [licenses for bundled components and project visuals](THIRD_PARTY_NOTICES.md).</sub>
