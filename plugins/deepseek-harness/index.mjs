import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { getCiphers } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createDeepseekProvider } from './server/deepseek-provider.mjs';
import { harnessImportHandlers, harnessNavigation } from './server/deepseek-import.mjs';

export const name = 'codex-co2';
export const inject = ['agents', 'sessions', 'attachments', 'llm', 'typertGateway', 'mcpManager'];

// Electron uses BoringSSL and may lack ChaCha20-Poly1305. Keep the exact
// encrypted protocol by using Desktop's bundled standalone Node, never by
// weakening encryption or fetching an unpinned runtime.
export function harnessNode({ executable = process.execPath, platform = process.platform, ciphers = getCiphers(), probe = execFileSync } = {}) {
  if (ciphers.includes('chacha20-poly1305')) return executable;
  const resources = platform === 'darwin' ? path.resolve(path.dirname(executable), '../Resources') : path.join(path.dirname(executable), 'resources');
  const node = path.join(resources, 'runtime/primary-runtime/dependencies/node', platform === 'win32' ? 'node.exe' : 'bin/node');
  probe(node, ['-e', 'if(Number(process.versions.node.split(".")[0])<22||!require("node:crypto").getCiphers().includes("chacha20-poly1305"))process.exit(1)'], { timeout: 5000, stdio: 'ignore' });
  return node;
}

export function subscribeHarness(ctx, listener) {
  return ctx.effect(() => {
    const off = [
      ctx.on('session/event', session => listener('changed', session.id), { global: true }),
      ctx.on('agent/status', ({ agent }) => listener('changed', agent.id), { global: true }),
      ctx.on('agent/created', ({ agent }) => listener('created', agent.id), { global: true }),
      ctx.on('agent/disposed', ({ agent }) => listener('closed', agent.id), { global: true }),
      ctx.on('workspace/session-archived', ({ sessionId }) => listener('closed', sessionId), { global: true }),
    ];
    // Cordis effects, unlike an ordinary "dispose" event, run on hot unload.
    // Stop the timer before its service context becomes inaccessible.
    const timer = setInterval(() => {
      try { for (const agent of ctx.agents.list()) listener('changed', agent.id); }
      catch { clearInterval(timer); }
    }, 1000);
    timer.unref?.();
    return () => { clearInterval(timer); for (const dispose of off) dispose(); };
  }, 'co2: native session notifications');
}

// Native Cordis services are the only source of truth. No transcript file,
// authentication file, injected Desktop code, or secondary backend is used.
export function apply(ctx, config = {}) {
  const archived = id => ctx.get('workspaceRegistry')?.archivedSessionIds.includes(id) === true;
  // The owner carrier can arrive after the host plugin, or reload separately.
  // Its absence must not disable sharing or the guest MCP tools.
  let navigation;
  ctx.inject(['connection'], owner => {
    navigation = harnessNavigation(owner);
  });
  const runtime = {
    canFork: () => typeof ctx.get('sessionController')?.fork === 'function',
    fork: (sessionId, atSeq) => ctx.get('sessionController').fork({ sessionId, atSeq, allowMigration: false }),
    imports: harnessImportHandlers(ctx, {
      ready: () => navigation?.ready() === true,
      open: id => navigation?.open(id) ?? false,
    }),
    listAgents: () => ctx.agents.list().filter(a => !archived(a.id)),
    getAgent: id => archived(id) ? undefined : ctx.agents.get(id),
    title: session => ctx.get('sessionTitle')?.get(session)?.title,
    approvalPending: id => ctx.typertGateway.getPendingRemoteEvents().some(e => String(e.agentId) === id && e.event === 'approval/request'),
    subscribe: listener => subscribeHarness(ctx, listener),
    async saveAttachment(a, bytes, agent) {
      if (!a.image) return { type: 'file', attachment: await ctx.attachments.saveFile({ data: bytes, name: a.name }) };
      const selection = agent.model.current();
      if (!selection) throw new Error('Select a model before uploading images');
      const model = await ctx.llm.resolveModelInfo(selection.provider, selection.model);
      if (!model.inputModalities?.includes('image')) throw new Error('The current model does not declare image input');
      const mediaType = ({ '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' })[path.extname(a.name).toLowerCase()];
      const [attachment] = await ctx.attachments.saveImages([{ data: bytes, name: a.name, mediaType }]);
      return { type: 'image', attachment };
    },
    async readAttachment({ kind, descriptor }) {
      if (kind === 'image') return Buffer.from((await ctx.attachments.readImage(descriptor)).data);
      const chunks = []; let size = 0;
      for await (const chunk of ctx.attachments.readFileStream(descriptor)) {
        size += chunk.length; if (size > 32 * 1024 * 1024) throw new Error('Attachment exceeds 32 MiB');
        chunks.push(Buffer.from(chunk));
      }
      return Buffer.concat(chunks);
    },
  };
  const provider = createDeepseekProvider({ runtime, ...(config.runtimeDir ? { runtimeDirs: [config.runtimeDir] } : {}),
    onError: error => ctx.logger.warn('Co² host: %s', error.code ?? 'provider_error') });
  provider.start();
  ctx.effect(() => () => provider.stop(), 'co2: host connection');
  ctx.mcpManager.register('co2', {
    transport: 'stdio', command: harnessNode(),
    // co2_wait allows 300 seconds; the native MCP default is only 60 seconds.
    toolCallTimeoutMs: 310_000,
    args: [fileURLToPath(new URL('./server/co2-agent-mcp.mjs', import.meta.url))],
    env: { CO2_AGENT_NAME: 'DeepSeek Harness' },
  });
}
