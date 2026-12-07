import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { FINALIZE_TEXT, NUDGE_TEXT, PLANNER_BOARD_TOOLS, PLANNER_FINALIZE_HINT, PLANNER_TEXTS, STEER_TEXT, runAgent, wrapUpTexts, type RunBudgets } from '../src/agent/run-agent.js';
import { BLOCK_REASONS, isInside, makeGuard, resolveForWrite } from '../src/agent/guard.js';
import { DEFAULT_CONFIG } from '../src/config.js';
import { describeServer, waitForServer } from '../src/server.js';
import { FakeAgent, sleep } from './helpers/fake-agent.js';

const budgets = (o: Partial<RunBudgets> = {}): RunBudgets => ({ outputTokens: 250, toolCalls: 100, wallClockMs: 60_000, steerAt: 0.75, finalizeGraceMs: 150, ...o });
const setup = () => ({ sink: { calls: 0 }, guard: { finalizing: false } as { finalizing: boolean; stopping?: boolean; wrappingUp?: boolean } });

test('finishes normally: usage counted, no steer, no nudge', async () => {
  const { sink, guard } = setup();
  const a = new FakeAgent(async (_t, ag) => {
    ag.tool();
    ag.turn(40);
    ag.tool();
    ag.turn(30);
    sink.calls++;
  });
  const r = await runAgent(a, { prompt: 'go', budgets: budgets(), isDone: () => sink.calls > 0, guard, tickMs: 5 });
  assert.equal(r.reason, 'finished');
  assert.deepEqual(r.usage, { input: 20, output: 70, toolCalls: 2, turns: 2 });
  assert.equal(r.steered, false);
  assert.equal(r.finalized, false);
  assert.deepEqual(a.prompts, ['go']);
});

test('stops without finish_task: one nudge, then success if the nudge works', async () => {
  const { sink, guard } = setup();
  const a = new FakeAgent(async (t, ag) => {
    ag.turn(10);
    if (t === NUDGE_TEXT) sink.calls++;
  });
  const r = await runAgent(a, { prompt: 'go', budgets: budgets(), isDone: () => sink.calls > 0, guard, tickMs: 5 });
  assert.equal(r.reason, 'finished');
  assert.deepEqual(a.prompts, ['go', NUDGE_TEXT]);
});

test('stops without finish_task even after the nudge: no-finish (nudged exactly once)', async () => {
  const { sink, guard } = setup();
  const a = new FakeAgent(async (_t, ag) => ag.turn(10));
  const r = await runAgent(a, { prompt: 'go', budgets: budgets(), isDone: () => sink.calls > 0, guard, tickMs: 5 });
  assert.equal(r.reason, 'no-finish');
  assert.equal(a.prompts.length, 2);
});

test('token budget: steer once at 75%, abort at 100%, finalize prompt runs with guard.finalizing, result accepted', async () => {
  const { sink, guard } = setup();
  const finalizingSeen: boolean[] = [];
  const a = new FakeAgent(async (t, ag) => {
    if (t === FINALIZE_TEXT) {
      finalizingSeen.push(guard.finalizing);
      ag.turn(20);
      sink.calls++;
      return;
    }
    for (let i = 0; i < 20 && !ag.aborted; i++) {
      ag.turn(100);
      await sleep(3);
    }
  });
  const r = await runAgent(a, { prompt: 'go', budgets: budgets(), isDone: () => sink.calls > 0, guard, tickMs: 5 });
  assert.equal(r.reason, 'finished');
  assert.equal(r.finalized, true, 'result came only after the finalize prompt');
  assert.equal(r.steered, true);
  assert.deepEqual(a.steers, [STEER_TEXT], 'steered exactly once');
  assert.ok(a.aborts >= 1);
  assert.deepEqual(finalizingSeen, [true]);
  assert.ok(r.usage.output >= 250);
});

test('budget exhausted and the model ignores the finalize prompt: reason budget after the grace period', async () => {
  const { sink, guard } = setup();
  const a = new FakeAgent(async (t, ag) => {
    if (t === FINALIZE_TEXT) return ag.idle(5000); // hangs
    for (let i = 0; i < 20 && !ag.aborted; i++) {
      ag.turn(100);
      await sleep(3);
    }
  });
  const t0 = Date.now();
  const r = await runAgent(a, { prompt: 'go', budgets: budgets({ finalizeGraceMs: 80 }), isDone: () => sink.calls > 0, guard, tickMs: 5 });
  assert.equal(r.reason, 'budget');
  assert.ok(Date.now() - t0 < 2000, 'did not wait for the hung finalize prompt');
});

test('tool-call budget triggers the same steer/abort path', async () => {
  const { sink, guard } = setup();
  const a = new FakeAgent(async (t, ag) => {
    if (t === FINALIZE_TEXT) return;
    for (let i = 0; i < 10 && !ag.aborted; i++) {
      ag.tool();
      await sleep(3);
    }
  });
  const r = await runAgent(a, { prompt: 'go', budgets: budgets({ toolCalls: 4, outputTokens: 1e9 }), isDone: () => sink.calls > 0, guard, tickMs: 5 });
  assert.equal(r.reason, 'budget');
  assert.equal(r.steered, true);
  assert.equal(r.usage.toolCalls, 4, 'aborted as soon as the 4th call started');
});

test('wall clock: steers at 75% while the agent is quiet inside a long tool, then aborts', async () => {
  const { sink, guard } = setup();
  const a = new FakeAgent(async (t, ag) => {
    if (t === FINALIZE_TEXT) return;
    await ag.idle(3000); // one long "tool call": no events at all
  });
  const r = await runAgent(a, { prompt: 'go', budgets: budgets({ wallClockMs: 200 }), isDone: () => sink.calls > 0, guard, tickMs: 5 });
  assert.equal(r.reason, 'wallclock');
  assert.equal(a.steers.length, 1);
});

test('provider error: classified as server-down vs task error by asking the server', async () => {
  const mk = () => new FakeAgent(async (_t, ag) => ag.turn(5, { stopReason: 'error', errorMessage: 'fetch failed' }));
  const { sink, guard } = setup();
  const down = await runAgent(mk(), { prompt: 'go', budgets: budgets(), isDone: () => sink.calls > 0, guard, serverUp: async () => false, tickMs: 5 });
  assert.equal(down.reason, 'server');
  assert.equal(down.error, 'fetch failed');
  const up = await runAgent(mk(), { prompt: 'go', budgets: budgets(), isDone: () => sink.calls > 0, guard: { finalizing: false }, serverUp: async () => true, tickMs: 5 });
  assert.equal(up.reason, 'error');
});

