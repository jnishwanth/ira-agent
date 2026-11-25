import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Evidence, normUrl } from '../src/evidence.js';
import { WORKER_SYSTEM, PLANNER_SYSTEM, PREFLIGHT_SYSTEM } from '../src/agent/prompts.js';
import { renderReport } from '../src/journal.js';
import { createRun } from '../src/run.js';
import { done, makeHarness, TEST_PLAN, write } from './helpers/harness.js';

const start = (toolName: string, args: any) => ({ type: 'tool_execution_start', toolName, args });

test('Evidence counts searches and DISTINCT pages actually opened; ignores other tools and malformed args', () => {
  const ev = new Evidence();
  assert.equal(ev.line(), '', 'no web use => no line');
  ev.observe('t1', start('web_search', { queries: ['a', 'b', 'c'] }));
  ev.observe('t1', start('web_search', { query: 'd' }));
  ev.observe('t1', start('web_fetch', { urls: ['https://x.com/a#frag', 'https://x.com/b/'] }));
  ev.observe('t2', start('web_fetch', { url: 'https://X.com/a' })); // same page, different case + fragment
  ev.observe('t2', start('bash', { command: 'ls' }));
  ev.observe('t2', { type: 'message_end' });
  ev.observe('t2', start('web_fetch', { urls: [123, '', null] }));
  assert.deepEqual([ev.snapshot.searches, ev.snapshot.fetches, ev.distinctPages], [4, 3, 2]);
  assert.deepEqual(ev.snapshot.byTask, { t1: { searches: 4, fetches: 2 }, t2: { searches: 0, fetches: 1 } });
  assert.equal(ev.hasFetched('https://x.com/b'), true);
  assert.equal(ev.hasFetched('https://x.com/c'), false);
  assert.equal(normUrl(' https://A.com/p/#x '), 'https://a.com/p');
  assert.match(ev.line(), /4 search queries, 3 page opens \(2 distinct pages actually read\)/);
});

test('Evidence: pages the fetch tool reports as failed or empty are not counted as read; link listings are not reading', () => {
  const ev = new Evidence();
  const end = (pages: Array<{ url: string; status: string }>, extra: Record<string, unknown> = {}) => ({ type: 'tool_execution_end', toolName: 'web_fetch', result: { content: [], details: { pages, ...extra } } });
  ev.observe('t1', start('web_fetch', { urls: ['https://a.com/ok', 'https://a.com/404', 'https://a.com/thin'] }));
  ev.observe('t1', end([{ url: 'https://a.com/ok', status: 'ok' }, { url: 'https://a.com/404', status: 'error' }, { url: 'https://a.com/thin', status: 'thin' }]));
  assert.equal(ev.distinctPages, 1);
  assert.match(ev.line(), /3 page opens \(1 distinct pages actually read; 2 more failed, were blocked or came back empty\)/);
  // a later successful retry of the thin page counts it after all
  ev.observe('t1', start('web_fetch', { url: 'https://a.com/thin', js: true }));
  ev.observe('t1', end([{ url: 'https://a.com/thin', status: 'ok' }]));
  assert.equal(ev.distinctPages, 2);
  // links: true is navigation
  ev.observe('t1', start('web_fetch', { urls: ['https://a.com/nav'], links: true }));
  ev.observe('t1', end([{ url: 'https://a.com/nav', status: 'ok' }], { links: true }));
  assert.deepEqual([ev.snapshot.fetches, ev.distinctPages], [4, 2]);
});

test('Evidence persists to disk and resumes across daemon restarts', () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ira-ev-')), 'evidence.json');
  const a = new Evidence(f);
  a.observe('t1', start('web_fetch', { url: 'https://a.com' }));
  const b = new Evidence(f);
  assert.equal(b.distinctPages, 1);
  b.observe('t2', start('web_fetch', { url: 'https://a.com/' }));
  assert.equal(b.distinctPages, 1, 'same page after resume is not double counted');
  assert.equal(b.snapshot.fetches, 2);
});

test('prompts carry the research-depth rules: opposing mandates, evidence-based done, use the budget, open what you cite', () => {
  for (const p of [PLANNER_SYSTEM, PREFLIGHT_SYSTEM]) {
    assert.match(p, /EVIDENCE DEPTH, not by files existing/);
    assert.match(p, /opposing mandates/);
    assert.match(p, /Use the budget/);
    assert.match(p, /Split research by QUESTION/);
  }
  assert.match(WORKER_SYSTEM, /Search snippets are for discovery, not evidence: open \(web_fetch\) every source you rely on/);
  assert.match(WORKER_SYSTEM, /at least 6 pages actually opened/);
  // Run 2026-11-24-1045: one 88k-char write took 17.6 min, longer than the whole task budget, and was lost.
  assert.match(WORKER_SYSTEM, /Write a long document .* in parts: .* Keep every write or edit under about 10,000 characters/);
});

