/* NK_Reading: EPUB 3 export and import. Tiny ZIP writer/reader (stored, no compression); no dependencies. */
(function (root) {
  'use strict';
  const enc = new TextEncoder(), dec = new TextDecoder('utf-8');

  // ---------- ZIP ----------
  const CRC = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
    return t;
  })();
  function crc32(u8) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < u8.length; i++) c = CRC[(c ^ u8[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }
  function concat(parts) {
    const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
    let o = 0;
    for (const p of parts) { out.set(p, o); o += p.length; }
    return out;
  }
  /** files: [{name, data: string | Uint8Array}] -> Uint8Array of a ZIP with every entry stored. */
  function zip(files) {
    const d = new Date();
    const dosDate = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
    const dosTime = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
    const parts = [], central = [];
    let off = 0;
    for (const f of files) {
      const name = enc.encode(f.name), data = typeof f.data === 'string' ? enc.encode(f.data) : f.data, crc = crc32(data);
      const h = new DataView(new ArrayBuffer(30));
      h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true); h.setUint16(8, 0, true);
      h.setUint16(10, dosTime, true); h.setUint16(12, dosDate, true); h.setUint32(14, crc, true);
      h.setUint32(18, data.length, true); h.setUint32(22, data.length, true); h.setUint16(26, name.length, true); h.setUint16(28, 0, true);
      parts.push(new Uint8Array(h.buffer), name, data);
      const c = new DataView(new ArrayBuffer(46));
      c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x0800, true); c.setUint16(10, 0, true);
      c.setUint16(12, dosTime, true); c.setUint16(14, dosDate, true); c.setUint32(16, crc, true);
      c.setUint32(20, data.length, true); c.setUint32(24, data.length, true); c.setUint16(28, name.length, true);
      c.setUint32(42, off, true);
      central.push(new Uint8Array(c.buffer), name);
      off += 30 + name.length + data.length;
    }
    const csize = central.reduce((a, b) => a + b.length, 0);
    const e = new DataView(new ArrayBuffer(22));
    e.setUint32(0, 0x06054b50, true); e.setUint16(8, files.length, true); e.setUint16(10, files.length, true);
    e.setUint32(12, csize, true); e.setUint32(16, off, true);
    return concat(parts.concat(central, [new Uint8Array(e.buffer)]));
  }
  /** Reads a ZIP: returns {names, read(name) -> Promise<Uint8Array>}. Handles stored and deflated entries. */
  function unzip(bytes) {
    const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let e = -1;
    for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) if (v.getUint32(i, true) === 0x06054b50) { e = i; break; }
    if (e < 0) throw new Error('Not a ZIP file');
    const n = v.getUint16(e + 10, true);
    let p = v.getUint32(e + 16, true);
    const ent = new Map();
    for (let i = 0; i < n; i++) {
      if (v.getUint32(p, true) !== 0x02014b50) throw new Error('Broken ZIP directory');
      const method = v.getUint16(p + 10, true), csize = v.getUint32(p + 20, true);
      const nl = v.getUint16(p + 28, true), xl = v.getUint16(p + 30, true), cl = v.getUint16(p + 32, true), lo = v.getUint32(p + 42, true);
      ent.set(dec.decode(bytes.subarray(p + 46, p + 46 + nl)), { method, csize, lo });
      p += 46 + nl + xl + cl;
    }
    return {
      names: [...ent.keys()],
      async read(name) {
        const f = ent.get(name);
        if (!f) throw new Error('Missing ' + name);
        const start = f.lo + 30 + v.getUint16(f.lo + 26, true) + v.getUint16(f.lo + 28, true);
        const raw = bytes.subarray(start, start + f.csize);
        if (f.method === 0) return raw;
        if (f.method === 8 && typeof DecompressionStream !== 'undefined') {
          const s = new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
          return new Uint8Array(await new Response(s).arrayBuffer());
        }
        throw new Error('Unsupported compression');
      },
    };
  }

  // ---------- EPUB ----------
  const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
  const esc = s => String(s).replace(/[&<>"]/g, c => ESC[c]);
  const unesc = s => String(s).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
  const safe = s => esc(String(s).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, ''));
  const LABELS = {
    cs: { bookmarks: 'Z\u00e1lo\u017eky', stopped: 'Kde jsem skon\u010dil(a)', none: '\u017d\u00e1dn\u00e9 z\u00e1lo\u017eky.', page: 'Strana', pages: 'Strany' },
    en: { bookmarks: 'Bookmarks', stopped: 'Where I stopped', none: 'No bookmarks.', page: 'Page', pages: 'Pages' },
    fr: { bookmarks: 'Signets', stopped: 'O\u00f9 je m\u2019\u00e9tais arr\u00eat\u00e9', none: 'Aucun signet.', page: 'Page', pages: 'Pages' },
  };
  const NS = 'xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"';
  const page = (lang, title, body) =>
    '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE html>\n<html ' + NS + ' lang="' + lang + '" xml:lang="' + lang + '">\n<head><meta charset="utf-8"/><title>' +
    safe(title) + '</title><link rel="stylesheet" type="text/css" href="style.css"/></head>\n<body>\n' + body + '</body>\n</html>\n';

  function uuid() {
    try { if (root.crypto && root.crypto.randomUUID) return root.crypto.randomUUID(); } catch (e) { /* fall through */ }
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => { const r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 3 | 8)).toString(16); });
  }

  /**
   * o: {title, author, lang, uid, blocks, marks:[lineId], pos:lineId|null, bookmarkInfo:[{id, page, snippet}], stoppedInfo, state}
   * blocks come from RL.reflow(); a paragraph may carry .text (AI-tidied) instead of its line segments.
   * Returns Uint8Array of the .epub file.
   */
  function buildEpub(o) {
    const lang = LABELS[o.lang] ? o.lang : 'en', L = LABELS[lang];
    const title = (o.title || '').trim() || 'NK_Reading';
    const uid = o.uid || uuid();
    const marks = new Set(o.marks || []);
    let body = '<h1>' + safe(title) + '</h1>\n';
    const pages = [];
    for (const b of o.blocks) {
      if (!b.segs) continue;
      if (b.head) { body += '<h2 id="h' + b.segs[0].id + '">' + safe(b.segs.map(x => x.text).join(' ')) + '</h2>\n'; continue; }
      let h = '<p>';
      if (b.startsPage != null) {
        h += '<span epub:type="pagebreak" role="doc-pagebreak" id="pg' + b.startsPage + '" aria-label="' + b.startsPage + '" title="' + b.startsPage + '"></span>';
        pages.push(b.startsPage);
      }
      const ids = b.segs.map(s => s.id);
      if (b.text != null) {
        const mk = ids.find(i => marks.has(i));
        if (mk != null) h += '<span class="bm" id="bm' + mk + '">\u2691 </span>';
        if (o.pos != null && ids.includes(o.pos)) h += '<span id="stopped"></span>';
        h += '<span id="l' + ids[0] + '">' + safe(b.text) + '</span>';
      } else {
        b.segs.forEach((s, k) => {
          if (k > 0 && !b.segs[k - 1].glue) h += ' ';
          if (marks.has(s.id)) h += '<span class="bm" id="bm' + s.id + '">\u2691 </span>';
          if (o.pos === s.id) h += '<span id="stopped"></span>';
          h += '<span id="l' + s.id + '">' + safe(s.text) + '</span>';
        });
      }
      body += h + '</p>\n';
    }
    const textX = page(lang, title, body);

    let bm = '<h1>' + safe(L.bookmarks) + '</h1>\n';
    if (o.stoppedInfo) bm += '<p><a href="text.xhtml#stopped">' + safe(L.stopped) + (o.stoppedInfo.page ? ' \u00b7 ' + safe(L.page) + ' ' + safe(o.stoppedInfo.page) : '') + '</a></p>\n';
    const info = o.bookmarkInfo || [];
    if (info.length) {
      bm += '<ol>\n' + info.map(x => '<li><a href="text.xhtml#bm' + x.id + '">' + (x.page ? safe(L.page) + ' ' + safe(x.page) + ' \u00b7 ' : '') +
        '\u201e' + safe(x.snippet) + '\u201c</a></li>').join('\n') + '\n</ol>\n';
    } else if (!o.stoppedInfo) bm += '<p>' + safe(L.none) + '</p>\n';
    const bmX = page(lang, L.bookmarks, bm);

    let nav = '<nav epub:type="toc" id="toc"><h1>' + safe(title) + '</h1><ol><li><a href="text.xhtml">' + safe(title) + '</a></li><li><a href="bookmarks.xhtml">' +
      safe(L.bookmarks) + '</a></li></ol></nav>\n';
    if (pages.length) {
      nav += '<nav epub:type="page-list" hidden="hidden"><h2>' + safe(L.pages) + '</h2><ol>' +
        pages.map(n => '<li><a href="text.xhtml#pg' + n + '">' + n + '</a></li>').join('') + '</ol></nav>\n';
    }
    nav += '<nav epub:type="landmarks" hidden="hidden"><ol><li><a epub:type="bodymatter" href="text.xhtml">' + safe(title) + '</a></li></ol></nav>\n';
    const navX = page(lang, title, nav);

    const state = Object.assign({ v: 1 }, o.state || {});
    const modified = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    const opf = '<?xml version="1.0" encoding="UTF-8"?>\n' +
      '<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid" xml:lang="' + lang + '" prefix="nk: https://github.com/Aghtitunea/nk-reading#">\n' +
      '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">\n' +
      '<dc:identifier id="uid">urn:uuid:' + safe(uid) + '</dc:identifier>\n<dc:title>' + safe(title) + '</dc:title>\n<dc:language>' + lang + '</dc:language>\n' +
      (o.author && o.author.trim() ? '<dc:creator>' + safe(o.author.trim()) + '</dc:creator>\n' : '') +
      '<meta property="dcterms:modified">' + modified + '</meta>\n' +
      '<meta property="nk:state">' + esc(JSON.stringify(state)) + '</meta>\n' + (o.cover ? '<meta name="cover" content="cover-img"/>\n' : '') + '</metadata>\n' +
      '<manifest>\n<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>\n' +
      '<item id="text" href="text.xhtml" media-type="application/xhtml+xml"/>\n' +
      '<item id="bookmarks" href="bookmarks.xhtml" media-type="application/xhtml+xml"/>\n' +
      (o.cover ? '<item id="cover-img" href="cover.jpg" media-type="image/jpeg" properties="cover-image"/>\n<item id="cover" href="cover.xhtml" media-type="application/xhtml+xml"/>\n' : '') +
      '<item id="css" href="style.css" media-type="text/css"/>\n</manifest>\n' +
      '<spine>' + (o.cover ? '<itemref idref="cover" linear="yes"/>' : '') + '<itemref idref="text"/><itemref idref="bookmarks"/></spine>\n</package>\n';
    const css = 'body{line-height:1.6}\nh1{font-size:1.3em}\nh2{font-size:1.15em;margin:1.6em 0 .6em;border-bottom:1px solid #999}\n.bm{color:#2f62c9;font-weight:bold}\n';
    const container = '<?xml version="1.0" encoding="UTF-8"?>\n<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">\n' +
      '<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>\n</container>\n';
    return zip([
      { name: 'mimetype', data: 'application/epub+zip' },
      { name: 'META-INF/container.xml', data: container },
      { name: 'OEBPS/content.opf', data: opf },
      { name: 'OEBPS/nav.xhtml', data: navX },
      { name: 'OEBPS/text.xhtml', data: textX },
      { name: 'OEBPS/bookmarks.xhtml', data: bmX },
      { name: 'OEBPS/style.css', data: css },
    ].concat(o.cover ? [{ name: 'OEBPS/cover.jpg', data: o.cover }, { name: 'OEBPS/cover.xhtml', data: page(lang, title, '<div style="text-align:center"><img src="cover.jpg" alt="' + safe(title) + '" style="max-width:100%;max-height:95vh"/></div>\n') }] : []));
  }

  /** Restores the state stored by buildEpub. Returns the state, {foreign:true,title} for other EPUBs, or throws. */
  async function parseEpub(bytes) {
    const z = unzip(bytes), text = async n => dec.decode(await z.read(n));
    const m = /full-path="([^"]+)"/.exec(await text('META-INF/container.xml'));
    if (!m) throw new Error('Not an EPUB');
    const opf = await text(m[1]);
    const mm = /<meta[^>]*property="nk:state"[^>]*>([\s\S]*?)<\/meta>/.exec(opf);
    if (!mm) { const t = /<dc:title[^>]*>([\s\S]*?)<\/dc:title>/.exec(opf); return { foreign: true, title: t ? unesc(t[1]) : '' }; }
    const st = JSON.parse(unesc(mm[1]));
    if (z.names.includes('OEBPS/cover.jpg')) st.cover = await z.read('OEBPS/cover.jpg');
    return st;
  }

  const api = { zip, unzip, crc32, buildEpub, parseEpub };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.RL = Object.assign(root.RL || {}, api);
})(typeof globalThis !== 'undefined' ? globalThis : this);
