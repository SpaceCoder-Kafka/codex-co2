// Platform shims loaded *inside* QuickJS before the DOM and Plot bundles.
globalThis.atob = input => {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let out = '', bits = 0, buffer = 0;
  for (const char of input) {
    if (char === '=') break;
    const value = chars.indexOf(char);
    if (value < 0) continue;
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits >= 8) out += String.fromCharCode((buffer >> (bits -= 8)) & 255);
  }
  return out;
};
globalThis.console = { log() {}, warn() {}, error() {}, debug() {}, info() {} };
globalThis.Intl = {
  NumberFormat: class {
    format(value) { return String(value); }
  },
  DateTimeFormat: class {
    format(value) { return new Date(value).toISOString().slice(0, 10); }
  },
};
globalThis.performance = { now: () => Date.now() };
globalThis.queueMicrotask = callback => Promise.resolve().then(callback);
globalThis.requestAnimationFrame = callback => queueMicrotask(() => callback(Date.now()));
globalThis.cancelAnimationFrame = () => {};
globalThis.setTimeout = (callback, delay, ...args) => queueMicrotask(() => callback(...args));
globalThis.clearTimeout = () => {};