test('a later successful turn clears an earlier transient error; thrown prompt errors are captured, not propagated', async () => {
  const { sink, guard } = setup();
  const recovered = new FakeAgent(async (t, ag) => {
    ag.turn(5, { stopReason: 'error', errorMessage: 'blip' });
    ag.turn(5);
    if (t === NUDGE_TEXT) sink.calls++;
  });
  const r1 = await runAgent(recovered, { prompt: 'go', budgets: budgets(), isDone: () => sink.calls > 0, guard, serverUp: async () => false, tickMs: 5 });
  assert.equal(r1.reason, 'finished', 'not misclassified as a server outage');

  const thrower = new FakeAgent(async () => {
    throw new Error('socket hang up');
  });
  const r2 = await runAgent(thrower, { prompt: 'go', budgets: budgets(), isDone: () => false, guard: { finalizing: false }, serverUp: async () => false, tickMs: 5 });
  assert.equal(r2.reason, 'server');
  assert.equal(r2.error, 'socket hang up');
});

test('external stop signal aborts immediately', async () => {
  const { sink, guard } = setup();
  const ac = new AbortController();
  const a = new FakeAgent(async (_t, ag) => ag.idle(5000));
  setTimeout(() => ac.abort(), 20);
  const r = await runAgent(a, { prompt: 'go', budgets: budgets(), isDone: () => sink.calls > 0, guard, signal: ac.signal, tickMs: 5 });
  assert.equal(r.reason, 'stopped');
  assert.equal(a.prompts.length, 1, 'no nudge/finalize after a hard stop');
});

test('waitForServer: returns true when it comes back, false after maxMs or abort', async () => {
  let n = 0;
  const ok = await waitForServer('x', { maxMs: 1000, pollMs: 10, check: async () => ++n >= 3, sleep: async () => {} });
  assert.equal(ok, true);
  assert.equal(n, 3);
  const waits: number[] = [];
  const never = await waitForServer('x', { maxMs: 50, pollMs: 10, check: async () => false, sleep: async () => {}, onWait: (w) => waits.push(w) });
  assert.equal(never, false);
  assert.ok(waits.length >= 5);
  const ac = new AbortController();
  ac.abort();
  assert.equal(await waitForServer('x', { maxMs: 1e9, pollMs: 10, check: async () => false, sleep: async () => {}, signal: ac.signal }), false);
});

// ------------------------------------------------------------------------ guard
function guardHarness(root: string, finalizeTools?: string[]) {
  const g = makeGuard({ root, denyBash: DEFAULT_CONFIG.guard.denyBash, finalizeTools });
  let handler: (e: any) => any = () => undefined;
  g.extension({ on: (_ev: string, h: any) => (handler = h) } as any);
  return { ...g, call: (toolName: string, input: Record<string, unknown>) => handler({ toolName, input }) };
}

test('guard: bash deny-list blocks with a reason and records it; ordinary commands pass', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ira-guard-'));
  const g = guardHarness(root);
  assert.equal(g.call('bash', { command: 'npm test' }), undefined);
  const r = g.call('bash', { command: 'git push origin main' });
  assert.equal(r.block, true);
  assert.match(r.reason, /safety policy/);
  assert.equal(g.state.blocked.length, 1);
  assert.equal(g.call('read', { path: '/anything' }), undefined, 'reads are the sandbox\'s job, not the guard\'s');
});

test('guard: write/edit confined to the task root (+temp); traversal, absolute and symlink escapes blocked', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ira-guard-')));
  const g = guardHarness(root);
  assert.equal(g.call('write', { path: 'src/new.ts' }), undefined);
  assert.equal(g.call('edit', { path: path.join(root, 'a.txt') }), undefined);
  assert.equal(g.call('write', { path: '/tmp/scratch.txt' }), undefined);
  assert.equal(g.call('write', { path: '../escape.txt' }), undefined, 'sibling inside the temp area is still temp (OS sandbox covers the rest)');

  const home = path.join(os.homedir(), 'ira-guard-nonexistent-dir');
  const hostile = (p: string) => g.call('write', { path: p });
  assert.equal(hostile(path.join(home, 'x.txt')).block, true);
  assert.equal(hostile('/etc/hosts').block, true);
  assert.equal(hostile('~/.zshrc').block, true, '~ expands to the real home');

  fs.symlinkSync(os.homedir(), path.join(root, 'escape'));
  assert.equal(hostile('escape/pwned.txt').block, true, 'symlink out of the root is resolved before checking');
});

test('guard: while finalizing only finish_task is allowed', () => {
  const g = guardHarness(fs.mkdtempSync(path.join(os.tmpdir(), 'ira-guard-')));
  assert.equal(g.call('read', { path: 'x' }), undefined);
  g.state.finalizing = true;
  assert.equal(g.call('read', { path: 'x' }).block, true);
  assert.match(g.call('bash', { command: 'ls' }).reason, /finish_task/);
  assert.equal(g.call('finish_task', {}), undefined);
});

test('guard: an inspector being finalized is told to call its own result tool, never finish_task (which it does not have)', () => {
  const g = guardHarness(fs.mkdtempSync(path.join(os.tmpdir(), 'ira-guard-')), ['report_dod']);
  assert.match(g.call('bash', { command: 'git push origin main' }).reason, /report it in report_dod\.$/);
  g.state.finalizing = true;
  const r = g.call('bash', { command: 'ls' });
  assert.match(r.reason, /call report_dod now/);
  assert.doesNotMatch(r.reason, /finish_task/);
  assert.ok(r.reason.startsWith(BLOCK_REASONS.budget), 'ira stats still classifies it as a budget block');
  assert.equal(g.call('report_dod', {}), undefined);
});

test('isInside / resolveForWrite basics', () => {
  assert.equal(isInside('/a/b', '/a/b'), true);
  assert.equal(isInside('/a/b', '/a/b/c'), true);
  assert.equal(isInside('/a/b', '/a/bc'), false);
  assert.equal(isInside('/a/b', '/a'), false);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ira-guard-')));
  assert.equal(resolveForWrite(root, 'new/deep/file.txt'), path.join(root, 'new/deep/file.txt'), 'non-existent tails are kept');
});

