// Run with npm run test:browser:previews. Uses installed Chrome by default.
// For a Playwright engine, install its browser into an isolated directory
// and set CO2_TEST_BROWSER to chromium, firefox or webkit.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium, webkit, firefox } from 'playwright-core';
import { SharedRoom, secret } from '../lib/host.mjs';
import { startRelay } from '../lib/relay.mjs';

const threadId = '11111111-1111-4111-8111-111111111111';
const engine = process.env.CO2_TEST_BROWSER || 'chrome';
const marker = file => '\ue200visualize\ue202' + JSON.stringify({ path: file, mode: 'wide' }) + '\ue201';
const scenarios = ['短时换网', '隧道进程退出', '两台电脑分享', 'Co² 重启', '主动停止共享'];
const diagram = '<div role="tablist" class="nav nav-pills">' + scenarios.map((label, i) =>
  '<button class="nav-link" role="tab" aria-selected="' + !i + '" aria-controls="case-' + i + '">' + label + '</button>').join('') +
  '</div>' + scenarios.map((label, i) => '<p id="case-' + i + '" ' + (i ? 'hidden' : '') + '>场景 ' + label + '</p>').join('') +
  '<select><option>A</option><option>B</option></select><span id="picked"></span><div id="plot"></div>' +
  '<script type="module">import * as Plot from "https://persistent.oaistatic.com/plugins/visualize/charts/1.13.7/plot.js";' +
  'document.querySelector("select").onchange=e=>document.querySelector("#picked").textContent="选中 "+e.target.value;' +
  'Plot.mount(document.querySelector("#plot"),{height:130,marks:[Plot.barY([{x:"A",y:3},{x:"B",y:8}],{x:"x",y:"y",tip:true})]})</script>';

