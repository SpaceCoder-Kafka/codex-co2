import { installPreviewMarkup, sourceLink } from '../lib/preview-markup.mjs';

function node(tag, className, text) {
  const element = document.createElement(tag);
  element.className = className;
  if (text) element.textContent = text;
  return element;
}

function sourcePreview({ name, text, line }) {
  const box = node('span', 'source-preview'), header = node('span', 'source-header');
  const body = node('span', 'source-body'), gutter = node('span', 'source-gutter');
  const code = node('span', 'source-code');
  const normalized = text.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length > 1 && lines.at(-1) === '') lines.pop();
  const found = line && line <= lines.length && normalized.length > 0;
  const note = !line ? '主机当前版本 · 只读' : found ? '主机当前版本 · 引用行号可能已变化'
    : '主机当前版本 · 第 ' + line + ' 行已不存在，显示全文';
  header.append(node('strong', 'source-name', name), node('span', 'source-version', note));
  box.append(header, body);
  body.tabIndex = 0;
  body.setAttribute('role', 'region');
  body.setAttribute('aria-label', name + (found ? '，定位到第 ' + line + ' 行' : '，只读'));
  gutter.setAttribute('aria-hidden', 'true');
  if (found) {
    const content = lines[line - 1], target = node('mark', 'source-target', content);
    target.dataset.line = String(line);
    let start = 0;
    for (let i = 0; i < line - 1; i++) start += lines[i].length + 1;
    code.append(normalized.slice(0, start), target, normalized.slice(start + content.length));
  } else code.textContent = normalized || '（空文件）';
  body.append(gutter, code);
  // Keep the DOM bounded even for a megabyte of very short lines.
  const height = 20;
  const numbers = () => {
    const first = Math.floor(body.scrollTop / height);
    const count = Math.min(lines.length - first, Math.ceil(body.clientHeight / height) + 2);
    gutter.style.paddingTop = first * height + 'px';
    gutter.textContent = Array.from({ length: count }, (_, i) => String(first + i + 1)).join('\n');
  };
  body.addEventListener('scroll', numbers, { passive: true });
  requestAnimationFrame(() => {
    if (!body.isConnected) return;
    if (found) body.scrollTop = Math.max(0, (line - 1) * height - body.clientHeight / 2 + height / 2);
    numbers();
    body.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  });
  return box;
}

