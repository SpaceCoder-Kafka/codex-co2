import DOMPurify from 'dompurify';

// This frame only projects a snapshot. The fragment's JavaScript, including
// inline handlers, never runs here. Never accept a second port or a URL.
const root = document.querySelector('main');
const numericId = node => Number(node?.closest?.('[data-co2-node]')?.dataset.co2Node);
// Pointer, keyboard and touch inspection stay entirely in the projector.
const tip = document.createElement('div');
tip.className = 'visual-tip'; tip.hidden = true; tip.setAttribute('role', 'tooltip');
document.body.append(tip);
function inspect(event) {
  const target = event.target.closest('[data-tooltip],svg :is(rect,circle,path,line,polygon,text,g)');
  const label = target?.dataset.tooltip || target?.querySelector(':scope > title')?.textContent;
  if (!label) { tip.hidden = true; return; }
  tip.textContent = label.slice(0, 512); tip.hidden = false;
  const rect = target.getBoundingClientRect();
  const x = event.clientX ?? rect.left, y = event.clientY ?? rect.top;
  tip.style.left = Math.max(4, Math.min(x + 10, innerWidth - tip.offsetWidth - 4)) + 'px';
  tip.style.top = Math.max(4, y > tip.offsetHeight + 12 ? y - tip.offsetHeight - 8 :
    Math.min(y + 10, innerHeight - tip.offsetHeight - 4)) + 'px';
}
for (const event of ['pointerover','focusin','pointerdown']) root.addEventListener(event, inspect);
for (const event of ['pointerleave','focusout']) root.addEventListener(event, () => { tip.hidden = true; });
function render(html) {
  tip.hidden = true;
  const active = document.activeElement, focus = numericId(active);
  const selection = active?.selectionStart == null ? null : [active.selectionStart, active.selectionEnd];
  const tree = DOMPurify.sanitize(html, {
    RETURN_DOM_FRAGMENT: true, FORCE_BODY: true, USE_PROFILES: { html: true, svg: true },
    ADD_TAGS: ['dash-tabs'],
    FORBID_TAGS: ['a','link','meta','base','form','iframe','frame','object','embed','script','template','audio','video',
      'source','track','image','use','foreignObject','animate','animateTransform','set','math','portal','picture'],
    FORBID_ATTR: ['href','xlink:href','src','srcset','action','formaction','autofocus','target','download','ping','is','popover','popovertarget'],
  });
  for (const input of tree.querySelectorAll('input')) {
    if (!['radio','checkbox','text','number','range','date','color','button','search'].includes(input.type)) input.remove();
  }
  root.replaceChildren(tree);
  if (focus) {
    const match = root.querySelector('[data-co2-node="' + focus + '"]');
    match?.focus?.({ preventScroll: true });
    if (selection && match?.selectionStart != null) match.setSelectionRange(...selection);
  }
}

window.addEventListener('message', event => {
  if (event.source !== parent || !event.ports[0] || event.data !== 'co2-visual') return;
  const port = event.ports[0];
  // The VM replaces the displayed subtree on each draw. Avoid reporting an
  // unchanged size when the corresponding real DOM node has been replaced.
  let previous = new Map();
  const observer = new ResizeObserver(entries => {
    const boxes = [];
    for (const { target, contentRect } of entries) {
      if (!root.contains(target)) continue;
      const id = numericId(target), revision = Number(target.dataset.co2Watch);
      const { x, y, width, height } = target.getBoundingClientRect();
      const box = [id, revision, x, y, width, height, contentRect.width, contentRect.height];
      if (previous.get(id)?.every((value, i) => value === box[i])) continue;
      previous.set(id, box); boxes.push(box);
    }
    if (boxes.length) port.postMessage({ type: 'layout', boxes });
  });
  port.onmessage = ({ data }) => {
    if (typeof data !== 'string' || data.length > 2 * 1024 * 1024) return;
    try {
      observer.disconnect();
      render(data);
      const targets = root.querySelectorAll('[data-co2-watch][data-co2-node]');
      if (targets.length > 128) return port.postMessage({ type: 'failed' });
      const kept = new Map();
      for (const target of targets) {
        const id = numericId(target);
        if (previous.has(id)) kept.set(id, previous.get(id));
        observer.observe(target, { box: 'border-box' });
      }
      previous = kept;
      // A chart may wait for the first ResizeObserver callback to draw.
      port.postMessage({ type: 'rendered', empty: !targets.length && !root.querySelector('svg,input,button,select') && !root.innerText.trim() });
    } catch { port.postMessage({ type: 'failed' }); }
  };
  for (const type of ['click','input','change','keydown']) root.addEventListener(type, event => {
    let target = event.target;
    if (type === 'keydown') {
      const tab = target.closest('[role=tab]');
      if (tab && ['ArrowLeft','ArrowRight','Home','End'].includes(event.key)) {
        const group = tab.closest('[role=tablist]');
        if (!group) return;
        const tabs = [...group.querySelectorAll('[role=tab]:not(:disabled):not([aria-disabled=true])')];
        if (!tabs.length) return;
        const index = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 :
          (tabs.indexOf(tab) + (event.key === 'ArrowLeft' ? -1 : 1) + tabs.length) % tabs.length;
        event.preventDefault(); tabs[index]?.focus(); tabs[index]?.click(); return;
      }
    }
    const id = numericId(target);
    if (!Number.isSafeInteger(id) || !id || target.closest('[aria-disabled=true]')) return;
    port.postMessage({ type, id, ...(event.key ? { key: event.key } : {}),
      ...(['input','select','textarea'].includes(target.localName) ? { value: target.value, checked: target.checked } : {}) });
  });
  new ResizeObserver(() => port.postMessage({ type: 'size', height: root.offsetHeight, width: root.clientWidth })).observe(root);
  port.postMessage({ type: 'ready' });
}, { once: true });
