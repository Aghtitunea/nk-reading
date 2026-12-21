/* NK_Reading: live camera -> OCR inside a visible frame -> merged lines -> calm reflowed text. */
(function () {
  'use strict';
  const $ = id => document.getElementById(id);
  const store = {
    get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* storage may be unavailable */ } },
  };
  // Optional extras that only exist when the page runs as a Claude artifact; everything works without them.
  const useCap = name => {
    try { return self.claude && self.claude.use ? Promise.resolve(self.claude.use(name)).catch(() => null) : Promise.resolve(null); }
    catch (e) { return Promise.resolve(null); }
  };
  const reduceMotion = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;
  const LANGS = {
    ces: { two: 'cs', tag: 'cs-CZ', name: 'Czech', sample: 'Ukázka textu. Takto bude vypadat vaše kniha, když změníte písmo, velikost nebo mezery. Slova mají mít dost místa, aby se neslévala.' },
    eng: { two: 'en', tag: 'en-GB', name: 'English', sample: 'Sample text. This is how your book will look when you change the font, size or spacing. Words need enough room so they do not run together.' },
    fra: { two: 'fr', tag: 'fr-FR', name: 'French', sample: 'Exemple de texte. Voici l\u2019aspect de votre livre lorsque vous changez la police, la taille ou l\u2019espacement des mots.' },
  };

  // ---------- settings ----------
  const S = Object.assign({ size: 22, lh: 1.6, spacing: 'wide', bg: '#ffffff', font: 'dys', lang: 'ces', follow: false, rate: 1, tidy: true },
    store.get('rl.settings', {}));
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
    $('lh').value = S.lh; $('bg').value = S.bg; $('size').value = S.size;
    $('follow').checked = !!S.follow; $('rate').value = S.rate; $('tidyOn').checked = !!S.tidy;
    store.set('rl.settings', S);
  }

  // ---------- book state ----------
  const saved = store.get('rl.book', { doc: [], manual: null, pos: null });
  const merger = new RL.Merger({ doc: saved.doc, need: 3 });
  let manual = saved.manual, pos = saved.pos || null;
  let curId = null, curSet = new Set();
  let running = false, lastBright = 0;
  const tidyMap = store.get('rl.tidy', {});
  let saveTimer = 0;
  function persist() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      store.set('rl.book', {
        doc: merger.doc.map(e => ({ id: e.id, text: e.text, n: e.n, conf: e.conf, wh: e.wh, ind: e.ind, page: e.page })),
        manual, pos,
      });
    }, 600);
  }

  // ---------- reader pane ----------
  const reader = $('reader'), textPane = $('text');
  const spans = new Map();      // line id -> element
  let lineEls = [];             // [{el, ids}]
  let paraEls = [];             // [{el, ids, text}]
  let sayIdx = -1, newSince = 0, lastUserTouch = 0;

  function firstVisible() {
    const top = textPane.getBoundingClientRect().top + 4;
    for (const L of lineEls) {
      const r = L.el.getBoundingClientRect();
      if (r.bottom > top) return { L, off: r.top - top };
    }
    return null;
  }
  function paraDisplayText(b) {
    const raw = RL.paraText(b), t = S.tidy ? tidyMap[RL.hash(raw)] : null;
    return { raw, text: t || raw, tidy: !!t };
  }
  function renderReader() {
    const anchor = firstVisible();
    const blocks = RL.reflow(merger.doc);
    const frag = document.createDocumentFragment();
    spans.clear(); lineEls = []; paraEls = [];
    if (!blocks.length) {
      const h = document.createElement('p'); h.id = 'hint';
      h.textContent = 'Your text will appear here as the page is read. Tap a line to set a bookmark.';
      const s = document.createElement('p'); s.id = 'sample'; s.textContent = LANGS[S.lang].sample;
      const l = document.createElement('p'); l.id = 'sampleLabel'; l.textContent = 'Sample text, so you can see your settings.';
      frag.append(h, s, l);
    }
    for (const b of blocks) {
      if (b.page != null) {
        const d = document.createElement('div'); d.className = 'pg'; d.textContent = String(b.page);
        d.setAttribute('role', 'separator'); d.setAttribute('aria-label', 'Page ' + b.page);
        frag.appendChild(d); continue;
      }
      const p = document.createElement('p');
      const ids = b.segs.map(s => s.id);
      const info = paraDisplayText(b);
      if (info.tidy) {
        const s = document.createElement('span');
        s.className = 'l'; s.dataset.id = ids[0]; s.textContent = info.text;
        ids.forEach(i => spans.set(i, s)); lineEls.push({ el: s, ids }); p.appendChild(s);
      } else {
        b.segs.forEach((seg, k) => {
          if (k > 0 && !b.segs[k - 1].glue) p.appendChild(document.createTextNode(' '));
          const s = document.createElement('span');
          s.className = 'l'; s.dataset.id = seg.id; s.textContent = seg.text;
          spans.set(seg.id, s); lineEls.push({ el: s, ids: [seg.id] }); p.appendChild(s);
        });
      }
      paraEls.push({ el: p, ids, text: info.text });
      frag.appendChild(p);
    }
    reader.replaceChildren(frag);
    if (anchor) {                       // keep what the person is reading exactly where it was
      const el = spans.get(anchor.L.ids[0]);
      if (el) textPane.scrollTop += el.getBoundingClientRect().top - (textPane.getBoundingClientRect().top + 4) - anchor.off;
    }
    markLines(); updateLatest(); updateMeta();
  }
  function markLines() {
    for (const L of lineEls) {
      L.el.classList.toggle('cur', L.ids.some(i => curSet.has(i)));
      L.el.classList.toggle('bm', manual != null && L.ids.includes(manual));
    }
    paraEls.forEach((P, i) => P.el.classList.toggle('say', i === sayIdx));
  }
  function scrollToEl(el, frac) {
    const pr = textPane.getBoundingClientRect(), r = el.getBoundingClientRect();
    textPane.scrollTo({ top: textPane.scrollTop + (r.top - pr.top) - pr.height * frac, behavior: reduceMotion ? 'auto' : 'smooth' });
  }
  function scrollToId(id) { const el = spans.get(id); if (el) scrollToEl(el, 0.3); }

  reader.addEventListener('click', e => {
    const s = e.target.closest('.l'); if (!s) return;
    const id = Number(s.dataset.id);
    manual = manual === id ? null : id;
    markLines(); persist();
  });
  ['touchstart', 'wheel', 'pointerdown', 'keydown'].forEach(ev =>
    textPane.addEventListener(ev, () => { lastUserTouch = Date.now(); }, { passive: true }));
  let posTimer = 0;
  textPane.addEventListener('scroll', () => {
    updateLatest();
    clearTimeout(posTimer);
    posTimer = setTimeout(() => { const a = firstVisible(); if (a) { pos = a.L.ids[0]; persist(); } }, 500);
  }, { passive: true });

  // "Scan position" button: shown only when the line being scanned is out of view; the text never jumps by itself.
  function updateLatest() {
    const el = curId != null ? spans.get(curId) : null;
    let dir = 0;
    if (el) {
      const pr = textPane.getBoundingClientRect(), r = el.getBoundingClientRect();
      if (r.bottom < pr.top + 10) dir = -1; else if (r.top > pr.bottom - 10) dir = 1;
    }
    if (!dir) newSince = 0;
    const b = $('latest');
    b.hidden = !(dir && (running || newSince > 0));
    b.textContent = (dir < 0 ? '\u2191 ' : '\u2193 ') + 'Scan position' + (newSince ? ' \u00b7 ' + newSince + ' new' : '');
  }
  $('latest').onclick = () => { if (curId != null) scrollToId(curId); };

  // ---------- status ----------
  const chipEl = $('chip');
  let chipHold = 0;
  function chip(t, holdMs) {
    if (Date.now() < chipHold && !holdMs) return;
    chipEl.textContent = t;
    if (holdMs) chipHold = Date.now() + holdMs;
  }
  let lastEvent = '', lastEventAt = 0, framePage = null, lastPage = null;
  function note(msg) { lastEvent = msg; lastEventAt = Date.now(); updateMeta(); }
  function updateMeta() {
    const lines = merger.doc.filter(e => e.page == null).length;
    const pg = new Set(merger.doc.filter(e => e.page != null).map(e => e.page)).size;
    const where = framePage != null ? 'Page ' + framePage + ' in view'
      : (lastPage != null ? 'Last page seen: ' + lastPage : 'No page number seen yet');
    $('metaPage').textContent = where + ' \u00b7 ' + lines + ' lines' + (pg ? ' \u00b7 ' + pg + ' pages' : '');
    $('metaMsg').textContent = Date.now() - lastEventAt < 6000 ? lastEvent : '';
  }
  setInterval(updateMeta, 2000);

  // ---------- settings sheet ----------
  const sheetOpen = () => !$('sheet').hidden;
  function setSheet(open) {
    $('sheet').hidden = !open;
    $('app').classList.toggle('settings', open);
    if (open) {
      const pgs = [...new Set(merger.doc.filter(e => e.page != null).map(e => e.page))].sort((a, b) => a - b);
      $('info').textContent = merger.doc.filter(e => e.page == null).length + ' lines saved on this device' +
        (pgs.length ? '; page numbers found: ' + pgs.join(', ') : '; no page numbers found yet') + '.';
      if (running) chip('Scanning is paused while settings are open', 1);
    } else { chipHold = 0; sizeOverlay(); }
  }
  $('gear').onclick = () => setSheet(!sheetOpen());
  $('close').onclick = () => setSheet(false);
  $('smaller').onclick = () => { S.size = Math.max(14, S.size - 2); applySettings(); };
  $('bigger').onclick = () => { S.size = Math.min(48, S.size + 2); applySettings(); };
  $('size').oninput = e => { S.size = Number(e.target.value); applySettings(); };
  $('font').onchange = e => { S.font = e.target.value; applySettings(); };
  $('spacing').onchange = e => { S.spacing = e.target.value; applySettings(); };
  $('lh').oninput = e => { S.lh = Number(e.target.value); applySettings(); };
  $('bg').onchange = e => { S.bg = e.target.value; applySettings(); };
  $('follow').onchange = e => { S.follow = e.target.checked; applySettings(); };
  $('rate').oninput = e => { S.rate = Number(e.target.value); applySettings(); };
  $('tidyOn').onchange = e => { S.tidy = e.target.checked; applySettings(); renderReader(); };
  $('lang').onchange = async e => {
    S.lang = e.target.value; applySettings(); stopReading();
    if (!merger.doc.length) renderReader();
    ensureWorker(true).catch(err => chip('Could not load OCR: ' + err.message, 6000));
  };
  $('toBm').onclick = () => {
    const id = manual != null ? manual : curId;
    if (id != null) scrollToId(id); else chip('No bookmark yet. Tap a line to set one.', 2500);
  };
  function fullText() {
    return RL.reflow(merger.doc).map(b => b.page != null ? '\u2014 ' + b.page + ' \u2014' : paraDisplayText(b).text).join('\n\n');
  }
  $('copy').onclick = async () => {
    try { await navigator.clipboard.writeText(fullText()); $('info').textContent = 'Copied.'; }
    catch (e) { $('info').textContent = 'Copy is blocked here; select the text on screen instead.'; }
  };
  let clearArmed = false;
  $('clear').onclick = () => {
    if (!clearArmed) { clearArmed = true; $('clear').textContent = 'Tap again to delete'; setTimeout(() => { clearArmed = false; $('clear').textContent = 'Clear saved book'; }, 3000); return; }
    stopReading();
    merger.doc.length = 0; merger.pending.length = 0; manual = null; curId = null; pos = null; curSet = new Set();
    Object.keys(tidyMap).forEach(k => delete tidyMap[k]); store.set('rl.tidy', tidyMap);
    framePage = lastPage = null;
    renderReader(); persist(); clearArmed = false; $('clear').textContent = 'Clear saved book'; $('info').textContent = 'Cleared.';
  };

  // ---------- AI tidy (only when running as a Claude artifact) ----------
  let sampleFn = null;
  useCap('sample').then(s => { sampleFn = s; $('tidyRow').hidden = !s; $('tidyBtnRow').hidden = !s; });
  $('tidyBtn').onclick = async () => {
    if (!sampleFn) return;
    const paras = RL.reflow(merger.doc).filter(b => b.segs).map(RL.paraText);
    const todo = [...new Set(paras.filter(t => t.length > 20 && !tidyMap[RL.hash(t)]))];
    if (!todo.length) { $('info').textContent = 'Everything is already tidied.'; return; }
    const btn = $('tidyBtn'); btn.disabled = true;
    let done = 0;
    try {
      const batches = []; let cur = [], len = 0;
      for (const t of todo) { if (len + t.length > 4500 && cur.length) { batches.push(cur); cur = []; len = 0; } cur.push(t); len += t.length; }
      if (cur.length) batches.push(cur);
      for (let b = 0; b < batches.length; b++) {
        $('info').textContent = 'Tidying ' + (b + 1) + ' of ' + batches.length + '\u2026';
        const batch = batches[b];
        const prompt = 'You clean up OCR text from a phone-camera scan of a printed book. The book language is ' + LANGS[S.lang].name + '.\n' +
          'The JSON array below holds ' + batch.length + ' paragraphs. For each one: rejoin words that were split by line wrapping, fix obvious OCR character errors ' +
          '(for example rn/m, l/I/1, 0/O, wrong or missing diacritics), and fix spacing and punctuation. Keep the original wording, order and meaning. ' +
          'Do not translate, summarise, add or remove sentences. If a paragraph is cut off at its start or end, leave it cut off and do not invent the missing words.\n' +
          'Return ONLY a JSON array of exactly ' + batch.length + ' strings, in the same order.\n\n' + JSON.stringify(batch);
        const out = await sampleFn.json(prompt, { modelTier: 'default' });
        if (!Array.isArray(out) || out.length !== batch.length) throw new Error('Unexpected answer from Claude');
        out.forEach((t, i) => {
          if (typeof t !== 'string') return;
          if (RL.sim(RL.norm(batch[i]), RL.norm(t)) >= 0.6) { tidyMap[RL.hash(batch[i])] = t.trim(); done++; }
        });
      }
      const live = new Set(paras.map(RL.hash));
      Object.keys(tidyMap).forEach(k => { if (!live.has(k)) delete tidyMap[k]; });
      store.set('rl.tidy', tidyMap);
      S.tidy = true; applySettings(); renderReader();
      $('info').textContent = 'Tidied ' + done + ' paragraph' + (done === 1 ? '' : 's') + '. New text you scan later stays as read until you tidy again.';
    } catch (e) {
      $('info').textContent = e && e.code === 'not_granted' ? 'AI tidy is not allowed here.'
        : e && e.code === 'rate_limited' ? 'Too many requests, try again in a minute.'
        : 'Could not tidy: ' + (e && e.message ? e.message : e);
    } finally { btn.disabled = false; }
  };

  // ---------- read aloud ----------
  const synth = 'speechSynthesis' in window ? window.speechSynthesis : null;
  let voices = [], claudeTTS = null, reading = null;
  if (synth) { voices = synth.getVoices(); synth.onvoiceschanged = () => { voices = synth.getVoices(); }; }
  useCap('tts').then(t => { claudeTTS = t; });
  function pickVoice(two) {
    const m = voices.filter(v => v.lang && v.lang.toLowerCase().replace('_', '-').split('-')[0] === two);
    return m.find(v => v.localService) || m[0] || null;
  }
  function chunkText(t, max) {
    const sents = t.match(/[^.!?\u2026]+(?:[.!?\u2026]+["\u201d\u00bb')\]]*|$)\s*/g) || [t];
    const out = []; let cur = '';
    for (const s of sents) { if ((cur + s).length > max && cur) { out.push(cur.trim()); cur = ''; } cur += s; }
    if (cur.trim()) out.push(cur.trim());
    return out.flatMap(c => (c.length > max * 1.5 ? (c.match(new RegExp('.{1,' + max + '}(\\s|$)', 'g')) || [c]) : [c]));
  }
  function deviceSpeak(chunk, voice, L) {
    return new Promise(res => {
      const u = new SpeechSynthesisUtterance(chunk);
      u.lang = voice.lang || L.tag; u.voice = voice; u.rate = S.rate;
      u.onend = u.onerror = () => res();
      synth.speak(u);
    });
  }
  async function speakText(text, token) {
    const L = LANGS[S.lang];
    const voice = synth ? pickVoice(L.two) : null;
    if (voice) {
      for (const c of chunkText(text, 200)) { if (token.stop) return; await deviceSpeak(c, voice, L); }
      return;
    }
    if (claudeTTS) {
      for (const c of chunkText(text, 1500)) {
        if (token.stop) return;
        try { await claudeTTS.speak(c, { language: L.two, rate: Math.min(1.5, Math.max(0.7, S.rate)) }); }
        catch (e) {
          if (e && e.code === 'viewer_stopped') { token.stop = true; return; }
          if (e && e.code === 'rate_limited') { chip('Voice limit reached, try again in a minute', 5000); token.stop = true; return; }
          const err = new Error('voice'); err.code = 'no_voice'; throw err;
        }
      }
      return;
    }
    const err = new Error('no voice'); err.code = 'no_voice'; throw err;
  }
  function setSpeakUI(on) { $('speak').innerHTML = on ? '&#9632; Stop' : '&#9654; Read aloud'; $('speak').classList.toggle('primary', !on); }
  function stopReading() {
    if (reading) reading.stop = true;
    reading = null;
    try { if (synth) synth.cancel(); } catch (e) { /* ignore */ }
    try { if (claudeTTS) claudeTTS.stop(); } catch (e) { /* ignore */ }
    sayIdx = -1; setSpeakUI(false); markLines();
  }
  function readStartIndex() {
    if (manual != null) { const i = paraEls.findIndex(P => P.ids.includes(manual)); if (i >= 0) return i; }
    const top = textPane.getBoundingClientRect().top + 12;
    return Math.max(0, paraEls.findIndex(P => P.el.getBoundingClientRect().bottom > top));
  }
  async function startReading() {
    if (!paraEls.length) { chip('Nothing to read yet', 2500); return; }
    stopReading();
    const token = { stop: false }; reading = token; setSpeakUI(true);
    try {
      for (let i = readStartIndex(); i < paraEls.length && !token.stop; i++) {
        sayIdx = i; markLines();
        const r = paraEls[i].el.getBoundingClientRect(), pr = textPane.getBoundingClientRect();
        if (r.top < pr.top || r.bottom > pr.bottom) scrollToEl(paraEls[i].el, 0.15);
        await speakText(paraEls[i].text, token);
      }
    } catch (e) {
      if (e && e.code === 'no_voice') {
        $('info').textContent = 'No ' + LANGS[S.lang].name + ' voice is available here. Install one in your device settings (text-to-speech / spoken content).';
        chip('No ' + LANGS[S.lang].name + ' voice on this device', 5000);
      }
    }
    if (reading === token) stopReading();
  }
  $('speak').onclick = () => (reading ? stopReading() : startReading());

  // ---------- OCR worker ----------
  const base = new URL('.', location.href).href;
  let worker = null, workerLang = null, workerBusy = null;
  // Language data ships as base64 in lang/<code>.js and is fed to the worker by vendor/worker-wrap.js.
  async function ensureWorker(force) {
    if (worker && workerLang === S.lang && !force) return worker;
    if (workerBusy) return workerBusy;
    workerBusy = (async () => {
      if (worker) { try { await worker.terminate(); } catch (e) { /* ignore */ } worker = null; }
      chip('Loading OCR\u2026', 1);
      worker = await Tesseract.createWorker(S.lang, 1, {
        workerPath: base + 'vendor/worker-wrap.js',
        corePath: base + 'vendor/core/',
        langPath: base + 'lang/',
        workerBlobURL: false,
        gzip: true,
        logger: m => { if (m && m.status && /load|initiali/i.test(m.status) && m.progress != null && m.progress < 1) chip('Loading OCR\u2026 ' + Math.round(m.progress * 100) + '%', 1); },
      });
      workerLang = S.lang; chipHold = 0;
      return worker;
    })();
    try { return await workerBusy; } finally { workerBusy = null; }
  }
  /**
   * OCR one canvas. Words that touch the left or right edge are cut off, so they are dropped and
   * the line is flagged partial; lines touching the top or bottom edge are dropped completely.
   */
  async function recognizeLines(canvas) {
    const w = await ensureWorker();
    const { data } = await w.recognize(canvas, {}, { blocks: true });
    let ls = data.lines;
    if (!ls && data.blocks) ls = data.blocks.flatMap(b => b.paragraphs.flatMap(p => p.lines));
    const W = canvas.width, H = canvas.height, m = Math.max(4, Math.round(W * 0.008));
    const cf = x => (x.confidence == null ? 90 : x.confidence);
    const out = [];
    for (const l of ls || []) {
      let text, conf, x0, x1, y0, y1, partial = false;
      let words = (l.words || []).filter(x => x && x.text && x.text.trim() && x.bbox);
      if (words.length) {
        while (words.length > 1 && cf(words[0]) < 35 && words[0].text.length <= 2) words = words.slice(1);
        while (words.length > 1 && cf(words[words.length - 1]) < 35 && words[words.length - 1].text.length <= 2) words = words.slice(0, -1);
        const leftClip = words[0].bbox.x0 <= m, rightClip = words[words.length - 1].bbox.x1 >= W - m;
        if (leftClip) words = words.slice(1);
        if (rightClip) words = words.slice(0, -1);
        partial = leftClip || rightClip;
        if (!words.length) continue;
        text = words.map(x => x.text).join(' ');
        x0 = Math.min(...words.map(x => x.bbox.x0)); x1 = Math.max(...words.map(x => x.bbox.x1));
        y0 = Math.min(...words.map(x => x.bbox.y0)); y1 = Math.max(...words.map(x => x.bbox.y1));
        conf = words.reduce((a, x) => a + cf(x), 0) / words.length;
      } else {
        text = l.text; conf = l.confidence;
        x0 = l.bbox.x0; x1 = l.bbox.x1; y0 = l.bbox.y0; y1 = l.bbox.y1;
        partial = x0 <= m || x1 >= W - m;
      }
      if (y0 <= m || y1 >= H - m) continue;
      out.push({ text: String(text).replace(/\s+/g, ' ').trim(), conf, x0, y0, x1, y1, partial });
    }
    return out;
  }

  // ---------- overlay: scan frame and boxes ----------
  const FR = { x: 0.05, y: 0.08 };          // inset of the scan frame inside the camera view
  const ov = $('ov'), octx = ov.getContext('2d');
  function sizeOverlay() {
    const d = window.devicePixelRatio || 1;
    ov.width = Math.round(ov.clientWidth * d); ov.height = Math.round(ov.clientHeight * d);
    drawIdle();
  }
  if (window.ResizeObserver) new ResizeObserver(sizeOverlay).observe($('cam')); else window.addEventListener('resize', sizeOverlay);
  function guideRect() { return { x: ov.width * FR.x, y: ov.height * FR.y, w: ov.width * (1 - 2 * FR.x), h: ov.height * (1 - 2 * FR.y) }; }
  function drawGuide() {
    const d = window.devicePixelRatio || 1, W = ov.width, H = ov.height, g = guideRect();
    octx.fillStyle = 'rgba(0,0,0,.32)';
    octx.beginPath(); octx.rect(0, 0, W, H); octx.rect(g.x, g.y, g.w, g.h); octx.fill('evenodd');
    octx.strokeStyle = 'rgba(255,255,255,.95)'; octx.lineWidth = 3 * d; octx.lineCap = 'round';
    const c = 24 * d;
    [[g.x, g.y, 1, 1], [g.x + g.w, g.y, -1, 1], [g.x, g.y + g.h, 1, -1], [g.x + g.w, g.y + g.h, -1, -1]].forEach(([x, y, sx, sy]) => {
      octx.beginPath(); octx.moveTo(x + sx * c, y); octx.lineTo(x, y); octx.lineTo(x, y + sy * c); octx.stroke();
    });
  }
  function drawIdle() {
    octx.clearRect(0, 0, ov.width, ov.height);
    if (running && !$('video').hidden) drawGuide();
  }
  const COL = { known: 'rgba(42,150,90,.95)', fresh: 'rgba(47,98,201,.95)', wait: 'rgba(224,160,0,.95)', cut: 'rgba(138,138,132,.9)' };
  function drawOverlay(r, v) {
    const d = window.devicePixelRatio || 1;
    octx.clearRect(0, 0, ov.width, ov.height);
    if (v.kind === 'live') drawGuide();
    const box = (b, col, dash, thick) => {
      octx.strokeStyle = col; octx.lineWidth = (thick ? 2.5 : 1.8) * d; octx.setLineDash(dash ? [5 * d, 4 * d] : []);
      octx.strokeRect(v.ox + (v.cx + b.x0 / v.k) * v.s, v.oy + (v.cy + b.y0 / v.k) * v.s,
        (b.x1 - b.x0) / v.k * v.s, (b.y1 - b.y0) / v.k * v.s);
    };
    r.skipped.forEach(s => box(s.box, COL.cut, true));
    r.waiting.forEach(w => box(w.box, COL.wait, true));
    r.visible.forEach(x => box(x.box, x.isNew ? COL.fresh : COL.known, false, x.isNew));
    octx.setLineDash([]);
  }

  // ---------- applying results ----------
  function handle(r, view, isPhoto) {
    drawOverlay(r, view);
    curSet = new Set(r.visible.map(v => v.entry.id));
    if (r.furthest >= 0) curId = merger.doc[r.furthest].id;

    const fp = r.pages.length ? r.pages[r.pages.length - 1] : null;
    if (fp != null) {
      if (fp !== framePage) {
        note(r.added.some(e => e.page === fp) ? 'Page ' + fp + ' registered' : 'Page ' + fp + ' already in your text, nothing doubled');
      }
      lastPage = fp;
    }
    framePage = fp;
    if (r.dupes) note('Skipped ' + r.dupes + ' duplicate' + (r.dupes > 1 ? 's' : ''));
    const newLines = r.added.filter(e => e.page == null).length;
    if (newLines) { newSince += newLines; note('Added ' + newLines + ' new line' + (newLines > 1 ? 's' : '')); }
    if (r.added.length) renderReader(); else { markLines(); updateLatest(); updateMeta(); }
    if (r.added.length || r.visible.length) persist();

    if (S.follow && running && curId != null && Date.now() - lastUserTouch > 8000) {
      const el = spans.get(curId);
      if (el) {
        const pr = textPane.getBoundingClientRect(), br = el.getBoundingClientRect();
        if (br.bottom > pr.bottom - 40 || br.top < pr.top + 20) scrollToEl(el, 0.4);
      }
    }
    if (isPhoto) return;
    if (r.visible.length || r.waiting.length) {
      const parts = [];
      if (r.known) parts.push(r.known + ' already known');
      if (newLines) parts.push(newLines + ' new');
      if (r.waiting.length) parts.push(r.waiting.length + ' waiting');
      chip('Reading \u00b7 ' + parts.join(' \u00b7 '));
    } else if (r.skipped.length) {
      chip('Text is cut off at the frame edge. Move the phone back a little.');
    } else {
      chip(lastBright > 0.6 ? 'Searching\u2026 (glare or too bright?)' : 'Searching\u2026');
    }
  }

  // ---------- live camera ----------
  const video = $('video'), photo = $('photo');
  const oc = document.createElement('canvas'), octx2 = oc.getContext('2d', { willReadFrequently: true });
  const sm = document.createElement('canvas'); sm.width = 48; sm.height = 36;
  const sctx = sm.getContext('2d', { willReadFrequently: true });
  let stream = null;

  const wait = ms => new Promise(r => setTimeout(r, ms));
  function grab() {
    sctx.drawImage(video, 0, 0, 48, 36);
    const px = sctx.getImageData(0, 0, 48, 36).data, g = new Uint8Array(48 * 36);
    let bright = 0;
    for (let i = 0; i < g.length; i++) { g[i] = (px[i * 4] + px[i * 4 + 1] + px[i * 4 + 2]) / 3; if (g[i] > 245) bright++; }
    lastBright = bright / g.length;
    return g;
  }
  /** Motion between two tiny frames 150 ms apart, i.e. how much the picture moves right now. */
  async function isShaky() {
    const a = grab(); await wait(150); const b = grab();
    let diff = 0;
    for (let i = 0; i < a.length; i++) diff += Math.abs(a[i] - b[i]);
    return diff / a.length > 10;
  }
  /** Where the visible camera view and the scan frame sit inside the raw video frame. */
  function liveGeom(vw, vh) {
    const W = ov.width, H = ov.height, s = Math.max(W / vw, H / vh);
    const visW = W / s, visH = H / s, vx = (vw - visW) / 2, vy = (vh - visH) / 2;
    const mx = visW * FR.x, my = visH * FR.y;
    return { s, ox: -vx * s, oy: -vy * s, crop: { x: vx + mx, y: vy + my, w: visW - 2 * mx, h: visH - 2 * my } };
  }

  async function tick() {
    if (!running) return;
    try {
      const vw = video.videoWidth, vh = video.videoHeight;
      if (vw && ov.width && !sheetOpen()) {
        if (await isShaky()) chip('Hold steady');
        else {
          const g = liveGeom(vw, vh), c = g.crop;
          const k = Math.min(1, 1400 / c.w);            // OCR sees exactly the area inside the frame
          oc.width = Math.round(c.w * k); oc.height = Math.round(c.h * k);
          octx2.drawImage(video, c.x, c.y, c.w, c.h, 0, 0, oc.width, oc.height);
          const lines = await recognizeLines(oc);
          if (running) handle(merger.push(lines, { allowPartial: false }), { kind: 'live', k, cx: c.x, cy: c.y, s: g.s, ox: g.ox, oy: g.oy });
        }
      }
    } catch (e) { chip('OCR problem: ' + (e && e.message ? e.message : e), 4000); }
    setTimeout(tick, 120);
  }

  async function startCamera() {
    $('empty').hidden = true;
    photo.hidden = true;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } }, audio: false });
      try { await stream.getVideoTracks()[0].applyConstraints({ advanced: [{ focusMode: 'continuous' }] }); } catch (e) { /* not supported */ }
      video.srcObject = stream; video.hidden = false; await video.play();
      running = true; $('toggle').textContent = 'Pause';
      sizeOverlay();
      chip('Only text inside the bright frame is read', 3500);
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
    $('empty').hidden = false; chip('Paused'); updateLatest();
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
      chip('Reading photo\u2026', 1);
      const bmp = await createImageBitmap(f);
      const k = Math.min(1, 1800 / bmp.width);
      oc.width = Math.round(bmp.width * k); oc.height = Math.round(bmp.height * k);
      octx2.drawImage(bmp, 0, 0, oc.width, oc.height);
      photo.src = oc.toDataURL('image/jpeg', 0.7); photo.hidden = false;
      const lines = await recognizeLines(oc);
      merger.need = 1;                      // a single photo is one look: confirm at once
      const before = merger.doc.filter(e => e.page == null).length;
      const r = merger.push(lines, { allowPartial: true });
      merger.need = 3;
      const W = ov.width, H = ov.height, s = Math.min(W / oc.width, H / oc.height);
      handle(r, { kind: 'photo', k: 1, cx: 0, cy: 0, s, ox: (W - oc.width * s) / 2, oy: (H - oc.height * s) / 2 }, true);
      const added = merger.doc.filter(e => e.page == null).length - before;
      note(added ? 'Added ' + added + ' new line' + (added > 1 ? 's' : '') : 'Nothing new: already in your text');
      chip('Photo read \u00b7 ' + added + ' new lines' + (r.known ? ' \u00b7 ' + r.known + ' already known' : ''), 5000);
    } catch (e) {
      merger.need = 3; chip('Could not read photo: ' + (e && e.message ? e.message : e), 6000);
    }
  }
  $('file').onchange = onPhoto; $('file2').onchange = onPhoto;

  // ---------- boot ----------
  applySettings();
  sizeOverlay();
  renderReader();
  if (pos != null) { const el = spans.get(pos); if (el) textPane.scrollTop += el.getBoundingClientRect().top - (textPane.getBoundingClientRect().top + 4); }
  if (merger.doc.length) chip('Saved text: ' + merger.doc.filter(e => e.page == null).length + ' lines. Show the page to continue.');
  window.__rl = { merger, renderReader, S };   // handy for debugging in the console
})();