test('soft stop (run wrap-up): steered once with the deadline text; an agent that obeys finishes without being aborted', async () => {
  const { sink, guard } = setup();
  const soft = new AbortController();
  const a = new FakeAgent(async (_t, ag) => {
    for (let i = 0; i < 400 && !ag.steers.length; i++) {
      ag.turn(1);
      await sleep(3);
    }
    sink.calls++; // obeys: calls finish_task
  });
  setTimeout(() => soft.abort(), 30);
  const r = await runAgent(a, { prompt: 'go', budgets: budgets({ outputTokens: 1e9 }), isDone: () => sink.calls > 0, guard, tickMs: 5, softStop: soft.signal, softGraceMs: 1000 });
  assert.equal(r.reason, 'finished');
  assert.equal(r.finalized, false);
  assert.deepEqual(a.steers, [wrapUpTexts('finish_task').deadline]);
  assert.match(a.steers[0], /run is ending soon/);
  assert.equal(a.aborts, 0);
});

test('soft stop: an agent that ignores the steer is aborted after the grace period and finalized through the normal path', async () => {
  const { sink, guard } = setup();
  const soft = new AbortController();
  const finalizingSeen: boolean[] = [];
  const a = new FakeAgent(async (t, ag) => {
    if (t === FINALIZE_TEXT) {
      finalizingSeen.push(guard.finalizing);
      sink.calls++;
      return;
    }
    for (let i = 0; i < 1000 && !ag.aborted; i++) {
      ag.turn(1);
      await sleep(3);
    }
  });
  setTimeout(() => soft.abort(), 20);
  const t0 = Date.now();
  const r = await runAgent(a, { prompt: 'go', budgets: budgets({ outputTokens: 1e9 }), isDone: () => sink.calls > 0, guard, tickMs: 5, softStop: soft.signal, softGraceMs: 80 });
  assert.equal(r.reason, 'finished');
  assert.equal(r.finalized, true);
  assert.equal(a.steers.length, 1);
  assert.deepEqual(finalizingSeen, [true]);
  assert.ok(Date.now() - t0 < 1500);

  // and when even the finalize prompt yields nothing, the reason says why the run ended
  const g2 = { finalizing: false };
  const b = new FakeAgent(async (t, ag) => {
    if (t === FINALIZE_TEXT) return;
    for (let i = 0; i < 1000 && !ag.aborted; i++) {
      ag.turn(1);
      await sleep(3);
    }
  });
  const soft2 = new AbortController();
  setTimeout(() => soft2.abort(), 10);
  const r2 = await runAgent(b, { prompt: 'go', budgets: budgets({ outputTokens: 1e9 }), isDone: () => false, guard: g2, tickMs: 5, softStop: soft2.signal, softGraceMs: 40 });
  assert.equal(r2.reason, 'wrapup');
});

// ------------------------------------------------- never abort a save (live run: 3 output files lost this way)
test('a message that writes a file and crosses the budget: the write executes before the abort', async () => {
  const { sink, guard } = setup();
  const log: string[] = [];
  const a = new FakeAgent(async (t, ag) => {
    if (t === FINALIZE_TEXT) {
      sink.calls++;
      return;
    }
    ag.turn(100);
    ag.turnEnd();
    ag.callTool('write', 200); // 300 of 250: over budget, but the write is about to run
    await sleep(40); // ticks fire meanwhile
    log.push(ag.aborted ? 'aborted before the write ran' : 'write executed');
    ag.turnEnd();
    await ag.idle(500);
    log.push(ag.aborted ? 'aborted after' : 'never aborted');
  });
  const r = await runAgent(a, { prompt: 'go', budgets: budgets(), isDone: () => sink.calls > 0, guard, tickMs: 5 });
  assert.deepEqual(log, ['write executed', 'aborted after']);
  assert.equal(r.reason, 'finished');
  assert.equal(r.finalized, true);
});

test('non-saving tools get no such grace: a fetch that crosses the budget is aborted at once', async () => {
  const { guard } = setup();
  let abortedDuringTool = false;
  const a = new FakeAgent(async (t, ag) => {
    if (t === FINALIZE_TEXT) return;
    ag.callTool('web_fetch', 300);
    await sleep(40);
    abortedDuringTool = ag.aborted;
  });
  await runAgent(a, { prompt: 'go', budgets: budgets(), isDone: () => false, guard, tickMs: 5 });
  assert.equal(abortedDuringTool, true);
});

test('wrap-up grace runs out while a write is being generated: it is allowed to finish, then finalized', async () => {
  const { sink, guard } = setup();
  const soft = new AbortController();
  const log: string[] = [];
  const a = new FakeAgent(async (t, ag) => {
    if (t === FINALIZE_TEXT) {
      sink.calls++;
      return;
    }
    await sleep(15);
    ag.startToolCall('write'); // starts streaming a long report
    await sleep(150); // well past the 40 ms grace
    log.push(ag.aborted ? 'aborted mid-write' : 'write generated');
    ag.callTool('write', 50);
    ag.turnEnd();
    await ag.idle(500);
  });
  setTimeout(() => soft.abort(), 5);
  const r = await runAgent(a, { prompt: 'go', budgets: budgets({ outputTokens: 1e9 }), isDone: () => sink.calls > 0, guard, tickMs: 5, softStop: soft.signal, softGraceMs: 40 });
  assert.deepEqual(log, ['write generated']);
  assert.equal(r.reason, 'finished');
  assert.equal(r.finalized, true);
});

test('the save grace is bounded, and the hard stop never waits for a save', async () => {
  const { guard } = setup();
  const soft = new AbortController();
  const a = new FakeAgent(async (t, ag) => {
    if (t === FINALIZE_TEXT) return;
    ag.startToolCall('edit');
    await ag.idle(3000); // a write that never completes
  });
  setTimeout(() => soft.abort(), 5);
  const t0 = Date.now();
  const r = await runAgent(a, { prompt: 'go', budgets: budgets({ outputTokens: 1e9 }), isDone: () => false, guard, tickMs: 5, softStop: soft.signal, softGraceMs: 10, saveGraceMs: 100 });
  assert.equal(r.reason, 'wrapup');
  assert.ok(Date.now() - t0 < 1500, 'cut off after saveGraceMs');

  const hard = new AbortController();
  const b = new FakeAgent(async (_t, ag) => {
    ag.startToolCall('write');
    await ag.idle(3000);
  });
  setTimeout(() => hard.abort(), 20);
  const t1 = Date.now();
  const r2 = await runAgent(b, { prompt: 'go', budgets: budgets(), isDone: () => false, guard: { finalizing: false }, tickMs: 5, signal: hard.signal });
  assert.equal(r2.reason, 'stopped');
  assert.ok(Date.now() - t1 < 500);
});

