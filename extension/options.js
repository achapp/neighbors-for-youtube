const $ = id => document.getElementById(id);
const FIELDS = Object.keys(NB.DEFAULTS);

async function showSettings() {
  const s = await NB.settings();
  for (const f of FIELDS) {
    const input = $(f);
    if (input.type === 'checkbox') input.checked = s[f];
    else input.value = s[f];
  }
}

async function save() {
  const settings = {};
  for (const f of FIELDS) {
    const input = $(f);
    if (input.type === 'checkbox') settings[f] = input.checked;
    else if (input.type === 'number') {
      const n = Number(input.value);
      settings[f] = input.value === '' || Number.isNaN(n) ? NB.DEFAULTS[f] : Math.min(Math.max(n, Number(input.min)), Number(input.max));
    } else settings[f] = input.value;
  }
  await chrome.storage.local.set({ settings });
  $('saved').textContent = 'Saved. Applies to the next video you open.';
}

async function showStatus() {
  const [people, used, stats, stopped, s, { log = [], subscriptions: subs, subscriptionsError: subsErr }] = await Promise.all([
    NB.people(), chrome.storage.local.getBytesInUse(null), NB.requestStats(), NB.stopped(), NB.settings(),
    chrome.storage.local.get(['log', 'subscriptions', 'subscriptionsError']),
  ]);
  const when = t => new Date(t).toLocaleString();
  $('subs').textContent = (subs ? `${subs.ids.length.toLocaleString()} channels, read ${when(subs.t)}${subs.partial ? ' (incomplete)' : ''}` : 'Not read yet')
    + (subsErr ? `. Last attempt failed ${when(subsErr.t)}: ${subsErr.message}` : '');
  $('logged').textContent = log.length.toLocaleString();
  $('people').textContent = people.filter(([, p]) => p.seen.length).length.toLocaleString();
  $('storage').textContent = `${(used / NB.MB).toFixed(2)} MB of ${s.capMB} MB`;
  $('hour').textContent = stats.lastHour.toLocaleString();
  $('day').textContent = stats.lastDay.toLocaleString();
  $('stopped').hidden = !stopped;
  if (stopped) {
    $('stopped-text').textContent = `${new Date(stopped.at).toLocaleString()}: ${stopped.reason}. `
      + `At that point: ${stopped.lastHour} requests in the last hour, ${stopped.lastDay} in the last 24 hours.`;
  }
}

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

// The shelf's block list, newest first, each with an Unblock button.
async function showBlocked() {
  const [list, { feeds = {}, avatars = {} }] = await Promise.all([NB.blocked(), chrome.storage.local.get(['feeds', 'avatars'])]);
  // Blocks saved before names were kept: fill in the name from the shelf's feed cache while it still has it, and save it.
  const named = list.map(b => b.name || !feeds[b.id]?.name ? b : { ...b, name: feeds[b.id].name });
  if (named.some((b, i) => b !== list[i])) await chrome.storage.local.set({ blocked: named });

  const box = $('blocked');
  if (!named.length) { box.replaceChildren(el('p', 'note', 'None.')); return; }
  box.replaceChildren(...named.slice().reverse().map(b => {
    const name = b.name || 'Unknown channel';
    const channel = el('a', 'channel');
    channel.href = 'https://www.youtube.com/channel/' + b.id;
    channel.target = '_blank';
    channel.rel = 'noopener';
    const avatar = el('span', 'avatar');
    if (avatars[b.id]?.url) {
      const img = el('img');
      img.src = avatars[b.id].url;
      img.alt = '';
      avatar.append(img);
    } else {
      avatar.textContent = (b.name.trim()[0] || '?').toUpperCase();
    }
    channel.append(avatar, el('span', null, name));
    const unblock = el('button', null, 'Unblock');
    unblock.addEventListener('click', async () => {
      await NB.unblock(b.id);
      $('saved').textContent = `Unblocked ${name}. It can show up on the shelf again from the next draw.`;
    });
    const row = el('div', 'row');
    row.append(channel, unblock);
    return row;
  }));
}

$('download').addEventListener('click', async () => {
  const [{ log = [] }, settings, requests, stopped] = await Promise.all([
    chrome.storage.local.get('log'), NB.settings(), NB.requestStats(), NB.stopped(),
  ]);
  const people = (await NB.people()).length;
  const file = { exported: Date.now(), settings, requests, stopped, people, log };
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify(file, null, 1)], { type: 'application/json' }));
  a.download = `neighbors-log-${new Date().toISOString().slice(0, 16).replace(':', '')}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
});

$('rereadSubs').addEventListener('click', async () => {
  await chrome.storage.local.remove(['subscriptions', 'subscriptionsError']);
  $('saved').textContent = 'Your subscriptions will be read again the next time you open the YouTube home page.';
  showStatus();
});

$('resume').addEventListener('click', async () => {
  await chrome.storage.local.remove('stopped');
  showStatus();
});

$('delete').addEventListener('click', async () => {
  const range = $('range');
  const label = range.options[range.selectedIndex].text;
  if (!confirm(`Delete encounters from ${label}?`)) return;
  const since = range.value === 'all' ? 0 : Date.now() - Number(range.value);
  const removed = await NB.deleteSince(since);
  $('saved').textContent = `Deleted encounters from ${label}. ${removed} people had none left and were deleted.`;
  showStatus();
});

for (const f of FIELDS) $(f).addEventListener('change', save);
// Collecting writes on every request, so refresh the status at most every 2 seconds.
let pending = null;
chrome.storage.onChanged.addListener(changes => {
  if ('blocked' in changes) showBlocked();   // blocked or unblocked here or on the shelf
  pending ??= setTimeout(() => { pending = null; showStatus(); }, 2000);
});
showSettings();
showStatus();
showBlocked();
