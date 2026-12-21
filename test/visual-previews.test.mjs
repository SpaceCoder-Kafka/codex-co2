import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { parseHTML } from 'linkedom/worker';
import { ensureWebAssets } from '../scripts/build-web.mjs';

// Exercise the actual, self-contained interpreter bundle with no browser
// globals other than the worker's message channel. Fixtures are synthetic.
const bundle = new URL('../public/vendor/visual-worker.mjs', import.meta.url);
const assets = ensureWebAssets();
async function viewer(t, source) {
  await assets;
  const adapter = 'import {parentPort} from "node:worker_threads";' +
    'globalThis.self = {postMessage: m => parentPort.postMessage(m), close: () => parentPort.close()};' +
    'await import(' + JSON.stringify(bundle.href) + ');parentPort.on("message", data => self.onmessage({data}));';
  const worker = new Worker(new URL('data:text/javascript,' + encodeURIComponent(adapter)));
  t.after(() => worker.terminate());
  let result, dom;
  const send = async data => {
    const reply = once(worker, 'message', { signal: AbortSignal.timeout(12000) });
    worker.postMessage(data);
    [result] = await reply;
    if (result.type === 'view') dom = parseHTML('<html><body>' + result.html + '</body></html>').document;
    return result;
  };
  await send({ type: 'start', width: 640, source });
  const $ = selector => dom.querySelector(selector);
  return { get result() { return result; }, $, send, event(selector, type, options) {
    return send({ type, id: Number($(selector).dataset.co2Node), ...options });
  } };
}

test('offline diagrams isolate the page, tab state, listeners, selectors and inline controls per viewer', async t => {
  const source = '<div role="tablist"><button role="tab" aria-controls="a">First</button><button id="b" role="tab" aria-controls="next">Next</button></div>' +
    '<div id="a">One</div><div id="next" hidden>Two</div><button id="count" onclick="this.textContent=++clicks">0</button>' +
    '<select><option value="a">A</option><option value="b">B</option></select><span></span><script>let clicks=0;' +
    'const s=document.querySelector("span");s.textContent=[typeof parent,typeof top,typeof location,typeof fetch,typeof WebSocket,typeof process,typeof postMessage,typeof localStorage].join();' +
    'document.querySelector("select").onchange=e=>s.textContent=e.target.value;</script>';
  const a = await viewer(t, source), b = await viewer(t, source);
  assert.equal(a.result.type, 'view');
  assert.equal(a.$('span').textContent, Array(8).fill('undefined').join());
  assert.ok(!a.result.html.includes('onclick='));
  await a.event('#b', 'click');
  assert.ok(a.$('#a').hidden && !a.$('#next').hidden && b.$('#next').hidden);
  await a.event('#count', 'click'); await a.event('#count', 'click');
  assert.equal(a.$('#count').textContent, '2');
  assert.equal(b.$('#count').textContent, '0');
  await a.event('select', 'change', { value: 'b' });
  assert.equal(a.$('span').textContent, 'b');
});

const plotURL = 'https://persistent.oaistatic.com/plugins/visualize/charts/1.13.7/plot.js';
test('offline Plot adapter draws four chart types, exposes data tips and redraws on update and resize', async t => {
  const source = '<div id="plot" data-visualize-await-ready></div><button>Change</button><script type="module">import * as Plot from "' + plotURL + '";' +
    'const rows=[{x:0,y:3},{x:1,y:6}], types=["barY","lineY","areaY","dot"];let i=0;' +
    'const config=()=>({title:types[i],marks:[Plot[types[i]](rows,{x:"x",y:"y",tip:true})]});' +
    'const view=Plot.mount(document.querySelector("#plot"),config());' +
    'document.querySelector("button").onclick=()=>{++i;view.update(config())};</script>';
  const page = await viewer(t, source);
  for (const type of ['barY', 'lineY', 'areaY', 'dot']) {
    if (type !== 'barY') await page.event('button', 'click');
    assert.equal(page.result.type, 'view', type);
    assert.ok(page.$('svg'), type);
    assert.ok(page.$('#plot').textContent.includes(type), type);
    assert.ok(page.$('svg').querySelectorAll('title').some(el => el.textContent.includes('y: 6')), type);
  }
  await page.send({ type: 'resize', width: 320 });
  assert.equal(page.$('svg').getAttribute('width'), '320');
});

