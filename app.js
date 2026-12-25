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
  const S = Object.assign({ size: 22, lh: 1.6, spacing: 'wide', bg: '#ffffff', font: 'dys', lang: 'ces', follow: false, rate: 1, tidy: true, autoTidy: true, trLang: 'eng', cvoice: 'buttery', engine: 'claude', mode: 'live', auto: false, filter: true },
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
    $('trLang').value = S.trLang; $('cvoice').value = S.cvoice; $('engine').value = S.engine;
    $('docFilter').checked = S.filter !== false;
    $('follow').checked = !!S.follow; $('autoTidy').checked = S.autoTidy !== false; $('rate').value = S.rate; $('tidyOn').checked = !!S.tidy;
    store.set('rl.settings', S);
  }

  // ---------- book state ----------
  const uuid = () => (self.crypto && crypto.randomUUID ? crypto.randomUUID()
    : 'xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx'.replace(/x/g, () => ((Math.random() * 16) | 0).toString(16)));
  const saved = store.get('rl.book', { doc: [], manual: null, marks: null, pos: null });
  const merger = new RL.Merger({ doc: saved.doc, need: 3, ban: Array.isArray(saved.ban) ? saved.ban : [] });
  let marks = Array.isArray(saved.marks) ? saved.marks.slice() : (saved.manual != null ? [saved.manual] : []);   // bookmarked line ids
  let pos = saved.pos || null;                                  // line at the top of the reader when it was last scrolled
  const meta = Object.assign({ title: '', author: '', uid: '' }, store.get('rl.meta', {}));
  if (!meta.uid) meta.uid = uuid();
  const saveMeta = () => store.set('rl.meta', meta);
  let seenChanged = 0;
  let curId = null, curSet = new Set();
  let running = false, lastBright = 0;
  const tidyMap = store.get('rl.tidy', {});
  const trMap = store.get('rl.trans', {});            // hash(source text) + ':' + language -> translation
  let trMode = 'orig';                                // 'orig' | 'tr'
  const slim = e => ({ id: e.id, text: e.text, n: e.n, conf: e.conf, wh: e.wh, ind: e.ind, page: e.page, edge: e.edge, hh: e.hh, cen: e.cen, gu: e.gu, gd: e.gd, t1: e.t1, nt: e.nt, man: e.man, role: e.role, brk: e.brk });
  let locked = !!saved.locked;                       // recognition off: the text stays exactly as it is
  let coverUrl = store.get('rl.cover', '');           // data: URL of the cropped cover (2:3)
  let saveTimer = 0;
  function persist() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      store.set('rl.book', {
        doc: merger.doc.map(slim),
        marks, pos, locked, ban: merger.ban,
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
  const trKey = (src, lang) => RL.hash(src) + ':' + lang;
  function paraDisplayText(b) {
    const raw = RL.paraText(b), t = S.tidy ? tidyMap[RL.hash(raw)] : null;
    const src = t || raw;
    const tr = trMode === 'tr' && S.trLang !== S.lang ? trMap[trKey(src, S.trLang)] : null;
    return { raw, src, text: tr || src, tidy: !!t, tr: !!tr, lang: tr ? S.trLang : S.lang };
  }
  function renderReader() {
    const anchor = firstVisible();
    const blocks = RL.reflow(merger.doc);
    const frag = document.createDocumentFragment();
    spans.clear(); lineEls = []; paraEls = [];
    if (!blocks.length) {
      const h = document.createElement('p'); h.id = 'hint';
      h.textContent = 'Your text will appear here as the page is read. Tap a line for its menu: read from here, bookmark, page number, heading, edit.';
      const s = document.createElement('p'); s.id = 'sample'; s.textContent = LANGS[S.lang].sample;
      const l = document.createElement('p'); l.id = 'sampleLabel'; l.textContent = 'Sample text, so you can see your settings.';
      frag.append(h, s, l);
    }
    for (const b of blocks) {
      if (b.run) {                                   // a running header is not part of the text: shown small and quiet, never read or exported
        const d = document.createElement('div'); d.className = 'rh'; d.dataset.id = b.id; d.textContent = b.text; d.setAttribute('role', 'note');
        frag.appendChild(d); continue;
      }
      if (b.page != null) {
        const d = document.createElement('div'); d.className = 'pg'; d.dataset.id = b.id;
        d.textContent = b.edge === 'top' ? 'page ' + b.page : 'end of page ' + b.page;
        d.setAttribute('role', 'separator'); d.setAttribute('aria-label', 'Page ' + b.page);
        frag.appendChild(d); continue;
      }
      const p = document.createElement(b.head ? 'h2' : 'p');
      if (b.head) p.className = 'hd';
      const ids = b.segs.map(s => s.id);
      const info = paraDisplayText(b);
      if (info.tidy || info.tr) {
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
      if (info.tr) { if (!b.head) p.classList.add('tr'); } else if (trMode === 'tr' && S.trLang !== S.lang && info.src.length > 2) p.classList.add('untr');
      paraEls.push({ el: p, ids, text: info.text, lang: info.lang, head: !!b.head });
      frag.appendChild(p);
    }
    reader.replaceChildren(frag);
    if (anchor) {                       // keep what the person is reading exactly where it was
      const el = spans.get(anchor.L.ids[0]);
      if (el) textPane.scrollTop += el.getBoundingClientRect().top - (textPane.getBoundingClientRect().top + 4) - anchor.off;
    }
    markLines(); updateLatest(); updateMeta(); updateTrUI();
  }
  function markLines() {
    for (const L of lineEls) {
      L.el.classList.toggle('cur', L.ids.some(i => curSet.has(i)));
      L.el.classList.toggle('bm', L.ids.some(i => marks.includes(i)));
    }
    paraEls.forEach((P, i) => P.el.classList.toggle('say', i === sayIdx));
  }
  function scrollToEl(el, frac) {
    const pr = textPane.getBoundingClientRect(), r = el.getBoundingClientRect();
    textPane.scrollTo({ top: textPane.scrollTop + (r.top - pr.top) - pr.height * frac, behavior: reduceMotion ? 'auto' : 'smooth' });
  }
  function scrollToId(id) { const el = spans.get(id); if (el) scrollToEl(el, 0.3); }

  // ---------- tap menu: read, bookmark, page number, heading, edit ... ----------
  let menuFor = null;
  const hideMenu = () => { $('pmenu').hidden = true; menuFor = null; };
  function toggleMark(group) {
    const had = group.filter(i => marks.includes(i));
    marks = marks.filter(i => !group.includes(i));
    if (!had.length) marks.push(group[0]);
    markLines(); persist(); chip(had.length ? 'Bookmark removed' : 'Bookmark added \u00b7 see \u2691 in the bar', 1800);
  }
  const lineText = id => { const e = merger.doc[docIndex(id)]; return e ? e.text : ''; };
  /** A small dialog near the top of the screen (a keyboard cannot cover it). */
  function dialog(title, body, o) {
    $('dlgTitle').textContent = title;
    const b = $('dlgBody'); b.replaceChildren(body);
    $('dlgOk').textContent = o.ok || 'Save'; $('dlgOk').hidden = !o.onOk; $('dlgOk').classList.toggle('danger', !!o.danger);
    $('dlgAlt').hidden = !o.alt; $('dlgAlt').textContent = o.alt || '';
    const close = () => { $('dlg').hidden = true; };
    $('dlgOk').onclick = () => { if (o.onOk() !== false) close(); };
    $('dlgAlt').onclick = () => { if (o.onAlt && o.onAlt() !== false) close(); };
    $('dlgNo').onclick = close; $('dlg').onclick = ev => { if (ev.target === $('dlg')) close(); };
    $('dlg').hidden = false;
    const f = b.querySelector('textarea,input'); if (f) setTimeout(() => f.focus(), 50);
  }
  const mk = (tag, props, kids) => { const n = document.createElement(tag); Object.assign(n, props || {}); (kids || []).forEach(k => n.append(k)); return n; };
  const after = () => { renderReader(); persist(); };

  reader.addEventListener('click', e => {
    const s = e.target.closest('.l, .rh, .pg'); if (!s) { hideMenu(); return; }
    if (menuFor && menuFor.el === s) { hideMenu(); return; }
    const id = Number(s.dataset.id);
    let f;
    if (s.classList.contains('pg')) f = { el: s, kind: 'pg', id, group: [id], para: -1 };
    else if (s.classList.contains('rh')) f = { el: s, kind: 'run', id, group: [id], para: -1 };
    else {
      const owner = lineEls.find(L => L.el === s);               // a tidied or translated paragraph is one tappable unit
      const pi = paraEls.findIndex(P => P.ids.includes(id)), P = paraEls[pi];
      const group = owner ? owner.ids : [id];
      f = { el: s, kind: 'para', id, group, para: pi, ids: P ? P.ids : group, head: !!(P && P.head), first: !!(P && P.ids[0] === group[0]),
        joinable: !!(P && pi > 0 && !P.head && !paraEls[pi - 1].head && P.el.previousElementSibling === paraEls[pi - 1].el), whole: group.length === (P ? P.ids.length : 1) };
    }
    menuFor = f;
    const show = (bid, on) => { $(bid).hidden = !on; };
    const para = f.kind === 'para';
    show('pmRead', para); show('pmMark', para); show('pmPage', para); show('pmHead', para); show('pmRun', para || false);
    show('pmBody', f.kind === 'run'); show('pmEdit', para || f.kind === 'run'); show('pmDel', true);
    show('pmSplit', para && !f.head && !f.first && !f.whole); show('pmJoin', para && f.first && f.joinable);
    $('pmDel').textContent = f.kind === 'pg' ? '\u2715 Remove marker' : '\uD83D\uDDD1 Delete';
    if (f.kind === 'pg') { show('pmEdit', true); $('pmEdit').textContent = '# Change number'; } else $('pmEdit').textContent = '\u270E Edit';
    $('pmHead').textContent = f.head ? 'Not heading' : 'H Heading';
    $('pmMark').textContent = para && f.group.some(i => marks.includes(i)) ? '\u2715 Remove bookmark' : '\u2691 Bookmark';
    const m = $('pmenu'); m.hidden = false;
    const rb = $('rbox').getBoundingClientRect(), r = s.getBoundingClientRect(), mw = m.offsetWidth, mh = m.offsetHeight;
    let top = r.bottom - rb.top + 4; if (top + mh > rb.height - 6) top = Math.max(30, r.top - rb.top - mh - 4);
    m.style.top = top + 'px'; m.style.left = Math.max(6, Math.min(rb.width - mw - 6, r.left - rb.left)) + 'px';
  });
  const act = fn => () => { const f = menuFor; hideMenu(); if (f) fn(f); };
  $('pmRead').onclick = act(f => { if (f.para >= 0) startReading(f.para); });
  $('pmMark').onclick = act(f => toggleMark(f.group));
  $('pmHead').onclick = act(f => {
    merger.setRole(f.ids, f.head ? 'body' : 'head');
    if (f.head) { const i = docIndex(f.ids[f.ids.length - 1]) + 1, nx = merger.doc[i]; if (nx && nx.page == null && !nx.brk) merger.setBreak(nx.id, 'split'); }   // a former heading stays a paragraph of its own
    after(); chip(f.head ? 'Now ordinary text' : 'Marked as a heading', 1800);
  });
  $('pmRun').onclick = act(f => { merger.setRole(f.ids, 'run'); after(); chip('Marked as a running header: it is no longer part of the text', 2500); });
  $('pmBody').onclick = act(f => { merger.setRole([f.id], 'body'); after(); chip('Now ordinary text', 1800); });
  $('pmSplit').onclick = act(f => { merger.setBreak(f.id, 'split'); after(); chip('New paragraph starts here', 1800); });
  $('pmJoin').onclick = act(f => { merger.setBreak(f.group[0], 'join'); after(); chip('Joined with the paragraph above', 1800); });
  $('pmEdit').onclick = act(f => {
    if (f.kind === 'pg') return pageDialog(f);
    const ids = f.kind === 'run' ? [f.id] : f.ids;
    const ta = mk('textarea', { value: ids.map(lineText).join('\n'), spellcheck: false });
    dialog('Edit the text', mk('div', {}, [ta, mk('p', { className: 'small', textContent: 'One line per row, as it stands in the book. A corrected line is never overwritten by later scans.' })]), {
      onOk: () => { const t = ta.value.split('\n'); if (!t.some(x => x.trim())) return false; merger.editLines(ids, t); after(); chip('Text corrected', 1800); },
    });
  });
  $('pmDel').onclick = act(f => {
    if (f.kind === 'pg') { merger.removeIds([f.id], false); after(); chip('Page marker removed', 1800); return; }
    const ids = f.kind === 'run' ? [f.id] : f.ids;
    dialog('Delete this ' + (f.kind === 'run' ? 'line' : 'paragraph') + '?', mk('p', { textContent: ids.map(lineText).join(' ').slice(0, 160) + (ids.map(lineText).join(' ').length > 160 ? '\u2026' : '') }), {
      ok: 'Delete', danger: true,
      onOk: () => { marks = marks.filter(i => !ids.includes(i)); merger.removeIds(ids); after(); chip('Deleted. Scans will not bring it back.', 2500); },
    });
  });
  function pageDialog(f) {
    const ex = f.kind === 'pg' ? merger.doc[docIndex(f.id)] : null;
    const guess = ex ? ex.page : (() => { const r = RL.pageAt(merger.doc, docIndex(f.ids[0])); return r ? r.page : (lastPage != null ? lastPage + 1 : ''); })();
    const num = mk('input', { type: 'number', min: 1, max: 9999, value: guess, inputMode: 'numeric' });
    const rb = mk('input', { type: 'radio', name: 'pgedge', value: 'bottom', checked: true }), rt = mk('input', { type: 'radio', name: 'pgedge', value: 'top' });
    const body = mk('div', {}, [mk('label', { className: 'fld' }, [mk('span', { textContent: 'Page number' }), num])]);
    if (!ex) body.append(
      mk('label', { className: 'opt' }, [rb, mk('span', { textContent: 'This paragraph is the last one on that page (number at the bottom)' })]),
      mk('label', { className: 'opt' }, [rt, mk('span', { textContent: 'This paragraph is the first one on that page (number at the top)' })]));
    dialog(ex ? 'Change page number' : 'Page number here', body, {
      onOk: () => {
        const n = Number(num.value); if (!(n > 0 && n < 10000)) { num.focus(); return false; }
        if (ex) merger.renumberPage(ex.id, n);
        else merger.putPage(n, rt.checked ? 'top' : 'bottom', rt.checked ? f.ids[0] : f.ids[f.ids.length - 1]);
        lastPage = n; after(); chip('Page ' + n + ' set', 1800);
      },
      alt: ex ? 'Remove marker' : '', onAlt: () => { merger.removeIds([ex.id], false); after(); },
    });
  }
  $('pmPage').onclick = act(f => pageDialog(f));
  ['touchstart', 'wheel', 'pointerdown', 'keydown'].forEach(ev =>
    textPane.addEventListener(ev, () => { lastUserTouch = Date.now(); }, { passive: true }));
  let posTimer = 0;
  textPane.addEventListener('scroll', () => {
    hideMenu(); updateLatest();
    clearTimeout(posTimer);
    posTimer = setTimeout(() => { const a = firstVisible(); if (a) { pos = a.L.ids[0]; persist(); } updateMeta(); }, 500);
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
  let lastEvent = '', lastEventAt = 0, framePage = null, lastPage = null, stripPage = null;
  function note(msg) { lastEvent = msg; lastEventAt = Date.now(); updateMeta(); }
  function updateMeta() {
    const lines = merger.doc.filter(e => e.page == null).length;
    const pg = new Set(merger.doc.filter(e => e.page != null).map(e => e.page)).size;
    let where;
    const fv = running ? null : firstVisible();
    const refId = running ? curId : (fv ? fv.L.ids[0] : curId);
    const ri = refId != null ? merger.doc.findIndex(e => e.id === refId) : -1;
    const pa = ri >= 0 ? RL.pageAt(merger.doc, ri) : null;
    if (framePage != null) where = 'Page ' + framePage + ' in view';
    else if (stripPage && Date.now() - stripPage.at < 5000) where = 'Page ' + stripPage.n + ' in view';
    else if (pa) where = 'Page ' + (pa.how === 'after' || pa.how === 'before' ? '~' : '') + pa.page + (running ? ' (scan position)' : '');
    else where = lastPage != null ? 'Last page seen: ' + lastPage : 'No page number seen yet';
    $('metaPage').textContent = where + ' \u00b7 ' + lines + ' lines' + (pg ? ' \u00b7 ' + pg + ' pages' : '');
    $('metaMsg').textContent = Date.now() - lastEventAt < 6000 ? lastEvent : '';
  }
  setInterval(updateMeta, 2000);

  // ---------- settings sheet ----------
  const sheetOpen = () => !$('sheet').hidden;
  const bookOpenNow = () => !$('bookSheet').hidden;
  function setSheet(open) {
    if (open) $('bookSheet').hidden = true;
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
  $('smaller').onclick = () => { S.size = Math.max(10, S.size - 1); applySettings(); };
  $('bigger').onclick = () => { S.size = Math.min(48, S.size + 1); applySettings(); };
  $('size').oninput = e => { S.size = Number(e.target.value); applySettings(); };
  $('font').onchange = e => { S.font = e.target.value; applySettings(); };
  $('spacing').onchange = e => { S.spacing = e.target.value; applySettings(); };
  $('lh').oninput = e => { S.lh = Number(e.target.value); applySettings(); };
  $('bg').onchange = e => { S.bg = e.target.value; applySettings(); };
  $('docFilter').onchange = e => { S.filter = e.target.checked; applySettings(); };
  $('follow').onchange = e => { S.follow = e.target.checked; applySettings(); };
  $('rate').oninput = e => { S.rate = Number(e.target.value); applySettings(); };
  $('cvoice').onchange = e => { S.cvoice = e.target.value; applySettings(); };
  $('engine').onchange = e => { S.engine = e.target.value; applySettings(); stopReading(); updateVoiceUI(); };
  $('trLang').onchange = e => { S.trLang = e.target.value; applySettings(); updateTrUI(); if (trMode === 'tr') renderReader(); };
  $('tidyOn').onchange = e => { S.tidy = e.target.checked; applySettings(); renderReader(); };
  $('lang').onchange = async e => {
    S.lang = e.target.value; applySettings(); stopReading();
    if (!merger.doc.length) renderReader();
    updateTrUI();
    ensureWorker(true).catch(err => chip('Could not load OCR: ' + err.message, 6000));
  };
  $('toBm').onclick = () => {
    openBook();
  };
  function fullText() {
    return RL.reflow(merger.doc).filter(b => !b.run).map(b => b.page != null ? '\u2014 ' + (b.edge === 'top' ? 'page ' : 'end of page ') + b.page + ' \u2014' : paraDisplayText(b).text).join('\n\n');
  }
  $('copy').onclick = async () => {
    try { await navigator.clipboard.writeText(fullText()); $('info').textContent = 'Copied.'; }
    catch (e) { $('info').textContent = 'Copy is blocked here; select the text on screen instead.'; }
  };
  let clearArmed = false;
  $('clear').onclick = () => {
    if (!clearArmed) { clearArmed = true; $('clear').textContent = 'Tap again to delete'; setTimeout(() => { clearArmed = false; $('clear').textContent = 'Clear saved book'; }, 3000); return; }
    stopReading();
    merger.doc.length = 0; merger.pending.length = 0; marks = []; curId = null; pos = null; curSet = new Set();
    Object.keys(tidyMap).forEach(k => delete tidyMap[k]); store.set('rl.tidy', tidyMap);
    Object.keys(trMap).forEach(k => delete trMap[k]); store.set('rl.trans', trMap); trMode = 'orig';
    framePage = lastPage = null; coverUrl = ''; store.set('rl.cover', ''); showCover(); setLock(false);
    renderReader(); persist(); clearArmed = false; $('clear').textContent = 'Clear saved book'; $('info').textContent = 'Cleared.';
  };

  // ---------- book: title, bookmarks, EPUB / text export, import ----------
  const dlCap = useCap('downloads');
  const docIndex = id => merger.doc.findIndex(e => e.id === id);
  function pageLabel(i) {
    const pa = RL.pageAt(merger.doc, i);
    return pa ? (pa.how === 'after' || pa.how === 'before' ? '~' : '') + pa.page : null;
  }
  function liveMarks() { return marks.filter(id => docIndex(id) >= 0); }
  function fillBook() {
    $('bTitle').value = meta.title; $('bAuthor').value = meta.author; showCover();
    const list = $('bmList'); list.replaceChildren();
    const rows = liveMarks().map(id => ({ id, i: docIndex(id) })).sort((a, b) => a.i - b.i);
    if (!rows.length) {
      const p = document.createElement('p'); p.className = 'small';
      p.textContent = 'No bookmarks yet. Tap any line or paragraph in the text to set one; tap it again to remove it.';
      list.appendChild(p);
    }
    for (const r of rows) {
      const div = document.createElement('div'); div.className = 'bmrow';
      const t = document.createElement('span'); t.className = 't';
      const pl = pageLabel(r.i);
      const b = document.createElement('b'); b.textContent = pl ? 'p. ' + pl : '\u2691'; t.append(b, merger.doc[r.i].text);
      const go = document.createElement('button'); go.className = 'btn'; go.type = 'button'; go.textContent = 'Go';
      go.onclick = () => { closeBook(); scrollToId(r.id); };
      const rm = document.createElement('button'); rm.className = 'btn'; rm.type = 'button'; rm.textContent = 'Remove'; rm.setAttribute('aria-label', 'Remove bookmark');
      rm.onclick = () => { marks = marks.filter(m => m !== r.id); markLines(); persist(); fillBook(); };
      div.append(t, go, rm); list.appendChild(div);
    }
    const lines = merger.doc.filter(e => e.page == null).length;
    $('toStop').disabled = pos == null || !spans.get(pos);
    $('bookInfo').textContent = lines + ' lines in this book, saved automatically in this browser' + (marks.length ? '; ' + liveMarks().length + ' bookmark' + (liveMarks().length === 1 ? '' : 's') : '') + '.';
    $('askReplace').hidden = true; pendingBook = null;
  }
  function openBook() {
    setSheet(false);
    $('bookSheet').hidden = false; $('app').classList.add('settings');
    if (running) chip('Scanning is paused while the book panel is open', 1);
    fillBook();
  }
  function closeBook() { $('bookSheet').hidden = true; $('app').classList.remove('settings'); chipHold = 0; sizeOverlay(); }
  $('bookClose').onclick = closeBook;
  $('bTitle').oninput = e => { meta.title = e.target.value; saveMeta(); };
  $('bAuthor').oninput = e => { meta.author = e.target.value; saveMeta(); };
  $('toStop').onclick = () => { if (pos != null && spans.get(pos)) { closeBook(); scrollToId(pos); } };

  function fileBase() {
    const t = (meta.title || '').normalize('NFC').replace(/[^\p{L}\p{N} ._-]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 80);
    return t || 'NK_Reading';
  }
  function exportBlocks() {
    const blocks = RL.reflow(merger.doc);
    blocks.forEach(b => { if (b.segs) { const t = S.tidy && tidyMap[RL.hash(RL.paraText(b))]; if (t) b.text = t; } });
    return blocks;
  }
  function bookState() {
    const tidy = {};
    RL.reflow(merger.doc).filter(b => b.segs).forEach(b => { const h = RL.hash(RL.paraText(b)); if (tidyMap[h]) tidy[h] = tidyMap[h]; });
    return { title: meta.title, author: meta.author, lang: S.lang, uid: meta.uid, marks: liveMarks(), pos: pos != null && docIndex(pos) >= 0 ? pos : null, tidy,
      doc: merger.doc.map(slim), ban: merger.ban.slice(-100) };
  }
  function makeEpub() {
    const st = bookState();
    const info = st.marks.map(id => { const i = docIndex(id); return { id, page: pageLabel(i), snippet: merger.doc[i].text.slice(0, 80) }; })
      .sort((a, b) => docIndex(a.id) - docIndex(b.id));
    const stopped = st.pos != null ? { page: pageLabel(docIndex(st.pos)) } : null;
    return RL.buildEpub({ title: st.title, author: st.author, lang: LANGS[S.lang].two, uid: st.uid, blocks: exportBlocks(),
      marks: st.marks, pos: st.pos, bookmarkInfo: info, stoppedInfo: stopped, state: st, cover: coverUrl ? dataUrlBytes(coverUrl) : null });
  }
  function makeText() {
    const head = (meta.title ? meta.title + '\n' + (meta.author ? meta.author + '\n' : '') + '\n' : '');
    return head + exportBlocks().filter(b => !b.run).map(b => b.head ? '\n== ' + RL.paraText(b) + ' ==' : b.page != null ? '[' + (b.edge === 'top' ? 'page ' : 'end of page ') + b.page + ']'
      : (marks.some(m => b.segs.some(sg => sg.id === m)) ? '\u2691 ' : '') + (b.text != null ? b.text : RL.paraText(b))).join('\n\n') + '\n';
  }
  async function saveFile(name, blob) {
    const dl = await dlCap;
    if (dl) {
      try { await dl.save({ filename: name, data: blob }); return 'ok'; }
      catch (e) {
        if (e && e.code === 'declined') return 'declined';
        if (e && e.code === 'rate_limited') return 'rate';
        /* otherwise fall through to a normal download */
      }
    }
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; a.style.display = 'none';
    document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 20000);
    return 'ok';
  }
  const saveMsg = (r, name) => r === 'ok' ? 'Saved as ' + name + '. If nothing appeared, look in your Downloads or Files app.'
    : r === 'declined' ? 'Save cancelled.' : 'Too many saves in a row, try again in a minute.';
  $('saveEpub').onclick = async () => {
    if (!merger.doc.length) { $('bookInfo').textContent = 'There is no text to save yet.'; return; }
    try {
      const name = fileBase() + '.epub';
      $('bookInfo').textContent = saveMsg(await saveFile(name, new Blob([makeEpub()], { type: 'application/epub+zip' })), name);
      if (!meta.title) $('bookInfo').textContent += ' Tip: give the book a title above first, so the file is named after it.';
    } catch (e) { $('bookInfo').textContent = 'Could not save: ' + (e && e.message ? e.message : e); }
  };
  $('saveTxt').onclick = async () => {
    if (!merger.doc.length) { $('bookInfo').textContent = 'There is no text to save yet.'; return; }
    const name = fileBase() + '.txt';
    try { $('bookInfo').textContent = saveMsg(await saveFile(name, new Blob([makeText()], { type: 'text/plain;charset=utf-8' })), name) + ' (plain text has page marks, but no way to keep bookmarks; use EPUB for that)'; }
    catch (e) { $('bookInfo').textContent = 'Could not save: ' + (e && e.message ? e.message : e); }
  };
  try {
    const probe = new File([new Uint8Array(1)], 'a.epub', { type: 'application/epub+zip' });
    if (navigator.share && navigator.canShare && navigator.canShare({ files: [probe] })) $('shareBook').hidden = false;
  } catch (e) { /* no file sharing */ }
  $('shareBook').onclick = async () => {
    if (!merger.doc.length) return;
    try {
      const f = new File([makeEpub()], fileBase() + '.epub', { type: 'application/epub+zip' });
      await navigator.share({ files: [f], title: meta.title || 'NK_Reading' });
    } catch (e) { if (!e || e.name !== 'AbortError') $('bookInfo').textContent = 'Sharing is not possible here: ' + (e && e.message ? e.message : e); }
  };

  let pendingBook = null;
  function applyBook(st) {
    stopReading();
    merger.doc = st.doc.filter(e => e && Number.isFinite(e.id) && typeof e.text === 'string');
    merger.pending.length = 0; merger.lastVisible = []; merger.pageVotes.clear(); merger.hint = 0; merger.ban = Array.isArray(st.ban) ? st.ban : [];
    merger.nextId = merger.doc.reduce((m, e) => Math.max(m, e.id + 1), 1);
    marks = (st.marks || []).filter(id => docIndex(id) >= 0); pos = st.pos != null && docIndex(st.pos) >= 0 ? st.pos : null;
    meta.title = st.title || ''; meta.author = st.author || ''; meta.uid = st.uid || uuid(); saveMeta();
    if (st.lang && LANGS[st.lang]) S.lang = st.lang;
    Object.keys(tidyMap).forEach(k => delete tidyMap[k]); Object.assign(tidyMap, st.tidy || {}); store.set('rl.tidy', tidyMap);
    coverUrl = st.cover && st.cover.length ? bytesDataUrl(st.cover) : ''; store.set('rl.cover', coverUrl); showCover();
    trMode = 'orig'; curId = null; curSet = new Set(); framePage = lastPage = stripPage = null;
    applySettings(); renderReader(); persist();
    fillBook();
    if (pos != null) { const el = spans.get(pos); if (el) textPane.scrollTop += el.getBoundingClientRect().top - (textPane.getBoundingClientRect().top + 4); }
    $('bookInfo').textContent = 'Opened \u201c' + (meta.title || 'book') + '\u201d: ' + merger.doc.filter(e => e.page == null).length + ' lines, ' + marks.length + ' bookmark' + (marks.length === 1 ? '' : 's') + '.';
  }
  $('openBook').onchange = async ev => {
    const f = ev.target.files && ev.target.files[0]; ev.target.value = '';
    if (!f) return;
    try {
      const st = await RL.parseEpub(new Uint8Array(await f.arrayBuffer()));
      if (st.foreign) { $('bookInfo').textContent = 'This EPUB (' + (st.title || f.name) + ') was not saved by NK_Reading, so it has no scanned text, pages or bookmarks to restore.'; return; }
      if (!Array.isArray(st.doc)) throw new Error('the book data is damaged');
      if (merger.doc.length) {
        pendingBook = st;
        $('askMsg').textContent = 'This browser already holds a book (' + merger.doc.filter(e => e.page == null).length + ' lines). Opening \u201c' + (st.title || f.name) + '\u201d replaces it. Save the current one as EPUB first if you want to keep it.';
        $('askReplace').hidden = false;
      } else applyBook(st);
    } catch (e) { $('bookInfo').textContent = 'Could not open this file: ' + (e && e.message ? e.message : e); }
  };
  $('doReplace').onclick = () => { if (pendingBook) { const st = pendingBook; pendingBook = null; $('askReplace').hidden = true; applyBook(st); } };
  $('noReplace').onclick = () => { pendingBook = null; $('askReplace').hidden = true; };

  // ---------- cover photo with a 2:3 crop ----------
  function showCover() { $('coverImg').hidden = !coverUrl; if (coverUrl) $('coverImg').src = coverUrl; $('coverDel').hidden = !coverUrl; }
  const cv = $('cropCv'), cx = cv.getContext('2d');
  let cImg = null, cs = 1, cmin = 1, cox = 0, coy = 0, cf = { x: 0, y: 0, w: 0, h: 0 };
  function cropLayout() {
    const d = window.devicePixelRatio || 1;
    cv.width = Math.round(cv.clientWidth * d); cv.height = Math.round(cv.clientHeight * d);
    const w = Math.min(cv.width * 0.82, cv.height * 0.8 * 2 / 3);
    cf = { w, h: w * 1.5, x: (cv.width - w) / 2, y: (cv.height - w * 1.5) / 2 };
    cmin = Math.max(cf.w / cImg.width, cf.h / cImg.height);
    const z = Number($('cropZoom').value) / 100;
    cs = cmin * (1 + z * 3);
    cox = cf.x + cf.w / 2 - cImg.width * cs / 2; coy = cf.y + cf.h / 2 - cImg.height * cs / 2;
    clampCrop(); drawCrop();
  }
  function clampCrop() {
    cox = Math.min(cf.x, Math.max(cf.x + cf.w - cImg.width * cs, cox));
    coy = Math.min(cf.y, Math.max(cf.y + cf.h - cImg.height * cs, coy));
  }
  function drawCrop() {
    cx.fillStyle = '#111'; cx.fillRect(0, 0, cv.width, cv.height);
    cx.drawImage(cImg, cox, coy, cImg.width * cs, cImg.height * cs);
    cx.fillStyle = 'rgba(0,0,0,.6)';
    cx.beginPath(); cx.rect(0, 0, cv.width, cv.height); cx.rect(cf.x, cf.y, cf.w, cf.h); cx.fill('evenodd');
    cx.strokeStyle = '#fff'; cx.lineWidth = 2; cx.strokeRect(cf.x, cf.y, cf.w, cf.h);
    cx.strokeStyle = 'rgba(255,255,255,.35)'; cx.lineWidth = 1; cx.beginPath();
    for (let i = 1; i < 3; i++) { cx.moveTo(cf.x + cf.w * i / 3, cf.y); cx.lineTo(cf.x + cf.w * i / 3, cf.y + cf.h); cx.moveTo(cf.x, cf.y + cf.h * i / 3); cx.lineTo(cf.x + cf.w, cf.y + cf.h * i / 3); }
    cx.stroke();
  }
  function setCropZoom(z, fx, fy) {                       // zoom around a point (default: the middle of the frame)
    z = Math.max(0, Math.min(1, z)); $('cropZoom').value = Math.round(z * 100);
    const px = fx == null ? cf.x + cf.w / 2 : fx, py = fy == null ? cf.y + cf.h / 2 : fy;
    const ns = cmin * (1 + z * 3), k = ns / cs;
    cox = px - (px - cox) * k; coy = py - (py - coy) * k; cs = ns; clampCrop(); drawCrop();
  }
  $('cropZoom').oninput = e => setCropZoom(Number(e.target.value) / 100);
  const ptrs = new Map(); let pinch0 = 0, pinchZ = 0;
  cv.addEventListener('pointerdown', e => { cv.setPointerCapture(e.pointerId); ptrs.set(e.pointerId, [e.offsetX, e.offsetY]);
    if (ptrs.size === 2) { const [a, b] = [...ptrs.values()]; pinch0 = Math.hypot(a[0] - b[0], a[1] - b[1]); pinchZ = Number($('cropZoom').value) / 100; } });
  cv.addEventListener('pointermove', e => {
    if (!ptrs.has(e.pointerId)) return;
    const d = window.devicePixelRatio || 1, pv = ptrs.get(e.pointerId); ptrs.set(e.pointerId, [e.offsetX, e.offsetY]);
    if (ptrs.size === 2 && pinch0) { const [a, b] = [...ptrs.values()]; setCropZoom(pinchZ + (Math.hypot(a[0] - b[0], a[1] - b[1]) / pinch0 - 1) * 1.2, (a[0] + b[0]) / 2 * d, (a[1] + b[1]) / 2 * d); }
    else { cox += (e.offsetX - pv[0]) * d; coy += (e.offsetY - pv[1]) * d; clampCrop(); drawCrop(); }
  });
  ['pointerup', 'pointercancel'].forEach(t => cv.addEventListener(t, e => { ptrs.delete(e.pointerId); pinch0 = 0; }));
  function openCrop(img) {
    cImg = img; cox = coy = 0; $('cropZoom').value = 0; $('cropper').hidden = false;
    requestAnimationFrame(() => { cs = 1; cropLayout(); setCropZoom(0); });
  }
  $('cropRot').onclick = () => {
    const c = document.createElement('canvas'); c.width = cImg.height; c.height = cImg.width;
    const g = c.getContext('2d'); g.translate(c.width, 0); g.rotate(Math.PI / 2); g.drawImage(cImg, 0, 0); cImg = c;
    cox = coy = 0; cs = 1; cropLayout(); setCropZoom(0);
  };
  $('cropNo').onclick = () => { $('cropper').hidden = true; cImg = null; };
  $('cropOk').onclick = () => {
    const out = document.createElement('canvas'); out.width = 400; out.height = 600;
    out.getContext('2d').drawImage(cImg, (cf.x - cox) / cs, (cf.y - coy) / cs, cf.w / cs, cf.h / cs, 0, 0, 400, 600);
    coverUrl = out.toDataURL('image/jpeg', 0.85); store.set('rl.cover', coverUrl); showCover();
    $('cropper').hidden = true; cImg = null; $('bookInfo').textContent = 'Cover saved. It goes into the EPUB when you save it.';
  };
  $('coverFile').onchange = async ev => {
    const f = ev.target.files && ev.target.files[0]; ev.target.value = '';
    if (!f) return;
    try {
      let bmp; try { bmp = await createImageBitmap(f, { imageOrientation: 'from-image' }); } catch (e) { bmp = await createImageBitmap(f); }
      const k = Math.min(1, 1600 / Math.max(bmp.width, bmp.height)), c = document.createElement('canvas');
      c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k); c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
      openCrop(c);
    } catch (e) { $('bookInfo').textContent = 'Could not open that picture: ' + (e && e.message ? e.message : e); }
  };
  $('coverDel').onclick = () => { coverUrl = ''; store.set('rl.cover', ''); showCover(); };
  const dataUrlBytes = u => { const b = atob(u.split(',')[1]), a = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) a[i] = b.charCodeAt(i); return a; };
  const bytesDataUrl = u8 => { let b = ''; for (let i = 0; i < u8.length; i += 8192) b += String.fromCharCode.apply(null, u8.subarray(i, i + 8192)); return 'data:image/jpeg;base64,' + btoa(b); };

  // ---------- AI tidy (only when running as a Claude artifact) ----------
  let sampleFn = null;
  let capSample = null;
  // On the plain web address there is no built-in Claude, so the person can paste their own API key (kept only in this browser).
  const apiShim = {
    async json(prompt) {
      const key = store.get('rl.key', ''), model = store.get('rl.model', 'claude-haiku-5-5');
      let res;
      try {
        res = await fetch('https://api.anthropic.com/v1/messages', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' },
          body: JSON.stringify({ model, max_tokens: 8000, messages: [{ role: 'user', content: prompt }] }),
        });
      } catch (e) { const er = new Error('Could not reach Claude (offline?)'); er.code = 'network'; throw er; }
      if (!res.ok) {
        let msg = ''; try { msg = (await res.json()).error.message; } catch (e) { /* ignore */ }
        const er = new Error(msg || 'Claude answered ' + res.status);
        er.code = res.status === 401 || res.status === 403 ? 'not_granted' : res.status === 429 ? 'rate_limited' : 'http_' + res.status;
        if (er.code === 'not_granted') er.message = 'The API key was refused. ' + msg;
        throw er;
      }
      const j = await res.json();
      const t = (j.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
      const a = t.indexOf('['), z = t.lastIndexOf(']');
      if (a < 0 || z < a) throw new Error('Claude did not return a list');
      return JSON.parse(t.slice(a, z + 1));
    },
  };
  function refreshSample() {
    sampleFn = capSample || (store.get('rl.key', '') ? apiShim : null);
    $('keyRow').hidden = $('modelRow').hidden = $('keyNote').hidden = !!capSample;
    $('apiKey').value = store.get('rl.key', '') ? '\u2022'.repeat(12) : '';
    $('apiModel').value = store.get('rl.model', 'claude-haiku-5-5');
    updateTidyUI(); updateTrUI();
  }
  useCap('sample').then(s => { capSample = s; refreshSample(); });
  $('apiKey').onchange = e => {
    const v = e.target.value.trim();
    if (!v) { store.set('rl.key', ''); }
    else if (!/^\u2022+$/.test(v)) { if (/^sk-ant-/.test(v)) store.set('rl.key', v); else { $('info').textContent = 'That does not look like an Anthropic API key (it starts with sk-ant-).'; } }
    refreshSample();
  };
  $('apiModel').onchange = e => store.set('rl.model', e.target.value);
  $('keyClear').onclick = () => { store.set('rl.key', ''); refreshSample(); $('info').textContent = 'API key removed from this browser.'; };
  function updateTidyUI() {
    $('tidyBtn').disabled = !sampleFn; $('autoTidy').disabled = !sampleFn;
    $('tidyNote').textContent = sampleFn ? (capSample ? '' : 'Using your API key: the text is sent to api.anthropic.com. ') + 'Claude tidies finished paragraphs by itself while you scan (never the last, still-growing one), and again whenever a scan corrects them.'
      : 'AI tidy and translation need Claude: open this as the Claude artifact, or paste your own API key below.';
  }
  let tidyBusy = false, tidyBackoff = 0;
  /** Tidy untidied paragraphs with Claude. `auto` = background run: skips the last paragraph while scanning, stays quiet. */
  async function tidyRun(auto) {
    if (!sampleFn || tidyBusy || Date.now() < tidyBackoff) return 0;
    let blocks = RL.reflow(merger.doc).filter(b => b.segs && !b.head).map(RL.paraText);
    if (auto && running) blocks = blocks.slice(0, -1);           // the last paragraph is probably still being read
    const paras = RL.reflow(merger.doc).filter(b => b.segs).map(RL.paraText);
    const todo = [...new Set(blocks.filter(t => t.length > 20 && !tidyMap[RL.hash(t)]))];
    if (!todo.length) { if (!auto) $('info').textContent = 'Everything is already tidied.'; return 0; }
    tidyBusy = true; $('tidyBtn').disabled = true;
    let done = 0;
    try {
      const batches = []; let cur = [], len = 0;
      for (const t of todo) { if (len + t.length > 4500 && cur.length) { batches.push(cur); cur = []; len = 0; } cur.push(t); len += t.length; }
      if (cur.length) batches.push(cur);
      for (let b = 0; b < batches.length; b++) {
        if (!auto) $('info').textContent = 'Tidying ' + (b + 1) + ' of ' + batches.length + '\u2026';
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
      if (!auto) S.tidy = true;
      applySettings(); renderReader();
      if (!auto) $('info').textContent = 'Tidied ' + done + ' paragraph' + (done === 1 ? '' : 's') + '.';
      else if (done) note('Tidied ' + done + ' paragraph' + (done === 1 ? '' : 's') + ' with Claude');
    } catch (e) {
      if (e && e.code === 'rate_limited') tidyBackoff = Date.now() + 60000;
      else if (auto) tidyBackoff = Date.now() + 20000;
      if (!auto) $('info').textContent = e && e.code === 'not_granted' ? 'AI tidy is not allowed here.'
        : e && e.code === 'rate_limited' ? 'Too many requests, try again in a minute.'
        : 'Could not tidy: ' + (e && e.message ? e.message : e);
    } finally { tidyBusy = false; $('tidyBtn').disabled = !sampleFn; }
    return done;
  }
  $('tidyBtn').onclick = () => tidyRun(false);
  $('autoTidy').onchange = e => { S.autoTidy = e.target.checked; applySettings(); };
  // background: when the text has been quiet for a few seconds, tidy what is finished
  let quietSig = '', quietSince = Date.now(), lockHinted = false;
  setInterval(() => {
    const sig = merger.doc.length + ':' + merger.changed + ':' + trMode;
    if (sig !== quietSig) { quietSig = sig; quietSince = Date.now(); return; }
    if (S.autoTidy && sampleFn && !tidyBusy && Date.now() - quietSince > 5000 && !document.hidden) tidyRun(true);
    if (running && !locked && merger.doc.length > 5 && Date.now() - quietSince > 25000 && !lockHinted) { lockHinted = true; chip('The text looks stable. Tap the lock to stop recognition and keep it as it is.', 7000); }
    if (Date.now() - quietSince < 3000) lockHinted = false;
  }, 2000);

  // ---------- translation (Claude when available, else the browser's own translator) ----------
  const nativeTr = typeof self.Translator === 'function';
  let trBusy = false;
  function sourceTexts() {
    return [...new Set(RL.reflow(merger.doc).filter(b => b.segs).map(b => { const raw = RL.paraText(b); return (S.tidy && tidyMap[RL.hash(raw)]) || raw; }))];
  }
  function missingTr() { return sourceTexts().filter(t => t.length > 2 && !trMap[trKey(t, S.trLang)]); }
  function updateTrUI() {
    const same = S.trLang === S.lang, can = !!(sampleFn || nativeTr);
    $('trSeg').hidden = same || !can || !merger.doc.length;
    $('trO').classList.toggle('on', trMode === 'orig'); $('trT').classList.toggle('on', trMode === 'tr');
    const miss = trMode === 'tr' && !same ? missingTr().length : 0;
    $('trT').textContent = trBusy ? 'Translating\u2026' : 'Translation' + (miss ? ' \u00b7 ' + miss + ' new' : '');
    $('trNote').textContent = same ? 'Pick a language different from the book\u2019s to translate it.'
      : !can ? 'Translation needs Claude: open this as the Claude artifact, or paste your own API key in settings. (A browser with a built-in translator also works.)'
      : (sampleFn ? 'Translated by Claude (the text is sent to Claude' + (capSample ? '' : ' through your API key') + '). ' : 'Translated by your browser, on the device. ') + 'The original is always kept; switch with Original / Translation above the text.';
  }
  async function translateMissing() {
    const todo = missingTr(); if (!todo.length) return 0;
    trBusy = true; updateTrUI();
    const from = LANGS[S.lang], to = LANGS[S.trLang]; let done = 0;
    const put = (src, out) => {
      if (typeof out !== 'string' || !out.trim()) return;
      const r = out.length / Math.max(1, src.length);
      if (r < 0.2 || r > 5) return;                         // an answer of absurd length is not a translation of this paragraph
      trMap[trKey(src, S.trLang)] = out.trim(); done++;
    };
    try {
      if (sampleFn) {
        const batches = []; let cur = [], len = 0;
        for (const t of todo) { if (len + t.length > 4000 && cur.length) { batches.push(cur); cur = []; len = 0; } cur.push(t); len += t.length; }
        if (cur.length) batches.push(cur);
        for (let b = 0; b < batches.length; b++) {
          chip('Translating ' + (b + 1) + ' of ' + batches.length + '\u2026', 1500);
          const batch = batches[b];
          const prompt = 'Translate these paragraphs of a printed book from ' + from.name + ' to ' + to.name + '. They come from camera OCR, so repair obvious OCR slips silently where the meaning is clear. ' +
            'Keep the paragraphs one to one and in the same order. Do not summarise, add or leave out anything; if a paragraph is cut off, keep it cut off.\n' +
            'Return ONLY a JSON array of exactly ' + batch.length + ' strings.\n\n' + JSON.stringify(batch);
          const out = await sampleFn.json(prompt, { modelTier: 'default' });
          if (!Array.isArray(out) || out.length !== batch.length) throw new Error('Unexpected answer from Claude');
          out.forEach((t, i) => put(batch[i], t));
        }
      } else if (nativeTr) {
        const opts = { sourceLanguage: from.two, targetLanguage: to.two };
        const av = self.Translator.availability ? await self.Translator.availability(opts) : 'available';
        if (av === 'unavailable') throw new Error('this browser cannot translate ' + from.name + ' to ' + to.name);
        const t = await self.Translator.create(opts);
        for (const x of todo) put(x, await t.translate(x));
      }
      store.set('rl.trans', trMap);
    } finally { trBusy = false; }
    return done;
  }
  async function showTranslation() {
    if (trBusy) return;
    try {
      stopReading();
      const n = await translateMissing();
      trMode = 'tr'; renderReader();
      if (n) chip('Translated ' + n + ' paragraph' + (n === 1 ? '' : 's'), 3000);
    } catch (e) {
      trMode = missingTr().length === sourceTexts().filter(t => t.length > 2).length ? 'orig' : 'tr';
      renderReader();
      const m = e && e.code === 'not_granted' ? 'Translation is not allowed here.' : e && e.code === 'rate_limited' ? 'Too many requests, try again in a minute.'
        : 'Could not translate: ' + (e && e.message ? e.message : e);
      chip(m, 6000); note(m);
    }
  }
  $('trO').onclick = () => { if (trMode !== 'orig') { stopReading(); trMode = 'orig'; renderReader(); } };
  $('trT').onclick = showTranslation;

  // ---------- read aloud ----------
  const synth = 'speechSynthesis' in window ? window.speechSynthesis : null;
  let voices = [], claudeTTS = null, reading = null;
  if (synth) { voices = synth.getVoices(); synth.onvoiceschanged = () => { voices = synth.getVoices(); }; }
  useCap('tts').then(t => { claudeTTS = t; updateVoiceUI(); });
  function updateVoiceUI() {
    $('cvRow').hidden = !claudeTTS || S.engine === 'device';
    $('engRow').hidden = !(claudeTTS && synth);
  }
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
  // ElevenLabs with the person's own key: only on a plain web address (the Claude page blocks other hosts).
  let xiCtx = null, xiHalt = null;
  const xiCache = new Map();           // replaying a paragraph in this session does not spend credits again
  const xiOn = () => !self.claude && !!store.get('rl.xikey', '');
  function xiPrime() {                 // must run inside the tap, or phones refuse to play sound later
    const C = self.AudioContext || self.webkitAudioContext;
    if (!xiOn() || !C) return;
    xiCtx = xiCtx || new C(); xiCtx.resume().catch(() => {});
  }
  async function xiSpeak(text, two, token) {
    const voice = store.get('rl.xivoice', 'bF7C2fCv7Zf30iT84wZ1'), speed = Math.min(1.2, Math.max(0.7, S.rate));
    const id = [voice, speed, two, text].join('|');
    let buf = xiCache.get(id);
    if (!buf) {
      const ctl = new AbortController(); xiHalt = () => ctl.abort();
      const res = await fetch('https://api.elevenlabs.io/v1/text-to-speech/' + encodeURIComponent(voice), {
        method: 'POST', signal: ctl.signal,
        headers: { 'content-type': 'application/json', 'xi-api-key': store.get('rl.xikey', '') },
        body: JSON.stringify({ text, model_id: 'eleven_flash_v2_5', language_code: two, voice_settings: { speed } }),
      });
      if (!res.ok) throw Object.assign(new Error('ElevenLabs ' + res.status), { status: res.status });
      buf = await xiCtx.decodeAudioData(await res.arrayBuffer());
      xiCache.set(id, buf);
      if (xiCache.size > 30) xiCache.delete(xiCache.keys().next().value);
    }
    if (token.stop) return;
    await new Promise(done => {
      const src = xiCtx.createBufferSource(); src.buffer = buf; src.connect(xiCtx.destination); src.onended = done;
      xiHalt = () => { try { src.stop(); } catch (e) { /* already stopped */ } done(); };
      src.start();
    });
  }
  function refreshXi() {
    const web = !self.claude, has = !!store.get('rl.xikey', '');
    $('xiRow').hidden = $('xiVoiceRow').hidden = $('xiClear').hidden = !web;
    $('xiKey').value = has ? '************' : '';
    $('xiVoice').value = store.get('rl.xivoice', 'bF7C2fCv7Zf30iT84wZ1');
    $('xiText').textContent = web
      ? 'With a key, read-aloud uses ElevenLabs: the text is sent to api.elevenlabs.io and spends your credits. The key is stored only in this browser. Use a key limited to Text to Speech, with a credit limit. '
      : 'ElevenLabs voice needs this app on its own web address: this Claude page blocks the connection, so there is no key field here.';
  }
  $('xiKey').onchange = e => {
    const v = e.target.value.trim();
    if (!/^\*+$/.test(v)) store.set('rl.xikey', v);
    stopReading(); refreshXi();
  };
  $('xiVoice').onchange = e => { store.set('rl.xivoice', e.target.value); stopReading(); };
  $('xiClear').onclick = () => { store.set('rl.xikey', ''); xiCache.clear(); stopReading(); refreshXi(); };
  async function speakText(text, token, lang) {
    const L = LANGS[lang || S.lang];
    const chunks = chunkText(text, 1500); let i = 0;
    if (xiOn() && xiCtx && !token.xiFailed) {
      for (; i < chunks.length; i++) {
        if (token.stop) return;
        try { await xiSpeak(chunks[i], L.two, token); }
        catch (e) {
          if (token.stop) return;
          token.xiFailed = true;
          chip(e && e.status === 401 ? 'ElevenLabs refused the key, using the device voice' : 'ElevenLabs is unavailable, using the device voice', 5000);
          break;
        }
      }
      if (i >= chunks.length) return;
    }
    // Claude's own voice first (far better than the device voices); the device voice is only the fallback
    if (claudeTTS && S.engine !== 'device' && !token.claudeFailed) {
      for (; i < chunks.length; i++) {
        if (token.stop) return;
        try { await claudeTTS.speak(chunks[i], { language: L.two, rate: Math.min(1.5, Math.max(0.7, S.rate)), voice: S.cvoice }); }
        catch (e) {
          if (token.stop || (e && e.code === 'viewer_stopped')) { token.stop = true; return; }
          token.claudeFailed = true;
          chip(e && e.code === 'rate_limited' ? 'Claude voice limit reached, switching to the device voice' : 'Claude voice is unavailable, switching to the device voice', 5000);
          break;
        }
      }
      if (i >= chunks.length) return;
    }
    const voice = synth ? pickVoice(L.two) : null;
    if (voice) {
      for (const c of chunkText(chunks.slice(i).join(' '), 200)) { if (token.stop) return; await deviceSpeak(c, voice, L); }
      return;
    }
    const err = new Error('no voice'); err.code = 'no_voice'; throw err;
  }
  let readIdx = -1, paused = false;
  function setSpeakUI(on) {
    $('app').classList.toggle('reading', on || paused);
    $('player').hidden = !(on || paused);
    $('pPause').innerHTML = paused ? '&#9654;' : '&#9208;'; $('pPause').setAttribute('aria-label', paused ? 'Resume' : 'Pause');
    $('speak').innerHTML = '&#9654;';
    $('pinfo').textContent = readIdx >= 0 ? (paused ? 'Paused \u00b7 ' : '') + (readIdx + 1) + ' / ' + paraEls.length : '';
  }
  /** keep = leave the position so Resume can continue; otherwise forget it. */
  function stopReading(keep) {
    if (reading) reading.stop = true;
    reading = null;
    if (xiHalt) { xiHalt(); xiHalt = null; }
    try { if (synth) synth.cancel(); } catch (e) { /* ignore */ }
    try { if (claudeTTS) claudeTTS.stop(); } catch (e) { /* ignore */ }
    sayIdx = -1; if (!keep) { paused = false; readIdx = -1; } setSpeakUI(false); markLines();
  }
  function readStartIndex() {
    const top = textPane.getBoundingClientRect().top + 12;
    return Math.max(0, paraEls.findIndex(P => P.el.getBoundingClientRect().bottom > top));
  }
  async function startReading(from) {
    if (!paraEls.length) { chip('Nothing to read yet', 2500); return; }
    stopReading();
    xiPrime();
    const token = { stop: false }; reading = token; paused = false; setSpeakUI(true);
    try {
      for (let i = Number.isInteger(from) ? Math.max(0, Math.min(paraEls.length - 1, from)) : readStartIndex(); i < paraEls.length && !token.stop; i++) {
        sayIdx = readIdx = i; markLines(); setSpeakUI(true);
        const r = paraEls[i].el.getBoundingClientRect(), pr = textPane.getBoundingClientRect();
        if (r.top < pr.top || r.bottom > pr.bottom) scrollToEl(paraEls[i].el, 0.15);
        await speakText(paraEls[i].text, token, paraEls[i].lang);
      }
    } catch (e) {
      if (e && e.code === 'no_voice') {
        const nm = LANGS[(paraEls[sayIdx] && paraEls[sayIdx].lang) || S.lang].name;
        $('info').textContent = 'No ' + nm + ' voice is available here. Install one in your device settings (text-to-speech / spoken content).';
        chip('No ' + nm + ' voice on this device', 5000);
      }
    }
    if (reading === token) stopReading();
  }
  const jump = d => { const base = readIdx >= 0 ? readIdx : readStartIndex(); const to = base + d; if (to >= 0 && to < paraEls.length) startReading(to); else if (to >= paraEls.length) stopReading(); };
  $('pPrev').onclick = () => jump(-1);
  $('pNext').onclick = () => jump(1);
  $('pStop').onclick = () => stopReading();
  $('pPause').onclick = () => {
    if (paused) { const i = readIdx; paused = false; startReading(i); }       // resume at the start of the paragraph that was playing
    else if (reading) { const i = readIdx; stopReading(true); paused = true; readIdx = i; setSpeakUI(false); }
  };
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


  // ---------- page numbers in the corners and at the bottom/top, read in separate strips ----------
  const STRIP = 0.15;                                     // height of the top and bottom strips, as a fraction of the visible picture
  const stripC = document.createElement('canvas'), stripX = stripC.getContext('2d', { willReadFrequently: true });
  let stripTick = 0;
  function plausiblePage(n) {
    const ps = merger.doc.filter(e => e.page != null).map(e => e.page);
    return !ps.length || ps.some(p => Math.abs(p - n) <= 60);
  }
  /** OCR the top and bottom strip of `src` (video or image) stacked on one canvas; returns page-number candidates. */
  async function readPageStrips(src, vis) {
    const k = Math.min(1, 1300 / vis.w), W = Math.max(8, Math.round(vis.w * k)), h = Math.max(8, Math.round(vis.h * STRIP * k)), gap = 30;
    stripC.width = W; stripC.height = h * 2 + gap;
    stripX.fillStyle = '#fff'; stripX.fillRect(0, 0, W, stripC.height);
    stripX.drawImage(src, vis.x, vis.y, vis.w, vis.h * STRIP, 0, 0, W, h);
    stripX.drawImage(src, vis.x, vis.y + vis.h * (1 - STRIP), vis.w, vis.h * STRIP, 0, h + gap, W, h);
    const w = await ensureWorker();
    let data;
    try { await w.setParameters({ tessedit_pageseg_mode: '11' }); } catch (e) { /* keep the default mode */ }
    try { ({ data } = await w.recognize(stripC, {}, { blocks: true })); }
    finally { try { await w.setParameters({ tessedit_pageseg_mode: '3' }); } catch (e) { /* ignore */ } }
    let ls = data.lines;
    if (!ls && data.blocks) ls = data.blocks.flatMap(b => b.paragraphs.flatMap(p => p.lines));
    const best = {};
    for (const l of ls || []) {
      const text = String(l.text || '').replace(/\s+/g, ' ').trim();
      if (!text || !l.bbox) continue;
      const cy = (l.bbox.y0 + l.bbox.y1) / 2;
      const edge = cy < h + gap / 2 ? 'top' : 'bottom';
      if (cy > h && cy < h + gap) continue;
      const ws = (l.words || []).filter(x => x && x.text && x.text.trim() && x.bbox);
      const cf = ws.length ? ws.reduce((a, x) => a + (x.confidence == null ? 90 : x.confidence), 0) / ws.length : (l.confidence == null ? 90 : l.confidence);
      let n = RL.pageNumber(text);
      if (n == null && ws.length >= 2 && ws.length <= 7) {          // running header/footer such as "27  KAPITOLA PRVNI" or "Title 27"
        const a = ws[0], z = ws[ws.length - 1];
        if (/^\d{1,4}$/.test(a.text) && a.bbox.x1 < W * 0.22) n = Number(a.text);
        else if (/^\d{1,4}$/.test(z.text) && z.bbox.x0 > W * 0.78) n = Number(z.text);
      }
      if (!(n > 0 && n < 10000) || cf < 60 || !plausiblePage(n)) continue;
      if (!best[edge] || cf > best[edge].conf) best[edge] = { n, edge, conf: cf };
    }
    return Object.values(best);
  }

  /**
   * Second, digits-only look at the six corner/edge cells (top and bottom row, left/middle/right).
   * Each cell is enlarged, turned to high-contrast grey and read with a digit whitelist, which finds small,
   * faint or blurry page numbers that the general text pass overlooks.
   */
  const cellC = document.createElement('canvas'), cellX = cellC.getContext('2d', { willReadFrequently: true });
  async function readCornerDigits(src, vis) {
    const COLS = 3, cw = vis.w / COLS, ch = vis.h * STRIP * 1.15;
    const sc = Math.min(3, Math.max(1.2, 520 / cw)), W = Math.round(cw * sc), H = Math.round(ch * sc), gap = 36;
    cellC.width = W; cellC.height = H * 2 * COLS + gap * (2 * COLS - 1);
    cellX.fillStyle = '#fff'; cellX.fillRect(0, 0, cellC.width, cellC.height);
    const cells = [];
    let y = 0;
    for (const row of ['top', 'bottom']) for (let c = 0; c < COLS; c++) {
      cells.push({ row, y0: y, y1: y + H });
      cellX.drawImage(src, vis.x + c * cw, row === 'top' ? vis.y : vis.y + vis.h - ch, cw, ch, 0, y, W, H);
      y += H + gap;
    }
    // stretch contrast so faint print becomes dark on white
    const im = cellX.getImageData(0, 0, cellC.width, cellC.height), d = im.data;
    const hist = new Uint32Array(256);
    for (let i = 0; i < d.length; i += 4) { const g = (d[i] * 3 + d[i + 1] * 6 + d[i + 2]) / 10 | 0; d[i] = g; hist[g]++; }
    const tot = d.length / 4; let acc = 0, lo = 0, hi = 255;
    for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc > tot * 0.01) { lo = v; break; } }
    acc = 0; for (let v = 255; v >= 0; v--) { acc += hist[v]; if (acc > tot * 0.30) { hi = v; break; } }
    const span = Math.max(30, hi - lo);
    for (let i = 0; i < d.length; i += 4) { const g = d[i], v = Math.max(0, Math.min(255, (g - lo) * 255 / span)); d[i] = d[i + 1] = d[i + 2] = v; }
    cellX.putImageData(im, 0, 0);
    const w = await ensureWorker();
    let data;
    try { await w.setParameters({ tessedit_pageseg_mode: '11', tessedit_char_whitelist: '0123456789' }); } catch (e) { /* keep defaults */ }
    try { ({ data } = await w.recognize(cellC, {}, { blocks: true })); }
    finally { try { await w.setParameters({ tessedit_pageseg_mode: '3', tessedit_char_whitelist: '' }); } catch (e) { /* ignore */ } }
    let ls = data.lines;
    if (!ls && data.blocks) ls = data.blocks.flatMap(b => b.paragraphs.flatMap(p => p.lines));
    const best = {};
    for (const l of ls || []) {
      if (!l.bbox) continue;
      const cy = (l.bbox.y0 + l.bbox.y1) / 2, cell = cells.find(c => cy >= c.y0 - 6 && cy <= c.y1 + 6);
      if (!cell) continue;
      const txt = String(l.text || '').replace(/[\s.\-\u2013\u2014\u2022\u00b7|]/g, '');
      if (!/^[1-9]\d{0,3}$/.test(txt)) continue;                 // a page number is the only thing in its cell
      const ws = (l.words || []).filter(x => x && x.text);
      const cf = ws.length ? ws.reduce((a, x) => a + (x.confidence == null ? 70 : x.confidence), 0) / ws.length : (l.confidence == null ? 70 : l.confidence);
      const n = Number(txt), h = l.bbox.y1 - l.bbox.y0;
      if (cf < 40 || !plausiblePage(n) || h < H * 0.12 || h > H * 0.8) continue;
      if (!best[cell.row] || cf > best[cell.row].conf) best[cell.row] = { n, edge: cell.row, conf: cf };
    }
    return Object.values(best);
  }
  function applyPageSeen(c, once) {
    const near = merger.doc.some(e => e.page != null && e.page !== c.n && Math.abs(e.page - c.n) <= 2);   // the next or previous page: believe it at once
    const r = merger.notePage(c.n, c.edge, once || (near && c.conf >= 55) ? Math.max(c.conf, 90) : c.conf);
    if (r.status === 'added' || r.status === 'known') { stripPage = { n: c.n, edge: c.edge, at: Date.now() }; lastPage = c.n; }   // only confirmed numbers are shown
    if (r.status === 'added') { note(r.moved ? 'Page ' + c.n + ' is out of order: its text was moved next to page ' + r.near : 'Page ' + c.n + ' registered (' + (c.edge === 'top' ? 'top' : 'bottom') + ' of the page)'); renderReader(); persist(); }
    else if (r.status === 'noanchor') note('Page ' + c.n + ' seen, but no text of this page is read yet');
    else if (r.status === 'known' && stripPage) updateMeta();
    return r;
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
  const AR = { page: 0.70, spread: 1.42 };           // width / height of the capture frame in the still modes
  function guideRect() {
    const W = ov.width, H = ov.height;
    if (S.mode === 'live' || !AR[S.mode]) return { x: W * FR.x, y: H * FR.y, w: W * (1 - 2 * FR.x), h: H * (1 - 2 * FR.y) };
    const ar = AR[S.mode], m = 0.04;
    let w = W * (1 - 2 * m), h = w / ar;
    if (h > H * (1 - 2 * m)) { h = H * (1 - 2 * m); w = h * ar; }
    return { x: (W - w) / 2, y: (H - h) / 2, w, h };
  }
  function drawGuide() {
    const d = window.devicePixelRatio || 1, W = ov.width, H = ov.height, g = guideRect();
    octx.fillStyle = 'rgba(0,0,0,.32)';
    octx.beginPath(); octx.rect(0, 0, W, H); octx.rect(g.x, g.y, g.w, g.h); octx.fill('evenodd');
    octx.strokeStyle = 'rgba(255,255,255,.95)'; octx.lineWidth = 3 * d; octx.lineCap = 'round';
    octx.save(); octx.setLineDash([6 * d, 5 * d]); octx.strokeStyle = 'rgba(255,255,255,.55)'; octx.lineWidth = 1.5 * d;
    if (S.mode === 'live') {
      octx.strokeRect(2 * d, 2 * d, W - 4 * d, H * STRIP); octx.strokeRect(2 * d, H * (1 - STRIP), W - 4 * d, H * STRIP - 2 * d);
      octx.fillStyle = 'rgba(255,255,255,.85)'; octx.font = (11 * d) + 'px system-ui,sans-serif';
      octx.fillText('page no.', 8 * d, 16 * d); octx.fillText('page no.', 8 * d, H - 8 * d);
    } else if (S.mode === 'spread') {
      octx.beginPath(); octx.moveTo(g.x + g.w / 2, g.y); octx.lineTo(g.x + g.w / 2, g.y + g.h); octx.stroke();
      octx.fillStyle = 'rgba(255,255,255,.85)'; octx.font = (11 * d) + 'px system-ui,sans-serif';
      octx.fillText('fold', g.x + g.w / 2 + 4 * d, g.y + 14 * d);
    }
    octx.restore();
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
    if (v.kind === 'still') { if (running) drawGuide(); return; }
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
    const corrected = merger.changed !== seenChanged; seenChanged = merger.changed;
    if (r.moved) note('Page ' + r.moved.page + ' is lower than page ' + r.moved.near + ', so its text was moved in the right place');
    if (r.reordered) note('Line order corrected from the latest scan');
    if (r.added.length || corrected) renderReader(); else { markLines(); updateLatest(); updateMeta(); }
    if (r.added.length || r.visible.length || corrected) persist();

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
  /** How much the picture moved since the last tick (mean difference of two tiny frames, 0..255). No waiting involved. */
  let prevTiny = null, skips = 0;
  function motion() {
    const a = grab(); let diff = 0;
    if (prevTiny) { for (let i = 0; i < a.length; i++) diff += Math.abs(a[i] - prevTiny[i]); diff /= a.length; }
    prevTiny = a;
    return diff;
  }
  /** Where the visible camera view and the scan frame sit inside the raw video frame. */
  function liveGeom(vw, vh) {
    const W = ov.width, H = ov.height, s = Math.max(W / vw, H / vh);
    const visW = W / s, visH = H / s, vx = (vw - visW) / 2, vy = (vh - visH) / 2, gr = guideRect();
    return { s, ox: -vx * s, oy: -vy * s, vis: { x: vx, y: vy, w: visW, h: visH }, crop: { x: vx + gr.x / s, y: vy + gr.y / s, w: gr.w / s, h: gr.h / s } };
  }

  let loopGen = 0;
  async function tick(gen) {
    if (!running || gen !== loopGen || S.mode !== 'live') return;
    try {
      const vw = video.videoWidth, vh = video.videoHeight;
      if (vw && ov.width && !sheetOpen() && !bookOpenNow()) {
        // A normal hand tremor is fine: the voting in the merger copes with it. Only a violent swing is skipped, and never more than twice in a row.
        if (motion() > 32 && skips < 2) { skips++; chip('Moving a lot, reading as soon as it calms a little'); }
        else {
          skips = 0;
          const g = liveGeom(vw, vh), c = g.crop;
          const k = Math.min(1, 1400 / c.w);            // OCR sees exactly the area inside the frame
          oc.width = Math.round(c.w * k); oc.height = Math.round(c.h * k);
          octx2.drawImage(video, c.x, c.y, c.w, c.h, 0, 0, oc.width, oc.height);
          const lines = await recognizeLines(oc);
          const em = stripPage && Date.now() - stripPage.at < 10000 ? { page: stripPage.n, edge: stripPage.edge } : null;
          if (running) handle(merger.push(lines, { allowPartial: false, edgeMarker: em }), { kind: 'live', k, cx: c.x, cy: c.y, s: g.s, ox: g.ox, oy: g.oy });
          if (running) {                                          // alternate rounds: general strip text, then digits-only corner cells
            const full = stripTick++ % 3 === 2;          // the digits-only corner pass every round (cheap), the general strip text every third
            try { (await (full ? readPageStrips : readCornerDigits)(video, g.vis)).forEach(c2 => applyPageSeen(c2, false)); } catch (e) { /* page numbers are optional */ }
          }
          prevTiny = grab();
        }
      }
    } catch (e) { chip('OCR problem: ' + (e && e.message ? e.message : e), 4000); }
    setTimeout(() => tick(gen), 120);
  }

  async function startCamera() {
    if (locked) { chip('Text is locked. Tap the lock to scan again.', 3000); return; }
    $('app').classList.add('cam'); $('empty').hidden = true;
    photo.hidden = true;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: S.mode === 'live' ? 1920 : 3840 }, height: { ideal: S.mode === 'live' ? 1080 : 2160 } }, audio: false });
      try { await stream.getVideoTracks()[0].applyConstraints({ advanced: [{ focusMode: 'continuous' }] }); } catch (e) { /* not supported */ }
      video.srcObject = stream; video.hidden = false; await video.play();
      running = true; $('toggle').textContent = 'Pause';
      applyMode(); torchInit();
      chip(S.mode === 'live' ? 'Only text inside the bright frame is read' : 'Fit the ' + (S.mode === 'spread' ? 'two pages' : 'page') + ' into the frame, then tap the shutter', 4000);
      ensureWorker().then(() => startLoop()).catch(err => chip('Could not load OCR: ' + err.message, 6000));
    } catch (e) {
      running = false; $('toggle').textContent = 'Start';
      $('empty').hidden = false; $('app').classList.add('cam');
      $('emptyMsg').textContent = 'The live camera is not available here (blocked or not permitted). You can still read page by page with photos. Open this app on its own HTTPS address to use the live view.';
      chip('Live camera unavailable; use Photo', 6000);
    }
  }
  function stopCamera() {
    running = false; loopGen++; $('shutter').disabled = true; $('toggle').textContent = 'Start';
    if (stream) { stream.getTracks().forEach(t => t.stop()); stream = null; }
    video.hidden = true; octx.clearRect(0, 0, ov.width, ov.height);
    $('empty').hidden = false; chip('Paused'); updateLatest();
    if (photo.hidden) $('app').classList.remove('cam');
  }
  // layout while the camera pane is open: 'split' | 'cam' (camera covers the text) | 'text' (text covers the camera, which keeps reading)
  function applyLayout() {
    const L = S.layout === 'cam' || S.layout === 'text' ? S.layout : 'split';
    $('app').classList.toggle('fullcam', L === 'cam'); $('app').classList.toggle('fulltext', L === 'text');
    $('camFull').setAttribute('aria-pressed', String(L === 'cam')); $('camFull').innerHTML = L === 'cam' ? '&#10531;' : '&#10530;';
    $('camFull').setAttribute('aria-label', L === 'cam' ? 'Show the text again' : 'Camera full size');
    $('textFull').setAttribute('aria-pressed', String(L === 'text')); $('textFull').innerHTML = L === 'text' ? '&#10531;' : '&#10530;';
    $('textFull').setAttribute('aria-label', L === 'text' ? 'Show the camera again' : 'Text full size');
    sizeOverlay();
  }
  const setLayout = L => { S.layout = (S.layout === L ? 'split' : L); applySettings(); applyLayout(); };
  $('camFull').onclick = () => setLayout('cam');
  $('textFull').onclick = () => setLayout('text');
  $('camClose').onclick = () => { if (running) stopCamera(); photo.hidden = true; $('app').classList.remove('cam'); };
  function setLock(on) {
    locked = on;
    if (locked && running) stopCamera();
    $('lock').innerHTML = locked ? '&#128274;' : '&#128275;'; $('lock').classList.toggle('on', locked); $('lock').setAttribute('aria-pressed', String(locked));
    $('toggle').disabled = locked; $('photoBtn2').style.opacity = locked ? .45 : '';
    $('file2').disabled = locked; $('file').disabled = locked;
    chip(locked ? 'Locked: recognition is off and the text will not change.' : 'Unlocked: you can scan again.', 3500);
    persist();
  }
  $('lock').onclick = () => setLock(!locked);
  $('startBtn').onclick = startCamera;
  $('toggle').onclick = () => (running ? stopCamera() : startCamera());


  // ---------- capture modes: Live (continuous), Page (one shot per page), Spread (one shot, two pages) ----------
  function startLoop() { const g = ++loopGen; if (S.mode === 'live') tick(g); else stillLoop(g); }
  function applyMode() {
    const still = S.mode !== 'live';
    document.querySelectorAll('#modeSeg button').forEach(b => { b.classList.toggle('on', b.dataset.m === S.mode); b.setAttribute('aria-pressed', String(b.dataset.m === S.mode)); });
    $('app').classList.toggle('still', still);
    $('autoBtn').setAttribute('aria-pressed', String(!!S.auto)); $('autoBtn').textContent = S.auto ? 'Auto \u2713' : 'Auto';
    $('shutter').disabled = !running;
    sizeOverlay(); updateUndo();
  }
  async function setMode(m) {
    if (S.mode === m) return;
    S.mode = m; applySettings(); applyMode();
    const tr = stream && stream.getVideoTracks()[0];
    if (tr) { try { await tr.applyConstraints({ width: { ideal: m === 'live' ? 1920 : 3840 }, height: { ideal: m === 'live' ? 1080 : 2160 } }); } catch (e) { /* the camera keeps what it has */ } }
    if (running) { prevTiny = null; startLoop(); chip(m === 'live' ? 'Live reading: move along the text' : 'Fit the ' + (m === 'spread' ? 'two pages' : 'page') + ' into the frame, then tap the shutter', 4000); }
  }
  document.querySelectorAll('#modeSeg button').forEach(b => { b.onclick = () => setMode(b.dataset.m); });
  $('autoBtn').onclick = () => { S.auto = !S.auto; steady = 0; armed = true; applySettings(); applyMode(); chip(S.auto ? 'Auto: hold still over a page and it is captured; move or turn the page for the next one' : 'Auto shutter off', 4000); };

  // torch, where the camera has one
  let torchOn = false;
  function torchInit() {
    const tr = stream && stream.getVideoTracks()[0]; let ok = false;
    try { ok = !!(tr && tr.getCapabilities && tr.getCapabilities().torch); } catch (e) { /* ignore */ }
    torchOn = false; $('torch').hidden = !ok; $('torch').setAttribute('aria-pressed', 'false');
  }
  $('torch').onclick = async () => {
    const tr = stream && stream.getVideoTracks()[0]; if (!tr) return;
    try { await tr.applyConstraints({ advanced: [{ torch: !torchOn }] }); torchOn = !torchOn; $('torch').setAttribute('aria-pressed', String(torchOn)); $('torch').style.background = torchOn ? '#ffe28a' : ''; }
    catch (e) { chip('The flashlight is not available', 2500); }
  };

  // undo of the last still scans
  const undoStack = [];
  const snapshot = () => JSON.stringify({ doc: merger.doc.map(e => Object.assign({}, slim(e))), marks, ban: merger.ban, nextId: merger.nextId, cover: null });
  function updateUndo() { $('undoScan').hidden = !undoStack.length; }
  function pushUndo() { undoStack.push(snapshot()); if (undoStack.length > 6) undoStack.shift(); updateUndo(); }
  $('undoScan').onclick = () => {
    const sn = undoStack.pop(); if (!sn) return;
    const st = JSON.parse(sn);
    merger.doc = st.doc; merger.pending.length = 0; merger.lastVisible = []; merger.pageVotes.clear(); merger.hint = 0; merger.ban = st.ban || []; merger.nextId = st.nextId;
    marks = st.marks.filter(id => docIndex(id) >= 0); curId = null; curSet = new Set(); framePage = lastPage = null;
    renderReader(); persist(); updateUndo(); chip('Last scan undone', 2500);
  };

  // document filter: flatten uneven light and shadows, whiten the paper, darken the print (what scanner apps call a "document" filter)
  function enhance(src) {
    const W = src.width, H = src.height, out = document.createElement('canvas'); out.width = W; out.height = H;
    const ox = out.getContext('2d', { willReadFrequently: true });
    ox.drawImage(src, 0, 0);
    const im = ox.getImageData(0, 0, W, H), d = im.data, n = W * H;
    const gr = new Uint8Array(n);
    for (let i = 0, j = 0; j < n; i += 4, j++) gr[j] = (d[i] * 77 + d[i + 1] * 150 + d[i + 2] * 29) >> 8;
    const sw = Math.max(8, Math.round(W / 12)), sh = Math.max(8, Math.round(H / 12)), small = new Float32Array(sw * sh);
    for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) {                        // paper level of each block = a high percentile-like value (max of block means)
      const x0 = Math.floor(x * W / sw), x1 = Math.max(x0 + 1, Math.floor((x + 1) * W / sw)), y0 = Math.floor(y * H / sh), y1 = Math.max(y0 + 1, Math.floor((y + 1) * H / sh));
      let mx = 0; for (let yy = y0; yy < y1; yy += 2) for (let xx = x0; xx < x1; xx += 2) { const v = gr[yy * W + xx]; if (v > mx) mx = v; }
      small[y * sw + x] = mx;
    }
    const dil = new Float32Array(sw * sh);                                              // grow the maxima so thick print never darkens the paper estimate
    for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) {
      let m = 0; for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) { const yy = y + dy, xx = x + dx; if (yy >= 0 && yy < sh && xx >= 0 && xx < sw) m = Math.max(m, small[yy * sw + xx]); }
      dil[y * sw + x] = m;
    }
    const bc = document.createElement('canvas'); bc.width = sw; bc.height = sh;
    const bx = bc.getContext('2d'), bi = bx.createImageData(sw, sh);
    for (let k = 0; k < sw * sh; k++) { const v = Math.max(60, dil[k]); bi.data[k * 4] = bi.data[k * 4 + 1] = bi.data[k * 4 + 2] = v; bi.data[k * 4 + 3] = 255; }
    bx.putImageData(bi, 0, 0);
    const bg = document.createElement('canvas'); bg.width = W; bg.height = H;
    const bgx = bg.getContext('2d', { willReadFrequently: true }); bgx.imageSmoothingEnabled = true; bgx.imageSmoothingQuality = 'high'; bgx.drawImage(bc, 0, 0, W, H);
    const bd = bgx.getImageData(0, 0, W, H).data;
    for (let i = 0, j = 0; j < n; i += 4, j++) {
      let v = gr[j] * 255 / bd[i];
      v = (v - 70) * 255 / 150; v = v < 0 ? 0 : v > 255 ? 255 : v;
      d[i] = d[i + 1] = d[i + 2] = v;
    }
    ox.putImageData(im, 0, 0);
    return out;
  }

  /** x of the fold of a two-page picture, as a fraction of its width: the middle of the widest text-free band near the centre. */
  function findGutter(src) {
    const w = 400, h = Math.max(20, Math.round(src.height * w / src.width)), c = document.createElement('canvas'); c.width = w; c.height = h;
    const x = c.getContext('2d', { willReadFrequently: true }); x.drawImage(src, 0, 0, w, h);
    const px = x.getImageData(0, 0, w, h).data, act = new Float32Array(w), P = new Float32Array(w + 1);
    for (let y = 0; y < h; y++) {
      const g = i => (px[(y * w + i) * 4] * 77 + px[(y * w + i) * 4 + 1] * 150 + px[(y * w + i) * 4 + 2] * 29) >> 8;
      P[0] = 0; for (let i = 0; i < w; i++) P[i + 1] = P[i] + g(i);
      for (let i = 0; i < w; i++) { const a = Math.max(0, i - 10), b = Math.min(w, i + 11), mean = (P[b] - P[a]) / (b - a); if (g(i) < mean - 22) act[i]++; }
    }
    const sm = new Float32Array(w); for (let i = 0; i < w; i++) { let t = 0, k = 0; for (let j = Math.max(0, i - 3); j <= Math.min(w - 1, i + 3); j++) { t += act[j]; k++; } sm[i] = t / k / h; }
    const band = []; for (let i = Math.round(w * 0.2); i < Math.round(w * 0.8); i++) band.push(sm[i]);
    const med = band.slice().sort((a, b) => a - b)[band.length >> 1] || 0, thr = Math.max(0.012, med * 0.25);
    let best = null, run = null;
    for (let i = Math.round(w * 0.33); i <= Math.round(w * 0.67); i++) {
      if (sm[i] < thr) { if (!run) run = { a: i, b: i }; run.b = i; if (!best || run.b - run.a > best.b - best.a) best = { a: run.a, b: run.b }; } else run = null;
    }
    if (!best) return 0.5;
    return ((best.a + best.b) / 2 + 0.5) / w;
  }
  function splitSpread(src) {
    const fx = findGutter(src), gx = Math.round(src.width * fx), parts = [];
    for (const [a, b] of [[0, gx], [gx, src.width]]) {
      const c = document.createElement('canvas'); c.width = Math.max(8, b - a); c.height = src.height;
      c.getContext('2d').drawImage(src, a, 0, b - a, src.height, 0, 0, c.width, c.height); parts.push(c);
    }
    return { parts, fold: fx };
  }

  let busyShot = false, steady = 0, armed = true;
  function flash() { const f = $('flash'); f.classList.add('on'); requestAnimationFrame(() => requestAnimationFrame(() => f.classList.remove('on'))); }
  /** Read one picture (a page or a spread) as a single reliable look and add it to the book. */
  async function scanStill(src, opts) {
    pushUndo();
    const pages = opts.spread ? splitSpread(src).parts : [src];
    let added = 0, known = 0, pgs = [];
    for (let i = 0; i < pages.length; i++) {
      chip((pages.length > 1 ? 'Reading page ' + (i + 1) + ' of 2\u2026' : 'Reading\u2026'), 1);
      const work = S.filter !== false ? enhance(pages[i]) : pages[i];
      const lines = await recognizeLines(work);
      merger.need = 1;
      const before = merger.doc.filter(e => e.page == null).length;
      let r; try { r = merger.push(lines, { allowPartial: true }); } finally { merger.need = 3; }
      try {
        const whole = { x: 0, y: 0, w: work.width, h: work.height };
        const cands = (await readPageStrips(work, whole)).concat(await readCornerDigits(work, whole));
        cands.filter(c2 => c2.conf >= 55).forEach(c2 => { const q = applyPageSeen(c2, true); if (q.status === 'added' || q.status === 'known') pgs.push(c2.n); });
      } catch (e) { /* page numbers are optional */ }
      handle(r, { kind: 'still' }, true);
      added += merger.doc.filter(e => e.page == null).length - before; known += r.known || 0;
    }
    pgs = [...new Set(pgs)];
    if (!added && !known) { undoStack.pop(); updateUndo(); chip('No text found. Check the light and the frame, then try again.', 5000); return; }
    updateUndo(); curSet = new Set(); renderReader(); persist();
    chip((added ? added + ' new line' + (added > 1 ? 's' : '') : 'Nothing new') + (known ? ' \u00b7 ' + known + ' known' : '') + (pgs.length ? ' \u00b7 page ' + pgs.join(' + ') : ' \u00b7 no page number seen (tap a paragraph \u2192 Page no.)'), 6000);
    note(added ? 'Captured ' + added + ' new lines' : 'Nothing new in this capture');
  }
  async function captureStill() {
    if (locked) { chip('Text is locked. Tap the lock to scan again.', 3000); return; }
    const vw = video.videoWidth, vh = video.videoHeight;
    if (!running || !vw) return;
    if (busyShot) { chip('Still reading the previous capture\u2026', 1500); return; }
    busyShot = true; $('shutter').disabled = true; flash();
    try {
      const g = liveGeom(vw, vh), c = g.crop, k = Math.min(1, (S.mode === 'spread' ? 3600 : 2200) / c.w);
      const src = document.createElement('canvas'); src.width = Math.round(c.w * k); src.height = Math.round(c.h * k);
      src.getContext('2d').drawImage(video, c.x, c.y, c.w, c.h, 0, 0, src.width, src.height);
      await scanStill(src, { spread: S.mode === 'spread' });
    } catch (e) { chip('Capture failed: ' + (e && e.message ? e.message : e), 5000); }
    busyShot = false; $('shutter').disabled = !running; armed = false; steady = 0; prevTiny = null;
  }
  $('shutter').onclick = captureStill;
  /** Still modes: watch the picture for the Auto shutter (steady for ~1 s, then wait until the page is moved or turned). */
  async function stillLoop(gen) {
    if (!running || gen !== loopGen || S.mode === 'live') return;
    try {
      if (video.videoWidth && !sheetOpen() && !bookOpenNow() && !busyShot) {
        const m = motion();
        if (!armed) { if (m > 7) { armed = true; steady = 0; } }
        else if (S.auto) {
          if (m < 2.5) steady += 150; else steady = 0;
          if (steady >= 1000) { steady = 0; captureStill(); }
          else if (steady > 300) chip('Hold steady\u2026', 400);
        }
      }
    } catch (e) { /* keep watching */ }
    setTimeout(() => stillLoop(gen), 150);
  }

  // ---------- photo mode (one page per photo) ----------
  async function onPhoto(ev) {
    const files = [...(ev.target.files || [])]; ev.target.value = '';
    if (!files.length) return;
    if (locked) { chip('Text is locked. Tap the lock to scan again.', 3000); return; }
    running = false; loopGen++; $('toggle').textContent = 'Start'; $('shutter').disabled = true;
    if (stream) { stream.getTracks().forEach(t => t.stop()); stream = null; }
    video.hidden = true; $('empty').hidden = true; $('app').classList.add('cam');
    const spread = S.mode === 'spread';
    try {
      for (let n = 0; n < files.length; n++) {
        chip('Reading photo' + (files.length > 1 ? ' ' + (n + 1) + ' of ' + files.length : '') + '\u2026', 1);
        let bmp; try { bmp = await createImageBitmap(files[n], { imageOrientation: 'from-image' }); } catch (e) { bmp = await createImageBitmap(files[n]); }
        const k = Math.min(1, (spread ? 3600 : 2400) / bmp.width), c = document.createElement('canvas');
        c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
        c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
        const pv = document.createElement('canvas'); const pk = Math.min(1, 900 / c.width); pv.width = Math.round(c.width * pk); pv.height = Math.round(c.height * pk);
        pv.getContext('2d').drawImage(c, 0, 0, pv.width, pv.height); photo.src = pv.toDataURL('image/jpeg', 0.7); photo.hidden = false;
        await scanStill(c, { spread });
      }
      setTimeout(() => { if (!running) { photo.hidden = true; $('app').classList.remove('cam'); } }, 9000);
    } catch (e) {
      merger.need = 3; chip('Could not read photo: ' + (e && e.message ? e.message : e), 6000);
    }
  }
  $('file').onchange = onPhoto; $('file2').onchange = onPhoto;

  // ---------- boot ----------
  applySettings(); updateTidyUI(); refreshXi();
  if (locked) setLock(true);
  applyMode(); applyLayout();
  renderReader();
  if (pos != null) { const el = spans.get(pos); if (el) textPane.scrollTop += el.getBoundingClientRect().top - (textPane.getBoundingClientRect().top + 4); }
  if (merger.doc.length) chip('Saved text: ' + merger.doc.filter(e => e.page == null).length + ' lines. Show the page to continue.');
  window.__rl = { merger, renderReader, S, enhance, findGutter, splitSpread, scanStill };   // handy for debugging in the console
})();
