// Shared by the YouTube page scripts and the settings page.
//
// What's saved (chrome.storage.local, on this computer only):
//   p:<channel id>  one commenter with public subscriptions:
//                   { read: when their list was read, seen: [each time you came across them],
//                     subs: { channel id: subscriber count or null } }
//   sources         channel id -> last time you watched one of its videos (left out of the shelf)
//   settings        your changes to DEFAULTS
//   requests        minute -> requests sent to YouTube that minute (last 24 hours)
//   stopped         set when YouTube pushed back; collecting waits until you press Resume
//   changed         when saved people last changed, so the shelf knows to recount
//   log             one entry per video collected, for your own statistics (last 2,000 videos)
//   blocked         channels you chose "Don't recommend channel" for on the shelf, in the order you blocked them:
//                   [{ id, name }]. Older versions saved bare channel ids; NB.blocked() reads both.
//   visibility      whether your own subscriptions are public, checked on every home page visit:
//                   { t, channelId, public, error }
// All times are UTC milliseconds (Date.now()).
const NB = {
  DEFAULTS: {
    collect: true,        // collect while you watch
    commenters: 20,       // commenters read per video
    order: 'newest',      // 'newest' or 'top'
    fromShelf: false,     // collect from channels the shelf showed you (off: skip them until you subscribe)
    rereadDays: 30,      // read a known person's list again after this many days
    capMB: 9,             // past this, the oldest encounters are dropped (Chrome's limit is 10)
    vote: 'one',          // how a neighbor's follows count: 'one' each, or 'pie' (1 split across everything they follow)
    size: 'sqrt',         // what a channel's neighbor count is divided by: 'none', 'sqrt' or 'full' subscriber count
    minFollowers: 2,      // fewest neighbors who must follow a channel for it to be shown
    pauseSec: 0.5,        // wait before each request to YouTube
  },
  PERSON: 'p:',
  MB: 1024 * 1024,
  TV_VERSION: '7.20251120.10.00',   // YouTube's TV client, the one that still shows people's subscriptions

  // The "Subscriptions" shelf in a TV browse of someone's channel, or undefined if their list isn't public.
  subscriptionsShelf: res => [...NB.find(res, 'shelfRenderer')].find(x => JSON.stringify(x.headerRenderer || {}).includes('Subscriptions')),

  async settings() {
    const { settings } = await chrome.storage.local.get('settings');
    return { ...NB.DEFAULTS, ...settings };
  },

  async people() {
    const all = await chrome.storage.local.get(null);
    return Object.entries(all).filter(([k]) => k.startsWith(NB.PERSON));
  },

  touch: () => chrome.storage.local.set({ changed: Date.now() }),

  // The shelf's block list, oldest first. Blocks saved before names were kept have name ''.
  async blocked() {
    const { blocked = [] } = await chrome.storage.local.get('blocked');
    return blocked.map(b => typeof b === 'string' ? { id: b, name: '' } : b);
  },

  // Read fresh each time, so the shelf and the settings page can't overwrite each other's changes.
  async block(id, name) {
    const list = (await NB.blocked()).filter(b => b.id !== id);
    list.push({ id, name });
    await chrome.storage.local.set({ blocked: list });
  },

  async unblock(id) {
    await chrome.storage.local.set({ blocked: (await NB.blocked()).filter(b => b.id !== id) });
  },

  // Removes encounters at or after `since`. A person left with no encounters is deleted.
  async deleteSince(since) {
    const set = {}, remove = [];
    for (const [key, p] of await NB.people()) {
      const seen = p.seen.filter(t => t < since);
      if (!seen.length) remove.push(key);
      else if (seen.length < p.seen.length) set[key] = { ...p, seen };
    }
    const { sources = {}, log = [] } = await chrome.storage.local.get(['sources', 'log']);
    for (const [id, t] of Object.entries(sources)) if (t >= since) delete sources[id];
    await chrome.storage.local.remove(remove);
    await chrome.storage.local.set({ ...set, sources, log: log.filter(e => e.t < since) });
    await NB.touch();
    return remove.length;
  },

  // Over the cap: drop the oldest encounters until storage is back under 90% of it.
  // In practice that removes the people last seen longest ago, then older encounters of everyone left.
  async trim(capMB) {
    const cap = capMB * NB.MB;
    let used = await chrome.storage.local.getBytesInUse(null);
    if (used <= cap) return 0;
    const people = (await NB.people())
      .map(([key, p]) => ({ key, p, last: Math.max(...p.seen), bytes: key.length + JSON.stringify(p).length }))
      .sort((a, b) => a.last - b.last);
    const remove = [];
    let cutoff = 0;
    for (const x of people) {
      if (used <= cap * 0.9) break;
      remove.push(x.key);
      used -= x.bytes;
      cutoff = x.last;
    }
    const set = {};
    for (const x of people.slice(remove.length)) {
      const seen = x.p.seen.filter(t => t > cutoff);
      if (seen.length < x.p.seen.length) set[x.key] = { ...x.p, seen };
    }
    await chrome.storage.local.remove(remove);
    await chrome.storage.local.set(set);
    await NB.touch();
    console.info(`[Neighbors] Storage over ${capMB} MB: dropped ${remove.length} people last seen before ${new Date(cutoff).toLocaleString()}.`);
    return remove.length;
  },

  async countRequest() {
    const { requests = {} } = await chrome.storage.local.get('requests');
    const minute = Math.floor(Date.now() / 60000);
    requests[minute] = (requests[minute] || 0) + 1;
    for (const m of Object.keys(requests)) if (m < minute - 24 * 60) delete requests[m];
    await chrome.storage.local.set({ requests });
  },

  async requestStats() {
    const { requests = {} } = await chrome.storage.local.get('requests');
    const minute = Math.floor(Date.now() / 60000);
    let lastHour = 0, lastDay = 0;
    for (const [m, n] of Object.entries(requests)) {
      if (m > minute - 60) lastHour += n;
      if (m > minute - 24 * 60) lastDay += n;
    }
    return { lastHour, lastDay };
  },

  async addLog(entry) {
    const { log = [] } = await chrome.storage.local.get('log');
    log.push(entry);
    await chrome.storage.local.set({ log: log.slice(-2000) });
  },

  async stop(reason) {
    const stats = await NB.requestStats();
    await chrome.storage.local.set({ stopped: { at: Date.now(), reason, ...stats } });
    console.warn(`[Neighbors] Stopped collecting: ${reason}. Requests in the last hour: ${stats.lastHour}, last day: ${stats.lastDay}.`);
  },

  async stopped() {
    return (await chrome.storage.local.get('stopped')).stopped || null;
  },

  // Every value under `node` stored at `key`, at any depth.
  *find(node, key) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { for (const v of node) yield* NB.find(v, key); return; }
    for (const [k, v] of Object.entries(node)) {
      if (k === key) yield v;
      yield* NB.find(v, key);
    }
  },
};
