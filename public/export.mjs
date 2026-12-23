import { zipSync, strToU8 } from 'fflate';
import { historyView } from '../lib/history-view.mjs';
import { markdownRefs, rebind } from '../lib/markdown-references.mjs';
import { allowsAttachment, DEFAULT_EXPORT_POLICY, exportPolicy, fileDestination } from '../lib/export-policy.mjs';

const t = (source, values = {}) => globalThis.Co2I18n?.t(source, values) ??
  source.replace(/\{(\w+)\}/g, (match, key) => values[key] ?? match);
const node = (tag, text, cls) => {
  const el = document.createElement(tag);
  if (text != null) el.textContent = text;
  if (cls) el.className = cls;
  return el;
};
const nonce = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), v => v.toString(16).padStart(2, '0')).join('');
const partial = () => t('部分会话历史或执行详情未能取得。');
const coverage = (view, items) => {
  if (view.canLoadHistory) return '只包含当前共享页面已显示的内容，较早消息可能缺失，首条消息可能不完整。';
  if (view.historyTruncated) return view.historyId ? '分享端未能提供完整历史，部分消息可能缺失。' : partial();
  if (view.historyDetailsOmitted && items.some(activity)) return t('部分执行详情不可用。');
  return '';
};
const activity = item => item.role === 'activity';
export const defaultChoice = item => !activity(item) && item.phase !== 'commentary';
const role = item => activity(item) ? t('执行记录') : item.role === 'user' ? t('用户') : item.phase === 'commentary' ? t('进度') : t('助手');
const clean = s => s.replace(/\s+/g, ' ').trim();
const label = item => clean(item.text.trim().split(/\r?\n/, 1)[0].replace(/^#+\s*/u, '')).slice(0, 60) || item.images?.[0]?.name || item.files?.[0]?.name || role(item);
export function fileStem(title) {
  const stem = title.replace(/[\\/:*?"<>|\p{Cc}\p{Cf}]/gu, '_').trim().replace(/^\.+|[. ]+$/g, '');
  const safe = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(stem) ? '_' + stem : stem;
  return Array.from(safe).slice(0, 58).join('') || 'Co²';
}
export function choose(snapshot, previous) {
  const items = snapshot.items;
  const known = new Map(previous?.items.map((item, i) => [item.id, i]));
  const checked = new Set(), updated = new Set();
  items.forEach((item, i) => {
    const index = known.get(item.id);
    const old = previous?.items[index];
    // Completing the clipped first reply preserves its previous check state.
    // Edits to a message still require a fresh selection.
    const restored = old && snapshot.historyId && !previous.historyId && old.role === item.role
      && old.phase === item.phase && item.text.length > old.text.length && item.text.endsWith(old.text);
    if (old && !restored && (old.text !== item.text || old.role !== item.role || old.phase !== item.phase ||
        old.detailId !== item.detailId || JSON.stringify(old.images) !== JSON.stringify(item.images) ||
        JSON.stringify(old.files) !== JSON.stringify(item.files))) {
      updated.add(i);
    } else if (old ? previous.checked.has(index) : defaultChoice(item)) checked.add(i);
  });
  return { ...snapshot, checked, updated };
}
const escapeLabel = s => clean(s).replace(/[\\\[\]<>*_!&|\x60]/g, '\\$&');
function detailText(detail) {
  if (!detail) return t('执行详情不可用');
  return [detail.title, [detail.status, detail.exitCode != null ? 'exit ' + detail.exitCode : ''].filter(Boolean).join(' · '),
    detail.text, ...(detail.steps ?? []).map(s => '[' + s.status + '] ' + s.step),
    ...(detail.files ?? []).map(f => f.kind + ' ' + f.path + '\n' + f.diff),
    detail.truncated || detail.invalidChanges ? t('部分详情已省略') : ''].filter(Boolean).join('\n');
}
function bytesFromBase64(value) {
  if (Uint8Array.fromBase64) return Uint8Array.fromBase64(value);
  const raw = atob(value), bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}
function base64FromBytes(bytes) {
  if (bytes.toBase64) return bytes.toBase64();
  const parts = [];
  // Split on complete base64 triplets and keep spread arguments bounded.
  for (let i = 0; i < bytes.length; i += 24576)
    parts.push(btoa(String.fromCharCode(...bytes.subarray(i, i + 24576))));
  return parts.join('');
}
export async function resources(items, source, snapshot, stopped = () => false, progress = () => {}, format = 'html') {
  const results = new Map(), policy = exportPolicy(source.exportPolicy);
  if (!fileDestination(policy, format)) throw Error(t('导出设置已更改，请重新选择。'));
  for (const [index, item] of items.entries()) {
    if (stopped()) break;
    if (activity(item) || item.images?.length || item.files?.length) progress(index + 1);
    if (activity(item)) {
      try { results.set(item, detailText(await source.detail(item, snapshot))); }
      catch { results.set(item, detailText(null)); }
      continue;
    }
    for (const ref of item.images ?? []) {
      if (stopped()) break;
      if (results.has(ref.id) || !allowsAttachment(policy, ref, true)) continue;
      let url;
      try { if (!ref.url) url = await source.image(ref, snapshot, format); } catch { /* See the inline warning. */ }
      results.set(ref.id, /^data:image\/(?:png|jpeg|webp|gif);base64,[a-z0-9+/]+=*$/i.test(url) ? url : null);
    }
    for (const ref of item.files ?? []) {
      if (stopped()) break;
      if (results.has(ref.id) || results.get(ref.previewImageId) || ref.url || !allowsAttachment(policy, ref)) continue;
      let bytes;
      try {
        const original = await source.file(ref, snapshot, format);
        bytes = typeof original === 'string' ? bytesFromBase64(original) : original;
      } catch { /* An inaccessible original must not discard the rest of the export. */ }
      results.set(ref.id, bytes instanceof Uint8Array ? bytes : null);
    }
  }
  return results;
}
function binding(ref) {
  if (ref.linkIndex != null) return { syntax: 'link', index: ref.linkIndex };
  if (ref.index != null) return { syntax: ref.syntax || 'image', index: ref.index };
}
function safeFileName(name) {
  const cleanName = name.split(/[\\/]/).pop().replace(/[^\p{L}\p{M}\p{N} ._()-]/gu, '_').trim().replace(/^\.+|[. ]+$/g, '');
  const extension = cleanName.match(/\.[a-z0-9]{1,16}$/i)?.[0] ?? '';
  const base = cleanName.slice(0, cleanName.length - extension.length);
  return (base ? Array.from(fileStem(base)).slice(0, 52).join('') : 'attachment') + extension;
}
function entries(item, assets, policy) {
  const list = [];
  const add = (ref, image, position = binding(ref)) => {
    const allowed = allowsAttachment(policy, ref, image);
    const data = allowed && !ref.url && assets?.get(ref.id);
    const reason = !allowed ? t('已按导出设置排除') : !assets || data ? '' : image ? t('图片不可用') : t('附件不可用');
    list.push({ ref, image, position, data, reason });
  };
  for (const image of item.images ?? []) {
    if (assets && !assets.get(image.id) && item.files?.some(file => file.previewImageId === image.id && assets.get(file.id))) continue;
    add(image, true);
  }
  for (const file of item.files ?? []) {
    if (file.preview) continue;
    const paired = file.previewImageId && item.images?.find(image => image.id === file.previewImageId);
    if (paired && (!assets || assets.get(paired.id) || !assets.get(file.id))) continue;
    add(file, false, binding(file) ?? (paired && binding(paired)));
  }
  // Runtime paths have no attachment grant. Mark parsed links as unavailable
  // without treating their targets as readable paths or rewriting code examples.
  if (item.role === 'assistant' && /(?:\.|%2e)coop/i.test(item.text)) {
    for (const [syntax, tokens] of Object.entries(markdownRefs(item.text))) {
      tokens.forEach((token, index) => {
        if (list.some(e => e.position?.syntax === syntax && e.position.index === index)) return;
        const url = token.attrGet(syntax === 'link' ? 'href' : 'src') ?? '';
        if (!/^(?:\/(?!\/)|[a-z]:(?:\/|%5c))/i.test(url)) return;
        let path;
        try { path = decodeURIComponent(url.split(/[?#]/, 1)[0]); } catch { return; }
        if (!/[\\/]\.coop[\\/]/i.test(path)) return;
        const name = token.meta?.importLabel?.replace(/^!?\[|\]$/g, '') || path.split(/[\\/]/).pop();
        list.push({ ref: { name }, position: { syntax, index }, reason: t('受保护的本机文件，未导出') });
      });
    }
  }
  return list;
}

function markdownLink(path) {
  return path.split('/').map(encodeURIComponent).join('/').replaceAll('(', '%28').replaceAll(')', '%29');
}
function sectionFragment(token) {
  const href = token?.attrGet('href') ?? '';
  const hash = href.indexOf('#');
  return hash < 0 ? '' : href.slice(hash).replaceAll('(', '%28').replaceAll(')', '%29');
}

export function markdownFile({ title, items, incomplete, assets, policy = DEFAULT_EXPORT_POLICY }) {
  if (!fileDestination(policy, 'md')) throw Error(t('导出设置已更改，请重新选择。'));
  const parts = ['# ' + escapeLabel(title)];
  if (incomplete) parts.push('> ' + (typeof incomplete === 'string' ? incomplete : partial()));
  const files = {}, paths = new Map();
  let images = 0, originals = 0;
  for (const item of items) {
    parts.push('## ' + role(item));
    if (activity(item)) {
      const body = assets.get(item);
      const fence = '~'.repeat([...body.matchAll(/~+/g)].reduce((n, m) => Math.max(n, m[0].length + 1), 3));
      parts.push([fence + (item.kind === 'diff' ? 'diff' : 'text'), body, fence].join('\n'));
      continue;
    }
    let text = item.text;
    const extra = [], replacements = [];
    for (const { ref, position, image, data, reason } of entries(item, assets, policy)) {
      if (data && !paths.has(ref.id)) {
        const path = image ? 'assets/image-' + (++images) + '.' + data.slice(11, data.indexOf(';'))
          : 'assets/file-' + (++originals) + '-' + safeFileName(ref.name);
        files[path] = image ? bytesFromBase64(data.split(',')[1]) : data;
        paths.set(ref.id, markdownLink(path));
      }
      const path = data && paths.get(ref.id), name = escapeLabel(ref.name);
      const fallback = path ? (image ? '!' : '') + '[' + name + '](' + path + ')' : '〔' + reason + ' · ' + name + '〕';
      if (!position) { extra.push(fallback); continue; }
      // Preserve link ordinals while rebinding. A non-image in image syntax
      // must become a download link; missing assets must not leave dead links.
      const replace = !path || !image && position.syntax === 'image';
      const target = replace ? '/co2-export-' + nonce()
        : path + (position.syntax === 'link' ? sectionFragment(markdownRefs(item.text).link[position.index]) : '');
      const changed = rebind(text, position, target, nonce);
      if (changed === null) { extra.push(fallback); continue; }
      text = changed;
      if (replace) replacements.push({ position, fallback });
    }
    if (replacements.length) {
      const tokens = markdownRefs(text);
      for (const { position, fallback } of replacements) {
        const { importLabel, importTail } = tokens[position.syntax][position.index].meta;
        text = text.replace(importLabel + importTail, () => fallback);
      }
    }
    parts.push(text, ...extra);
  }
  const name = fileStem(title), md = strToU8(parts.join('\n\n') + '\n');
  if (!paths.size) return { name: name + '.md', data: md, type: 'text/markdown;charset=utf-8' };
  files[name + '.md'] = md;
  return { name: name + '.zip', data: zipSync(files, { level: 0 }), type: 'application/zip' };
}

// This function runs in the saved file. It has no dependency on the live app.
function reader() {
  const labels = document.querySelector('#theme').dataset;
  const root = document.documentElement;
  document.querySelector('#theme').onclick = () => {
    root.dataset.theme = getComputedStyle(root).colorScheme === 'dark' ? 'light' : 'dark';
  };
  for (const pre of document.querySelectorAll('pre:has(code)')) {
    const copy = document.createElement('button');
    copy.textContent = labels.copy;
    copy.onclick = async () => {
      const code = pre.querySelector('code');
      try { await navigator.clipboard.writeText(code.textContent); copy.textContent = labels.copied; }
      catch {
        const range = document.createRange(); range.selectNodeContents(code);
        const sel = getSelection(); sel.removeAllRanges(); sel.addRange(range);
        copy.textContent = document.execCommand('copy') ? labels.copied : labels.select;
      }
      setTimeout(() => { copy.textContent = labels.copy; }, 1800);
    };
    pre.prepend(copy);
  }
}
const readerCSS = [
  ':root{color-scheme:light;--bg:#fff;--fg:#202220;--soft:#f3f5f6;--muted:#626970;--rule:#dde2e6;--link:#166858}',
  '@media(prefers-color-scheme:dark){:root:not([data-theme]){color-scheme:dark;--bg:#191b1d;--fg:#e4e8eb;--soft:#242729;--muted:#acb4ba;--rule:#393e42;--link:#85d9c1}}',
  ':root[data-theme=dark]{color-scheme:dark;--bg:#191b1d;--fg:#e4e8eb;--soft:#242729;--muted:#acb4ba;--rule:#393e42;--link:#85d9c1}',
  'body{background:var(--bg);color:var(--fg);margin:auto;max-width:1150px;padding:0 4vw 12vh;font:16px/1.8 system-ui,sans-serif;overflow-wrap:anywhere}',
  'header{display:flex;align-items:center;gap:18px;border-bottom:1px solid var(--rule);padding:20px 0}header h1{font-size:22px;line-height:1.45;flex:1}button{font:inherit;font-size:13px;cursor:pointer;border:1px solid var(--rule);background:var(--bg);color:var(--fg);padding:4px 11px;border-radius:8px}',
  'main{display:grid;grid-template-columns:230px minmax(0,1fr);gap:5%;margin-top:32px}nav{align-self:start;position:sticky;top:24px;max-height:88vh;overflow:auto;font-size:14px;padding-right:16px;border-right:1px solid var(--rule)}',
  'nav a{display:block;padding:8px;color:var(--muted);text-decoration:none;border-radius:8px;line-height:1.55}nav a:hover{color:var(--link);background:var(--soft)}nav strong{padding-left:8px}a{color:var(--link)}',
  '.coverage{margin:0 0 28px;padding:10px 14px;border-radius:8px;background:var(--soft)}',
  'article{margin:0 0 32px;scroll-margin-top:28px}article:target{outline:2px solid var(--link);outline-offset:8px;border-radius:10px}article>small,summary,aside{color:var(--muted);font-size:14px}summary{cursor:pointer}.user{margin-left:auto;width:fit-content;max-width:85%;border-radius:20px;padding:12px 20px;background:#202326;color:white}.user a{color:#abe5db}.user small{color:#ccc}',
  'p{margin:.6em 0}article>:last-child{margin-bottom:0}img{max-width:100%;height:auto;border-radius:8px}.mermaid-image{background:white}.table-scroll,math,pre{max-width:100%;overflow:auto}table{border-collapse:collapse}td,th{border:1px solid var(--rule);padding:6px 12px}blockquote{border-left:3px solid var(--rule);padding-left:16px;margin-left:0}',
  'code,pre{font:14px/1.65 ui-monospace,monospace;background:var(--soft);color:var(--fg);border-radius:5px}pre{padding:16px;border:1px solid var(--rule);border-radius:12px}pre button{float:right;margin-left:12px}.hljs-keyword,.hljs-literal{color:light-dark(#8339ac,#dcb9ff)}.hljs-string,.hljs-title{color:var(--link)}.hljs-comment{color:var(--muted)}',
  '@media(max-width:760px){main{display:block;margin-top:16px}nav{position:static;max-height:25vh;border:0;border-bottom:1px solid var(--rule);margin-bottom:28px}}@media print{button,nav{display:none}main{display:block}}',
].join('\n');

export async function htmlFile({ title, items, incomplete, assets, agent, policy = DEFAULT_EXPORT_POLICY }, enhance) {
  if (!fileDestination(policy, 'html')) throw Error(t('导出设置已更改，请重新选择。'));
  const header = node('header'), nav = node('nav'), body = node('section'), main = node('main');
  const theme = node('button', t('浅色 / 深色')); theme.id = 'theme';
  Object.assign(theme.dataset, { copy: t('复制代码'), copied: t('已复制'), select: t('已选中，请复制') });
  header.append(node('h1', title), theme); nav.append(node('strong', t('对话目录')));
  main.append(nav, body);
  if (incomplete) body.append(node('aside', typeof incomplete === 'string' ? incomplete : partial(), 'coverage'));
  let questionTurn, count = 0;
  for (const [i, item] of items.entries()) {
    const article = node('article', null, item.role);
    article.id = 'entry-' + i;
    if (item.role === 'user' || !questionTurn || questionTurn !== item.turnId) {
      const heading = label({ ...item, text: item.text.replace(/\]\([^)]*\)/g, ']') });
      const link = node('a', String(++count).padStart(2, '0') + '  ' + heading);
      link.href = '#' + article.id; nav.append(link);
    }
    questionTurn = item.role === 'user' ? item.turnId : questionTurn;
    body.append(article);
    if (activity(item)) {
      const details = node('details'), pre = node('pre'), code = node('code', assets.get(item));
      if (item.kind === 'diff') code.className = 'language-diff';
      pre.append(code); details.append(node('summary', item.text || t('执行记录')), pre); article.append(details);
      continue;
    }
    article.append(node('small', item.role === 'assistant' && !item.phase?.startsWith('comment') ? agent || t('助手') : role(item)));
    const content = node('div'), attachments = entries(item, assets, policy);
    function put(parent, entry) {
      if (!entry) return false;
      entry.used = true;
      const { ref, data, image, reason } = entry;
      if (!data) {
        parent.append(node('span', '〔' + reason + ' · ' + ref.name + '〕'));
      } else if (image) {
        const img = node('img'); img.src = data; img.alt = ref.name; parent.append(img);
      } else {
        const link = node('a', (ref.label && ref.label !== ref.name ? ref.label + ' · ' : '') + t('下载') + ' ' + ref.name);
        link.setAttribute('download', safeFileName(ref.name));
        link.setAttribute('href', 'data:application/octet-stream;base64,' + base64FromBytes(data));
        parent.append(link);
      }
      return true;
    }
    window.renderMarkdown(content, item.text, {
      renderFile: (parent, index, syntax) => put(parent, attachments.find(e =>
        e.position?.syntax === syntax && e.position.index === index)),
    });
    article.append(content);
    for (const entry of attachments) if (!entry.used) {
      const line = node('div');
      put(line, entry); article.append(line);
    }
  }
  const cleanup = await enhance(body, { offline: true });
  for (const pre of body.querySelectorAll('[data-render-error]')) pre.before(node('aside', pre.dataset.renderError));
  const key = nonce();
  const data = '<!doctype html><html lang="' + (globalThis.Co2I18n?.language ?? 'zh-CN') + '"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<meta name="referrer" content="no-referrer"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; base-uri \'none\'; form-action \'none\'; img-src data:; style-src \'unsafe-inline\'; script-src \'nonce-' + key + '\'">' +
    '<title>' + node('span', title).innerHTML + '</title><style>' + readerCSS + '</style></head><body>' +
    header.outerHTML + main.outerHTML + '<script nonce="' + key + '">(' + reader.toString() + ')()</script></body></html>';
  cleanup();
  return { name: fileStem(title) + '.html', type: 'text/html;charset=utf-8', data };
}

function download(file) {
  const link = node('a');
  link.download = file.name;
  link.href = URL.createObjectURL(new Blob([file.data], { type: file.type }));
  document.body.append(link); link.click(); link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 60000);
}

const paths = {
  file: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z M14 2v6h6 M8 12h8 M8 16h5',
  agent: 'M7 7H5a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-2 M10 14 21 3 M12 3h9v9',
  down: 'm6 9 6 6 6-6', close: 'M6 6l12 12 M6 18 18 6',
  refresh: 'M20 11a8 8 0 1 0-2 6 M20 4v7h-7',
};
function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const path = document.createElementNS(svg.namespaceURI, 'path');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  path.setAttribute('d', paths[name]); svg.append(path);
  return svg;
}
function button(text, handler, cls) {
  const b = node('button', text, cls);
  b.type = 'button'; b.onclick = handler;
  return b;
}
const destination = (agent, policy) => agent ? t('导出到其他 Agent')
  : !policy.formats.includes('md') ? t('导出为 HTML')
  : !policy.formats.includes('html') ? t('导出为 Markdown') : t('导出为 HTML / Markdown');
const choices = policy => [false, true].filter(agent => policy.formats.some(format => (format === 'agent') === agent));
let picker, menu;
function destinations(anchor, policy, select) {
  if (menu) return;
  const list = node('dialog');
  list.id = 'export-menu';
  list.setAttribute('role', 'menu');
  list.setAttribute('aria-label', t('导出'));
  anchor.setAttribute('aria-expanded', 'true');
  function position() {
    const r = anchor.getBoundingClientRect(), w = list.offsetWidth, h = list.offsetHeight;
    const x = anchor.closest('#export-picker') ? r.left : r.right - w;
    const y = r.bottom + h + 16 <= innerHeight ? r.bottom + 6 : r.top - h - 6;
    list.style.left = Math.max(8, Math.min(x, innerWidth - w - 8)) + 'px';
    list.style.top = Math.max(8, y) + 'px';
  }
  function dismiss() {
    window.removeEventListener('resize', position);
    anchor.setAttribute('aria-expanded', 'false');
    list.close(); list.remove(); menu = null;
    anchor.focus({ preventScroll: true });
  }
  const options = choices(policy).map(agent => {
    const b = button(destination(agent, policy), () => {
      dismiss();
      if (anchor.isConnected && !anchor.disabled) select(agent);
    });
    b.setAttribute('role', 'menuitem');
    b.prepend(icon(agent ? 'agent' : 'file'));
    list.append(b);
    return b;
  });
  list.oncancel = e => { e.preventDefault(); dismiss(); };
  list.onclick = e => { if (e.target === list) dismiss(); };
  list.onkeydown = e => {
    const i = options.indexOf(document.activeElement);
    const next = { ArrowDown: (i + 1) % options.length, ArrowUp: (i + options.length - 1) % options.length,
      Home: 0, End: options.length - 1 }[e.key];
    if (typeof next === 'number') { e.preventDefault(); options[next].focus(); }
  };
  menu = dismiss;
  document.body.append(list); list.showModal(); position();
  window.addEventListener('resize', position);
}

// Keep the conversation readable without parsing every long reply in full.
// This preview is independent of the original item used by all destinations.
function messagePreview(item, policy) {
  const content = node('div', null, 'ex-message');
  const body = node('div', null, 'ex-body');
  const full = item.text.trim();
  const snippet = full.slice(0, 200).split(/\r?\n/).slice(0, 4).join('\n');
  function show(text) {
    body.replaceChildren();
    if (window.renderMarkdown) {
      window.renderMarkdown(body, text);
      for (const link of body.querySelectorAll('a')) link.removeAttribute('href');
    } else body.textContent = text;
  }
  show(snippet);
  content.append(body);
  if (snippet.length < full.length) {
    const more = button(t('展开全文'), () => {
      const expanded = more.getAttribute('aria-expanded') !== 'true';
      more.setAttribute('aria-expanded', String(expanded));
      more.textContent = expanded ? t('收起全文') : t('展开全文');
      show(expanded ? item.text : snippet);
      if (!expanded) content.scrollIntoView({ block: 'nearest' });
    }, 'ex-more');
    more.setAttribute('aria-expanded', 'false');
    content.append(more);
  }
  for (const { ref, reason } of entries(item, null, policy)) {
    content.append(node('small', (reason || t('附件')) + ' · ' + ref.name, reason ? 'ex-excluded' : ''));
  }
  return content;
}

function openPicker(source, initialAgent, policy) {
  if (picker) return;
  const modal = node('dialog'); modal.id = 'export-picker';
  modal.setAttribute('aria-label', t('导出会话'));
  const bar = node('div', null, 'ex-bar'), tools = node('div', null, 'ex-tools');
  const rows = node('div', null, 'ex-rows'), status = node('div', null, 'ex-status');
  status.setAttribute('role', 'status');
  const title = node('input'); title.maxLength = 160; title.setAttribute('aria-label', t('导出标题'));
  const formats = node('div', null, 'ex-formats');
  formats.setAttribute('role', 'group'); formats.setAttribute('aria-label', t('导出格式'));
  let agent = initialAgent, format = policy.formats.includes('html') ? 'html' : 'md';
  for (const [value, name] of [['html', 'HTML'], ['md', 'Markdown']]) {
    if (!policy.formats.includes(value)) continue;
    const option = button(name, () => { format = value; reset(); });
    option.value = value; formats.append(option);
  }
  const switchable = choices(policy).length > 1;
  const heading = switchable
    ? button(null, () => destinations(heading, policy, choice => { agent = choice; reset(); }), 'ex-heading')
    : node('div', null, 'ex-heading');
  const headingText = node('span');
  heading.append(headingText);
  if (switchable) { heading.setAttribute('aria-haspopup', 'menu'); heading.append(icon('down')); }
  const foot = node('div', null, 'ex-bar ex-footer'), count = node('span');
  const notice = node('div', null, 'ex-warning'), update = node('div', null, 'ex-update');
  const close = button(null, () => modal.close(), 'ex-close');
  close.setAttribute('aria-label', t('关闭窗口')); close.append(icon('close'));
  const submit = button(t('导出'), run, 'ex-submit');
  const refresh = button(t('刷新'), load); refresh.prepend(icon('refresh'));
  const filters = node('div', null, 'ex-bar ex-filters');
  let view, manual = false, busy = false, confirm = false, stopped = false, changed = false;
  picker = { changed() { changed = true; paint(); }, close() { stopped = true; modal.close(); } };
  function paint() {
    if (stopped) return;
    headingText.textContent = destination(agent, policy);
    formats.hidden = agent || formats.children.length < 2;
    for (const option of formats.children) option.setAttribute('aria-pressed', String(option.value === format));
    update.textContent = changed ? t('会话有更新，刷新可查看') : '';
    const n = view?.checked.size ?? 0;
    if (view && !manual) title.value = !view.historyTruncated && n === view.items.length && view.title
      ? view.title.slice(0, 160) : t('会话摘录') + ' ' + new Date().toLocaleDateString('sv-SE');
    count.textContent = view ? t('已选 {n} / {total} 条', { n, total: view.items.length }) : '';
    for (const control of modal.querySelectorAll('button,input')) control.disabled = busy && control !== close;
    submit.disabled = busy || !n || !title.value.trim();
    submit.textContent = busy ? t('处理中…') : agent
      ? source.agentPicker ? t('选择 Agent') : confirm ? t('确认导入') : t('导入到我的 Codex')
      : format === 'md' ? t('导出 Markdown') : t('导出 HTML');
  }
  function reset() { confirm = false; status.textContent = ''; paint(); }
  function render() {
    rows.replaceChildren();
    let group, turn, process;
    for (const [i, item] of view.items.entries()) {
      const row = node('div', null, 'ex-row ex-' + item.role);
      const hit = node('label', null, 'ex-check'), check = node('input');
      check.type = 'checkbox'; check.checked = view.checked.has(i); check.dataset.index = i;
      check.setAttribute('aria-label', t('选择第 {n} 条{role}', { n: i + 1, role: role(item) }));
      hit.append(check);
      const content = node('div', null, 'ex-content');
      if (view.updated.has(i)) content.append(node('small', t('已更新'), 'ex-updated'));
      if (activity(item)) {
        const detail = node('details'), summary = node('summary', label(item));
        detail.append(summary);
        detail.ontoggle = async () => {
          if (!detail.open || detail.children.length > 1) return;
          const text = node('pre', t('读取执行详情…'));
          detail.append(text);
          try { text.textContent = detailText(await source.detail(item, view)); }
          catch { text.textContent = t('执行详情不可用'); }
        };
        content.append(detail);
      } else content.append(messagePreview(item, policy));
      check.onchange = () => {
        if (check.checked) view.checked.add(i); else view.checked.delete(i);
        reset();
      };
      row.append(hit, content);
      if (!defaultChoice(item)) {
        if (!group || item.turnId !== turn) {
          group = node('details', null, 'ex-process'); process = node('summary'); group.append(process);
          rows.append(group);
        }
        group.append(row); process.textContent = t('执行过程（{n}）', { n: group.children.length - 1 });
      } else { group = null; rows.append(row); }
      turn = item.turnId;
    }
    if (!view.items.length) rows.append(node('p', t('此会话没有可以导出的消息。')));
    notice.textContent = view.canLoadHistory ? '当前只显示部分共享历史。'
      : view.historyDetailsOmitted && !view.historyTruncated ? t('部分执行详情不可用。')
      : view.historyTruncated ? coverage(view, view.items) + ' ' + t('可继续导出已有内容。') : '';
    if (view.canLoadHistory) notice.append(button('加载更早消息', async () => {
      busy = true; confirm = false; status.textContent = '正在加载更早的共享消息…'; paint();
      try {
        await source.loadEarlier();
        if (!stopped) await load();
      } catch (error) { status.textContent = error.message; }
      finally { busy = false; paint(); }
    }));
  }
  for (const [text, predicate] of [[t('全选'), () => true], [t('仅问答'), defaultChoice], [t('取消全选'), () => false]]) {
    filters.append(button(text, () => {
      for (const check of rows.querySelectorAll('input')) {
        const i = Number(check.dataset.index);
        check.checked = predicate(view.items[i]);
        if (check.checked) view.checked.add(i); else view.checked.delete(i);
      }
      reset();
    }));
  }
  async function load() {
    busy = true; changed = confirm = false; status.textContent = t('正在读取会话…'); paint();
    try {
      const snapshot = await source.read();
      if (stopped) return;
      view = choose(snapshot, view);
      render(); rows.scrollTop = 0; status.textContent = view.updated.size ? t('{n} 条消息内容有变化，请重新勾选需要的内容。', { n: view.updated.size }) : '';
    } catch (error) {
      status.textContent = t(error.message);
      view = null; rows.replaceChildren(); notice.textContent = '';
    }
    finally { busy = false; paint(); }
  }
  async function run() {
    if (busy || !view) return;
    const indices = [...view.checked].sort((a, b) => a - b);
    const items = indices.map(i => view.items[i]);
    const name = title.value.trim();
    if (agent && !source.agentPicker && !confirm) {
      status.textContent = t('将所选内容及可获取的附件导入本机 Codex 新会话。执行记录只作为文本保存。');
      confirm = true; paint(); return;
    }
    busy = true; confirm = false; status.textContent = t('正在准备所选内容…'); paint();
    try {
      if (agent) {
        if (items.reduce((sum, item) => sum + strToU8(item.text).length, 0) > 65536)
          throw Error(t('导入清单超过 64 KiB，请减少勾选或改为导出文件。'));
        const result = await source.import({ title: name, version: view.version, indices, confirmed: true });
        if (result?.opened === false) { status.textContent = t('已导入，请在 Codex 中打开新会话。'); return; }
      } else {
        const assets = await resources(items, source, view, () => stopped, index => {
          status.textContent = t('正在准备所选内容…') + ' ' + index + ' / ' + items.length;
        }, format);
        if (stopped) return;
        const args = { title: name, items, incomplete: coverage(view, items), assets, agent: view.host?.name, policy };
        const file = format === 'md' ? markdownFile(args)
          : await htmlFile(args, (await import('/vendor/previews.mjs')).enhanceMarkdown);
        if (!stopped && modal.open) await source.authorize?.(view, format);
        if (!stopped && modal.open) download(file);
      }
      modal.close();
    } catch (error) { status.textContent = error.message ? t(error.message) : t('导出失败，请重试。'); }
    finally { busy = false; paint(); }
  }
  title.oninput = () => { manual = true; reset(); };
  bar.append(heading, close);
  tools.append(title, formats);
  filters.append(update, refresh);
  foot.append(count, submit);
  modal.append(bar, tools, filters, notice, rows, status, foot);
  document.body.append(modal);
  modal.onclose = () => { stopped = true; picker = null; modal.remove(); source.close?.(); };
  modal.showModal(); load();
}

if (typeof window !== 'undefined') window.Co2Export = {
  historyView,
  open(source) {
    const policy = exportPolicy(source.exportPolicy);
    if (!picker && policy.formats.length) destinations(source.anchor, policy, agent => openPicker(source, agent, policy));
  },
  changed: () => picker?.changed(),
  close() { menu?.(); picker?.close(); },
};
