'use strict';
const assert = require('assert');
const fs = require('fs');
const RL = Object.assign({}, require('../merge.js'), require('../epub.js'));

// --- page numbers from the strips + page tracking ---
const m = new RL.Merger({ need: 1 });
const mk = (t, y) => ({ text: t, conf: 95, x0: 20, x1: 20 + t.length * 10, y0: y, y1: y + 28 });
const lines = ['Nikola otevrela starou knihu a zhluboka', 'vune papiru ji pripominala detstvi a svicku', 'kazda stranka mela svuj vlastni rytmus'];
m.push(lines.map((t, i) => mk(t, 40 + i * 44)));
assert.strictEqual(m.notePage(41, 'bottom', 80).status, 'waiting', 'needs a second sighting');
m.frame++;
const r = m.notePage(41, 'bottom', 80);
assert.strictEqual(r.status, 'added');
assert.strictEqual(m.doc[m.doc.length - 1].page, 41, 'bottom number sits after the last line');
assert.strictEqual(m.notePage(41, 'bottom', 90).status, 'known');
assert.strictEqual(RL.pageAt(m.doc, 0).page, 41);
// next page: lines appended, then a top number is placed before the first line of the frame
m.push(['Na dalsi strance pribeh pokracuje dal', 'novym textem ktery se musi pridat jednou'].map((t, i) => mk(t, 40 + i * 44)));
assert.strictEqual(m.doc.length, 6);
assert.deepStrictEqual(RL.pageAt(m.doc, 4), { page: 42, how: 'after' }, 'inferred from the previous page');
m.frame++; m.notePage(42, 'top', 80); m.frame++; const t2 = m.notePage(42, 'top', 80);
assert.strictEqual(t2.status, 'added');
assert.strictEqual(m.doc[4].page, 42, 'top number sits before the first line of the page');
assert.deepStrictEqual(RL.pageAt(m.doc, 6), { page: 42, how: 'start' });
assert.strictEqual(m.notePage(0, 'top', 99).status, 'ignored');

const blocks = RL.reflow(m.doc);
const starts = blocks.filter(b => b.segs).map(b => b.startsPage);
console.log('startsPage', starts);
assert.deepStrictEqual(starts.filter(x => x != null), [41, 42]);

// near-identical lines in ONE frame stay two lines (verses, list items, page 12 / page 13)
const tw = new RL.Merger({ need: 1 });
tw.push(['Strana dvanact je tady napsana', 'Strana dvanact je tady napsano', 'Item 12 first list entry here', 'Item 13 first list entry here'].map((x, i) => mk(x, 40 + i * 44)));
assert.strictEqual(tw.doc.length, 4, 'similar lines of one frame are all kept: ' + JSON.stringify(tw.doc.map(e => e.text)));

// a lower page scanned later goes in front of the higher one
{
  const q = new RL.Merger({ need: 1 });
  const L = ['Dvacata sedma strana pocina touto vetou', 'a pokracuje o necem uplne jinem nez predtim'];
  q.push(L.map((x, i) => mk(x, 40 + i * 44)));
  q.frame++; q.notePage(27, 'bottom', 90);
  assert.strictEqual(q.doc[q.doc.length - 1].page, 27);
  q.push(['Sestadvacata strana vypraveni zacina zde', 'a konci krasnou zavrecnou vetou kapitoly'].map((x, i) => mk(x, 40 + i * 44)));
  assert.strictEqual(q.doc[q.doc.length - 1].page == null, true, 'new lines are appended first');
  q.frame++; q.notePage(26, 'bottom', 90);
  const r = q.notePage(26, 'bottom', 90);
  const order = q.doc.map(e => e.page != null ? '#' + e.page : e.text.split(' ')[0]);
  assert.deepStrictEqual(order, ['Sestadvacata', 'a', '#26', 'Dvacata', 'a', '#27'].map((x, i) => x), 'page 26 text sits before page 27: ' + order);
  assert.ok(r.status === 'known' || r.moved, 'move reported at registration');
  // higher page scanned later but placed before: moves behind
  const w = new RL.Merger({ need: 1 });
  w.push(['Treti stranka obsahu je tady napsana', 'a druha radka teto treti stranky'].map((x, i) => mk(x, 40 + i * 44)));
  w.frame++; w.notePage(3, 'bottom', 90);
  w.push(['Ctvrta stranka pribeh dale rozviji', 'a take ma druhou radku textu'].map((x, i) => mk(x, 40 + i * 44)));
  w.frame++; w.notePage(4, 'bottom', 90);
  assert.deepStrictEqual(w.doc.filter(e => e.page != null).map(e => e.page), [3, 4]);
}

