// SubSnag - parsers and writers.
// Turns captured payloads (VTT, TTML, SRT, ASS, YouTube json3/srv3/srv1)
// into a flat cue list {start, end, text} in seconds, and writes SRT / VTT.
// Plain script: defines window.SubParsers (used by the popup and the tests).

(function (global) {
  'use strict';

  // ---------- helpers ----------

  const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', lrm: '‎', rlm: '‏' };
  function decodeEntities(s) {
    return s.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (m, e) => {
      if (e[0] === '#') {
        const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return isFinite(code) ? String.fromCodePoint(code) : m;
      }
      return e in ENTITIES ? ENTITIES[e] : m;
    });
  }

  // Keep <i>, <b>, <u>; drop everything else (<c.x>, <v Name>, <ruby>, inline timestamps, ...).
  function cleanTags(s) {
    return s
      .replace(/<(\/?)(i|b|u)(?:\.[^>]*)?>/gi, (m, slash, t) => '\u0001' + slash + t.toLowerCase() + '\u0002')
      .replace(/<[^>]*>/g, '')
      .replace(/\u0001/g, '<').replace(/\u0002/g, '>');
  }

  function normText(s) {
    return s.replace(/\r\n?/g, '\n').split('\n').map((l) => l.replace(/[ \t]+/g, ' ').trim()).join('\n').replace(/\n{2,}/g, '\n').trim();
  }

  function clockToSec(h, m, s, frac) {
    let f = 0;
    if (frac) f = parseInt((frac + '000').slice(0, 3), 10) / 1000;
    return (parseInt(h || '0', 10) * 3600) + (parseInt(m, 10) * 60) + parseInt(s, 10) + f;
  }

  function parseVttTime(t) {
    const m = t.trim().match(/^(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})$/);
    if (!m) return NaN;
    return clockToSec(m[1], m[2], m[3], m[4]);
  }

  // ---------- WebVTT ----------

  function parseVtt(text) {
    text = text.replace(/^﻿/, '').replace(/\r\n?/g, '\n');
    let offset = 0;
    const map = text.match(/^X-TIMESTAMP-MAP=(.*)$/m);
    let hasMap = false;
    if (map) {
      const mp = map[1].match(/MPEGTS:\s*(-?\d+)/i);
      const lc = map[1].match(/LOCAL:\s*([\d:.,]+)/i);
      if (mp) {
        hasMap = true;
        const local = lc ? parseVttTime(lc[1]) : 0;
        offset = parseInt(mp[1], 10) / 90000 - (isNaN(local) ? 0 : local);
      }
    }
    const cues = [];
    const blocks = text.split(/\n[ \t]*\n+/);
    for (const block of blocks) {
      const lines = block.split('\n').filter((l, i, a) => !(i === 0 && l.trim() === '') );
      if (!lines.length) continue;
      const first = lines[0].trim();
      if (first.startsWith('WEBVTT') || first.startsWith('NOTE') || first.startsWith('STYLE') ||
          first.startsWith('REGION') || first.startsWith('X-TIMESTAMP-MAP')) continue;
      let ti = lines.findIndex((l) => l.includes('-->'));
      if (ti < 0 || ti > 1) continue;
      const tm = lines[ti].match(/^\s*([\d:.,]+)\s*-->\s*([\d:.,]+)/);
      if (!tm) continue;
      const start = parseVttTime(tm[1]);
      const end = parseVttTime(tm[2]);
      if (isNaN(start) || isNaN(end)) continue;
      const body = normText(decodeEntities(cleanTags(lines.slice(ti + 1).join('\n'))));
      if (!body) continue;
      cues.push({ start, end, text: body });
    }
    return { cues, offset, hasMap };
  }

  // ---------- SRT ----------

  function parseSrt(text) {
    text = text.replace(/^﻿/, '').replace(/\r\n?/g, '\n');
    const cues = [];
    for (const block of text.split(/\n[ \t]*\n+/)) {
      const lines = block.split('\n');
      const ti = lines.findIndex((l) => l.includes('-->'));
      if (ti < 0) continue;
      const tm = lines[ti].match(/^\s*([\d:.,]+)\s*-->\s*([\d:.,]+)/);
      if (!tm) continue;
      const start = parseVttTime(tm[1]);
      const end = parseVttTime(tm[2]);
      if (isNaN(start) || isNaN(end)) continue;
      const body = normText(decodeEntities(cleanTags(lines.slice(ti + 1).join('\n'))));
      if (!body) continue;
      cues.push({ start, end, text: body });
    }
    return { cues, offset: 0, hasMap: false };
  }

  // ---------- ASS / SSA ----------

  function parseAssTime(t) {
    const m = t.trim().match(/^(\d+):(\d{1,2}):(\d{1,2})[.:](\d{1,3})$/);
    if (!m) return NaN;
    return clockToSec(m[1], m[2], m[3], m[4].length === 2 ? m[4] + '0' : m[4]);
  }

  function parseAss(text) {
    text = text.replace(/^﻿/, '').replace(/\r\n?/g, '\n');
    const cues = [];
    const ev = text.indexOf('[Events]');
    if (ev < 0) return { cues, offset: 0, hasMap: false };
    const lines = text.slice(ev).split('\n');
    let fields = ['Layer', 'Start', 'End', 'Style', 'Name', 'MarginL', 'MarginR', 'MarginV', 'Effect', 'Text'];
    for (const line of lines) {
      if (/^Format:/i.test(line)) {
        fields = line.slice(7).split(',').map((f) => f.trim());
        continue;
      }
      const m = line.match(/^Dialogue:\s*(.*)$/i);
      if (!m) {
        if (/^\[/.test(line) && !/^\[Events\]/.test(line)) break;
        continue;
      }
      const parts = m[1].split(',');
      const textIdx = fields.indexOf('Text');
      const n = textIdx < 0 ? fields.length - 1 : textIdx;
      const vals = parts.slice(0, n);
      const raw = parts.slice(n).join(',');
      const rec = {};
      fields.forEach((f, i) => { rec[f] = vals[i]; });
      const start = parseAssTime(rec.Start || '');
      const end = parseAssTime(rec.End || '');
      if (isNaN(start) || isNaN(end)) continue;
      let body = raw.replace(/\{[^}]*\}/g, '').replace(/\\N|\\n/g, '\n').replace(/\\h/g, ' ');
      body = normText(body);
      if (!body) continue;
      cues.push({ start, end, text: body });
    }
    return { cues, offset: 0, hasMap: false };
  }

  // ---------- TTML / DFXP / IMSC ----------

  function ttmlTime(s, ctx) {
    if (!s) return NaN;
    s = s.trim();
    let m;
    if ((m = s.match(/^(\d+):(\d{2}):(\d{2})(?:[.,](\d+))?$/))) return clockToSec(m[1], m[2], m[3], m[4]);
    if ((m = s.match(/^(\d+):(\d{2}):(\d{2}):(\d+)(?:\.(\d+))?$/))) {
      return clockToSec(m[1], m[2], m[3], '') + parseInt(m[4], 10) / ctx.frameRate;
    }
    if ((m = s.match(/^(\d+):(\d{2})(?:[.,](\d+))?$/))) return clockToSec('0', m[1], m[2], m[3]);
    if ((m = s.match(/^([\d.]+)(h|ms|m|s|f|t)$/))) {
      const v = parseFloat(m[1]);
      switch (m[2]) {
        case 'h': return v * 3600;
        case 'm': return v * 60;
        case 's': return v;
        case 'ms': return v / 1000;
        case 'f': return v / ctx.frameRate;
        case 't': return v / ctx.tickRate;
      }
    }
    return NaN;
  }

  function attr(el, name) {
    // Match both "tts:fontStyle" and a namespaced lookup.
    if (el.hasAttribute(name)) return el.getAttribute(name);
    const i = name.indexOf(':');
    if (i > 0) {
      const local = name.slice(i + 1);
      for (const a of el.attributes) if (a.localName === local) return a.value;
    }
    return null;
  }

  function ttmlText(node, out) {
    for (const c of node.childNodes) {
      if (c.nodeType === 3) {
        out.push(c.nodeValue);
      } else if (c.nodeType === 1) {
        const ln = c.localName;
        if (ln === 'br') { out.push('\n'); continue; }
        if (ln === 'metadata') continue;
        const italic = /italic/i.test(attr(c, 'tts:fontStyle') || '');
        const bold = /bold/i.test(attr(c, 'tts:fontWeight') || '');
        if (italic) out.push('<i>');
        if (bold) out.push('<b>');
        ttmlText(c, out);
        if (bold) out.push('</b>');
        if (italic) out.push('</i>');
      }
    }
  }

  function parseTtml(text) {
    const cues = [];
    const doc = new DOMParser().parseFromString(text.replace(/^﻿/, ''), 'text/xml');
    const root = doc.documentElement;
    if (!root || root.localName !== 'tt') return { cues, offset: 0, hasMap: false };
    const ctx = {
      tickRate: parseFloat(attr(root, 'ttp:tickRate') || '1') || 1,
      frameRate: parseFloat(attr(root, 'ttp:frameRate') || '30') || 30
    };
    const mult = attr(root, 'ttp:frameRateMultiplier');
    if (mult) {
      const mm = mult.trim().split(/\s+/).map(Number);
      if (mm.length === 2 && mm[0] && mm[1]) ctx.frameRate = ctx.frameRate * mm[0] / mm[1];
    }
    const ps = doc.getElementsByTagNameNS('*', 'p');
    for (const p of ps) {
      // Ancestor begin offsets (div/body with begin).
      let base = 0;
      for (let a = p.parentNode; a && a.nodeType === 1; a = a.parentNode) {
        const b = ttmlTime(a.getAttribute('begin'), ctx);
        if (!isNaN(b)) base += b;
      }
      let start = ttmlTime(p.getAttribute('begin'), ctx);
      let end = ttmlTime(p.getAttribute('end'), ctx);
      const dur = ttmlTime(p.getAttribute('dur'), ctx);
      if (isNaN(start)) continue;
      if (isNaN(end)) end = isNaN(dur) ? start + 3 : start + dur;
      start += base; end += base;
      const buf = [];
      const italicP = /italic/i.test(attr(p, 'tts:fontStyle') || '');
      if (italicP) buf.push('<i>');
      ttmlText(p, buf);
      if (italicP) buf.push('</i>');
      // Collapse whitespace unless xml:space="preserve".
      let raw = buf.join('');
      if (attr(p, 'xml:space') !== 'preserve') raw = raw.replace(/[ \t\r]*\n[ \t\r]*/g, '\n').replace(/[ \t]+/g, ' ');
      const body = normText(raw);
      if (!body || isNaN(end)) continue;
      cues.push({ start, end, text: body });
    }
    return { cues, offset: 0, hasMap: false };
  }

  // ---------- YouTube ----------

  function parseJson3(text) {
    const cues = [];
    let data;
    try { data = JSON.parse(text); } catch (e) { return { cues, offset: 0, hasMap: false }; }
    const events = (data && data.events) || [];
    for (const ev of events) {
      if (!ev || !Array.isArray(ev.segs) || ev.aAppend) continue;
      const body = normText(decodeEntities(ev.segs.map((s) => s.utf8 || '').join('')));
      if (!body) continue;
      const start = (ev.tStartMs || 0) / 1000;
      const end = start + (ev.dDurationMs || 3000) / 1000;
      cues.push({ start, end, text: body });
    }
    return { cues, offset: 0, hasMap: false };
  }

  function parseSrv(text) {
    const cues = [];
    const doc = new DOMParser().parseFromString(text.replace(/^﻿/, ''), 'text/xml');
    const root = doc.documentElement;
    if (!root) return { cues, offset: 0, hasMap: false };
    if (root.localName === 'transcript') {
      for (const t of doc.getElementsByTagName('text')) {
        const start = parseFloat(t.getAttribute('start') || '0');
        const dur = parseFloat(t.getAttribute('dur') || '3');
        const body = normText(decodeEntities(cleanTags(t.textContent)));
        if (body) cues.push({ start, end: start + dur, text: body });
      }
    } else {
      for (const p of doc.getElementsByTagName('p')) {
        if (p.getAttribute('a') === '1') continue;
        const start = parseFloat(p.getAttribute('t') || '0') / 1000;
        const dur = parseFloat(p.getAttribute('d') || '3000') / 1000;
        const body = normText(decodeEntities(cleanTags(p.textContent)));
        if (body) cues.push({ start, end: start + dur, text: body });
      }
    }
    return { cues, offset: 0, hasMap: false };
  }

  // ---------- dispatch / merge ----------

  function parsePiece(format, text) {
    switch (format) {
      case 'vtt': return parseVtt(text);
      case 'srt': return parseSrt(text);
      case 'ass': return parseAss(text);
      case 'ttml': return parseTtml(text);
      case 'json3': return parseJson3(text);
      case 'srv3':
      case 'srv1': return parseSrv(text);
      default: return { cues: [], offset: 0, hasMap: false };
    }
  }

  // Merge one or many pieces of the same track into a clean, sorted cue list.
  // HLS WebVTT segments: apply each segment's X-TIMESTAMP-MAP offset, then
  // normalise so the smallest offset becomes zero (handles both players that
  // write absolute cue times and ones that write per-segment times).
  function buildCues(format, pieces) {
    const parsed = pieces.map((t) => parsePiece(format, t));
    let minOff = Infinity;
    for (const p of parsed) if (p.hasMap) minOff = Math.min(minOff, p.offset);
    if (!isFinite(minOff)) minOff = 0;
    const seen = new Set();
    const cues = [];
    for (const p of parsed) {
      const off = p.hasMap ? p.offset - minOff : 0;
      for (const c of p.cues) {
        const start = Math.max(0, c.start + off);
        const end = Math.max(start, c.end + off);
        const k = start.toFixed(3) + '|' + end.toFixed(3) + '|' + c.text;
        if (seen.has(k)) continue;
        seen.add(k);
        cues.push({ start, end, text: c.text });
      }
    }
    cues.sort((a, b) => a.start - b.start || a.end - b.end);

    // Some services (Prime Video's DFXP for one) split the timeline at every
    // overlap, so one line becomes several back-to-back cues with the same
    // text. Join a cue onto the previous cue with identical text when they
    // touch or overlap.
    const merged = [];
    const lastByText = new Map();
    for (const c of cues) {
      const prev = lastByText.get(c.text);
      if (prev && c.start <= prev.end + 0.002) {
        prev.end = Math.max(prev.end, c.end);
        continue;
      }
      const n = { start: c.start, end: c.end, text: c.text };
      merged.push(n);
      lastByText.set(c.text, n);
    }
    return merged;
  }

  // ---------- writers ----------

  function pad(n, w) { return String(n).padStart(w, '0'); }
  function fmtTime(sec, sepMs) {
    const ms = Math.round(sec * 1000);
    const h = Math.floor(ms / 3600000);
    const m = Math.floor((ms % 3600000) / 60000);
    const s = Math.floor((ms % 60000) / 1000);
    return pad(h, 2) + ':' + pad(m, 2) + ':' + pad(s, 2) + sepMs + pad(ms % 1000, 3);
  }

  function toSrt(cues) {
    return cues.map((c, i) => (i + 1) + '\n' + fmtTime(c.start, ',') + ' --> ' + fmtTime(c.end, ',') + '\n' + c.text + '\n').join('\n') + '\n';
  }

  function escapeVtt(s) {
    return s.replace(/&(?!(amp|lt|gt|nbsp|lrm|rlm|#\d+|#x[0-9a-fA-F]+);)/g, '&amp;')
      .replace(/<(?!\/?(i|b|u)>)/g, '&lt;');
  }

  function toVtt(cues) {
    return 'WEBVTT\n\n' + cues.map((c) => fmtTime(c.start, '.') + ' --> ' + fmtTime(c.end, '.') + '\n' + escapeVtt(c.text) + '\n').join('\n');
  }

  global.SubParsers = { parsePiece, buildCues, toSrt, toVtt, parseVtt, parseSrt, parseAss, parseTtml, parseJson3, parseSrv, fmtTime };
})(typeof window !== 'undefined' ? window : globalThis);
