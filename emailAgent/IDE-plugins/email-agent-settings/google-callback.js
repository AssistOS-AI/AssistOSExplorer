const params = new URLSearchParams(location.search);
history.replaceState(null, '', location.pathname);

const state = params.get('state');
const code = params.get('code');
const denied = params.has('error');
const status = document.querySelector('#callbackStatus');
if (/^[A-Za-z0-9_-]{43}$/.test(state || '') && (code || denied)) {
    const channel = new BroadcastChannel(`emailagent-google-${state}`);
    channel.postMessage({ state, code, denied });
    channel.close();
    status.textContent = 'Return to EmailAgent Settings to see the connection result. You can close this tab.';
} else {
    status.textContent = 'Google authorization could not be completed. Start again in EmailAgent Settings.';
}