test('describeServer: the model’s advertised efforts and the server version; whatever cannot be read stays undefined', async () => {
  const models = { object: 'list', data: [{ id: 'other' }, { id: 'qwen', owned_by: 'splash', max_model_len: 262144, reasoning: { thinks: true, efforts: ['low', 'medium', 'xhigh'], default: 'xhigh' } }] };
  const srv = http.createServer((req, res) => {
    if (req.url === '/v1/models') res.writeHead(200, { 'content-type': 'application/json', server: 'Splash' }).end(JSON.stringify(models));
    else res.writeHead(500).end();
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  try {
    const asked: string[] = [];
    const version = async (e: string) => (asked.push(e), 'Splash 9.9.9');
    assert.deepEqual(await describeServer(url, 'qwen', { version }), { engine: 'splash', version: 'Splash 9.9.9', contextLength: 262144, efforts: ['low', 'medium', 'xhigh'], defaultEffort: 'xhigh' });
    assert.deepEqual(asked, ['splash'], 'the version comes from the engine that answered');
    assert.deepEqual(await describeServer(url, 'missing', { version: async () => undefined }), { engine: 'splash', version: undefined, contextLength: undefined, efforts: undefined, defaultEffort: undefined }, 'model not listed: the engine still comes from the header');
    const broken = await describeServer(url, 'qwen', { version: async () => { throw new Error('no splash on PATH'); } });
    assert.equal(broken.version, undefined, 'a failing version command does not throw');
  } finally {
    srv.close();
  }
  assert.deepEqual(await describeServer('http://127.0.0.1:1', 'qwen', { timeoutMs: 500, version: async () => undefined }), { engine: undefined, version: undefined, contextLength: undefined, efforts: undefined, defaultEffort: undefined }, 'server down');
  const loading = await describeServer('http://127.0.0.1:1', 'qwen', { timeoutMs: 500, engineHint: 'Kapitsa', version: async (e) => `${e} 0.2.40` });
  assert.deepEqual([loading.engine, loading.version], ['kapitsa', 'kapitsa 0.2.40'], 'still loading: the pi provider name is the hint');

  // A Kapitsa-style server: no reasoning field, identified by owned_by only.
  const k = http.createServer((req, res) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'qwen3.8-27b:6bit', owned_by: 'Kapitsa' }] })));
  await new Promise<void>((r) => k.listen(0, '127.0.0.1', () => r()));
  try {
    const kurl = `http://127.0.0.1:${(k.address() as any).port}`;
    const ks = await describeServer(kurl, 'qwen3.8-27b:6bit', { version: async (e) => e });
    assert.deepEqual([ks.engine, ks.version, ks.efforts], ['kapitsa', 'kapitsa', undefined]);
  } finally {
    k.close();
  }
});

