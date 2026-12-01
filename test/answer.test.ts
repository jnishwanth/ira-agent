import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findAnswer, mainAnswer } from '../src/answer.js';
import { renderReport } from '../src/journal.js';
import { createRun } from '../src/run.js';

const words = (n: number) => 'word '.repeat(n).trim();

test('findAnswer: the summary section, whole and word for word, wherever it is', () => {
  const body = 'Ranked by value:\n\n1. **Repair** first [1].\n2. Budgets.\n\n### Why\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n```sh\n# not a heading\nrun\n```\n\nLast line.';
  const doc = `# Recommendations for X\n\nScope.\n\n## 1. Setup\n\nText.\n\n### Recommendation\n\nOf one part.\n\n## Executive summary\n\n${body}\n\n## Sources\n\n[1] x\n`;
  assert.deepEqual(findAnswer('REPORT.md', doc), { path: 'REPORT.md', heading: 'Executive summary', words: body.split(/\s+/).length, text: body });
  assert.equal(findAnswer('R.md', `# T\n\n## TL;DR\n\nShort.`).text, 'Short.', 'the last section runs to the end');
  assert.equal(findAnswer('R.md', `# Summary\n\nA.\n\n## Detail\n\nB.\n\n# Part two\n\nC.`).text, 'A.\n\n## Detail\n\nB.', 'several level-1 sections: none is the title');
});

test('findAnswer: "Overview" only when nothing better is there; a section without text is not an answer', () => {
  assert.equal(findAnswer('R.md', '# T\n\n## Overview\n\nWhat this covers.\n\n## A\n\nx\n\n## Conclusions\n\nDo it.').text, 'Do it.');
  assert.equal(findAnswer('R.md', '# T\n\n## Overview\n\nWhat this covers.\n\n## A\n\nx').text, 'What this covers.');
  assert.equal(findAnswer('R.md', '# T\n\n## Overview and recommendations\n\nDo it.\n\n## Conclusions\n\nLater.').text, 'Do it.');
  assert.equal(findAnswer('R.md', '# T\n\n## Summary\n\n## Recommendation\n\nDo it.').text, 'Do it.');
  assert.equal(findAnswer('R.md', '# T\n\n## Summary\n\n---\n\n## Recommendation\n\nDo it.').text, 'Do it.', 'a rule is not text');
});

test('findAnswer: the summary itself before recommendations, never a reading list; one hidden by an "# Appendix"', () => {
  const doc = (...h: string[]) => `# T\n\n${h.map((x) => `## ${x}\n\nUnder ${x}.`).join('\n\n')}`;
  assert.equal(findAnswer('R.md', doc('Recommendations', 'Executive summary')).heading, 'Executive summary');
  assert.equal(findAnswer('R.md', doc('1. Recommended harness', '2. TL;DR — four points')).heading, '2. TL;DR — four points');
  assert.equal(findAnswer('R.md', doc('Recommended reading', 'Setup', 'Conclusions')).heading, 'Conclusions');
  assert.equal(findAnswer('R.md', doc('Summary of sources', 'Conclusions')).heading, 'Conclusions');
  assert.equal(findAnswer('R.md', doc('Conclusions', 'Summary of changes')).heading, 'Conclusions', 'a section that only mentions a summary');
  assert.deepEqual(findAnswer('R.md', doc('Recommended reading', 'Setup')).sections, ['Recommended reading', 'Setup']);
  assert.equal(findAnswer('R.md', '# T\n\n## Executive Summary\n\nX is best.\n\n## A\n\na\n\n## B\n\nb\n\n# Appendix\n\nc').text, 'X is best.');
  assert.equal(findAnswer('R.md', '# One\n\n## Summary\n\na\n\n# Two\n\n## Summary\n\nb').text, undefined, 'one per part is not the document’s');
});

test('findAnswer: no summary lists the sections', () => {
  assert.deepEqual(findAnswer('R.md', '# Recommendation report\n\n## Setup\n\nx\n\n### Recommendation\n\ny\n\n## Repair\n\nz'), { path: 'R.md', sections: ['Setup', 'Repair'] }, 'neither the title nor a subsection');
  assert.deepEqual(findAnswer('R.md', 'Just text, no headings.'), { path: 'R.md', sections: [] });
});

