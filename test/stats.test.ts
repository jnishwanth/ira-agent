import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeGuard } from '../src/agent/guard.js';
import { RunStore, createRun, runPaths } from '../src/run.js';
import { PLAN_REASON_STARTS, busyMs, citationKey, citedUrls, classifyError, healthLines, collectRunStats, collectTaskStats, concurrency, failKind, pageOutcome, planReasonKind, readSession, renderStats, renderTasks, roleFromFolder, slotIdle, type Level, type Span } from '../src/stats.js';

// Fixtures are shaped after a real pi 1.5.2 session (content replaced: real logs hold personal research). The entry
// timestamp is an ISO string written when the entry is appended; message.timestamp is epoch ms when the message started.
const T0 = Date.parse('2026-11-16T00:00:00.000Z');
const iso = (ms: number) => new Date(T0 + ms).toISOString();
let seq = 0;
const entry = (atMs: number, body: object) => JSON.stringify({ id: `e${++seq}`, parentId: null, timestamp: iso(atMs), ...body });
const header = () => JSON.stringify({ type: 'session', version: 3, id: 's', timestamp: iso(0), cwd: '/w' });
const level = (thinkingLevel: string) => entry(0, { type: 'thinking_level_change', thinkingLevel });

interface Call { id: string; name: string; args: Record<string, unknown> }
const call = (name: string, args: Record<string, unknown>): Call => ({ id: `c${++seq}`, name, args });
function assistant(startMs: number, endMs: number, o: { output?: number; reasoning?: number; input?: number; cacheRead?: number; calls?: Call[] } = {}) {
  const usage = { input: o.input ?? 100, output: o.output ?? 50, cacheRead: o.cacheRead ?? 0, cacheWrite: 0, ...(o.reasoning === undefined ? {} : { reasoning: o.reasoning }), totalTokens: 0 };
  const content = [{ type: 'thinking', thinking: '…', thinkingSignature: 'reasoning_content' }, ...(o.calls ?? []).map((c) => ({ type: 'toolCall', id: c.id, name: c.name, arguments: c.args }))];
  return entry(endMs, { type: 'message', message: { role: 'assistant', content, api: 'openai-completions', provider: 'splash', model: 'm', usage, stopReason: 'toolUse', timestamp: T0 + startMs } });
}
const result = (atMs: number, c: Call, text: string, o: { isError?: boolean; details?: object } = {}) =>
  entry(atMs, { type: 'message', message: { role: 'toolResult', toolCallId: c.id, toolName: c.name, content: [{ type: 'text', text }], ...(o.details ? { details: o.details } : {}), isError: !!o.isError, timestamp: T0 + atMs } });

/** The reason the real guard gives for a tool call (so a reworded guard message cannot silently break classification). */
function guardReason(tool: string, input: Record<string, unknown>, finalizing = false): string {
  let handler: any;
  const g = makeGuard({ root: os.tmpdir(), denyBash: ['\\bsudo\\b'] });
  g.extension({ on: (name: string, h: any) => void (name === 'tool_call' && (handler = h)) } as any);
  g.state.finalizing = finalizing;
  return handler({ toolName: tool, input }).reason;
}

test('busyMs: the union of intervals (overlaps count once)', () => {
  assert.equal(busyMs([]), 0);
  assert.equal(busyMs([[0, 10]]), 10);
  assert.equal(busyMs([[0, 10], [20, 30]]), 20, 'disjoint');
  assert.equal(busyMs([[0, 10], [5, 15]]), 15, 'overlapping');
  assert.equal(busyMs([[0, 100], [10, 20]]), 100, 'nested');
  assert.equal(busyMs([[0, 10], [10, 20]]), 20, 'touching');
  assert.equal(busyMs([[0, 10], [0, 10]]), 10, 'duplicates');
  assert.equal(busyMs([[20, 30], [0, 10], [5, 25]]), 30, 'unsorted input');
  const input: Array<[number, number]> = [[5, 9], [0, 3]];
  busyMs(input);
  assert.deepEqual(input, [[5, 9], [0, 3]], 'the caller’s array is not reordered');
  const overlapping: Array<[number, number]> = [[0, 10], [5, 15], [12, 30]];
  assert.equal(busyMs(overlapping), 30);
  assert.deepEqual(overlapping, [[0, 10], [5, 15], [12, 30]], 'merging does not write into the caller’s intervals');
});

const span = (start: number, end: number, output: number): Span => ({ start, end, output });
/** Levels with token counts rounded, so float sums from rate × duration compare cleanly. */
const rounded = (levels: Level[]) => levels.map((l) => ({ ...l, tokens: Math.round(l.tokens * 1000) / 1000 }));

test('concurrency: time and tokens per number of requests in flight', () => {
  assert.deepEqual(concurrency([]), []);
  assert.deepEqual(rounded(concurrency([span(0, 10_000, 100)])), [{ k: 1, ms: 10_000, tokens: 100 }]);
  // A: 10 tok/s over 0-10 s. B: 20 tok/s over 5-15 s. Alone 0-5 (50 tokens) and 10-15 (100), together 5-10 (5 × 30 = 150).
  assert.deepEqual(rounded(concurrency([span(0, 10_000, 100), span(5_000, 15_000, 200)])), [{ k: 1, ms: 10_000, tokens: 150 }, { k: 2, ms: 5_000, tokens: 150 }]);
  assert.deepEqual(rounded(concurrency([span(10_000, 20_000, 10), span(0, 10_000, 10)])), [{ k: 1, ms: 20_000, tokens: 20 }], 'touching is not overlapping; input order does not matter');
  // Three at once inside 4-6 s: [0,10] ⊃ [2,8] ⊃ [4,6].
  assert.deepEqual(rounded(concurrency([span(0, 10_000, 100), span(2_000, 8_000, 60), span(4_000, 6_000, 20)])).map(({ k, ms }) => [k, ms]), [[1, 4_000], [2, 4_000], [3, 2_000]], 'nested');
  assert.deepEqual(concurrency([span(5_000, 5_000, 30)]), [], 'a zero-length span is left out');
  assert.deepEqual(
    rounded(concurrency([span(0, 10_000, 100), span(5_000, 5_000, 30), span(20_000, 30_000, 100)])),
    [{ k: 1, ms: 20_000, tokens: 200 }],
    'a zero-length span among others is left out too (its rate would be output / 0)',
  );
  const gap = concurrency([span(0, 1_000, 10), span(5_000, 6_000, 10)]);
  assert.deepEqual(rounded(gap), [{ k: 1, ms: 2_000, tokens: 20 }], 'idle time between turns is not a level');

  const input = [span(5_000, 15_000, 200), span(0, 10_000, 100)];
  concurrency(input);
  assert.deepEqual(input, [span(5_000, 15_000, 200), span(0, 10_000, 100)], 'the caller’s spans are left alone');
});

test('concurrency: conserves time (Σ ms = busyMs) and tokens (Σ tokens = Σ output) on a messy mix', () => {
  let seed = 7;
  const rnd = (n: number) => ((seed = (seed * 48271) % 2147483647) % n); // deterministic
  const spans = Array.from({ length: 60 }, () => {
    const start = rnd(100_000);
    return span(start, start + 1 + rnd(20_000), rnd(2_000));
  });
  const levels = concurrency(spans);
  assert.equal(levels.reduce((a, l) => a + l.ms, 0), busyMs(spans.map((t): [number, number] => [t.start, t.end])), 'time');
  assert.ok(Math.abs(levels.reduce((a, l) => a + l.tokens, 0) - spans.reduce((a, t) => a + t.output, 0)) < 1e-6, 'tokens');
  assert.deepEqual(levels.map((l) => l.k), [...levels.map((l) => l.k)].sort((a, b) => a - b), 'sorted by k');
  assert.ok(levels.every((l) => l.ms > 0), 'no empty levels');
});

test('busyMs and concurrency: ignore empty, reversed and NaN input instead of subtracting or poisoning', () => {
  assert.equal(busyMs([[10, 5], [20, 30]]), 10, 'a reversed interval is ignored, not subtracted');
  assert.equal(busyMs([[Number.NaN, 5], [0, 3]]), 3);
  assert.deepEqual(rounded(concurrency([span(Number.NaN, 5, 1), span(0, 10_000, 100), span(9_000, 2_000, 50)])), [{ k: 1, ms: 10_000, tokens: 100 }]);
});

test('busyMs and concurrency agree with a brute-force count of every millisecond (500 random cases)', () => {
  let seed = 42;
  const rnd = (n: number) => ((seed = (seed * 48271) % 2147483647) % n);
  for (let c = 0; c < 500; c++) {
    const spans = Array.from({ length: 1 + rnd(10) }, () => {
      const start = rnd(200);
      return span(start, start + rnd(80), rnd(400)); // some zero-length
    });
    // The reference: walk an integer timeline and count which spans cover each 1 ms cell.
    const levels = new Map<number, Level>();
    let busy = 0;
    for (let t = 0; t < 300; t++) {
      const on = spans.filter((x) => x.start <= t && t < x.end);
      if (on.length === 0) continue;
      busy++;
      const l = levels.get(on.length) ?? { k: on.length, ms: 0, tokens: 0 };
      l.ms++;
      l.tokens += on.reduce((a, x) => a + x.output / (x.end - x.start), 0);
      levels.set(on.length, l);
    }
    const expected = [...levels.values()].sort((a, b) => a.k - b.k);
    assert.equal(busyMs(spans.map((x): [number, number] => [x.start, x.end])), busy, `case ${c}: busy`);
    // Tokens are float sums taken in a different order (per stretch vs per 1 ms cell): compare within a tolerance.
    // Rounding both sides would flip at boundaries (case 181: 504.48750000001 vs 504.48749999999).
    const got = concurrency(spans);
    assert.deepEqual(got.map(({ k, ms }) => [k, ms]), expected.map(({ k, ms }) => [k, ms]), `case ${c}: levels`);
    got.forEach((l, i) => assert.ok(Math.abs(l.tokens - expected[i].tokens) < 1e-6, `case ${c}: tokens at k=${l.k}`));
  }
});

