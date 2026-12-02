// Collects neighbors while you watch. On each video: read its commenters, then each one's public
// subscriptions through YouTube's TV client. Requests go out one at a time, without your login.
// At the first sign of pushback from YouTube, collecting stops until you press Resume in settings.
(() => {
  const TV_VERSION = '7.20251120.10.00';
  const ORIGIN = 'https://www.youtube.com';
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const queued = new Set();   // videos already collected (or waiting) in this tab

  class Trouble extends Error {}   // YouTube pushed back, or sent something unexpected

  // The log entry for the video being collected (see NB.addLog). Only one video is collected at a time.
  let entry = null;

  async function request(path, init, s) {
    await sleep(s.pauseSec * 1000);
    await NB.countRequest();
    const t0 = performance.now();
    let res;
    try {
      res = await fetch(ORIGIN + path, { credentials: 'omit', ...init });
    } catch (e) {
      throw new Trouble(`${path.split('?')[0]} failed: ${e.message}`);
    } finally {
      if (entry) {
        const ms = Math.round(performance.now() - t0);
        entry.requests++;
        entry.totalMs += ms;
        entry.maxMs = Math.max(entry.maxMs, ms);
      }
    }
    if (!res.ok) throw new Trouble(`${path.split('?')[0]} returned HTTP ${res.status}`);
    return res;
  }

  async function post(endpoint, body, clientName, clientVersion, s) {
    const res = await request(`/youtubei/v1/${endpoint}?prettyPrint=false`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Youtube-Client-Name': clientName, 'X-Youtube-Client-Version': clientVersion },
      body: JSON.stringify(body),
    }, s);
    try { return await res.json(); } catch { throw new Trouble(`${endpoint} did not return JSON`); }
  }

  // ---- Commenters ----

  const firstToken = node => NB.find(node, 'continuationCommand').next().value?.token || null;

  // The token for the next page of top-level comments: the last item of the list, not reply threads.
  function nextCommentsPage(res) {
    for (const e of res.onResponseReceivedEndpoints || []) {
      const items = (e.reloadContinuationItemsCommand || e.appendContinuationItemsAction)?.continuationItems || [];
      const last = items.at(-1)?.continuationItemRenderer;
      if (last) return firstToken(last);
    }
    return null;
  }

  function authors(res) {
    const out = [];
    for (const p of NB.find(res, 'commentEntityPayload')) {
      const id = p.author?.channelId;
      if (id && !out.includes(id)) out.push(id);
    }
    return out;
  }

  // Channels the shelf has shown you are tries, not interests: their videos aren't collected
  // (unless the fromShelf setting is on), until you subscribe to the channel.
  async function skipReason(owner, s) {
    if (s.fromShelf || !owner) return null;
    const { shownAt = {}, subscriptions } = await chrome.storage.local.get(['shownAt', 'subscriptions']);
    if (!(owner in shownAt) || subscriptions?.ids?.includes(owner)) return null;
    return 'channel came from the shelf';
  }

  async function commenters(videoId, s) {
    const html = await (await request('/watch?v=' + videoId, {}, s)).text();
    const data = html.match(/var ytInitialData = (\{.*?\});<\/script>/s);
    const ctx = html.match(/"INNERTUBE_CONTEXT":(\{.+?\}),"INNERTUBE_CONTEXT_CLIENT_NAME"/s);
    if (!data || !ctx) throw new Trouble('watch page came back without its data (blocked or a captcha?)');
    const init = JSON.parse(data[1]);
    const context = JSON.parse(ctx[1]);
    const owner = html.match(/"videoDetails":\{"videoId":"[\w-]{11}".*?"channelId":"(UC[\w-]{22})"/s)?.[1] || null;
    const skipped = await skipReason(owner, s);
    if (skipped) return { owner, ids: [], skipped };

    // The comment sort menu: [Top, Newest]. Its labels depend on language, so go by position.
    const sorts = [];
    for (const menu of NB.find(init, 'sortFilterSubMenuRenderer'))
      for (const item of menu.subMenuItems || []) { const t = firstToken(item); if (t) sorts.push(t); }
    let token = sorts[s.order === 'top' ? 0 : 1];
    if (!token) {
      for (const sec of NB.find(init, 'itemSectionRenderer'))
        if (sec.sectionIdentifier === 'comment-item-section') token = firstToken(sec);
    }
    const ids = [];
    while (token && ids.length < s.commenters) {
      const res = await post('next', { context, continuation: token }, '1', context.client.clientVersion, s);
      for (const id of authors(res)) if (id !== owner && !ids.includes(id)) ids.push(id);
      token = nextCommentsPage(res);
    }
    return { owner, ids: ids.slice(0, s.commenters) };
  }

  // ---- Subscriptions, through the TV client ----

  const tv = (body, s) => post('browse', {
    context: { client: { clientName: 'TVHTML5', clientVersion: TV_VERSION, hl: 'en', gl: 'US' } }, ...body,
  }, '7', TV_VERSION, s);

  // "84.7K subscribers" -> 84700. null if there's no count.
  function subscriberCount(tile) {
    for (const t of NB.find(tile, 'simpleText')) {
      const m = typeof t === 'string' && t.match(/^([\d.,]+)\s*([KMB])?\s+subscribers?$/i);
      if (m) return Math.round(parseFloat(m[1].replace(/,/g, '')) * ({ K: 1e3, M: 1e6, B: 1e9 }[m[2]?.toUpperCase()] || 1));
    }
    return null;
  }

  // Adds the channel tiles under `node` to subs. Returns how many were new.
  function addTiles(node, subs) {
    let added = 0;
    for (const tile of NB.find(node, 'tileRenderer')) {
      const id = tile.contentId;
      if (tile.contentType !== 'TILE_CONTENT_TYPE_CHANNEL' || !/^UC[\w-]{22}$/.test(id || '') || id in subs) continue;
      subs[id] = subscriberCount(tile);
      added++;
    }
    return added;
  }

  const listTokens = node => [...NB.find(node, 'continuationCommand')].map(c => c.token)
    .concat([...NB.find(node, 'nextContinuationData')].map(c => c.continuation)).filter(Boolean);

  // The whole list, page after page. null if the person's subscriptions aren't public.
  async function subscriptions(person, s) {
    const first = await tv({ browseId: person }, s);
    const shelf = [...NB.find(first, 'shelfRenderer')].find(x => JSON.stringify(x.headerRenderer || {}).includes('Subscriptions'));
    if (!shelf) return null;
    const subs = {};
    addTiles(shelf, subs);
    let tokens = listTokens(shelf), pages = 1;
    while (tokens.length && pages < 200) {
      const more = await tv({ continuation: tokens[0] }, s);
      if (!addTiles(more, subs)) break;
      pages++;
      tokens = listTokens(more);
    }
    return { subs, pages };
  }

  // ---- One video ----

  async function collect(videoId) {
    let s = await NB.settings();
    if (!s.collect || await NB.stopped()) return;
    entry = {
      t: Date.now(), video: videoId, order: s.order, commenters: 0,
      added: 0, reread: 0, known: 0, private: 0,
      lists: [],                                  // channels in each public list read
      requests: 0, totalMs: 0, maxMs: 0,          // requests sent and how long YouTube took to answer them
      seconds: 0, finished: false, error: null, skipped: null,
    };
    const { owner, ids, skipped } = await commenters(videoId, s);
    entry.commenters = ids.length;
    entry.skipped = skipped || null;
    if (owner) {
      const { sources = {} } = await chrome.storage.local.get('sources');
      sources[owner] = Date.now();
      await chrome.storage.local.set({ sources });
    }
    for (const id of ids) {
      s = await NB.settings();
      if (!s.collect || await NB.stopped()) return;   // paused partway: logged as not finished
      const key = NB.PERSON + id;
      const old = (await chrome.storage.local.get(key))[key];
      if (old && Date.now() - old.read < s.rereadDays * 864e5) {
        old.seen.push(Date.now());
        await chrome.storage.local.set({ [key]: old });
        entry.known++;
        continue;
      }
      const list = await subscriptions(id, s);
      if (!list) {
        if (old) await chrome.storage.local.remove(key);   // they made their subscriptions private since
        entry.private++;
        continue;
      }
      const now = Date.now();
      await chrome.storage.local.set({ [key]: { read: now, seen: [...(old?.seen || []), now], subs: list.subs } });
      old ? entry.reread++ : entry.added++;
      entry.lists.push(Object.keys(list.subs).length);
      await NB.touch();
      await NB.trim(Math.min(s.capMB, 9.5));
    }
    entry.finished = true;
  }

  async function run(videoId) {
    try {
      await collect(videoId);
    } catch (e) {
      if (/Extension context invalidated/.test(e?.message)) { entry = null; return; }   // extension was reloaded; this tab is stale
      if (entry) entry.error = e.message || String(e);
      if (e instanceof Trouble) await NB.stop(e.message);
      else console.warn('[Neighbors] Collecting failed on', videoId, e);
    }
    if (!entry) return;
    const e = entry;
    entry = null;
    e.seconds = Math.round((Date.now() - e.t) / 1000);
    e.avgMs = e.requests ? Math.round(e.totalMs / e.requests) : 0;
    await NB.addLog(e);
    if (e.skipped) { console.info(`[Neighbors] Video ${e.video}: not collected, ${e.skipped}.`); return; }
    console.info(`[Neighbors] Video ${e.video}: ${e.commenters} commenters. ${e.added} new, ${e.reread} re-read, ${e.known} already known, `
      + `${e.private} private. ${e.requests} requests in ${e.seconds}s (avg ${e.avgMs} ms, max ${e.maxMs} ms).`
      + (e.error ? ` Error: ${e.error}` : e.finished ? '' : ' Paused before finishing.'));
  }

  // One video at a time across all tabs, so requests never overlap.
  function queue(videoId) {
    if (!videoId || queued.has(videoId)) return;
    queued.add(videoId);
    if (navigator.locks) navigator.locks.request('neighbors-collect', () => run(videoId));
    else run(videoId);
  }

  function onPage() {
    if (location.pathname === '/watch') queue(new URLSearchParams(location.search).get('v'));
  }
  document.addEventListener('yt-navigate-finish', onPage);
  onPage();
})();
