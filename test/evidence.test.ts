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
/** A web_search call that came back, with one outcome per query. */
const searched = (...queries: Array<'ok' | 'empty' | 'limited' | 'not-sent' | string>) => ({
  type: 'tool_execution_end',
  toolName: 'web_search',
  result: { content: [], details: { queries: queries.map((q) => (['ok', 'empty', 'limited', 'not-sent'].includes(q) ? { state: q } : { state: 'failed', error: q })) } },
});

test('Evidence counts searches and DISTINCT pages actually opened; ignores other tools and malformed args', () => {
  const ev = new Evidence();
  assert.equal(ev.line(), '', 'no web use => no line');
  ev.observe('t1', start('web_search', { queries: ['a', 'b', 'c'] })); // sent is not answered: counted when it comes back
  assert.equal(ev.line(), '');
  ev.observe('t1', searched('ok', 'ok', 'empty'));
  ev.observe('t1', searched('ok'));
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
      agent.emit(searched('ok', 'ok'));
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

test('Evidence: queries that got no answer are said so, and search is in trouble from the first failure until the next answer', () => {
  const ev = new Evidence();
  assert.equal(ev.searchTrouble(), undefined);
  assert.equal(ev.observe('t1', searched('ok', 'limited', 'not-sent')), undefined, 'rate-limited engines are not an outage');
  assert.match(ev.line(), /3 search queries \(1 answered, 2 rate-limited\), 0 page opens/);
  assert.equal(ev.observe('t1', searched('fetch failed (getaddrinfo ENOTFOUND s.example)')), 'down');
  assert.equal(ev.searchTrouble(), 'Web search is not working right now (the last attempt failed: fetch failed (getaddrinfo ENOTFOUND s.example)).');
  assert.equal(ev.observe('t2', searched('fetch failed', 'SearXNG timed out')), undefined, 'down only once');
  assert.equal(ev.searchTrouble(), 'Web search is not working right now (the last 3 attempts failed: SearXNG timed out).');
  assert.match(ev.line(), /6 search queries \(1 answered, 3 failed, 2 rate-limited\)/);
  assert.equal(ev.observe('t2', { type: 'tool_execution_end', toolName: 'web_search', isError: true, result: { content: [{ type: 'text', text: 'Operation aborted' }] } }), undefined, 'a call that was aborted says nothing about search');
  assert.equal(ev.snapshot.searches, 6);
  assert.equal(ev.observe('t2', searched('empty')), 'up');
  assert.equal(ev.searchTrouble(), undefined);
  assert.deepEqual(ev.snapshot.byTask, { t1: { searches: 4, fetches: 0 }, t2: { searches: 3, fetches: 0 } });
  const all = new Evidence();
  all.observe('t1', searched('x', 'x'));
  assert.match(all.line(), /2 search queries \(0 answered, 2 failed\)/);
});

test('Evidence: the daemon\'s own check counts as an attempt, not as a query; it survives a restart', () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ira-ev-')), 'evidence.json');
  const a = new Evidence(f);
  a.noteCheck({ state: 'unknown', detail: 'no extension' });
  assert.equal(a.searchTrouble(), undefined);
  a.noteCheck({ state: 'failed', detail: 'fetch failed (EHOSTUNREACH)' });
  assert.equal(a.line(), '', 'no query was sent');
  assert.match(new Evidence(f).searchTrouble()!, /the last attempt failed: fetch failed \(EHOSTUNREACH\)/);
  const b = new Evidence(f);
  b.noteCheck({ state: 'unknown', detail: 'no extension' });
  assert.match(b.searchTrouble()!, /EHOSTUNREACH/, 'a check that could not run says nothing about search');
  assert.equal(b.observe('t1', searched('ok')), 'up');
  assert.equal(new Evidence(f).searchTrouble(), undefined);
  assert.match(new Evidence(f).line(), /1 search query, 0 page opens/);
  b.noteCheck({ state: 'limited', detail: 'brave' });
  assert.equal(b.searchTrouble(), undefined);
});

test('search that dies mid-run: the next planner call and the next worker are told, the log says so, and nobody is told once it answers', async () => {
  const h = await makeHarness({
    workers: 1,
    planner: (n, { board, store }) => {
      if (n === 1) {
        store.update({ dod: TEST_PLAN.dod });
        board.add([
          { title: 'one', instructions: 'i', doneWhen: 'd', touches: ['a.md'] },
          { title: 'two', instructions: 'i', doneWhen: 'd', touches: ['b.md'] },
          { title: 'three', instructions: 'i', doneWhen: 'd', touches: ['c.md'] },
        ]);
        return;
      }
      if (n === 2) return void board.add([{ title: 'four', instructions: 'i', doneWhen: 'd', touches: ['d.md'] }]);
      return { declare: 'ok' };
    },
    worker: (t, cwd, { agent }) => {
      if (t.id === 't1') agent.emit(searched('ok'));
      if (t.id === 't2') agent.emit(searched('fetch failed (ENOTFOUND)'));
      if (t.id === 't4') agent.emit(searched('ok'));
      write(cwd, `${t.id}.md`, 'x');
      return done();
    },
  });
  try {
    assert.equal(await h.orch.run(), 'completed');
    const prompt = (id: string) => h.workerPrompts.get(id)![0];
    assert.doesNotMatch(prompt('t1'), /Web search is down/);
    assert.doesNotMatch(prompt('t2'), /Web search is down/);
    assert.match(prompt('t3'), /# Web search is down\nWeb search is not working right now \(the last attempt failed: fetch failed \(ENOTFOUND\)\)\. Try it once/);
    assert.ok(prompt('t3').indexOf('# Your task') < prompt('t3').indexOf('# Web search is down'), 'in the task section: the run context stays the same for every session');
    assert.match(h.plannerPrompts[1], /# Budget\n[\s\S]*Web search is not working right now[^\n]*Plan for it/);
    assert.match(h.plannerPrompts[1], /2 search queries \(1 answered, 1 failed\)/);
    assert.doesNotMatch(h.plannerPrompts[2], /not working right now/);
    assert.deepEqual(h.events().filter((e) => e.type === 'search_down' || e.type === 'search_up').map((e) => [e.type, e.id, e.error]), [['search_down', 't2', 'fetch failed (ENOTFOUND)'], ['search_up', 't4', undefined]]);
    assert.match(fs.readFileSync(h.store.paths.journal, 'utf8'), /Web search stopped answering: fetch failed \(ENOTFOUND\)[\s\S]*Web search answers again/);
  } finally {
    h.cleanup();
  }
});

test('a run whose searches got no answer says so right under its outcome', async () => {
  const h = await makeHarness({
    workers: 1,
    planner: (n, { board, store }) => {
      if (n > 1) return { declare: 'ok' };
      store.update({ dod: TEST_PLAN.dod });
      board.add([{ title: 'research', instructions: 'i', doneWhen: 'd' }]);
    },
    worker: (_t, cwd) => {
      const dir = path.join(h.store.paths.sessions, 't1-a1');
      fs.mkdirSync(dir, { recursive: true });
      const result = { type: 'message', timestamp: new Date().toISOString(), message: { role: 'toolResult', toolName: 'web_search', toolCallId: 'c', content: [{ type: 'text', text: 'Today: 2026-11-25 · 1 query · 0 unique results\n## "a "quoted" query" (0)\n\nNote: "a "quoted" query": search failed: fetch failed' }] } };
      fs.writeFileSync(path.join(dir, 's.jsonl'), JSON.stringify(result) + '\n');
      write(cwd, 'notes.md', 'x');
      return done();
    },
  });
  try {
    assert.equal(await h.orch.run(), 'completed');
    const report = fs.readFileSync(h.store.paths.report, 'utf8').split('\n');
    const outcome = report.findIndex((l) => /declared complete by the planner/.test(l));
    assert.match(report[outcome + 2], /^\*\*How it was checked:\*\*/);
    assert.match(report[outcome + 4], /^⚠️ \*\*Web search answered none of 1 queries\*\* \(fetch failed\): findings rest on pages/);
    assert.ok(report.includes('- Web: 0 of 1 search queries answered, 0 pages read'));
    assert.match(report.join('\n'), /Trouble: web search down for 1 of 1 queries \(fetch failed\)/);
  } finally {
    h.cleanup();
  }
});

test('planner prompt: how many more tasks fit is measured from the tasks done, and nothing is claimed before that', async () => {
  const { tasksThatFit } = await import('../src/loop.js');
  assert.equal(tasksThatFit([60_000], 2, 600_000), undefined, 'one task is no measure');
  assert.deepEqual(tasksThatFit([600_000, 60_000, 120_000], 2, 1_200_000), { typicalMs: 120_000, of: 3, more: 20 });
  assert.equal(tasksThatFit([60_000, 60_000], 2, -5)!.more, 0);
  const h = await makeHarness({
    workers: 1,
    planner: (n, { board, store }) => {
      if (n === 1) {
        store.update({ dod: TEST_PLAN.dod });
        board.add([{ title: 'one', instructions: 'i', doneWhen: 'd', touches: ['a.md'] }, { title: 'two', instructions: 'i', doneWhen: 'd', touches: ['b.md'] }]);
        return;
      }
      return { declare: 'ok' };
    },
    worker: (t, cwd) => (write(cwd, `${t.id}.md`, 'x'), done()),
  });
  try {
    assert.equal(await h.orch.run(), 'completed');
    for (const p of h.plannerPrompts) assert.doesNotMatch(p, /tokens\/s|one request at a time/);
    assert.match(h.plannerPrompts[0], /1 workers run in parallel and share one model server\.\n/, 'nothing measured yet');
    assert.match(h.plannerPrompts[1], /share one model server\. A work task took about \S+ \(median of 2 done\), so about \d+ more fit before wrap-up\.\n/);
  } finally {
    h.cleanup();
  }
});
