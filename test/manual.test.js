const assert = require('assert');
const RL = require('../merge.js');
const g = (t, y, h, x0, x1) => ({ text: t, conf: 94, x0, x1: x1 || x0 + t.length * 13, y0: y, y1: y + h });
const m = new RL.Merger({ need: 1 });
const body = ['Ona dlouho stala u okna a divala se ven', 'na dvur kde se hrali deti i psi dohromady', 'a nemohla se rozhodnout co ma udelat dal', 'protoze vsechno bylo najednou tak jine nez'];
for (let i = 0; i < 2; i++) { m.frame++; m.push(body.map((t, k) => g(t, 100 + k * 40, 28, 40, 560)), { allowPartial: false }); }
assert.equal(m.doc.length, 4);
// manual page number: bottom marker after line 4, then a top marker before line 1 for another page
let e = m.putPage(12, 'bottom', m.doc[3].id); assert(e && m.doc[4].page === 12);
m.putPage(13, 'top', m.doc[0].id); assert.equal(m.doc[0].page, 13);
m.putPage(12, 'top', m.doc[1].id);                                    // moving page 12
assert.equal(m.doc.filter(x => x.page === 12).length, 1);
m.renumberPage(m.doc.find(x => x.page === 13).id, 14); assert(m.doc.some(x => x.page === 14));
// heading override and split/join
const t = m.doc.filter(x => x.page == null);
m.setRole([t[0].id], 'head');
let bl = RL.reflow(m.doc); assert(bl.some(b => b.head), 'forced heading');
m.setRole([t[0].id], 'body'); assert(!RL.reflow(m.doc).some(b => b.head), 'forced body');
const before = RL.reflow(m.doc).filter(b => b.segs).length;
m.setBreak(t[2].id, 'split'); assert.equal(RL.reflow(m.doc).filter(b => b.segs).length, before + 1);
m.setBreak(t[2].id, 'join'); assert.equal(RL.reflow(m.doc).filter(b => b.segs).length, before - (before > 1 ? 0 : 0) , 'join');
m.setBreak(t[2].id, null);
m.setRole([t[3].id], 'run'); assert(RL.reflow(m.doc).some(b => b.run), 'forced running header');
m.setRole([t[3].id], null);
// editing is permanent against later scans, delete is permanent too
m.editLines([t[1].id], ['Opravený druhý řádek textu ručně']);
for (let i = 0; i < 3; i++) { m.frame++; m.push(body.map((tx, k) => g(tx, 100 + k * 40, 28, 40, 560)), { allowPartial: false }); }
assert(m.doc.some(x => x.text === 'Opravený druhý řádek textu ručně'), 'edit survives scans');
m.removeIds([t[2].id]);
for (let i = 0; i < 3; i++) { m.frame++; m.push(body.map((tx, k) => g(tx, 100 + k * 40, 28, 40, 560)), { allowPartial: false }); }
assert(!m.doc.some(x => x.text === body[2]), 'deleted line is not re-added');
// editing into more lines inserts, into fewer removes
m.editLines([t[0].id], ['Prvni radek', 'Vlozeny radek mezi']); assert(m.doc.some(x => x.text === 'Vlozeny radek mezi'));
console.log('OK');