test('unknown imports, invalid code and a runaway computation fail locally', async t => {
  for (const [fragment, reason] of [
    ['<script src="https://other.invalid/script.js"></script>', 'dependency'],
    ['<script type="module">import "' + plotURL + '?not-pinned";</script>', 'dependency'],
    ['<script>throw new Error("not sent to guests")</script>', 'script'],
    ['<script>for (;;) {}</script>', 'limit'],
  ]) {
    assert.deepEqual((await viewer(t, fragment)).result, { type: 'failed', reason });
  }
});

test('Codex controls keep shared tabs, programmatic select values and numeric inputs interactive offline', async t => {
  const page = await viewer(t, '<dash-tabs></dash-tabs><select><option>One</option><option value="two">Two</option></select>' +
    '<input type="range" value="7"><output></output><script type="module">import "' + plotURL.replace('plot.js', 'controls.js') + '";' +
    'const tabs=document.querySelector("dash-tabs"), s=document.querySelector("select"), n=document.querySelector("input");' +
    'tabs.items=[{label:"A",value:"a"},{label:"B",value:"b"}];tabs.value="a";s.value="two";' +
    'const show=()=>document.querySelector("output").textContent=[tabs.value,s.value,n.valueAsNumber+1].join("/");' +
    'tabs.addEventListener("change",show);n.oninput=show;s.onchange=show;show();</script>');
  assert.equal(page.$('output').textContent, 'a/two/8');
  await page.event('button:last-child', 'click');
  assert.equal(page.$('output').textContent, 'b/two/8');
  await page.event('select', 'change', { value: 'One' });
  await page.event('input', 'input', { value: '19' });
  assert.equal(page.$('output').textContent, 'b/One/20');
});

test('responsive diagrams use measured boxes, batch notifications and ignore stale or disconnected observers', async t => {
  const page = await viewer(t, '<div id="board"></div><div id="side"></div><output></output><button>Stop</button>' +
    '<script>const board=document.querySelector("#board"),side=document.querySelector("#side");let calls=0;' +
    'const draw=(entries,observer)=>{document.querySelector("output").textContent=[' +
    '++calls,entries.length,observer===watch,entries[0].target===board,board.getBoundingClientRect().width,' +
    'entries[0].contentRect.width,entries[0].borderBoxSize[0].blockSize,side.clientWidth].join("/")};' +
    'const watch=new ResizeObserver(draw);watch.observe(board);watch.observe(board);watch.observe(side);' +
    'document.querySelector("button").onclick=()=>{watch.unobserve(board);watch.disconnect()};</script>');
  assert.equal(page.result.type, 'view');
  const box = (selector, width) => {
    const { co2Node, co2Watch } = page.$(selector).dataset;
    return [Number(co2Node), Number(co2Watch), 9, 12, width, 120, width - 10, 110];
  };
  const first = box('#board', 504), second = box('#side', 201);
  const layout = boxes => page.send({ type: 'layout', boxes });
  await layout([first, second]);
  assert.equal(page.$('output').textContent, '1/2/true/true/504/494/120/191');
  assert.equal((await layout([first, second])).type, 'idle');
  const smaller = box('#board', 315);
  await layout([smaller]);
  assert.equal(page.$('output').textContent, '2/1/true/true/315/305/120/191');
  assert.equal((await layout([[first[0], 999, ...first.slice(2)]])).type, 'idle');
  await page.event('button', 'click');
  assert.equal(page.$('[data-co2-watch]'), null);
  assert.equal((await layout([first, second])).type, 'idle');
});
