import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { markMemory, memoryNote, namedSources, seenIn } from '../src/leads.js';
import { applyPlan } from '../src/preflight.js';
import { makePlannerTools } from '../src/agent/tools.js';
import { buildVerifierPrompt, buildWorkerPrompt, PLANNER_SYSTEM, PREFLIGHT_SYSTEM } from '../src/agent/prompts.js';
import { collectRunStats, readSession, renderStats } from '../src/stats.js';
import { createRun, RunStore } from '../src/run.js';
import { Board } from '../src/board.js';

test('namedSources: pages with or without a scheme, arXiv ids and DOIs, each once; not bare sites, files or placeholders', () => {
  const text = `Open XGrammar (arXiv:2411.15100, https://arxiv.org/abs/2411.15100v2), github.com/mlc-ai/xgrammar, https://www.Ollama.com/blog/structured-outputs/. DOI 10.1145/3539618.3591969,
    then docs.vllm.ai/en/latest/features and https://github.com/ggml-org/llama.cpp/issues/32853#issuecomment-1 (see doi.org/10.1145/3539618.3591969), arXiv id 1409.0473, 2307.03172.`;
  assert.deepEqual(namedSources(text).sort(), ['10.1145/3539618.3591969', '1409.0473', '2307.03172', '2411.15100', 'docs.vllm.ai/en/latest/features', 'github.com/ggml-org/llama.cpp/issues/32853', 'github.com/mlc-ai/xgrammar', 'ollama.com/blog/structured-outputs']);
  const none = 'Search restic.net and the docs at support.apple.com. Write notes/a.md and src/node.js/x.ts; run `npm test`, install.sh/uninstall.sh, lib.rs/main.rs. Use arxiv.org/abs/<id> or api.github.com/repos/{owner}. xmlns="http://www.w3.org/2000/svg". Version 10.5, 2026.12, 30 tok/s, 1234.5678, 1512.5000, 2401.1234 units, 3.14.';
  assert.deepEqual(namedSources(none), []);
});

test('namedSources: the query that names a page stays; publishers, markup and quotes do not add to it', () => {
  assert.deepEqual(namedSources('https://news.ycombinator.com/item?id=123&utm_source=x and openreview.net/forum?id=ABC#c1'), ['news.ycombinator.com/item?id=123', 'openreview.net/forum?id=abc']);
  assert.deepEqual(namedSources('https://dl.acm.org/doi/10.1145/3539618.3591969'), ['10.1145/3539618.3591969']);
  assert.deepEqual(namedSources('**https://github.com/x/y** and “github.com/q/r”, docs.rs/tantivy, https://my.shop/item'), ['github.com/x/y', 'github.com/q/r', 'docs.rs/tantivy', 'my.shop/item']);
});

const world = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ira-leads-'));
  const meta = createRun({ home: dir, objective: 'Compare it with https://example.org/asked', deadline: new Date(Date.now() + 3_600_000), workers: 1 });
  const store = RunStore.open(meta.runDir);
  const put = (f: string, text: string) => {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, text);
  };
  const line = (toolName: string, text: string, role = 'toolResult') => JSON.stringify({ type: 'message', timestamp: '2026-12-02T10:00:00.000Z', message: { role, toolName, toolCallId: 'c', content: [{ type: 'text', text }] } }) + '\n';
  return { dir, meta, store, p: store.paths, put, line };
};

