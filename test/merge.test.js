'use strict';
const assert = require('assert');
const RL = require('../merge.js');

// A tiny "book": justified paragraphs, hyphenation, page number at the bottom.
const page1 = [
  'Nikola otevřela starou knihu a zhluboka se nadechla. Vůně',
  'papíru jí připomínala dětství, kdy s bratrem pročítali pří-',
  'běhy při svíčce. Každá stránka měla svůj vlastní rytmus.',
  '    Druhý odstavec začíná odsazením a pokračuje dlouhou',
  'větou, která se line přes několik řádků, aby bylo vidět,',
  'jak se text spojuje do souvislého celku bez zbytečných zlomů.',
  '27',
];
const W = 640, H = 28;
const mk = (txt, y, o = {}) => {
  const ind = /^\s+/.test(txt) ? 40 : 0;
  const t = txt.trim();
  const w = Math.min(W, Math.round(t.length * 10.5));
  return Object.assign({ text: t, conf: 90, x0: 20 + ind, x1: 20 + ind + w, y0: y, y1: y + H }, o);
};
const frameOf = (rows, from, to, noise) => rows.slice(from, to).map((r, i) => {
  let t = r;
  if (noise && i % 3 === 1) t = t.replace('o', '0').replace('e', 'c');
  return mk(t, 40 + i * 44);
});

const m = new RL.Merger({ need: 3 });
// the camera slides down the page; each window shown for 4 frames, with noise on some frames
const windows = [[0, 3], [1, 5], [3, 7], [0, 7]];
const stats = { dupes: 0, added: 0 };
for (const [a, b] of windows) {
  for (let f = 0; f < 4; f++) {
    const r = m.push(frameOf(page1, a, b, f % 2 === 1));
    stats.dupes += r.dupes; stats.added += r.added.length;
  }
}
const texts = m.doc.map(e => e.text);
console.log('doc size', m.doc.length, 'added', stats.added, 'dupes', stats.dupes);
assert.strictEqual(m.doc.length, 7, 'every line once, no duplicates: ' + JSON.stringify(texts));
assert.strictEqual(m.doc[6].page, 27, 'page number registered as a page marker');
assert.deepStrictEqual(m.doc.slice(0, 6).map(e => e.n), page1.slice(0, 6).map(s => RL.norm(s)), 'order kept');

// a partial (cut-off) line never adds text but is recognised as known
const before = m.doc.length;
let r = m.push([Object.assign(mk('běhy při svíčce. Každá stránka', 40), { partial: true }),
                Object.assign(mk('zcela nový odříznutý řádek textu který neexistuje', 84), { partial: true })]);
assert.strictEqual(m.doc.length, before);
assert.strictEqual(r.known, 1, 'cut-off fragment recognised as known');
assert.strictEqual(r.skipped.length, 1, 'unknown cut-off line skipped');

// re-reading a known page again (a different frame count) adds nothing
for (let f = 0; f < 6; f++) r = m.push(frameOf(page1, 0, 7, f % 2));
assert.strictEqual(m.doc.length, before, 'rescan adds no duplicates');
assert.ok(r.pages.includes(27) && r.added.length === 0);

// next page: new text appended after the page marker, new page number registered
const page2 = ['Na další stránce příběh pokračuje, ale zcela novým textem,', 'který dosud nebyl nikdy přečten a musí se přidat jednou.', '28'];
for (let f = 0; f < 4; f++) m.push(frameOf(page2, 0, 3));
assert.strictEqual(m.doc.length, before + 3);
assert.deepStrictEqual(m.doc.map(e => e.page).filter(x => x != null), [27, 28]);
// 27 and 28 must not be confused
assert.strictEqual(RL.pageNumber('Strana 12'), 12);
assert.strictEqual(RL.pageNumber('- 5 -'), 5);
assert.strictEqual(RL.pageNumber('Kapitola 3'), null);
assert.strictEqual(RL.pageNumber('2024 lidí'), null);

// reflow
const blocks = RL.reflow(m.doc);
const paras = blocks.filter(b => b.segs).map(RL.paraText);
console.log(paras.join('\n---\n'));
assert.ok(paras[0].includes('příběhy při svíčce'), 'hyphenated word repaired');
assert.strictEqual(blocks.filter(b => b.page != null).length, 2);
assert.ok(paras.length >= 3, 'paragraph break at the indented line');
assert.ok(!/\s{2,}/.test(paras.join(' ')));
{
  // self-correction: a wrong order and a noisy wording are repaired by later scans
  const mk2 = (t, y) => ({ text: t, conf: 92, x0: 20, x1: 20 + t.length * 10, y0: y, y1: y + 28 });
  const A = 'Prvni veta o starem miste na kraji lesa', B = 'Druha veta mluvi o velke rece pod horami', C = 'Treti veta konci pribeh jednoho dlouheho dne';
  const m = new RL.Merger({ need: 1 });
  m.push([mk2(B, 40), mk2(C, 84)]); m.push([mk2(A, 40)]);
  m.doc.length = 0; m.pending.length = 0; m.nextId = 1;
  m.push([mk2(B, 40)]); m.push([mk2(A, 40)]);                    // build the doc in the wrong order: B then A
  const wrong = m.doc.map(e => e.text);
  assert.ok(wrong.length >= 2);
  m.doc.sort((x, y) => (x.text === B ? -1 : 1));                  // force B before A
  m.push([mk2(A, 40), mk2(B, 84)]);
  assert.strictEqual(m.doc[0].text, B, 'one look is not enough to reorder');
  const r2 = m.push([mk2(A, 40), mk2(B, 84)]);
  assert.ok(r2.reordered && m.doc[0].text === A && m.doc[1].text === B, 'second look reorders: ' + m.doc.map(e => e.text));
  const e = m.doc[0], good = e.text;
  m.push([Object.assign(mk2('Prvni veta o starem rnfste na kraji lesa', 40), { conf: 60 }), mk2(B, 84)]);
  assert.strictEqual(m.doc[0].text, good, 'one poor reading does not override');
}
console.log('OK');