test('the version recorded is the running Splash\'s: its CLI may already be a newer one', async () => {
  const { runningSplash } = await import('../src/server.js');
  let status: unknown = { instance: { pid: 4321 } };
  const srv = http.createServer((req, res) => {
    if (req.url === '/status') res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(status));
    else if (req.url === '/v1/models') res.writeHead(200, { 'content-type': 'application/json', server: 'Splash' }).end(JSON.stringify({ data: [{ id: 'qwen' }] }));
    else res.writeHead(404).end();
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const port = (srv.address() as { port: number }).port;
  const url = `http://127.0.0.1:${port}`;
  const asked: number[] = [];
  const program = (text: string) => async (pid: number) => (asked.push(pid), text);
  const brew = 'p4321\nftxt\nn/opt/homebrew/Cellar/splash/1.7.3/libexec/python/bin/python3.13\n';
  try {
    assert.equal(await runningSplash(url, 1000, program(brew)), 'Splash 1.7.3');
    assert.equal(await runningSplash(`http://localhost:${port}`, 1000, program(brew)), 'Splash 1.7.3');
    assert.deepEqual(asked, [4321, 4321]);
    assert.equal(await runningSplash(url, 1000, program('n/usr/local/bin/python3')), undefined, 'not a Homebrew install: unknown');
    assert.equal(await runningSplash(url, 1000, async () => { throw new Error('no lsof'); }), undefined);
    asked.length = 0;
    for (const pid of ['4321; rm -rf /', 1, -5, 2.5, undefined]) {
      status = { instance: { pid } };
      assert.equal(await runningSplash(url, 1000, program(brew)), undefined, String(pid));
    }
    status = { instance: { pid: 4321 } };
    assert.equal(await runningSplash(`http://0.0.0.0:${port}`, 1000, program(brew)), undefined, 'not named as this machine: a pid on another one means nothing here');
    assert.equal(await runningSplash('not a url', 50, program(brew)), undefined);
    assert.deepEqual(asked, []);
    const described = await describeServer(url, 'qwen', { version: async () => 'Splash 1.7.4', running: async () => 'Splash 1.7.3' });
    assert.equal(described.version, 'Splash 1.7.3');
    assert.equal((await describeServer(url, 'qwen', { version: async () => 'Splash 1.7.4', running: async () => undefined })).version, 'Splash 1.7.4', 'unknown: the CLI\'s, as before');
    assert.equal((await describeServer(url, 'qwen', { version: async () => 'Splash 1.7.4', running: async () => { throw new Error('x'); } })).version, 'Splash 1.7.4');
  } finally {
    srv.close();
  }
});

test('engineVersion runs only known engine CLIs: the name comes from a server reply', async () => {
  const { engineVersion } = await import('../src/server.js');
  assert.equal(await engineVersion('rm'), undefined);
  assert.equal(await engineVersion('../../bin/sh'), undefined);
});

test('a budget abort waits while the result tool is being written; without the hold the verdict is lost', async () => {
  const run = async (resultTool: string) => {
    const { guard } = setup();
    let reported = false;
    const log: string[] = [];
    const a = new FakeAgent(async (t, ag) => {
      if (t !== 'go') return; // the finalize prompt: nothing more to do
      await sleep(10);
      ag.startToolCall('report_dod'); // starts writing the verdict (run A: killed mid-write)
      await sleep(150); // well past the 40 ms budget
      log.push(ag.aborted ? 'aborted mid-verdict' : 'verdict written');
      if (ag.aborted) return;
      ag.callTool('report_dod', 50);
      reported = true;
      ag.turnEnd();
    });
    const r = await runAgent(a, { prompt: 'go', budgets: budgets({ outputTokens: 1e9, wallClockMs: 40 }), isDone: () => reported, guard, tickMs: 5, resultTool });
    return { log, reason: r.reason };
  };
  assert.deepEqual(await run('report_dod'), { log: ['verdict written'], reason: 'finished' }, 'held like write/edit');
  assert.deepEqual((await run('finish_task')).log, ['aborted mid-verdict'], 'a tool that is not the session’s result tool is not held');
});

test('the save hold ends when the save itself ends: a long bash in the same message is not held', async () => {
  const { guard } = setup();
  let heldMs = -1;
  const a = new FakeAgent(async (t, ag) => {
    if (t !== 'go') return;
    await sleep(5);
    ag.callTool(['bash', 'write']); // one message, both run in parallel (pi's default)
    await sleep(5);
    ag.toolEnd('write'); // the file has landed; the bash goes on (review: an 8-min e2e run held a budget abort)
    const t0 = Date.now();
    await ag.idle(2000);
    heldMs = Date.now() - t0;
  });
  const r = await runAgent(a, { prompt: 'go', budgets: budgets({ outputTokens: 1e9, wallClockMs: 40 }), isDone: () => false, guard, tickMs: 5 });
  assert.equal(r.reason, 'wallclock');
  assert.ok(heldMs >= 0 && heldMs < 1000, `aborted during the bash, not held for it (${heldMs} ms)`);
});

test('the guard learns when the session is told to stop: a steer, the wrap-up stop, or finalizing; only the last two are "finish now"', async () => {
  // Read inside the fake, asserted outside: an assertion that fails inside the fake ends its turn, not the test.
  const seen: Record<string, unknown[]> = {};
  const steered = setup();
  const a = new FakeAgent(async (t, ag) => {
    if (t !== 'go') return;
    seen.before = [steered.guard.stopping, steered.guard.wrappingUp];
    ag.turn(200); // 80% of 250 tokens: steered
    seen.steered = [steered.guard.stopping, steered.guard.wrappingUp];
    steered.sink.calls++;
  });
  await runAgent(a, { prompt: 'go', budgets: budgets(), isDone: () => steered.sink.calls > 0, guard: steered.guard, tickMs: 5 });

  const soft = setup();
  const stop = new AbortController();
  stop.abort();
  const b = new FakeAgent(async (t, ag) => {
    if (t !== 'go') return;
    ag.turn(10);
    seen.soft = [soft.guard.stopping, soft.guard.wrappingUp];
    soft.sink.calls++;
  });
  await runAgent(b, { prompt: 'go', budgets: budgets(), isDone: () => soft.sink.calls > 0, guard: soft.guard, tickMs: 5, softStop: stop.signal, softGraceMs: 1000 });

  const spent = setup();
  const c = new FakeAgent(async (t, ag) => {
    if (t === 'go') return void ag.turn(300); // past the 250-token budget: finalizing
    seen.spent = [spent.guard.finalizing, spent.guard.wrappingUp];
    spent.sink.calls++;
  });
  await runAgent(c, { prompt: 'go', budgets: budgets(), isDone: () => spent.sink.calls > 0, guard: spent.guard, tickMs: 5 });

  assert.deepEqual(seen, {
    before: [undefined, undefined],
    steered: [true, undefined], // "close to your budget": told to stop exploring, with a turn left
    soft: [true, true], // the run's wrap-up
    spent: [true, true], // the finalize step
  });
});

test('planner: a budget abort waits while a board edit is being written, and its wrap-up texts never mention finish_task', async () => {
  const { guard } = setup();
  const log: string[] = [];
  const heard: string[] = [];
  const a = new FakeAgent(async (t, ag) => {
    heard.push(t);
    if (t !== 'go') return;
    ag.turn(200); // past the 75% steer
    await sleep(10);
    ag.startToolCall('add_tasks'); // writes a big batch (run D: aborted mid-write, 6.8k tokens lost)
    await sleep(150); // well past the 40 ms budget
    log.push(ag.aborted ? 'aborted mid-add_tasks' : 'add_tasks written');
    ag.callTool('add_tasks', 50);
    ag.toolEnd('add_tasks');
    ag.turnEnd();
  });
  const r = await runAgent(a, { prompt: 'go', budgets: budgets({ outputTokens: 250, wallClockMs: 40 }), isDone: () => false, completeOnIdle: true, saveTools: PLANNER_BOARD_TOOLS, texts: PLANNER_TEXTS, guard, tickMs: 5 });
  assert.deepEqual(log, ['add_tasks written']);
  assert.ok(r.steered);
  assert.match(a.steers.join(' '), /make the board changes you have already decided on/);
  for (const t of [...a.steers, ...heard, PLANNER_TEXTS.steer, PLANNER_TEXTS.finalize]) assert.doesNotMatch(t, /finish_task/);
});

test('guard: the planner may still make its board edits while finalizing, and is told only to make what it decided', () => {
  const g = makeGuard({ root: fs.mkdtempSync(path.join(os.tmpdir(), 'ira-guard-')), denyBash: [], finalizeTools: PLANNER_BOARD_TOOLS, finalizeHint: PLANNER_FINALIZE_HINT });
  let handler: (e: any) => any = () => undefined;
  g.extension({ on: (_ev: string, h: any) => (handler = h) } as any);
  g.state.finalizing = true;
  for (const t of PLANNER_BOARD_TOOLS) assert.equal(handler({ toolName: t, input: {} }), undefined, `${t} allowed`);
  const r = handler({ toolName: 'read', input: { path: 'x' } });
  assert.equal(r.block, true);
  assert.match(r.reason, /make only the board changes you have already decided on, or stop/);
  assert.doesNotMatch(r.reason, /call add_tasks now with what you have/, 'not pushed to add half-made tasks');
});

test('finalize step: a save still being written when the grace ends gets the rest of saveGraceMs; the hard stop still cuts it', async () => {
  const run = async (hardAfterMs?: number) => {
    const { guard } = setup();
    let added = false;
    const a = new FakeAgent(async (t, ag) => {
      if (t === 'go') return void ag.turn(300); // over the 250-token budget: finalize next
      ag.startToolCall('add_tasks'); // the finalize prompt asked for exactly this
      await sleep(400); // longer than the 150 ms finalize grace
      if (ag.aborted) return;
      ag.callTool('add_tasks', 50);
      added = true;
      ag.toolEnd('add_tasks');
      ag.turnEnd();
    });
    const hard = new AbortController();
    if (hardAfterMs !== undefined) setTimeout(() => hard.abort(), hardAfterMs);
    const r = await runAgent(a, { prompt: 'go', budgets: budgets(), isDone: () => added, completeOnIdle: true, saveTools: PLANNER_BOARD_TOOLS, texts: PLANNER_TEXTS, guard, tickMs: 5, signal: hard.signal });
    return { added, reason: r.reason };
  };
  assert.deepEqual(await run(), { added: true, reason: 'finished' }, 'the tasks being written landed');
  assert.equal((await run(250)).added, false, 'the hard stop never waits');
});

test('a save that took longer than saveGraceMs to generate still runs: the abort never lands between generation and execution', async () => {
  const { guard } = setup();
  const log: string[] = [];
  const a = new FakeAgent(async (t, ag) => {
    if (t !== 'go') return;
    ag.startToolCall('write'); // the whole report in one call
    await sleep(300); // generated for longer than saveGraceMs (run 2026-11-24-1045: 17.6 min against 10)
    ag.callTool('write', 1000); // message_end: 1000 tokens puts the task over its 250-token budget
    log.push(ag.aborted ? 'aborted before the write ran' : 'write ran');
    if (ag.aborted) return;
    ag.toolEnd('write');
    ag.turnEnd();
  });
  const r = await runAgent(a, { prompt: 'go', budgets: budgets({ wallClockMs: 60_000 }), isDone: () => false, guard, tickMs: 5, saveGraceMs: 100 });
  assert.deepEqual(log, ['write ran'], 'the finished file lands');
  assert.equal(r.reason, 'budget', 'then the budget is enforced as usual');
});

test('isServerUp: Splash /ready (503 while loading is down), Kapitsa /health (no /ready); a missing route moves on, nothing else does', async () => {
  const { isServerUp } = await import('../src/server.js');
  const serve = async (routes: Record<string, number>) => {
    const srv = http.createServer((req, res) => res.writeHead(routes[req.url ?? ''] ?? 404).end());
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    return { url: `http://127.0.0.1:${(srv.address() as any).port}`, close: () => srv.close() };
  };
  const cases: Array<[Record<string, number>, boolean, string]> = [
    [{ '/ready': 200 }, true, 'Splash ready'],
    [{ '/ready': 503, '/health': 200 }, false, 'Splash still loading: its own /ready says no, /health must not override it'],
    [{ '/health': 200 }, true, 'Kapitsa: no /ready, /health answers'],
    [{ '/health': 503 }, false, 'Kapitsa unhealthy'],
    [{}, false, 'neither route'],
  ];
  for (const [routes, up, why] of cases) {
    const s = await serve(routes);
    try {
      assert.equal(await isServerUp(s.url, 1000), up, why);
    } finally {
      s.close();
    }
  }
  assert.equal(await isServerUp('http://127.0.0.1:1', 500), false, 'down');
});

test('describeServer: Kapitsa (owned_by "nace", no Server header) is named kapitsa, its version read over HTTP', async () => {
  const srv = http.createServer((req, res) => {
    if (req.url === '/v1/models') return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'qwen3.8-27b:6bit', owned_by: 'nace', context_length: 262144 }] }));
    if (req.url === '/api/version') return void res.writeHead(200, { 'content-type': 'application/json' }).end('{"version":"0.2.40"}');
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  try {
    const s = await describeServer(`http://127.0.0.1:${(srv.address() as any).port}`, 'qwen3.8-27b:6bit');
    assert.deepEqual([s.engine, s.version, s.contextLength], ['kapitsa', 'Kapitsa 0.2.40', 262144]);
  } finally {
    srv.close();
  }
  // A model whose owned_by is its maker, not the engine: the pi provider's name wins; with no hint, the raw owner is kept.
  const maker = http.createServer((req, res) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'inkling-2-mini', owned_by: 'thinkingmachines' }] })));
  await new Promise<void>((r) => maker.listen(0, '127.0.0.1', () => r()));
  try {
    const murl = `http://127.0.0.1:${(maker.address() as any).port}`;
    assert.equal((await describeServer(murl, 'inkling-2-mini', { engineHint: 'kapitsa', version: async () => undefined })).engine, 'kapitsa');
    assert.equal((await describeServer(murl, 'inkling-2-mini', { version: async () => undefined })).engine, 'thinkingmachines');
  } finally {
    maker.close();
  }
  // An unknown engine that names itself beats the pi provider's label; a generic web server's name does not.
  const named = http.createServer((req, res) => res.writeHead(200, { 'content-type': 'application/json', server: 'llama-server' }).end(JSON.stringify({ data: [{ id: 'q', owned_by: 'llamacpp' }] })));
  await new Promise<void>((r) => named.listen(0, '127.0.0.1', () => r()));
  try {
    assert.equal((await describeServer(`http://127.0.0.1:${(named.address() as any).port}`, 'q', { engineHint: 'splash', version: async () => undefined })).engine, 'llama-server');
  } finally {
    named.close();
  }
  const generic = http.createServer((req, res) => res.writeHead(200, { 'content-type': 'application/json', server: 'uvicorn' }).end(JSON.stringify({ data: [{ id: 'q', owned_by: 'someone' }] })));
  await new Promise<void>((r) => generic.listen(0, '127.0.0.1', () => r()));
  try {
    assert.equal((await describeServer(`http://127.0.0.1:${(generic.address() as any).port}`, 'q', { engineHint: 'kapitsa', version: async () => undefined })).engine, 'kapitsa');
  } finally {
    generic.close();
  }
  // Behind a proxy: a generic Server header does not hide a known owned_by.
  const proxy = http.createServer((req, res) => res.writeHead(200, { 'content-type': 'application/json', server: 'nginx/1.27' }).end(JSON.stringify({ data: [{ id: 'q', owned_by: 'nace' }] })));
  await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', () => r()));
  try {
    assert.equal((await describeServer(`http://127.0.0.1:${(proxy.address() as any).port}`, 'q', { version: async () => undefined })).engine, 'kapitsa');
  } finally {
    proxy.close();
  }
});