// running header and heading
{
  const g = (text, y0, h, x0, x1) => ({ text, conf: 94, x0, x1: x1 || x0 + text.length * 13, y0, y1: y0 + h });
  const hm = new RL.Merger({ need: 1 });
  const body = ['Ona dlouho stala u okna a divala se ven', 'na dvur kde se hrali deti i psi dohromady', 'a nemohla se rozhodnout co ma udelat dal', 'protoze vsechno bylo najednou tak jine nez'];
  for (let f = 0; f < 2; f++) hm.push([g('KNIHA PRVNI', 30, 28, 210, 380), ...body.map((x, i) => g(x, 130 + i * 40, 28, 40, 560))]);
  const b1 = RL.reflow(hm.doc);
  assert.ok(b1[0].run && b1[0].text === 'KNIHA PRVNI', 'running header is not body text: ' + JSON.stringify(b1.map(b => b.run ? 'RUN' : b.segs && b.segs.length)));
  assert.strictEqual(b1.filter(b => b.segs && !b.head).length >= 1, true);
  const hh = new RL.Merger({ need: 1 });
  for (let f = 0; f < 2; f++) hh.push([g('Konec predchozi kapitoly byl tichy', 20, 28, 40, 560), g('II. Navrat domu', 100, 46, 200, 400),
    g('Vratila se ve stredu vecer kdyz uz', 190, 28, 40, 560), g('slunce zapadalo za kopcem nad vesnici', 230, 28, 40, 560), g('a nikdo ji nevyhlizel u branky', 270, 28, 40, 560)]);
  const b2 = RL.reflow(hh.doc);
  assert.ok(b2.some(b => b.head && b.segs[0].text === 'II. Navrat domu'), 'heading detected: ' + JSON.stringify(b2.map(b => b.head ? 'H' : b.run ? 'RUN' : 'p')));
  assert.ok(b2.filter(b => b.segs && !b.head).length === 2, 'heading splits paragraphs');
  // text scanned right after a footer number lands above it
  const em = new RL.Merger({ need: 1 });
  em.push(['Prvni radek starsi stranky je tady', 'druhy radek starsi stranky je tady taky'].map((x, i) => g(x, 40 + i * 40, 28, 40, 560)));
  em.frame++; em.notePage(8, 'bottom', 95);
  em.push(['Uplne novy radek nad cislem stranky', 'a dalsi radek jeste nad cislem stranky'].map((x, i) => g(x, 40 + i * 40, 28, 40, 560)), { edgeMarker: { page: 8, edge: 'bottom' } });
  const o = em.doc.map(e => e.page != null ? '#' + e.page : e.text.split(' ')[0]);
  assert.deepStrictEqual(o, ['Prvni', 'druhy', 'Uplne', 'a', '#8'], 'new lines above the footer number: ' + o);
}

// --- EPUB round trip ---
const ids = m.doc.filter(e => e.page == null).map(e => e.id);
const state = { title: 'Zkouška & <test> "kniha"', author: 'Nikola', lang: 'ces', uid: '11111111-2222-4333-8444-555555555555',
  doc: m.doc.map(e => ({ id: e.id, text: e.text, n: e.n, page: e.page, edge: e.edge })), marks: [ids[1]], pos: ids[2] };
const bytes = RL.buildEpub({ title: state.title, author: state.author, lang: 'cs', uid: state.uid, blocks,
  marks: state.marks, pos: state.pos, bookmarkInfo: [{ id: ids[1], page: '41', snippet: 'Druhy radek' }], stoppedInfo: { page: '42' }, state });
fs.writeFileSync('/tmp/test.epub', bytes);
(async () => {
  const back = await RL.parseEpub(bytes);
  assert.deepStrictEqual(back.doc, JSON.parse(JSON.stringify(state.doc)), 'doc survives');
  assert.deepStrictEqual(back.marks, state.marks); assert.strictEqual(back.pos, state.pos); assert.strictEqual(back.title, state.title);
  const z = RL.unzip(bytes);
  assert.strictEqual(z.names[0], 'mimetype');
  console.log(z.names.join(', '), bytes.length, 'bytes');
  console.log('OK');
})();
