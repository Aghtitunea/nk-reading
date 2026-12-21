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
