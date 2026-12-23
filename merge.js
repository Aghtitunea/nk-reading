/* NK_Reading: frame merging and reflow. Pure functions, no DOM, testable in Node. */
(function (root) {
  'use strict';

  const LIG = { '\ufb01': 'fi', '\ufb02': 'fl', '\ufb00': 'ff', '\ufb03': 'ffi', '\ufb04': 'ffl', '\ufb05': 'st', '\ufb06': 'st' };

  /** Tidy one OCR line: ligatures, soft hyphens, whitespace. */
  function clean(s) {
    return String(s)
      .replace(/[\ufb00-\ufb06]/g, c => LIG[c])
      .replace(/\u00ad$/, '-')
      .replace(/\u00ad/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function norm(s) {
    return s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  }

  // Levenshtein distance, two-row version.
  function lev(a, b) {
    if (a === b) return 0;
    if (!a.length) return b.length;
    if (!b.length) return a.length;
    let prev = new Array(b.length + 1), cur = new Array(b.length + 1);
    for (let j = 0; j <= b.length; j++) prev[j] = j;
    for (let i = 1; i <= a.length; i++) {
      cur[0] = i;
      for (let j = 1; j <= b.length; j++) {
        const c = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
        cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + c);
      }
      const t = prev; prev = cur; cur = t;
    }
    return prev[b.length];
  }

  function sim(a, b) {
    const m = Math.max(a.length, b.length);
    if (!m) return 1;
    if (Math.abs(a.length - b.length) > 0.3 * m) return 0;
    return 1 - lev(a, b) / m;
  }

  // ---------- page numbers ----------
  const PAGE_RE = [
    /^[\s\-\u2013\u2014\u2212.\u00b7\u2022|\u2039\u00ab<(\[]*(\d{1,3})[\s\-\u2013\u2014\u2212.\u00b7\u2022|\u203a\u00bb>)\]]*$/,
    /^(?:strana|str\.?|str\u00e1nka|page|pag\.?|pp?\.|s\.|seite)\s*(\d{1,4})(?:\s*(?:\/|z|of|sur|von)\s*\d{1,4})?\.?$/i,
  ];
  /** Page number if the whole line is just a page number, else null. */
  function pageNumber(text) {
    const s = String(text).trim();
    if (!s || s.length > 16) return null;
    for (const re of PAGE_RE) {
      const m = re.exec(s);
      if (m) { const n = Number(m[1]); if (n > 0) return n; }
    }
    return null;
  }

  /**
   * Score how well line `a` (new) matches entry `b`.
   * rel: 'eq' same line; 'frag' a is only a fragment of b; 'full' a is longer and b is the fragment.
   */
  function score(a, b) {
    if (a.page != null || b.page != null) return { s: a.page === b.page ? 1 : 0, rel: 'eq' };
    const an = a.n, bn = b.n;
    let s = sim(an, bn), rel = 'eq';
    const da = an.match(/\d+/g), db = bn.match(/\d+/g);
    if (da && db && da.length === db.length && da.join(' ') !== db.join(' ')) return { s: Math.min(s, 0.6), rel };
    const sh = Math.min(an.length, bn.length), lo = Math.max(an.length, bn.length);
    if (s < 0.9 && sh >= 10 && sh >= 0.4 * lo && sh < 0.9 * lo) {
      const aShort = an.length <= bn.length;
      const short = aShort ? an : bn, long = aShort ? bn : an, k = short.length;
      let f = 0;
      if (long.includes(short)) f = 0.97;
      else {
        f = Math.max(
          sim(short, long.slice(0, k)), sim(short, long.slice(long.length - k)),
          sim(short, long.slice(0, k + 2)), sim(short, long.slice(long.length - k - 2)));
      }
      if (f >= 0.9 && f > s) { s = f * 0.99; rel = aShort ? 'frag' : 'full'; }
    }
    return { s, rel };
  }

  /**
   * Merger keeps the confirmed text of a book (doc) and a pool of candidate
   * lines (pending). A candidate becomes confirmed after it has been seen in
   * `need` frames. Lines cut off at the edge of the scan frame (partial) are only
   * used to recognise text that is already known, never to add new text.
   */
  class Merger {
    constructor(opts) {
      opts = opts || {};
      this.need = opts.need || 3;
      this.thresh = opts.thresh || 0.82;
      this.minConf = opts.minConf == null ? 55 : opts.minConf;
      this.ttl = opts.ttl || 6;
      this.doc = opts.doc || [];      // confirmed entries
      this.pending = [];
      this.frame = 0;
      this.nextId = this.doc.reduce((m, e) => Math.max(m, e.id + 1), 1);
      this.hint = 0;                  // doc index of the last match, to narrow the search
      this.pageVotes = new Map();     // page numbers seen in the top/bottom strips, waiting for confirmation
      this.lastVisible = [];          // text entries seen in the latest frame, top to bottom
      this.orderVotes = new Map();    // proposed re-orderings, confirmed by a second look
      this.ban = opts.ban || [];      // normalised texts of lines the reader deleted by hand: never added again
      this.changed = 0;               // bumped whenever stored text or order changes (the app uses it to know when things have settled)
    }


    // ---- manual corrections by the reader ----
    _idx(id) { return this.doc.findIndex(e => e.id === id); }
    /** Replace the wording of the lines `ids` (in book order) by `texts`; extra texts are inserted after the last line, missing ones are removed. */
    editLines(ids, texts) {
      const es = ids.map(id => this.doc[this._idx(id)]).filter(e => e && e.page == null);
      texts = texts.map(t => clean(t)).filter(Boolean);
      if (!es.length || !texts.length) return false;
      es.forEach((e, i) => {
        if (i < texts.length) { e.text = texts[i]; e.n = norm(texts[i]); e.man = true; e.vars = null; e.conf = 100; }
      });
      if (texts.length > es.length) {
        let at = this._idx(es[es.length - 1].id) + 1;
        for (const t of texts.slice(es.length)) { const src = es[es.length - 1]; this.doc.splice(at++, 0, { id: this.nextId++, text: t, n: norm(t), conf: 100, man: true, wh: src.wh, ind: src.ind, hh: src.hh, cen: src.cen }); }
      }
      if (texts.length < es.length) this.removeIds(es.slice(texts.length).map(e => e.id), false);
      this.changed++; return true;
    }
    removeIds(ids, ban) {
      for (const id of ids) {
        const i = this._idx(id); if (i < 0) continue;
        const e = this.doc[i];
        if (ban !== false && e.page == null && e.n && e.n.length >= 4) this.ban.push(e.n);
        this.doc.splice(i, 1);
      }
      if (this.ban.length > 300) this.ban.splice(0, this.ban.length - 300);
      this.lastVisible = this.lastVisible.filter(e => this.doc.includes(e)); this.hint = 0; this.changed++;
    }
    setRole(ids, role) { for (const id of ids) { const e = this.doc[this._idx(id)]; if (e && e.page == null) { if (role) e.role = role; else delete e.role; } } this.changed++; }
    setBreak(id, v) { const e = this.doc[this._idx(id)]; if (e) { if (v) e.brk = v; else delete e.brk; this.changed++; } }
    /** Put page marker n before line `id` (edge 'top') or after it (edge 'bottom'). An existing marker with the same number is moved. */
    putPage(n, edge, id) {
      n = Math.round(n); if (!(n > 0 && n < 10000)) return null;
      const old = this.doc.findIndex(e => e.page === n); if (old >= 0) this.doc.splice(old, 1);
      let i = this._idx(id); if (i < 0) return null;
      if (edge !== 'top') i++;
      const e = { id: this.nextId++, text: String(n), n: 'page ' + n, conf: 100, page: n, edge: edge === 'top' ? 'top' : 'bottom', man: true };
      this.doc.splice(i, 0, e); this.pageVotes.clear(); this.changed++; return e;
    }
    renumberPage(id, n) { const e = this.doc[this._idx(id)]; if (!e || e.page == null || !(n > 0 && n < 10000)) return false; e.page = Math.round(n); e.text = String(e.page); e.n = 'page ' + e.page; e.man = true; this.changed++; return true; }

    /** The lines that belong to the page marker at doc[i]: the run before a footer number, or the run after a header number. */
    _unit(i) {
      const d = this.doc;
      if ((d[i].edge || 'bottom') === 'top') { let b = i + 1; while (b < d.length && d[b].page == null) b++; return { a: i, b }; }
      let a = i; while (a > 0 && d[a - 1].page == null) a--;
      return { a, b: i + 1 };
    }

    /**
     * Keep pages in numeric order: if the page just registered is lower than a page that sits before it in the book
     * (you scanned page 26 after page 27), its text is moved in front of that page; if it is higher than a page that
     * sits after it, it moves behind that page. Returns the page it was placed next to, or null.
     */
    _placePage(e) {
      const d = this.doc, i = d.indexOf(e);
      if (i < 0) return null;
      const U = this._unit(i), n = e.page;
      const others = [];
      d.forEach((m, j) => { if (m.page != null && j !== i) others.push(Object.assign(this._unit(j), { page: m.page })); });
      let before = null, after = null;
      for (const V of others) if (V.a < U.a && V.b <= U.a && V.page > n && (!before || V.a < before.a)) before = V;
      for (const X of others) if (X.a >= U.b && X.page < n && (!after || X.b > after.b)) after = X;
      const len = U.b - U.a;
      if (before) { const seg = d.splice(U.a, len); d.splice(before.a, 0, ...seg); this.changed++; return before.page; }
      if (after) { const seg = d.splice(U.a, len); d.splice(after.b - len, 0, ...seg); this.changed++; return after.page; }
      return null;
    }

    /** Remember every wording of a line with its confidence; the wording with the most total confidence wins, so later better scans correct earlier ones. */
    _reading(e, k) {
      const v = e.vars || (e.vars = new Map([[e.text, { s: e.conf || 60 }]]));
      const r = v.get(k.text) || { s: 0 };
      r.s += k.conf; v.set(k.text, r);
      if (v.size > 8) { let lo = null; for (const [t, x] of v) if (t !== e.text && (!lo || x.s < v.get(lo).s)) lo = t; if (lo) v.delete(lo); }
      let bt = e.text, bs = v.get(e.text) ? v.get(e.text).s : -1;
      for (const [t, x] of v) if (x.s > bs) { bs = x.s; bt = t; }
      if (bt !== e.text) { e.text = bt; e.n = norm(bt); e.conf = Math.max(e.conf || 0, k.conf); this.changed++; }
    }

    /**
     * If the lines of this frame, read top to bottom, sit in a different order in the book, the frame wins once a
     * second look agrees: the same slots are refilled in the order the camera sees them.
     */
    _fixOrder(seq) {
      if (seq.length < 2) return false;
      const idx = seq.map(e => this.doc.indexOf(e));
      if (idx.some(i => i < 0)) return false;
      let ok = true; for (let i = 1; i < idx.length; i++) if (idx[i] < idx[i - 1]) ok = false;
      if (ok) return false;
      const key = seq.map(e => e.id).join(',');
      const v = this.orderVotes.get(key) || { votes: 0, last: -1 };
      if (v.last !== this.frame) v.votes++;
      v.last = this.frame;
      this.orderVotes.set(key, v);
      for (const [k2, x] of this.orderVotes) if (this.frame - x.last > 14) this.orderVotes.delete(k2);
      if (v.votes < 2) return false;
      const slots = idx.slice().sort((a, b) => a - b);
      seq.forEach((e, i) => { this.doc[slots[i]] = e; });
      this.orderVotes.delete(key); this.changed++;
      return true;
    }

    /** Count this reading of a candidate line and keep the most frequent wording (ties: higher confidence). */
    _variant(p, k, w) {
      const v = p.vars.get(k.text) || { c: 0, conf: 0, n: k.n, wh: k.wh, ind: k.ind };
      v.c += w; v.conf = Math.max(v.conf, k.conf); v.wh = k.wh; v.ind = k.ind;
      p.vars.set(k.text, v);
      let bt = null, bv = null;
      for (const [t, x] of p.vars) if (!bv || x.c > bv.c || (x.c === bv.c && x.conf > bv.conf)) { bt = t; bv = x; }
      p.text = bt; p.n = bv.n; p.conf = bv.conf; p.wh = bv.wh; p.ind = bv.ind;
    }

    needFor(p) { return p.conf >= 88 ? Math.max(1, this.need - 1) : this.need; }

    _findDoc(k, used) {
      const d = this.doc;
      if (!d.length) return null;
      if (k.page != null) {          // a page number is known if it is anywhere in the book
        for (let i = 0; i < d.length; i++) if (d[i].page === k.page) return { i, s: 1, rel: 'eq' };
        return null;
      }
      let best = null;
      const scan = (a, b) => {
        for (let i = a; i < b; i++) {
          if (used && used.has(i)) continue;
          const m = score(k, d[i]);
          if (!best || m.s > best.s) best = { i, s: m.s, rel: m.rel };
        }
      };
      const lo = Math.max(0, this.hint - 40), hi = Math.min(d.length, this.hint + 80);
      scan(lo, hi);
      if ((!best || best.s < this.thresh) && d.length <= 600) { scan(0, lo); scan(hi, d.length); }
      return best && best.s >= this.thresh ? best : null;
    }

    /**
     * lines: [{text, conf, x0, y0, x1, y1, partial}] top to bottom.
     * Returns {added, visible, waiting, skipped, pages, known, dupes, furthest, pending}.
     */
    push(lines, opts) {
      opts = opts || {};
      const allowPartial = !!opts.allowPartial;
      this.frame++;

      // scale-free layout hints, measured inside this frame only
      const geo = lines.filter(l => l.y1 > l.y0 && l.x1 > l.x0);
      const hs = geo.map(l => l.y1 - l.y0).sort((a, b) => a - b);
      const fh = hs.length ? Math.max(8, hs[hs.length >> 1]) : 20;
      const xs = geo.map(l => l.x0).sort((a, b) => a - b);
      const ref = xs.length >= 4 ? xs[Math.floor(xs.length * 0.3)] : null;
      const rich = geo.length >= 4;

      const gx0 = geo.length ? Math.min(...geo.map(l => l.x0)) : 0, gx1 = geo.length ? Math.max(...geo.map(l => l.x1)) : 1;
      const keep = [];
      for (const l of lines) {
        const text = clean(l.text || '');
        if (!text) continue;
        const pg = pageNumber(text);
        const n = pg != null ? 'page ' + pg : norm(text);
        if (pg == null && n.length < 4) continue;
        if (pg == null && this.ban.length && this.ban.some(b => sim(b, n) >= 0.9)) continue;
        if (l.conf != null && l.conf < (pg != null ? 40 : this.minConf)) continue;
        const partial = !!l.partial;
        keep.push({
          l, text, n, page: pg, partial, conf: l.conf == null ? 0 : l.conf,
          wh: partial ? null : (l.x1 - l.x0) / fh,
          ind: partial || ref == null ? null : (l.x0 - ref) / fh,
          hh: partial || !(l.y1 > l.y0) ? null : (l.y1 - l.y0) / fh,                           // height relative to the body text of this frame
          cen: partial || !(l.x1 > l.x0) || gx1 - gx0 < fh * 6 ? null : ((l.x0 + l.x1) / 2 - (gx0 + gx1) / 2) / (gx1 - gx0),   // 0 = centred
        });
      }
      // empty space above/below each line, in line heights (only between lines that were both read whole)
      for (let i = 0; i < keep.length; i++) {
        const a = keep[i], pv = keep[i - 1], nx = keep[i + 1];
        a.gu = pv && !pv.partial && !a.partial && pv.l.y1 != null ? (a.l.y0 - pv.l.y1) / fh : null;
        a.gd = nx && !nx.partial && !a.partial && nx.l.y0 != null ? (nx.l.y0 - a.l.y1) / fh : null;
        a.top1 = i === 0 && rich; a.rich = rich;
      }

      // a lone number inside the text frame is a page number only as its first or last line
      for (let i = 0; i < keep.length; i++) {
        if (keep[i].page == null) continue;
        if (i === keep.length - 1) keep[i].edge = 'bottom';
        else if (i === 0) keep[i].edge = 'top';
        else keep[i].drop = true;
      }
      for (let i = keep.length - 1; i >= 0; i--) if (keep[i].drop) keep.splice(i, 1);

      const added = [], skipped = [], pages = [];
      let known = 0, dupes = 0;
      const ent = new Array(keep.length).fill(null);
      const cand = new Array(keep.length).fill(null);
      const used = new Set();         // doc entries already claimed by a line of this frame: two lines of one frame are never the same line

      // pass 1: match against confirmed text, vote for candidates
      keep.forEach((k, i) => {
        const m = this._findDoc(k, used);
        if (m) {
          used.add(m.i);
          const e = this.doc[m.i];
          if (e.man && e.page == null) { /* corrected by hand: scans never overwrite it */ }
          else if (!k.partial && m.rel === 'full') {
            e.text = k.text; e.n = k.n; e.conf = k.conf; e.wh = k.wh; e.ind = k.ind; e.vars = null; this.changed++;
          } else if (!k.partial && m.rel === 'eq' && e.page == null) {
            this._reading(e, k);
          }
          if (rich && !k.partial && k.ind != null && e.page == null) { e.wh = k.wh; e.ind = k.ind; }
          if (rich && !k.partial && e.page == null) {
            if (k.hh != null) e.hh = k.hh;
            if (k.cen != null) e.cen = k.cen;
            if (k.gu != null) e.gu = k.gu;
            if (k.gd != null) e.gd = k.gd;
            if (k.top1) e.t1 = (e.t1 || 0) + 1; else e.nt = (e.nt || 0) + 1;   // always the topmost line whenever seen = running header
          }
          e.box = k.l; this.hint = m.i; ent[i] = e; known++;
          if (e.page != null) pages.push(e.page);
          return;
        }
        if (k.partial && !allowPartial) { skipped.push({ box: k.l }); return; }
        let p = null, pm = null;
        for (const q of this.pending) {
          if (q.last === this.frame) continue;      // already voted by another line of this frame
          const m2 = score(k, q);
          if (!pm || m2.s > pm.s) { pm = m2; p = q; }
        }
        if (p && pm.s >= this.thresh) {
          if (p.last !== this.frame) p.votes++;
          p.last = this.frame;
          if (!k.partial) this._variant(p, k, pm.rel === 'full' ? 2 : 1);
          p.l = k.l;
        } else {
          p = { text: k.text, n: k.n, page: k.page, edge: k.edge, conf: k.conf, votes: 1, last: this.frame, l: k.l, wh: k.wh, ind: k.ind, hh: k.hh, cen: k.cen, gu: k.gu, gd: k.gd, t1: k.top1 ? 1 : 0, nt: k.top1 || !k.rich ? 0 : 1, vars: new Map() };
          if (!k.partial) this._variant(p, k, 1);
          this.pending.push(p);
        }
        cand[i] = p;
      });

      // pass 2: confirm candidates that have enough votes, in reading order
      keep.forEach((k, i) => {
        const p = cand[i];
        if (!p || p.votes < this.needFor(p)) return;
        let at = -1;
        for (let j = i - 1; j >= 0 && at < 0; j--) if (ent[j]) at = this.doc.indexOf(ent[j]) + 1;
        for (let j = i + 1; j < keep.length && at < 0; j++) if (ent[j]) at = this.doc.indexOf(ent[j]);
        if (at < 0) {
          const mi = opts.edgeMarker ? this.doc.findIndex(e2 => e2.page === opts.edgeMarker.page && (e2.edge || 'bottom') === opts.edgeMarker.edge) : -1;
          at = mi >= 0 ? (opts.edgeMarker.edge === 'top' ? mi + 1 : mi) : this.doc.length;   // above a footer number, below a header number
        }
        // duplicate guard: a slightly different reading of a line that sits right here already
        let dup = null;
        for (let j = Math.max(0, at - 6); j < Math.min(this.doc.length, at + 6) && !dup; j++) {
          if (!added.includes(this.doc[j]) && score(p, this.doc[j]).s >= 0.8) dup = this.doc[j];
        }
        const pi = this.pending.indexOf(p);
        if (pi < 0) { cand[i] = null; return; }     // already confirmed by an identical line in this frame
        this.pending.splice(pi, 1);
        cand[i] = null;
        if (dup) { dup.box = k.l; ent[i] = dup; dupes++; known++; return; }
        const e = {
          id: this.nextId++, text: p.text, n: p.n, conf: p.conf, page: p.page, edge: p.edge,
          wh: p.wh, ind: p.ind, hh: p.hh, cen: p.cen, gu: p.gu, gd: p.gd, t1: p.t1, nt: p.nt, box: k.l,
        };
        this.doc.splice(at, 0, e);
        ent[i] = e; added.push(e);
        if (e.page != null) pages.push(e.page);
        this.hint = at;
      });

      this.pending = this.pending.filter(q => this.frame - q.last <= this.ttl);

      let furthest = -1;
      const visible = [], waiting = [];
      ent.forEach((e, i) => {
        if (e) {
          visible.push({ entry: e, box: keep[i].l, isNew: added.includes(e) });
          const di = this.doc.indexOf(e);
          if (di > furthest) furthest = di;
        } else if (cand[i]) {
          waiting.push({ box: keep[i].l, votes: cand[i].votes, need: this.needFor(cand[i]) });
        }
      });
      this.lastVisible = visible.map(v => v.entry).filter(e => e.page == null);
      const reordered = this._fixOrder(this.lastVisible.filter((e, i, a) => a.indexOf(e) === i));
      if (added.length) this.changed++;
      let moved = null;
      for (const e of added) if (e.page != null) { const near = this._placePage(e); if (near != null) moved = { page: e.page, near }; }
      return { moved, reordered, added, visible, waiting, skipped, pages, known, dupes, furthest, pending: this.pending.length };
    }

    /**
     * A page number read from the top or bottom strip of the view (corners, headers, footers).
     * It is confirmed after two sightings, then placed after the last line of the frame (bottom)
     * or before the first (top), so the text carries its page numbers.
     * status: known | added | waiting | noanchor | ignored
     */
    notePage(n, edge, conf) {
      if (!(n > 0 && n < 10000)) return { status: 'ignored' };
      const have = this.doc.find(e => e.page === n);
      if (have) return { status: 'known', entry: have };
      const key = n + ':' + edge;
      const v = this.pageVotes.get(key) || { votes: 0, last: -1 };
      if (v.last !== this.frame) v.votes++;
      v.last = this.frame;
      this.pageVotes.set(key, v);
      for (const [k2, x] of this.pageVotes) if (this.frame - x.last > 14) this.pageVotes.delete(k2);
      if (v.votes < 2 && conf < 88) return { status: 'waiting', votes: v.votes };
      const idx = this.lastVisible.map(e => this.doc.indexOf(e)).filter(i => i >= 0);
      if (!idx.length) return { status: 'noanchor' };
      const at = edge === 'top' ? Math.min(...idx) : Math.max(...idx) + 1;
      const e = { id: this.nextId++, text: String(n), n: 'page ' + n, conf, page: n, edge };
      this.doc.splice(at, 0, e);
      this.pageVotes.delete(key);
      const movedNear = this._placePage(e);
      return { status: 'added', entry: e, moved: movedNear != null, near: movedNear };
    }
  }

  const pct = (arr, p) => {
    if (!arr.length) return null;
    const s = arr.slice().sort((a, b) => a - b);
    return s[Math.min(s.length - 1, Math.floor(s.length * p))];
  };

  /**
   * Turn confirmed lines into blocks. A block is either a paragraph
   * {segs:[{id, text, glue}]} or a page marker {page, id}. Lines are joined into
   * paragraphs, hyphenated words are repaired, and breaks come from line length,
   * indent and sentence endings measured scale-free (in line heights).
   */
  const digitless = t => norm(t).replace(/\d+/g, '').replace(/\s+/g, ' ').trim();
  /** Set of entry ids that are running headers: always the topmost line when seen, short, with a gap below; or repeating such lines. */
  function runningHeaders(doc) {
    const cand = doc.filter(e => e.page == null && !e.role && e.t1 > 0 && !(e.nt > 1) && e.text.length <= 70);
    const out = new Set();
    const whs = doc.filter(e => e.page == null && e.wh != null && isFinite(e.wh)).map(e => e.wh), W = whs.length >= 4 ? pct(whs, 0.8) : null;
    const shortLine = e => !W || e.wh == null || e.wh < 0.75 * W;                 // a header is shorter than a full text line
    for (const e of doc) if (e.role === 'run' && e.page == null) out.add(e.id);
    for (const e of cand) if (!e.role && !(e.nt > 0) && !(e.hh >= 1.3) && e.gd != null && e.gd >= 1.4 && shortLine(e)) out.add(e.id);
    for (let i = 0; i < cand.length; i++) for (let j = i + 1; j < cand.length; j++) {
      const a = cand[i], b = cand[j];
      if (sim(digitless(a.text), digitless(b.text)) >= 0.88 && digitless(a.text).length >= 3 && shortLine(a) && shortLine(b)) { out.add(a.id); out.add(b.id); }
    }
    return out;
  }
  function isHeading(e) {
    if (e.role) return e.role === 'head';                                                        // the reader's own decision wins
    const t = e.text.trim(); if (t.length < 2 || t.length > 90) return false;
    const letters = t.replace(/[^\p{L}]/gu, ''), upper = letters.replace(/[^\p{Lu}]/gu, '');
    const caps = letters.length >= 3 && upper.length / letters.length >= 0.85;
    if (e.hh != null && e.hh >= 1.3) return true;                                                  // taller type than the body
    const spaced = e.gu != null && e.gd != null && e.gu >= 1.2 && e.gd >= 1.2;                       // alone on its own space
    if (spaced && t.length <= 60 && !/[.,;:]$/.test(t) && ((e.cen != null && Math.abs(e.cen) <= 0.1) || caps)) return true;
    return false;
  }

  function reflow(doc) {
    const out = [];
    const hdrs = runningHeaders(doc);
    const textE = doc.filter(e => e.page == null);
    const whs = textE.map(e => e.wh).filter(v => v != null && isFinite(v));
    const W = whs.length >= 5 ? pct(whs, 0.8) : null;
    const L = pct(textE.map(e => e.text.length), 0.8) || 60;
    const shortBy = (e, f) => (W && e.wh != null ? e.wh < f * W : e.text.length < f * L);

    let cur = null, prev = null;
    for (const e of doc) {
      if (e.page != null) { out.push({ page: e.page, id: e.id, edge: e.edge || 'bottom' }); cur = null; prev = null; continue; }
      const text = e.text.trim();
      if (!text) continue;
      if (hdrs.has(e.id)) { out.push({ run: true, id: e.id, text }); cur = null; prev = null; continue; }
      if (isHeading(e)) {
        const last = out[out.length - 1];
        if (last && last.head && last.lastId === prev_id(doc, e)) { last.segs.push({ id: e.id, text, glue: false }); last.lastId = e.id; }
        else out.push({ head: true, segs: [{ id: e.id, text, glue: false }], lastId: e.id });
        cur = null; prev = null; continue;
      }
      let brk = !cur;
      if (!brk) {
        const ended = /[.!?\u2026:;\u00bb"\u201d')\]]\s*$/.test(prev.text);
        const indent = e.ind != null && e.ind > 0.9;
        const dialogue = /^[\u2013\u2014-]\s?\p{L}/u.test(text);
        const startsUp = /^[\p{Lu}\p{N}\u201e"\u201c\u00ab\u2013\u2014-]/u.test(text);
        brk = (ended && (indent || shortBy(prev, 0.72) || dialogue)) ||
          (shortBy(prev, 0.45) && startsUp && !/[,;]\s*$/.test(prev.text) && !/\p{L}[-\u2010\u2011]$/u.test(prev.text));
        if (brk && /^\p{Ll}/u.test(text)) brk = false;      // a lowercase start continues the sentence
        if (e.brk === 'split') brk = true; else if (e.brk === 'join') brk = false;       // the reader's own decision wins
      }
      if (brk) { cur = { segs: [] }; out.push(cur); }
      const last = cur.segs[cur.segs.length - 1];
      let glue = false;
      if (!brk && last && /\p{L}[-\u2010\u2011]$/u.test(last.text) && /^\p{Ll}/u.test(text)) {
        last.text = last.text.slice(0, -1);       // join the hyphenated word
        last.glue = true;
      }
      cur.segs.push({ id: e.id, text, glue });
      prev = e;
    }
    // Page starts: a number at the bottom names the paragraphs since the previous marker,
    // a number at the top names the paragraphs after it.
    let lastM = -1;
    for (let i = 0; i < out.length; i++) {
      const b = out[i];
      if (b.page == null) continue;
      if (b.edge === 'top') {
        const nx = out[i + 1];
        if (nx && nx.segs && !nx.head && nx.startsPage == null) nx.startsPage = b.page;
      } else {
        const first = out.slice(lastM + 1, i).find(x => x.segs && !x.head);
        if (first && first.startsPage == null) first.startsPage = b.page;
      }
      lastM = i;
    }
    return out;
  }

  function prev_id(doc, e) { const i = doc.indexOf(e); return i > 0 ? doc[i - 1].id : null; }

  /** Page of the text line at doc[i]: {page, how: 'end'|'start'|'after'|'before'} or null (after/before = inferred). */
  function pageAt(doc, i) {
    if (i == null || i < 0 || i >= doc.length) return null;
    let F = null, B = null;
    for (let j = i + 1; j < doc.length && !F; j++) if (doc[j].page != null) F = doc[j];
    for (let j = i - 1; j >= 0 && !B; j--) if (doc[j].page != null) B = doc[j];
    if (F && (F.edge || 'bottom') === 'bottom') return { page: F.page, how: 'end' };
    if (B && B.edge === 'top') return { page: B.page, how: 'start' };
    if (B && (B.edge || 'bottom') === 'bottom') return { page: B.page + 1, how: 'after' };
    if (F && F.edge === 'top') return { page: F.page - 1, how: 'before' };
    return null;
  }

  /** Plain text of one paragraph block. */
  function paraText(p) {
    return p.segs.map(s => s.text + (s.glue ? '' : ' ')).join('').replace(/\s+/g, ' ').trim();
  }

  function hash(s) {
    let h = 5381;
    for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
    return (h >>> 0).toString(36) + '.' + s.length.toString(36);
  }

  const api = { runningHeaders, isHeading, clean, norm, lev, sim, pageNumber, score, Merger, reflow, pageAt, paraText, hash };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.RL = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
