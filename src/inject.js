// SubSnag - page hook (runs in the page's MAIN world).
//
// Wraps fetch and XMLHttpRequest so that any subtitle payload the player
// downloads (WebVTT, TTML/DFXP, SRT, ASS, YouTube timedtext, TTML inside
// CMAF/MP4 text segments) is copied and handed to the content script via
// window.postMessage. The original responses are returned untouched.
(() => {
  if (window.__subsnagInstalled) return;
  window.__subsnagInstalled = true;

  const origFetch = window.fetch;
  const MAX_BYTES = 10 * 1024 * 1024; // never buffer more than this per response
  const SNIFF_BYTES = 2048;
  const MP4_SNIFF_CAP = 64 * 1024;
  const decoder = new TextDecoder('utf-8');

  // ---------- format detection ----------

  function detectFormat(head, url) {
    const t = head.replace(/^﻿/, '').replace(/^\s+/, '');
    if (!t) return null;
    if (t.startsWith('WEBVTT')) return 'vtt';
    if (/^\[Script Info\]/m.test(t)) return 'ass';
    if (/^\d+\s*\r?\n\s*\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}\s*-->/.test(t)) return 'srt';
    if (t.startsWith('<')) {
      if (/<timedtext[\s>]/.test(t)) return 'srv3';
      if (/<transcript[\s>]/.test(t)) return 'srv1';
      if (/<(?:[A-Za-z0-9_-]+:)?tt[\s>]/.test(t)) return 'ttml';
      return null;
    }
    if (t.startsWith('{') && /timedtext|caption|subtitle/i.test(url)) {
      if (/"events"\s*:/.test(t) || /"wireMagic"/.test(t)) return 'json3';
    }
    return null;
  }

  function isSegmentedVtt(text) {
    return /^X-TIMESTAMP-MAP=/m.test(text.slice(0, 4096));
  }

  // ---------- MP4 / CMAF text segments (TTML in 'mdat') ----------

  function readU32(b, o) {
    return ((b[o] << 24) >>> 0) + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3];
  }
  function boxType(b, o) {
    return String.fromCharCode(b[o + 4], b[o + 5], b[o + 6], b[o + 7]);
  }
  function looksLikeMp4(b) {
    if (b.length < 8) return false;
    const t = boxType(b, 0);
    return t === 'styp' || t === 'moof' || t === 'ftyp' || t === 'sidx' || t === 'moov' || t === 'prft' || t === 'emsg';
  }

  // Walks top-level boxes. Returns {need: true} if more bytes are required,
  // {text: true/false} once the first mdat payload has been inspected,
  // or {text: false} if no mdat is found.
  function mp4Sniff(b) {
    let o = 0;
    while (o + 8 <= b.length) {
      let size = readU32(b, o);
      const type = boxType(b, o);
      let hdr = 8;
      if (size === 1) {
        if (o + 16 > b.length) return { need: true };
        size = readU32(b, o + 8) * 4294967296 + readU32(b, o + 12);
        hdr = 16;
      } else if (size === 0) {
        size = b.length - o;
      }
      if (size < hdr) return { text: false };
      if (type === 'mdat') {
        const p = o + hdr;
        if (p + 4 > b.length) return { need: true };
        let q = p;
        if (b[q] === 0xef && b[q + 1] === 0xbb && b[q + 2] === 0xbf) q += 3;
        while (q < b.length && (b[q] === 0x20 || b[q] === 0x0a || b[q] === 0x0d || b[q] === 0x09)) q++;
        if (q >= b.length) return { need: true };
        return { text: b[q] === 0x3c };
      }
      o += size;
    }
    return b.length >= MP4_SNIFF_CAP ? { text: false } : { need: true };
  }

  function mp4ExtractTtml(b) {
    const docs = [];
    let o = 0;
    while (o + 8 <= b.length) {
      let size = readU32(b, o);
      const type = boxType(b, o);
      let hdr = 8;
      if (size === 1) {
        if (o + 16 > b.length) break;
        size = readU32(b, o + 8) * 4294967296 + readU32(b, o + 12);
        hdr = 16;
      } else if (size === 0) {
        size = b.length - o;
      }
      if (size < hdr) break;
      if (type === 'mdat') {
        const payload = b.subarray(o + hdr, Math.min(o + size, b.length));
        if (payload.length > 0 && payload.length < MAX_BYTES) {
          const text = decoder.decode(payload);
          if (/<(?:[A-Za-z0-9_-]+:)?tt[\s>]/.test(text.slice(0, 4096))) docs.push(text);
        }
      }
      o += size;
    }
    return docs;
  }

  // ---------- reporting ----------

  let debug = false;
  try { debug = !!localStorage.getItem('subsnagDebug'); } catch (e) { /* ignore */ }
  function log() { if (debug) console.log('[SubSnag]', ...arguments); }

  // ---------- diagnostics (shown by the popup's Diagnostics button) ----------
  // Only shapes, never payloads: endpoint paths, parameter names, JSON keys.

  const diag = { events: [], apiPaths: {} };
  const KEEP_PARAMS = /^(asin|titleId|gti|desiredResources|consumptionType|videoMaterialType|playerType|format|lang|language|fmt)$/i;
  function redactUrl(u) {
    try {
      const x = new URL(u, location.href);
      const q = [];
      x.searchParams.forEach((v, k) => q.push(KEEP_PARAMS.test(k) ? k + '=' + v.slice(0, 40) : k));
      return x.origin + x.pathname + (q.length ? '?' + q.join('&') : '');
    } catch (e) { return String(u).slice(0, 120); }
  }
  function diagEvent(kind, info) {
    if (diag.events.length >= 80) diag.events.shift();
    diag.events.push(Object.assign({ t: new Date().toISOString().slice(11, 19), kind }, info));
  }
  function diagApi(u) {
    try {
      const x = new URL(u, location.href);
      if (/atv-ps|primevideo|\/cdp\//i.test(x.host + x.pathname)) {
        const k = x.host + x.pathname;
        diag.apiPaths[k] = (diag.apiPaths[k] || 0) + 1;
      }
    } catch (e) { /* ignore */ }
  }
  function shape(v, depth) {
    if (v === null || v === undefined) return String(v);
    if (Array.isArray(v)) return '[' + v.length + (v.length && depth > 0 ? ' x ' + shape(v[0], depth - 1) : '') + ']';
    if (typeof v === 'object') {
      const keys = Object.keys(v).slice(0, 30);
      if (depth <= 0) return '{' + keys.join(',') + '}';
      return '{' + keys.map((k) => k + ':' + shape(v[k], depth - 1)).join(', ') + '}';
    }
    if (typeof v === 'string') return /^(EPISODE|SEASON|SHOW|MOVIE|subtitle|sdh|forced)/i.test(v) ? JSON.stringify(v) : 'str';
    return typeof v === 'number' ? 'num' : typeof v;
  }

  // ---------- page title: show, season/episode or movie name ----------
  //
  // Most watch pages have a useless <title> ("Netflix"), so read the player's
  // own title overlay where we know it, and fall back to document.title.

  function textOf(el) { return el ? el.textContent.replace(/\s+/g, ' ').trim() : ''; }

  // Every service ends up with the same name shape:
  //   "Show - S01E03 - Episode Title"   (series)
  //   "Movie Title"                      (film)
  // whether the raw text came from a player overlay or from document.title.

  const SITE_NAMES = 'Netflix|YouTube|Prime Video|Amazon(?:\\.com)?|Disney\\+|Disney Plus|Hulu|Max|HBO Max|Apple TV\\+?|Peacock|Paramount\\+|Paramount Plus|Crunchyroll|Tubi|Pluto TV|Plex';
  const SITE_SEG = new RegExp('^\\s*(?:(?:watch|stream)(?:\\s+(?:it|now))?\\s+(?:on|at)\\s+)?(?:' + SITE_NAMES + ')(?:\\s+official\\s+site)?\\s*$', 'i');
  const MARKETING_SEG = /^\s*(?:free movies(?:\s*&\s*tv(?:\s*shows)?)?|free tv|stream(?:ing)?\s*(?:free|now|online)?|watch online|official site|full episodes?)\s*$/i;
  const SEP_EDGE = /^[\s:\-–—|,."“”'‘’]+|[\s:\-–—|,."“”'‘’]+$/g;

  function trimEdges(s) {
    s = (s || '').replace(SEP_EDGE, '').trim();
    // Unmatched brackets left over from "(S1 E3)"-style wrappers.
    if (/^[(\[]/.test(s) && !/[)\]]/.test(s)) s = s.slice(1);
    if (/[)\]]$/.test(s) && !/[(\[]/.test(s)) s = s.slice(0, -1);
    return s.replace(SEP_EDGE, '').trim();
  }

  function stripSite(t) {
    t = (t || '').replace(/\s+/g, ' ').trim();
    t = t.replace(/^\(\d+\)\s*/, ''); // YouTube unread count "(3) "
    let segs = t.split(/\s*\|\s*/).filter((s) => !SITE_SEG.test(s) && !MARKETING_SEG.test(s));
    t = segs.join(' | ');
    t = t.replace(new RegExp('\\s*[\\-–—:]\\s*(?:on\\s+)?(?:' + SITE_NAMES + ')\\s*$', 'i'), '')
         .replace(new RegExp('^\\s*(?:' + SITE_NAMES + ')\\s*[\\-–—:|]\\s*', 'i'), '')
         .replace(/(?:\s*[\-–—|:]\s*|\s+)(?:free movies(?:\s*&\s*tv(?:\s*shows)?)?|stream(?:ing)?\s+(?:free|now|online)(?:\s+free)?|watch online|full episodes?)\s*$/i, '')
         .replace(/^\s*stream\s+(.*?)\s+(?:for\s+)?free\s*$/i, '$1')
         .replace(/^\s*(?:watch|stream)\s+/i, '');
    return trimEdges(t);
  }

  function pad2(n) { return String(parseInt(n, 10)).padStart(2, '0'); }

  const SEASON_WORD = '(?:Season|Series|Staffel|Temporada|Saison|Stagione|S)';
  const EPISODE_WORD = '(?:Episode|Ep\\.?|E|Folge|Episodio|Épisode)';

  // Series: "Show - S01E03" (the episode's own title is dropped on purpose).
  // Film / anything without an episode number: the title as is.
  function buildName(show, season, episode, name) {
    show = trimEdges(show);
    name = trimEdges((name || '').replace(/^\s*[)\]]/, '').replace(/^\s*(?:online|now)\s*$/i, ''));
    if (episode) {
      const se = (season ? 'S' + pad2(season) : '') + 'E' + pad2(episode);
      return show ? show + ' - ' + se : se;
    }
    return [show, name].filter(Boolean).join(' - ');
  }

  const RE_SEASON_EP = new RegExp('^(.*?)[\\s:\\-–—|,.(\\[]*\\b' + SEASON_WORD + '\\s*(\\d+)\\s*[,:.\\-–—\\s]*' + EPISODE_WORD + '\\s*(\\d+)\\b(.*)$', 'i');
  const RE_EP_ONLY = new RegExp('^(.*?)[\\s:\\-–—|,.(\\[]*\\b' + EPISODE_WORD + '\\s*(\\d+)\\b(.*)$', 'i');

  // "Show: Season 1, Episode 3 - Name" / "Show S1:E3 Name" / "Show - S01E03 - Name"
  // / "Show Episode 3, Name" -> {show, season, episode, name}
  function parseEpisodeTitle(t) {
    t = (t || '').replace(/\s+/g, ' ').trim();
    let m = t.match(RE_SEASON_EP);
    if (m) return buildName(m[1], m[2], m[3], m[4]);
    m = t.match(RE_EP_ONLY);
    if (m) return buildName(m[1], '', m[2], m[3]);
    return buildName(t, '', '', '');
  }

  // Overlay data: the show name is known for sure, only the parts need parsing.
  function formatEpisode(show, parts) {
    show = trimEdges(show);
    const rest = parseEpisodeTitle(parts.filter((p) => p && p.trim() !== show).join(' '));
    return [show, rest].filter(Boolean).join(' - ');
  }

  // document.title fallback.
  function normalizeTitle(raw) {
    return parseEpisodeTitle(stripSite(raw));
  }

  function siteTitle() {
    const h = location.hostname;
    try {
      if (h.endsWith('netflix.com')) {
        const box = document.querySelector('[data-uia="video-title"]');
        if (box) {
          const show = textOf(box.querySelector('h4')) || textOf(box);
          const spans = Array.from(box.querySelectorAll('span')).map(textOf);
          const t = formatEpisode(show, spans);
          if (t) return { title: t, specific: true };
        }
      } else if (h.endsWith('primevideo.com') || /(^|\.)amazon\./.test(h)) {
        if (primeTitle) return { title: primeTitle, specific: true };
        const t = textOf(document.querySelector('.atvwebplayersdk-title-text'));
        const s = textOf(document.querySelector('.atvwebplayersdk-subtitle-text'));
        if (t) return { title: formatEpisode(t, s ? [s] : []), specific: true };
      } else if (h.endsWith('disneyplus.com')) {
        const t = textOf(document.querySelector('.title-field, [data-testid="title-field"]'));
        const s = textOf(document.querySelector('.subtitle-field, [data-testid="subtitle-field"]'));
        if (t) return { title: formatEpisode(t, s ? [s] : []), specific: true };
      } else if (h.endsWith('hulu.com')) {
        const t = textOf(document.querySelector('[data-testid="player-metadata-title"], .PlayerMetadata__title'));
        const s = textOf(document.querySelector('[data-testid="player-metadata-subtitle"], .PlayerMetadata__subtitle'));
        if (t) return { title: formatEpisode(t, s ? [s] : []), specific: true };
      } else if (h.endsWith('crunchyroll.com')) {
        const show = textOf(document.querySelector('.erc-current-media-info h4, [data-t="show-title-link"], a.show-title-link'));
        const ep = textOf(document.querySelector('.erc-current-media-info h1, h1.title'));
        if (show && ep) return { title: formatEpisode(show, [ep]), specific: true };
      } else if (h.endsWith('youtube.com')) {
        const t = textOf(document.querySelector('h1.ytd-watch-metadata yt-formatted-string, h1.ytd-watch-metadata'));
        if (t) return { title: normalizeTitle(t), specific: true };
      }
    } catch (e) { /* ignore */ }
    return { title: normalizeTitle(document.title || ''), specific: false };
  }

  let lastTitle = null;
  function pollTitle() {
    const t = siteTitle();
    if (!t.title || (lastTitle && lastTitle.title === t.title && lastTitle.specific === t.specific)) return;
    lastTitle = t;
    try {
      window.postMessage({ __subsnag: 1, kind: 'title', pageUrl: location.href, pageTitle: t.title, titleSpecific: t.specific }, '*');
    } catch (e) { /* ignore */ }
  }
  if (window === window.top) setInterval(pollTitle, 1500);
  window.__subsnagInstalled = { formatEpisode, normalizeTitle, siteTitle, primeTitleFromResources, getPrimeTitle: () => primeTitle };

  function buildDiagnostics() {
    const sel = (s) => { try { const el = document.querySelector(s); return el ? textOf(el).slice(0, 120) : null; } catch (e) { return 'err'; } };
    const st = siteTitle();
    return {
      version: '0.1.0',
      host: location.hostname,
      path: location.pathname.slice(0, 80),
      documentTitle: (document.title || '').slice(0, 120),
      siteTitle: st.title,
      siteTitleSpecific: st.specific,
      primeTitle: primeTitle || null,
      overlays: {
        primeTitle: sel('.atvwebplayersdk-title-text'),
        primeSubtitle: sel('.atvwebplayersdk-subtitle-text'),
        netflix: sel('[data-uia="video-title"]'),
        disney: sel('.title-field, [data-testid="title-field"]'),
        hulu: sel('[data-testid="player-metadata-title"]')
      },
      apiPaths: diag.apiPaths,
      events: diag.events
    };
  }

  window.addEventListener('message', (e) => {
    if (e.source !== window || !e.data || e.data.__subsnagReq !== 'diag') return;
    try {
      window.postMessage({ __subsnag: 1, kind: 'diag', diag: buildDiagnostics() }, '*');
    } catch (err) {
      window.postMessage({ __subsnag: 1, kind: 'diag', diag: { error: String(err) } }, '*');
    }
  });

  function emit(url, format, text, extra) {
    if (!text || text.length < 8) return;
    log('captured', format, url, text.length + ' chars');
    const t = siteTitle();
    diagEvent('captured', { url: redactUrl(url), format, lang: (extra && extra.lang) || '', chars: text.length, title: t.title, specific: t.specific });
    try {
      window.postMessage({
        __subsnag: 1,
        kind: 'piece',
        url: String(url),
        format,
        text,
        segmented: !!(extra && extra.segmented),
        lang: (extra && extra.lang) || '',
        pageUrl: location.href,
        pageTitle: t.title,
        titleSpecific: t.specific,
        ts: Date.now()
      }, '*');
    } catch (e) { /* ignore */ }
  }

  // ---------- Prime Video: subtitle list inside the playback-resources JSON ----------
  //
  // Prime's player asks atv-ps.amazon.com / atv-ps-*.primevideo.com for
  // GetPlaybackResources; the JSON lists every subtitle track as
  // {url, languageCode, displayName, ...}. We download each listed file
  // ourselves, which also yields all languages instead of only the selected one.

  const primeFetched = new Set();

  function isPlaybackResourcesUrl(url) {
    return /GetPlaybackResources|PlaybackResources|GetVodPlaybackResources/i.test(url);
  }

  function collectSubtitleEntries(node, out, depth, parentKey) {
    if (!node || typeof node !== 'object' || depth > 12) return;
    if (Array.isArray(node)) { for (const n of node) collectSubtitleEntries(n, out, depth + 1, parentKey); return; }
    if (typeof node.url === 'string' && (node.languageCode || node.displayName || node.language)) {
      const inSubtitleList = /subtitle|narrative|timedtext|caption/i.test(parentKey || '');
      const subtitleType = /^(subtitle|sdh|forced|caption)/i.test(String(node.type || ''));
      const subtitleUrl = /dfxp|ttml|\.vtt|webvtt|\.srt|subtitle|timedtext|caption/i.test(node.url);
      if (inSubtitleList || subtitleType || subtitleUrl || typeof node.format === 'string') {
        out.push({ url: node.url, lang: node.languageCode || node.language || '', name: node.displayName || '' });
        return;
      }
    }
    for (const k of Object.keys(node)) collectSubtitleEntries(node[k], out, depth + 1, k);
  }

  // Prime's playback-resources JSON also carries the catalogue entry for what
  // is playing: title, season/episode numbers and the show it belongs to.
  let primeTitle = '';
  function primeTitleFromResources(data) {
    const cm = data && data.catalogMetadata;
    if (!cm || !cm.catalog) return '';
    const c = cm.catalog;
    let show = '';
    let season = c.seasonNumber || '';
    const anc = (cm.family && cm.family.tvAncestors) || [];
    for (const a of anc) {
      const ac = (a && a.catalog) || {};
      if (ac.type === 'SHOW' && ac.title) show = ac.title;
      if (ac.type === 'SEASON' && ac.seasonNumber) season = ac.seasonNumber;
    }
    if (c.type === 'EPISODE' && c.episodeNumber) return buildName(show || c.title, season, c.episodeNumber, '');
    return buildName(c.title || show, '', '', '');
  }

  // The player's own request rarely asks for CatalogMetadata, so re-issue it
  // asking only for the catalogue entry and the subtitle list (never
  // PlaybackUrls, which would start another playback session). Once per title.
  const primeMetaFetched = new Set();
  function refetchPrimeMetadata(url, method) {
    try {
      const u = new URL(url, location.href);
      const key = u.searchParams.get('asin') || u.searchParams.get('titleId') || u.searchParams.get('gti') || u.pathname + u.search;
      if (primeMetaFetched.has(key)) return;
      primeMetaFetched.add(key);
      u.searchParams.set('desiredResources', 'CatalogMetadata,SubtitleUrls,ForcedNarratives');
      log('re-requesting playback resources for catalog metadata');
      diagEvent('metadata-request', { url: redactUrl(u.href), method: method || 'GET' });
      origFetch.call(window, u.href, { method: method || 'GET', credentials: 'include' })
        .then((r) => { diagEvent('metadata-response', { status: r.status }); return r.ok ? r.text() : ''; })
        .then((t) => { if (t) handlePlaybackResources(u.href, t, { ours: true }); })
        .catch((e) => { diagEvent('metadata-error', { error: String(e) }); log('catalog metadata request failed', e); });
    } catch (e) { /* ignore */ }
  }

  function handlePlaybackResources(url, text, opts) {
    let data;
    try { data = JSON.parse(text); } catch (e) { diagEvent('playback-resources-unparsable', { url: redactUrl(url) }); return false; }
    let t = '';
    try { t = primeTitleFromResources(data); } catch (e) { /* ignore */ }
    diagEvent('playback-resources', {
      url: redactUrl(url), ours: !!(opts && opts.ours), method: (opts && opts.method) || '',
      keys: Object.keys(data || {}).slice(0, 40).join(','),
      catalogMetadata: data && data.catalogMetadata ? shape(data.catalogMetadata, 3) : 'absent',
      title: t || '(none)'
    });
    if (t) {
      primeTitle = t; lastTitle = null; pollTitle();
    } else if (!(opts && opts.ours)) {
      refetchPrimeMetadata(url, opts && opts.method);
    }
    const entries = [];
    collectSubtitleEntries(data, entries, 0, '');
    log('playback resources listed', entries.length, 'subtitle urls');
    for (const ent of entries) {
      if (primeFetched.has(ent.url)) continue;
      primeFetched.add(ent.url);
      origFetch.call(window, ent.url, { credentials: 'omit' }).then(async (r) => {
        if (!r.ok) return;
        const t = await r.text();
        if (t.length > MAX_BYTES) return;
        const fmt = detectFormat(t.slice(0, SNIFF_BYTES), ent.url);
        if (fmt) emit(ent.url, fmt, t, { segmented: fmt === 'vtt' && isSegmentedVtt(t), lang: ent.lang });
      }).catch((e) => log('subtitle download failed', ent.url, e));
    }
    return entries.length > 0;
  }

  function handleText(url, text, method) {
    diagApi(url);
    if (isPlaybackResourcesUrl(url)) return handlePlaybackResources(url, text, { method });
    const fmt = detectFormat(text.slice(0, SNIFF_BYTES), url);
    if (!fmt) return false;
    emit(url, fmt, text, { segmented: fmt === 'vtt' && isSegmentedVtt(text) });
    return true;
  }

  function handleBytes(url, bytes) {
    if (looksLikeMp4(bytes)) {
      const s = mp4Sniff(bytes);
      if (!s.text) return false;
      for (const doc of mp4ExtractTtml(bytes)) emit(url, 'ttml', doc, { segmented: true });
      return true;
    }
    const head = decoder.decode(bytes.subarray(0, SNIFF_BYTES));
    const fmt = detectFormat(head, url);
    if (!fmt) return false;
    if (bytes.length > MAX_BYTES) return false;
    const text = decoder.decode(bytes);
    emit(url, fmt, text, { segmented: fmt === 'vtt' && isSegmentedVtt(text) });
    return true;
  }

  function skipByContentType(ct) {
    if (!ct) return false;
    ct = ct.toLowerCase();
    return ct.startsWith('video/') || ct.startsWith('audio/') || ct.startsWith('image/') ||
      ct.startsWith('font/') || ct.includes('javascript') || ct.includes('text/css') ||
      ct.includes('text/html') || ct.includes('wasm');
  }

  function skipJsonUrl(ct, url) {
    return ct && ct.toLowerCase().includes('json') && !/timedtext|caption|subtitle/i.test(url) && !isPlaybackResourcesUrl(url);
  }

  // ---------- fetch ----------

  async function sniffResponse(resp, url, method) {
    diagApi(url);
    if (isPlaybackResourcesUrl(url)) {
      try { handlePlaybackResources(url, await resp.clone().text(), { method }); } catch (e) { /* ignore */ }
      return;
    }
    const ct = resp.headers.get('content-type') || '';
    if (skipByContentType(ct) || skipJsonUrl(ct, url)) return;
    const cl = parseInt(resp.headers.get('content-length') || '0', 10);
    if (cl > MAX_BYTES) return;
    if (!resp.body) return;

    const reader = resp.clone().body.getReader();
    const chunks = [];
    let total = 0;
    let decided = false;
    let isMp4 = false;

    const concat = () => {
      const out = new Uint8Array(total);
      let p = 0;
      for (const c of chunks) { out.set(c, p); p += c.length; }
      return out;
    };

    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (value) { chunks.push(value); total += value.length; }
        if (!decided) {
          if (total >= 8 && !isMp4 && chunks.length === 1 && looksLikeMp4(chunks[0])) isMp4 = true;
          else if (total >= 8 && !isMp4 && chunks.length > 1 && looksLikeMp4(concat())) isMp4 = true;
          if (isMp4) {
            const s = mp4Sniff(concat());
            if (s.need && !done && total < MP4_SNIFF_CAP) continue;
            if (!s.text) { reader.cancel().catch(() => {}); return; }
            decided = true;
          } else if (total >= SNIFF_BYTES || done) {
            const head = decoder.decode(concat().subarray(0, SNIFF_BYTES));
            if (!detectFormat(head, url)) { reader.cancel().catch(() => {}); return; }
            decided = true;
          }
        }
        if (total > MAX_BYTES) { reader.cancel().catch(() => {}); return; }
        if (done) break;
      }
      handleBytes(url, concat());
    } catch (e) { /* ignore */ }
  }

  window.fetch = function (input, init) {
    const p = origFetch.apply(this, arguments);
    try {
      let url = '';
      let method = (init && init.method) || (input && typeof input.method === 'string' && input.method) || 'GET';
      if (typeof input === 'string') url = input;
      else if (input && typeof input.url === 'string') url = input.url;
      else if (input instanceof URL) url = input.href;
      p.then((resp) => {
        try {
          if (!resp || !resp.ok) return;
          sniffResponse(resp, resp.url || url, method);
        } catch (e) { /* ignore */ }
      }, () => {});
    } catch (e) { /* ignore */ }
    return p;
  };
  try {
    Object.defineProperty(window.fetch, 'name', { value: 'fetch' });
    window.fetch.toString = () => 'function fetch() { [native code] }';
  } catch (e) { /* ignore */ }

  // ---------- XMLHttpRequest ----------

  const XP = XMLHttpRequest.prototype;
  const origOpen = XP.open;
  const origSend = XP.send;

  XP.open = function (method, url) {
    try {
      this.__sgUrl = typeof url === 'string' ? url : String(url);
      this.__sgMethod = typeof method === 'string' ? method.toUpperCase() : 'GET';
    } catch (e) { /* ignore */ }
    return origOpen.apply(this, arguments);
  };

  function onXhrLoad(xhr) {
    if (xhr.status < 200 || xhr.status >= 300) return;
    const url = xhr.responseURL || xhr.__sgUrl || '';
    diagApi(url);
    let ct = '';
    try { ct = xhr.getResponseHeader('content-type') || ''; } catch (e) { /* ignore */ }
    const rt = xhr.responseType;
    if (skipJsonUrl(ct, url)) return;
    // Text responses are already in memory, so sniff them regardless of the
    // declared content type (CDNs label .ass/.vtt files all sorts of ways).
    if (rt !== '' && rt !== 'text' && skipByContentType(ct)) return;
    if (rt === '' || rt === 'text') {
      const text = xhr.responseText;
      if (text && text.length <= MAX_BYTES) handleText(url, text, xhr.__sgMethod);
    } else if (rt === 'arraybuffer') {
      const buf = xhr.response;
      if (buf && buf.byteLength > 0 && buf.byteLength <= MAX_BYTES) handleBytes(url, new Uint8Array(buf));
    } else if (rt === 'blob') {
      const blob = xhr.response;
      if (!blob || blob.size === 0 || blob.size > MAX_BYTES) return;
      blob.slice(0, SNIFF_BYTES).arrayBuffer().then((h) => {
        const hb = new Uint8Array(h);
        if (looksLikeMp4(hb) || detectFormat(decoder.decode(hb), url)) {
          blob.arrayBuffer().then((full) => handleBytes(url, new Uint8Array(full))).catch(() => {});
        }
      }).catch(() => {});
    } else if (rt === 'document') {
      const doc = xhr.response;
      if (doc && doc.documentElement) {
        const ln = doc.documentElement.localName;
        if (ln === 'tt' || ln === 'timedtext' || ln === 'transcript') {
          handleText(url, new XMLSerializer().serializeToString(doc));
        }
      }
    } else if (rt === 'json') {
      if ((isPlaybackResourcesUrl(url) || /timedtext|caption|subtitle/i.test(url)) && xhr.response) {
        try { handleText(url, JSON.stringify(xhr.response), xhr.__sgMethod); } catch (e) { /* ignore */ }
      }
    }
  }

  XP.send = function () {
    try {
      this.addEventListener('load', () => { try { onXhrLoad(this); } catch (e) { /* ignore */ } });
    } catch (e) { /* ignore */ }
    return origSend.apply(this, arguments);
  };
})();