test('runAgent returns the closing text: messages after the last tool call, joined (not an early plan)', async () => {
  const { runAgent } = await import('../src/agent/run-agent.js');
  const agent = new FakeAgent(async (_t, a) => {
    a.turn(10, { stopReason: 'toolUse', content: [{ type: 'text', text: 'A long plan before acting.' }, { type: 'toolCall', id: 'c1', name: 'web_search', arguments: {} }] });
    a.turn(10, { stopReason: 'stop', content: [{ type: 'text', text: 'the findings, part 1' }] });
    a.turn(10, { stopReason: 'stop', content: [{ type: 'thinking', thinking: 'hm' }] });
    a.turn(10, { stopReason: 'stop', content: [{ type: 'text', text: 'part 2. Could not save.' }] });
  });
  const r = await runAgent(agent, { prompt: 'go', budgets: { outputTokens: 10_000, toolCalls: 100, wallClockMs: 10_000, steerAt: 0.75, finalizeGraceMs: 100 }, isDone: () => true, guard: { finalizing: false }, tickMs: 10 });
  assert.equal(r.closingText, 'the findings, part 1\n\npart 2. Could not save.');
});

test('bashWrites: heredoc writes on any command line (chained, quoted targets, later lines, several); never from a body', async () => {
  const { bashWrites, heredocBody } = await import('../src/agent/bash.js');
  const kinds = (cmd: unknown) => bashWrites(cmd).map((w) => w.kind);
  for (const cmd of [
    "cat > notes/a.md << 'EOF'\n# notes\nEOF",
    'cat >> REPORT.md <<EOF\n## 2\nEOF',
    'cat <<\\EOF > a.md\nx\nEOF',
    "tee -a notes/b.md <<'X'\nhi\nX",
    'cat > a.md <<-EOF\n\tx\n\tEOF',
    "mkdir -p notes && cat > notes/x.md << 'EOF'\nx\nEOF", // chained before
    'cat > "REPORT.md" << \'EOF\'\nx\nEOF', // quoted target
    'cat >> "$OUT/notes.md" <<EOF\nx\nEOF',
    "cd /work/notes\ncat > a.md << 'EOF'\nx\nEOF", // heredoc on a later line
    "cat <<'EOF' | tee f.md\nx\nEOF",
    'cat > run.py <<EOF\nprint(1)\nEOF\npython3 run.py', // a write, then a run (the run is not held long: see the cap)
  ])
    assert.deepEqual(kinds(cmd), ['file'], cmd);
  assert.deepEqual(kinds("cat > a.md <<'A'\none\nA\ncat > b.md <<'B'\ntwo\nB"), ['file', 'file'], 'two writes in one call');
  // Notes about shell: a heredoc-looking line inside the body is text, not a second write.
  assert.deepEqual(kinds("cat > notes/shell.md <<'EOF'\nWrite a file with: cat > f.md <<X\nEOF"), ['file']);
  assert.equal(heredocBody("cat > notes/a.md << 'EOF'\n# notes\nline 2\nEOF"), '# notes\nline 2');
  assert.deepEqual(kinds("python3 - << 'EOF'\np='a.md'; open(p, 'w').write('x')\nEOF"), ['script']);
  assert.deepEqual(bashWrites("bash <<'OUTER'\ncat > REPORT.md <<'EOF'\n# report\nEOF\nOUTER"), [{ kind: 'file', body: '# report' }], 'a write inside a script fed to bash');
  assert.deepEqual(kinds("python3 << 'EOF'\nopen(os.path.join(d, 'r.md'), 'w').write(s)\nEOF"), ['script']);
  assert.deepEqual(kinds("cd x && python - <<EOF\nPath(p).write_text(s)\nEOF"), ['script']);
  for (const cmd of [
    'ls -la',
    'cat notes/a.md',
    'grep -n x a.md > /tmp/out', // a redirect without a heredoc: not text the call carries
    "python3 - << 'EOF'\nif n > 3: print(n)\nEOF", // a > in the body
    "python3 - << 'EOF'\nprint(open('words.txt').read())\nEOF", // reads
    'node - <<EOF\nconsole.log([1].map((x) => x))\nEOF',
    'cat <<EOF\nprinted, not written\nEOF',
    'cat <<EOF >/dev/null\nx\nEOF',
    "bash <<'EOF'\necho x > /etc/x\nEOF", // a script fed to bash: its redirects are commands, not this heredoc's file
    'grep x <<< "$s" > out',
    'echo $((1 << 3)) > n.txt',
    undefined,
  ])
    assert.deepEqual(kinds(cmd), [], String(cmd));
});

