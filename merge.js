/* Reading Lens: frame merging and reflow. Pure functions, no DOM, testable in Node. */
(function (root) {
  'use strict';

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

  /**
   * Merger keeps the confirmed text of a book (doc) and a pool of candidate
   * lines (pending). A candidate becomes confirmed after it has been seen in
   * `need` frames. Each frame is a list of lines top to bottom.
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
    }

    _findDoc(n) {
      const d = this.doc;
      if (!d.length) return -1;
      const lo = Math.max(0, this.hint - 40), hi = Math.min(d.length, this.hint + 80);
      let best = -1, bs = 0;
      const scan = (a, b) => {
        for (let i = a; i < b; i++) {
          const s = sim(n, d[i].n);
          if (s > bs) { bs = s; best = i; }
        }
      };
      scan(lo, hi);
      if (bs < this.thresh && d.length <= 600) { scan(0, lo); scan(hi, d.length); }
      return bs >= this.thresh ? best : -1;
    }

    /** lines: [{text, conf, x0, y0, x1, y1}] -> {added, visible, furthest} */
    push(lines) {
      this.frame++;
      const ent = [];                 // doc entry (or null) for each input line
      const keep = [];
      for (const l of lines) {
        const n = norm(l.text || '');
        if (n.length < 4 || (l.conf != null && l.conf < this.minConf)) continue;
        keep.push({ l, n });
      }
      const added = [];

      // pass 1: match against confirmed text, vote for candidates
      const cand = [];
      keep.forEach((k, i) => {
        const di = this._findDoc(k.n);
        if (di >= 0) {
          const e = this.doc[di];
          if (k.l.conf > (e.conf || 0) + 8) { e.text = k.l.text; e.n = k.n; e.conf = k.l.conf; }
          e.box = k.l;
          this.hint = di;
          ent[i] = e;
          return;
        }
        ent[i] = null;
        let p = null, ps = 0;
        for (const q of this.pending) {
          const s = sim(k.n, q.n);
          if (s > ps) { ps = s; p = q; }
        }
        if (p && ps >= this.thresh) {
          if (p.last !== this.frame) p.votes++;
          p.last = this.frame;
          if (k.l.conf >= p.conf) { p.text = k.l.text; p.n = k.n; p.conf = k.l.conf; }
          p.l = k.l;
        } else {
          p = { text: k.l.text, n: k.n, conf: k.l.conf || 0, votes: 1, last: this.frame, l: k.l };
          this.pending.push(p);
        }
        cand[i] = p;
      });

      // pass 2: confirm candidates that have enough votes, in reading order
      keep.forEach((k, i) => {
        const p = cand[i];
        if (!p || p.votes < this.need) return;
        const e = {
          id: this.nextId++, text: p.text, n: p.n, conf: p.conf,
          x0: k.l.x0, h: Math.max(1, k.l.y1 - k.l.y0), box: k.l,
        };
        let at = -1;
        for (let j = i - 1; j >= 0 && at < 0; j--) if (ent[j]) at = this.doc.indexOf(ent[j]) + 1;
        for (let j = i + 1; j < keep.length && at < 0; j++) if (ent[j]) at = this.doc.indexOf(ent[j]);
        if (at < 0) at = this.doc.length;
        this.doc.splice(at, 0, e);
        this.pending.splice(this.pending.indexOf(p), 1);
        ent[i] = e; added.push(e);
        this.hint = at;
      });

      this.pending = this.pending.filter(q => this.frame - q.last <= this.ttl);

      let furthest = -1;
      const visible = [];
      ent.forEach((e, i) => {
        if (!e) return;
        visible.push({ entry: e, box: keep[i].l });
        const di = this.doc.indexOf(e);
        if (di > furthest) furthest = di;
      });
      return { added, visible, furthest, pending: this.pending.length };
    }
  }

  /** Turn confirmed lines into paragraphs of segments [{id, text}], dehyphenating. */
  function reflow(doc) {
    const paras = [];
    if (!doc.length) return paras;
    const med = a => { const s = a.slice().sort((x, y) => x - y); return s[s.length >> 1]; };
    const x0 = med(doc.map(e => e.x0 || 0)), h = med(doc.map(e => e.h || 20));
    const maxLen = Math.max(...doc.map(e => e.text.length));
    let cur = null;
    doc.forEach((e, i) => {
      const prev = doc[i - 1];
      let brk = i === 0;
      if (prev && !brk) {
        const ended = /[.!?:;»"”)\]]\s*$/.test(prev.text);
        const indent = (e.x0 || 0) - x0 > 0.9 * h;
        const shortPrev = prev.text.length < 0.6 * maxLen;
        brk = (indent && ended) || (shortPrev && ended);
      }
      if (brk) { cur = []; paras.push(cur); }
      let text = e.text.trim();
      const last = cur[cur.length - 1];
      if (last && /\p{L}-$/u.test(last.text) && /^\p{Ll}/u.test(text)) {
        last.text = last.text.slice(0, -1);   // join the hyphenated word
        last.glue = true;
      }
      cur.push({ id: e.id, text, glue: false });
    });
    return paras;
  }

  const api = { norm, lev, sim, Merger, reflow };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.RL = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
