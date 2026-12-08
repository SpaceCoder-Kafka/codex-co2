#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { checkWindowsUpdate, downloadWindowsUpdate } from '../lib/windows-updates.mjs';

// This worker only reads its own bundle manifest and a directory created by
// the native manager. The web page never supplies a feed, installer URL or path.
const publish = value => process.stdout.write(JSON.stringify(value) + '\n');
try {
  const [action, directory, ...extra] = process.argv.slice(2);
  if (!['check', 'download'].includes(action) || extra.length || !directory || !path.isAbsolute(directory)) throw new Error('Invalid Windows updater invocation');
  const resources = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const manifest = JSON.parse(await fs.readFile(path.join(resources, 'manifest.json'), 'utf8'));
  publish({ type: 'state', phase: 'checking' });
  const candidate = await checkWindowsUpdate(manifest, { windowsBuild: Number(os.release().split('.')[2]) });
  if (!candidate || action === 'check') {
    publish({ type: 'result', candidate: candidate ? { version: candidate.version, build: candidate.build, channel: candidate.channel } : null });
  } else {
    publish({ type: 'state', phase: 'downloading', progress: 0 });
    let lastProgress = 0;
    const result = await downloadWindowsUpdate(candidate, directory, { progress: progress => {
      if (Date.now() - lastProgress >= 100 || progress === 1) { lastProgress = Date.now(); publish({ type: 'state', phase: 'downloading', progress }); }
    } });
    publish({ type: 'result', candidate: { version: candidate.version, build: candidate.build, channel: candidate.channel }, ...result });
  }
} catch (error) {
  publish({ type: 'error', code: error.code === 'WINDOWS_UPDATE_UNSUPPORTED' ? error.code : 'WINDOWS_UPDATE_FAILED' }); process.exitCode = 1;
}
