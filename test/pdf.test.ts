import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parsePages, pdfTools, readPdfPages, type PdfReader } from '../src/agent/pdf.js';
import { makeGuard } from '../src/agent/guard.js';
import { classifyError } from '../src/stats.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ira-pdf-test-'));
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
fs.writeFileSync(path.join(dir, 'plan.pdf'), 'stand-in');

type Call = { file: string; from: number; to: number; o: { images: boolean; region?: number[] } };
/** The tool with a stand-in reader: `texts` are the pages. */
function tool(texts: string[], calls: Call[] = []) {
  const read: PdfReader = async (file, from, to, o) => {
    calls.push({ file, from, to, o: { images: o.images, region: o.region } });
    return { pages: texts.length, items: texts.map((text, i) => ({ page: i + 1, text, ...(o.images ? { image: `png${i + 1}` } : {}) })).slice(from - 1, to) };
  };
  const [t] = pdfTools(dir, read, 'darwin') as any[];
  return async (params: object, model?: object) => {
    const r = await t.execute('id', { path: 'plan.pdf', ...params }, undefined, undefined, model ? { model } : undefined);
    return { text: r.content.filter((c: any) => c.type === 'text').map((c: any) => c.text).join(''), images: r.content.filter((c: any) => c.type === 'image').map((c: any) => `${c.mimeType}:${c.data}`) };
  };
}
const words = (n: number) => 'word '.repeat(Math.ceil(n / 5)).slice(0, n);

test('parsePages: one page, a range, an open range; anything else is refused', () => {
  assert.deepEqual(parsePages(undefined, 5), [1, 5]);
  assert.deepEqual(parsePages(' ', 5), [1, 5]);
  assert.deepEqual(parsePages('3', 5), [3, 3]);
  assert.deepEqual(parsePages('2-4', 5), [2, 4]);
  assert.deepEqual(parsePages(' 4 - ', 5), [4, 8]);
  for (const bad of ['0', '4-2', 'a', '1,3', '-2', '1-2-3']) assert.equal(parsePages(bad, 5), undefined, bad);
});

test('read_pdf: text of the first pages, where to go on, and which pages are drawings', async () => {
  const calls: Call[] = [];
  const read = tool([words(200), '  Sheet E-101 ', words(300), words(50), words(50), words(50), words(50)], calls);
  const first = await read({});
  assert.deepEqual([calls[0].file, calls[0].from, calls[0].to, calls[0].o.images], [path.join(dir, 'plan.pdf'), 1, 5, false]);
  assert.match(first.text, /^plan\.pdf: pages 1-5 of 7\. Continue with pages: "6-"\.\n\n--- page 1 ---\nword /);
  assert.match(first.text, /--- page 2 ---\nSheet E-101\n\(almost no text on this page: a drawing or a scan\? See it with images: true, pages: "2"\)/);
  assert.equal(first.text.match(/almost no text/g)!.length, 1);
  assert.deepEqual(first.images, []);
  assert.match((await read({ pages: '7' })).text, /^plan\.pdf: page 7 of 7\.\n\n--- page 7 ---/);
  await read({ pages: '1-99' });
  assert.equal(calls.at(-1)!.to, 20, 'at most 20 pages per call');
});

test('read_pdf: a long document is cut between pages, a very long page inside it', async () => {
  const long = tool([words(20_000), words(9_000), words(5_000), words(100)]);
  assert.match((await long({})).text, /^plan\.pdf: pages 1-2 of 4\. Continue with pages: "3-"\./);
  const huge = await tool([words(50_000), words(100)])({});
  assert.match(huge.text, /^plan\.pdf: page 1 of 2\. Continue with pages: "2-"\./);
  assert.match(huge.text, /\[page cut at 30000 of 49999 characters\]/);
  assert.ok(huge.text.length < 31_000);
});

test('read_pdf: images are capped, region shows part of one page, and a model without vision is told', async () => {
  const calls: Call[] = [];
  const read = tool(Array(9).fill(words(100)), calls);
  const two = await read({ images: true });
  assert.deepEqual(two.images, ['image/png:png1', 'image/png:png2']);
  assert.equal(two.text, 'plan.pdf: pages 1-2 of 9. Continue with pages: "3-".');
  assert.equal((await read({ images: true, pages: '2-9' })).images.length, 4);
  const part = await read({ pages: '3', region: [0, 0.5, 0.5, 1] });
  assert.deepEqual(part.images, ['image/png:png3']);
  assert.equal(part.text, 'plan.pdf: part of page 3 [0, 0.5, 0.5, 1] of 9.');
  assert.deepEqual(calls.at(-1)!.o, { images: true, region: [0, 0.5, 0.5, 1] });
  assert.deepEqual((await read({ region: [0, 0, 1, 1] })).images, ['image/png:png1'], 'the first page when none is named');
  const n = calls.length;
  assert.match((await read({ images: true }, { input: ['text'] })).text, /cannot see images/);
  assert.equal(calls.length, n, 'nothing rendered for it');
  assert.equal((await read({ images: true }, { input: ['text', 'image'] })).images.length, 2);
});