test('save hold: a bash heredoc write being generated is held like write; a plain bash command is not held while it runs', async () => {
  const { runAgent } = await import('../src/agent/run-agent.js');
  const bashTurn = (ag: FakeAgent, command: string) => {
    ag.turn(50, { stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'b1', name: 'bash', arguments: { command } }] });
    ag.emit({ type: 'tool_execution_start', toolName: 'bash', toolCallId: 'b1' });
  };
  for (const [command, expect] of [["cat > notes/a.md << 'EOF'\n" + 'x'.repeat(5000) + '\nEOF', 'written'], ['ls -la', 'aborted']] as const) {
    const { sink, guard } = setup();
    const soft = new AbortController();
    const log: string[] = [];
    const a = new FakeAgent(async (t, ag) => {
      if (t === FINALIZE_TEXT) {
        sink.calls++;
        return;
      }
      await sleep(15);
      ag.startToolCall('bash'); // starts streaming a command
      await sleep(150); // past the 40 ms grace
      if (ag.aborted) return void log.push('aborted mid-generation');
      bashTurn(ag, command);
      await sleep(150); // the command runs
      log.push(ag.aborted ? 'aborted' : 'written');
      ag.emit({ type: 'tool_execution_end', toolName: 'bash', toolCallId: 'b1', isError: false });
      ag.turnEnd();
      await ag.idle(500);
    });
    setTimeout(() => soft.abort(), 5);
    await runAgent(a, { prompt: 'go', budgets: budgets({ outputTokens: 1e9 }), isDone: () => sink.calls > 0, guard, tickMs: 5, softStop: soft.signal, softGraceMs: 40, holdBash: true });
    assert.deepEqual(log, [expect], command.slice(0, 20));
  }
});

