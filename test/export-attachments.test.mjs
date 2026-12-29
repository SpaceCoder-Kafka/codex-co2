import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import { parseHTML } from 'linkedom';
import MarkdownIt from 'markdown-it';
import { strFromU8, unzipSync } from 'fflate';
import { installPreviewMarkup } from '../lib/preview-markup.mjs';
import { ownerExporter, selectedManifest } from '../lib/conversation-export.mjs';
import { openCodexRpcSession } from '../lib/codex-provider.mjs';
import { activityDetail, activityItem } from '../lib/thread-activities.mjs';
import { attachmentType, DEFAULT_EXPORT_POLICY, exportPolicy } from '../lib/export-policy.mjs';
import { importManifestFromGuestView } from '../lib/import-handoff.mjs';
import { choose, htmlFile, markdownFile, resources } from '../public/export.mjs';

const original = Uint8Array.of(0, 1, 254, 255);
const ref = { id: 'a'.repeat(64), kind: 'download', name: 'report.zip' };
const dataURL = 'data:image/png;base64,AQID';
const report = { ...ref, name: '指南 (2).md', kind: 'markdown', syntax: 'link', index: 0, label: '指南' };
const archive = { ...ref, id: 'b'.repeat(64), syntax: 'link', index: 1, label: '备份' };
const missing = { ...ref, id: 'c'.repeat(64), name: 'missing.docx', kind: 'docx', syntax: 'link', index: 2 };
const item = {
  role: 'assistant',
  text: '[指南](</synthetic/指南 (2).md#第一节> "Section") · [备份](/synthetic/report.zip) · [文档](/synthetic/missing.docx)\n\n'
    + '[内部文件](/synthetic/.coop/private.md) · [记录](/synthetic/.coop/stage/record.zip)\n\n'
    + '\x60[备份](/synthetic/report.zip)\x60 · [网站](https://example.invalid/x.zip)',
  files: [report, archive, missing],
};
const unique = { role: 'user', text: '', files: [
  { ...ref, id: 'd'.repeat(64), name: '../../report.zip' },
  { ...ref, id: 'e'.repeat(64), name: 'empty.csv', kind: 'table' },
] };
const source = { file: async file => {
  if (file.id === missing.id) throw Error('removed');
  if (file.name === 'empty.csv') return '';
  if (file.id === report.id) return Buffer.from('中文正文').toString('base64');
  return original;
} };

