// SubSnag - background service worker.
// Keeps captured subtitle pieces per tab, grouped into tracks, and serves
// them to the popup. State lives in memory and is mirrored to
// chrome.storage.session so it survives worker restarts.

const MAX_TAB_BYTES = 8 * 1024 * 1024;
const MAX_PIECES_PER_TRACK = 4000;

/** @type {Map<number, {sessions: Object[]}>} */
const tabs = new Map();
let restored = false;

async function restore() {
  if (restored) return;
  restored = true;
  try {
    const all = await chrome.storage.session.get(null);
    for (const [k, v] of Object.entries(all)) {
      if (k.startsWith('tab:')) tabs.set(parseInt(k.slice(4), 10), v);
    }
  } catch (e) { /* ignore */ }
}

function persist(tabId) {
  const state = tabs.get(tabId);
  const key = 'tab:' + tabId;
  const p = state ? chrome.storage.session.set({ [key]: state }) : chrome.storage.session.remove(key);
  p.catch(() => {});
}

function hash(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
  return s.length + ':' + h.toString(16);
}

function stripQuery(u) {
  const i = u.indexOf('?');
  return i < 0 ? u : u.slice(0, i);
}

// Replace digit runs in the file name so numbered HLS/DASH segments group together.
function segmentKey(u) {
  u = stripQuery(u);
  const i = u.lastIndexOf('/');
  const dir = u.slice(0, i + 1);
  const file = u.slice(i + 1).replace(/\d+/g, '#');
  return dir + file;
}

function pageKey(u) {
  try {
    const x = new URL(u);
    return x.origin + x.pathname;
  } catch (e) {
    return u;
  }
}

function guessLang(url, text, format) {
  let m;
  if (format === 'ttml' && (m = text.slice(0, 4000).match(/xml:lang="([A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*)"/))) return m[1];
  if (format === 'vtt' && (m = text.slice(0, 500).match(/^Language:\s*([A-Za-z-]{2,10})/m))) return m[1];
  if ((m = url.match(/[?&](?:lang|language|hl|tlang|locale)=([A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8})*)/))) return m[1];
  const path = stripQuery(url);
  if ((m = path.match(/\/([a-z]{2,3}(?:[-_][A-Za-z]{2,4})?)\/[^/]*$/))) return m[1];
  if ((m = path.match(/[._-]([a-z]{2,3}(?:[-_][A-Za-z]{2,4})?)\.(?:vtt|webvtt|srt|ttml|dfxp|xml|ass|ssa)$/))) return m[1];
  return '';
}

function tabBytes(state) {
  let n = 0;
  for (const s of state.sessions) for (const t of Object.values(s.tracks)) for (const p of Object.values(t.pieces)) n += p.length;
  return n;
}

// A title read from the player's overlay (specific) beats document.title.
function applyTitle(session, title, specific) {
  if (!title) return;
  if (specific && !session.titleSpecific) {
    session.pageTitle = title; session.titleSpecific = true;
  } else if (specific === !!session.titleSpecific && (!session.pageTitle || session.pageTitle.length < 2)) {
    session.pageTitle = title;
  } else if (specific && session.titleSpecific) {
    // Both came from the player. Prefer one that carries an episode code,
    // else the longer one (e.g. "Show" arrived before "Show - S01E03").
    const hasCode = /S\d+E\d+|\bE\d+$/.test(title);
    const hadCode = /S\d+E\d+|\bE\d+$/.test(session.pageTitle);
    if ((hasCode && !hadCode) || (hasCode === hadCode && title.length > session.pageTitle.length)) session.pageTitle = title;
  }
}

function getState(tabId) {
  let state = tabs.get(tabId);
  if (!state) { state = { sessions: [], titles: {} }; tabs.set(tabId, state); }
  if (!state.titles) state.titles = {};
  return state;
}

function setTitle(tabId, msg) {
  const state = getState(tabId);
  const pk = pageKey(msg.pageUrl || '');
  const prev = state.titles[pk];
  if (!prev || (msg.titleSpecific && !prev.specific) || (msg.titleSpecific === prev.specific && msg.pageTitle.length > prev.title.length)) {
    state.titles[pk] = { title: msg.pageTitle, specific: !!msg.titleSpecific };
  }
  const session = state.sessions.find((s) => s.pageKey === pk);
  if (session) { applyTitle(session, msg.pageTitle, !!msg.titleSpecific); persist(tabId); }
}

function addPiece(tabId, frameId, msg) {
  const state = getState(tabId);

  const pk = pageKey(msg.pageUrl || '');
  let session = state.sessions.find((s) => s.pageKey === pk);
  if (!session) {
    session = { pageKey: pk, pageUrl: msg.pageUrl || '', pageTitle: '', titleSpecific: false, started: msg.ts || Date.now(), tracks: {} };
    state.sessions.push(session);
  }
  applyTitle(session, msg.pageTitle || '', !!msg.titleSpecific);
  const known = state.titles[pk];
  if (known) applyTitle(session, known.title, known.specific);

  const segmented = !!msg.segmented;
  const key = msg.format + '|' + (segmented ? segmentKey(msg.url) : stripQuery(msg.url) + '|' + hash(msg.text));

  if (!segmented) {
    // Identical content already captured under a different URL: ignore.
    const h = hash(msg.text);
    for (const t of Object.values(session.tracks)) {
      if (t.format === msg.format && !t.segmented && t.hash === h) return;
    }
  }

  let track = session.tracks[key];
  if (!track) {
    track = {
      key, format: msg.format, segmented, url: msg.url, frameId,
      lang: msg.lang || guessLang(msg.url, msg.text, msg.format),
      hash: segmented ? '' : hash(msg.text),
      firstSeen: msg.ts || Date.now(),
      pieces: {}
    };
    session.tracks[key] = track;
  }
  const pieceKey = segmented ? stripQuery(msg.url) : 'single';
  if (Object.keys(track.pieces).length >= MAX_PIECES_PER_TRACK && !(pieceKey in track.pieces)) return;
  track.pieces[pieceKey] = msg.text;
  track.lastSeen = msg.ts || Date.now();

  // Trim oldest sessions if this tab holds too much.
  while (state.sessions.length > 1 && tabBytes(state) > MAX_TAB_BYTES) state.sessions.shift();

  persist(tabId);
  updateBadge(tabId);
}

function trackCount(tabId) {
  const state = tabs.get(tabId);
  if (!state) return 0;
  let n = 0;
  for (const s of state.sessions) n += Object.keys(s.tracks).length;
  return n;
}

function updateBadge(tabId) {
  const n = trackCount(tabId);
  chrome.action.setBadgeText({ tabId, text: n ? String(n) : '' }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ tabId, color: '#7c5cff' }).catch(() => {});
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    await restore();
    if (msg.type === 'piece') {
      if (sender.tab && sender.tab.id >= 0) addPiece(sender.tab.id, sender.frameId || 0, msg);
      sendResponse({ ok: true });
    } else if (msg.type === 'title') {
      if (sender.tab && sender.tab.id >= 0) setTitle(sender.tab.id, msg);
      sendResponse({ ok: true });
    } else if (msg.type === 'get') {
      sendResponse({ state: tabs.get(msg.tabId) || { sessions: [] } });
    } else if (msg.type === 'clear') {
      tabs.delete(msg.tabId);
      persist(msg.tabId);
      updateBadge(msg.tabId);
      sendResponse({ ok: true });
    } else {
      sendResponse({ error: 'unknown message' });
    }
  })();
  return true;
});

chrome.tabs.onRemoved.addListener((tabId) => {
  tabs.delete(tabId);
  persist(tabId);
});

restore();
