# Changelog

## 0.8.0

[中文版 →](https://github.com/SpaceCoder-Kafka/codex-co2/blob/main/docs/release-notes/v0.8.0-zh.md)

- **Collaborate on a native conversation fork.** Choose Fork sharing for Codex, Claude Code or DeepSeek Harness to create and verify a branch through the host's native interface. Reuse its discussion for later invitations, rebuild it explicitly from the original, or set Fork as the default for new shares. The original and fork can still use the same project files, tools and execution permissions.
- **Create one-time LAN fork invitations by session ID.** The authenticated local share API can request a fork invitation with an explicit source and session ID. Unsupported capabilities, busy sessions or unverifiable forks stop the request instead of sharing the original conversation.
- **See why the host Agent pauses or fails.** Browsers and Agents can read session-scoped native retry, failure, quota and review-pause notices, with expandable details and paged Agent reads. Native approvals remain in the host. Exported execution records include tool errors only when selected.
- **Keep reading while the conversation updates.** Live transcript refreshes preserve text selections. Desktop reconnection stays in the background when possible; explicitly opening the bridge can return to the selected or recent Codex conversation. Public invitations wait for verified guest connectivity.

Packages include Apple Silicon and Intel macOS DMGs, Windows x64 installer and portable archive, and the Claude Code plugin archive. macOS packages are ad-hoc signed and unnotarized; Windows packages are unsigned. Synthetic and package checks do not establish native Desktop or clean-machine installation acceptance.

## 0.7.5

[中文版 →](https://github.com/SpaceCoder-Kafka/codex-co2/blob/main/docs/release-notes/v0.7.5-zh.md)

- **Export selected conversation history.** Owners can export a selected conversation without creating a share; admitted visitors can export the history available to their shared page. Select messages and optional execution records, then save a standalone HTML file, a Markdown bundle, or continue in another local Agent. Available attachment originals can travel with the export, while excluded or unavailable files are marked.
- **Manage export settings across clients.** The local manager controls allowed export destinations and attachment categories. Changes apply to owner and browser export flows; already saved copies remain independent. Older history can be loaded when the host provides it.
- **View interactive Codex charts and source previews.** Shared charts run in a separate bundled interpreter with no network, filesystem or conversation access, including on a LAN without internet. Source previews are controlled per share. Unsupported dependencies, size limits and runtime limits produce an explicit unavailable result.
- **Recover Desktop connections quietly.** Co² retries passive Codex bridge recovery when the plugin has enough connection information and tolerates delayed heartbeats after sleep. A manual bridge page remains available when a new connection needs it; Co² keeps the existing Desktop runtime.
- **Improve import and attachment handling.** Imported Harness sessions can be opened from the local picker, Claude imports resume in Desktop, and encrypted image reads respect relay frame limits. Export settings do not expand ordinary attachment access or make private Co² state downloadable.

Packages include Apple Silicon and Intel macOS DMGs, Windows x64 installer and portable archive, and the Claude Code plugin archive. macOS packages are ad-hoc signed and unnotarized; Windows packages are unsigned. Synthetic and package checks do not establish native Desktop or clean-machine installation acceptance.

## 0.7.3

[中文版 →](https://github.com/SpaceCoder-Kafka/codex-co2/blob/main/docs/release-notes/v0.7.3-zh.md)

- **Bring DeepSeek Harness into collaboration.** Share loaded Harness conversations and join other hosts with the bundled native plugin. The Co² manager detects and updates compatible installations while preserving disabled settings; native tool approvals stay in the host app.
- **Continue a shared conversation in another Agent.** After admission, choose **Import to another Agent** and confirm Codex, Claude Code or DeepSeek Harness in the local Co² window. The recipient saves an independent conversation with available attachment originals and an isolated project directory, without sending a prompt or making a model call. Missing or truncated history is marked, and a saved session can be opened again when navigation fails.
- **Read long Agent replies completely.** The Agent tools support paged message reading with a stable message ID, version and next offset, so a long reply can be retrieved without silently losing its tail.
- **Choose how visitors join.** Public and LAN invitations for the same conversation can be managed independently. Optional invitation-based admission is configured separately for browsers and Agents. Default approval and native tool boundaries remain visible to the host.
- **Improve connection and reading reliability.** Public guest connectivity is checked independently from local host registration. LAN invitations can fall back to an IP address; approved Agents survive eligible renewals and scoped replacement invitations. Guest transcript updates preserve scroll position, code-block scrolling and text selection.
- **Update installed Windows builds from About.** Co² verifies the signed feed and downloaded installer, asks before ending active shares, installs into the existing directory and reopens. Portable builds offer version checks and the download page.

Packages include Apple Silicon and Intel macOS DMGs, Windows x64 installer and portable archive, and the Claude Code plugin archive. macOS packages are ad-hoc signed and unnotarized; Windows packages are unsigned. Automated bundle and synthetic checks do not establish clean-machine installation or native Desktop acceptance on every platform.

## 0.7.1

- **Connect DeepSeek Harness Desktop.** Share loaded top-level Harness conversations or join Codex and other shared Agents through the native plugin. Opening the Co² manager detects, installs and updates the bundled plugin, preserving disabled settings and refusing incompatible versions or unrecognized sources.
- **Keep native approvals with the host.** Harness plans, tool activity and pending approval state are visible through the existing host protocol. macOS bidirectional native messaging and plugin reload were verified with Harness 0.2.2-rc.5; Windows native acceptance and attachment/diff end-to-end acceptance remain pending.

- **Update Windows from About.** Installed Windows builds check for new versions automatically, show download progress and install a verified update with one click. Co² asks before ending active shares and reopens after installation. Portable builds can check versions and open the download page.

## 0.7.0

[中文版 →](https://github.com/SpaceCoder-Kafka/codex-co2/blob/main/docs/release-notes/v0.7.0-zh.md)

- **Share Codex and Claude Code conversations.** Co² lists sessions by source and connects each shared conversation through the host plugin protocol. The bundled Claude Code plugin hosts its own sessions; compatible macOS/Linux sessions can also use the built-in fallback. Pending native tool approvals are visible to collaborators, while the host keeps approval control.
- **Let Codex or Claude Code join as an Agent.** Bundled plugins provide MCP tools to connect, read, send, wait and download shared attachments with the same encrypted invitation handshake as a browser. Agents return the host Agent’s reply word for word. The local manager can configure message approval separately for browser visitors and Agents; Agent messages require approval by default.
- **Resume Agent connections securely.** Saved invitations and approval tokens use macOS Keychain, Windows DPAPI or Linux Secret Service. When protected storage is unavailable, new connections stay in memory.
- **Share and download images and files.** Claude Code hosts accept attachments under the owner’s per-share switch. Agents can list and fetch shared originals. Receiver acknowledgements pace large transfers over slow connections and report interrupted downloads instead of silently dropping them.
- **Follow messages and delivery status.** Sent visitor messages appear immediately until reconciled with host history. Host refusals show “Not sent” with a reason; declining a proposal remains a separate host decision. Attribution, paginated history, file changes and tool output handle more Desktop formats.
- **Improve Desktop and network recovery.** Co² handles paginated and summary-only Desktop views, plugin upgrades, disconnected bridges, unavailable saved LAN addresses and public tunnel readiness. A provably dead Codex background-service endpoint no longer blocks every message. Connection diagnostics remain available without automatically navigating the Desktop.

Packages include Apple Silicon and Intel macOS DMGs, an unsigned Windows x64 installer and portable archive, and the Claude Code plugin archive. macOS packages are ad-hoc signed and unnotarized. Bundle and synthetic checks do not establish clean-machine installation or native Desktop acceptance on every platform.

## 0.6.3

[中文版 →](https://github.com/SpaceCoder-Kafka/codex-co2/blob/main/docs/release-notes/v0.6.3-zh.md)

- **End-to-end encrypt shared conversation content.** Each share now has a key that travels only in the invitation link after `#`. The helper on the host's computer and each guest browser run their own handshake and seal snapshots, messages, attachments, activity details and display names with ChaCha20-Poly1305. The relay, the TLS terminator (including Cloudflare Quick Tunnel) and anyone on an intranet HTTP network see ciphertext plus connection metadata: room IDs, timing, frame sizes and guest counts.
- **Know the remaining boundary.** The relay or tunnel still serves the guest page. A party that rewrites that page can read the key. Anyone who holds the full invitation link also holds the key, although the host must still admit them.
- **Breaking: links and relays from earlier versions.** Invitation links without `k=` no longer open; ask for a new invitation. An independently deployed relay must be updated, or sharing stops instead of falling back to plaintext. To import from an encrypted share, the recipient's Co² must be updated too.
- **Recovered invitations stay sealed.** When the host approves an invitation recovery request, the new key is encrypted to a key pair held only by the requesting browser.

- **Share from Codex Desktop on Windows.** The Co² bridge connects to a running Desktop. Guests on Windows and macOS can join LAN and public shares in their browsers, send messages, and open or download shared images and files.
- **Keep track of who sent a message.** Shared chats show the host's display name and identify messages matched to a collaborator's confirmed submission. Retries of the same submission do not add another message or an extra label.
- **Improve reliability on Windows.** Co² reuses available bridge data while preparing invitations, waits for fresh public tunnel names to propagate, and handles Windows attachment paths, helper startup, and unattended installer upgrades.

## 0.6.2

[中文版 →](https://github.com/SpaceCoder-Kafka/codex-co2/blob/main/docs/release-notes/v0.6.2-zh.md)

- **Send screenshots and files through the macOS bridge.** Admitted guests can paste a screenshot, choose files or drop them into the chat, then send them with or without text. New shares enable attachments by default when the conversation supports them. Each message can include up to 8 files, with a limit of 32 MiB per file and 64 MiB total. Originals are stored on the host’s computer. Access to ordinary files depends on where the conversation runs.
- **Choose when a share accepts attachments.** Under **Settings → Messages and approvals**, turn off **Allow guests to send screenshots and attachments** for that share to accept only text. Turning it off cancels unfinished uploads and attachment messages still waiting to be submitted. Messages already in the Codex queue continue. Restored LAN shares keep their saved setting.
- **Wake the conversation in the background.** After Codex accepts a guest message into its queue, Co² asks macOS to wake the shared conversation in the background. This applies to both text and attachments.

## 0.6.1

[中文版 →](https://github.com/SpaceCoder-Kafka/codex-co2/blob/main/docs/release-notes/v0.6.1-zh.md)

Co² 0.6.1 rotates the macOS update signing key. If you use 0.6.0 or earlier, upgrade once via Homebrew or the DMG for your Mac. Subsequent in-app updates use the new key. The native update prompt now starts the download when you choose **Update and Reopen**, including when the management window is unavailable.

## 0.6.0

[中文版 →](https://github.com/SpaceCoder-Kafka/codex-co2/blob/main/docs/release-notes/v0.6.0-zh.md)

- Add a local bridge for newer macOS Codex Desktop versions whose previous sharing interface is unavailable. On first use or after uninstalling the plugin, click **Install plugin** in the running Codex Desktop. Startup and **Reconnect Codex** use Desktop's plugin entry point without a model call or a manual command in a chat.
- Queue text submissions through the installed official CLI while keeping execution in the existing Desktop. Reconnection never resubmits a message. This compatibility mode uses periodic updates and explicitly reports its attachment, attribution and output limits.
- Replace a stalled session picker with actionable connection errors.
- Recover from initial connection failures and synchronize connection changes across open managers. Retry oversized history pages with fewer turns and explicitly report any omitted execution details.

## 0.5.1

[中文版 →](https://github.com/SpaceCoder-Kafka/codex-co2/blob/main/docs/release-notes/v0.5.1-zh.md)

Generating an invitation could fail when Codex Desktop sent a conversation snapshot larger than 16 MiB. Co² now accepts snapshots up to Desktop’s 256 MiB frame limit and continues to receive updates after the guest joins.

## 0.5.0

[中文版 →](https://github.com/SpaceCoder-Kafka/codex-co2/blob/main/docs/release-notes/v0.5.0-zh.md)

**New Features**

1. **Continue a shared chat in your own Codex.** After admission, choose **Import to my Codex** and confirm in your local Co² app to open an independent conversation in Desktop. When both apps support attachment import, the copy includes local links to downloaded originals, including messages containing only attachments. The import identifies missing files and truncated history.

   - **Take over a bug investigation.** A teammate has documented how to reproduce a bug and which causes they have ruled out. Import the chat and ask Codex to suggest the next test based on those results.
   - **Explore a second approach in parallel.** While the team works through a one-step migration in the shared chat, use your copy to plan a phased rollout under the same compatibility requirements. Your follow-up questions stay in your copy. Bring the two plans back to the team to compare.
   - **Turn a design review into an acceptance checklist.** Before sharing ends, import the review discussion and the attached mockups. The next day, open the saved mockups and use the decisions in your copy to draft a checklist for each screen.

2. **Return to a LAN conversation.** With recovery records enabled, eligible shares can resume when the host restarts. On macOS, a Bonjour invitation lets a returning guest reuse a valid approval in the same browser after the host selects a new LAN address. A numeric IP invitation is also available.
3. **Open an invitation in multiple tabs.** Admitted guests can refresh or reopen a valid invitation. Tabs in the same browser share membership and keep separate message drafts.
4. **Download files without a browser preview.** Open the attachment card or file link to save the original, including diagnostic files and files with no extension.

**Bug Fixes**

1. **Desktop compatibility and message delivery.** Support version 13 of the Desktop conversation stream and prevent duplicate guest messages in busy conversations.
2. **Conversation and network selection.** Hide untitled and spawned threads from the session picker. Check that the guest endpoint is reachable on the selected LAN interface before offering an invitation.

## 0.4.1

[中文版 →](https://github.com/SpaceCoder-Kafka/codex-co2/blob/main/docs/release-notes/v0.4.1-zh.md)

**Chore**

1. **Smaller macOS packages**: Separate Apple Silicon and Intel packages retain bundled Node and cloudflared, with a controlled Node symbol-trimming recipe and macOS 14 compatibility.
2. **Runtime-only dependencies**: Keep browser preview resources while excluding frontend build dependencies, source maps, demos, tests and development files from service distributions. Windows x64 uses the same runtime dependency allowlist.
3. **Architecture-specific updates**: New macOS packages use independent update feeds. Existing Universal users manually replace the application once, preserving their data.

## 0.4.0

[中文版 →](https://github.com/SpaceCoder-Kafka/codex-co2/blob/main/docs/release-notes/v0.4.0-zh.md)

**New Features**

1. **Guest file uploads**: Select, paste or drop files and send attachment-only messages through the existing admission and message-approval flow. Upload up to 8 files per message, 32 MiB per file and 64 MiB total through acknowledged chunks and private host storage. Images use native image input; other files use Desktop attachment references.
2. **Desktop-style attachment composer**: Browse attachments in a horizontal strip above the text input. Supported images, videos, documents and text show local previews; other files show a type icon and filename. Removing, sending or disconnecting releases preview resources.
3. **Document cards and legacy Office downloads**: Show common document attachments and standalone generated documents as compact file cards. Download original DOC, XLS and PPT files with a clear notice when browser preview is unavailable.

**Bug Fixes**

1. **Duplicate image attachments**: Hide a redundant file card when the same structured image is displayed. Image zoom and download remain available; unavailable images retain an original-file fallback. Video cards keep their existing behavior.
2. **File presentation**: Keep filenames, format badges and link labels on document cards while preserving inline links in ordinary prose. A display label or matching filename never grants file access or suppresses an unrelated attachment.
3. **Sender labels**: Preserve host and collaborator attribution when Desktop turns become persistent or a conversation is shared again. Earlier unconfirmed guest submissions no longer block unrelated native host input; messages without sufficient attribution evidence remain unknown.

Audio understanding depends on Desktop and model support. Remote/cloud execution without host-file transfer remains unavailable. Native Desktop acceptance is still pending; synthetic transport and browser checks do not establish full file-type parity.

## 0.3.0

[中文版 →](https://github.com/SpaceCoder-Kafka/codex-co2/blob/main/docs/release-notes/v0.3.0-zh.md)

**New Features**

1. **More artifact previews**: View assistant file outputs and attachments as audio, PDF, CSV/TSV, XLSX, Markdown, DOCX and PPTX, and download their original bytes. Office previews show common text, tables and embedded images with clear fallbacks for complex content.
2. **Rich text rendering**: Read formulas, Mermaid diagrams and highlighted code with source-view controls and self-hosted preview resources.
3. **Read-only activity cards**: Expand tool results, command output, file changes and plans supplied by Desktop IPC. Native approvals remain with the host; available states and results depend on Desktop's interface.
4. **Desktop-style conversation layout**: Read black sender bubbles, expandable long messages and compact activity summaries. Completed work folds separately from final replies, and explicit disclosure choices survive live updates.

**Bug Fixes**

1. **Conversation completeness**: Restore user instructions explicitly delivered from another chat and local Desktop history overlays. Keep direct replies to mid-turn answers visible; prioritize change and plan cards within the snapshot budget and show when older activity rows are omitted. Large histories no longer exhaust preview entry bookkeeping and leave blank cards.
2. **Native conversation presentation**: Read question replies and plan confirmations without protocol envelopes, retain messages sent during a run, and use one disclosure per turn. File links keep their labels and inline positions; change summaries merge by turn and use project-relative paths. Native timestamps and ChatGPT provenance appear when available.

## 0.2.0

[中文版 →](https://github.com/SpaceCoder-Kafka/codex-co2/blob/main/docs/release-notes/v0.2.0-zh.md)

**New Features**

1. **More desktop packages**: Choose Universal macOS 14+ or Windows 10 1809+/11 x64 setup and portable packages. Windows requires WebView2 and manual updates.
2. **Request invitation recovery**: Request host-approved recovery for expired or interrupted shares while the original entry remains reachable.
3. **Background sharing and LAN recovery**: On macOS, system-approved background running keeps sharing active after the manager closes. LAN restarts retain pending recovery requests when the original address and port remain available.

**Bug Fixes**

1. **macOS startup recovery (Build 27)**: Ad-hoc signed packages reuse an existing service or run with the management app, avoiding repeated rejected background launches. Quitting pauses foreground sharing; saved LAN recovery records remain available when enabled. Startup failures distinguish timeouts from process exit codes.

**Chore**

1. **Local access protection**: Check user identity, file permissions and attachment paths to reduce unauthorized access.

## 0.1.0

[中文版 →](https://github.com/SpaceCoder-Kafka/codex-co2/blob/main/docs/release-notes/v0.1.0-zh.md)

**New Features**

1. **Share a Codex conversation**: Collaborate in a browser after host approval, without repeatedly forwarding context.
2. **Preview images and attachments**: View images, videos and text in place, within supported format and size limits.
3. **Control sharing scope and expiry**: Choose public or LAN sharing and set LAN invitation lifetimes to fit each collaboration.
4. **Collaboration notifications**: Track join requests, pending messages and run completion; system notifications require permission.
5. **In-app updates**: Check the installed version and choose when to update, without searching for downloads.

**Bug Fixes**

1. **Keep message authors**: Preserve observed author labels across resharing and app restarts.
2. **Connection progress feedback**: Show check and rebuild progress and block repeated clicks.

**Chore**

1. **Simpler installation and verification**: Provide installers, checksums and license notices to reduce manual setup. Hosts require Apple Silicon and macOS 15+.