test('save hold: a bash call that turns out to write nothing stops holding as soon as its command is known', async () => {
  const { runAgent } = await import('../src/agent/run-agent.js');
  const { sink, guard } = setup();
  const soft = new AbortController();
  const log: string[] = [];
  const a = new FakeAgent(async (t, ag) => {
    if (t === FINALIZE_TEXT) {
      sink.calls++;
      return;
    }
    await sleep(15);
    ag.startToolCall('bash');
    ag.emit({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_end', contentIndex: 0, toolCall: { type: 'toolCall', id: 'b1', name: 'bash', arguments: { command: 'ls -la' } }, partial: { content: [] } } });
    await sleep(150); // the message goes on streaming (more text, another call)
    log.push(ag.aborted ? 'aborted' : 'held');
  });
  setTimeout(() => soft.abort(), 5);
  await runAgent(a, { prompt: 'go', budgets: budgets({ outputTokens: 1e9 }), isDone: () => sink.calls > 0, guard, tickMs: 5, softStop: soft.signal, softGraceMs: 40, holdBash: true });
  assert.deepEqual(log, ['aborted']);
});

test('save hold: while finalizing, a bash heredoc the guard will block is not waited for', async () => {
  const { runAgent } = await import('../src/agent/run-agent.js');
  const { sink, guard } = setup();
  let finalizeAt = 0;
  const a = new FakeAgent(async (t, ag) => {
    if (t === FINALIZE_TEXT) {
      finalizeAt = Date.now();
      ag.startToolCall('bash'); // Inkling saving the way it always does
      await ag.idle(1000);
      return;
    }
    ag.turn(5000); // past the budget at once
    await ag.idle(1000);
  });
  const t0 = Date.now();
  await runAgent(a, { prompt: 'go', budgets: budgets({ outputTokens: 100, finalizeGraceMs: 60 }), isDone: () => sink.calls > 0, guard, tickMs: 5, holdBash: true });
  assert.ok(finalizeAt > 0, 'finalized');
  assert.ok(Date.now() - finalizeAt < 400, `finalize took ${Date.now() - finalizeAt} ms (grace 60)`);
  assert.ok(Date.now() - t0 < 1500);
});

test('save hold: a running bash write is held at most bashWriteHoldMs; a long bash call stays held after it streams', async () => {
  const { runAgent } = await import('../src/agent/run-agent.js');
  const run = async (command: string, script: (ag: FakeAgent, log: string[]) => Promise<void>) => {
    const { sink, guard } = setup();
    const soft = new AbortController();
    const log: string[] = [];
    const a = new FakeAgent(async (t, ag) => {
      if (t !== 'go') {
        if (t === FINALIZE_TEXT) sink.calls++;
        return; // the nudge or the finalize prompt: the script runs once
      }
      await sleep(15);
      ag.startToolCall('bash');
      ag.emit({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_end', contentIndex: 0, toolCall: { type: 'toolCall', id: 'b1', name: 'bash', arguments: { command } }, partial: { content: [] } } });
      await script(ag, log);
    });
    setTimeout(() => soft.abort(), 5);
    await runAgent(a, { prompt: 'go', budgets: budgets({ outputTokens: 1e9 }), isDone: () => sink.calls > 0, guard, tickMs: 5, softStop: soft.signal, softGraceMs: 20, bashWriteHoldMs: 80, holdBash: true });
    return log;
  };
  // cat > run.py, then a long benchmark in the same call: held while it starts, aborted once the cap passes.
  const longRun = await run("cat > run.py <<'EOF'\nprint(1)\nEOF\npython3 run.py", async (ag, log) => {
    ag.turn(50, { stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'b1', name: 'bash', arguments: { command: "cat > run.py <<'EOF'\nprint(1)\nEOF\npython3 run.py" } }] });
    ag.emit({ type: 'tool_execution_start', toolName: 'bash', toolCallId: 'b1' });
    await sleep(40);
    log.push(ag.aborted ? 'aborted early' : 'held at first');
    await ag.idle(1000);
    log.push(ag.aborted ? 'aborted after the cap' : 'never aborted');
  });
  assert.deepEqual(longRun, ['held at first', 'aborted after the cap']);
  // A long command that writes nothing the parser sees: still held after toolcall_end (expensive to generate again).
  const long = await run('echo ' + 'x'.repeat(5000), async (ag, log) => {
    await sleep(100);
    log.push(ag.aborted ? 'aborted' : 'held');
  });
  assert.deepEqual(long, ['held']);
});

test('holdBash off (inspectors): a bash heredoc being generated does not hold the abort; dropSignal waits only for a save', async () => {
  const { runAgent } = await import('../src/agent/run-agent.js');
  {
    const { sink, guard } = setup();
    const soft = new AbortController();
    const log: string[] = [];
    const a = new FakeAgent(async (t, ag) => {
      if (t !== 'go') {
        if (t === FINALIZE_TEXT) sink.calls++;
        return;
      }
      await sleep(15);
      ag.startToolCall('bash'); // a final verifier writing a scratch script
      await sleep(150);
      log.push(ag.aborted ? 'aborted' : 'held');
    });
    setTimeout(() => soft.abort(), 5);
    await runAgent(a, { prompt: 'go', budgets: budgets({ outputTokens: 1e9 }), isDone: () => sink.calls > 0, guard, tickMs: 5, softStop: soft.signal, softGraceMs: 20 });
    assert.deepEqual(log, ['aborted'], 'not held without holdBash');
  }
  for (const [tool, expect] of [['add_tasks', ['written', 'stopped']], ['read', ['stopped early']]] as const) {
    const { guard } = setup();
    const drop = new AbortController();
    const log: string[] = [];
    const a = new FakeAgent(async (t, ag) => {
      if (t !== 'go') return;
      await sleep(15);
      ag.startToolCall(tool); // a planner adding tasks, or just reading
      setTimeout(() => drop.abort(), 5);
      await sleep(100);
      if (ag.aborted) return void log.push('stopped early');
      ag.callTool(tool, 50);
      log.push('written');
      ag.turnEnd();
      await ag.idle(500);
      log.push(ag.aborted ? 'stopped' : 'kept running');
    });
    const r = await runAgent(a, { prompt: 'go', budgets: budgets({ outputTokens: 1e9 }), isDone: () => false, guard, tickMs: 5, saveTools: ['add_tasks'], dropSignal: drop.signal });
    assert.deepEqual(log, [...expect], tool);
    assert.equal(r.reason, 'stopped');
    assert.equal(r.finalized, false, 'no finalize step');
  }
});

test('heldStop: waits for the result tool in flight (up to holdMs), then stops; with nothing in flight it stops at once', async () => {
  const { runAgent } = await import('../src/agent/run-agent.js');
  const run = async (writeMs: number | undefined, holdMs: number) => {
    const { sink, guard } = setup();
    const stop = new AbortController();
    const log: string[] = [];
    const a = new FakeAgent(async (t, ag) => {
      if (t !== 'go') return;
      await sleep(10);
      if (writeMs !== undefined) ag.startToolCall('finish_task'); // the verdict being written
      setTimeout(() => stop.abort(), 5); // the window's hard end
      await sleep(writeMs ?? 100);
      if (ag.aborted) return void log.push('cut off');
      sink.calls++;
      ag.callTool('finish_task', 50);
      log.push('delivered');
      ag.turnEnd();
      await ag.idle(500);
    });
    const r = await runAgent(a, { prompt: 'go', budgets: budgets({ outputTokens: 1e9 }), isDone: () => sink.calls > 0, guard, tickMs: 5, heldStop: { signal: stop.signal, holdMs } });
    return { log, delivered: sink.calls > 0, reason: r.reason };
  };
  const held = await run(80, 400);
  assert.deepEqual(held.log, ['delivered'], 'held until the verdict landed');
  assert.equal(held.delivered, true);
  assert.deepEqual((await run(300, 60)).log, ['cut off'], 'the hold is capped at holdMs');
  const idle = await run(undefined, 400);
  assert.deepEqual(idle.log, ['cut off'], 'nothing in flight: stops at once');
  assert.equal(idle.reason, 'stopped');
});