test('seenIn: the objective, results, the workspace, pages that opened and what search answered; not what a model or the planner wrote', () => {
  const { dir, meta, p, put, line } = world();
  try {
    put(path.join(p.ws, 'a/b/c/d/e/f/g/h/a.md'), 'see https://Example.org/Notes');
    put(path.join(p.ws, '.git/x.md'), 'https://example.org/git');
    put(path.join(p.ws, 'data.bin'), 'https://example.org/binary');
    put(path.join(p.pages, '1.md'), '---\nurl: https://example.org/page\nstatus: ok\n---\nlinks to https://example.org/linked');
    put(path.join(p.pages, '2.md'), '---\nurl: https://example.org/dead\nstatus: not-found\n---\n404');
    const fetched = (details: object, text: string) => JSON.stringify({ type: 'message', message: { role: 'toolResult', toolName: 'web_fetch', content: [{ type: 'text', text }], details } }) + '\n';
    put(path.join(p.sessions, 't1-a1/s.jsonl'), line('web_search', '## "example.org/query" (0)\n[1] https://example.org/found\nNote: "example.org/noted": 0 results') + line('bash', 'https://example.org/bash') + line('web_search', 'https://example.org/said', 'assistant')
      + fetched({ pages: [{ url: 'https://example.org/open', status: 'ok' }, { url: 'https://example.org/missing', status: 'ok', notFound: true }, { url: 'https://example.org/failed', status: 'error' }] }, 'https://example.org/missing\nFAILED: page not found (HTTP 404) https://example.org/failed')
      + fetched({ pages: [{ url: 'https://example.org/whole', status: 'ok' }] }, 'it says https://example.org/inside') + line('read_pdf', 'https://example.org/pdf') + 'not json "toolName":"web_search"\n');
    put(path.join(p.sessions, 'preflight/s.jsonl'), line('ask_user', 'compare with https://example.org/answer'));
    const seen = seenIn({ texts: [meta.objective], wsDir: p.ws, pagesDir: p.pages, sessionsDir: p.sessions });
    for (const x of ['asked', 'notes', 'page', 'linked', 'found', 'open', 'whole', 'inside', 'pdf', 'answer']) assert.ok(seen(`example.org/${x}`), x);
    for (const x of ['git', 'binary', 'dead', 'query', 'noted', 'bash', 'said', 'missing', 'failed']) assert.ok(!seen(`example.org/${x}`), x);
    assert.equal(seenIn({ texts: [], wsDir: path.join(dir, 'none'), pagesDir: path.join(dir, 'none'), sessionsDir: path.join(dir, 'none') })('x'), false, 'nothing there is nothing seen');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('seenIn: a source counts where it stands as itself, not inside a longer host, path or number', () => {
  const none = { wsDir: '/none', pagesDir: '/none', sessionsDir: '/none' };
  const seen = seenIn({ texts: ['https://github.com/foo/bar-fork phoenix.org/a docs.y.org/b example.org/about x.org/c.html 12411.15100 2307.031725 https://news.ycombinator.com/item?id=1234'], ...none });
  for (const s of ['github.com/foo/bar', 'x.org/a', 'y.org/b', 'example.org/a', 'x.org/c', '2411.15100', '2307.03172', 'news.ycombinator.com/item?id=123']) assert.ok(!seen(s), s);
  const ok = seenIn({ texts: ['https://www.github.com/foo/bar. (example.org/a), x.org/c/d arXiv:2411.15100v2 arxiv.org/abs/2307.03172'], ...none });
  for (const s of ['github.com/foo/bar', 'example.org/a', 'x.org/c', '2411.15100', '2307.03172']) assert.ok(ok(s), s);
});

test('a big checkout does not crowd out what the run has read', () => {
  const { dir, p, put, line } = world();
  try {
    for (let i = 0; i < 4; i++) put(path.join(p.ws, `data${i}.json`), 'x'.repeat(9_000_000));
    put(path.join(p.sessions, 't1-a1/s.jsonl'), line('web_search', 'https://example.org/found'));
    assert.ok(seenIn({ texts: [], wsDir: p.ws, pagesDir: p.pages, sessionsDir: p.sessions })('example.org/found'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('memoryNote: which tasks name what, how many; nothing when there is nothing to say', () => {
  assert.equal(memoryNote([{ id: 't1', sources: [] }]), undefined);
  const many = Array.from({ length: 8 }, (_, i) => `2401.0000${i}`);
  assert.match(memoryNote([{ id: 't1', sources: ['2308.01247'] }, { id: 't3', sources: [] }, { id: 't2', sources: many }])!, /^FROM MEMORY \(9, nowhere in this run yet\): t1: 2308\.01247; t2: 2401\.00000, .*2401\.00005 \(\+2\)\. Remembered sources/);
});

test('add_tasks and update_task tell the planner, mark the task for its worker, and the stats count it', async () => {
  const { dir, store, p, put } = world();
  try {
    const board = new Board();
    const tools = makePlannerTools({ board, store, persist: () => {}, declared: {}, actions: { count: 0 } });
    const call = async (name: string, args: object) => ((await (tools.find((t) => t.name === name) as any).execute('1', args)).content[0].text as string);
    const t = (title: string, instructions: string) => ({ title, instructions, doneWhen: 'd', touches: [`${title}.md`] });
    const added = await call('add_tasks', { tasks: [t('a', 'Read arXiv 2308.01247 and https://example.org/asked'), { ...t('bad', 'github.com/x/y'), touches: [] }, t('c', 'Find recent work')] });
    assert.match(added, /^Added: t1, t2\.\nERROR [^\n]*\nFROM MEMORY \(1, nowhere in this run yet\): t1: 2308\.01247\./, 'not what the user named, not a task that was refused');
    assert.equal(board.all().length, 2);
    assert.deepEqual(board.all().map((x) => x.fromMemory), [['2308.01247'], undefined]);
    const prompt = (id: string) => buildWorkerPrompt({ meta: store.meta }, board.get(id)!, { outputTokens: 1000, toolCalls: 5 });
    assert.match(prompt('t1'), /Named from memory by the planner, not verified: 2308\.01247\. Check that each/);
    assert.doesNotMatch(prompt('t2'), /Named from memory/);
    assert.deepEqual(Board.fromJSON(board.toJSON(), 3).get('t1')!.fromMemory, ['2308.01247'], 'kept across a restart');
    assert.match(await call('update_task', { id: 't2', doneWhen: 'github.com/q/r is cited' }), /^Updated t2\.\nFROM MEMORY \(1, .*t2: github\.com\/q\/r\./);
    assert.equal(await call('update_task', { id: 't1', instructions: 'Find recent work' }), 'Updated t1.');
    assert.deepEqual([board.get('t1')!.fromMemory, board.get('t2')!.fromMemory], [undefined, ['github.com/q/r']], 'rewritten: no longer marked');
    assert.equal(await call('update_task', { id: 't2', title: 'other' }), 'Updated t2.', 'said once');
    assert.deepEqual(board.get('t2')!.fromMemory, ['github.com/q/r'], 'still marked');
    assert.match(await call('update_task', { id: 't2', instructions: 'github.com/q/r and github.com/new/one' }), /^Updated t2\.\nFROM MEMORY \(1, .*t2: github\.com\/new\/one\./);
    const verify = buildVerifierPrompt({ meta: store.meta }, board.get('t2')!, { status: 'done', summary: 's', assumptions: [] }, { text: '', truncated: false }, []);
    assert.match(verify, /named these sources from memory, unverified: github\.com\/q\/r, github\.com\/new\/one\. The worker may have replaced/);
    assert.doesNotMatch(buildVerifierPrompt({ meta: store.meta }, board.get('t1')!, { status: 'done', summary: 's', assumptions: [] }, { text: '', truncated: false }, []), /from memory/);
    put(path.join(p.ws, 'notes/a.md'), 'arXiv:2308.01247');
    assert.equal(await call('add_tasks', { tasks: [t('d', 'Read arXiv 2308.01247')] }), 'Added: t3.', 'seen by now');
    const many = await call('add_tasks', { tasks: Array.from({ length: 9 }, (_, i) => t(`m${i}`, i ? 'x' : 'github.com/a/b')) });
    assert.match(many, /NOT ADDED \(1;[^\n]*\nFROM MEMORY \(1, /);
    const result = (toolName: string, text: string) => JSON.stringify({ type: 'message', timestamp: '2026-12-02T10:00:00.000Z', message: { role: 'toolResult', toolName, toolCallId: 'c', content: [{ type: 'text', text }] } });
    const log = [result('add_tasks', added), result('update_task', 'Updated t2.\nFROM MEMORY (3, nowhere in this run yet): x'), result('read', 'FROM MEMORY (9, x')];
    assert.deepEqual([readSession(log).memorySources, readSession(log).tasksAdded], [4, 2]);
    put(path.join(p.sessions, 'planner-1/s.jsonl'), log.join('\n') + '\n');
    assert.match(renderStats([collectRunStats(store.meta.runDir)]), /^planner sources from memory\s+4$/m);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the planner and pre-flight are told not to name sources from memory', () => {
  for (const s of [PLANNER_SYSTEM, PREFLIGHT_SYSTEM]) assert.match(s, /never write paper ids, issue numbers or URLs from memory/);
});

test('an approved pre-flight plan is marked too, except what the user said; a worker’s result counts as seen', () => {
  const { dir, store, p, put, line } = world();
  try {
    put(path.join(p.sessions, 'preflight/s.jsonl'), line('ask_user', 'compare with github.com/acme/tool'));
    const board = new Board();
    const task = (title: string, instructions: string) => ({ title, instructions, doneWhen: 'd', touches: [`${title}.md`] });
    applyPlan(store, board, { approach: 'a', definitionOfDone: ['x'], deliverables: ['R.md'], tasks: [task('a', 'Read arXiv 2308.01247'), task('b', 'Read github.com/acme/tool')] } as any);
    assert.deepEqual(board.all().map((t) => t.fromMemory), [['2308.01247'], undefined]);
    board.start('t2');
    board.complete('t2', { status: 'done', summary: 'see github.com/w/found', assumptions: [], followups: ['open github.com/w/next'] }, 'aaaaaaaa');
    board.add([{ ...task('c', 'github.com/w/found and github.com/w/next') }]);
    assert.deepEqual(markMemory(store, board, ['t3']), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
