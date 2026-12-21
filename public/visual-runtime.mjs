// Bundled as source for QuickJS, never run in the page's JavaScript realm.
// The document, handlers, data and Plot callbacks all live in this one VM.
import { parseHTML } from 'linkedom/worker';
import * as plot from '@observablehq/plot';

const { document, Event, CustomEvent, Element, HTMLElement, Node } = parseHTML('<html><head></head><body></body></html>');
Object.assign(globalThis, { window: globalThis, self: globalThis, document, Event, CustomEvent, Element, HTMLElement, Node,
  addEventListener: document.addEventListener.bind(document), removeEventListener: document.removeEventListener.bind(document),
  dispatchEvent: document.dispatchEvent.bind(document), devicePixelRatio: 1,
  openai: { widgetState: null, async setWidgetState(state) { this.widgetState = state; } },
  getComputedStyle: element => element.style, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
});
// The VM has no layout engine. Only the projector can measure an element
// after sanitization. Use the viewport for a chart's first synchronous draw,
// then deliver the measured box to its observer inside this VM.
const observed = new Map(), sizes = new WeakMap();
let observation = 0;
const rect = (x, y, width, height) => ({ x, y, width, height, left: x, top: y, right: x + width, bottom: y + height });
Object.defineProperties(Element.prototype, {
  getBoundingClientRect: { value() { return { ...(sizes.get(this)?.bounds ?? rect(0, 0, innerWidth, 0)) }; }, configurable: true, writable: true },
  clientWidth: { get() { return Math.round(sizes.get(this)?.content.width ?? innerWidth); }, configurable: true },
  clientHeight: { get() { return Math.round(sizes.get(this)?.content.height ?? 0); }, configurable: true },
  offsetWidth: { get() { return Math.round(sizes.get(this)?.bounds.width ?? innerWidth); }, configurable: true },
  offsetHeight: { get() { return Math.round(sizes.get(this)?.bounds.height ?? 0); }, configurable: true },
});
globalThis.ResizeObserver = class ResizeObserver {
  constructor(callback) {
    if (typeof callback !== 'function') throw TypeError('Expected a resize callback');
    this.callback = callback;
  }
  observe(target, options = {}) {
    if (!(target instanceof Element)) throw TypeError('Expected an element');
    const watchers = observed.get(target) ?? new Map();
    const box = options.box ?? 'content-box';
    if (watchers.get(this)?.box === box) return;
    watchers.set(this, { box });
    watchers.revision = ++observation;
    observed.set(target, watchers);
  }
  unobserve(target) {
    const watchers = observed.get(target);
    if (watchers?.delete(this) && !watchers.size) observed.delete(target);
  }
  disconnect() {
    for (const target of observed.keys()) this.unobserve(target);
  }
};
function applyMeasurements(boxes) {
  const pending = new Map();
  for (const [id, revision, x, y, w, h, cw, ch] of boxes) {
    const target = nodes.get(id), watchers = observed.get(target);
    if (!watchers || watchers.revision !== revision) continue;
    const bounds = rect(x, y, w, h), content = rect(0, 0, cw, ch);
    sizes.set(target, { bounds, content });
    for (const [observer, state] of watchers) {
      const size = state.box === 'border-box' ? bounds : content;
      if (state.width === size.width && state.height === size.height) continue;
      state.width = size.width; state.height = size.height;
      if (!pending.has(observer)) pending.set(observer, []);
      pending.get(observer).push({ target, contentRect: { ...content },
        contentBoxSize: [{ inlineSize: cw, blockSize: ch }], borderBoxSize: [{ inlineSize: w, blockSize: h }] });
    }
  }
  for (const [observer, entries] of pending) observer.callback(entries, observer);
}
// linkedom models the attributes, but not the browser's initial selection
// or the numeric form-control properties used by interactive fragments.
const Select = document.createElement('select').constructor;
const Input = document.createElement('input').constructor;
const optionValue = option => option?.getAttribute('value') ?? option?.textContent ?? '';
Object.defineProperties(Select.prototype, {
  selectedIndex: {
    get() {
      const index = Array.from(this.options).findIndex(option => option.selected);
      return index < 0 && this.options.length ? 0 : index;
    },
    set(value) { Array.from(this.options).forEach((option, i) => { option.selected = i === value; }); },
  },
  value: {
    get() { return optionValue(this.options[this.selectedIndex]); },
    set(value) { this.selectedIndex = Array.from(this.options).findIndex(option => optionValue(option) === String(value)); },
  },
});
Object.defineProperties(Input.prototype, {
  valueAsNumber: {
    get() { return this.value === '' ? NaN : Number(this.value); },
    set(value) { this.value = Number.isFinite(value) ? String(value) : ''; },
  },
  checked: {
    get() { return this.hasAttribute('checked'); },
    set(value) { this.toggleAttribute('checked', Boolean(value)); },
  },
});
const series = ['#2563eb', '#0d9488', '#ea580c', '#9333ea', '#dc2626', '#0284c7'];
const charts = new Map();
function draw(host, options) {
  const { toggleSeries, ...spec } = typeof options === 'function' ? options(innerWidth) : options;
  host.replaceChildren(plot.plot({ width: Math.min(innerWidth, 960), height: 300, ...spec, document }));
  host.removeAttribute('data-visualize-await-ready');
}
const Plot = { ...plot, designSystem: { series, extendedSeries: ['#db2777','#65a30d','#0891b2','#4f46e5','#ca8a04','#be123c'] },
  mount(host, options) {
    if (!host) throw Error('Missing chart');
    const update = next => { charts.set(host, next); draw(host, next); };
    update(options);
    return { update, destroy() { charts.delete(host); host.replaceChildren(); } };
  }
};
// Plot's browser pointer geometry is unavailable inside the VM. Emit native
// SVG titles for point/bar marks, and individual hover targets on lines.
for (const name of ['barX', 'barY', 'dot', 'line', 'lineX', 'lineY', 'areaX', 'areaY', 'rect', 'rectX', 'rectY']) {
  Plot[name] = (data, options = {}) => {
    const { tip, ...rest } = options;
    if (!tip) return plot[name](data, rest);
    const title = options.title ?? (row => row && typeof row === 'object'
      ? Object.entries(row).map(([k,v]) => k + ': ' + v).join('\n') : String(row));
    if (/^(line|area)/.test(name)) return plot.marks(plot[name](data, rest),
      plot.dot(data, { x: rest.x, y: rest.y, fill: 'transparent', r: 6, title }));
    return plot[name](data, { ...rest, title });
  };
}
globalThis.Plot = Plot;

