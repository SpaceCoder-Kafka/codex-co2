// Only data crosses the interpreter boundary. No DOM, file, network or page
// handles are exported to QuickJS. The owning page can terminate this worker.
import variant from '@jitl/quickjs-singlefile-browser-release-sync';
import { newQuickJSWASMModuleFromVariant } from 'quickjs-emscripten-core';

const engine = newQuickJSWASMModuleFromVariant(variant);
const modules = new Map([
  ['https://persistent.oaistatic.com/plugins/visualize/charts/1.13.7/plot.js', 'plot'],
  ['https://persistent.oaistatic.com/plugins/visualize/charts/1.13.7/controls.js', 'controls'],
]);
let vm, deadline, unsupported, last = '';
function run(source, name = 'runtime', module = false, read = false) {
  const result = vm.evalCode(source, name, { type: module ? 'module' : 'global' });
  if (result.error) { result.error.dispose(); throw Error('script'); }
  try {
    if (read) {
      if (vm.typeof(result.value) !== 'string') throw Error('script');
      return vm.getString(result.value);
    }
  } finally { result.value.dispose(); }
}
function settle() {
  const jobs = vm.runtime.executePendingJobs(64);
  if (jobs.error) { jobs.error.dispose(); throw Error('script'); }
  if (jobs.value === 64 || performance.now() > deadline) throw Error('limit');
}
async function start({ source, width }) {
  if (typeof source !== 'string' || source.length > 1048576) throw Error('limit');
  const module = await engine;
  vm = module.newContext();
  vm.runtime.setMemoryLimit(48 * 1024 * 1024);
  vm.runtime.setMaxStackSize(512 * 1024);
  vm.runtime.setInterruptHandler(() => performance.now() > deadline);
  deadline = performance.now() + 3500;
  run(__CO2_VISUAL_RUNTIME__);
  const names = JSON.parse(run('JSON.stringify(Object.keys(Plot))', 'exports', false, true));
  const plot = names.filter(key => /^[a-zA-Z][a-zA-Z0-9]*$/.test(key))
    .map(key => 'export const ' + key + '=globalThis.Plot.' + key + ';').join('') + 'export default globalThis.Plot;';
  vm.runtime.setModuleLoader(name => {
    const kind = modules.get(name);
    if (!kind) { unsupported = true; return { error: Error('unsupported') }; }
    return kind === 'plot' ? plot : 'export {};';
  });
  const scripts = JSON.parse(run('loadVisual(' + JSON.stringify(source) + ',' + width + ')', 'fragment', false, true));
  for (const [i, script] of scripts.entries()) {
    if (script.src !== null) {
      if (!modules.has(script.src)) throw Error('unsupported');
    } else run(script.code, 'visual-' + i + '.js', script.module);
    settle();
  }
  run('updateVisual({type:"ready"})');
}
self.onmessage = async ({ data }) => {
  try {
    if (data.type === 'start' && !vm) await start(data);
    else {
      deadline = performance.now() + 1000;
      run('updateVisual(' + JSON.stringify(data) + ')');
    }
    settle();
    if (unsupported) throw Error('unsupported');
    const html = run('visualSnapshot()', 'snapshot', false, true);
    if (html.length > 2 * 1024 * 1024) throw Error('limit');
    self.postMessage(html === last && last ? { type: 'idle' } : { type: 'view', html });
    last = html;
  } catch (err) {
    self.postMessage({ type: 'failed', reason: unsupported || err.message === 'unsupported' ? 'dependency'
      : err.message === 'limit' || performance.now() > deadline ? 'limit' : 'script' });
    self.close();
  }
};