test('findAnswer: a long summary is cut for the front page, at a line end, never to a mere lead-in', () => {
  const doc = (body: string) => findAnswer('R.md', `# T\n\n## Summary\n\n${body}\n\n---\n\n## B\n\nx`);
  assert.deepEqual(doc(words(400)), { path: 'R.md', heading: 'Summary', words: 400, text: words(400) }, 'whole, and without the rule before the next section');
  const items = Array.from({ length: 10 }, (_, i) => `${i + 1}. ${words(99)}`);
  const long = doc(`Ranked:\n\n${items.join('\n')}`);
  assert.deepEqual([long.words, long.cut, long.text], [1001, true, `Ranked:\n\n${items.slice(0, 3).join('\n')}`]);
  assert.equal(doc(`Ranked:\n\n1. ${words(450)}\n2. ${words(50)}`).text, `Ranked:\n\n1. ${words(450)}`, 'one long item is better than a lead-in alone');
  assert.equal(doc(`${words(300)}\n\n### Next\n\n**In this order:**\n\n1. ${words(200)}`).text, words(300), 'not a heading or a lead-in with nothing after it');
  assert.equal(doc(words(500)).cut, undefined, 'nothing left to cut');
  const wrapped = Array.from({ length: 10 }, () => `- ${words(50)}\n  ${words(49)}`);
  assert.equal(doc(wrapped.join('\n')).text, wrapped.slice(0, 4).join('\n'), 'a hard-wrapped item stays whole');
  const paragraphs = Array.from({ length: 6 }, () => words(90));
  assert.equal(doc(paragraphs.join('\n\n')).text, paragraphs.slice(0, 4).join('\n\n'));
  const rows = ['| a | b |', '|---|---|', ...Array.from({ length: 12 }, () => `| ${words(48)} | x |`)]; // 52 words a row
  assert.equal(doc(rows.join('\n')).text, rows.slice(0, 9).join('\n'));
  const code = '```sh\n' + Array.from({ length: 60 }, () => '- one two three').join('\n') + '\n```';
  assert.equal(doc(`${words(200)}\n\n${code}\n\nAfter.`).text, words(200), 'code is not cut inside');
  const sentence = `${words(99)}. `.repeat(16).trim();
  const huge = doc(`${words(100)}\n\n${sentence}`);
  assert.equal(huge.text, `${words(100)}\n\n${`${words(99)}. `.repeat(3).trim()}`, 'a paragraph far over the limit ends at a sentence');
  assert.equal(doc(words(2000)).text, `${words(400)} …`);
});

test('mainAnswer: the main deliverable if it is a document in the workspace; anything else is no answer, never an error', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ira-answer-'));
  try {
    const ws = path.join(dir, 'ws');
    fs.mkdirSync(path.join(ws, 'notes'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'REPORT.md'), '# T\n\n## Summary\n\nYes.\n');
    fs.writeFileSync(path.join(ws, 'notes/a.md'), '# T\n\n## Summary\n\nNo.\n');
    fs.writeFileSync(path.join(ws, 'a.ts'), '# T\n\n## Summary\n\nNo.\n');
    fs.writeFileSync(path.join(dir, 'secret.md'), '# T\n\n## Summary\n\nSecret.\n');
    fs.symlinkSync(path.join(dir, 'secret.md'), path.join(ws, 'link.md'));
    assert.equal(mainAnswer(ws, ['notes/a.md', 'REPORT.md — the report'])?.text, 'Yes.', 'not the notes listed before it');
    assert.equal(mainAnswer(ws, ['a.ts']), undefined);
    assert.equal(mainAnswer(ws, ['gone.md']), undefined);
    assert.equal(mainAnswer(ws, ['link.md']), undefined, 'a link out of the workspace');
    assert.equal(mainAnswer(ws, []), undefined);
    assert.equal(mainAnswer(path.join(dir, 'none'), ['REPORT.md']), undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the report quotes the answer, says where it goes on, and when there is none', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ira-answer-'));
  try {
    const meta = createRun({ home, objective: 'o', deadline: new Date(Date.now() + 3_600_000), workers: 1 });
    const section = (answer?: Parameters<typeof renderReport>[0]['answer']) => renderReport({ meta, tasks: [], commits: [], answer }).match(/## The answer\n\n([^]*?)\n\n## (?=[^#])/)?.[1];
    assert.equal(section({ path: 'REPORT.md', heading: 'TL;DR', words: 3, text: 'One.\n\n## Two\n| a |' }), 'From `REPORT.md`, "TL;DR", word for word:\n\n> One.\n>\n> ## Two\n> | a |', 'its headings stay inside the quote');
    assert.match(section({ path: 'REPORT.md', heading: 'Summary', words: 2340, text: 'One.', cut: true })!, /> One\.\n\nIt goes on in `REPORT\.md` \(2,340 words in all\)\.$/);
    assert.equal(section({ path: 'REPORT.md', sections: ['Setup', 'Repair'] }), '`REPORT.md` has no summary. Its sections: Setup; Repair.');
    assert.equal(section({ path: 'REPORT.md', sections: [] }), '`REPORT.md` has no summary.');
    assert.equal(section(undefined), undefined, 'a code run has no such section');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
