const api = globalThis.browser ?? globalThis.chrome;
const toggle = document.querySelector('#enabled');
const status = document.querySelector('#status');
async function refresh(enabled) {
  try {
    const state = await api.runtime.sendMessage({ enabled });
    toggle.checked = state.enabled;
    toggle.disabled = false;
    // "Native messaging host not found" only means the optional LOCAL bridge is not installed. The lmctl.ai route (https://lmctl.ai/browser) does not need it.
    const noHost = /native messaging host (not found|has exited)|not found/i.test(state.error ?? '');
    status.textContent = state.connected ? 'Connected · port ' + state.port
      : noHost ? 'Ready for https://lmctl.ai/browser (no local bridge installed; it is optional)'
      : state.error ?? (state.connecting ? 'Connecting…' : 'Off');
  } catch (error) { status.textContent = error.message; }
}
toggle.onchange = () => refresh(toggle.checked);
await refresh();
setInterval(() => refresh(), 750);
