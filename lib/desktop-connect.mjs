import { attachDesktop, DesktopIpc } from './desktop-ipc.mjs';
import { createDesktopUploadHistory } from './desktop-upload-history.mjs';
import { createDesktopAppLauncher } from './desktop-app-launcher.mjs';
import { createDesktopAppConnection } from './desktop-app-connection.mjs';

// The new path uses a Desktop-started MCP App for reads and the official
// persistent queue for writes. Only Desktop executes the shared conversation.
export async function attachDesktopCompatible(options = {}) {
  try {
    const attachment = await attachDesktop(options);
    attachment.reconnect = async () => { const ipc = await DesktopIpc.connect(options.endpoint); ipc.close(); };
    return attachment;
  }
  catch (error) {
    if (!['darwin', 'win32'].includes(process.platform) || options.endpoint !== undefined || !options.runtimeDir || !options.resourceRoot
      || error.code !== 'DESKTOP_IPC_UNAVAILABLE' || !['ENOENT', 'ECONNREFUSED'].includes(error.systemCode)) throw error;
  }
  const [{ createDesktopAppBridge }, { attachDesktopApp }, { createDesktopQueue }] = await Promise.all([
    import('./desktop-app-bridge.mjs'), import('./desktop-app-adapter.mjs'), import('./desktop-queue.mjs'),
  ]);
  const launcher = await createDesktopAppLauncher(options);
  const bridge = await createDesktopAppBridge({ runtimeDir: options.runtimeDir });
  const queue = createDesktopQueue({ cliPath: launcher.cliPath, wakeThread: id => launcher.wakeThread(id) });
  const openThread = options.openThread ?? launcher.openThread;
  const connection = createDesktopAppConnection({ bridge, launcher, signal: options.signal, catalog: options.catalog, openThread });
  try {
    // Windows brokers interactive thread navigation through its native manager.
    const attachment = await attachDesktopApp({ bridge: connection, queue, catalog: options.catalog, deferConnection: true,
      uploadHistory: createDesktopUploadHistory(options.runtimeDir), openThread });
    attachment.checkConnection = connection.check;
    const notify = () => attachment.emit('state-changed');
    // The initial check runs before the service can subscribe to the attachment.
    const diagnostic = event => {
      if (!attachment.emit('diagnostic', event)) options.onDiagnostic?.(event);
    };
    connection.on('state-changed', notify);
    connection.on('diagnostic', diagnostic);
    Object.defineProperty(attachment, 'desktopInfo', { get: () => ({ ...connection.getInfo(),
      capabilities: attachment.capabilities }) });
    attachment.reconnect = async intent => {
      const wasConnected = connection.connected;
      await connection.reconnect(intent);
      if (!wasConnected && connection.connected) await queue.wakePending();
    };
    const close = attachment.close.bind(attachment); let closing;
    attachment.close = () => {
      connection.off('state-changed', notify);
      connection.off('diagnostic', diagnostic);
      return closing ??= Promise.all([close(), queue.close()]).then(() => {});
    };
    await connection.check();
    return attachment;
  } catch (error) { await Promise.all([queue.close(), connection.close()]); throw error; }
}