const messages = {
  dependency: '此图表使用了暂不支持的外部依赖，离线模式无法加载。',
  script: '此图表使用了暂不支持的脚本或内容，无法显示。',
  limit: '此图表超出运行时间或资源限制。',
  load: '可视化文件不可用。请确认文件仍存在，且不超过 1 MiB。',
  frame: '无法加载本地图表组件，请刷新页面或更新 Co²。',
  capacity: '本页已有 8 张图表在运行。',
  paused: '图表已暂停，重新加载将恢复到初始状态。',
};
const running = new Map();
function createVisual(id, name, retry) {
  const root = node('div', 'inline-visual');
  root.dataset.visualId = root.dataset.imageId = id;
  const status = node('div', 'visual-status', '正在加载图表…');
  status.setAttribute('role', 'status');
  root.append(status);
  let frame, worker, port, timeout, resize, last, width, busy = false, ready = false, failure;
  const queue = [];
  function dispose() {
    running.delete(root); failure = null;
    clearTimeout(timeout); clearTimeout(resize);
    port?.close(); port = null;
    worker?.terminate(); worker = null;
    frame?.remove(); frame = null;
    last = null; queue.length = 0; ready = busy = false;
    status.hidden = false;
  }
  function fail(reason, detail) {
    dispose();
    failure = reason;
    const button = node('button', 'visual-retry', reason === 'capacity' ? '暂停最早的图表并加载' : '重新加载');
    button.type = 'button';
    button.addEventListener('click', () => {
      if (reason === 'capacity' && running.size >= 8) running.values().next().value('paused');
      failure = null; retry();
    }, { once: true });
    status.replaceChildren(detail || messages[reason] || messages.script, button);
  }
  function arm() {
    clearTimeout(timeout);
    timeout = setTimeout(() => fail(ready ? 'limit' : 'frame'), ready ? 5000 : 15000);
  }
  function pump() {
    if (busy || !worker || !queue.length) return;
    busy = true; arm(); worker.postMessage(queue.shift());
  }
  function send(message) {
    if (!worker || queue.length >= 32) return;
    if (message.type === 'input' && queue.at(-1)?.type === 'input' && message.id === queue.at(-1).id) queue.pop();
    queue.push(message); pump();
  }
  function mount(source) {
    if (running.size >= 8) return fail('capacity');
    running.set(root, fail);
    frame = node('iframe', 'visual-frame');
    frame.title = name || '交互图表';
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.referrerPolicy = 'no-referrer';
    frame.src = '/visual-render.html';
    const instance = frame;
    let layoutPasses = 0, measuredAtWidth;
    frame.addEventListener('load', () => {
      if (frame !== instance) return;
      // A DOM move on browsers without moveBefore may recreate the projector.
      // The interpreter and all control state stay in this visitor's worker.
      port?.close();
      const channel = new MessageChannel();
      port = channel.port1;
      port.onmessage = ({ data }) => {
        if (port !== channel.port1 || !data || typeof data !== 'object') return;
        if (data.type === 'ready') {
          if (worker) { if (last) port.postMessage(last); return; }
          try {
            worker = new Worker('/vendor/visual-worker.mjs', { type: 'module' });
            worker.onerror = () => fail('frame');
            worker.onmessage = event => {
              const result = event.data;
              if (!worker || event.target !== worker) return;
              if (result.type === 'failed') return fail(result.reason);
              if (result.type === 'view' && typeof result.html === 'string') {
                last = result.html; port?.postMessage(last);
              } else if (result.type === 'idle') {
                clearTimeout(timeout); busy = false; pump();
              } else fail('script');
            };
            width = Math.max(1, Math.min(4096, frame.clientWidth || 640));
            send({ type: 'start', source, width });
          } catch { fail('frame'); }
        } else if (data.type === 'rendered') {
          if (data.empty) return fail('script');
          ready = true; busy = false; clearTimeout(timeout); status.hidden = true; pump();
        } else if (data.type === 'layout') {
          // Accept only bounded numeric rectangles from the sandbox. A
          // callback that repeatedly changes its own size must settle.
          const { boxes } = data;
          if (!Array.isArray(boxes) || !boxes.length || boxes.length > 128 || boxes.some(box =>
            !Array.isArray(box) || box.length !== 8 || !box.every(Number.isFinite)
            || !Number.isSafeInteger(box[0]) || !Number.isSafeInteger(box[1])
            || box.slice(2).some(n => Math.abs(n) > 1e7))) return fail('limit');
          // A continuous window resize can generate many real width changes
          // before the debounced chart redraw. Count feedback at one width.
          if (measuredAtWidth !== frame.clientWidth) {
            layoutPasses = 0; measuredAtWidth = frame.clientWidth;
          }
          if (++layoutPasses > 16) return fail('limit');
          send({ type: 'layout', boxes });
        } else if (data.type === 'size' && Number.isSafeInteger(data.height) && Number.isSafeInteger(data.width)) {
          frame.style.height = Math.max(48, Math.min(1800, data.height + 2)) + 'px';
          clearTimeout(resize);
          resize = setTimeout(() => {
            const value = Math.min(4096, data.width);
            if (value > 0 && value !== width) send({ type: 'resize', width: width = value });
          }, 90);
        } else if (data.type === 'failed') fail('script');
        else if (ready && ['click','input','change','keydown'].includes(data.type) && Number.isSafeInteger(data.id) && data.id > 0) {
          layoutPasses = 0;
          const message = { type: data.type, id: data.id };
          if (typeof data.key === 'string') message.key = data.key.slice(0, 32);
          if (typeof data.value === 'string') message.value = data.value.slice(0, 16384);
          if (typeof data.checked === 'boolean') message.checked = data.checked;
          send(message);
        }
      };
      frame.contentWindow.postMessage('co2-visual', '*', [channel.port2]);
    });
    arm(); root.append(frame);
  }
  return { root, dispose, draw(state, source, problem) {
    if (frame || failure) return;
    if (state === 'ready') return mount(source);
    if (state === 'failed' || state === 'evicted') return fail('load', problem);
    status.textContent = '正在加载图表…';
  } };
}

function retained(previous, next) {
  const targets = new Map([...next.querySelectorAll('[data-visual-placeholder]')].map(node => [node.dataset.visualPlaceholder, node]));
  return [...previous.querySelectorAll('[data-visual-id]')].map(block => ({ block, target: targets.get(block.dataset.visualId) }))
    .filter(pair => pair.target);
}

// Some browsers reload a frame even when moving a whole row. Leave its
// ancestor chain in place and replace the surrounding Markdown instead.
function keepFrames(previous, next, pairs) {
  const anchors = new Map(), reverse = new Map();
  for (const { block, target } of pairs) {
    let current = block, incoming = target;
    while (current !== previous || incoming !== next) {
      if (!current || !incoming || current.localName !== incoming.localName
        || anchors.has(incoming) && anchors.get(incoming) !== current
        || reverse.has(current) && reverse.get(current) !== incoming) return null;
      anchors.set(incoming, current); reverse.set(current, incoming);
      current = current.parentNode; incoming = incoming.parentNode;
    }
  }
  // A real reordering or structural edit falls back to moving the frame.
  const ordered = [...next.querySelectorAll('[data-visual-placeholder]')].map(node => anchors.get(node)).filter(Boolean);
  if (pairs.some(({ block }, i) => ordered[i] !== block)) return null;
  const obsolete = [], markdown = [];
  function update(parent, fresh) {
    const children = [...parent.childNodes];
    const fixed = children.filter(child => reverse.has(child));
    let index = 0;
    for (const child of [...fresh.childNodes]) {
      const live = anchors.get(child);
      if (!live) { parent.insertBefore(child, fixed[index] ?? null); continue; }
      index++;
      if (live.dataset.visualId) continue;
      live.className = child.className;
      if (child.dataset.phase) live.dataset.phase = child.dataset.phase;
      else delete live.dataset.phase;
      update(live, child);
      if (live.classList.contains('markdown')) markdown.push(live);
    }
    for (const child of children) if (!reverse.has(child)) obsolete.push(child);
  }
  update(previous, next);
  return { obsolete, markdown };
}

window.Co2Previews = { installPreviewMarkup, sourceLink, sourcePreview, createVisual, retained, keepFrames };
