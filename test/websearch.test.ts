import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkSearch, queryOutcomes, searchAnswered, searchGate, searchTotal, webExtensionHash } from '../src/websearch.js';
import { healthLines, readSession, renderStats, searchAlert, webLine } from '../src/stats.js';
import { collectRunStats, reportNumbers } from '../src/stats.js';
import { createRun, RunStore } from '../src/run.js';

const states = (o: ReturnType<typeof queryOutcomes>) => o.map((q) => q.state);

test('queryOutcomes: the extension\'s own states; an unknown one is not an answer', () => {
  assert.deepEqual(queryOutcomes({ results: 3, queries: [{ state: 'ok', results: 3 }, { state: 'failed', results: 0, error: 'fetch failed (x)' }, { state: 'limited', results: 0 }, { state: 'new-state' }, null] }, ''), [
    { state: 'ok' },
    { state: 'failed', error: 'fetch failed (x)' },
    { state: 'limited' },
    { state: 'failed' },
    { state: 'failed' },
  ]);
  assert.deepEqual(queryOutcomes(undefined, 'Operation aborted'), [], 'an aborted call has no outcome');
});

test('queryOutcomes: results from before the extension reported states are read from their text', () => {
  const text = [
    'Today: 2026-11-15 · 6 queries · 9 unique results',
    '## "plain" (9)',
    '[1] Title — site.example',
    '    https://site.example/',
    '## "seen already" (4, 4 already listed)',
    '## "site:x.example "exact phrase"" (0)',
    '## "limited" (0)',
    '## "cooling" (0)',
    '## "nothing" (0)',
    '## "same" (0)',
    '## "same" (0)',
    '',
    'Note: "site:x.example "exact phrase"": search failed: fetch failed',
    'Note: "limited": 0 results because engines are rate-limited: brave (too many requests). Waited 20s and retried once. Retry in about a minute with fewer queries.',
    'Note: "cooling": not sent, engines are rate-limited (brave). Searching resumes in 41s; meanwhile read pages you already have.',
    'Note: "nothing": 0 results with all engines answering; rephrase the query (broader terms, fewer quotes).',
    'Note: "same": search failed: SearXNG timed out',
    'Note: "same": 0 results with all engines answering; rephrase the query (broader terms, fewer quotes).',
  ].join('\n');
  const out = queryOutcomes({ results: 9 }, text);
  assert.deepEqual(states(out), ['ok', 'ok', 'failed', 'limited', 'not-sent', 'empty', 'failed', 'empty']);
  assert.equal(out[2].error, 'fetch failed');
  assert.equal(out[6].error, 'SearXNG timed out');
});

test('searchGate: down stops a run unless allowed; rate limits and an unknown state only say so', () => {
  const down = { state: 'failed' as const, url: 'http://s.example', detail: 'fetch failed (ENOTFOUND)' };
  const stop = searchGate(down, false);
  assert.equal(stop.start, false);
  assert.match(stop.message!, /Web search is down at http:\/\/s\.example: fetch failed \(ENOTFOUND\)\.[\s\S]*--allow-no-search/);
  const allowed = searchGate(down, true);
  assert.equal(allowed.start, true);
  assert.match(allowed.message!, /^warning: Web search is down/);
  assert.deepEqual(searchGate({ state: 'ok' }, false), { start: true });
  assert.match(searchGate({ state: 'limited', detail: 'brave' }, false).message!, /rate-limited right now \(brave\)/);
  assert.equal(searchGate({ state: 'limited', detail: 'brave' }, false).start, true);
  assert.equal(searchGate({ state: 'unknown', detail: 'x' }, false).start, true);
});

