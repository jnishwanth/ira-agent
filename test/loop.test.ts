import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Board } from '../src/board.js';
import { git } from '../src/workspace.js';
import { TEST_PLAN, done, makeHarness, sleep, write, type Harness } from './helpers/harness.js';

const task = (title: string, extra: Record<string, unknown> = {}) => ({ title, instructions: `do ${title}`, doneWhen: `${title} done`, ...extra });
const outcomes = (h: Harness) => h.events().filter((e) => e.type === 'task_end').map((e) => `${e.id}:${e.outcome}`);

test('happy path: plan -> two ordered tasks -> commits on the run branch -> declared complete -> MORNING.md', async () => {
  const h = await makeHarness({
    workers: 1,
    planner: (n, { board, store }) => {
      if (n === 1) {
        store.update({ dod: TEST_PLAN.dod, deliverables: ['a.txt', 'b.txt'], approach: 'write two files' });
        board.add([task('make a'), task('make b', { deps: ['t1'] })]);
        return;
      }
      return { declare: 'a.txt and b.txt exist' };
    },
    worker: (t, cwd) => {
      write(cwd, t.id === 't1' ? 'a.txt' : 'b.txt', `${t.id}\n`);
      return done(`wrote ${t.id}`, { assumptions: t.id === 't1' ? ['Used plain text'] : [] });
    },
  });
  try {
    const end = await h.orch.run();
    assert.equal(end, 'completed');
    assert.equal(h.store.meta.status, 'completed');
    assert.equal(h.store.meta.phase, 'done');
    assert.deepEqual(outcomes(h), ['t1:done', 't2:done']);
    assert.ok(fs.existsSync(path.join(h.ws.wsDir, 'a.txt')) && fs.existsSync(path.join(h.ws.wsDir, 'b.txt')));
    const commits = await h.ws.commitsSinceBase();
    assert.equal(commits.length, 2);
    assert.match(commits[0], /ira\(t2\): make b/);
    const body = (await git(h.ws.wsDir, ['log', '-1', '--format=%B', `--grep=ira(t1)`, '--all'])).stdout;
    assert.match(body, /Assumption: Used plain text/, 'assumptions travel in commit trailers');
    assert.equal(h.board.counts().done, 2);
    assert.ok(!fs.existsSync(h.ws.taskDir('t1')), 'task worktrees cleaned up');
    const morning = fs.readFileSync(h.store.paths.morning, 'utf8');
    assert.match(morning, /Used plain text/);
    assert.match(morning, /ira\(t1\): make a/);
    assert.equal(JSON.parse(fs.readFileSync(h.store.paths.board, 'utf8')).tasks.length, 2, 'board persisted');
    assert.ok(h.store.meta.tokens.output >= 100, 'worker + planner tokens accounted');
    assert.ok(h.plannerPrompts[0].includes('No plan exists yet'));
    assert.match(h.plannerPrompts[1], /no open tasks/i);
  } finally {
    h.cleanup();
  }
});

test('concurrency: disjoint touches run in parallel (K=2); overlapping touches serialize', async () => {
  for (const [touchesB, expectMax] of [[['docs'], 2], [['src/x', 'src/x/deep.ts'], 1]] as const) {
    const h = await makeHarness({
      workers: 2,
      planner: (n, { board, store }) => {
        if (n === 1) {
          store.update({ dod: TEST_PLAN.dod });
          board.add([task('A', { touches: ['src/x'] }), task('B', { touches: [...touchesB] })]);
          return;
        }
        return { declare: 'done' };
      },
      worker: async (t, cwd) => {
        await sleep(60);
        write(cwd, t.id === 't1' ? 'src/x/a.txt' : touchesB[0] === 'docs' ? 'docs/b.txt' : 'src/x/b.txt', 'x');
        return done();
      },
    });
    try {
      assert.equal(await h.orch.run(), 'completed');
      assert.equal(h.maxConcurrent, expectMax, `touches ${JSON.stringify(touchesB)}`);
      assert.equal(h.board.counts().done, 2);
    } finally {
      h.cleanup();
    }
  }
});