test('classifyError: every kind, with blocked reasons taken from the real guard', () => {
  assert.equal(classifyError('web_search', 'Validation failed for tool "web_search": - queries: expected at most 5 items'), 'validation');
  assert.equal(classifyError('read', guardReason('read', {}, true)), 'blocked', 'budget exhausted');
  assert.equal(classifyError('bash', guardReason('bash', { command: 'sudo rm -rf /' })), 'blocked', 'safety policy');
  assert.equal(classifyError('write', guardReason('write', { path: '/etc/passwd' })), 'blocked', 'write outside the workspace');
  assert.equal(classifyError('verdict', 'Operation aborted'), 'aborted');
  assert.equal(classifyError('edit', 'Could not find the exact text in REPORT.md. The old text must match exactly including all whitespace and newlines.'), 'no-match');
  assert.equal(classifyError('edit', 'Could not find edits[2] in REPORT.md.'), 'no-match');
  assert.equal(classifyError('bash', 'ℹ fail 1\nCommand exited with code 1\n'), 'exit');
  assert.equal(classifyError('bash', 'partial test output\n\nCommand aborted'), 'aborted', 'IRA stopped a running command (pi appends the status)');
  assert.equal(classifyError('bash', 'still installing…\n\nCommand timed out after 120 seconds'), 'timeout');
  assert.equal(classifyError('read', 'ENOENT: no such file or directory'), 'other');
  assert.equal(classifyError('read', 'Could not find the exact text'), 'other', 'no-match is an edit-only kind');
});

test('pageOutcome: why a fetched page failed, from saved details', () => {
  assert.equal(pageOutcome({ status: 'ok', code: 200, notFound: false }), 'ok');
  assert.equal(pageOutcome({ status: 'error', code: 200, notFound: false, wall: true }), 'blocked', 'a login wall answers 200');
  assert.equal(pageOutcome({ status: 'thin', code: 200, notFound: false }), 'thin');
  assert.equal(pageOutcome({ status: 'error' }), 'unknown', 'saved before codes were recorded');
  assert.equal(pageOutcome({ status: 'error', code: 404, notFound: true }), 'not-found');
  assert.equal(pageOutcome({ status: 'error', code: 200, notFound: true }), 'not-found', 'a soft 404 answers 200');
  assert.equal(pageOutcome({ status: 'error', code: null, notFound: false }), 'no-response');
  assert.equal(pageOutcome({ status: 'error', code: 403, notFound: false }), 'blocked');
  assert.equal(pageOutcome({ status: 'error', code: 429, notFound: false }), 'blocked');
  assert.equal(pageOutcome({ status: 'error', code: 503, notFound: false }), 'server');
  assert.equal(pageOutcome({ status: 'error', code: 400, notFound: false }), 'other');
});

test('roleFromFolder: the frozen folder formats of older runs; anything else is unknown, never guessed', () => {
  const cases: Array<[string, string]> = [
    ['preflight', 'preflight'], ['planner-1794790098044', 'planner'], ['t12-a1', 'worker'], ['t3-a2-verify', 'verifier'],
    ['final-verify-1794796620610', 'finalverify'], ['red-team-1794796620610', 'redteam'],
    ['t3-a1-review', 'unknown'], ['planner', 'unknown'], ['worker-t1', 'unknown'],
  ];
  for (const [name, role] of cases) assert.equal(roleFromFolder(name), role, name);
});

test('readSession: tokens, thinking, turn intervals, errors, wasted repeats and web pages', () => {
  const r1 = call('read', { path: 'a.md', limit: 5 });
  const r2 = call('read', { limit: 5, path: 'a.md' }); // same arguments, other key order, same result: wasted
  const r3 = call('read', { path: 'a.md', limit: 5 }); // same arguments after an edit, new result: not wasted
  const bad = call('edit', { path: 'a.md', edits: [] });
  const fetch = call('web_fetch', { urls: ['https://x.test/a', 'https://x.test/b'] });
  const oldFetch = call('web_fetch', { urls: ['https://x.test/c', 'https://x.test/d', 'https://x.test/e'] });
  const badFetch = call('web_fetch', { urls: ['https://x.test/f', 'https://x.test/g'] });
  const s = readSession([
    header(),
    level('medium'),
    assistant(1_000, 11_000, { output: 100, reasoning: 60, input: 500, cacheRead: 1500, calls: [r1, r2] }),
    result(11_100, r1, 'line 1'),
    result(11_200, r2, 'line 1'),
    assistant(12_000, 15_000, { output: 40, reasoning: 10, calls: [bad, fetch] }),
    result(15_100, bad, 'Could not find the exact text in a.md.', { isError: true }),
    result(16_000, fetch, '…', { details: { ok: 1, total: 2, links: false, pages: [{ url: 'https://x.test/a', status: 'ok', code: 200, notFound: false }, { url: 'https://x.test/b', status: 'error', code: 404, notFound: true }] } }),
    assistant(17_000, 18_000, { output: 10, calls: [r3, oldFetch, badFetch] }),
    result(18_100, r3, 'line 1 (edited)'),
    result(18_200, oldFetch, '…', { details: { ok: 2, total: 3 } }), // before per-page statuses: counts only
    result(18_300, badFetch, '…', { details: { pages: [null, 'https://x.test/f'] } }), // malformed entries from the extension
    '{"type":"message","id":"half-writ', // a live run's last line
  ]);
  assert.equal(s.turns, 3);
  assert.deepEqual([s.input, s.output, s.cacheRead, s.reasoning], [700, 150, 1500, 70]);
  assert.equal(s.thinkingLevel, 'medium');
  assert.deepEqual(
    s.spans,
    [{ start: T0 + 1_000, end: T0 + 11_000, output: 100 }, { start: T0 + 12_000, end: T0 + 15_000, output: 40 }, { start: T0 + 17_000, end: T0 + 18_000, output: 10 }],
    'a turn runs from message.timestamp to its entry timestamp',
  );
  assert.equal(s.toolCalls, 7);
  assert.equal(s.errors['no-match'], 1);
  assert.equal(s.wastedRepeats, 1);
  assert.deepEqual([s.pages.ok, s.pages['not-found'], s.pages.unknown], [3, 1, 3], 'per-page details, counts-only details (2 ok of 3), and 2 malformed entries counted as unknown');

  const quiet = readSession([header(), assistant(0, 1000, { output: 20 })]);
  assert.equal(quiet.reasoning, undefined, 'no reasoning reported → n/a, not 0');
});

