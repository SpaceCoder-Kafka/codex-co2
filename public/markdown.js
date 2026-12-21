// markdown-it parses text only. Build allowlisted DOM nodes, never HTML strings.
(() => {
  const parser = window.markdownit({ html: false, linkify: false, typographer: false });
  parser.inline.ruler.after('escape', 'co2_math', (state, silent) => {
    const start = state.pos;
    if (state.src[start] !== '$' || /\s/.test(state.src[start + 1] || ' ')) return false;
    const marker = state.src[start + 1] === '$' ? '$$' : '$';
    let end = state.src.indexOf(marker, start + marker.length);
    while (end > start && state.src[end - 1] === '\\') end = state.src.indexOf(marker, end + marker.length);
    if (end < 0 || /\s/.test(state.src[end - 1])) return false;
    if (!silent) { const token = state.push('co2_math', '', 0); token.content = state.src.slice(start + marker.length, end); token.markup = marker; }
    state.pos = end + marker.length; return true;
  });
  parser.block.ruler.before('fence', 'co2_math_block', (state, start, end, silent) => {
    const line = state.src.slice(state.bMarks[start] + state.tShift[start], state.eMarks[start]);
    if (line.trim() !== '$$') return false;
    let close = start + 1;
    while (close < end && state.src.slice(state.bMarks[close], state.eMarks[close]).trim() !== '$$') close++;
    if (close === end) return false;
    if (!silent) { const token = state.push('co2_math', '', 0); token.content = state.getLines(start + 1, close, 0, false); token.markup = '$$'; }
    state.line = close + 1; return true;
  });
  const tags = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'ul', 'ol', 'li', 'em', 'strong', 's', 'table', 'thead', 'tbody', 'tr', 'th', 'td']);

  // A selection can start in a highlighted span and end outside the block.
  // Leave drags that start in the surrounding transcript alone.
  document.addEventListener?.('selectionchange', () => {
    const selection = document.getSelection();
    if (!selection?.rangeCount || selection.isCollapsed) return;
    const { anchorNode, anchorOffset, focusNode } = selection;
    const anchor = anchorNode.nodeType === 1 ? anchorNode : anchorNode.parentElement;
    const pre = anchor?.closest('.code-block > pre');
    if (!pre || pre.contains(focusNode)) return;
    const code = pre.firstElementChild;
    const backwards = selection.getRangeAt(0).startContainer === focusNode;
    selection.setBaseAndExtent(anchorNode, anchorOffset, code, backwards ? 0 : code.childNodes.length);
  });

  function codeBlock(pre, code, document) {
    const block = document.createElement('div');
    block.className = 'code-block';
    block.append(pre);
    block.addEventListener?.('keydown', event => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== 'a') return;
      event.preventDefault();
      const range = document.createRange();
      range.selectNodeContents(code);
      const selection = document.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    });

    // System overlay scrollbars may be invisible until the first gesture.
    // Keep native scrolling and mirror its position with a persistent thumb.
    if (!window.ResizeObserver) return block;
    const bar = document.createElement('div'), thumb = document.createElement('div');
    bar.className = 'code-scrollbar'; bar.hidden = true;
    bar.setAttribute('aria-hidden', 'true');
    bar.append(thumb); block.append(bar);
    let limit = 0, travel = 0;
    const sync = () => {
      if (limit > 0) thumb.style.transform = `translateX(${travel * pre.scrollLeft / limit}px)`;
    };
    const resize = new window.ResizeObserver(() => {
      const width = pre.clientWidth, full = pre.scrollWidth;
      limit = full - width;
      bar.hidden = !width || limit <= 0;
      if (bar.hidden) return;
      const track = bar.clientWidth, size = Math.min(track, Math.max(28, track * width / full));
      travel = track - size;
      thumb.style.width = `${size}px`;
      sync();
    });
    resize.observe(pre);
    resize.observe(code);
    pre.addEventListener('scroll', sync, { passive: true });
    // Listen on the window during a drag: reparenting a block on sync can
    // cancel pointer capture even if the very same thumb is kept alive.
    bar.addEventListener('pointerdown', event => {
      if (event.button !== 0 || !event.isPrimary || !travel) return;
      event.preventDefault();
      pre.focus({ preventScroll: true });
      const left = bar.getBoundingClientRect().left;
      const grab = event.target === thumb ? event.clientX - thumb.getBoundingClientRect().left : thumb.clientWidth / 2;
      const drag = new AbortController();
      const move = e => {
        if (e.pointerId === event.pointerId && travel) pre.scrollLeft = (e.clientX - left - grab) * limit / travel;
      };
      const stop = e => { if (e.type === 'blur' || e.pointerId === event.pointerId) drag.abort(); };
      window.addEventListener('pointermove', move, { signal: drag.signal });
      for (const name of ['pointerup', 'pointercancel', 'blur']) window.addEventListener(name, stop, { signal: drag.signal });
      move(event);
    });
    return block;
  }

  function singleLink(tokens) {
    const content = tokens.filter(token => token.type !== 'text' || token.content.trim());
    if (content[0]?.type !== 'link_open' || content.at(-1)?.type !== 'link_close') return false;
    let depth = 0;
    for (let index = 0; index < content.length; index++) {
      if (content[index].type === 'link_open') depth++;
      if (content[index].type === 'link_close') depth--;
      if (depth <= 0 && index !== content.length - 1) return false;
    }
    return depth === 0;
  }
  window.Co2Previews?.installPreviewMarkup(parser);
  function appendTokens(parent, tokens, document, images, context = {}) {
    const stack = [parent];
    for (let tokenIndex = 0; tokenIndex < tokens.length; tokenIndex++) {
      const token = tokens[tokenIndex];
      const current = stack.at(-1);
      if (images.skipLink) {
        if (token.type === 'image') images.index++;
        if (token.type === 'link_open') { images.linkIndex++; images.skipLink++; }
        if (token.type === 'link_close') images.skipLink--;
        continue;
      }
      if (token.type === 'co2_visual') {
        const index = images.visualIndex++;
        if (token.meta && images.file?.(current, index, 'visual', { spec: token.meta })) continue;
        const notice = document.createElement('div');
        notice.className = 'visual-status';
        notice.textContent = token.meta ? '此可视化暂不可用。' : '可视化引用尚不完整或格式不受支持。';
        current.append(notice); continue;
      }
      if (token.type === 'inline') {
        const standalone = tokens[tokenIndex - 1]?.type === 'paragraph_open' && tokens[tokenIndex - 1].level === 0
          && token.level === 1 && tokens[tokenIndex + 1]?.type === 'paragraph_close' && singleLink(token.children || []);
        appendTokens(current, token.children || [], document, images, { standalone }); continue;
      }
      if (token.type === 'image') {
        const index = images.index++;
        if (images.render?.(current, index, token.content || token.attrGet('alt') || '图片') || images.file?.(current, index, 'image', context)) continue;
      }
      if (token.type === 'link_open') {
        const index = images.linkIndex++;
        if (images.file?.(current, index, 'link', context)) { images.skipLink = 1; continue; }
      }
      if (token.type === 'co2_math') {
        const node = document.createElement(token.markup === '$$' ? 'div' : 'span');
        node.setAttribute('data-math', ''); node.setAttribute('data-display', String(token.markup === '$$')); node.textContent = token.content;
        current.append(node); continue;
      }
      if (token.nesting === -1) { if (stack.length > 1) stack.pop(); continue; }
      if (token.nesting === 1) {
        const node = document.createElement(tags.has(token.tag) ? token.tag : token.type === 'link_open' ? 'a' : 'span');
        if (token.type === 'link_open') {
          const href = token.attrGet('href') || '';
          try {
            const url = new URL(href);
            if (['https:', 'http:'].includes(url.protocol)) {
              node.setAttribute('href', url.href);
              node.setAttribute('target', '_blank');
              node.setAttribute('rel', 'noopener noreferrer');
            }
          } catch { /* Relative and local links remain readable text. */ }
        }
        if (token.tag === 'ol' && token.attrGet('start')) node.setAttribute('start', token.attrGet('start'));
        if (token.hidden) node.className = 'markdown-tight';
        if (token.tag === 'table') {
          const wrap = document.createElement('div');
          wrap.className = 'table-scroll';
          wrap.setAttribute('tabindex', '0');
          wrap.setAttribute('aria-label', '表格，支持横向滚动');
          wrap.append(node); current.append(wrap);
        } else current.append(node);
        stack.push(node);
        continue;
      }
      if (token.type === 'fence' || token.type === 'code_block') {
        const pre = document.createElement('pre');
        const code = document.createElement('code');
        code.textContent = token.content;
        const language = (token.info || '').trim().split(/\s/)[0];
        if (/^[a-zA-Z0-9_+-]{1,40}$/.test(language)) code.className = 'language-' + language;
        const closing = token.map && images.lines[token.map[1] - 1]?.trim();
        const completeFence = token.type === 'fence' && closing?.startsWith(token.markup) && [...closing].every(char => char === token.markup[0] || /\s/.test(char));
        if (language === 'mermaid' && completeFence) pre.setAttribute('data-mermaid', '');
        if (['math', 'latex'].includes(language)) { pre.setAttribute('data-math', ''); pre.setAttribute('data-display', 'true'); }
        pre.setAttribute('tabindex', '0');
        pre.append(code);
        current.append(language === 'mermaid' || ['math', 'latex'].includes(language) ? pre : codeBlock(pre, code, document));
      } else if (token.type === 'code_inline') {
        const code = document.createElement('code'); code.textContent = token.content; current.append(code);
      } else if (token.type === 'hardbreak') current.append(document.createElement('br'));
      else if (token.type === 'hr') current.append(document.createElement('hr'));
      else {
        const text = token.type === 'softbreak' ? '\n' : token.type === 'image' ? `[图片：${token.content || token.attrGet('alt') || '未加载'}]` : token.content;
        current.append(document.createTextNode(text || ''));
      }
    }
  }
  window.renderMarkdown = (container, text, { renderImage, renderFile } = {}) => {
    try { appendTokens(container, parser.parse(text, {}), container.ownerDocument || document, { index: 0, linkIndex: 0, visualIndex: 0, render: renderImage, file: renderFile, lines: text.split(/\r?\n/) }); }
    catch { container.textContent = text; }
  };
})();