function activateTab(button) {
  const group = button.closest('[role="tablist"]');
  if (!group || button.disabled || button.getAttribute('aria-disabled') === 'true') return;
  const target = button.getAttribute('aria-controls');
  for (const tab of group.querySelectorAll('[role="tab"]')) {
    const selected = tab === button;
    tab.classList.toggle('active', selected);
    tab.setAttribute('aria-selected', String(selected));
    const panel = document.getElementById(tab.getAttribute('aria-controls'));
    if (panel) panel.hidden = panel.id !== target;
  }
}
function setupTabs() {
  for (const group of document.querySelectorAll('dash-tabs')) {
    let items = [], value;
    group.setAttribute('role', 'tablist');
    const render = () => group.replaceChildren(...items.map(item => {
      const tab = document.createElement('button');
      tab.className = 'nav-link'; tab.setAttribute('role', 'tab'); tab.textContent = item.label;
      tab.setAttribute('aria-selected', String(value === item.value));
      tab.onclick = () => { group.value = item.value; group.dispatchEvent(new Event('change', { bubbles: true })); };
      return tab;
    }));
    Object.defineProperties(group, {
      items: { get: () => items, set(next) { items = next; value ??= items[0]?.value; render(); } },
      value: { get: () => value, set(next) {
        value = next;
        Array.from(group.children).forEach((tab, index) => tab.setAttribute('aria-selected', String(items[index].value === value)));
      } },
    });
  }
}
let nodes = [];
const ids = new WeakMap();
let serial = 0;
globalThis.loadVisual = (html, width) => {
  globalThis.innerWidth = width;
  document.body.innerHTML = html;
  const scripts = [];
  for (const el of document.querySelectorAll('script')) {
    const type = (el.getAttribute('type') || '').trim().toLowerCase();
    if (['application/json', 'application/ld+json'].includes(type)) continue;
    if (!['','text/javascript','application/javascript','module'].includes(type)) throw Error('Unsupported script');
    scripts.push({ src: el.getAttribute('src'), code: el.textContent, module: type === 'module' });
    el.remove();
  }
  setupTabs();
  return JSON.stringify(scripts);
};
globalThis.updateVisual = event => {
  if (event.type === 'ready') {
    document.dispatchEvent(new Event('DOMContentLoaded'));
    dispatchEvent(new Event('load'));
  } else if (event.type === 'layout') {
    applyMeasurements(event.boxes);
  } else if (event.type === 'resize') {
    globalThis.innerWidth = event.width;
    for (const [host, options] of charts) {
      if (host.isConnected) draw(host, options); else charts.delete(host);
    }
    dispatchEvent(new Event('resize'));
  } else {
    const el = nodes.get(event.id);
    if (!el) return;
    if (event.value !== undefined) el.value = event.value;
    if (event.checked !== undefined && el.localName === 'input') {
      if (event.checked && el.type === 'radio') {
        for (const radio of document.querySelectorAll('input[type=radio]')) {
          if (radio.name && radio.name === el.name) radio.checked = false;
        }
      }
      el.checked = event.checked;
    }
    if (event.type === 'click') {
      const button = el.closest('[role="tab"]');
      if (button) activateTab(button);
    }
    const e = new Event(event.type, { bubbles: true, cancelable: true });
    if (event.key) e.key = event.key;
    el.dispatchEvent(e);
  }
};
globalThis.visualSnapshot = () => {
  nodes = new Map();
  for (const node of document.body.querySelectorAll('*')) {
    if (nodes.size >= 10000) throw Error('Too many elements');
    if (!ids.has(node)) ids.set(node, ++serial);
    const id = ids.get(node);
    nodes.set(id, node);
    node.setAttribute('data-co2-node', id);
    const watchers = observed.get(node);
    if (watchers) node.setAttribute('data-co2-watch', watchers.revision);
    else node.removeAttribute('data-co2-watch');
    for (const name of ['click', 'input', 'change', 'keydown']) {
      const code = node.getAttribute('on' + name);
      if (code != null) {
        // This Function constructor belongs to the isolated interpreter.
        node['on' + name] = new Function('event', code);
        node.removeAttribute('on' + name);
      }
    }
  }
  return document.body.innerHTML;
};
