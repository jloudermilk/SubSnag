# SubSnag

A Chrome extension (Manifest V3) that captures the subtitle tracks a streaming
player loads and saves them as **SRT** or **VTT** files.

It does not break DRM and does not talk to any server of its own. The video
player already downloads subtitles as plain text (WebVTT, TTML/DFXP, SRT, ASS,
YouTube timedtext) to show them on screen. The extension hooks `fetch` and
`XMLHttpRequest` on the page, keeps a copy of anything that looks like a
subtitle file, and lets you save it from the toolbar popup.

Check the terms of the service you use before relying on this. It is meant for
personal use: language learning, accessibility, keeping a copy of subtitles for
content you already have access to.

## Install

1. Open `chrome://extensions` in Chrome (or Edge, Brave, Arc).
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and pick the `SubSnag` folder (the one that
   holds `manifest.json`).
4. Pin the puzzle-piece icon so the toolbar button is visible.

Pages that were already open must be **reloaded** once after installing.

## Use

1. Open a show and start playing it with subtitles turned on.
2. The toolbar badge shows how many tracks were captured on this tab.
3. Click the icon. Each track shows its language (when it can be guessed from
   the URL or file), format, cue count and running time.
4. Click **SRT** or **VTT** to save. **Original** saves the file exactly as the
   player received it (handy for ASS files from Crunchyroll, which keep styling).
5. To grab another language, change the subtitle language in the player and
   let it play for a second. The new track appears in the popup.

Files use one naming format on every service:

```
Show - S01E03.en.srt                     (series)
Movie Title.en.srt                       (film)
```

and go to your normal Downloads folder. The raw name comes from the player's
own title overlay on Netflix, Prime Video, Disney+, Hulu and Crunchyroll, and
from the page title elsewhere; either way it is run through the same
normaliser, which strips the site name and marketing words ("Watch ...",
"Streaming Online", "| Hulu") and rewrites "Season 1, Episode 3", "S1:E3",
"Episode 3" and similar into `S01E03`. The episode's own title is left out of
series names on purpose. The overlay is read while you play, so
if a file comes out named after the site, move the mouse over the player once
so the overlay appears, then save again.

## Supported services

The content scripts run on these hosts:

| Service | Format the player uses | Notes |
| --- | --- | --- |
| Netflix | TTML (DFXP) or WebVTT | Only the selected language is loaded by the player; switch languages to capture more. |
| YouTube | JSON3 / srv3 timedtext | Manual and auto-generated captions. |
| Prime Video (amazon.com, primevideo.com, .co.uk, .de, .co.jp) | TTML (DFXP) | The player's `GetPlaybackResources` response lists every subtitle file and the catalogue entry; the extension downloads **all languages** from that list as soon as playback starts and takes the show, season and episode from the same response. Prime splits lines at every overlap; consecutive identical cues are merged back. |
| Disney+ | HLS WebVTT segments | Segments are merged and de-duplicated. |
| Hulu | WebVTT or TTML (incl. TTML inside MP4 segments) | |
| Max / HBO Max | WebVTT or TTML (incl. TTML inside MP4 segments) | |
| Apple TV+ (tv.apple.com) | HLS WebVTT segments | |
| Peacock | HLS WebVTT segments | |
| Paramount+ | HLS WebVTT segments | |
| Crunchyroll | ASS / WebVTT | **Original** keeps the ASS styling. |
| Tubi, Pluto TV, Plex | WebVTT / TTML | |

For segmented (HLS) tracks the extension only has the segments the player has
fetched so far. Players usually request the whole subtitle playlist up front,
but if a track looks short, let the episode play (or scrub to the end) and check
again.

### Adding another site

Add its host pattern to **both** `content_scripts` entries in `manifest.json`,
for example `"*://*.example.com/*"`, then reload the extension on
`chrome://extensions`. The capture logic is generic, so most players that fetch
text subtitles will work without further changes.

## Diagnostics

If a site captures nothing or names a file wrongly, open the popup on that
tab after playing a few seconds and click **Diagnostics**. It collects what the
hook saw on the page (endpoint paths, parameter names, JSON key shapes, the
player overlay text, the title it chose) and copies it to the clipboard. It
never includes subtitle text, cookies or tokens. Paste it into a bug report.

## Debugging a site that captures nothing

Open DevTools on the watch page, run `localStorage.subsnagDebug = 1` in the
console, reload, and play. The hook logs every capture (and, on Prime Video,
how many subtitle URLs the playback-resources response listed) with a
`[SubSnag]` prefix. If nothing is logged while subtitles are showing,
the player fetches them in a way the hook cannot see (see Limitations). The
Network tab filtered by `vtt`, `dfxp`, `ttml` or `timedtext` will show what the
player actually requests.

## Limitations

- Image-based subtitles (bitmap / PGS, used by some services for a few
  languages) are not text and are not captured.
- Players that download subtitles inside a Web Worker are not hooked. If a
  service shows nothing, this is the most likely reason.
- Styling and positioning are dropped in SRT/VTT output; only `<i>`, `<b>` and
  `<u>` survive. Use **Original** when you need the raw file.
- TTML-in-MP4 (CMAF "stpp") extraction follows the usual DASH-IF layout where
  cue times are absolute; it has been tested with synthetic segments only.
- Captures are kept in memory per tab (mirrored to session storage, about 8 MB
  per tab) and are dropped when the tab closes or you press **Clear**.

## Layout

```
manifest.json         MV3 manifest, host list
src/inject.js         page-world hook: fetch/XHR sniffing, MP4 text extraction
src/content.js        relays captured pieces to the service worker
src/background.js     groups pieces into tracks per tab, badge
src/parsers.js        VTT / TTML / SRT / ASS / YouTube parsers, SRT + VTT writers
popup/                toolbar popup
icons/                generated by tools/make_icons.py
test/index.html       hook + parser tests (serve the folder over HTTP and open it)
```

## Tests

Serve the folder and open the test page in a browser:

```powershell
python test/server.py 8765 .
```

Then visit `http://localhost:8765/test/index.html`. It exercises the fetch and
XHR hooks against the fixtures in `test/fixtures` and checks every parser and
writer, plus the file-name normaliser; the last line reads `DONE: 66/66 passed`.
