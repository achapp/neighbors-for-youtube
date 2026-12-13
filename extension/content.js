// Draws a shelf on the YouTube home page from the neighbors collect.js has saved.
// Each visit is a weighted random draw, so better-scoring channels show up more often but nothing is guaranteed.
(() => {
  // ---- Knobs ----
  const SHOW = 12;                    // cards per draw
  const FLATTEN = 0.5;                // weight = score ^ FLATTEN. Lower means more rotation, 0 means pure random.
  const RECENT_MS = 12 * 3600e3;      // a channel shown this recently...
  const RECENT_FACTOR = 0.25;         // ...has its weight multiplied by this
  const NOT_INTERESTED_FACTOR = 0.5;  // each "Not interested" on one of a channel's videos multiplies its weight by this
  const NEWEST = 3;                   // pick a random one of the channel's newest N full-length videos
  const FEED_TTL = 6 * 3600e3;        // how long a channel's RSS feed is cached
  const SUBS_TTL = 24 * 3600e3;       // how long your subscription list is cached
  const AVATAR_TTL = 7 * 24 * 3600e3; // how long a channel's avatar is cached
  // ----------------

  const store = {
    async get(key, fallback) {
      try { const r = await chrome.storage.local.get(key); return r[key] ?? fallback; } catch { return fallback; }
    },
    async set(key, value) {
      try { await chrome.storage.local.set({ [key]: value }); } catch {}
    },
  };

  // Feedback, all kept on this computer:
  //   blocked:     channels never to show ("Don't recommend channel"), see NB.blocked(); undone on the settings page
  //   hidden:      video ids never to show ("Not interested")
  //   lessOf:      channel id -> how many of its videos got "Not interested"
  //   shownAt:     channel id -> when it was last shown
  // None of this is sent to YouTube.
  async function loadState() {
    const [blocked, hidden, lessOf, shownAt, subs, settings] = await Promise.all([
      NB.blocked().then(list => new Set(list.map(b => b.id))).catch(() => new Set()),
      store.get('hidden', []), store.get('lessOf', {}),
      store.get('shownAt', {}), subscriptions(), NB.settings(),
    ]);
    return { blocked, hidden, lessOf, shownAt, subs, settings, pool: await pool(settings) };
  }

  // ---- Ranking the saved neighbors ----
  // Each person with at least one encounter is a neighbor. How their follows count ('vote' setting):
  //   'one': each neighbor gives every channel they follow 1.
  //   'pie': each neighbor has 1 in total, split evenly across everything they follow,
  //          so someone following 40 channels gives each 1/40 and someone following 1,200 gives each 1/1,200.
  // score = those votes / the channel's size ('none', 'sqrt' or 'full' subscriber count).
  // minFollowers and the shelf's "N neighbors" always use the true number of people.
  // Recounted only when saved people or the settings change.
  let ranked = null;
  async function pool(s) {
    const { changed = 0 } = await chrome.storage.local.get('changed');
    const key = JSON.stringify([changed, s.size, s.minFollowers, s.vote]);
    if (ranked?.key === key) return ranked;
    const all = await chrome.storage.local.get(null);
    const sources = all.sources || {};
    const fans = {}, pie = {}, size = {};
    let people = 0;
    for (const [k, p] of Object.entries(all)) {
      if (!k.startsWith(NB.PERSON) || !p.seen?.length) continue;
      people++;
      const follows = Object.entries(p.subs);
      for (const [id, n] of follows) {
        fans[id] = (fans[id] || 0) + 1;
        pie[id] = (pie[id] || 0) + 1 / follows.length;
        if (n != null) size[id] = n;
      }
    }
    const channels = [];
    for (const [id, f] of Object.entries(fans)) {
      if (f < s.minFollowers || id in sources) continue;   // too few neighbors, or a channel you watch
      if (s.size !== 'none' && size[id] == null) continue;  // size unknown, so it can't be adjusted
      const n = Math.max(size[id] || 0, 1000);              // otherwise a channel with 5 subscribers beats everything
      const votes = s.vote === 'pie' ? pie[id] : f;
      const score = s.size === 'full' ? votes / n : s.size === 'sqrt' ? votes / Math.sqrt(n) : votes;
      channels.push({ id, fans: f, subscribers: size[id] ?? null, score });
    }
    channels.sort((a, b) => b.score - a.score);
    ranked = { key, people, channels: channels.slice(0, 100) };
    return ranked;
  }

  // ---- Your subscriptions, so channels you already follow are left out ----
  // Reads your "All subscriptions" list (browse FEchannels) and its "load more" pages through InnerTube, signed in.
  async function subscriptions() {
    const cached = await store.get('subscriptions', null);
    if (cached && Date.now() - cached.t < (cached.partial ? 3600e3 : SUBS_TTL)) return new Set(cached.ids);
    const ids = new Set();
    let partial = false, pages = 1;
    try {
      const version = clientVersion();
      if (!version) throw new Error('could not find the client version on the page');
      const first = await innertube('browse', { browseId: 'FEchannels' }, version);   // your "All subscriptions" list
      let token = collectChannels(first.contents, ids);
      for (; pages < 50 && token; pages++) {
        const more = await innertube('browse', { continuation: token }, version);
        token = collectChannels(more.onResponseReceivedActions, ids);
      }
      if (!ids.size) throw new Error('YouTube returned an empty subscription list, so the page may be signed in to a different account or channel than the one you use');
      console.info(`[Neighbors] Found ${ids.size} subscriptions to leave out (${pages} pages).`);
    } catch (e) {
      partial = true;
      await store.set('subscriptionsError', { t: Date.now(), message: String(e?.message || e), got: ids.size });
      console.warn(`[Neighbors] Could not read all of your own subscriptions (to leave them off the shelf): ${e?.message || e}. `
        + `Got ${ids.size} from ${pages} page(s).`);
    }
    if (ids.size) await store.set('subscriptions', { t: Date.now(), ids: [...ids], partial, pages });
    if (!partial) await chrome.storage.local.remove('subscriptionsError').catch(() => {});
    return ids;
  }

  // ---- Whether your own subscriptions are public ----
  // Finds your channel in the account menu (signed in), then looks at it the way other people's copies of
  // Neighbors do: through the TV client, without your login. Checked on every home page visit, so a change shows up right away.
  let checking = null;
  function checkVisibility() {
    return (checking ??= (async () => {
      const result = { t: Date.now(), channelId: null, public: null };
      try {
        const version = clientVersion();
        if (!version) throw new Error('could not find the client version on the page');
        const menu = await innertube('account/account_menu', {}, version);
        // The menu's "Your channel" link. No channel means there are no subscriptions anyone could read.
        result.channelId = [...NB.find(menu, 'browseEndpoint')].map(e => e.browseId).find(id => /^UC[\w-]{22}$/.test(id || '')) || null;
        if (result.channelId) {
          const res = await fetch('https://www.youtube.com/youtubei/v1/browse?prettyPrint=false', {
            method: 'POST',
            credentials: 'omit',
            headers: { 'Content-Type': 'application/json', 'X-Youtube-Client-Name': '7', 'X-Youtube-Client-Version': NB.TV_VERSION },
            body: JSON.stringify({
              context: { client: { clientName: 'TVHTML5', clientVersion: NB.TV_VERSION, hl: 'en', gl: 'US' } },
              browseId: result.channelId,
            }),
          });
          if (!res.ok) throw new Error(`TV browse returned ${res.status}`);
          result.public = !!NB.subscriptionsShelf(await res.json());
        }
        console.info(`[Neighbors] Your channel ${result.channelId || '(none found)'}: subscriptions are ${result.public ? 'public' : 'private'}.`);
      } catch (e) {
        result.error = String(e?.message || e);
        console.warn(`[Neighbors] Could not check whether your subscriptions are public: ${result.error}`);
      }
      await store.set('visibility', result);
    })().finally(() => { checking = null; }));
  }

  // Collects every channel id under a node, and returns the list's "load more" token, if any.
  // Only tokens inside a continuationItemRenderer count; the page has others (sort menus and such).
  // Over-collecting ids is harmless: at worst a channel is left out of the shelf.
  function collectChannels(node, ids) {
    let token = null;
    (function walk(n) {
      if (!n || typeof n !== 'object') return;
      if (Array.isArray(n)) { n.forEach(walk); return; }
      for (const [k, v] of Object.entries(n)) {
        if ((k === 'channelId' || k === 'browseId') && typeof v === 'string' && /^UC[\w-]{22}$/.test(v)) ids.add(v);
        else if (k === 'continuationItemRenderer') {
          token = v?.continuationEndpoint?.continuationCommand?.token || token;
          walk(v);
        } else walk(v);
      }
    })(node);
    return token;
  }

  // One logged-in InnerTube request, signed the way YouTube's own page signs them.
  // context is either a full InnerTube context object or just a client version string.
  async function innertube(endpoint, body, context) {
    if (typeof context === 'string') context = { client: { clientName: 'WEB', clientVersion: context } };
    const clientVersion = context.client.clientVersion;
    const cookie = name => document.cookie.match(new RegExp('(?:^|;\\s*)' + name + '=([^;]+)'))?.[1];
    const sid = cookie('SAPISID') || cookie('__Secure-3PAPISID');
    if (!sid) throw new Error('not signed in');
    // Which signed-in Google account (AuthUser), and which of its channels (brand accounts act "on behalf of" a page id).
    const authUser = pageConfig('SESSION_INDEX') || '0';
    const pageId = pageConfig('DELEGATED_SESSION_ID');
    if (pageId) context = { ...context, user: { ...context.user, onBehalfOfUser: pageId } };
    const origin = 'https://www.youtube.com';
    const ts = Math.floor(Date.now() / 1000);
    const digest = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(`${ts} ${sid} ${origin}`));
    const hash = [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
    const res = await fetch(`${origin}/youtubei/v1/${endpoint}?prettyPrint=false`, {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `SAPISIDHASH ${ts}_${hash}`,
        'X-Origin': origin,
        'X-Goog-AuthUser': authUser,
        ...(pageId ? { 'X-Goog-PageId': pageId } : {}),
        'X-Youtube-Client-Name': '1',
        'X-Youtube-Client-Version': clientVersion,
        ...(context.client.visitorData ? { 'X-Goog-Visitor-Id': context.client.visitorData } : {}),
      },
      body: JSON.stringify({ context, ...body }),
    });
    if (!res.ok) throw new Error(`InnerTube ${endpoint} returned ${res.status}`);
    return res.json();
  }

  // Weighted sampling without replacement: sort by random ^ (1 / weight). Returns the whole pool in draw order.
  function draw(pool, state) {
    const now = Date.now();
    const live = pool.filter(c => !state.blocked.has(c.id) && !state.subs.has(c.id));
    const max = Math.max(...live.map(c => c.score)) || 1;
    return live
      .map(c => {
        let w = (c.score / max) ** FLATTEN;
        if (now - (state.shownAt[c.id] || 0) < RECENT_MS) w *= RECENT_FACTOR;
        w *= NOT_INTERESTED_FACTOR ** (state.lessOf[c.id] || 0);
        return { c, key: Math.random() ** (1 / Math.max(w, 1e-6)) };
      })
      .sort((a, b) => b.key - a.key)
      .map(x => x.c);
  }

  const text = (node, tag) => node.getElementsByTagName(tag)[0]?.textContent || '';

  async function fetchFeed(channelId) {
    // UULF is the channel's full-length uploads (no Shorts). Fall back to all uploads.
    for (const q of ['playlist_id=UULF' + channelId.slice(2), 'channel_id=' + channelId]) {
      try {
        const res = await fetch('https://www.youtube.com/feeds/videos.xml?' + q);
        if (!res.ok) continue;
        const xml = new DOMParser().parseFromString(await res.text(), 'application/xml');
        const name = text(xml, 'name');   // the feed's author, which comes before the entries
        const videos = [...xml.getElementsByTagName('entry')].map(e => ({
          id: text(e, 'yt:videoId'),
          title: text(e, 'title'),
          published: text(e, 'published'),
          views: +(e.getElementsByTagName('media:statistics')[0]?.getAttribute('views') || 0),
        })).filter(v => v.id);
        if (videos.length) return { name, videos: videos.slice(0, 8) };
      } catch {}
    }
    return { name: '', videos: [] };
  }

  // Loads feeds for several channels, reading and writing the cache once so parallel fetches don't overwrite each other.
  async function loadFeeds(ids) {
    const cache = await store.get('feeds', {});
    const now = Date.now();
    const missing = ids.filter(id => !(cache[id] && 'name' in cache[id] && now - cache[id].t < FEED_TTL));
    const fresh = await Promise.all(missing.map(fetchFeed));
    missing.forEach((id, i) => { cache[id] = { t: now, ...fresh[i] }; });
    for (const id of Object.keys(cache)) if (now - cache[id].t > FEED_TTL * 4) delete cache[id];
    await store.set('feeds', cache);
    return Object.fromEntries(ids.map(id => [id, cache[id]]));
  }

  // Channel avatars. RSS doesn't include them, so read the channel page's og:image (the avatar used for link previews).
  async function fetchAvatar(channelId) {
    try {
      const html = await (await fetch('https://www.youtube.com/channel/' + channelId)).text();
      const url = html.match(/<meta property="og:image" content="([^"]+)"/)?.[1];
      return url ? url.replace(/=s\d+-/, '=s88-') : null;
    } catch {
      return null;
    }
  }

  async function loadAvatars(ids) {
    const cache = await store.get('avatars', {});
    const now = Date.now();
    const missing = ids.filter(id => !(cache[id] && now - cache[id].t < AVATAR_TTL));
    const fresh = await Promise.all(missing.map(fetchAvatar));
    missing.forEach((id, i) => { cache[id] = { t: now, url: fresh[i] }; });
    await store.set('avatars', cache);
    return Object.fromEntries(ids.map(id => [id, cache[id].url]));
  }

  // ---- Formatting ----
  const compact = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 });
  function ago(iso) {
    const s = (Date.now() - new Date(iso)) / 1000;
    for (const [unit, len] of [['year', 31536000], ['month', 2592000], ['week', 604800], ['day', 86400], ['hour', 3600]]) {
      const n = Math.floor(s / len);
      if (n >= 1) return `${n} ${unit}${n > 1 ? 's' : ''} ago`;
    }
    return 'just now';
  }
  function el(tag, cls, content) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (content !== undefined) e.textContent = content;
    return e;
  }
  const link = (cls, href, content) => { const a = el('a', cls, content); a.href = href; return a; };
  const why = c => `${c.fans} neighbors follow`;

  // ---- The ⋮ menu ----
  let openMenu = null;
  function closeMenu() {
    openMenu?.owner.setAttribute('aria-expanded', 'false');
    openMenu?.remove();
    openMenu = null;
  }
  // Clicks on the button that opened it are left to that button, so it can toggle the menu closed.
  document.addEventListener('click', e => {
    if (openMenu && !openMenu.contains(e.target) && !openMenu.owner.contains(e.target)) closeMenu();
  }, true);
  document.addEventListener('keydown', e => { if (e.key === 'Escape') closeMenu(); });
  window.addEventListener('scroll', () => closeMenu(), { passive: true, capture: true });
  window.addEventListener('resize', () => closeMenu());

  // Icons are built as SVG elements, because YouTube blocks innerHTML (Trusted Types).
  const ICONS = {
    more: [['circle', { cx: 12, cy: 5, r: 1.6, fill: 'currentColor', stroke: 'none' }],
      ['circle', { cx: 12, cy: 12, r: 1.6, fill: 'currentColor', stroke: 'none' }],
      ['circle', { cx: 12, cy: 19, r: 1.6, fill: 'currentColor', stroke: 'none' }]],
    clock: [['circle', { cx: 12, cy: 12, r: 9 }], ['path', { d: 'M12 7v5l3.5 2' }]],
    share: [['path', { d: 'M14 5.5 20.5 12 14 18.5V15c-5 0-8 1.5-10.5 5 .8-6 4-9.6 10.5-10.4z' }]],
    notInterested: [['circle', { cx: 12, cy: 12, r: 9 }], ['path', { d: 'M5.6 5.6l12.8 12.8' }]],
    noChannel: [['circle', { cx: 12, cy: 12, r: 9 }], ['path', { d: 'M7.5 12h9' }]],
  };
  function icon(name) {
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('class', 'nb-icon');
    svg.setAttribute('aria-hidden', 'true');
    for (const [tag, attrs] of ICONS[name]) {
      const part = document.createElementNS(NS, tag);
      for (const [k, v] of Object.entries(attrs)) part.setAttribute(k, v);
      svg.append(part);
    }
    return svg;
  }

  // items: [iconName, label, action]
  function menuButton(items) {
    const b = el('button', 'nb-more');
    b.setAttribute('aria-label', 'Action menu');
    b.setAttribute('aria-haspopup', 'menu');
    b.append(icon('more'));
    b.addEventListener('click', e => {
      e.preventDefault();
      e.stopPropagation();
      const wasMine = openMenu?.owner === b;
      closeMenu();
      if (wasMine) return;
      const menu = el('div', 'nb-menu');
      menu.setAttribute('role', 'menu');
      menu.owner = b;
      for (const [name, label, action] of items) {
        const item = el('button', 'nb-menu-item');
        item.setAttribute('role', 'menuitem');
        item.append(icon(name), el('span', null, label));
        item.addEventListener('click', ev => { ev.stopPropagation(); closeMenu(); action(); });
        menu.append(item);
      }
      popUp(b, menu, 'right');
      menu.querySelector('button').focus();
    });
    return b;
  }

  // Shows a menu or panel next to the button that opened it. Attached to the body, like YouTube's own menus,
  // so nothing later on the page can cover it. Closed by closeMenu (outside click, Escape, scroll).
  function popUp(owner, box, align) {
    box.owner = owner;
    document.body.append(box);
    const r = owner.getBoundingClientRect();
    const { width, height } = box.getBoundingClientRect();
    let top = r.bottom + 4;
    if (top + height > window.innerHeight - 8) top = r.top - height - 4;   // flip up near the bottom
    box.style.top = Math.max(8, top) + 'px';
    const left = align === 'right' ? r.right - width : r.left;
    box.style.left = Math.max(8, Math.min(left, window.innerWidth - width - 8)) + 'px';
    owner.setAttribute('aria-expanded', 'true');
    openMenu = box;
  }

  // ---- Where the shelf's channels come from: the "?" panel, and a line while your own list is private ----
  const PRIVACY_URL = 'https://www.youtube.com/account_privacy';

  async function showInfo(owner) {
    const wasMine = openMenu?.owner === owner;
    closeMenu();
    if (wasMine) return;
    const v = await store.get('visibility', null);
    const status = !v ? 'Checking whether your subscriptions are public…'
      : v.error ? "Couldn't check whether your subscriptions are public."
      : !v.channelId ? "Your account has no channel, so there's no subscription list for anyone to read."
      : v.public ? 'Your subscriptions are public.'
      : "Your subscriptions are private. If you just made them public, YouTube can take a while to catch up.";
    const panel = el('div', 'nb-menu nb-info');
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', 'Where these channels come from');
    const privacy = el('a', 'nb-info-link', "Change it in YouTube's privacy settings");
    privacy.href = PRIVACY_URL;
    panel.append(
      el('div', 'nb-info-title', 'Where these channels come from'),
      el('p', null, 'Your shelf comes from the commenters on videos you watch who keep their subscriptions public. '
        + 'Your copy of Neighbors reads their lists in your browser, and nothing is sent to anyone else.'),
      el('p', null, 'It works the same way for other people using Neighbors: if your subscriptions are public and you comment, '
        + 'their copy can read your list when they watch the same videos.'),
      el('p', 'nb-info-status', status),
      privacy,
    );
    popUp(owner, panel, 'left');
  }

  // The line under the subtitle while your subscriptions are private, until you hide it with ×.
  async function showPrivateNotice() {
    const line = shelf?.querySelector('.nb-private');
    if (!line) return;
    const [v, hidden] = await Promise.all([store.get('visibility', null), store.get('privateNoticeHidden', false)]);
    line.hidden = hidden || !v || !!v.error || !v.channelId || v.public;
  }

  // ---- Small notice at the bottom left, like YouTube's ----
  let toastTimer = null;
  function toast(message) {
    let t = document.querySelector('.nb-toast');
    if (!t) { t = el('div', 'nb-toast'); t.setAttribute('role', 'status'); document.body.append(t); }
    t.textContent = message;
    t.classList.add('nb-show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('nb-show'), 3000);
  }

  // The client version YouTube's own page uses, read from the page's startup scripts.
  let pageVersion = null;
  function clientVersion() {
    return pageVersion || (pageVersion = pageConfig('INNERTUBE_CLIENT_VERSION'));
  }

  // A string value from the page's ytcfg, found in its inline scripts (a content script can't read window.ytcfg). null if absent.
  const configCache = {};
  function pageConfig(key) {
    if (key in configCache) return configCache[key];
    const re = new RegExp(`"${key}":"([^"]+)"`);
    for (const s of document.querySelectorAll('script')) {
      const m = s.textContent.match(re);
      if (m) return (configCache[key] = m[1]);
    }
    return null;
  }

  async function saveToWatchLater(v) {
    try {
      const version = clientVersion();
      if (!version) throw new Error('could not find the client version on the page');
      const res = await innertube('browse/edit_playlist', {
        playlistId: 'WL',
        actions: [{ action: 'ACTION_ADD_VIDEO', addedVideoId: v.id }],
      }, version);
      if (res.status && res.status !== 'STATUS_SUCCEEDED') throw new Error(res.status);
      toast('Saved to Watch later');
    } catch (e) {
      console.warn('[Neighbors] Watch later failed:', e);
      toast("Couldn't save to Watch later");
    }
  }

  async function share(v) {
    try {
      await navigator.clipboard.writeText('https://www.youtube.com/watch?v=' + v.id);
      toast('Link copied');
    } catch {
      toast("Couldn't copy the link");
    }
  }

  // ---- Cards ----
  function videoCard(c, v, avatarUrl, feedback) {
    const card = el('div', 'nb-card');
    const href = '/watch?v=' + v.id;
    const thumb = link('nb-thumb', href);
    const img = el('img');
    img.src = `https://i.ytimg.com/vi/${v.id}/mqdefault.jpg`;
    img.alt = '';
    img.loading = 'lazy';
    thumb.append(img);

    const title = link('nb-title', href, v.title);
    title.title = v.title;
    const text = el('div', 'nb-text');
    text.append(
      title,
      link('nb-byline', '/channel/' + c.id, c.name),
      el('div', 'nb-byline', [v.views ? compact.format(v.views) + ' views' : '', ago(v.published)].filter(Boolean).join(' • ')),
      el('div', 'nb-why', why(c)),
    );
    // Round channel avatar, or the channel's first letter if there's no avatar.
    const avatar = link('nb-avatar', '/channel/' + c.id);
    avatar.setAttribute('aria-label', c.name);
    if (avatarUrl) {
      const pic = el('img');
      pic.src = avatarUrl;
      pic.alt = '';
      pic.loading = 'lazy';
      avatar.append(pic);
    } else {
      avatar.append(el('span', null, (c.name.trim()[0] || '?').toUpperCase()));
    }

    const details = el('div', 'nb-details');
    details.append(avatar, text, menuButton([
      ['clock', 'Save to Watch later', () => saveToWatchLater(v)],
      ['share', 'Share', () => share(v)],
      ['notInterested', 'Not interested', () => feedback.notInterested(c, v)],
      ['noChannel', "Don't recommend channel", () => feedback.block(c)],
    ]));
    card.append(thumb, details);
    return card;
  }

  // What a card turns into after "Don't recommend channel".
  function blockedNotice(c, undo) {
    const box = el('div', 'nb-card nb-blocked');
    box.setAttribute('role', 'status');
    const undoButton = el('button', 'nb-undo', 'Undo');
    undoButton.addEventListener('click', undo);
    box.append(
      el('div', 'nb-blocked-title', 'Channel blocked'),
      el('div', 'nb-byline', `${c.name} won't be shown on this shelf again. YouTube's own recommendations aren't affected. You can unblock it later in Settings.`),
      undoButton,
    );
    return box;
  }

  // ---- Shelf ----
  let shelf = null;
  let session = null;   // the current draw: { order, next, picked }

  // What a user sees when there's nothing to recommend (first install, just cleared, or everything filtered out).
  function showEmpty(state) {
    const people = state?.pool.people || 0;
    shelf.classList.add('nb-empty');
    shelf.querySelector('.nb-grid').replaceChildren(el('div', 'nb-note', people
      ? `${people} neighbors saved so far. Channels show up here once ${state.settings.minFollowers} of them follow the same one.`
      : 'Recommendations will show up here as you watch videos.'));
  }

  // After the extension is reloaded, scripts already running in open tabs lose access to it.
  const extensionAlive = () => { try { return !!chrome.runtime?.id; } catch { return false; } };

  async function render({ redraw = true } = {}) {
    closeMenu();
    const grid = shelf.querySelector('.nb-grid');
    if (!extensionAlive()) {
      grid.replaceChildren(el('div', 'nb-note', 'Neighbors was updated. Refresh this page to use the new version.'));
      return;
    }
    const state = await loadState();
    shelf.querySelector('.nb-sub').textContent = subtitle(state.pool.people);
    showPrivateNotice();   // the last saved result, until attach's fresh check comes back
    if (redraw || !session) session = { order: draw(state.pool.channels, state), next: 0, picked: null };
    if (!session.picked) grid.replaceChildren(el('div', 'nb-note', 'Loading…'));

    const usable = videos => videos.filter(v => !state.hidden.includes(v.id));

    // Take channels in draw order, skipping any with nothing left to show.
    const { order } = session;
    async function take(n) {
      const out = [];
      while (out.length < n && session.next < order.length) {
        const batch = order.slice(session.next, session.next + (n - out.length));
        session.next += batch.length;
        const ids = batch.map(c => c.id);
        const [feeds, avatars] = await Promise.all([loadFeeds(ids), loadAvatars(ids)]);
        for (const c of batch) {
          const videos = usable(feeds[c.id].videos);
          if (videos.length) {
            const v = videos[Math.floor(Math.random() * Math.min(NEWEST, videos.length))];
            out.push({ c: { ...c, name: feeds[c.id].name || 'Unknown channel' }, v, avatar: avatars[c.id] });
          }
        }
      }
      return out;
    }

    async function replace(channelId) {
      const old = grid.querySelector(`[data-id="${channelId}"]`);
      const i = session.picked.findIndex(p => p.c.id === channelId);
      const [fill] = await take(1);
      if (i >= 0) { if (fill) session.picked.splice(i, 1, fill); else session.picked.splice(i, 1); }
      if (old && fill) old.replaceWith(make(fill));
      else old?.remove();
      if (!session.picked.length) showEmpty(state);
    }

    const feedback = {
      // The card turns into a notice with Undo, and stays that way until the next draw.
      async block(c) {
        try {
          await NB.block(c.id, c.name);
        } catch {
          toast("Couldn't block the channel. Refresh the page and try again.");
          return;
        }
        const card = grid.querySelector(`[data-id="${c.id}"]`);
        if (!card) return;
        const notice = blockedNotice(c, async () => {
          try {
            await NB.unblock(c.id);
            notice.replaceWith(card);
          } catch {
            toast("Couldn't undo. You can unblock it on the settings page.");
          }
        });
        card.replaceWith(notice);
        notice.querySelector('button').focus();
      },
      async notInterested(c, v) {
        state.hidden.push(v.id);
        state.lessOf[c.id] = (state.lessOf[c.id] || 0) + 1;
        await Promise.all([store.set('hidden', state.hidden.slice(-2000)), store.set('lessOf', state.lessOf)]);
        replace(c.id);
      },
    };

    function make(p) {
      const card = videoCard(p.c, p.v, p.avatar, feedback);
      card.dataset.id = p.c.id;
      return card;
    }

    const fresh = !session.picked;
    if (fresh) session.picked = await take(SHOW);
    const { picked } = session;
    if (!picked.length) {
      console.info('[Neighbors] Nothing to show:', state.pool.channels.length
        ? `all ${state.pool.channels.length} channels were subscribed, blocked, or had no usable videos`
        : `no channel is followed by ${state.settings.minFollowers}+ of the ${state.pool.people} saved neighbors yet`);
      showEmpty(state);
    } else {
      shelf.classList.remove('nb-empty');
      grid.replaceChildren(...picked.map(make));
    }

    if (fresh) {
      const now = Date.now();
      for (const p of picked) state.shownAt[p.c.id] = now;
      await store.set('shownAt', state.shownAt);
    }
  }

  const subtitle = people => `Channels followed by the ${people} neighbors who comment where you watch. Reshuffles each visit.`;

  function buildShelf() {
    const s = el('section', 'nb-shelf');
    const head = el('div', 'nb-head');
    const titles = el('div');
    const heading = el('div', 'nb-heading');
    const info = el('button', 'nb-info-button', '?');
    info.setAttribute('aria-label', 'Where these channels come from');
    info.setAttribute('aria-haspopup', 'dialog');
    info.addEventListener('click', e => { e.stopPropagation(); showInfo(info); });
    heading.append(el('h2', 'nb-h', 'From your neighbors'), info);

    const notice = el('div', 'nb-private nb-sub');
    notice.hidden = true;
    const more = el('button', 'nb-text-button', 'Learn more');
    more.addEventListener('click', e => { e.stopPropagation(); showInfo(more); });
    const hide = el('button', 'nb-text-button nb-hide', '×');
    hide.setAttribute('aria-label', 'Hide this notice');
    hide.addEventListener('click', async () => { notice.hidden = true; await store.set('privateNoticeHidden', true); });
    notice.append(el('span', null, 'Your subscriptions are private, so other people using Neighbors can\'t learn from your list. '), more, hide);

    titles.append(heading, el('div', 'nb-sub', subtitle(0)), notice);
    const controls = el('div', 'nb-controls');
    const shuffle = el('button', 'nb-shuffle nb-reshuffle', 'Shuffle');
    shuffle.addEventListener('click', () => render({ redraw: true }));
    const settings = el('button', 'nb-shuffle', 'Settings');
    settings.addEventListener('click', () => { try { chrome.runtime.sendMessage({ type: 'open-settings' }); } catch {} });
    controls.append(shuffle, settings);
    head.append(titles, controls);
    s.append(head, el('div', 'nb-grid'));
    return s;
  }

  // YouTube is a single-page app: wait for the home grid to exist, then put the shelf above it.
  let tries = 0, timer = null;
  function attach() {
    clearInterval(timer);
    if (location.pathname !== '/') return;
    tries = 0;
    timer = setInterval(() => {
      const grid = document.querySelector('ytd-browse[page-subtype="home"] ytd-rich-grid-renderer');
      if (grid || ++tries > 40) clearInterval(timer);
      if (!grid) return;
      if (!shelf || !shelf.isConnected) {
        shelf = buildShelf();
        grid.parentNode.insertBefore(shelf, grid);
      }
      render();
      checkVisibility().then(showPrivateNotice).catch(() => {});
    }, 500);
  }

  document.addEventListener('yt-navigate-finish', attach);
  attach();
})();