test('planner prompt shows time left and the web evidence so far; the run report states the evidence', async () => {
  const h = await makeHarness({
    workers: 1,
    planner: (n, { board, store }) => {
      if (n === 1) {
        store.update({ dod: TEST_PLAN.dod });
        board.add([{ title: 'research it', instructions: 'i', doneWhen: 'd' }]);
        return;
      }
      return { declare: 'ok' };
    },
    worker: (_t, cwd, { agent }) => {
      agent.emit(start('web_search', { queries: ['q1', 'q2'] }));
      agent.emit(start('web_fetch', { urls: ['https://a.com/1', 'https://b.com/2'] }));
      write(cwd, 'notes.md', 'x');
      return done();
    },
  });
  try {
    assert.equal(await h.orch.run(), 'completed');
    assert.doesNotMatch(h.plannerPrompts[0], /Web evidence so far/, 'nothing yet on the first call');
    assert.match(h.plannerPrompts[0], /# Budget\n.*elapsed, .*left until the deadline.*\n.*Output tokens used so far/s);
    assert.match(h.plannerPrompts[1], /Web evidence so far: 2 search queries, 2 page opens \(2 distinct pages actually read\)\./);
    assert.match(fs.readFileSync(h.store.paths.report, 'utf8'), /- Web evidence so far: 2 search queries, 2 page opens/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(h.store.paths.state, 'evidence.json'), 'utf8')).fetched.length, 2);
  } finally {
    h.cleanup();
  }
});

test('renderReport omits the evidence line when there is none', () => {
  const meta = createRun({ home: fs.mkdtempSync(path.join(os.tmpdir(), 'ira-ev-')), objective: 'x', deadline: new Date(), workers: 1 });
  assert.doesNotMatch(renderReport({ meta, tasks: [], commits: [] }), /Web evidence/);
  assert.match(renderReport({ meta, tasks: [], commits: [], evidence: 'Web evidence so far: 1 search query' }), /- Web evidence so far: 1 search query/);
});

test('tool guidance comes from the tools: the enabled tools\' own guidelines are appended, once, in tool order', async () => {
  const { withToolNotes } = await import('../src/agent/session.js');
  const defs = [
    { name: 'web_fetch', promptGuidelines: ['Scan before reading.', 'Shared rule.'] },
    { name: 'web_search', promptGuidelines: ['Shared rule.', ' Judge recency by the header. '] },
    { name: 'web_research', promptGuidelines: ['Use web_research for deep questions.'] },
    { name: 'finish_task' },
  ];
  const out = withToolNotes('ROLE PROMPT', ['web_search', 'web_fetch', 'finish_task'], defs);
  assert.equal(out, 'ROLE PROMPT\n\nTool notes (from the tools themselves)\n- Shared rule.\n- Judge recency by the header.\n- Scan before reading.');
  assert.doesNotMatch(out, /web_research/, 'guidance of tools the session does not enable stays out');
  assert.equal(withToolNotes('ROLE PROMPT', ['finish_task'], defs), 'ROLE PROMPT', 'no guidelines, no section');
  assert.doesNotMatch(WORKER_SYSTEM, /links: true|search-engine result pages/, 'IRA\'s prompt does not restate tool usage');
});

test('renderCitationGaps: nothing for a run that cites nothing, a plain line when every cited page was opened, the list when not', async () => {
  const { renderCitationGaps } = await import('../src/agent/prompts.js');
  assert.equal(renderCitationGaps({ cited: 0, unopened: [] }), '');
  assert.match(renderCitationGaps({ cited: 5, unopened: [] }), /All 5 URLs cited in the deliverables were opened/);
  const many = renderCitationGaps({ cited: 40, unopened: Array.from({ length: 25 }, (_, i) => `https://x.example/${i}`) });
  assert.match(many, /Of 40 URLs cited in the deliverables, 25 were never opened/);
  assert.match(many, /- https:\/\/x\.example\/19\n- \(\+5 more\)/, 'at most 20 listed');
});

test('renderCitationGaps: with a main deliverable, its own unopened URLs are listed and the notes only counted', async () => {
  const { renderCitationGaps } = await import('../src/agent/prompts.js');
  const out = renderCitationGaps({ cited: 95, unopened: ['https://n.example/1', 'https://n.example/2', 'https://r.example/x'], primary: { path: 'REPORT.md', cited: 69, unopened: ['https://r.example/x'] } });
  assert.match(out, /Of 69 URLs cited in REPORT\.md, 1 was never opened/);
  assert.match(out, /- https:\/\/r\.example\/x\n/);
  assert.doesNotMatch(out, /n\.example/, 'notes URLs are not listed');
  assert.match(out, /The other deliverables \(notes and the like\) cite 2 more URLs that were never opened; they matter only where REPORT\.md relies on them\./);
  assert.match(renderCitationGaps({ cited: 10, unopened: ['https://n.example/1'], primary: { path: 'REPORT.md', cited: 5, unopened: [] } }), /All 5 URLs cited in REPORT\.md were opened[\s\S]*cite 1 more URL that was never opened/);
});
