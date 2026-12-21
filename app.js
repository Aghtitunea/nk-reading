/* Reading Lens, Phase 0 spike: live camera -> OCR -> merged lines -> calm reflowed text. */
(function () {
  'use strict';
  const $ = id => document.getElementById(id);
  const store = {
    get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* storage may be unavailable */ } },
  };

  // ---------- settings ----------
  const S = Object.assign({ size: 22, lh: 1.6, spacing: 'wide', bg: '#ffffff', font: 'dys', lang: 'ces' }, store.get('rl.settings', {}));
  const SPACING = { normal: ['0em', '0em'], wide: ['.06em', '.12em'], xwide: ['.12em', '.22em'] };
  const FONTS = {
    dys: "'OpenDyslexic','Atkinson Hyperlegible','Comic Sans MS',system-ui,sans-serif",
    sys: "system-ui,-apple-system,'Segoe UI',sans-serif",
    serif: "Georgia,'Times New Roman',serif",
  };
  function applySettings() {
    const r = document.documentElement.style;
    r.setProperty('--size', S.size + 'px');
    r.setProperty('--lh', S.lh);
    r.setProperty('--ls', SPACING[S.spacing][0]);
    r.setProperty('--ws', SPACING[S.spacing][1]);
    r.setProperty('--paper', S.bg);
    r.setProperty('--reader-font', FONTS[S.font]);
    $('lang').value = S.lang; $('font').value = S.font; $('spacing').value = S.spacing;
    $('lh').value = S.lh; $('bg').value = S.bg;
    store.set('rl.settings', S);
  }

  // ---------- book state ----------
  const saved = store.get('rl.book', { doc: [], manual: null });
  const merger = new RL.Merger({ doc: saved.doc, need: 3 });
  let manual = saved.manual;
  let curId = null;
  let saveTimer = 0;
  function persist() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      store.set('rl.book', { doc: merger.doc.map(e => ({ id: e.id, text: e.text, n: e.n, conf: e.conf, x0: e.x0, h: e.h })), manual });
    }, 600);
  }

  // ---------- reader pane ----------
  const reader = $('reader'), textPane = $('text');
  const spans = new Map();
  function renderReader() {
    const paras = RL.reflow(merger.doc);
    reader.textContent = '';
    spans.clear();
    if (!paras.length) {
      const p = document.createElement('p'); p.id = 'hint';
      p.textContent = 'Your text will appear here as the page is read. Tap a line to set a bookmark.';
      reader.appendChild(p); return;
    }
    for (const para of paras) {
      const p = document.createElement('p');
      para.forEach((seg, k) => {
        if (k > 0 && !para[k - 1].glue) p.appendChild(document.createTextNode(' '));
        const s = document.createElement('span');
        s.className = 'l'; s.dataset.id = seg.id; s.textContent = seg.text;
        spans.set(seg.id, s); p.appendChild(s);
      });
      reader.appendChild(p);
    }
    markLines();
  }
  function markLines() {
    spans.forEach((s, id) => {
      s.classList.toggle('cur', id === curId);
      s.classList.toggle('bm', id === manual);
    });
  }
  function scrollToId(id, force) {
    const s = spans.get(id); if (!s) return;
    const pr = textPane.getBoundingClientRect(), sr = s.getBoundingClientRect();
    if (force || sr.bottom > pr.bottom - 40 || sr.top < pr.top + 20) {
      textPane.scrollTop += sr.top - pr.top - pr.height * 0.4;
    }
  }
  reader.addEventListener('click', e => {
    const s = e.target.closest('.l'); if (!s) return;
    const id = Number(s.dataset.id);
    manual = manual === id ? null : id;
    markLines(); persist();
  });

  // ---------- chip and sheet ----------
  const chipEl = $('chip');
  let chipHold = 0;
  function chip(t, holdMs) {
    if (Date.now() < chipHold && !holdMs) return;
    chipEl.textContent = t;
    if (holdMs) chipHold = Date.now() + holdMs;
  }
  $('smaller').onclick = () => { S.size = Math.max(14, S.size - 2); applySettings(); };
  $('bigger').onclick = () => { S.size = Math.min(48, S.size + 2); applySettings(); };
  $('gear').onclick = () => { $('info').textContent = merger.doc.length + ' confirmed lines saved on this device.'; $('sheet').hidden = false; };
  $('close').onclick = () => { $('sheet').hidden = true; };
  $('font').onchange = e => { S.font = e.target.value; applySettings(); };
  $('spacing').onchange = e => { S.spacing = e.target.value; applySettings(); };
  $('lh').oninput = e => { S.lh = Number(e.target.value); applySettings(); };
  $('bg').onchange = e => { S.bg = e.target.value; applySettings(); };
  $('lang').onchange = async e => { S.lang = e.target.value; applySettings(); await ensureWorker(true); };
  $('toBm').onclick = () => {
    const id = manual != null ? manual : curId;
    if (id != null) scrollToId(id, true); else chip('No bookmark yet', 2000);
  };
  $('copy').onclick = async () => {
    const txt = RL.reflow(merger.doc).map(p => p.map((s, k) => s.text + (s.glue ? '' : ' ')).join('').trim()).join('\n\n');
    try { await navigator.clipboard.writeText(txt); $('info').textContent = 'Copied.'; }
    catch (e) { $('info').textContent = 'Copy is blocked here; select the text on screen instead.'; }
  };
  let clearArmed = false;
  $('clear').onclick = () => {
    if (!clearArmed) { clearArmed = true; $('clear').textContent = 'Tap again to delete'; setTimeout(() => { clearArmed = false; $('clear').textContent = 'Clear saved book'; }, 3000); return; }
    merger.doc.length = 0; merger.pending.length = 0; manual = null; curId = null;
    renderReader(); persist(); clearArmed = false; $('clear').textContent = 'Clear saved book'; $('info').textContent = 'Cleared.';
  };

  // ---------- OCR worker ----------
  const base = new URL('.', location.href).href;
  let worker = null, workerLang = null, workerBusy = null;
  // Language data ships as base64 in lang/<code>.js and is fed to the worker by vendor/worker-wrap.js.
  async function ensureWorker(force) {
    if (worker && workerLang === S.lang && !force) return worker;
    if (workerBusy) return workerBusy;
    workerBusy = (async () => {
      if (worker) { try { await worker.terminate(); } catch (e) { /* ignore */ } worker = null; }
      chip('Loading OCR…', 1);
      worker = await Tesseract.createWorker(S.lang, 1, {
        workerPath: base + 'vendor/worker-wrap.js',
        corePath: base + 'vendor/core/',
        langPath: base + 'lang/',
        workerBlobURL: false,
        gzip: true,
        logger: m => { if (m && m.status && m.progress != null && m.progress < 1) chip('Loading OCR… ' + Math.round(m.progress * 100) + '%', 1); },
      });
      workerLang = S.lang; chipHold = 0;
      return worker;
    })();
    try { return await workerBusy; } finally { workerBusy = null; }
  }
  async function recognizeLines(canvas) {
    const w = await ensureWorker();
    const { data } = await w.recognize(canvas, {}, { blocks: true });
    let ls = data.lines;
    if (!ls && data.blocks) ls = data.blocks.flatMap(b => b.paragraphs.flatMap(p => p.lines));
    return (ls || []).map(l => ({
      text: l.text.replace(/\s+/g, ' ').trim(), conf: l.confidence,
      x0: l.bbox.x0, y0: l.bbox.y0, x1: l.bbox.x1, y1: l.bbox.y1,
    }));
  }

  // ---------- overlay ----------
  const ov = $('ov'), octx = ov.getContext('2d');
  function sizeOverlay() {
    const d = window.devicePixelRatio || 1;
    ov.width = ov.clientWidth * d; ov.height = ov.clientHeight * d;
  }
  window.addEventListener('resize', sizeOverlay); sizeOverlay();
  function drawOverlay(visible, k, sw, sh) {
    const d = window.devicePixelRatio || 1, W = ov.width, H = ov.height;
    octx.clearRect(0, 0, W, H);
    if (!sw) return;
    const s = Math.max(W / sw, H / sh), ox = (W - sw * s) / 2, oy = (H - sh * s) / 2;
    octx.lineWidth = 1.5 * d;
    for (const v of visible) {
      const b = v.box, cur = v.entry.id === curId;
      octx.strokeStyle = cur ? 'rgba(47,98,201,.95)' : 'rgba(47,98,201,.35)';
      octx.strokeRect(b.x0 / k * s + ox, b.y0 / k * s + oy, (b.x1 - b.x0) / k * s, (b.y1 - b.y0) / k * s);
    }
  }

  // ---------- applying results ----------
  let resumed = false;
  function handle(lines, k, sw, sh) {
    const r = merger.push(lines);
    drawOverlay(r.visible, k, sw, sh);
    if (r.furthest >= 0) {
      const e = merger.doc[r.furthest];
      const changed = e.id !== curId;
      curId = e.id;
      if (r.added.length) { renderReader(); } else if (changed) { markLines(); }
      if (changed || r.added.length) scrollToId(curId, !resumed);
      if (!resumed && saved.doc.length && !r.added.length) {
        resumed = true; chip('You are at line ' + (r.furthest + 1) + ' of ' + merger.doc.length, 4000);
      } else if (r.added.length) { resumed = true; }
      persist();
    }
    chip(r.visible.length || r.added.length ? 'Reading · ' + merger.doc.length + ' lines'
      : (lastBright > 0.6 ? 'Searching… (glare or too bright?)' : 'Searching…'));
  }

  // ---------- live camera ----------
  const video = $('video'), photo = $('photo');
  const oc = document.createElement('canvas'), octx2 = oc.getContext('2d', { willReadFrequently: true });
  const sm = document.createElement('canvas'); sm.width = 48; sm.height = 36;
  const sctx = sm.getContext('2d', { willReadFrequently: true });
  let stream = null, running = false, prevGray = null, lastBright = 0;

  function quality() {
    sctx.drawImage(video, 0, 0, 48, 36);
    const px = sctx.getImageData(0, 0, 48, 36).data, g = new Uint8Array(48 * 36);
    let bright = 0;
    for (let i = 0; i < g.length; i++) { g[i] = (px[i * 4] + px[i * 4 + 1] + px[i * 4 + 2]) / 3; if (g[i] > 245) bright++; }
    let diff = 0;
    if (prevGray) { for (let i = 0; i < g.length; i++) diff += Math.abs(g[i] - prevGray[i]); diff /= g.length; }
    prevGray = g;
    lastBright = bright / g.length;
    return diff > 9 ? 'shaky' : 'ok';
  }

  async function tick() {
    if (!running) return;
    try {
      const vw = video.videoWidth, vh = video.videoHeight;
      if (vw) {
        const q = quality();
        if (q === 'shaky') chip('Hold steady');
        else {
          const k = Math.min(1, 1280 / vw);
          oc.width = Math.round(vw * k); oc.height = Math.round(vh * k);
          octx2.drawImage(video, 0, 0, oc.width, oc.height);
          handle(await recognizeLines(oc), k, vw, vh);
        }
      }
    } catch (e) { chip('OCR problem: ' + (e && e.message ? e.message : e), 4000); }
    setTimeout(tick, 120);
  }

  async function startCamera() {
    $('empty').hidden = true;
    photo.hidden = true;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 } }, audio: false });
      video.srcObject = stream; video.hidden = false; await video.play();
      running = true; prevGray = null; $('toggle').textContent = 'Pause';
      ensureWorker().then(() => tick()).catch(err => chip('Could not load OCR: ' + err.message, 6000));
    } catch (e) {
      running = false; $('toggle').textContent = 'Start';
      $('empty').hidden = false;
      $('emptyMsg').textContent = 'The live camera is not available here (blocked or not permitted). You can still read page by page with photos. Open this app on its own HTTPS address to use the live view.';
      chip('Live camera unavailable; use Photo', 6000);
    }
  }
  function stopCamera() {
    running = false; $('toggle').textContent = 'Start';
    if (stream) { stream.getTracks().forEach(t => t.stop()); stream = null; }
    video.hidden = true; octx.clearRect(0, 0, ov.width, ov.height);
    $('empty').hidden = false; chip('Paused');
  }
  $('startBtn').onclick = startCamera;
  $('toggle').onclick = () => (running ? stopCamera() : startCamera());

  // ---------- photo mode (one page per photo) ----------
  async function onPhoto(ev) {
    const f = ev.target.files && ev.target.files[0]; ev.target.value = '';
    if (!f) return;
    running = false; $('toggle').textContent = 'Start';
    if (stream) { stream.getTracks().forEach(t => t.stop()); stream = null; }
    video.hidden = true; $('empty').hidden = true;
    try {
      chip('Reading photo…', 1);
      const bmp = await createImageBitmap(f);
      const k = Math.min(1, 1800 / bmp.width);
      oc.width = Math.round(bmp.width * k); oc.height = Math.round(bmp.height * k);
      octx2.drawImage(bmp, 0, 0, oc.width, oc.height);
      photo.src = oc.toDataURL('image/jpeg', 0.7); photo.hidden = false;
      const lines = await recognizeLines(oc);
      merger.need = 1;                      // a single photo is one look: confirm at once
      const before = merger.doc.length;
      handle(lines, k, bmp.width, bmp.height);
      merger.need = 3; chipHold = 0;
      chip('Photo read · ' + (merger.doc.length - before) + ' new lines', 4000);
    } catch (e) {
      merger.need = 3; chip('Could not read photo: ' + (e && e.message ? e.message : e), 6000);
    }
  }
  $('file').onchange = onPhoto; $('file2').onchange = onPhoto;

  // ---------- boot ----------
  applySettings();
  renderReader();
  if (merger.doc.length) chip('Saved text: ' + merger.doc.length + ' lines. Show the page to continue.');
})();
