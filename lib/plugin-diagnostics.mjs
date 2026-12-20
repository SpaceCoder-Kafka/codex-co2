// The Agent and bridge can share one failed registration. Keep its structural
// cause separate from the public error and attribute it at each caller.
const details = new WeakMap();

function marketplaceIssue(stderr, current) {
  const lines = stderr.replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/);
  const header = lines.findIndex(line => /^(?:Error: )?failed to load (?:configured )?marketplace(?: snapshot)?\(s\):$/.test(line));
  if (header < 0) return;
  const scopes = new Set();
  let issueCount = 0, missingManifests = 0;
  for (const line of lines.slice(header + 1)) {
    const match = /^- `([^`]+)` at /.exec(line);
    if (!match) continue;
    issueCount++;
    const name = match[1];
    scopes.add(name === current ? 'current-co2' : /^codex-co2-local-[a-f0-9]{12}$/.test(name) ? 'other-co2' : 'other');
    if (line.endsWith(': marketplace root does not contain a supported manifest')) missingManifests++;
  }
  return { reason: missingManifests ? 'manifest-missing' : 'marketplace-load-failed',
    ...(issueCount && { issueCount, missingManifests, marketplaceScope: scopes.size === 1 ? [...scopes][0] : 'mixed' }) };
}

function classify(cause, current) {
  const code = cause?.code;
  if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return { reason: 'output-limit' };
  if (cause?.killed || code === 'ETIMEDOUT') return { reason: 'timeout' };
  if (['EACCES', 'EPERM', 'ENOENT', 'EROFS', 'ENOSPC', 'EIO'].includes(code)) return { reason: 'system-error', systemCode: code };
  if (cause instanceof SyntaxError || cause instanceof TypeError) return { reason: 'invalid-response' };
  const stderr = typeof cause?.stderr === 'string' ? cause.stderr.slice(0, 65536) : '';
  const issue = marketplaceIssue(stderr, current);
  if (issue) return issue;
  if (/unexpected argument|unrecognized subcommand|unknown (option|command)/i.test(stderr)) return { reason: 'unsupported-command' };
  if (/permission denied|operation not permitted|read.only file system/i.test(stderr)) return { reason: 'permission-denied' };
  if (/failed to (load|parse).*config|invalid config/i.test(stderr)) return { reason: 'configuration-error' };
  return { reason: 'failed' };
}

export function describePluginError(error, operation, cause, current) {
  try {
    const exitCode = cause?.code;
    details.set(error, details.get(cause) ?? { operation, ...classify(cause, current),
      ...(Number.isInteger(exitCode) && exitCode >= 0 && exitCode <= 255 && { exitCode }) });
  } catch { /* Diagnostics must not replace the original failure. */ }
  return error;
}

export function pluginFailure(error, plugin, code, phase) {
  const detail = details.get(error);
  if (detail?.reason === 'manifest-missing') code = 'DESKTOP_MARKETPLACE_MANIFEST_MISSING';
  else if (detail?.operation === 'marketplace-list') code = 'DESKTOP_MARKETPLACE_LIST_FAILED';
  else if (detail?.operation === 'marketplace-add') code = 'DESKTOP_MARKETPLACE_ADD_FAILED';
  return { event: 'plugin-failure', plugin, code, ...(phase && { phase }), ...detail };
}