test('read_pdf: what it cannot do it says', async () => {
  const read = tool([words(100), words(100)]);
  await assert.rejects(read({ pages: 'all' }), /pages must be/);
  await assert.rejects(read({ pages: '3' }), /plan\.pdf has 2 pages\./);
  await assert.rejects(read({ path: 'nope.pdf' }), /No such file: .*nope\.pdf/);
  for (const region of [[0, 0, 1], [0, 0, 2, 1], [0.5, 0, 0.5, 1], [1, 1, 0, 0], ['0', 0, 1, 1]]) await assert.rejects(read({ region }), /region must be four fractions/, JSON.stringify(region));
  await assert.rejects(read({ pages: '1-2', region: [0, 0, 1, 1] }), /one page at a time/);
  const [t] = pdfTools(dir, async () => { throw new Error('it is protected by a password'); }, 'darwin') as any[];
  await assert.rejects(t.execute('id', { path: 'plan.pdf' }), /Could not read plan\.pdf: it is protected by a password\./);
  assert.deepEqual(pdfTools(dir, readPdfPages, 'linux'), [], 'no PDFKit, no tool');
});

/** A small real PDF, one line of text per page. */
function makePdf(lines: string[]): Buffer {
  const objs = ['<< /Type /Catalog /Pages 2 0 R >>', `<< /Type /Pages /Kids [${lines.map((_, i) => `${4 + i * 2} 0 R`).join(' ')}] /Count ${lines.length} >>`, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  for (const [i, l] of lines.entries()) {
    const stream = `BT /F1 24 Tf 40 700 Td (${l}) Tj ET`;
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents ${5 + i * 2} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`, `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  }
  let out = '%PDF-1.4\n';
  const at = objs.map((o, i) => {
    const pos = out.length;
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
    return pos;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${at.map((p) => `${String(p).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}
const size = (png: string) => {
  const b = Buffer.from(png, 'base64');
  assert.equal(b.toString('latin1', 1, 4), 'PNG');
  return [b.readUInt32BE(16), b.readUInt32BE(20)];
};

test('a real PDF, through macOS', { skip: process.platform !== 'darwin' }, async () => {
  const file = path.join(dir, 'real "quoted" $(x).pdf');
  fs.writeFileSync(file, makePdf(['Panel 2,294 W', 'Second page']));
  // A temp folder of its own: counting the shared one also counted other processes' folders (two suites at once, Dec 7).
  const own = fs.mkdtempSync(path.join(os.tmpdir(), 'ira-pdf-test-own-'));
  const saved = process.env.TMPDIR;
  process.env.TMPDIR = own; // os.tmpdir() reads it on every call
  const left = () => fs.readdirSync(own).length;
  try {
    const before = left();
    const doc = await readPdfPages(file, 1, 9, { images: false });
    assert.deepEqual(doc, { pages: 2, items: [{ page: 1, text: 'Panel 2,294 W' }, { page: 2, text: 'Second page' }] });
    const seen = await readPdfPages(file, 2, 2, { images: true });
    assert.equal(seen.items.length, 1);
    assert.deepEqual(size(seen.items[0].image!), [1200, 1600]);
    const part = await readPdfPages(file, 1, 1, { images: true, region: [0, 0, 1, 0.25] });
    const [w, h] = size(part.items[0].image!);
    assert.ok(Math.abs(w - 1600) <= 2 && Math.abs(h - 533) <= 2, `a wide strip, enlarged: ${w}x${h}`);
    assert.equal(left(), before, 'no images left behind');
    assert.equal(before, 0);
  } finally {
    if (saved === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = saved;
    fs.rmSync(own, { recursive: true, force: true });
  }
  await assert.rejects(readPdfPages('/etc/hosts', 1, 1, { images: false }), /it is not a readable PDF/);
});

test('the guard sends read on a PDF to read_pdf; other reads pass', { skip: process.platform !== 'darwin' }, () => {
  const guard = makeGuard({ root: dir, denyBash: [] });
  let handler: any;
  guard.extension({ on: (_e: string, h: any) => void (handler = h) } as any);
  const blocked = handler({ toolName: 'read', input: { path: 'Docs/Plan.PDF' } });
  assert.equal(blocked.block, true);
  assert.match(blocked.reason, /raw bytes of a PDF\. Use read_pdf instead/);
  assert.equal(classifyError('read', blocked.reason), 'blocked');
  assert.equal(handler({ toolName: 'read', input: { path: 'plan.pdf.md' } }), undefined);
  assert.equal(handler({ toolName: 'read_pdf', input: { path: 'plan.pdf' } }), undefined);
});