test(engine + ' renders encrypted offline charts and revocable source links in two isolated browser contexts', { timeout: 90000 }, async t => {
  const driver = { chrome: chromium, chromium, firefox, webkit }[engine];
  const browser = await driver.launch({ ...(engine === 'chrome' ? { channel: engine } : {}), headless: true });
  t.diagnostic(engine + ' ' + browser.version());
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'co2-inline-')));
  t.mock.method(os, 'homedir', () => home);
  const project = path.join(home, 'project'), dir = path.join(home, '.codex', 'visualizations', '2026', '12', '21', threadId);
  const file = path.join(project, '合成 app.mjs'), chart = path.join(dir, 'demo.html');
  let room, relay;
  t.after(async () => {
    await browser.close(); room?.close(); await relay?.close();
    await fs.rm(home, { recursive: true, force: true });
  });
  await fs.mkdir(dir, { recursive: true }); await fs.mkdir(project);
  const write = version => fs.writeFile(file, Array.from({ length: 1200 }, (_, i) => version + ' line ' + (i + 1)).join('\n') + '\n');
  await write('first'); await fs.writeFile(chart, diagram);
  const lines = [319, 1082, 465, 1500];
  const links = lines.map(n => '[代码 ' + n + '](' + pathToFileURL(file).href + '#L' + n + ')').join('、');
  const answer = { id: 'answer', type: 'agentMessage', text: marker(chart).slice(0, -1) };
  const rpc = new EventEmitter();
  rpc.request = async method => {
    assert.ok(['thread/read', 'thread/resume'].includes(method));
    return { thread: { id: threadId, name: 'Synthetic previews', cwd: project, status: { type: 'idle' },
      turns: [{ id: 'turn', status: 'completed', items: [{ ...answer }] }] } };
  };
  rpc.close = () => {};
  const update = text => {
    answer.text = text;
    rpc.emit('notification', { method: 'thread/status/changed', params: { threadId } });
  };
  const registrationSecret = secret(), publicDir = fileURLToPath(new URL('../public/', import.meta.url));
  relay = await startRelay({ registrationSecret, publicDir });
  room = await new SharedRoom({ relayUrl: relay.url, registrationSecret, threadId, rpcFactory: async () => rpc,
    autoAdmitVisitors: () => true }).start();
  const external = [], errors = [], frames = [];
  async function visit(width) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    page.setDefaultTimeout(12000);
    page.on('pageerror', e => errors.push(e.message));
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin !== relay.url) { external.push(url.origin); return route.abort(); }
      if (url.pathname === '/visual-render.html') frames.push(page);
      return route.continue();
    });
    await page.goto(room.view().inviteUrl);
    await page.getByText(/可视化引用尚不完整/).waitFor();
    return { page, frame: page.frameLocator('.visual-frame') };
  }
  const a = await visit(1120), b = await visit(375);
  assert.equal(frames.length, 0);
  const text = marker(chart) + '\n\n' + links;
  update(text);
  for (const { page, frame } of [a, b]) {
    await frame.locator('svg rect').first().waitFor();
    assert.equal(await page.locator('.source-disabled').count(), 4);
    assert.equal(await page.locator('.visual-frame').getAttribute('sandbox'), 'allow-scripts');
    assert.equal(await page.locator('.file-download').count(), 0);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  }
  for (const label of scenarios) {
    await a.frame.getByRole('tab', { name: label }).click();
    await a.frame.getByText('场景 ' + label).waitFor();
  }
  await a.frame.locator('select').selectOption('B');
  await a.frame.getByText('选中 B').waitFor();
  await a.frame.locator('svg rect').filter({ has: a.frame.locator('title') }).last().hover();
  await a.frame.locator('.visual-tip').filter({ hasText: 'y: 8' }).waitFor();
  await b.frame.getByRole('tab', { name: scenarios[0] }).press('ArrowRight');
  await b.frame.getByText('场景 ' + scenarios[1]).waitFor();
  room.setSourceAccess(true);
  const button = n => a.page.locator('button.file-link').filter({ hasText: '代码 ' + n });
  for (const n of lines) {
    await button(n).click();
    await a.page.locator('.source-body').waitFor();
    if (n <= 1200) {
      await a.page.waitForFunction(() => {
        const mark = document.querySelector('.source-target'), box = document.querySelector('.source-body');
        const y = mark.getBoundingClientRect().top - box.getBoundingClientRect().top;
        return y >= 0 && y < box.clientHeight;
      });
      assert.equal(await a.page.locator('.source-target').innerText(), 'first line ' + n);
    } else await a.page.getByText(/行已不存在/).waitFor();
    const code = await a.page.locator('.source-code').textContent();
    assert.ok(code.startsWith('first line 1\n') && code.endsWith('first line 1200\n'));
    await button(n).click(); await a.page.locator('.source-body').waitFor({ state: 'detached' });
  }
  await write('edited'); await button(319).click();
  await a.page.locator('.source-target').filter({ hasText: 'edited line 319' }).waitFor();
  room.setSourceAccess(false);
  await a.page.locator('.source-body').waitFor({ state: 'detached' });
  update(text + '\n\n实时更新');
  for (const visitor of [a, b]) await visitor.page.getByText('实时更新').waitFor();
  await a.frame.getByText('场景 ' + scenarios[4]).waitFor();
  await a.frame.getByText('选中 B').waitFor();
  await b.frame.getByText('场景 ' + scenarios[1]).waitFor();
  assert.equal(frames.length, 2, 'one iframe per visitor, no reload on new snapshots');
  assert.equal(room.proposals.size, 0); assert.equal(room.state, 'online');
  update('已移除');
  await a.page.getByText('已移除').waitFor();
  assert.equal(await a.page.locator('.visual-frame').count(), 0);
  // The first observer callback is allowed to populate an empty fragment.
  // The chart container is narrower than its frame at every viewport size.
  const responsive = path.join(dir, 'responsive.html');
  await fs.writeFile(responsive, `<div id="canvas" style="width:85%"></div><script>
    const canvas = document.querySelector('#canvas');
    let stage = 1;
    function draw() {
      const w = Math.floor(canvas.getBoundingClientRect().width);
      canvas.innerHTML = '<button>Step ' + stage + '</button><svg viewBox="0 0 ' + w + ' 110"><rect width="' + w + '" height="100"/></svg>';
      canvas.querySelector('button').onclick = () => { stage++; draw(); };
    }
    new ResizeObserver(draw).observe(canvas);
  </script>`);
  update(marker(responsive));
  const next = a.frame.locator('#canvas button');
  await next.waitFor();
  const projection = a.page.frames().find(frame => frame.url().endsWith('/visual-render.html'));
  for (const [width, stage] of [[1120, 1], [375, 5], [940, 5]]) {
    await a.page.setViewportSize({ width, height: 920 });
    await projection.waitForFunction(([n, narrow]) => {
      const canvas = document.getElementById('canvas'), svg = canvas?.querySelector('svg');
      const expected = Math.floor(canvas.getBoundingClientRect().width);
      return expected > 0 && (expected < 400) === narrow && expected < innerWidth * 0.9
        && expected === svg?.viewBox.baseVal.width && canvas.querySelector('button')?.textContent === 'Step ' + n;
    }, [stage, width === 375]);
    if (stage === 1) for (let i = 2; i <= 5; i++) {
      await next.click(); await a.frame.getByText('Step ' + i).waitFor();
    }
  }
  // Limit a pathological feedback loop to this visualization.
  const loop = path.join(dir, 'loop.html');
  await fs.writeFile(loop, '<div id="loop" style="height:10px"></div><script>' +
    'const el=document.querySelector("#loop");new ResizeObserver(()=>{el.style.height=(el.offsetHeight+1)+"px"}).observe(el)</script>');
  update(marker(loop));
  await a.page.getByText(/超出运行时间或资源限制/).waitFor();
  const unknown = path.join(dir, 'unknown.html');
  await fs.writeFile(unknown, '<script type="module">import "https://outside.invalid/a.js"</script>');
  update(marker(unknown));
  await a.page.getByText(/不支持的外部依赖/).waitFor();
  assert.deepEqual(external, []); assert.deepEqual(errors, []);
});
