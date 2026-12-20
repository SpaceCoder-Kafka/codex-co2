#!/usr/bin/env node
// Generates the host capability matrix from provider and local receiver
// declarations. The table is never written by hand: run this script after a
// provider changes its declaration. `--check` fails when the file is stale.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { capabilityMatrix } from '../lib/host-protocol.mjs';
import { CODEX_CAPABILITIES, CODEX_NOTES } from '../lib/codex-provider.mjs';
import { CLAUDE_CODE_CAPABILITIES, CLAUDE_CODE_NOTES, CLAUDE_CODE_SESSION_CAPABILITIES, CLAUDE_CODE_SESSION_NOTES } from '../lib/claude-code-provider.mjs';
import { DEEPSEEK_CAPABILITIES, DEEPSEEK_NOTES } from '../lib/deepseek-provider.mjs';
import { CODEX_IMPORT } from '../lib/codex-import.mjs';
import { CLAUDE_IMPORT } from '../lib/claude-code-import.mjs';

function withReceiver(name, capabilities, notes, receiver) {
  return { name, capabilities: { ...capabilities, 'sessions.import': receiver.level },
    notes: { ...notes, 'sessions.import': receiver.note } };
}

export const PROVIDERS = [
  withReceiver('Codex', CODEX_CAPABILITIES, CODEX_NOTES, CODEX_IMPORT),
  { name: 'Claude Code 插件', capabilities: CLAUDE_CODE_SESSION_CAPABILITIES, notes: CLAUDE_CODE_SESSION_NOTES },
  withReceiver('Claude Code（Co² 内置后备）', CLAUDE_CODE_CAPABILITIES, CLAUDE_CODE_NOTES, CLAUDE_IMPORT),
  { name: 'DeepSeek Harness 插件', capabilities: DEEPSEEK_CAPABILITIES, notes: DEEPSEEK_NOTES },
];

export const FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'docs', 'host-capabilities.md');

export function render() {
  return `# 主机能力矩阵

> 本文件由 \`node scripts/host-capabilities.mjs\` 根据主机插件和本机接收插件的声明生成，请勿手工修改。导入目标还需在接收端检查可用性。协议定义见 [host-protocol.md](host-protocol.md)。

✅ 完整支持　⚠️ 部分支持　❌ 不支持。单条会话还可以在打开时降低能力（例如云端会话不能接收附件）。

${capabilityMatrix(PROVIDERS)}
`;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const text = render();
  if (process.argv.includes('--check')) {
    const current = fs.existsSync(FILE) ? fs.readFileSync(FILE, 'utf8') : '';
    if (current !== text) { console.error('docs/host-capabilities.md is stale; run node scripts/host-capabilities.mjs'); process.exit(1); }
  } else {
    fs.writeFileSync(FILE, text);
    console.log('Wrote docs/host-capabilities.md');
  }
}
