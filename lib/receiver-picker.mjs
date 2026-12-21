import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { claimReceiverImport, parseImportLink } from './import-handoff.mjs';
import { connectedImportTargets } from './host-import-bridge.mjs';
import { localImportTarget, createImportedSession } from './receiver-import.mjs';
import { CODEX_IMPORT, codexImportHandlers } from './codex-import.mjs';
import { CLAUDE_IMPORT, claudeImportHandlers } from './claude-code-import.mjs';

async function localTargets(runtimeDir, encrypted) {
  const codex = localImportTarget(CODEX_IMPORT, codexImportHandlers(runtimeDir));
  // Older links retain their original recipient. Never send an unsealed
  // legacy transfer to an extension.
  if (!encrypted) return [codex];
  return [codex, localImportTarget(CLAUDE_IMPORT, claudeImportHandlers(runtimeDir)),
    ...await connectedImportTargets(runtimeDir).catch(() => [])];
}

const exact = (input, keys) => input && typeof input === 'object' && !Array.isArray(input)
  && keys.length === Object.keys(input).length && keys.every(key => Object.hasOwn(input, key));
async function available(target) {
  try { return (await target.request('sessions/importStatus')).available === true; }
  catch { return false; }
}

// One process per local confirmation. Neither the URL nor the wire format
// of a guest claim carries the list, target, paths or a replayable receipt.
export function createImportPicker({ runtimeDir, link, targets = localTargets, claim = claimReceiverImport,
  findHarness, harnessWaitMs = 12000, summarize = () => '' }) {
  if (!path.isAbsolute(runtimeDir)) throw new Error('Invalid runtime directory');
  const { origin, key } = parseImportLink(link);
  const encrypted = Boolean(key);
  let choices = [], consumed = false, saved, selected, busy = false, canOpenHarness = false;
  const fail = error => ({ phase: 'error', error });
  async function refresh({ changed = false, waiting = false } = {}) {
    const deadline = performance.now() + harnessWaitMs;
    let providers = await targets(runtimeDir, encrypted), readyHarness;
    // The native shell can open the installed app on a separate click. Wait
    // for its owner window without relaunching other agents' CLI probes or
    // touching the guest ticket. A process alone cannot receive an import.
    while (waiting && performance.now() < deadline) {
      const harness = providers.filter(p => p.id === 'deepseek-harness');
      if (harness.length === 1 && await available(harness[0])) {
        readyHarness = harness[0];
        break;
      }
      await delay(350);
      providers = await targets(runtimeDir, encrypted);
    }
    const ready = await Promise.all(providers.map(p => p === readyHarness || available(p)));
    // Do not pick an arbitrary instance if two Desktops advertise the same id.
    choices = providers.filter((p, i) => ready[i] && providers.every((q, j) => !ready[j] || i === j || q.id !== p.id));
    canOpenHarness = false;
    if (encrypted && findHarness && !choices.some(p => p.id === 'deepseek-harness')) {
      try { canOpenHarness = Boolean(await findHarness()); } catch { /* Other targets are still usable. */ }
    }
    return { phase: 'choose', origin, targets: choices.map(({ id, name }) => ({ id, name })), changed,
      ...(canOpenHarness ? { canOpenHarness: true } : {}) };
  }
  return async input => {
    if (busy) return fail('busy');
    busy = true;
    try {
      if (input?.action === 'reveal' && exact(input, ['action']) && saved) {
        const { importId, sessionId } = saved;
        let opened = false;
        try { opened = (await selected.request('sessions/revealImported', { importId, sessionId })).opened === true; }
        catch { /* Preserve the verified save even if Desktop disconnected. */ }
        return { ...saved, opened };
      }
      if (consumed) return fail('consumed');
      if (input?.action === 'refresh' && exact(input, ['action'])) return await refresh();
      if (input?.action === 'waitForHarness' && canOpenHarness && exact(input, ['action'])) return await refresh({ waiting: true });
      if (input?.action !== 'import' || !exact(input, ['action', 'target'])) return fail('invalid');
      selected = choices.find(p => p.id === input.target);
      if (!selected || !await available(selected)) return await refresh({ changed: true });
      consumed = true;
      let transfer;
      try { transfer = await claim(link); }
      catch { return fail('claim'); }
      finally { link = null; }
      try {
        const { importId, sessionId, title, attachments } = await createImportedSession({ ...transfer, runtimeDir }, selected);
        saved = { phase: 'saved', id: selected.id, name: selected.name, importId, sessionId, title,
          workspace: path.join(runtimeDir, 'imported-projects', importId),
          attachmentSummary: summarize(transfer.snapshot.version, attachments) };
        return saved;
      } catch (error) {
        return fail(error.outcome === 'unknown' ? 'unknown' : 'notSubmitted');
      }
    } finally { busy = false; }
  };
}
