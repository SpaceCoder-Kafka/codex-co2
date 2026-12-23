import path from 'node:path';
import { createInterface } from 'node:readline';
import { parseImportLink, claimReceiverImport } from '../lib/import-handoff.mjs';

function attachmentSummary(version, counts, language) {
  const en = language === 'en', tw = language === 'zh-TW';
  if (version === 1) return en ? 'The sharing app provided a text-only snapshot.'
    : tw ? '分享端提供的是純文字快照。' : '分享端提供的是纯文字快照。';
  if (!counts || !(counts.saved || counts.missing || counts.remote)) return '';
  const details = [];
  if (counts.saved) details.push(en ? `Files saved: ${counts.saved}` : tw ? `已儲存 ${counts.saved} 個附件` : `已保存 ${counts.saved} 个附件`);
  if (counts.remote) details.push(en ? `External images linked: ${counts.remote}` : tw ? `保留 ${counts.remote} 個外部圖片連結` : `保留 ${counts.remote} 个外部图片链接`);
  if (counts.missing) details.push(en ? `Files unavailable: ${counts.missing} (see the original messages)` : tw ? `${counts.missing} 個附件未儲存，詳見對應訊息` : `${counts.missing} 个附件未保存，详见对应消息`);
  if (counts.reshareUnavailable) details.push(en ? 'Local links work, but re-sharing this conversation will not include the original files'
    : tw ? '本機連結仍可使用，重新分享此會話時不會附上原件' : '本机链接仍可使用，重新分享此会话时不会附上原件');
  return details.join(en ? '. ' : '。') + (en ? '.' : '。');
}

// Keep the selected connection and verified result in this private pipe's
// lifetime only. The first frame supplies the URL, never a target.
async function picker(runtimeDir) {
  const { createImportPicker } = await import('../lib/receiver-picker.mjs');
  const { findHarnessCli } = await import('../lib/deepseek-plugin-install.mjs');
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let dispatch;
  for await (const line of lines) {
    if (Buffer.byteLength(line) > 4096) throw new Error('frame length');
    const input = JSON.parse(line);
    let reply;
    if (!dispatch) {
      if (!input || Object.keys(input).length !== 1 || typeof input.link !== 'string') throw new Error('link');
      dispatch = createImportPicker({ runtimeDir, link: input.link, findHarness: findHarnessCli,
        summarize: (version, counts) => attachmentSummary(version, counts, process.env.CO2_RECEIVER_LANGUAGE) });
      reply = await dispatch({ action: 'refresh' });
    } else {
      reply = await dispatch(input);
    }
    process.stdout.write(JSON.stringify(reply) + '\n');
  }
}

// The native shell writes the one-time link through stdin. Inspecting it must
// not contact the sharing host: the user first confirms the displayed origin.
const [action, runtimeDir] = process.argv.slice(2);
if (action === 'picker') {
  try { await picker(runtimeDir); }
  catch {
    process.stdout.write(JSON.stringify({ phase: 'error', error: 'invalid' }) + '\n');
    process.exitCode = 1;
    process.stdin.destroy();
  }
} else {
  await legacyReceiver();
}

async function legacyReceiver() {
  let failure = '无效的会话导入链接。';
  try {
    let raw = '';
    for await (const chunk of process.stdin) {
      raw += chunk.toString('utf8');
      if (Buffer.byteLength(raw) > 4096) throw new Error('link length');
    }
    const { origin } = parseImportLink(raw);
    let result;
    if (action === 'inspect') {
      result = { origin };
    } else if (action === 'import' && path.isAbsolute(runtimeDir ?? '')) {
      failure = '无法取得会话内容。请返回访客网页，重新点击导入。';
      const { snapshot, fetchAsset } = await claimReceiverImport(raw);
      failure = '导入未完成，请检查本机 Codex 是否正在运行。';
      const { importReceiverSnapshot } = await import('../lib/receiver-import.mjs');
      const { threadId, attachments } = await importReceiverSnapshot({ snapshot, runtimeDir, fetchAsset });
      if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(threadId)) throw new Error('thread ID');
      result = { threadId };
      const summary = attachmentSummary(snapshot.version, attachments, process.env.CO2_RECEIVER_LANGUAGE);
      if (summary) result.attachmentSummary = summary;
    } else throw new Error('operation');
    process.stdout.write(JSON.stringify(result));
  } catch (error) {
    // Normal transport errors may contain the whole link. Only propagate
    // explicitly user-facing errors produced by the receiver.
    process.stdout.write(JSON.stringify({ error: error.safeMessage || failure }));
    process.exitCode = 1;
  }
}