test('gate failure retries with the check output as feedback, then succeeds', async () => {
  const h = await makeHarness({
    workers: 1,
    planner: (n, { board, store }) => {
      if (n === 1) {
        store.update({ dod: TEST_PLAN.dod });
        board.add([task('make ok', { check: 'test -f ok.txt' })]);
        return;
      }
      return { declare: 'ok.txt exists' };
    },
    worker: (_t, cwd, { attempt }) => {
      write(cwd, attempt === 1 ? 'wrong.txt' : 'ok.txt', 'x');
      return done(`attempt ${attempt}`);
    },
  });
  try {
    assert.equal(await h.orch.run(), 'completed');
    assert.deepEqual(outcomes(h), ['t1:retry', 't1:done']);
    const second = h.workerPrompts.get('t1')![1];
    assert.match(second, /attempt 2 of 2/);
    assert.match(second, /Check command `test -f ok.txt` exited 1/);
    assert.equal(h.board.get('t1')!.attempts, 2);
    assert.ok(fs.existsSync(path.join(h.ws.attemptsDir, 't1-a1.patch')), 'the rejected attempt was saved as a patch');
    assert.match(fs.readFileSync(path.join(h.ws.attemptsDir, 't1-a1.patch'), 'utf8'), /wrong\.txt/);
  } finally {
    h.cleanup();
  }
});

test('permanent failure: counted, reported to the planner, planner replaces it and completes', async () => {
  const h = await makeHarness({
    workers: 1,
    planner: (n, { board, store }) => {
      if (n === 1) {
        store.update({ dod: TEST_PLAN.dod });
        board.add([task('hard thing')]);
        return;
      }
      if (n === 2) {
        board.add([task('easier thing')]);
        return;
      }
      return { declare: 'did the easier thing' };
    },
    worker: (t, cwd) => {
      if (t.title === 'hard thing') return { status: 'failed', summary: 'could not', assumptions: [], followups: [] };
      write(cwd, 'out.txt', 'x');
      return done();
    },
  });
  try {
    assert.equal(await h.orch.run(), 'completed');
    assert.equal(h.board.get('t1')!.status, 'failed');
    assert.equal(h.board.get('t2')!.status, 'done');
    assert.match(h.plannerPrompts[1], /t1 "hard thing" FAILED permanently/);
    assert.equal(h.store.meta.consecutiveFailures, 0, 'reset by the later success');
    assert.match(fs.readFileSync(h.store.paths.morning, 'utf8'), /Failed tasks \(1\)/);
  } finally {
    h.cleanup();
  }
});

test('out of budget without finish_task: passing work is kept as a partial result (no work lost)', async () => {
  const h = await makeHarness({
    workers: 1,
    planner: (n, { board, store }) => {
      if (n === 1) {
        store.update({ dod: TEST_PLAN.dod });
        board.add([task('long job')]);
        return;
      }
      return { declare: 'kept the partial work' };
    },
    worker: (_t, cwd) => {
      write(cwd, 'partial.txt', 'half');
      return 'no-result';
    },
  });
  try {
    assert.equal(await h.orch.run(), 'completed');
    const t = h.board.get('t1')!;
    assert.equal(t.status, 'done');
    assert.equal(t.result!.status, 'partial');
    assert.match(t.result!.summary, /no-finish.*partial\.txt/s);
    assert.ok(fs.existsSync(path.join(h.ws.wsDir, 'partial.txt')));
    assert.match(h.plannerPrompts[1], /finished \(partial\)/, 'planner is told about the partial result');
  } finally {
    h.cleanup();
  }
});

test('no result and nothing changed: attempt fails; second attempt succeeds', async () => {
  const h = await makeHarness({
    workers: 1,
    planner: (n, { board, store }) => {
      if (n === 1) {
        store.update({ dod: TEST_PLAN.dod });
        board.add([task('lazy job')]);
        return;
      }
      return { declare: 'ok' };
    },
    worker: (_t, cwd, { attempt }) => {
      if (attempt === 1) return 'no-result';
      write(cwd, 'x.txt', 'x');
      return done();
    },
  });
  try {
    assert.equal(await h.orch.run(), 'completed');
    assert.deepEqual(outcomes(h), ['t1:retry', 't1:done']);
    assert.match(h.workerPrompts.get('t1')![1], /No files were changed\. A work task must leave its result in files/, 'the gate explains what was missing');
  } finally {
    h.cleanup();
  }
});

