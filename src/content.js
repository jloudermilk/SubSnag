// SubSnag - content script (isolated world).
// Relays subtitle pieces and page-title updates from inject.js to the
// background worker.
(() => {
  function send(msg) {
    try {
      chrome.runtime.sendMessage(msg).catch(() => {});
    } catch (err) {
      // Extension was reloaded; the page hook keeps running harmlessly.
    }
  }

  // Popup asks for diagnostics; forward to the page hook and relay its answer.
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || msg.type !== 'diag') return undefined;
    let done = false;
    const handler = (e) => {
      if (e.source !== window || !e.data || e.data.__subsnag !== 1 || e.data.kind !== 'diag') return;
      window.removeEventListener('message', handler);
      if (!done) { done = true; sendResponse({ diag: e.data.diag }); }
    };
    window.addEventListener('message', handler);
    window.postMessage({ __subsnagReq: 'diag' }, '*');
    setTimeout(() => {
      window.removeEventListener('message', handler);
      if (!done) { done = true; sendResponse({ error: 'The page hook did not answer. Reload the page once after installing or updating the extension.' }); }
    }, 1500);
    return true;
  });

  window.addEventListener('message', (e) => {
    if (e.source !== window) return;
    const d = e.data;
    if (!d || d.__subsnag !== 1) return;
    if (d.kind === 'diag') return;
    if (d.kind === 'title') {
      if (typeof d.pageTitle !== 'string') return;
      send({ type: 'title', pageUrl: d.pageUrl, pageTitle: d.pageTitle, titleSpecific: !!d.titleSpecific });
      return;
    }
    if (typeof d.text !== 'string') return;
    send({
      type: 'piece',
      url: d.url,
      format: d.format,
      text: d.text,
      segmented: !!d.segmented,
      lang: typeof d.lang === 'string' ? d.lang : '',
      pageUrl: d.pageUrl,
      pageTitle: d.pageTitle,
      titleSpecific: !!d.titleSpecific,
      ts: d.ts
    });
  });
})();
