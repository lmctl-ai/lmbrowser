// Extension-side session transport. Only the adapter knows Native Messaging.
export function openTransport(runtime, name = 'dev.lmbridge.host') {
  const port = runtime.connectNative(name);
  return {
    send(message) { port.postMessage(message); },
    close() { port.disconnect(); },
    onMessage(callback) { port.onMessage.addListener(callback); },
    onDisconnect(callback) {
      port.onDisconnect.addListener(() => callback(port.error?.message ?? runtime.lastError?.message));
    },
  };
}