test('file-only Markdown archives keep original bytes, names, links and fragments without mistaking code for an attachment', async () => {
  const items = [item, unique];
  const assets = await resources(items, source, {});
  const file = markdownFile({ title: 'Export', items, assets });
  assert.equal(file.name, 'Export.zip');
  const archive = unzipSync(file.data);
  const text = strFromU8(archive['Export.md']);
  assert.equal(strFromU8(archive['assets/file-1-指南 (2).md']), '中文正文');
  assert.deepEqual(archive['assets/file-2-report.zip'], original);
  assert.deepEqual(archive['assets/file-3-report.zip'], original);
  assert.deepEqual(archive['assets/file-4-empty.csv'], new Uint8Array());
  assert.equal(Object.keys(archive).length, 5);
  assert.match(decodeURIComponent(text), /\[指南\]\(assets\/file-1-指南 \(2\).md#第一节 "Section"\)/);
  assert.ok(text.includes('[备份](assets/file-2-report.zip)'));
  assert.ok(text.includes('\x60[备份](/synthetic/report.zip)\x60'));
  assert.ok(text.includes('[网站](https://example.invalid/x.zip)'));
  assert.match(text, /附件不可用 · missing.docx/);
  assert.equal(text.match(/受保护的本机文件，未导出/g).length, 2);
  assert.doesNotMatch(text, /\.coop|#attachment|\/synthetic\/missing/);
});

async function installExportDOM(t) {
  const { document } = parseHTML('<!doctype html><html><body></body></html>');
  const window = { markdownit: MarkdownIt, Co2Previews: { installPreviewMarkup } };
  vm.runInNewContext(await fs.readFile(new URL('../public/markdown.js', import.meta.url), 'utf8'), { window, document, URL });
  Object.assign(globalThis, { window, document });
  t.after(() => { delete globalThis.window; delete globalThis.document; });
}

test('HTML contains download-only data links, readable omissions and no external fetches or executable file markup', async t => {
  await installExportDOM(t);
  const items = [item, unique, { role: 'user', text: '', files: [{ ...ref, id: 'unsafe', name: '../<img onerror="bad">.html' }] }];
  const assets = await resources(items, source, {});
  const file = await htmlFile({ title: 'Test', items, assets }, async (_, options) => {
    assert.deepEqual(options, { offline: true }); return () => {};
  });
  const page = parseHTML(file.data).document;
  const links = [...page.querySelectorAll('a[download]')];
  assert.equal(links.length, 5);
  const bytes = links.map(link => {
    const href = link.getAttribute('href');
    assert.ok(href.startsWith('data:application/octet-stream;base64,'));
    assert.doesNotMatch(link.getAttribute('download'), /[/\\<>"]/);
    return Buffer.from(href.split(',')[1], 'base64');
  });
  assert.equal(bytes[0].toString(), '中文正文');
  assert.match(links[0].textContent, /指南.*下载/);
  assert.deepEqual(bytes[1], Buffer.from(original));
  assert.deepEqual(bytes[2], bytes[1]);
  assert.equal(bytes[3].length, 0);
  assert.doesNotMatch(file.data, /\.coop|<img onerror|\/synthetic\/missing/);
  assert.match(page.querySelector('section').textContent, /受保护的本机文件，未导出/);
  assert.equal(page.querySelectorAll('script').length, 1);
  assert.match(file.data, /default-src 'none'/);
});

test('HTML, Markdown and Agent import include only explicitly selected tool errors, never native notices or their handles', async t => {
  await installExportDOM(t);
  const makeTool = (id, message) => activityItem({ id, type: 'mcpToolCall', server: 'synthetic', tool: 'lookup',
    status: 'failed', error: { message, stack: 'private-stack' } }, Buffer.alloc(32, 7));
  const selected = makeTool('one', 'Selected tool failure'), omitted = makeTool('two', 'Other tool failure');
  const stub = tool => ({ ...JSON.parse(JSON.stringify(tool)), turnId: 'first' });
  const handles = { ref: 'd'.repeat(64), version: 'e'.repeat(64), totalChars: 4455 };
  const snapshot = { type: 'snapshot', status: 'idle', title: 'Synthetic export', items: [
    { id: 'q', role: 'user', text: 'First question', turnId: 'first', turnStatus: 'failed' },
    stub(selected), stub(omitted),
    { id: 'next', role: 'user', text: 'Next question', turnId: 'next', turnStatus: 'interrupted' },
  ], notices: [
    { kind: 'failed', turnId: 'first', text: 'Native quota failure', retryAt: '2026-12-25T12:00:00Z', ...handles },
    { kind: 'paused', turnId: 'next', text: 'Native pause' },
    { kind: 'tool', turnId: 'first', itemId: selected.id, text: 'Tool preview only' },
  ] };
  const view = choose(snapshot);
  assert.deepEqual([...view.checked], [0, 3]);
  const check = async (view, include) => {
    const indices = [...view.checked].sort((a, b) => a - b), items = indices.map(i => view.items[i]);
    const reads = [];
    const detail = item => {
      reads.push(item.detailId);
      return JSON.parse(activityDetail(item.id === selected.id ? selected : omitted).bytes);
    };
    const args = async format => ({ title: view.title, items,
      assets: await resources(items, { detail }, view, undefined, undefined, format) });
    const html = await htmlFile(await args('html'), async () => () => {});
    const md = markdownFile(await args('md'));
    const manifest = await selectedManifest(snapshot, { title: view.title, indices }, detail);
    assert.deepEqual(reads, include ? Array(3).fill(selected.detailId) : []);
    for (const text of [html.data, strFromU8(md.data), JSON.stringify(manifest)]) {
      assert.match(text, /First question/);
      assert.equal(text.match(/Selected tool failure/g)?.length ?? 0, include ? 1 : 0);
      assert.doesNotMatch(text, /Other tool failure|private-stack|Native quota failure|2026-12-25|Native pause|Tool preview only/);
      for (const id of [handles.ref, handles.version, selected.detailId, omitted.detailId]) assert.ok(!text.includes(id));
    }
    if (include) {
      assert.match(parseHTML(html.data).document.querySelector('details code').textContent, /Selected tool failure/);
      assert.match(manifest.messages[1].text, /历史执行记录.*tool/);
    }
  };
  await check(view, false);
  view.checked.add(1);
  await check(view, true);
  const changed = choose({ ...snapshot, items: snapshot.items.with(1, stub(makeTool('one', 'Changed error'))) }, view);
  assert.equal(changed.checked.has(1), false, 'a changed tool detail needs a fresh selection');
  view.checked.delete(1);
  await check(view, false);
});

test('file exports fetch only eligible originals once, prefer paired images and never upgrade previews or URLs', async () => {
  const img = { id: 'p', name: 'image.png' };
  const pair = { ...ref, previewImageId: img.id, name: 'image.png' };
  const items = [{ role: 'user', text: '', images: [img, { ...img, id: 'r', url: 'https://example.invalid/a.png' }],
    files: [pair, { ...ref, id: 'blocked', preview: 'source' }, { ...ref, id: 'url', url: 'https://example.invalid' }] }];
  const reads = [];
  const load = {
    image: async file => { reads.push(file.id); return dataURL; },
    file: async file => { reads.push(file.id); return original; },
  };
  const assets = await resources([...items, ...items], load, {});
  assert.deepEqual(reads, ['p']);
  const files = unzipSync(markdownFile({ title: 'Image', items, assets }).data);
  assert.deepEqual(Object.keys(files), ['assets/image-1.png', 'Image.md']);
  const fallback = await resources(items, { ...load, image: () => null }, {});
  assert.deepEqual(fallback.get(pair.id), original);
  const policy = exportPolicy({ formats: ['md', 'agent'], attachments: ['other'] });
  reads.length = 0;
  await assert.rejects(resources(items, { ...load, exportPolicy: policy }, {}), /导出设置/);
  const none = await resources(items, { ...load, exportPolicy: policy }, {}, undefined, undefined, 'md');
  assert.deepEqual(reads, []);
  assert.equal(none.size, 0);
  const omitted = markdownFile({ title: 'None', items, assets, policy });
  assert.equal(omitted.name, 'None.md');
  assert.match(strFromU8(omitted.data), /已按导出设置排除/);
});

test('category exclusions also cover both legacy and selected Agent manifests, including attachment-only messages', async () => {
  const policy = exportPolicy({ formats: ['agent'], attachments: ['document'] });
  const snapshot = { type: 'snapshot', status: 'idle', capabilities: ['file-original'], title: 'synthetic', items: [item, unique] };
  for (const manifest of [importManifestFromGuestView(snapshot, { policy }),
    await selectedManifest(snapshot, { title: 'test', indices: [0, 1] }, null, policy)]) {
    assert.equal(manifest.messages.length, 2);
    assert.deepEqual(manifest.messages.flatMap(m => m.attachments.filter(f => !f.unavailable).map(f => f.name)),
      [report.name, missing.name]);
  }
  assert.throws(() => importManifestFromGuestView(snapshot, { policy: { ...policy, formats: ['md'] } }), /Agent/);
  const labels = ['A.JPEG', 'a.md', 'a.csv', 'a.pptx', 'a.tar.gz', 'a.mp4', 'a.py', 'a.trace'];
  assert.deepEqual(labels.map(name => attachmentType({ name })), DEFAULT_EXPORT_POLICY.attachments);
  assert.equal(attachmentType({ name: 'ambiguous', previewImageId: 'x' }), 'image');
});

test('manager serves version-bound originals only from the selected private projection and rechecks live settings', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'co2-export-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const md = path.join(dir, 'guide.md'), zip = path.join(dir, 'sample.zip');
  const bulk = Buffer.alloc(65538, 127);
  await fs.writeFile(md, 'synthetic guide'); await fs.writeFile(zip, bulk);
  class Rpc extends EventEmitter {
    async request(method, { threadId }) {
      assert.ok(['thread/read', 'thread/resume'].includes(method));
      const items = [
        { type: 'userMessage', id: 'q', content: [{ type: 'text', text: 'question' }, { type: 'localFile', path: zip }] },
        { type: 'agentMessage', id: 'a', text: '[guide](<' + md + '#reading>)' },
      ];
      return { thread: { id: threadId, name: 'Synthetic only', turns: [{ id: 't', status: 'completed', items }], status: { type: 'idle' } } };
    }
    close() {}
  }
  const session = await openCodexRpcSession({ threadId: 'test', openRpc: async () => new Rpc() });
  t.after(() => session.close());
  let policy = DEFAULT_EXPORT_POLICY, acquired = 0;
  const frames = [], manager = ownerExporter({ acquire: async () => { acquired++; return { session, release() {} }; },
    send: frame => frames.push(frame), getExportPolicy: () => policy, runtimeDir: dir, receive: () => assert.fail('unexpected import') });
  t.after(() => manager.close());
  const call = async (msg, fail = false) => {
    await manager.handle(msg);
    const replies = frames.splice(0);
    if (fail) return assert.ok(replies.at(-1).error, JSON.stringify(msg));
    assert.equal(replies.at(-1).error, undefined, JSON.stringify(msg));
    assert.equal(replies.at(-1).done, true);
    return JSON.parse(replies.map(f => f.chunk).join(''));
  };
  const open = { type: 'export-open', threadId: 'test' };
  const view = await call(open);
  const file = { type: 'export-file', id: view.items[0].files[0].id, version: view.version, format: 'md' };
  assert.deepEqual(Buffer.from(await call(file), 'base64'), bulk);
  assert.equal(Buffer.from(await call({ ...file, id: view.items[1].files[0].id }), 'base64').toString(), 'synthetic guide');
  for (const invalid of [{ path: md }, { id: ref.id }, { version: 'stale' }, { format: 'agent' }])
    await call({ ...file, ...invalid }, true);
  policy = exportPolicy({ formats: ['md'], attachments: ['document'] });
  await call(file, true);
  const next = await call(open);
  await call({ ...file, version: next.version }, true);
  await call({ ...file, version: next.version, id: next.items[1].files[0].id, format: 'html' }, true);
  await call({ type: 'export-authorize', version: next.version, format: 'html' }, true);
  await call({ type: 'export-authorize', version: next.version, format: 'md' });
  await call({ type: 'export-import', confirmed: true, title: 'Blocked', indices: [0], version: next.version }, true);
  policy = exportPolicy({ formats: [], attachments: [] });
  await call(open, true);
  assert.equal(acquired, 1);
});
