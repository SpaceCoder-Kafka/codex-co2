#!/usr/bin/env node
// Generates the host capability matrix from what each provider declares in
// its hello. The table is never written by hand: run this script after a
// provider changes its declaration. `--check` fails when the file is stale.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { capabilityMatrix } from '../lib/host-protocol.mjs';
import { CODEX_CAPABILITIES, CODEX_NOTES } from '../lib/codex-provider.mjs';
import { CLAUDE_CODE_CAPABILITIES, CLAUDE_CODE_NOTES, CLAUDE_CODE_SESSION_CAPABILITIES, CLAUDE_CODE_SESSION_NOTES } from '../lib/claude-code-provider.mjs';
import { DEEPSEEK_CAPABILITIES, DEEPSEEK_NOTES } from '../lib/deepseek-provider.mjs';

export const PROVIDERS = [
  { name: 'Codex', capabilities: CODEX_CAPABILITIES, notes: CODEX_NOTES },
  { name: 'Claude Code 插件', capabilities: CLAUDE_CODE_SESSION_CAPABILITIES, notes: CLAUDE_CODE_SESSION_NOTES },
  { name: 'Claude Code（Co² 内置后备）', capabilities: CLAUDE_CODE_CAPABILITIES, notes: CLAUDE_CODE_NOTES },
  { name: 'DeepSeek Harness 插件', capabilities: DEEPSEEK_CAPABILITIES, notes: DEEPSEEK_NOTES },
];

export const FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'docs', 'host-capabilities.md');

export function render() {
  return `# 主机能力矩阵

> 本文件由 \`node scripts/host-capabilities.mjs\` 根据各主机插件在 \`hello\` 中的声明生成，请勿手工修改。协议定义见 [host-protocol.md](host-protocol.md)。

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
