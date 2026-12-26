// FoxyMind's own bits around the PDF viewer (app.js openDoc): no form scripts, no editing tools, dark; Esc and ⌘W go to FoxyMind.
(() => {
  const say = (what) => { try { parent.postMessage({ foxyView: what }, '*'); } catch {} };
  const onLoad = (e) => {
    if (e.detail && e.detail.source !== window) return;
    const o = window.PDFViewerApplicationOptions; if (!o) return;
    o.setAll({ enableScripting: false, annotationEditorMode: -1, viewerCssTheme: 2, externalLinkTarget: 2, enableAltText: false, enableSignatureEditor: false, defaultZoomValue: 'page-width' });
  };
  document.addEventListener('webviewerloaded', onLoad);
  try { parent.document.addEventListener('webviewerloaded', onLoad); addEventListener('pagehide', () => parent.document.removeEventListener('webviewerloaded', onLoad)); } catch {}
  const busy = () => { // (Esc first closes the viewer's own find bar, menu or dialog)
    const f = document.getElementById('findbar'), s = document.getElementById('secondaryToolbar');
    return !!((f && !f.classList.contains('hidden')) || (s && !s.classList.contains('hidden')) || document.querySelector('dialog[open]'));
  };
  addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !busy()) say('esc');
    else if ((e.metaKey || (e.ctrlKey && !/Mac/.test(navigator.platform))) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'w') { e.preventDefault(); say('close'); }
    else if ((e.metaKey || e.ctrlKey) && 'os'.includes(e.key.toLowerCase())) { e.preventDefault(); e.stopImmediatePropagation(); }
    else say('act');
  }, true);
  let at = 0; const act = () => { if (Date.now() - at > 500) { at = Date.now(); say('act'); } };
  for (const n of ['wheel', 'scroll', 'pointerdown']) addEventListener(n, act, { capture: true, passive: true });
})();
