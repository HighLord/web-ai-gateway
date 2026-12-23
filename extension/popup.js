import { PROVIDERS, describeProvider, describePairing } from './lib/describe.js';

const $ = (id) => document.getElementById(id);
const send = (message) => chrome.runtime.sendMessage(message);

function renderProviders(status) {
  const items = PROVIDERS.map((provider) => {
    const info = describeProvider(provider, status.providers[provider.id], status.paired, Date.now());
    const item = document.createElement('li');
    item.dataset.state = info.state;
    const dot = document.createElement('span');
    dot.className = 'dot';
    const name = document.createElement('strong');
    name.textContent = provider.label;
    const text = document.createElement('p');
    text.textContent = info.text;
    item.append(dot, name, text);
    if (info.state === 'waiting' || info.state === 'problem') {
      const link = document.createElement('a');
      link.href = provider.openUrl;
      link.target = '_blank';
      link.rel = 'noopener';
      link.textContent = `Open ${provider.label}`;
      item.append(link);
    }
    return item;
  });
  $('providers').replaceChildren(...items);
}

async function render() {
  const status = await send({ type: 'status' });
  const pairing = describePairing(status);
  $('version').textContent = `v${status.version}`;
  $('pairingText').textContent = pairing.text;
  $('pendingActions').hidden = pairing.state !== 'pending';
  $('openDashboard').hidden = pairing.state === 'paired';
  $('serverUrl').value = status.serverUrl;
  renderProviders(status);
}

async function act(message, doneText) {
  const result = await send(message);
  $('message').textContent = result?.ok === false ? `Failed: ${result.error}` : doneText;
  await render();
}

$('approve').addEventListener('click', () => act({ type: 'approve-pairing' }, 'Paired.'));
$('dismiss').addEventListener('click', () => act({ type: 'dismiss-pairing' }, 'Dismissed.'));
$('save').addEventListener('click', () => {
  const message = { type: 'save-settings', serverUrl: $('serverUrl').value };
  if ($('extensionToken').value.trim()) message.extensionToken = $('extensionToken').value;
  $('extensionToken').value = '';
  return act(message, 'Saved.');
});

render();
