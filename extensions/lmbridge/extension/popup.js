const api = globalThis.browser ?? globalThis.chrome;
const get = id => document.getElementById(id);
let granted = false;

async function currentTab() {
  const [tab] = await api.tabs.query({ active: true, currentWindow: true });
  let origin;
  try {
    const url = new URL(tab?.url);
    if (['http:', 'https:'].includes(url.protocol)) origin = url.origin;
  } catch {}
  get('tab').textContent = origin ? 'This tab · ' + origin : 'Open an HTTP(S) tab and use the extension action there.';
  return { tab, origin };
}

async function update(op = 'status') {
  try {
    const { tab, origin } = await currentTab();
    const state = await api.runtime.sendMessage({ op, windowId: tab?.windowId, tabId: tab?.id, url: tab?.url });
    if (!state.ok) throw Error(state.error);
    granted = state.tabIds.includes(tab?.id);
    get('status').textContent = state.connected
      ? state.paused ? 'LLM connected · Paused — ' + state.paused : `LLM connected · ${state.grants} granted tab(s)`
      : state.connectionError ?? (state.connecting ? 'Connecting…' : 'Disconnected');
    get('connect').disabled = state.connected || state.connecting;
    get('disconnect').disabled = !state.connected && !state.connecting;
    get('grant').disabled = !state.connected || Boolean(state.paused) || !origin;
    get('grant').textContent = granted ? 'Revoke this tab' : 'Grant this tab';
    get('connection').hidden = !state.credentials;
    if (state.credentials) {
      const settings = `export LMBRIDGE_URL=${state.credentials.url}\nexport LMBRIDGE_TOKEN=${state.credentials.token}`;
      if (get('settings').value !== settings) get('settings').value = settings;
    } else get('settings').value = '';
  } catch (error) {
    get('status').textContent = error.message;
  }
}

get('connect').onclick = () => update('connect');
get('disconnect').onclick = () => update('disconnect');
get('grant').onclick = () => update(granted ? 'revoke' : 'grant');
if ((await api.runtime.getPlatformInfo()).os === 'linux') {
  await update();
  setInterval(() => update(), 750);
} else {
  get('status').textContent = 'LM Bridge requires desktop Linux and the separately installed companion host.';
  for (const id of ['connect', 'disconnect', 'grant']) get(id).disabled = true;
}