test('checkSearch asks the web extension itself, and never throws', async () => {
  const loads = async () => undefined;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ira-ext-'));
  const ext = (name: string, body?: string) => {
    fs.mkdirSync(path.join(dir, name));
    if (body !== undefined) fs.writeFileSync(path.join(dir, name, 'search.ts'), body);
    return path.join(dir, name, 'index.ts');
  };
  try {
    assert.deepEqual(await checkSearch(ext('ok', 'export async function searchHealth(): Promise<object> { return { state: "ok", url: "http://s", ms: 3 }; }'), loads), { state: 'ok', url: 'http://s', ms: 3 });
    assert.equal((await checkSearch(ext('down', 'export const searchHealth = async () => ({ state: "failed", detail: "fetch failed (x)" });'), loads)).detail, 'fetch failed (x)');
    assert.deepEqual(await checkSearch(ext('old', 'export const searchOne = 1;'), loads), { state: 'unknown', detail: 'this web extension has no search check' });
    assert.equal((await checkSearch(ext('odd', 'export const searchHealth = async () => "fine";'), loads)).state, 'unknown');
    assert.deepEqual(await checkSearch(ext('throws', 'export const searchHealth = async () => { throw new Error("boom\\nmore"); };'), loads), { state: 'unknown', detail: 'boom' });
    assert.equal((await checkSearch(ext('none'), loads)).state, 'unknown');
    const asked = 'export const searchHealth = async () => { throw new Error("searched"); };';
    assert.deepEqual(await checkSearch(ext('noload', asked), async (e) => `no tools in ${path.basename(path.dirname(e))}`), { state: 'failed', detail: 'no tools in noload' }, 'without the tools it does not matter that search itself answers');
    assert.equal((await checkSearch(ext('loadthrows', asked), async () => { throw new Error('odd'); })).state, 'unknown');
    assert.equal((await checkSearch(ext('slow', 'export const searchHealth = ({ signal }) => new Promise((_r, reject) => signal.addEventListener("abort", () => reject(signal.reason)));'), loads, 30)).state, 'unknown');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const result = (queries: object[]) => JSON.stringify({ type: 'message', timestamp: '2026-12-01T10:00:00.000Z', message: { role: 'toolResult', toolName: 'web_search', toolCallId: 'c', content: [], details: { results: 0, queries } } });

test('ira stats counts queries by outcome, and the report\'s lines say what that means', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ira-ws-'));
  const run = (name: string, queries: object[]) => {
    const meta = createRun({ home, objective: name, deadline: new Date(Date.now() + 3_600_000), workers: 1 });
    const store = RunStore.open(meta.runDir);
    fs.mkdirSync(path.join(store.paths.sessions, 't1-a1'), { recursive: true });
    if (queries.length) fs.writeFileSync(path.join(store.paths.sessions, 't1-a1', 's.jsonl'), result(queries) + '\n');
    return collectRunStats(meta.runDir);
  };
  const failed = (error: string) => ({ state: 'failed', error });
  try {
    const bad = run('bad', [failed('fetch failed (ENOTFOUND)'), failed('fetch failed (ENOTFOUND)'), failed('SearXNG timed out'), { state: 'ok' }]);
    const good = run('good', [{ state: 'ok' }, { state: 'ok' }, { state: 'empty' }, { state: 'limited' }]);
    const limited = run('limited', [{ state: 'limited' }, { state: 'not-sent' }, { state: 'ok' }]);
    const none = run('none', []);
    assert.deepEqual(bad.total.searches, { ok: 1, empty: 0, limited: 0, 'not-sent': 0, failed: 3 });
    assert.equal(searchTotal(good.total.searches), 4);
    assert.equal(searchAnswered(good.total.searches), 3);

    const table = renderStats([bad, good, none]).split('\n');
    assert.match(table.find((l) => l.startsWith('web searches answered'))!, /1\/4 \(25%\)\s+3\/4 \(75%\)\s+—/);
    assert.match(table.find((l) => l.includes('not answered: search down'))!, /3\s+0\s+0/);
    assert.match(table.find((l) => l.includes('answered, no results'))!, /0\s+1\s+0/);
    assert.ok(!table.some((l) => l.includes('cooling down')), 'a row only where some run has one');
    assert.ok(!renderStats([none]).includes('web searches'));

    assert.match(healthLines(bad).join('\n'), /Trouble: web search down for 3 of 4 queries \(fetch failed \(ENOTFOUND\)\)/, 'the most common reason');
    assert.match(healthLines(limited).join('\n'), /Trouble: 2 of 3 search queries rate-limited/);
    assert.match(healthLines(none).join('\n'), /Trouble: none/);

    assert.equal(webLine(bad), 'Web: 1 of 4 search queries answered, 0 pages read');
    assert.equal(webLine(none), undefined);
    assert.match(searchAlert(bad)!, /^\*\*Web search answered only 1 of 4 queries\*\* \(fetch failed \(ENOTFOUND\)\)/);
    assert.match(searchAlert(limited)!, /only 1 of 3 queries\*\* \(rate-limited\)/);
    assert.equal(searchAlert(good), undefined);
    assert.equal(searchAlert(none), undefined);
    assert.equal(searchAlert({ ...good, total: { ...good.total, searches: { ok: 1, empty: 0, limited: 1, 'not-sent': 0, failed: 0 } } }), undefined, 'half is not most');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('readSession reads both kinds of web_search result', () => {
  const old = JSON.stringify({ type: 'message', timestamp: '2026-11-25T10:00:00.000Z', message: { role: 'toolResult', toolName: 'web_search', toolCallId: 'c', details: { results: 0 }, content: [{ type: 'text', text: '## "q" (0)\n\nNote: "q": search failed: fetch failed' }] } });
  const s = readSession([result([{ state: 'ok' }]), old]);
  assert.deepEqual(s.searches, { ok: 1, empty: 0, limited: 0, 'not-sent': 0, failed: 1 });
  assert.deepEqual(s.searchErrors, { 'fetch failed': 1 });
});

test('webExtensionHash: the extension\'s own code decides it, not its tests, notes or packages', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ira-exthash-'));
  const put = (f: string, text: string) => (fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }), fs.writeFileSync(path.join(dir, f), text));
  const hash = () => webExtensionHash(path.join(dir, 'index.ts'));
  try {
    assert.equal(hash(), undefined, 'nothing there');
    put('index.ts', 'a');
    put('search.ts', 'b');
    const h = hash()!;
    assert.match(h, /^[0-9a-f]{10}$/);
    put('test/offline.ts', 'x');
    put('README.md', 'x');
    put('convert/node_modules/p/index.mjs', 'x');
    assert.equal(hash(), h);
    put('convert/clean.mjs', 'c');
    const h2 = hash();
    assert.notEqual(h2, h);
    put('convert/package-lock.json', '{}');
    assert.notEqual(hash(), h2, 'other package versions are other code');
    const h3 = hash();
    put('search.ts', 'b2');
    assert.notEqual(hash(), h3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ira stats: the web extension a run used, a change of it on resume, and pages that kept their damaged text', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ira-ws-'));
  try {
    const meta = createRun({ home, objective: 'o', deadline: new Date(Date.now() + 3_600_000), workers: 1 });
    const p = RunStore.open(meta.runDir).paths;
    const start = (ts: string, webExtension?: string) => JSON.stringify({ ts, type: 'daemon_start', thinking: {}, ...(webExtension ? { webExtension } : {}) }) + '\n';
    fs.writeFileSync(p.events, start('2026-12-01T10:00:00.000Z', 'aaaaaaaaaa') + start('2026-12-01T10:10:00.000Z'));
    fs.mkdirSync(path.join(p.sessions, 't1-a1'), { recursive: true });
    const pages = [{ url: 'https://arxiv.org/html/1', status: 'ok', code: 200, notFound: false, converter: 'raw' }, { url: 'https://arxiv.org/html/2', status: 'ok', code: 200, notFound: false, converter: 'crw' }, { url: 'https://a.example', status: 'ok', code: 200, notFound: false }];
    fs.writeFileSync(path.join(p.sessions, 't1-a1', 's.jsonl'), JSON.stringify({ type: 'message', timestamp: '2026-12-01T10:00:00.000Z', message: { role: 'toolResult', toolName: 'web_fetch', toolCallId: 'c', content: [], details: { ok: 3, total: 3, pages } } }) + '\n');
    const s = collectRunStats(meta.runDir);
    assert.equal(s.setup?.webExtension, 'aaaaaaaaaa');
    assert.equal(s.setupChanged, false, 'not recorded is unknown, not different');
    assert.equal(s.total.damagedPages, 1);
    const table = renderStats([s]);
    assert.match(table, /^web extension\s+aaaaaaaaaa$/m);
    assert.match(table, /^pages with damaged tables\s+1$/m);
    assert.match(healthLines(s).join('\n'), /Trouble: 1 page read with possibly damaged tables \(not converted\)/);
    fs.appendFileSync(p.events, start('2026-12-01T10:20:00.000Z', 'bbbbbbbbbb'));
    assert.equal(collectRunStats(meta.runDir).setupChanged, true);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('checked: the pages a final check opened of those the main deliverable cites, the last check result, stale verdicts', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ira-ws-'));
  try {
    const meta = createRun({ home, objective: 'o', deadline: new Date(Date.now() + 3_600_000), workers: 1 });
    const store = RunStore.open(meta.runDir);
    store.update({ deliverables: ['notes/a.md', 'REPORT.md'] });
    const p = store.paths;
    fs.mkdirSync(path.join(p.ws, 'notes'), { recursive: true });
    fs.writeFileSync(path.join(p.ws, 'REPORT.md'), 'https://a.example/1 https://a.example/2 https://a.example/3');
    fs.writeFileSync(path.join(p.ws, 'notes/a.md'), 'https://a.example/4 https://a.example/5');
    const read = (folder: string, ...urls: string[]) => {
      fs.mkdirSync(path.join(p.sessions, folder), { recursive: true });
      const pages = urls.map((url) => ({ url, status: 'ok', code: 200, notFound: false }));
      fs.writeFileSync(path.join(p.sessions, folder, 's.jsonl'), JSON.stringify({ type: 'message', timestamp: '2026-12-01T10:00:00.000Z', message: { role: 'toolResult', toolName: 'web_fetch', toolCallId: 'c', content: [], details: { pages } } }) + '\n');
    };
    read('t1-a1', 'https://a.example/1', 'https://a.example/2', 'https://a.example/3');
    read('final-verify-1', 'https://a.example/2', 'https://a.example/4', 'https://elsewhere.example/');
    const event = (type: string, o: object = {}) => fs.appendFileSync(p.events, JSON.stringify({ ts: '2026-12-01T10:00:00.000Z', type, ...o }) + '\n');
    const checked = () => reportNumbers(meta.runDir).checked;
    assert.deepEqual(checked(), { pages: { path: 'REPORT.md', cited: 3, reopened: 1 }, stale: false }, 'not the notes, not what a worker opened');
    event('final_verify', { items: ['d1:pass'], checkOk: false }); // a run from before final_check
    assert.deepEqual([checked()?.checkOk, checked()?.checkStale, checked()?.stale], [false, false, false]);
    event('final_check', { ok: true });
    event('final_verify', { items: ['d1:pass'] });
    assert.deepEqual([checked()?.checkOk, checked()?.checkStale, checked()?.stale], [true, false, false]);
    event('task_end', { outcome: 'done' });
    event('task_end', { outcome: 'retry', commit: 'x' });
    assert.equal(checked()?.checkStale, false, 'nothing merged');
    event('task_end', { outcome: 'done', commit: 'abc' });
    assert.deepEqual([checked()?.checkOk, checked()?.checkStale], [true, true], 'work merged since');
    event('final_check', { ok: false });
    event('final_verify_skipped');
    event('verdicts_stale');
    assert.deepEqual([checked()?.checkOk, checked()?.checkStale, checked()?.stale], [false, false, true], 'the check ran on the final branch, the verifier did not');
    event('final_verify', { items: ['d1:pass'] });
    assert.equal(checked()?.stale, false, 'a later verdict is about the branch as it is');
    store.update({ deliverables: ['src/a.ts'] });
    assert.equal(checked()?.pages, undefined);
    store.update({ deliverables: ['REPORT.md'] });
    assert.equal(checked()?.pages?.cited, 3, 'the only deliverable is the main one');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('reportNumbers fails open: logs it cannot read must not cost the report', () => {
  assert.deepEqual(reportNumbers(path.join(os.tmpdir(), 'no-such-run')), {});
});

test('webLine counts distinct pages: one read in several parts, or by two sessions, is one page', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ira-ws-'));
  try {
    const meta = createRun({ home, objective: 'o', deadline: new Date(Date.now() + 3_600_000), workers: 1 });
    const p = RunStore.open(meta.runDir).paths;
    const opens = (...urls: string[]) => JSON.stringify({ type: 'message', timestamp: '2026-12-01T10:00:00.000Z', message: { role: 'toolResult', toolName: 'web_fetch', toolCallId: 'c', content: [], details: { ok: urls.length, total: urls.length, links: false, pages: urls.map((url) => ({ url, status: 'ok', code: 200, notFound: false })) } } }) + '\n';
    const session = (name: string, body: string) => {
      fs.mkdirSync(path.join(p.sessions, name), { recursive: true });
      fs.writeFileSync(path.join(p.sessions, name, 's.jsonl'), body);
    };
    session('t1-a1', opens('https://x.example/a', 'https://x.example/a') + opens('https://x.example/a#part-2'));
    session('t2-a1', opens('https://www.x.example/a/', 'https://y.example/b'));
    const s = collectRunStats(meta.runDir);
    assert.equal(s.total.pages.ok, 5, 'opens');
    assert.equal(s.pagesRead, 2);
    assert.equal(webLine(s), 'Web: no searches, 2 pages read');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
