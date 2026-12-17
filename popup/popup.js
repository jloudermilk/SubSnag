// SubSnag - popup.
(async () => {
  const list = document.getElementById('list');
  const status = document.getElementById('status');
  const P = window.SubParsers;

  const FORMAT_NAMES = { vtt: 'WebVTT', ttml: 'TTML', srt: 'SRT', ass: 'ASS', json3: 'YouTube JSON', srv3: 'YouTube XML', srv1: 'YouTube XML' };
  const RAW_EXT = { vtt: 'vtt', ttml: 'ttml', srt: 'srt', ass: 'ass', json3: 'json', srv3: 'xml', srv1: 'xml' };

  const tab = (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
  if (!tab) return;

  function setStatus(s) { status.textContent = s; }

  function sanitize(name) {
    return (name || 'subtitles')
      .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120) || 'subtitles';
  }

  const SITES = /(Netflix|YouTube|Prime Video|Amazon\.com|Disney\+|Hulu|Max|HBO Max|Apple TV\+?|Peacock|Paramount\+|Crunchyroll|Tubi|Pluto TV|Plex)/i;
  function cleanTitle(t) {
    // Strip site prefixes/suffixes like " | Netflix", " - YouTube", "Prime Video: ",
    // and treat a bare site name as no title at all.
    t = (t || '')
      .replace(new RegExp('\\s*[|\\-–—]\\s*' + SITES.source + '\\s*$', 'i'), '')
      .replace(new RegExp('^\\s*(Watch\\s+)?' + SITES.source + '\\s*[:|\\-–—]\\s*', 'i'), '')
      .replace(/^\s*Watch\s+/i, '')
      .trim();
    if (new RegExp('^' + SITES.source + '$', 'i').test(t)) return '';
    return t;
  }

  function hostOf(u) {
    try { return new URL(u).host.replace(/^www\./, ''); } catch (e) { return ''; }
  }

  function download(text, filename) {
    // octet-stream: Chrome keeps the extension we give it. With text/plain it
    // rewrites unknown extensions such as .srt to .txt.
    const blob = new Blob([text], { type: 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    chrome.downloads.download({ url, filename, saveAs: false }, (id) => {
      if (chrome.runtime.lastError) {
        setStatus('Download failed: ' + chrome.runtime.lastError.message);
      } else {
        setStatus('Saved ' + filename);
      }
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    });
  }

  function trackFileBase(session, track, idx) {
    const base = sanitize(cleanTitle(session.pageTitle) || hostOf(session.pageUrl) || 'subtitles');
    const lang = track.lang ? '.' + track.lang : '';
    const suffix = idx > 0 ? ' (' + (idx + 1) + ')' : '';
    return base + lang + suffix;
  }

  function render(state) {
    list.innerHTML = '';
    const sessions = (state.sessions || []).slice().reverse();
    let total = 0;
    for (const s of sessions) total += Object.keys(s.tracks).length;
    if (!total) {
      const d = document.createElement('div');
      d.className = 'empty';
      d.innerHTML = '<strong>Nothing captured yet</strong>Play a video with subtitles turned on. ' +
        'Switch the subtitle language in the player to capture another track. ' +
        'If the page was already open when you installed the extension, reload it.';
      list.appendChild(d);
      setStatus('');
      return;
    }

    for (const s of sessions) {
      const tracks = Object.values(s.tracks).sort((a, b) => a.firstSeen - b.firstSeen);
      if (!tracks.length) continue;
      const sec = document.createElement('section');
      sec.className = 'session';
      const h = document.createElement('h2');
      h.textContent = cleanTitle(s.pageTitle) || s.pageUrl;
      const small = document.createElement('small');
      small.textContent = hostOf(s.pageUrl);
      h.appendChild(small);
      h.title = s.pageUrl;
      sec.appendChild(h);

      const seenLang = {};
      for (const t of tracks) {
        const idx = seenLang[t.lang || ''] || 0;
        seenLang[t.lang || ''] = idx + 1;
        const pieces = Object.values(t.pieces);
        let cues = [];
        try { cues = P.buildCues(t.format, pieces); } catch (e) { console.error(e); }

        const row = document.createElement('div');
        row.className = 'track';

        const lang = document.createElement('span');
        lang.className = 'lang' + (t.lang ? '' : ' none');
        lang.textContent = t.lang || '?';
        row.appendChild(lang);

        const info = document.createElement('div');
        info.className = 'info';
        const name = document.createElement('div');
        name.className = 'name';
        name.textContent = FORMAT_NAMES[t.format] || t.format;
        name.title = t.url;
        const meta = document.createElement('div');
        meta.className = 'meta';
        const dur = cues.length ? P.fmtTime(cues[cues.length - 1].end, '.').slice(0, 8) : '';
        meta.textContent = cues.length + ' cues' + (dur ? ' · up to ' + dur : '') +
          (t.segmented ? ' · ' + pieces.length + ' segments' : '');
        info.appendChild(name);
        info.appendChild(meta);
        row.appendChild(info);

        const btns = document.createElement('div');
        btns.className = 'btns';
        const base = trackFileBase(s, t, idx);

        const bSrt = document.createElement('button');
        bSrt.className = 'primary';
        bSrt.textContent = 'SRT';
        bSrt.disabled = !cues.length;
        bSrt.onclick = () => download(P.toSrt(cues), base + '.srt');
        btns.appendChild(bSrt);

        const bVtt = document.createElement('button');
        bVtt.textContent = 'VTT';
        bVtt.disabled = !cues.length;
        bVtt.onclick = () => download(P.toVtt(cues), base + '.vtt');
        btns.appendChild(bVtt);

        if (!t.segmented) {
          const bRaw = document.createElement('button');
          bRaw.textContent = 'Original';
          bRaw.title = 'Save the file exactly as the player received it';
          bRaw.onclick = () => download(pieces[0], base + '.' + (RAW_EXT[t.format] || 'txt'));
          btns.appendChild(bRaw);
        }
        row.appendChild(btns);
        sec.appendChild(row);
      }
      list.appendChild(sec);
    }
    setStatus(total + (total === 1 ? ' track' : ' tracks') + ' captured on this tab');
  }

  async function load() {
    try {
      const res = await chrome.runtime.sendMessage({ type: 'get', tabId: tab.id });
      render((res && res.state) || { sessions: [] });
    } catch (e) {
      setStatus('Could not read captured tracks: ' + e.message);
    }
  }

  document.getElementById('refresh').onclick = load;
  document.getElementById('diagclose').onclick = () => { document.getElementById('diagbox').hidden = true; };
  document.getElementById('diag').onclick = async () => {
    const box = document.getElementById('diagbox');
    const ta = document.getElementById('diagtext');
    box.hidden = false;
    ta.value = 'Collecting...';
    let text;
    try {
      const res = await chrome.tabs.sendMessage(tab.id, { type: 'diag' }, { frameId: 0 });
      let state = null;
      try { state = (await chrome.runtime.sendMessage({ type: 'get', tabId: tab.id })).state; } catch (e) { /* ignore */ }
      const sessions = (state && state.sessions || []).map((s) => ({
        pageKey: s.pageKey, pageTitle: s.pageTitle, titleSpecific: !!s.titleSpecific,
        tracks: Object.values(s.tracks).map((t) => ({ format: t.format, lang: t.lang, segmented: t.segmented, pieces: Object.keys(t.pieces).length }))
      }));
      text = JSON.stringify({ page: res && (res.diag || res.error), stored: sessions }, null, 2);
    } catch (e) {
      text = 'Could not reach the page: ' + e.message + '\nReload the page once after installing or updating the extension, then try again.';
    }
    ta.value = text;
    try { await navigator.clipboard.writeText(text); setStatus('Diagnostics copied to clipboard'); } catch (e) { ta.select(); setStatus('Select the text and copy it'); }
  };
  document.getElementById('clear').onclick = async () => {
    await chrome.runtime.sendMessage({ type: 'clear', tabId: tab.id });
    load();
  };

  load();
})();