test('merge conflict between concurrent tasks: loser retries on the new base WITHOUT using up an attempt', async () => {
  const calls = new Map<string, number>();
  const h = await makeHarness({
    workers: 2,
    cfg: { maxAttempts: 1 }, // a conflict that consumed the attempt would fail t2 permanently
    planner: (n, { board, store }) => {
      if (n === 1) {
        store.update({ dod: TEST_PLAN.dod });
        board.add([task('edit one'), task('edit two')]); // no touches: scheduler can't see the overlap
        return;
      }
      return { declare: 'both applied' };
    },
    worker: async (t, cwd) => {
      const attempt = (calls.get(t.id) ?? 0) + 1; // t.attempts is not incremented by free retries
      calls.set(t.id, attempt);
      const f = path.join(cwd, 'shared.txt');
      const existing = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '';
      await sleep(t.id === 't1' ? 10 : 80); // t1 merges first
      if (attempt === 1) write(cwd, 'shared.txt', `${existing}${t.id}-line\n`.replace(/^/, existing ? '' : 'base\n'));
      else write(cwd, 'shared.txt', `${existing}${t.id}-line-attempt2\n`);
      return done();
    },
  });
  try {
    assert.equal(await h.orch.run(), 'completed');
    const evs = outcomes(h);
    assert.ok(evs.includes('t2:retry'), `expected a conflict retry, got ${evs}`);
    assert.equal(h.board.counts().done, 2);
    assert.equal(h.board.get('t2')!.attempts, 1, 'the conflicted attempt was not charged');
    const shared = fs.readFileSync(path.join(h.ws.wsDir, 'shared.txt'), 'utf8');
    assert.match(shared, /t1-line/);
    assert.match(shared, /t2-line-attempt2/);
    assert.match(h.workerPrompts.get('t2')![1], /conflicted with work merged in the meantime \(files: shared\.txt\)/);
  } finally {
    h.cleanup();
  }
});

test('server outage: task is requeued WITHOUT consuming an attempt, loop pauses, resumes, completes', async () => {
  let outage = true;
  let waited = 0;
  const h = await makeHarness({
    workers: 1,
    cfg: { maxAttempts: 1 }, // one attempt only: any consumption would mean permanent failure
    serverUp: async () => !outage,
    waitServer: async () => {
      waited++;
      outage = false;
      return true;
    },
    planner: (n, { board, store }) => {
      if (n === 1) {
        store.update({ dod: TEST_PLAN.dod });
        board.add([task('needs model')]);
        return;
      }
      return { declare: 'ok' };
    },
    worker: (_t, cwd) => {
      if (outage) return 'server-error';
      write(cwd, 'x.txt', 'x');
      return done();
    },
  });
  try {
    assert.equal(await h.orch.run(), 'completed');
    assert.equal(waited, 1);
    assert.deepEqual(outcomes(h), ['t1:requeued', 't1:done']);
    assert.equal(h.board.get('t1')!.attempts, 1);
    const types = h.events().map((e) => e.type);
    assert.ok(types.includes('server_down') && types.includes('server_up'));
  } finally {
    h.cleanup();
  }
});

test('server never returns: run stops with a clear reason and still writes MORNING.md', async () => {
  const h = await makeHarness({
    workers: 1,
    serverUp: async () => false,
    waitServer: async () => false,
    planner: (n, { board, store }) => {
      store.update({ dod: TEST_PLAN.dod });
      board.add([task('needs model')]);
    },
    worker: () => 'server-error',
  });
  try {
    assert.equal(await h.orch.run(), 'stopped');
    assert.match(h.store.meta.stopReason!, /model server unreachable/);
    assert.ok(fs.existsSync(h.store.paths.morning));
    assert.equal(h.board.get('t1')!.status, 'pending', 'task preserved for resume');
  } finally {
    h.cleanup();
  }
});

test('graceful stop flag: finishes nothing new, writes MORNING.md, status stopped', async () => {
  const h = await makeHarness({
    workers: 1,
    planner: (n, { board, store }) => {
      store.update({ dod: TEST_PLAN.dod });
      board.add([task('one'), task('two', { deps: ['t1'] })]);
    },
    worker: async (_t, cwd, { agent }) => {
      fs.writeFileSync(h.store.paths.stopFlag, ''); // user runs `ira stop` while t1 is running
      await sleep(30);
      write(cwd, 'one.txt', '1');
      return done();
    },
  });
  try {
    assert.equal(await h.orch.run(), 'stopped');
    assert.equal(h.store.meta.stopReason, 'stopped by user');
    assert.equal(h.board.get('t1')!.status, 'done', 'the running task was allowed to finish');
    assert.equal(h.board.get('t2')!.status, 'pending', 'no new task started');
    assert.match(fs.readFileSync(h.store.paths.morning, 'utf8'), /Stopped early/);
  } finally {
    h.cleanup();
  }
});

test('deadline already reached: nothing starts, run stops cleanly', async () => {
  const h = await makeHarness({ deadlineMs: -1000, planner: () => {}, worker: () => done() });
  try {
    assert.equal(await h.orch.run(), 'stopped');
    assert.equal(h.store.meta.stopReason, 'deadline reached');
    assert.equal(h.plannerCalls, 0);
    assert.ok(fs.existsSync(h.store.paths.morning));
  } finally {
    h.cleanup();
  }
});

