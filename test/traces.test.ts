import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findTraces, traceCount } from '../src/traces.js';
import { WORKER_SYSTEM, workerSystem } from '../src/agent/prompts.js';

const pad = (n: number) => `${'Body text for the reader. '.repeat(Math.ceil(n / 26)).slice(0, n)}\n`;

test('findTraces: board task ids in id-like places and notes about the work; not the same words in prose', () => {
  const hits = [
    'Retry layering (t6 quantification): aider retries three times.',
    'Corroboration (added this task): two more sources agree.',
    'Parser stack [t8]: three layers.',
    'llama.cpp has no thinking doc (t11, from opened pages).',
    'This section was added in this pass from opened pages.',
    'As noted in task t2, the cap holds.',
  ];
  const prose = [
    'We compare t3 instances and t2.micro ones.', // AWS: ids on the board, but not in id-like places
    'Benchmarks ran on (t2.micro) and (t3-large), (c5 vs t3).',
    'This task is hard for models, and the next task harder.', // research about ML tasks
    'The planner of the city approved it.',
    'A T1-weighted scan (t99 is not on the board).',
  ];
  const t = findTraces('REPORT.md', ['# Report', ...hits, ...prose].join('\n'), ['t1', 't2', 't3', 't6', 't8', 't11'], []);
  assert.deepEqual(t.process, hits);
});

test('findTraces: pointers to other workspace files, by path or by a unique name', () => {
  const text = 'See notes/repair.md for the details, and 5-counter-evidence.md. The README.md of llama.cpp is upstream. REPORT.md is this file. The run finished.';
  const files = ['REPORT.md', 'notes/repair.md', 'notes/5-counter-evidence.md', 'notes/a/README.md', 'notes/b/README.md', 'notes/unused.md', 'scripts/run'];
  // --repo mode: the run added docs/README.md, and "README.md" names the user's own root README too.
  assert.deepEqual(findTraces('REPORT.md', 'See README.md.', [], ['docs/README.md'], ['README.md', 'docs/README.md']).files, []);
  assert.deepEqual(findTraces('REPORT.md', text, [], files).files, ['notes/repair.md', 'notes/5-counter-evidence.md'], 'README.md is not unique; the file itself, unmentioned ones and a bare name without an extension ("run") do not count');
});

test('findTraces: a long document needs a summary or answer among its first top-level sections', () => {
  const doc = (sections: string[]) => ['# Title', ...sections.flatMap((s) => [`## ${s}`, pad(1500)])].join('\n');
  const body = ['1. Repair', '2. Constrained decoding', '3. Thinking budgets'];
  assert.equal(findTraces('R.md', doc(['Executive summary', ...body]), [], []).noAnswerFirst, undefined, 'answer first');
  assert.deepEqual(findTraces('R.md', doc([...body, 'Executive summary']), [], []).noAnswerFirst, { later: { heading: '## Executive summary', atPct: 75 } });
  assert.deepEqual(findTraces('R.md', doc(body), [], []).noAnswerFirst, {}, 'none at all');
  const subsections = ['# Title', ...body.flatMap((s) => [`## ${s}`, '### Recommendation', pad(1500)])].join('\n');
  assert.deepEqual(findTraces('R.md', subsections, [], []).noAnswerFirst, {}, 'per-section recommendations are not the answer');
  assert.equal(findTraces('R.md', ['# T', '## a', 'x', '## b', 'y', '## c', 'z'].join('\n'), [], []).noAnswerFirst, undefined, 'a short document is not judged');
  const h1 = [...body, 'Summary'].flatMap((s) => [`# ${s}`, '## Recommendation', pad(1500)]).join('\n'); // sections at level 1
  assert.deepEqual(findTraces('R.md', h1, [], []).noAnswerFirst, { later: { heading: '# Summary', atPct: 75 } }, 'the top level is the one the sections use');
  assert.equal(traceCount(findTraces('R.md', doc(['Summary', ...body]), [], [])), 0);
  const fenced = ['# Title', '## Summary', pad(500), '```bash', '# install', 'make', '# run', 'make run', '```', ...body.flatMap((x) => [`## ${x}`, pad(1500)])].join('\n');
  assert.equal(findTraces('R.md', fenced, [], []).noAnswerFirst, undefined, 'comments in a code block are not headings');
  // A four-backtick fence showing a ``` line closes only on four; the # lines after the inner ``` are still code.
  const nested = ['# Title', '## Summary', pad(500), '````md', '```bash', '```', '# run', '# test', '# deploy', '````', ...body.flatMap((x) => [`## ${x}`, pad(1500)])].join('\n');
  assert.equal(findTraces('R.md', nested, [], []).noAnswerFirst, undefined, 'a longer fence closes only on its own length');
  const indented = ['# Title', '## Summary', pad(500), '- Install:', '  ```bash', '# run', '# test', '# deploy', '  ```', ...body.flatMap((x) => [`## ${x}`, pad(1500)])].join('\n');
  assert.equal(findTraces('R.md', indented, [], []).noAnswerFirst, undefined, 'an indented fence (in a list item) is code too');
});

test('workerSystem: the reader rule only with enforceTraces; otherwise the plain worker prompt', () => {
  assert.equal(workerSystem(false), WORKER_SYSTEM);
  assert.doesNotMatch(WORKER_SYSTEM, /read on its own/);
  assert.match(workerSystem(true), /^[\s\S]*\n- The run's main deliverable \(the file the user reads, listed first; not the notes files\) is read on its own/);
});