test('collectRunStats: roles from events (by folder, so moved runs work), the folder fallback, busy vs wall time, task outcomes', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ira-stats-test-'));
  try {
    const meta = createRun({ home, objective: 'Stats objective', deadline: new Date(T0 + 7_200_000), workers: 2, now: new Date(T0) });
    const p = runPaths(meta.runDir);
    const session = (folder: string, lines: string[]) => {
      fs.mkdirSync(path.join(p.sessions, folder), { recursive: true });
      fs.writeFileSync(path.join(p.sessions, folder, 'x.jsonl'), lines.join('\n') + '\n');
    };
    session('planner-1', [header(), level('high'), assistant(0, 10_000, { output: 100, reasoning: 80 })]);
    session('t1-a1', [header(), level('medium'), assistant(5_000, 20_000, { output: 200, reasoning: 100 })]); // overlaps the planner
    session('t2-a1', [header(), assistant(30_000, 40_000, { output: 50 })]);
    session('final-verify-9', [header(), assistant(50_000, 55_000, { output: 10, reasoning: 5 })]);
    session('scratch', [header(), assistant(60_000, 61_000, { output: 1 })]);
    session('preflight', [header(), assistant(-60_000, -30_000, { output: 30 })]); // before daemon_start: the user was still there
    const moved = '/somewhere/else/.ira/sessions'; // events keep absolute paths; the run folder has moved since
    const events = [
      { ts: iso(0), type: 'daemon_start', thinking: { planner: { level: 'medium', budget: 8192 } }, experiments: { planAhead: true }, model: { provider: 'splash', id: 'm' }, server: { version: 'Splash 1.7.0', efforts: ['low', 'medium', 'xhigh'], defaultEffort: 'xhigh' } },
      { ts: iso(1), type: 'session', role: 'planner', file: `${moved}/planner-1/x.jsonl` },
      { ts: iso(2), type: 'session', role: 'worker', id: 't1', attempt: 1, file: `${moved}/t1-a1/x.jsonl` },
      { ts: iso(3), type: 'session', id: 't2', file: `${moved}/t2-a1/x.jsonl` }, // an older run's event: workers only, no role
      { ts: iso(4), type: 'task_end', id: 't1', outcome: 'done' },
      { ts: iso(5), type: 'task_end', id: 't2', outcome: 'retry' },
      { ts: iso(6), type: 'task_end', id: 't2', outcome: 'requeued' },
      { ts: iso(3_600_000), type: 'run_end', status: 'completed' },
    ];
    fs.writeFileSync(p.events, events.map((e) => JSON.stringify(e)).join('\n') + '\n');

    const s = collectRunStats(meta.runDir);
    assert.deepEqual(Object.keys(s.roles).sort(), ['finalverify', 'planner', 'preflight', 'unknown', 'worker']);
    assert.equal(s.roles.worker!.sessions, 2, 't1 from a role event, t2 from an older role-less event');
    assert.equal(s.roles.finalverify!.sessions, 1, 'no event: folder fallback');
    assert.equal(s.roles.unknown!.sessions, 1, 'an unrecognized folder is reported, not guessed');
    assert.deepEqual(s.roles.planner!.thinkingLevels, ['high']);
    assert.equal(s.wallMs, 3_600_000, 'daemon_start → run_end');
    assert.equal(s.busyMs, 20_000 + 10_000 + 5_000 + 1_000, 'planner and t1 overlap: counted once; preflight is outside the window');
    assert.deepEqual(s.concurrency.map(({ k, ms }) => [k, ms]), [[1, 31_000], [2, 5_000]], 'planner and t1 were both in flight for 5 s');
    assert.equal(s.concurrency.reduce((a, l) => a + l.ms, 0), s.busyMs, 'the levels add up to busy time');
    assert.ok(s.busyMs <= s.wallMs!, 'busy never exceeds wall');
    assert.equal(s.roles.preflight!.output, 30, 'preflight tokens still count; only its time is outside the run');
    assert.deepEqual(s.tasks, { done: 1, retry: 1, failed: 0, requeued: 1 });
    assert.equal(s.total.output, 391);
    assert.equal(s.total.reasoning, 185);
    assert.equal(s.roles.worker!.reasoning, 100, 't2 reported no reasoning; t1 did');

    const live = collectRunStats(meta.runDir, T0 + 999); // run.json says running; drop run_end to simulate a live run
    assert.equal(live.wallMs, 3_600_000, 'a recorded run_end wins');
    fs.writeFileSync(p.events, events.slice(0, -1).map((e) => JSON.stringify(e)).join('\n') + '\n');
    RunStore.open(meta.runDir).update({ pid: process.pid }); // a live daemon
    assert.equal(collectRunStats(meta.runDir, T0 + 120_000).wallMs, 120_000, 'while a live daemon runs, wall clock runs to now');
    RunStore.open(meta.runDir).update({ pid: spawnSync('true').pid! }); // a daemon that has exited: crashed, run left "running"
    assert.equal(collectRunStats(meta.runDir, T0 + 9_999_999).wallMs, 6, 'a dead daemon’s run ends at its last event, it does not keep growing');

    assert.equal(s.setup?.server?.version, 'Splash 1.7.0', 'the setup comes from daemon_start');
    assert.equal(s.setup?.thinking?.planner?.level, 'medium');
    assert.deepEqual(s.setup?.experiments, { planAhead: true }, 'experiment switches come from daemon_start');
    assert.match(renderStats([s]), /^experiments\s+planAhead$/m);
    assert.equal(s.setupChanged, false);
    fs.appendFileSync(p.events, JSON.stringify({ ts: iso(3_600_001), type: 'daemon_start', thinking: { planner: { level: 'high', budget: 8192 } } }) + '\n');
    assert.equal(collectRunStats(meta.runDir).setupChanged, true, 'a resumed daemon with other settings is flagged');

    const json = JSON.parse(JSON.stringify(s));
    assert.equal(json.roles.worker.sessions, 2, '--json carries plain data');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('collectRunStats: the effort each thinking level was sent as, from the run’s own models.json; none without the file', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ira-stats-test-'));
  try {
    const meta = createRun({ home, objective: 'Efforts', deadline: new Date(T0 + 7_200_000), workers: 1, now: new Date(T0) });
    const p = runPaths(meta.runDir);
    for (const [folder, lv] of [['planner-1', 'high'], ['t1-a1', 'low']]) {
      fs.mkdirSync(path.join(p.sessions, folder), { recursive: true });
      fs.writeFileSync(path.join(p.sessions, folder, 'x.jsonl'), [header(), level(lv), assistant(0, 1000, { output: 10, reasoning: 5 })].join('\n') + '\n');
    }
    const events = [
      { ts: iso(0), type: 'daemon_start', thinking: { planner: { level: 'high', budget: 8192 } }, model: { provider: 'splash', id: 'm' } },
      { ts: iso(1), type: 'session', role: 'planner', file: `${p.sessions}/planner-1/x.jsonl` },
      { ts: iso(2), type: 'session', role: 'worker', file: `${p.sessions}/t1-a1/x.jsonl` },
      { ts: iso(60_000), type: 'run_end', status: 'completed' },
    ];
    fs.writeFileSync(p.events, events.map((e) => JSON.stringify(e)).join('\n') + '\n');
    assert.equal(collectRunStats(meta.runDir).setup?.effortMap, undefined, 'no models.json: no map');
    assert.match(renderStats([collectRunStats(meta.runDir)]), /^thinking\s+50% \(high\)$/m);

    fs.mkdirSync(p.agentDir, { recursive: true });
    const other = { id: 'other', thinkingLevelMap: { high: 'low' } };
    fs.writeFileSync(path.join(p.agentDir, 'models.json'), JSON.stringify({ providers: { splash: { models: [other, { id: 'm', thinkingLevelMap: { off: 'none', high: 'xhigh' } }] } } }));
    const s = collectRunStats(meta.runDir);
    assert.deepEqual(s.setup?.effortMap, { off: 'none', high: 'xhigh' }, 'the run’s model, not another one');
    const out = renderStats([s]);
    assert.match(out, /^thinking\s+50% \(high→xhigh\)$/m, 'the planner was sent as xhigh');
    assert.match(out, /^thinking\s+50% \(low\)$/m, 'a level the map leaves alone is shown as is');

    fs.writeFileSync(path.join(p.agentDir, 'models.json'), '{ not json');
    assert.equal(collectRunStats(meta.runDir).setup?.effortMap, undefined, 'a bad file fails open');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('collectRunStats: each daemon’s own window (gaps are not wall time); throughput uses tokens from the same window; a setup missing server facts is not a change', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ira-stats-test-'));
  try {
    const meta = createRun({ home, objective: 'Windows', deadline: new Date(T0 + 7_200_000), workers: 1, now: new Date(T0) });
    const p = runPaths(meta.runDir);
    const session = (folder: string, lines: string[]) => {
      fs.mkdirSync(path.join(p.sessions, folder), { recursive: true });
      fs.writeFileSync(path.join(p.sessions, folder, 'x.jsonl'), lines.join('\n') + '\n');
    };
    session('preflight', [header(), assistant(-50_000, -10_000, { output: 4_000 })]); // before the first daemon: 4k tokens, no window time
    session('t1-a1', [header(), assistant(0, 10_000, { output: 100 })]); // daemon 1
    session('t2-a1', [header(), assistant(100_000, 120_000, { output: 200 })]); // daemon 2
    const server = { version: 'Splash 1.7.0', efforts: ['low', 'medium', 'xhigh'], defaultEffort: 'xhigh' };
    const thinking = { planner: { level: 'high', budget: 8192 } };
    const events = [
      { ts: iso(0), type: 'daemon_start', thinking, model: { provider: 'splash', id: 'm' }, server },
      { ts: iso(10_000), type: 'task_end', id: 't1', outcome: 'done' }, // daemon 1 dies after this
      { ts: iso(90_000), type: 'daemon_start', thinking, model: { provider: 'splash', id: 'm' }, server: { version: 'Splash 1.7.0' } }, // Splash still loading
      { ts: iso(130_000), type: 'run_end', status: 'completed' },
    ];
    fs.writeFileSync(p.events, events.map((e) => JSON.stringify(e)).join('\n') + '\n');
    const s = collectRunStats(meta.runDir);
    assert.equal(s.wallMs, 10_000 + 40_000, 'daemon 1: 0–10 s (its last event); daemon 2: 90–130 s; the 80 s between is not wall time');
    assert.equal(s.busyMs, 30_000);
    assert.equal(s.setupChanged, false, 'efforts missing from the second record is unknown, not different');
    const tps = renderStats([s]).split('\n').find((l) => l.startsWith('output tok/s while busy'))!;
    assert.match(tps, /\b10\.0$/, '300 tokens in 30 busy s; the 4k preflight tokens are outside the window and not counted');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('collectRunStats: with no daemon window, preflight turns are not busy time; the budget row shows — for a role a run never had', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ira-stats-test-'));
  try {
    const mk = (objective: string, folders: Record<string, string[]>, events: object[]) => {
      const meta = createRun({ home, objective, deadline: new Date(T0 + 7_200_000), workers: 1, now: new Date(T0) });
      const p = runPaths(meta.runDir);
      for (const [folder, ls] of Object.entries(folders)) {
        fs.mkdirSync(path.join(p.sessions, folder), { recursive: true });
        fs.writeFileSync(path.join(p.sessions, folder, 'x.jsonl'), ls.join('\n') + '\n');
      }
      fs.writeFileSync(p.events, events.map((e) => JSON.stringify(e)).join('\n') + (events.length ? '\n' : ''));
      return collectRunStats(meta.runDir);
    };
    const quit = mk('Quit at plan approval', { preflight: [header(), assistant(0, 60_000, { output: 900 })] }, []);
    assert.deepEqual([quit.wallMs, quit.busyMs, quit.concurrency], [undefined, 0, []], 'no daemon: no run time, and preflight is the user’s time');

    const thinking = { planner: { level: 'high', budget: 8192 }, redteam: { level: 'high', budget: 8192 } };
    const start = { ts: iso(0), type: 'daemon_start', thinking };
    const withRed = mk('A', { 'red-team-1': [header(), assistant(0, 1_000, { output: 10 })] }, [start, { ts: iso(2_000), type: 'run_end' }]);
    const withoutRed = mk('B', { 't1-a1': [header(), assistant(0, 1_000, { output: 10 })] }, [start, { ts: iso(2_000), type: 'run_end' }]);
    const budget = renderStats([withRed, withoutRed]).split('\n').find((l) => l.startsWith('thinking budget'))!;
    assert.match(budget, /^thinking budget\s+8192\s+—$/, 'B never ran a red team');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('renderStats: one column per run; a role missing from a run shows —; failure-reason rows only when some run has one', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ira-stats-test-'));
  try {
    const mk = (objective: string, withVerifier: boolean, pages: object[]) => {
      const meta = createRun({ home, objective, deadline: new Date(T0 + 7_200_000), workers: 1, now: new Date(T0) });
      const p = runPaths(meta.runDir);
      const f = call('web_fetch', { urls: ['https://x.test/'] });
      const folders: Record<string, string[]> = { 't1-a1': [header(), assistant(0, 10_000, { output: 100, calls: [f] }), result(10_500, f, '…', { details: { pages } })] };
      if (withVerifier) folders['t1-a1-verify'] = [header(), assistant(11_000, 12_000, { output: 20, reasoning: 15 })];
      for (const [folder, ls] of Object.entries(folders)) {
        fs.mkdirSync(path.join(p.sessions, folder), { recursive: true });
        fs.writeFileSync(path.join(p.sessions, folder, 'x.jsonl'), ls.join('\n') + '\n');
      }
      return collectRunStats(meta.runDir);
    };
    const a = mk('Run A', true, [{ url: 'u', status: 'error', code: 404, notFound: true }]);
    const b = mk('Run B', false, [{ url: 'u', status: 'ok', code: 200, notFound: false }]);
    const out = renderStats([a, b]);
    const lines = out.split('\n');
    assert.ok(lines[0].includes(a.id.slice(0, 20)) && lines[0].includes(b.id.slice(0, 20)), 'a column per run');
    assert.match(out, /── verifier/);
    assert.match(lines.find((l) => l.startsWith('sessions / turns') && l.includes('—'))!, /1 \/ 1\s+—/, 'B has no verifier');
    assert.match(out, /not ok: not-found\s+1\s+0/);
    assert.doesNotMatch(out, /not ok: server/, 'no run had one');
    assert.match(lines.find((l) => l.startsWith('web pages'))!, /0 \/ 1\s+1 \/ 0/);
    assert.match(lines.find((l) => l.startsWith('thinking share'))!, /\d+%\s+n\/a/, 'B reported no reasoning');
    assert.match(lines.find((l) => l.startsWith('server'))!, /^server\s+n\/a\s+n\/a$/, 'runs without a daemon_start record: n/a');
    assert.match(lines.find((l) => l.startsWith('1 in flight'))!, /tok\/s.*tok\/s/, 'a value for each run');
    assert.doesNotMatch(out, /2 in flight/, 'only levels some run reached');
    assert.match(lines.find((l) => l.startsWith('mean in flight'))!, /1\.00\s+1\.00/);
    assert.doesNotMatch(out, /setup changed on resume/, 'only shown when a run changed');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('readSession: lost saves (and their tokens once per message), write sizes, oversized results, context overflows, generation time', () => {
  const big = call('write', { path: 'REPORT.md', content: 'x'.repeat(12_000) });
  const small = call('edit', { path: 'a.md', edits: [{ oldText: 'a', newText: 'y'.repeat(300) }, { oldText: 'b', newText: 'z'.repeat(200) }] });
  const lostA = call('write', { path: 'b.md', content: 'w'.repeat(5_000) });
  const lostB = call('finish_task', { status: 'partial' });
  const killedBash = call('bash', { command: 'sleep 999' });
  const fetch = call('web_fetch', { urls: ['https://example.com/r.json'] });
  const read = call('read', { path: 'big.md' });
  const overflow = entry(9_000, { type: 'message', message: { role: 'assistant', content: [], usage: { input: 0, output: 0, cacheRead: 0 }, stopReason: 'error', errorMessage: '400: {"message":"prompt exceeds the context window","code":"context_length_exceeded"}', timestamp: T0 + 9_000 } });
  const s = readSession([
    header(),
    assistant(0, 1_000, { output: 3_000, calls: [big, small] }),
    result(1_100, big, 'Successfully wrote 12000 bytes'),
    result(1_100, small, 'Successfully replaced 2 blocks'),
    assistant(2_000, 4_000, { output: 1_500, calls: [lostA, lostB] }), // E's case: the whole message's work thrown away
    result(4_100, lostA, 'Operation aborted', { isError: true }),
    result(4_100, lostB, 'Operation aborted', { isError: true }),
    assistant(5_000, 6_000, { output: 40, calls: [killedBash, fetch, read] }),
    result(6_100, killedBash, 'partial output\n\nCommand aborted', { isError: true }),
    result(6_100, fetch, 'j'.repeat(3_000_000)), // D's uncapped web_fetch
    result(6_100, read, 'r'.repeat(50_000)), // pi cuts its own tools at 50 KB: normal, not oversized
    overflow,
  ]);
  assert.equal(s.largestWrite, 12_000);
  assert.equal(s.bigWrites, 1, 'only the 12k write is over 10k (the edit puts 500 chars)');
  assert.equal(s.lostSaves, 2);
  assert.equal(s.lostTokens, 1_500, 'two aborted saves from one message lost its tokens once');
  assert.equal(s.errors.aborted, 3, 'the aborted bash is an error, but not lost work');
  assert.equal(s.bigResults, 1, 'the 3 MB fetch, not the 50k read');
  assert.equal(s.contextOverflows, 1);
  assert.equal(s.genMs, 1_000 + 2_000 + 1_000 + 0);
});

test('failKind: IRA’s own attempt-failure reasons', () => {
  assert.equal(failKind('No files were changed. A work task must leave its result in files in the workspace (not only in chat).'), 'no-changes');
  assert.equal(failKind('Check command `python3 -m unittest -q` exited 1. Fix the problem so it passes.'), 'check');
  assert.equal(failKind('verifier rejected the work: deadlines are missing'), 'verifier');
  assert.equal(failKind('merge conflict with work already on the branch (REPORT.md)'), 'merge-conflict');
  assert.equal(failKind('agent error: 400: {"message":"prompt exceeds the context window","code":"context_length_exceeded"}'), 'context-overflow');
  assert.equal(failKind('agent error: socket hang up'), 'agent-error');
  assert.equal(failKind('something new'), 'other');
});

test('collectRunStats: time to first task, planner time and budget ends, failure kinds, done-criteria, final-verify verdicts', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ira-stats-test-'));
  try {
    const meta = createRun({ home, objective: 'o', deadline: new Date(T0 + 7_200_000), workers: 2, now: new Date(T0) });
    const store = RunStore.open(meta.runDir);
    store.update({ dod: [{ id: 'd1', text: 'a', status: 'pass' }, { id: 'd2', text: 'b', status: 'fail' }, { id: 'd3', text: 'c', status: 'unknown' }] });
    const p = runPaths(meta.runDir);
    const events = [
      { ts: iso(0), type: 'daemon_start', thinking: {} },
      { ts: iso(1_000), type: 'planner_start' },
      { ts: iso(61_000), type: 'planner_end', reason: 'budget' }, // D's first call
      { ts: iso(62_000), type: 'planner_start' },
      { ts: iso(92_000), type: 'planner_end', reason: 'finished' },
      { ts: iso(93_000), type: 'task_start', id: 't1' },
      { ts: iso(200_000), type: 'task_end', id: 't1', outcome: 'retry', reason: 'No files were changed. A work task must leave its result in files.' },
      { ts: iso(300_000), type: 'task_end', id: 't1', outcome: 'failed', reason: 'agent error: 400: prompt exceeds the context window' },
      { ts: iso(400_000), type: 'final_verify', reason: 'finished', items: ['d1:pass', 'd2:fail'] },
      { ts: iso(401_000), type: 'final_verify_error', error: 'boom' },
      { ts: iso(402_000), type: 'final_verify_skipped', reason: 'too little time left for a graceful stop' },
      { ts: iso(500_000), type: 'run_end', status: 'stopped' },
    ];
    fs.writeFileSync(p.events, events.map((e) => JSON.stringify(e)).join('\n') + '\n');
    const s = collectRunStats(meta.runDir);
    assert.equal(s.firstTaskMs, 93_000);
    assert.deepEqual(s.planner, { calls: 2, ms: 90_000, budgetEnded: 1, tasks: 0 });
    assert.equal(s.failures['no-changes'], 1);
    assert.equal(s.failures['context-overflow'], 1);
    assert.deepEqual(s.dod, { pass: 1, fail: 1, unknown: 1 });
    assert.deepEqual(s.finalVerify, { rounds: 2, verdicts: 1, skipped: 1 });
    const out = renderStats([s]);
    for (const label of ['first task after', 'planner calls / time', 'failed attempt: no-changes', 'done-criteria pass/fail/?', 'final verify verdicts', 'lost saves (tokens)', 'context overflows'])
      assert.match(out, new RegExp(label.replace(/[?/()]/g, '\\$&')));
    assert.match(out, /planner calls \/ time\s+2 \/ 1m30s \(1 hit budget\)/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('planReasonKind: each planReason sentence by how it starts (a failure streak after its count); anything else is other', () => {
  const cases: Array<[string, string]> = [
    ['No plan exists yet. Call set_plan, then add the first tasks.', 'first-plan'],
    ['The board has no open tasks. If every done-criterion is met, call declare_objective_complete; otherwise add the next tasks.', 'empty-board'],
    ['12 tasks in a row have failed. Re-plan: change approach, split or cancel tasks.', 'failures'],
    ['Tasks are blocked by failed dependencies: t2, t3. Cancel or replace them.', 'blocked'],
    ['A worker slot is idle and little work is queued.', 'idle-slot'],
    ['No queued task can start yet (waiting on other tasks: t4) and a worker will soon be free. Add only tasks that can start now.', 'plan-ahead'],
    ['Nothing is queued behind the running tasks: add the next tasks now, so the next free worker has one.', 'plan-ahead'],
    ['ENDGAME: about 4m45s of work time is left and these deliverables do not exist yet: REPORT.md. Add ONE task now.', 'endgame'],
    ['A reason the loop gives one day.', 'other'],
    ['3 workers are idle.', 'other'],
    ['', 'other'],
  ];
  for (const [reason, kind] of cases) assert.equal(planReasonKind(reason), kind, reason);
  // A reworded sentence would move its calls to `other` without a sound, so each start must still be in the loop's text.
  const loop = fs.readFileSync(new URL('../src/loop.ts', import.meta.url), 'utf8');
  for (const [kind, start] of PLAN_REASON_STARTS) assert.ok(loop.includes(start), `${kind}: loop.ts no longer says "${start}"`);
});

test('collectRunStats: planner calls by reason, how many changed nothing, and when the run first declared; — without events', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ira-stats-test-'));
  try {
    const mk = (objective: string, events?: object[]) => {
      const meta = createRun({ home, objective, deadline: new Date(T0 + 7_200_000), workers: 2, now: new Date(T0) });
      if (events) fs.writeFileSync(runPaths(meta.runDir).events, events.map((e) => JSON.stringify(e)).join('\n') + '\n');
      return collectRunStats(meta.runDir);
    };
    const ev = (s: number, type: string, data: object = {}) => ({ ts: iso(s * 1000), type, ...data });
    const plan = (s: number, reason: string, actions = 1) => [ev(s, 'planner_start', { reason }), ev(s + 10, 'planner_end', { reason: 'finished', actions, open: 1, tokens: 100 })];
    const first = 'No plan exists yet. Call set_plan, then add the first tasks.';
    const idle = 'A worker slot is idle and little work is queued.';
    const declares = mk('Declares', [
      ev(0, 'daemon_start', { thinking: {} }),
      ...plan(0, first, 3),
      ...plan(100, idle),
      ...plan(200, idle, 0), // Dec 5 run 1530 at 10:39: no new task, so the board drained
      ...plan(250, 'A reason the loop gives one day.'),
      ev(300, 'planner_start', { reason: idle }),
      ev(310, 'planner_error', { error: 'boom' }), // a call, but it did not answer
      ev(400, 'planner_start', { reason: 'The board has no open tasks. If every done-criterion is met, call declare_objective_complete; otherwise add the next tasks.' }),
      ev(405, 'objective_declared', { evidence: 'all met' }),
      ev(405, 'planner_end', { reason: 'finished', actions: 1, open: 0 }),
      ev(500, 'objective_declared', { evidence: 'again, after the final check reopened the run' }),
      ev(600, 'run_end', { status: 'completed' }),
    ]);
    const used = (s: typeof declares) => Object.fromEntries(Object.entries(s.plannerReasons ?? {}).filter(([, c]) => c.calls).map(([k, c]) => [k, [c.calls, c.changedNothing]]));
    assert.deepEqual(used(declares), { 'first-plan': [1, 0], 'empty-board': [1, 0], 'idle-slot': [3, 1], other: [1, 0] });
    assert.equal(Object.values(declares.plannerReasons!).reduce((a, c) => a + c.calls, 0), declares.planner.calls, 'the reasons add up to the calls');
    assert.equal(declares.declaredMs, 405_000, 'the first declaration');
    assert.deepEqual(JSON.parse(JSON.stringify(declares)).plannerReasons['idle-slot'], { calls: 3, changedNothing: 1 }, '--json carries them');

    const never = mk('Runs to the deadline', [
      ev(0, 'daemon_start', { thinking: {} }),
      ...plan(0, first, 3),
      ...plan(100, idle),
      ...plan(200, idle, 2),
      ev(300, 'planner_start', { reason: idle }),
      ev(320, 'daemon_start', { thinking: {} }), // the daemon died mid-call: no answer to count
      ev(900, 'run_end', { status: 'stopped', reason: 'deadline reached' }),
    ]);
    assert.deepEqual(used(never), { 'first-plan': [1, 0], 'idle-slot': [2, 0] });
    assert.equal(never.declaredMs, undefined);
    const none = mk('No events');
    assert.deepEqual([none.plannerReasons, none.declaredMs], [undefined, undefined]);

    const out = renderStats([declares, never, none]);
    assert.match(out, /^  reason: first plan\s+1\s+1\s+—$/m);
    assert.match(out, /^  reason: empty board\s+1\s+0\s+—$/m, 'always shown: a run declares only from one');
    assert.match(out, /^  reason: idle slot\s+3 \(1 changed nothing\)\s+2 \(0 changed nothing\)\s+—$/m);
    assert.match(out, /^  reason: other\s+1\s+0\s+—$/m);
    assert.doesNotMatch(out, /reason: (failures|blocked|plan ahead|endgame)/, 'no run had one');
    assert.match(out, /planner calls \/ time.*\n  reason: first plan.*\n  reason: empty board.*\n  reason: idle slot.*\n  reason: other.*\nobjective declared\s+\+6m45s\s+never\s+—\n/);
    const alone = renderStats([none]);
    assert.match(alone, /^  reason: idle slot\s+—$/m, 'no events: empty cells, not zeros');
    assert.match(alone, /^objective declared\s+—$/m);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('slotIdle: idle worker slot-time in the work phase, how much while planning; daemon gaps and wrap-up are not work', () => {
  const ev = (s: number, type: string) => ({ ts: iso(s * 1000), type });
  const events = [ev(0, 'task_start'), ev(10, 'task_start'), ev(50, 'task_end'), ev(50, 'planner_start'), ev(70, 'planner_end'), ev(100, 'task_end')];
  const s = (n: number) => n * 1000;
  // 2 workers over 0-100 s: one running 0-10 (1 free), two 10-50 (0), one 50-100 (1 free); the planner ran 50-70.
  assert.deepEqual(slotIdle(events, 2, [[T0, T0 + s(100)]], Infinity), { workMs: s(100), idleMs: s(10 + 50), idleWhilePlanningMs: s(20) });
  assert.deepEqual(slotIdle(events, 2, [[T0, T0 + s(100)]], T0 + s(80)), { workMs: s(80), idleMs: s(10 + 30), idleWhilePlanningMs: s(20) }, 'wrap-up at 80 s ends the work phase');
  assert.deepEqual(slotIdle(events, 2, [[T0, T0 + s(30)], [T0 + s(60), T0 + s(100)]], Infinity), { workMs: s(70), idleMs: s(10 + 40), idleWhilePlanningMs: s(10) }, 'the 30-60 s gap between daemons is not work time');
  assert.deepEqual(slotIdle([], 2, [[T0, T0 + s(10)]], Infinity), { workMs: s(10), idleMs: s(20), idleWhilePlanningMs: 0 }, 'nothing ran: all idle');
});

test('collectRunStats: quotes on no page the run read (each task as it last settled, the final check), and finish_task replies', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ira-stats-test-'));
  try {
    const meta = createRun({ home, objective: 'o', deadline: new Date(T0 + 3_600_000), workers: 1, now: new Date(T0) });
    const p = runPaths(meta.runDir);
    const f1 = call('finish_task', { status: 'done', summary: 's' });
    const f2 = call('finish_task', { status: 'done', summary: 's' });
    const log = [header(), assistant(0, 1_000, { calls: [f1] }), result(1_100, f1, 'QUOTE CHECK: not recorded yet. …'), assistant(2_000, 3_000, { calls: [f2] }), result(3_100, f2, 'Recorded. Your task is complete.')];
    assert.equal(readSession(log).quoteReplies, 1);
    fs.mkdirSync(path.join(p.sessions, 't1-a1'), { recursive: true });
    fs.writeFileSync(path.join(p.sessions, 't1-a1', 'x.jsonl'), log.join('\n') + '\n');
    const ev = (ms: number, type: string, data: object) => JSON.stringify({ ts: iso(ms), type, ...data });
    fs.writeFileSync(p.events, [
      ev(0, 'daemon_start', { thinking: {} }),
      ev(1, 'session', { role: 'worker', id: 't1', attempt: 1, file: path.join(p.sessions, 't1-a1', 'x.jsonl') }),
      ev(2, 'quote_check', { id: 't1', attempt: 1, checked: 10, notFound: 4, snippetOnly: 2 }),
      ev(3, 'quote_check', { id: 't1', attempt: 2, checked: 9, notFound: 1, snippetOnly: 0 }), // its retry: the last one counts
      ev(4, 'quote_check', { id: 't2', attempt: 1, checked: 5, notFound: 2, snippetOnly: 1 }),
      ev(5, 'result_from_pending', { id: 't2', reason: 'budget' }),
      ev(6, 'quote_check_final', { path: 'REPORT.md', checked: 7, notFound: 1, snippetOnly: 3 }),
    ].join('\n') + '\n');
    const s = collectRunStats(meta.runDir);
    assert.deepEqual(s.quotes, { tasks: { checked: 14, notFound: 3, snippetOnly: 1 }, final: { path: 'REPORT.md', checked: 7, notFound: 1, snippetOnly: 3 }, unanswered: 1 });
    const out = renderStats([s]);
    assert.match(out, /^quotes on no page read\s+3\/14 \+1 snippet-only$/m);
    assert.match(out, /^  in the main deliverable\s+1\/7 \+3 snippet-only$/m);
    assert.match(out, /^  finish_task sent back\s+1 \(1 never answered\)$/m);
    fs.appendFileSync(p.events, ev(7, 'quote_check_final', { path: 'REPORT.md', checked: 0, notFound: 0, snippetOnly: 0 }) + '\n');
    assert.match(renderStats([collectRunStats(meta.runDir)]), /^  in the main deliverable\s+—$/m, 'a later round whose report has no quotes: not the earlier count');
    fs.writeFileSync(p.events, ev(0, 'daemon_start', { thinking: {} }) + '\n');
    assert.equal(collectRunStats(meta.runDir).quotes, undefined);
    assert.doesNotMatch(renderStats([collectRunStats(meta.runDir)]), /quotes on no page/, 'no row for a run from before the check');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('collectRunStats: cited URLs in the deliverables that web_fetch actually opened (normalized: www, slash, punctuation, fragment)', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ira-stats-test-'));
  try {
    const meta = createRun({ home, objective: 'o', deadline: new Date(T0 + 3_600_000), workers: 1, now: new Date(T0) });
    RunStore.open(meta.runDir).update({ deliverables: ['REPORT.md — the final report, with citations', 'notes/'] }); // a described line, as planners write them
    const p = runPaths(meta.runDir);
    fs.mkdirSync(path.join(p.ws, 'notes'), { recursive: true });
    fs.writeFileSync(path.join(p.ws, 'REPORT.md'), 'See [a](https://www.example.com/a/) and https://example.com/b. Also (https://never.example/x#frag).\n');
    fs.writeFileSync(path.join(p.ws, 'notes', 'n.md'), 'Source: https://docs.example.org/page\n');
    const f = call('web_fetch', { urls: ['x'] });
    fs.mkdirSync(path.join(p.sessions, 't1-a1'), { recursive: true });
    fs.writeFileSync(path.join(p.sessions, 't1-a1', 'x.jsonl'), [
      header(),
      assistant(0, 1_000, { calls: [f] }),
      result(1_100, f, 'pages', { details: { pages: [
        { url: 'https://example.com/a', status: 'ok', code: 200 },
        { url: 'http://example.com/b/', status: 'ok', code: 200 },
        { url: 'https://never.example/x', status: 'error', code: 404, notFound: true }, // cited, but the fetch failed
        { url: 'https://docs.example.org/page#top', status: 'ok', code: 200 },
      ] } }),
    ].join('\n') + '\n');
    fs.writeFileSync(p.events, JSON.stringify({ ts: iso(0), type: 'daemon_start', thinking: {} }) + '\n');
    assert.deepEqual(collectRunStats(meta.runDir).citations, { cited: 4, opened: 3, primary: { path: 'REPORT.md', cited: 3, opened: 2 } });
    RunStore.open(meta.runDir).update({ deliverables: ['MISSING.md'] });
    assert.equal(collectRunStats(meta.runDir).citations, undefined, 'nothing written, nothing cited: no row value');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('citationKey: a Reddit thread matches however it was cited or opened (slug, .json, old., comment link); other URLs keep their path', () => {
  const thread = citationKey('https://www.reddit.com/r/BuyItForLifeIndia/comments/1sy6am5/');
  for (const u of [
    'https://www.reddit.com/r/BuyItForLifeIndia/comments/1sy6am5/i_bought_three_o_general_acs_all_got_breakdown/',
    'https://www.reddit.com/r/BuyItForLifeIndia/comments/1sy6am5.json',
    'https://old.reddit.com/r/BuyItForLifeIndia/comments/1sy6am5/i_bought/',
    'https://reddit.com/r/buyitforlifeindia/comments/1sy6am5/i_bought/abc123/',
    'https://www.reddit.com/r/BuyItForLifeIndia/comments/1sy6am5/.',
  ]) assert.equal(citationKey(u), thread, u);
  assert.notEqual(citationKey('https://www.reddit.com/r/BuyItForLifeIndia/comments/1rkiaru/'), thread, 'another thread');
  assert.equal(citationKey('https://www.reddit.com/r/BuyItForLifeIndia/'), 'reddit.com/r/buyitforlifeindia', 'not a thread: unchanged');
  assert.equal(citationKey('https://example.com/a/comments/1sy6am5/slug'), 'example.com/a/comments/1sy6am5/slug', 'only reddit.com');
});

test('collectTaskStats: one row per attempt with timing, outcome, failure kind, verdict and its session’s numbers', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ira-stats-test-'));
  try {
    const meta = createRun({ home, objective: 'o', deadline: new Date(T0 + 3_600_000), workers: 1, now: new Date(T0) });
    const p = runPaths(meta.runDir);
    const big = call('write', { path: 'REPORT.md', content: 'x'.repeat(20_000) });
    fs.mkdirSync(path.join(p.sessions, 't1-a1'), { recursive: true });
    fs.writeFileSync(path.join(p.sessions, 't1-a1', 'x.jsonl'), [header(), assistant(0, 1_000, { output: 900, calls: [big] }), result(1_100, big, 'Operation aborted', { isError: true })].join('\n') + '\n');
    const events = [
      { ts: iso(0), type: 'daemon_start', thinking: {} },
      { ts: iso(60_000), type: 'task_start', id: 't1', title: 'synth', attempt: 1 },
      { ts: iso(660_000), type: 'task_end', id: 't1', outcome: 'retry', reason: 'No files were changed. A work task must leave its result in files.', tokens: 900 },
      { ts: iso(660_000), type: 'task_start', id: 't1', title: 'synth', attempt: 2 },
      { ts: iso(700_000), type: 'verify', id: 't1', pass: true },
      { ts: iso(720_000), type: 'task_end', id: 't1', outcome: 'done', tokens: 300 },
      { ts: iso(800_000), type: 'task_start', id: 't2', title: 'still going', attempt: 1 },
    ];
    fs.writeFileSync(p.events, events.map((e) => JSON.stringify(e)).join('\n') + '\n');
    const t = collectTaskStats(meta.runDir);
    assert.deepEqual(t.map((a) => [a.id, a.attempt, a.startMs, a.durationMs, a.outcome, a.failKind, a.verified]), [
      ['t1', 1, 60_000, 600_000, 'retry', 'no-changes', undefined],
      ['t1', 2, 660_000, 60_000, 'done', undefined, 'pass'],
      ['t2', 1, 800_000, undefined, 'running', undefined, undefined],
    ]);
    assert.deepEqual([t[0].output, t[0].largestWrite, t[0].lostSaves], [900, 20_000, 1], 'from the attempt’s session');
    assert.equal(t[1].output, 300, 'no session folder: the event’s token count');
    const out = renderTasks('run', t);
    assert.match(out, /t1 \(a2\)\s+\+11m00s\s+1m00s\s+done\s+pass/);
    assert.match(out, /retry: no-changes/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('collectRunStats: when the first deliverable’s writer started and when it first landed, as a share of the run', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ira-stats-test-'));
  try {
    const meta = createRun({ home, objective: 'o', deadline: new Date(T0 + 1_000_000), workers: 1, now: new Date(T0) });
    const store = RunStore.open(meta.runDir);
    store.update({ deliverables: ['`REPORT.md`: the answer', 'notes/a.md'] });
    const p = runPaths(meta.runDir);
    fs.writeFileSync(p.board, JSON.stringify({ seq: 3, tasks: {
      t1: { id: 't1', kind: 'work', touches: ['notes/a.md'] },
      t2: { id: 't2', kind: 'work', touches: ['REPORT.md'] },
      t3: { id: 't3', kind: 'review', touches: [] },
    } }));
    const events = [
      { ts: iso(0), type: 'daemon_start', thinking: {} },
      { ts: iso(10_000), type: 'task_start', id: 't1', attempt: 1 },
      { ts: iso(500_000), type: 'task_start', id: 't2', attempt: 1 },
      { ts: iso(600_000), type: 'task_end', id: 't2', outcome: 'retry' },
      { ts: iso(610_000), type: 'task_start', id: 't2', attempt: 2 },
      { ts: iso(700_000), type: 'task_end', id: 't2', outcome: 'done' },
    ];
    fs.writeFileSync(p.events, events.map((e) => JSON.stringify(e)).join('\n') + '\n');
    assert.deepEqual(collectRunStats(meta.runDir).primary, { path: 'REPORT.md', runMs: 1_000_000, writerStartMs: 500_000, landedMs: 700_000 });

    assert.equal(collectRunStats(meta.runDir).planner.tasks, 0, 'no planner session: it created nothing (pre-flight or red-team tasks do not count)');
    // The planner's own add_tasks replies, in both formats.
    const a1 = call('add_tasks', { tasks: [] });
    const a2 = call('add_tasks', { tasks: [] });
    fs.mkdirSync(path.join(p.sessions, 'planner-1'), { recursive: true });
    fs.writeFileSync(path.join(p.sessions, 'planner-1', 'x.jsonl'), [header(), assistant(0, 1_000, { calls: [a1, a2] }), result(1_100, a1, 'Added: t1, t2.'), result(1_200, a2, 'Added: tasks[0]→t3, tasks[1]→not added.\nNOT ADDED (1; …): tasks[2] "x".')].join('\n') + '\n');
    assert.equal(collectRunStats(meta.runDir).planner.tasks, 3);
    assert.match(renderStats([collectRunStats(meta.runDir)]), /deliverable writer started\s+REPORT\.md \+8m20s \(50%\)[\s\S]*deliverable landed\s+\+11m40s \(70%\)/);
    // Pre-flight took the first 200 s: the daemon's run is deadline − its first start, not deadline − startedAt.
    const pre = events.map((e) => ({ ...e, ts: iso(Date.parse(e.ts) - T0 + 200_000) }));
    fs.writeFileSync(p.events, pre.map((e) => JSON.stringify(e)).join('\n') + '\n');
    assert.equal(collectRunStats(meta.runDir).primary!.runMs, 800_000);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('slotIdle: planner_error and task_crash end what they started, a daemon start resets open starts, declared→next task is not work', () => {
  const ev = (s: number, type: string) => ({ ts: iso(s * 1000), type });
  const s = (n: number) => n * 1000;
  const w: Array<[number, number]> = [[T0, T0 + s(100)]];
  // 1 worker. The planner errors at 20 s: after that, idle time is not "while planning".
  assert.deepEqual(slotIdle([ev(0, 'planner_start'), ev(20, 'planner_error')], 1, w, Infinity), { workMs: s(100), idleMs: s(100), idleWhilePlanningMs: s(20) });
  // A task crashes at 30 s: the slot is free again.
  assert.deepEqual(slotIdle([ev(0, 'task_start'), ev(30, 'task_crash')], 1, w, Infinity).idleMs, s(70));
  // The daemon dies with a task running; the next daemon (60 s) starts with nothing running.
  assert.deepEqual(slotIdle([ev(0, 'task_start'), ev(60, 'daemon_start')], 1, [[T0, T0 + s(50)], [T0 + s(60), T0 + s(100)]], Infinity), { workMs: s(90), idleMs: s(40), idleWhilePlanningMs: 0 });
  // Declared at 40 s, checks reopen the run with a new task at 70 s: 40-70 s is not work time.
  assert.deepEqual(slotIdle([ev(0, 'task_start'), ev(40, 'task_end'), ev(40, 'objective_declared'), ev(70, 'task_start'), ev(100, 'task_end')], 1, w, Infinity), { workMs: s(70), idleMs: 0, idleWhilePlanningMs: 0 });
  // Declared at 40 s, the daemon dies, a new one starts at 60 s and plans until 80 s: its planning is work time again.
  assert.deepEqual(slotIdle([ev(0, 'task_start'), ev(40, 'task_end'), ev(40, 'objective_declared'), ev(60, 'daemon_start'), ev(60, 'planner_start'), ev(80, 'planner_end'), ev(80, 'task_start'), ev(100, 'task_end')], 1, [[T0, T0 + s(50)], [T0 + s(60), T0 + s(100)]], Infinity), { workMs: s(80), idleMs: s(20), idleWhilePlanningMs: s(20) });
});

test('readSession: write sizes read edit arguments the way pi does (edits as a JSON string, a single object, a legacy pair)', () => {
  const asString = call('edit', { path: 'a', edits: JSON.stringify([{ oldText: 'x', newText: 'n'.repeat(11_000) }]) });
  const single = call('edit', { path: 'a', edits: { oldText: 'x', newText: 'n'.repeat(3_000) } });
  const legacy = call('edit', { path: 'a', oldText: 'x', newText: 'n'.repeat(2_000), edits: [{ oldText: 'y', newText: 'n'.repeat(500) }] });
  const s = readSession([header(), assistant(0, 1_000, { calls: [asString, single, legacy] })]);
  assert.equal(s.largestWrite, 11_000);
  assert.equal(s.bigWrites, 1);
  const only = (c: Call) => readSession([header(), assistant(0, 1_000, { calls: [c] })]).largestWrite;
  assert.equal(only(single), 3_000);
  assert.equal(only(legacy), 2_500, 'the legacy pair and the edits array both count');
});

test('citedUrls: documents only (a URL in code is not a citation), and deliverable directories are read recursively', () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'ira-cite-'));
  try {
    fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
    fs.mkdirSync(path.join(ws, 'docs', 'deep'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'src', 'client.ts'), "const API = 'https://api.example.com/v1';\n");
    fs.writeFileSync(path.join(ws, 'docs', 'deep', 'notes.md'), 'See https://paper.example.org/x.\n');
    assert.deepEqual(citedUrls(ws, ['src/client.ts']), [], 'a coding run cites nothing');
    assert.deepEqual(citedUrls(ws, ['docs/']), ['paper.example.org/x']);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('readSession tolerates a malformed message: string content on a tool result or an assistant turn', () => {
  const bad = [
    header(),
    entry(1_000, { type: 'message', message: { role: 'assistant', content: 'plain text, not blocks', usage: { output: 5 }, timestamp: T0 } }),
    entry(2_000, { type: 'message', message: { role: 'toolResult', toolName: 'web_fetch', content: 'not an array', isError: true } }),
  ];
  const s = readSession(bad);
  assert.equal(s.turns, 1);
  assert.equal(s.output, 5);
});

test('collectTaskStats: a requeued attempt keeps its number but reads only its own session; dead daemons and crashes close rows', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ira-stats-test-'));
  try {
    const meta = createRun({ home, objective: 'o', deadline: new Date(T0 + 3_600_000), workers: 1, now: new Date(T0) });
    const p = runPaths(meta.runDir);
    const dir = path.join(p.sessions, 't1-a1');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'first.jsonl'), [header(), assistant(0, 1_000, { output: 100 })].join('\n') + '\n');
    fs.writeFileSync(path.join(dir, 'second.jsonl'), [header(), assistant(0, 1_000, { output: 40 })].join('\n') + '\n');
    const moved = '/elsewhere/.ira/sessions/t1-a1';
    const events = [
      { ts: iso(0), type: 'daemon_start', thinking: {} },
      { ts: iso(1_000), type: 'task_start', id: 't1', title: 'a', attempt: 1 },
      { ts: iso(1_001), type: 'session', role: 'worker', id: 't1', attempt: 1, file: `${moved}/first.jsonl` },
      { ts: iso(5_000), type: 'task_end', id: 't1', outcome: 'requeued' },
      { ts: iso(6_000), type: 'task_start', id: 't1', title: 'a', attempt: 1 }, // same number after a requeue
      { ts: iso(6_001), type: 'session', role: 'worker', id: 't1', attempt: 1, file: `${moved}/second.jsonl` },
      { ts: iso(9_000), type: 'daemon_start', thinking: {} }, // the daemon died with it running
      { ts: iso(10_000), type: 'task_start', id: 't2', title: 'b', attempt: 1 },
      { ts: iso(12_000), type: 'task_crash', id: 't2', error: 'boom' },
    ];
    fs.writeFileSync(p.events, events.map((e) => JSON.stringify(e)).join('\n') + '\n');
    const t = collectTaskStats(meta.runDir);
    assert.deepEqual(t.map((a) => [a.id, a.outcome, a.output, a.durationMs]), [
      ['t1', 'requeued', 100, 4_000],
      ['t1', 'interrupted', 40, 3_000],
      ['t2', 'crashed', 0, 2_000],
    ]);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('citedUrls: a declared document of any kind (paper.tex, refs.bib) is read; a declared code file is not', () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'ira-cite-'));
  try {
    fs.writeFileSync(path.join(ws, 'paper.tex'), '\\url{https://t.example/a}\n');
    fs.writeFileSync(path.join(ws, 'data.csv'), 'source,https://c.example/b\n');
    fs.writeFileSync(path.join(ws, 'app.py'), "URL = 'https://api.example/x'\n");
    assert.deepEqual(citedUrls(ws, ['paper.tex', 'data.csv', 'app.py']).sort(), ['c.example/b', 't.example/a']);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('healthLines: time, deliverable timing, citations and trouble for RUN_REPORT.md; "none" when nothing went wrong', () => {
  const base = { id: 'r', objective: 'o', status: 'completed', busyMs: 60_000, wallMs: 120_000, tasks: { done: 1, retry: 0, failed: 0, requeued: 0 }, total: { output: 1000, lostSaves: 0, lostTokens: 0, contextOverflows: 0 }, roles: { planner: { output: 250 } }, concurrency: [], setupChanged: false, firstTaskMs: 30_000, planner: { calls: 1, ms: 30_000, budgetEnded: 0, tasks: 2 }, failures: { 'no-changes': 0, check: 0, verifier: 0, 'merge-conflict': 0, 'context-overflow': 0, 'agent-error': 0, other: 0 }, dod: { pass: 1, fail: 0, unknown: 0 }, finalVerify: { rounds: 1, verdicts: 1, skipped: 0 }, slots: { workers: 1, workMs: 1, idleMs: 0, idleWhilePlanningMs: 0 } } as any;
  const ok = healthLines({ ...base, citations: { cited: 10, opened: 9 }, primary: { path: 'REPORT.md', runMs: 120_000, writerStartMs: 60_000, landedMs: 90_000 } });
  assert.deepEqual(ok.slice(0, 4), [
    'Time: model busy 1m00s of 2m00s; first task after 30s; planner 25% of output (1 call)',
    'REPORT.md: writer started at 50% of the run, landed at 75%',
    'Cited URLs opened during the run: 9/10 (90%)',
    'Trouble: none (no lost saves, context overflows or failed attempts)',
  ]);
  const bad = healthLines({ ...base, total: { ...base.total, lostSaves: 2, lostTokens: 57_000, contextOverflows: 1 }, failures: { ...base.failures, 'no-changes': 2 } });
  assert.match(bad.join('\n'), /Trouble: 2 saves aborted \(57k tokens\); 1 context overflow; failed attempts: 2 no-changes/);
});

test('collectRunStats: per-turn thinking against the role budget shows whether the engine enforced the cap', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ira-stats-test-'));
  try {
    const meta = createRun({ home, objective: 'o', deadline: new Date(T0 + 3_600_000), workers: 1, now: new Date(T0) });
    const p = runPaths(meta.runDir);
    fs.writeFileSync(p.events, [{ ts: iso(0), type: 'daemon_start', thinking: { worker: { level: 'medium', budget: 1000 }, planner: { level: 'high', budget: 1000 } } }, { ts: iso(0), type: 'session', role: 'worker', id: 't1', file: '/x/.ira/sessions/t1-a1/w.jsonl' }].map((e) => JSON.stringify(e)).join('\n') + '\n');
    const dir = path.join(p.sessions, 't1-a1');
    fs.mkdirSync(dir, { recursive: true });
    // Turns of 200, 980 (at the cap), 1050 (still at it: a few tokens to close the block) and 3000 (not enforced).
    fs.writeFileSync(path.join(dir, 'w.jsonl'), [header(), assistant(0, 100, { reasoning: 200 }), assistant(100, 200, { reasoning: 980 }), assistant(200, 300, { reasoning: 1050 }), assistant(300, 400, { reasoning: 3000 }), assistant(400, 500)].join('\n') + '\n');
    const r = collectRunStats(meta.runDir);
    assert.equal(r.roles.worker!.maxTurnThinking, 3000);
    assert.deepEqual(r.roles.worker!.thinkingCap, { turns: 4, atCap: 2, overCap: 1 }, 'the turn without reasoning is not counted');
    assert.equal(r.roles.planner, undefined, 'no planner session: no row');
    const out = renderStats([r]);
    assert.match(out, /thinking per turn, max\s+3\.0k/);
    assert.match(out, /turns at \/ over the cap\s+50% \/ 25%/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('renderStats: prompt cache hit per role (engines differ in which sessions keep their prefix)', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ira-stats-test-'));
  try {
    const meta = createRun({ home, objective: 'o', deadline: new Date(T0 + 3_600_000), workers: 1, now: new Date(T0) });
    const p = runPaths(meta.runDir);
    fs.writeFileSync(p.events, [{ ts: iso(0), type: 'daemon_start', thinking: {} }].map((e) => JSON.stringify(e)).join('\n') + '\n');
    for (const [folder, cacheRead] of [['planner-1', 100], ['t1-a1', 900]] as const) {
      fs.mkdirSync(path.join(p.sessions, folder), { recursive: true });
      fs.writeFileSync(path.join(p.sessions, folder, 's.jsonl'), [header(), assistant(0, 100, { input: 100, cacheRead })].join('\n') + '\n');
    }
    const out = renderStats([collectRunStats(meta.runDir)]);
    assert.match(out, /── planner[\s\S]*?prompt cache hit\s+50%/);
    assert.match(out, /── worker[\s\S]*?prompt cache hit\s+90%/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('incidents: server outages and their time, salvaged chat, saved worktrees, lost checks, stale verdicts', async () => {
  const { incidents } = await import('../src/stats.js');
  const ev = (s: number, type: string) => ({ ts: iso(s * 1000), type });
  const i = incidents([ev(0, 'daemon_start'), ev(10, 'server_down'), ev(70, 'server_up'), ev(80, 'chat_salvaged'), ev(90, 'stale_worktree_saved'), ev(100, 'server_down'), ev(110, 'final_verify_lost_to_server'), ev(130, 'verdicts_stale')], T0 + 160_000);
  assert.deepEqual(i, { serverDowns: 2, serverDownMs: 60_000 + 60_000, chatSalvaged: 1, staleWorktrees: 1, checksLost: 1, verdictsStale: true }, 'an outage still open at the end lasts until then');
  const h = healthLines({ ...(collectRunStatsStub()), incidents: i } as any).join('\n');
  assert.match(h, /model server unreachable 2 times \(2m00s in all\); 1 attempt left findings in chat instead of files \(saved for the retry\); 1 final check lost to the server; work merged after the last final check/);
});

function collectRunStatsStub() {
  return { id: 'r', busyMs: 0, wallMs: 0, total: { output: 0, lostSaves: 0, lostTokens: 0, contextOverflows: 0 }, roles: {}, planner: { calls: 0 }, failures: { 'no-changes': 0, check: 0, verifier: 0, 'merge-conflict': 0, 'context-overflow': 0, 'agent-error': 0, other: 0 } };
}

test('parallelScaling and its health line: flagged when 2 in flight gave less than 1.1x the output of 1', async () => {
  const { parallelScaling } = await import('../src/stats.js');
  const min = (n: number) => n * 60_000;
  assert.equal(parallelScaling([{ k: 1, ms: min(4), tokens: 9_000 }, { k: 2, ms: min(30), tokens: 50_000 }] as any), undefined, 'under 5 min of 1 in flight: no verdict');
  const slow = [{ k: 1, ms: min(10), tokens: 25.4 * 600 }, { k: 2, ms: min(10), tokens: 12.2 * 600 }] as any;
  assert.ok(Math.abs(parallelScaling(slow)!.gain - 12.2 / 25.4) < 1e-9);
  const h = healthLines({ ...(collectRunStatsStub()), incidents: undefined, concurrency: slow } as any).join('\n');
  assert.match(h, /Parallel requests did not pay: 25\.4 tok\/s with 1 in flight, 12\.2 with 2 \(this server may do better with --workers 1\)/);
  const ok = healthLines({ ...(collectRunStatsStub()), concurrency: [{ k: 1, ms: min(10), tokens: 18_000 }, { k: 2, ms: min(10), tokens: 27_000 }] } as any).join('\n');
  assert.doesNotMatch(ok, /Parallel requests/);
});

test('readSession: a bash heredoc that writes a file counts as a write, and as a lost save when it is aborted', () => {
  const heredoc = call('bash', { command: "cat > notes/a.md << 'EOF'\n" + 'n'.repeat(12_000) + '\nEOF' });
  const ls = call('bash', { command: 'ls -la' });
  const s = readSession([header(), assistant(0, 1_000, { output: 3000, calls: [heredoc, ls] }), result(1_100, heredoc, 'Operation aborted', { isError: true }), result(1_200, ls, 'a.md')]);
  assert.equal(s.largestWrite, 12_000, 'the heredoc body, not the whole command');
  assert.equal(s.bigWrites, 1);
  assert.equal(s.lostSaves, 1);
  assert.equal(s.lostTokens, 3000);
});

test('collectRunStats: no planner cap check when top-ups ran with another budget (their turns are not told apart)', () => {
  for (const [topupBudget, checked] of [[2048, false], [1000, true]] as const) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ira-stats-test-'));
    try {
      const meta = createRun({ home, objective: 'o', deadline: new Date(T0 + 3_600_000), workers: 1, now: new Date(T0) });
      const p = runPaths(meta.runDir);
      const start = { ts: iso(0), type: 'daemon_start', thinking: { planner: { level: 'high', budget: 1000 } }, experiments: { plannerTopupThinking: { level: 'medium', budget: topupBudget } } };
      fs.writeFileSync(p.events, [start, { ts: iso(0), type: 'session', role: 'planner', file: '/x/.ira/sessions/planner-1/p.jsonl' }].map((e) => JSON.stringify(e)).join('\n') + '\n');
      const dir = path.join(p.sessions, 'planner-1');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'p.jsonl'), [header(), assistant(0, 100, { reasoning: 2000 }), assistant(100, 200, { reasoning: 500 })].join('\n') + '\n');
      const r = collectRunStats(meta.runDir);
      assert.equal(!!r.roles.planner!.thinkingCap, checked, `top-up budget ${topupBudget}`);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  }
});

test('readSession: a page read with curl in bash counts as opened, but not a failed or empty read', () => {
  const page = 'x'.repeat(500);
  const read = call('bash', { command: "curl -sL https://arxiv.org/abs/2405.15793 | sed 's/<[^>]*>//g' | head -c 6000" });
  const saved = call('bash', { command: 'curl -sL https://www.example.com/b/ -o b.html' });
  const empty = call('bash', { command: 'curl -sL https://c.example/c' });
  const failed = call('bash', { command: 'curl -sL https://d.example/d' });
  const s = readSession([
    header(),
    assistant(0, 1_000, { output: 10, calls: [read, saved, empty, failed] }),
    result(1_100, read, page),
    result(1_200, saved, ''),
    result(1_300, empty, 'curl: (6)'),
    result(1_400, failed, page, { isError: true }),
  ]);
  assert.deepEqual(s.openedUrls.sort(), [citationKey('https://arxiv.org/abs/2405.15793'), citationKey('https://example.com/b')].sort());
  assert.equal(s.curlPages, 2);
});