test('stalled planner: twice adding nothing and not declaring => stopped, not an infinite loop', async () => {
  const h = await makeHarness({
    planner: (n, { store }) => {
      if (n === 1) store.update({ dod: TEST_PLAN.dod });
    },
    worker: () => done(),
  });
  try {
    assert.equal(await h.orch.run(), 'stopped');
    assert.match(h.store.meta.stopReason!, /stalled: the planner twice took no action/);
    assert.ok(h.plannerCalls <= 3);
  } finally {
    h.cleanup();
  }
});

test('too many consecutive failures triggers a replan, then an early wrap-up', async () => {
  const h = await makeHarness({
    workers: 1,
    cfg: { maxAttempts: 1, failurePolicy: { replanAfter: 2, wrapUpAfter: 4 } },
    planner: (n, { board, store }) => {
      if (n === 1) store.update({ dod: TEST_PLAN.dod });
      board.add([task(`doomed ${n}a`), task(`doomed ${n}b`, { deps: [] })]);
    },
    worker: () => ({ status: 'failed', summary: 'nope', assumptions: [], followups: [] }),
  });
  try {
    assert.equal(await h.orch.run(), 'stopped');
    assert.match(h.store.meta.stopReason!, /4 consecutive failed tasks/);
    assert.ok(h.plannerPrompts.some((p) => /tasks in a row have failed/.test(p)), 'planner was asked to re-plan at 2');
  } finally {
    h.cleanup();
  }
});

test('crash recovery: a task left running by a dead daemon is requeued without losing an attempt', async () => {
  const h = await makeHarness({
    workers: 1,
    seed: (board, store) => {
      store.update({ dod: TEST_PLAN.dod });
      board.add([task('interrupted')]);
      board.start('t1');
    },
    planner: (_n) => ({ declare: 'ok' }),
    worker: (_t, cwd) => {
      write(cwd, 'x.txt', 'x');
      return done();
    },
  });
  try {
    assert.equal(await h.orch.run(), 'completed');
    assert.equal(h.board.get('t1')!.attempts, 1, 'the interrupted attempt was not counted');
    assert.deepEqual(h.events().find((e) => e.type === 'run_start').recovered, ['t1']);
  } finally {
    h.cleanup();
  }
});

test('Board fixture sanity: harness boards use configured maxAttempts', () => {
  const b = new Board(3);
  b.add([{ title: 'a', instructions: 'i', doneWhen: 'd' }]);
  assert.equal(b.get('t1')!.maxAttempts, 3);
});

test('a planner that replaces a task (cancel + add: net zero open tasks) is NOT stalled', async () => {
  const h = await makeHarness({
    workers: 1,
    cfg: { maxAttempts: 1 },
    planner: (n, { board, store }) => {
      if (n === 1) {
        store.update({ dod: TEST_PLAN.dod });
        board.add([task('first try')]);
        return;
      }
      if (n === 2) {
        // t1 failed permanently; plan a replacement. Net open tasks: 0 -> 1, but a second round replaces 1 with 1.
        board.add([task('second try', { deps: ['t1'] })]); // blocked by the failed dep
        return;
      }
      if (n === 3) {
        board.cancel('t2');
        board.add([task('third try')]); // cancel + add: net zero
        return;
      }
      return { declare: 'third try worked' };
    },
    worker: (t, cwd) => {
      if (t.title === 'first try') return { status: 'failed', summary: 'nope', assumptions: [], followups: [] };
      write(cwd, 'out.txt', 'x');
      return done();
    },
  });
  try {
    assert.equal(await h.orch.run(), 'completed', `stopReason: ${h.store.meta.stopReason}`);
    assert.equal(h.board.get('t2')!.status, 'cancelled');
    assert.equal(h.board.get('t3')!.status, 'done');
  } finally {
    h.cleanup();
  }
});

test('planner prompt carries a deterministic workspace snapshot (files + recent commits)', async () => {
  const h = await makeHarness({
    workers: 1,
    planner: (n, { board, store }) => {
      if (n === 1) {
        store.update({ dod: TEST_PLAN.dod });
        board.add([task('make files')]);
        return;
      }
      return { declare: 'ok' };
    },
    worker: (_t, cwd) => {
      write(cwd, 'src/alpha.ts', 'a');
      write(cwd, 'src/beta.ts', 'b');
      return done();
    },
  });
  try {
    await h.orch.run();
    assert.match(h.plannerPrompts[0], /# Workspace \(what already exists on the run branch\)\nFiles on the branch \(2\)/, 'first call sees only OBJECTIVE.md + .gitignore');
    assert.match(h.plannerPrompts[1], /- src\/alpha\.ts\n- src\/beta\.ts/);
    assert.match(h.plannerPrompts[1], /Recent commits:\n[0-9a-f]+ ira\(t1\): make files/);
  } finally {
    h.cleanup();
  }
});
