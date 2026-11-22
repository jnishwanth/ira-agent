import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeGuard } from '../src/agent/guard.js';
import { createRun, runPaths } from '../src/run.js';
import { busyMs, classifyError, collectRunStats, pageOutcome, readSession, renderStats, roleFromFolder } from '../src/stats.js';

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

test('classifyError: every kind, with blocked reasons taken from the real guard', () => {
  assert.equal(classifyError('web_search', 'Validation failed for tool "web_search": - queries: expected at most 5 items'), 'validation');
  assert.equal(classifyError('read', guardReason('read', {}, true)), 'blocked', 'budget exhausted');
  assert.equal(classifyError('bash', guardReason('bash', { command: 'sudo rm -rf /' })), 'blocked', 'safety policy');
  assert.equal(classifyError('write', guardReason('write', { path: '/etc/passwd' })), 'blocked', 'write outside the workspace');
  assert.equal(classifyError('verdict', 'Operation aborted'), 'aborted');
  assert.equal(classifyError('edit', 'Could not find the exact text in REPORT.md. The old text must match exactly including all whitespace and newlines.'), 'no-match');
  assert.equal(classifyError('edit', 'Could not find edits[2] in REPORT.md.'), 'no-match');
  assert.equal(classifyError('bash', 'ℹ fail 1\nCommand exited with code 1\n'), 'exit');
  assert.equal(classifyError('read', 'ENOENT: no such file or directory'), 'other');
  assert.equal(classifyError('read', 'Could not find the exact text'), 'other', 'no-match is an edit-only kind');
});

test('pageOutcome: why a fetched page failed, from saved details', () => {
  assert.equal(pageOutcome({ status: 'ok', code: 200, notFound: false }), 'ok');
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
  const s = readSession([
    header(),
    level('medium'),
    assistant(1_000, 11_000, { output: 100, reasoning: 60, input: 500, cacheRead: 1500, calls: [r1, r2] }),
    result(11_100, r1, 'line 1'),
    result(11_200, r2, 'line 1'),
    assistant(12_000, 15_000, { output: 40, reasoning: 10, calls: [bad, fetch] }),
    result(15_100, bad, 'Could not find the exact text in a.md.', { isError: true }),
    result(16_000, fetch, '…', { details: { ok: 1, total: 2, links: false, pages: [{ url: 'https://x.test/a', status: 'ok', code: 200, notFound: false }, { url: 'https://x.test/b', status: 'error', code: 404, notFound: true }] } }),
    assistant(17_000, 18_000, { output: 10, calls: [r3] }),
    result(18_100, r3, 'line 1 (edited)'),
    '{"type":"message","id":"half-writ', // a live run's last line
  ]);
  assert.equal(s.turns, 3);
  assert.deepEqual([s.input, s.output, s.cacheRead, s.reasoning], [700, 150, 1500, 70]);
  assert.equal(s.thinkingLevel, 'medium');
  assert.deepEqual(s.intervals, [[T0 + 1_000, T0 + 11_000], [T0 + 12_000, T0 + 15_000], [T0 + 17_000, T0 + 18_000]], 'a turn runs from message.timestamp to its entry timestamp');
  assert.equal(s.toolCalls, 5);
  assert.equal(s.errors['no-match'], 1);
  assert.equal(s.wastedRepeats, 1);
  assert.deepEqual([s.pages.ok, s.pages['not-found']], [1, 1]);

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
      { ts: iso(0), type: 'daemon_start' },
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
    assert.ok(s.busyMs <= s.wallMs!, 'busy never exceeds wall');
    assert.equal(s.roles.preflight!.output, 30, 'preflight tokens still count; only its time is outside the run');
    assert.deepEqual(s.tasks, { done: 1, retry: 1, failed: 0, requeued: 1 });
    assert.equal(s.total.output, 391);
    assert.equal(s.total.reasoning, 185);
    assert.equal(s.roles.worker!.reasoning, 100, 't2 reported no reasoning; t1 did');

    const live = collectRunStats(meta.runDir, T0 + 999); // run.json says running; drop run_end to simulate a live run
    assert.equal(live.wallMs, 3_600_000, 'a recorded run_end wins');
    fs.writeFileSync(p.events, events.slice(0, -1).map((e) => JSON.stringify(e)).join('\n') + '\n');
    assert.equal(collectRunStats(meta.runDir, T0 + 120_000).wallMs, 120_000, 'while running, wall clock runs to now');

    const json = JSON.parse(JSON.stringify(s));
    assert.equal(json.roles.worker.sessions, 2, '--json carries plain data');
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
    assert.match(out, /failed: not-found\s+1\s+0/);
    assert.doesNotMatch(out, /failed: server/, 'no run had one');
    assert.match(lines.find((l) => l.startsWith('thinking share'))!, /\d+%\s+n\/a/, 'B reported no reasoning');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
