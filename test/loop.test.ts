import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Board } from '../src/board.js';
import { DEFAULT_CONFIG } from '../src/config.js';
import { finalVerifyWindowMs, splitFinalVerify, wrapUpReserveMs } from '../src/loop.js';
import { git } from '../src/workspace.js';
import { TEST_PLAN, done, makeHarness, passAll, sleep, write, type Harness } from './helpers/harness.js';

const task = (title: string, extra: Record<string, unknown> = {}) => ({ title, instructions: `do ${title}`, doneWhen: `${title} done`, ...extra });
const outcomes = (h: Harness) => h.events().filter((e) => e.type === 'task_end').map((e) => `${e.id}:${e.outcome}`);

test('happy path: plan -> two ordered tasks -> commits on the run branch -> declared complete -> RUN_REPORT.md', async () => {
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
    const report = fs.readFileSync(h.store.paths.report, 'utf8');
    assert.match(report, /Used plain text/);
    assert.match(report, /ira\(t1\): make a/);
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
    assert.match(fs.readFileSync(h.store.paths.report, 'utf8'), /Failed tasks \(1\)/);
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
        board.add([task('edit one', { touches: ['one'] }), task('edit two', { touches: ['two'] })]); // wrongly declared: the scheduler can't see the overlap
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
    // The conflicted attempt was already committed; its work is saved (not empty) and the retry is pointed at it.
    assert.match(h.workerPrompts.get('t2')![1], /previous attempt's (changes are already in this checkout|work is saved at \S*t2-a1\.patch)/);
  } finally {
    h.cleanup();
  }
});

/** t1 and t2 start together; t2 ends once t1 is merged. In a 5-min run there is never time for a retry (timeForFixes). */
async function lateConflict(o: { t1: Record<string, string>; t2: Record<string, string>; touches?: string[]; end?: 'done' | 'partial' | 'no-result'; check?: string; taskCheck?: string; rejected?: boolean; deadlineMs?: number }) {
  const h: Harness = await makeHarness({
    workers: 2,
    deadlineMs: o.deadlineMs ?? 5 * 60_000,
    check: o.check,
    cfg: { maxAttempts: 1 },
    planner: (n, { board, store }) => {
      if (n > 1) return { declare: 'ok' };
      store.update({ dod: TEST_PLAN.dod });
      board.add([task('research', { touches: ['notes/a.md'] }), task('write the report', { touches: o.touches ?? ['REPORT.md'], check: o.taskCheck })]);
    },
    worker: async (t, cwd) => {
      for (const [f, text] of Object.entries(t.id === 't1' ? o.t1 : o.t2)) write(cwd, f, text);
      if (t.id === 't1') return done();
      if (h.workerPrompts.get('t2')!.length > 1) return done('redone', { status: 'failed' }); // a retry must not be needed
      while (h.board.get('t1')!.status !== 'done') await sleep(5);
      return o.end === 'no-result' ? 'no-result' : done('wrote it', { status: o.end ?? 'done' });
    },
    verifier: (t) => (t.id === 't2' && o.rejected ? { pass: false, issues: ['thin'] } : { pass: true }),
  });
  await h.orch.run();
  const read = (f: string) => (fs.existsSync(path.join(h.ws.wsDir, f)) ? fs.readFileSync(path.join(h.ws.wsDir, f), 'utf8') : undefined);
  return { h, read, t2: outcomes(h).filter((x) => x.startsWith('t2')), late: h.events().find((e) => e.type === 'late_conflict'), report: () => fs.readFileSync(h.store.paths.report, 'utf8') };
}

test('a late merge conflict does not cost the report: the writer keeps its declared file, the branch the note, the patch has both', async () => {
  // Run 2026-12-01-2114: a verified REPORT.md, lost to a conflict in a note outside the writer's touches.
  const { h, read, t2, late, report } = await lateConflict({ t1: { 'notes/a.md': 'the researcher' }, t2: { 'REPORT.md': 'the report', 'notes/a.md': 'the writer', 'notes/new.md': 'extra' } });
  try {
    assert.deepEqual(t2, ['t2:done']);
    assert.equal(read('REPORT.md'), 'the report');
    assert.equal(read('notes/a.md'), 'the researcher');
    assert.match(report(), /\*\*Check first\*\* \(below\): 1 merge conflict settled late/);
    assert.equal(report().split("t2's edits to notes/a.md conflicted").length - 1, 1, 'on the front page, not again under follow-ups');
    assert.equal(read('notes/new.md'), 'extra', 'outside its touches, but nothing to conflict with');
    assert.deepEqual([late.id, late.kept, late.dropped], ['t2', [], ['notes/a.md']]);
    assert.match(fs.readFileSync(h.ws.patchPath('t2', 1), 'utf8'), /the report[\s\S]*the writer/);
    assert.equal(h.board.get('t2')!.result!.status, 'done');
    assert.match(report(), /t2's edits to notes\/a\.md conflicted with another task's and were left out; they are in \.ira\/attempts\/t2-a1\.patch/);
    assert.match(fs.readFileSync(h.store.paths.journal, 'utf8'), /t2 conflicted with work already on the branch and there was no time for a retry: left out its edits to notes\/a\.md\. All of it is in attempts\/t2-a1\.patch/);
  } finally {
    h.cleanup();
  }
});

test('a late conflict: accepted work replaces its declared file; unfinished or rejected work does not, but still merges past others', async () => {
  const both = { t1: { 'notes/a.md': 'a', 'REPORT.md': 'strayed here' }, t2: { 'REPORT.md': 'the report' } };
  const accepted = await lateConflict(both);
  try {
    assert.deepEqual(accepted.t2, ['t2:done']);
    assert.equal(accepted.read('REPORT.md'), 'the report');
    assert.deepEqual([accepted.late.kept, accepted.late.dropped], [['REPORT.md'], []]);
    assert.match(accepted.report(), /t2 replaced the version of REPORT\.md another task had merged \(still in the branch's history\)/);
  } finally {
    accepted.h.cleanup();
  }
  for (const o of [{ end: 'partial' as const }, { end: 'no-result' as const }, { rejected: true }]) {
    const no = await lateConflict({ ...both, ...o });
    try {
      assert.equal(no.read('REPORT.md'), 'strayed here', JSON.stringify(o));
      assert.equal(no.t2[0], 't2:retry');
      assert.equal(no.late, undefined);
      assert.match(fs.readFileSync(no.h.ws.patchPath('t2', 1), 'utf8'), /the report/);
    } finally {
      no.h.cleanup();
    }
    const note = await lateConflict({ t1: { 'notes/a.md': 'the researcher' }, t2: { 'REPORT.md': 'as far as it got', 'notes/a.md': 'the writer' }, ...o });
    try {
      assert.deepEqual(note.t2, ['t2:done']);
      assert.equal(note.read('REPORT.md'), 'as far as it got');
      assert.equal(note.read('notes/a.md'), 'the researcher');
      assert.equal(note.h.board.get('t2')!.result!.status, 'partial');
    } finally {
      note.h.cleanup();
    }
  }
});

test('a late conflict is settled only if what is left still passes the check, and only when a retry cannot come', async () => {
  const work = { t1: { 'lib.txt': 'v1' }, t2: { 'uses-v2.txt': 'x', 'lib.txt': 'v2' }, touches: ['uses-v2.txt'], check: '! test -e uses-v2.txt || grep -q v2 lib.txt' };
  const broken = await lateConflict(work);
  try {
    assert.equal(broken.t2[0], 't2:retry');
    assert.equal(broken.read('uses-v2.txt'), undefined, 'without its edit to lib.txt it would break the check');
    assert.equal(broken.read('lib.txt'), 'v1');
    assert.match(fs.readFileSync(broken.h.ws.patchPath('t2', 1), 'utf8'), /v2/);
  } finally {
    broken.h.cleanup();
  }
  const early = await lateConflict({ t1: { 'notes/a.md': 'the researcher' }, t2: { 'REPORT.md': 'the report', 'notes/a.md': 'the writer' }, deadlineMs: 3_600_000 });
  try {
    assert.equal(early.t2[0], 't2:retry', 'with time left the worker merges both versions itself');
    assert.equal(early.late, undefined);
  } finally {
    early.h.cleanup();
  }
});

test('a task the endgame told to finish gets no retry either: its conflict is settled although time is left', async () => {
  const h: Harness = await makeHarness({
    workers: 2,
    cfg: { wrapUp: { reserveMinMs: 300, reserveFraction: 0, workerGraceMs: 150, hardStopMs: 0, finalVerifyMarginMs: 100, endgameMinMs: 3_600_000, endgameFraction: 0, endgameMaxMs: 3_600_000 } },
    planner: (n, { board, store }) => {
      if (n > 1) return { declare: 'ok' };
      store.update({ dod: structuredClone(TEST_PLAN.dod), deliverables: ['REPORT.md'] });
      board.add([task('research a', { touches: ['notes/a.md'] }), task('research b', { touches: ['notes/b.md'] }), task('synthesis', { touches: ['REPORT.md'], deps: ['t1', 't2'] })]);
    },
    worker: async (t, cwd, { agent }) => {
      if (t.id === 't3') return write(cwd, 'REPORT.md', 'report'), done();
      write(cwd, 'notes/shared.md', t.id);
      if (t.id === 't1') return done();
      write(cwd, 'notes/b.md', 'b');
      while (h.board.get('t1')!.status !== 'done') await sleep(5);
      h.endsIn(25 * 60_000); // inside the endgame (0.3 × 85 min), with well over 10 min left
      while (!agent.steers.length) await sleep(5);
      return done('saved what I had', { status: 'partial' });
    },
  });
  try {
    assert.equal(await h.orch.run(), 'completed');
    assert.deepEqual(outcomes(h).filter((x) => x.startsWith('t2')), ['t2:done']);
    assert.equal(fs.readFileSync(path.join(h.ws.wsDir, 'notes/shared.md'), 'utf8'), 't1');
    assert.equal(fs.readFileSync(path.join(h.ws.wsDir, 'notes/b.md'), 'utf8'), 'b');
    assert.deepEqual(h.events().find((e) => e.type === 'late_conflict')?.dropped, ['notes/shared.md']);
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

test('server never returns: run stops with a clear reason and still writes RUN_REPORT.md', async () => {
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
    assert.ok(fs.existsSync(h.store.paths.report));
    assert.equal(h.board.get('t1')!.status, 'pending', 'task preserved for resume');
  } finally {
    h.cleanup();
  }
});

test('graceful stop flag: finishes nothing new, writes RUN_REPORT.md, status stopped', async () => {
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
    assert.match(fs.readFileSync(h.store.paths.report, 'utf8'), /\(ended after \w+, stopped by user/);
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
    assert.ok(fs.existsSync(h.store.paths.report));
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

// ------------------------------------------------------------------------ verifier
const oneTaskPlanner = (extra: Record<string, unknown> = {}) => (n: number, { board, store }: any) => {
  if (n === 1) {
    store.update({ dod: TEST_PLAN.dod });
    board.add([task('build it', { doneWhen: 'out.txt contains the word ready', ...extra })]);
    return;
  }
  return { declare: 'ok' };
};
const writer = (content = 'ready') => (_t: any, cwd: string) => {
  write(cwd, 'out.txt', content);
  return done('wrote out.txt');
};

test('verifier: pass => task accepted; the prompt carries the done-criterion, the worker report and the diff', async () => {
  const h = await makeHarness({ workers: 1, planner: oneTaskPlanner(), worker: writer('ready to ship'), verifier: () => ({ pass: true, concerns: ['naming is odd'] }) });
  try {
    assert.equal(await h.orch.run(), 'completed');
    assert.equal(h.verifierPrompts.length, 1);
    const p = h.verifierPrompts[0];
    assert.match(p, /Done when: out\.txt contains the word ready/);
    assert.match(p, /wrote out\.txt/);
    assert.match(p, /\+ready to ship/, 'the diff is included');
    const ev = h.events().find((e) => e.type === 'verify');
    assert.deepEqual([ev.pass, ev.concerns], [true, ['naming is odd']]);
    assert.equal(h.board.get('t1')!.result!.status, 'done');
  } finally {
    h.cleanup();
  }
});

test('settle: quotes on no page the run read go to the verifier as notes and to a quote_check event', async () => {
  let h: Harness;
  h = await makeHarness({
    workers: 1,
    planner: oneTaskPlanner(),
    worker: (_t, cwd) => {
      // What the run read: one saved page, and a search whose snippet held another quote.
      const p = h.store.paths;
      fs.mkdirSync(p.pages, { recursive: true });
      fs.writeFileSync(path.join(p.pages, 'a.md'), '---\nurl: https://a.example\nstatus: ok\n---\n\nThe compressor warranty is ten years in India.\n');
      fs.mkdirSync(path.join(p.sessions, 'worker-1'), { recursive: true });
      const res = { type: 'message', message: { role: 'toolResult', toolCallId: '1', toolName: 'web_search', isError: false, content: [{ type: 'text', text: '1. Forum - service has become very slow lately' }] } };
      fs.writeFileSync(path.join(p.sessions, 'worker-1', 's.jsonl'), JSON.stringify(res) + '\n');
      write(cwd, 'out.txt', 'ready');
      write(cwd, 'notes/a.md', 'The page: "compressor warranty is ten years". A forum: "service has become very slow". Memory: "the best brand in all of India".');
      write(cwd, 'tool.ts', 'const s = "a string literal of five words";');
      return done('wrote out.txt');
    },
    verifier: () => ({ pass: true }),
  });
  try {
    assert.equal(await h.orch.run(), 'completed');
    const ev = h.events().find((e) => e.type === 'quote_check');
    assert.deepEqual([ev.id, ev.attempt, ev.checked, ev.notFound, ev.snippetOnly], ['t1', 1, 3, 1, 1]);
    assert.deepEqual(ev.notFoundQuotes, [{ quote: 'the best brand in all of India', file: 'notes/a.md' }]);
    const notes = h.verifierPrompts[0].split('# Notes from the automatic checks')[1] ?? '';
    assert.match(notes, /1 of 3 quotes are on no page[^\n]*"the best brand in all of India" \(notes\/a\.md\)/);
    assert.match(notes, /1 quotes are only in search snippets[^\n]*"service has become very slow"/);
    assert.equal(h.board.get('t1')!.result!.status, 'done', 'a note, not a failure');
  } finally {
    h.cleanup();
  }
});

test('a worker sent back for its quotes that never called finish_task again keeps the result it gave', async () => {
  const h = await makeHarness({
    workers: 1,
    planner: oneTaskPlanner(),
    worker: (_t, cwd) => {
      write(cwd, 'out.txt', 'ready');
      return { pending: done('wrote out.txt, quotes unfixed') };
    },
  });
  try {
    assert.equal(await h.orch.run(), 'completed');
    assert.equal(h.board.get('t1')!.result!.summary, 'wrote out.txt, quotes unfixed', 'not "stopped before reporting"');
    assert.equal(h.board.get('t1')!.result!.status, 'done');
    assert.equal(h.events().filter((e) => e.type === 'result_from_pending').length, 1);
  } finally {
    h.cleanup();
  }
});

test('a worker sent back for its quotes whose session then errors is retried, as one that never reported', async () => {
  const h = await makeHarness({
    workers: 1,
    planner: oneTaskPlanner(),
    worker: (_t, cwd, { attempt }) => {
      write(cwd, 'out.txt', 'ready');
      return attempt === 1 ? { pending: done('half-fixed quotes'), error: 'boom' } : done('fixed');
    },
  });
  try {
    assert.equal(await h.orch.run(), 'completed');
    assert.deepEqual(outcomes(h), ['t1:retry', 't1:done']);
    assert.equal(h.board.get('t1')!.result!.summary, 'fixed');
    assert.equal(h.events().filter((e) => e.type === 'result_from_pending').length, 0);
  } finally {
    h.cleanup();
  }
});

test('verifier: rejection on attempt 1 feeds the issues back; attempt 2 passes', async () => {
  let wcalls = 0;
  const h = await makeHarness({
    workers: 1,
    planner: oneTaskPlanner(),
    worker: (_t, cwd) => {
      wcalls++;
      write(cwd, 'out.txt', wcalls === 1 ? 'draft' : 'ready');
      return done();
    },
    verifier: (_t, { call }) => (call === 1 ? { pass: false, issues: ['out.txt does not contain the word ready'] } : { pass: true }),
  });
  try {
    assert.equal(await h.orch.run(), 'completed');
    assert.deepEqual(outcomes(h), ['t1:retry', 't1:done']);
    assert.match(h.workerPrompts.get('t1')![1], /Reviewer: out\.txt does not contain the word ready/);
    assert.ok(fs.existsSync(path.join(h.ws.attemptsDir, 't1-a1.patch')), 'the rejected attempt is saved as a patch');
    assert.equal(fs.readFileSync(path.join(h.ws.wsDir, 'out.txt'), 'utf8'), 'ready');
  } finally {
    h.cleanup();
  }
});

test('verifier: rejection on the LAST attempt keeps check-passing work as partial with the issue recorded (no work lost)', async () => {
  const h = await makeHarness({
    workers: 1,
    cfg: { maxAttempts: 1 },
    planner: (n, ctx) => {
      if (n === 1) return oneTaskPlanner()(n, ctx);
      return { declare: 'accepted with caveats' };
    },
    worker: writer('draft'),
    verifier: () => ({ pass: false, issues: ['does not say ready'] }),
  });
  try {
    assert.equal(await h.orch.run(), 'completed');
    const t = h.board.get('t1')!;
    assert.equal(t.status, 'done');
    assert.equal(t.result!.status, 'partial');
    assert.deepEqual(t.result!.followups, ['Unresolved reviewer issue: does not say ready']);
    assert.ok(fs.existsSync(path.join(h.ws.wsDir, 'out.txt')), 'the work was merged, not discarded');
    assert.match(h.plannerPrompts[1], /Unresolved reviewer issue: does not say ready/, 'the planner hears about it');
    assert.match(fs.readFileSync(h.store.paths.report, 'utf8'), /Unresolved reviewer issue: does not say ready/);
  } finally {
    h.cleanup();
  }
});

test('verifier: no verdict (flaky reviewer) fails open; review-kind tasks and partial results are not verified', async () => {
  const noVerdict = await makeHarness({ workers: 1, planner: oneTaskPlanner(), worker: writer(), verifier: () => 'no-verdict' });
  try {
    assert.equal(await noVerdict.orch.run(), 'completed');
    assert.equal(noVerdict.board.get('t1')!.status, 'done', 'a missing verdict must not block good work');
  } finally {
    noVerdict.cleanup();
  }

  const skipped = await makeHarness({
    workers: 1,
    planner: (n, { board, store }) => {
      if (n === 1) {
        store.update({ dod: TEST_PLAN.dod });
        board.add([task('inspect', { kind: 'review' }), task('half', { touches: ['half.txt'] })]);
        return;
      }
      return { declare: 'ok' };
    },
    worker: (t, cwd) => {
      if (t.title === 'half') {
        write(cwd, 'half.txt', 'x');
        return { status: 'partial', summary: 'got partway', assumptions: [], followups: ['finish it'] };
      }
      return done('nothing to change');
    },
    verifier: () => ({ pass: true }),
  });
  try {
    assert.equal(await skipped.orch.run(), 'completed');
    assert.equal(skipped.verifierPrompts.length, 0, 'neither a review task nor a partial result is sent to the verifier');
  } finally {
    skipped.cleanup();
  }
});

test('verifier: server outage during verification requeues the task without burning its attempt', async () => {
  let outage = false;
  const h = await makeHarness({
    workers: 1,
    cfg: { maxAttempts: 1 },
    serverUp: async () => !outage,
    waitServer: async () => {
      outage = false;
      return true;
    },
    planner: oneTaskPlanner(),
    worker: writer(),
    verifier: (_t, { call }) => {
      if (call === 1) {
        outage = true;
        return 'server-error';
      }
      return { pass: true };
    },
  });
  try {
    assert.equal(await h.orch.run(), 'completed');
    assert.deepEqual(outcomes(h), ['t1:requeued', 't1:done']);
    assert.equal(h.board.get('t1')!.attempts, 1);
  } finally {
    h.cleanup();
  }
});

// ------------------------------------------------------------------ wrap-up of in-flight work
const WRAP_CFG = { wrapUp: { reserveMinMs: 600, reserveFraction: 0, workerGraceMs: 150, hardStopMs: 0, finalVerifyMarginMs: 100 } };

// For tests whose worker brings the deadline close (h.endsIn): a reserve wide enough for git on a starved machine. Nothing
// waits it out; the run ends when its work does.
const WIDE_RESERVE_MS = 15_000;
const WIDE_WRAP_CFG = { wrapUp: { ...WRAP_CFG.wrapUp, reserveMinMs: WIDE_RESERVE_MS, finalVerifyFraction: 0, finalVerifyMinMs: 10_000, finalVerifyMaxMs: 10_000 } };

test('deadline reserve: a worker still running is steered to finish, its work is kept, and final verification still gets its time', async () => {
  const h: Harness = await makeHarness({
    workers: 1,
    cfg: { wrapUp: { ...WIDE_WRAP_CFG.wrapUp, workerGraceMs: 4000 } },
    planner: (n, { board, store }) => {
      if (n === 1) {
        store.update({ dod: structuredClone(TEST_PLAN.dod) }); // a copy: final verification mutates it
        board.add([task('long job')]);
      }
    },
    worker: async (_t, cwd, { agent }) => {
      write(cwd, 'out.txt', 'half done');
      h.endsIn(WIDE_RESERVE_MS + 50);
      while (!agent.steers.length && !agent.aborted) await sleep(5); // keeps working until told the run is ending
      if (!agent.steers.length) return 'no-result' as const; // cut off without ever being told
      return done('wrapped up when told', { status: 'partial', followups: ['finish the rest'] });
    },
    finalVerifier: passAll,
  });
  try {
    assert.equal(await h.orch.run(), 'stopped');
    assert.equal(h.store.meta.stopReason, 'deadline reached');
    assert.ok(h.store.msUntilDeadline() > 0, 'the run ended by its deadline instead of waiting for the worker');
    assert.equal(h.board.get('t1')!.status, 'done', 'the partial work was committed, not lost');
    assert.equal(h.board.get('t1')!.result!.summary, 'wrapped up when told', 'steered, not cut off');
    assert.equal(h.board.get('t1')!.result!.status, 'partial');
    assert.ok(h.events().some((e) => e.type === 'wrap_up_started' && e.running?.includes('t1')));
    assert.equal(h.finalPrompts.length, 1, 'final verification ran inside the reserve');
    assert.equal(h.store.meta.dod[0].status, 'pass');
  } finally {
    h.cleanup();
  }
});

test('deadline reserve: a worker that ignores the steer is cut off after the grace period and what it wrote is kept', async () => {
  const h: Harness = await makeHarness({
    workers: 1,
    cfg: WIDE_WRAP_CFG,
    planner: (n, { board, store }) => {
      if (n === 1) {
        store.update({ dod: structuredClone(TEST_PLAN.dod) }); // a copy: final verification mutates it
        board.add([task('stubborn job')]);
      }
    },
    worker: async (_t, cwd, { agent }) => {
      write(cwd, 'out.txt', 'work in progress');
      h.endsIn(WIDE_RESERVE_MS + 50);
      while (!agent.aborted) await sleep(5); // never reacts to the steer
      return 'no-result' as const;
    },
    finalVerifier: passAll,
  });
  try {
    assert.equal(await h.orch.run(), 'stopped');
    const t = h.board.get('t1')!;
    assert.equal(t.status, 'done');
    assert.equal(t.result!.status, 'partial');
    assert.match(t.result!.summary, /Stopped \(wrapup\)/);
    assert.equal(h.finalPrompts.length, 1);
  } finally {
    h.cleanup();
  }
});

// ------------------------------------------------------------------ endgame and retries
test('endgame: a missing deliverable gets the last stretch: its writer stops waiting, other workers are told to finish, nothing else starts', async () => {
  const notes: Record<string, string> = { 'research a': 'notes/a.md', 'research b': 'notes/b.md', 'more research': 'notes/c.md' };
  const h: Harness = await makeHarness({
    workers: 2,
    deadlineMs: 3000,
    cfg: { wrapUp: { reserveMinMs: 300, reserveFraction: 0, workerGraceMs: 150, hardStopMs: 0, finalVerifyMarginMs: 100, endgameMinMs: 900, endgameFraction: 0, endgameMaxMs: 60_000 } },
    planner: (n, { board, store }) => {
      if (n === 1) {
        store.update({ dod: structuredClone(TEST_PLAN.dod), deliverables: ['REPORT.md — the final report', 'OBJECTIVE.md (already exists)'] });
        board.add([
          task('research a', { touches: ['notes/a.md'] }),
          task('research b', { touches: ['notes/b.md'] }),
          task('synthesis', { touches: ['REPORT.md'], deps: ['t1', 't2'] }),
          task('more research', { touches: ['notes/c.md'] }),
        ]);
        return;
      }
      if (fs.existsSync(path.join(h.ws.wsDir, 'REPORT.md'))) {
        if (board.get('t4')!.status === 'pending') board.cancel('t4');
        return { declare: 'report written' };
      }
    },
    worker: async (t, cwd, { agent }) => {
      if (t.title === 'synthesis') {
        const used = ['notes/a.md', 'notes/b.md'].filter((f) => fs.existsSync(path.join(cwd, f)));
        write(cwd, 'REPORT.md', `# Report\nbuilt from: ${used.join(', ')}\n`);
        return done('wrote the report');
      }
      write(cwd, notes[t.title], 'findings so far'); // saves as it goes
      for (let i = 0; i < 2000 && !agent.steers.length; i++) await sleep(5); // would keep researching
      return done('saved what I had', { status: 'partial' });
    },
  });
  try {
    await h.orch.run();
    const ev = h.events();
    assert.deepEqual(ev.find((e) => e.type === 'endgame')?.missing, ['REPORT.md'], 'OBJECTIVE.md exists, REPORT.md does not');
    assert.deepEqual(ev.find((e) => e.type === 'endgame_relaxed')?.dropped, ['t1', 't2']);
    assert.deepEqual(ev.filter((e) => e.type === 'endgame_steer').map((e) => e.id).sort(), ['t1', 't2']);
    assert.match(h.workerPrompts.get('t3')![0], /Note from IRA: the run is nearly out of time/);
    const report = fs.readFileSync(path.join(h.ws.wsDir, 'REPORT.md'), 'utf8');
    assert.match(report, /built from: notes\/[ab]\.md/, 'the steered research was merged first and fed the synthesis');
    const starts = ev.filter((e) => e.type === 'task_start').map((e) => e.id);
    assert.ok(!starts.includes('t4') || starts.indexOf('t4') > starts.indexOf('t3'), `t4 must not start before the deliverable writer: ${starts}`);
    assert.equal(h.board.get('t3')!.status, 'done');
    assert.match(fs.readFileSync(h.store.paths.journal, 'utf8'), /Endgame: .* REPORT\.md not written yet/);
  } finally {
    h.cleanup();
  }
});

test('endgame with no task that writes the missing deliverable: the planner is asked for exactly that', async () => {
  const h: Harness = await makeHarness({
    workers: 1,
    cfg: { wrapUp: { reserveMinMs: 300, reserveFraction: 0, workerGraceMs: 100, hardStopMs: 0, finalVerifyMarginMs: 100, endgameMinMs: 60_000, endgameFraction: 0, endgameMaxMs: 60_000 } },
    planner: (n, { board, store, prompt }) => {
      if (n === 1) {
        store.update({ dod: structuredClone(TEST_PLAN.dod), deliverables: ['REPORT.md'] });
        board.add([task('notes', { touches: ['notes/a.md'] })]);
        return;
      }
      if (/ENDGAME/.test(prompt) && !board.all().some((t) => t.title === 'write report')) board.add([task('write report', { touches: ['REPORT.md'] })]);
      else if (fs.existsSync(path.join(h.ws.wsDir, 'REPORT.md'))) return { declare: 'done' };
    },
    worker: async (t, cwd, { agent }) => {
      write(cwd, t.title === 'notes' ? 'notes/a.md' : 'REPORT.md', 'x');
      if (t.title === 'notes') {
        h.endsIn(20_000); // the endgame (the last 60 s of work time) begins while this task is still researching
        while (!h.board.all().some((x) => x.title === 'write report') && !agent.aborted) await sleep(5);
      }
      return done();
    },
  });
  try {
    assert.equal(await h.orch.run(), 'completed');
    const endgamePrompt = h.plannerPrompts.find((p) => /ENDGAME/.test(p));
    assert.ok(endgamePrompt, 'the planner got the endgame reason');
    assert.match(endgamePrompt!, /these deliverables do not exist yet: REPORT\.md/);
    assert.match(h.plannerPrompts[1], /Deliverables not written yet: REPORT\.md/, 'the budget section names missing deliverables');
    assert.ok(fs.existsSync(path.join(h.ws.wsDir, 'REPORT.md')));
  } finally {
    h.cleanup();
  }
});

test('a retry continues from the previous attempt: its patch is applied and the worker is told so', async () => {
  const seen: string[] = [];
  const h = await makeHarness({
    workers: 1,
    planner: (n, { board, store }) => {
      if (n === 1) {
        store.update({ dod: TEST_PLAN.dod });
        board.add([task('notes', { touches: ['notes.md'] })]);
        return;
      }
      return { declare: 'done' };
    },
    worker: (_t, cwd, { attempt }) => {
      const f = path.join(cwd, 'notes.md');
      seen.push(fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '(none)');
      fs.writeFileSync(f, attempt === 1 ? 'part one\n' : `${fs.readFileSync(f, 'utf8')}part two\n`);
      return done();
    },
    verifier: (_t, { call }) => (call === 1 ? { pass: false, issues: ['part two is missing'] } : { pass: true }),
  });
  try {
    assert.equal(await h.orch.run(), 'completed');
    assert.deepEqual(seen, ['(none)', 'part one\n'], 'attempt 2 started from attempt 1\'s file');
    assert.match(h.workerPrompts.get('t1')![1], /previous attempt's changes are already in this checkout/);
    assert.equal(fs.readFileSync(path.join(h.ws.wsDir, 'notes.md'), 'utf8'), 'part one\npart two\n');
    assert.ok(h.events().some((e) => e.type === 'carry_forward' && e.applied === true));
  } finally {
    h.cleanup();
  }
});

test('a carried patch that no longer applies leaves a clean checkout and points the worker at the patch', async () => {
  const h = await makeHarness({
    workers: 1,
    planner: (n, { board, store }) => {
      if (n === 1) {
        store.update({ dod: TEST_PLAN.dod });
        board.add([task('edit shared', { touches: ['shared.txt'] })]);
        return;
      }
      return { declare: 'done' };
    },
    worker: async (_t, cwd, { attempt }) => {
      if (attempt === 1) {
        write(cwd, 'shared.txt', 'mine\n');
        // meanwhile someone else lands a different shared.txt on the run branch
        write(h.ws.wsDir, 'shared.txt', 'theirs\n');
        await git(h.ws.wsDir, ['add', '-A']);
        await git(h.ws.wsDir, ['commit', '-q', '-m', 'other work']);
        return done();
      }
      assert.equal(fs.readFileSync(path.join(cwd, 'shared.txt'), 'utf8'), 'theirs\n', 'clean checkout of the new branch head');
      write(cwd, 'shared.txt', 'theirs\nmine\n');
      return done();
    },
    verifier: (_t, { call }) => (call === 1 ? { pass: false, issues: ['redo'] } : { pass: true }),
  });
  try {
    assert.equal(await h.orch.run(), 'completed');
    assert.match(h.workerPrompts.get('t1')![1], /saved at .*t1-a1\.patch but no longer applies cleanly/);
    assert.ok(h.events().some((e) => e.type === 'carry_forward' && e.applied === false));
  } finally {
    h.cleanup();
  }
});

test('late in the run a verifier rejection keeps the work as partial instead of retrying', async () => {
  const h = await makeHarness({
    workers: 1,
    deadlineMs: 5 * 60_000, // less than reserve + 10 min: no time for a retry
    planner: (n, { board, store }) => {
      if (n === 1) {
        store.update({ dod: TEST_PLAN.dod });
        board.add([task('report', { touches: ['REPORT.md'] })]);
        return;
      }
      return { declare: 'done' };
    },
    worker: (_t, cwd) => {
      write(cwd, 'REPORT.md', 'draft');
      return done();
    },
    verifier: () => ({ pass: false, issues: ['section 3 is thin'] }),
  });
  try {
    await h.orch.run();
    const t = h.board.get('t1')!;
    assert.equal(t.attempts, 1);
    assert.equal(t.status, 'done');
    assert.equal(t.result!.status, 'partial');
    assert.ok(t.result!.followups.some((f) => /section 3 is thin/.test(f)));
    assert.ok(fs.existsSync(path.join(h.ws.wsDir, 'REPORT.md')));
  } finally {
    h.cleanup();
  }
});

test('a planner that rightly takes no action while work is running is NOT a stall', async () => {
  // The live run was stopped as "stalled" with one task running and nine queued.
  const h = await makeHarness({
    workers: 3,
    planner: (n, { board, store }) => {
      if (n === 1) {
        store.update({ dod: TEST_PLAN.dod });
        board.add([task('quick', { touches: ['a'] }), task('medium', { touches: ['b'] }), task('slow', { touches: ['c'] })]);
        return;
      }
      if (board.byStatus('pending').length + board.running().length === 0) return { declare: 'all three done' };
      // otherwise: nothing to add, the board is fine
    },
    worker: async (t, cwd) => {
      await sleep(t.title === 'quick' ? 20 : t.title === 'medium' ? 150 : 600);
      write(cwd, `${t.title}.txt`, 'x');
      return done(t.title, { followups: t.title === 'slow' ? [] : [`polish ${t.title}`] });
    },
  });
  try {
    assert.equal(await h.orch.run(), 'completed');
    const empty = h.events().filter((e) => e.type === 'planner_end' && e.actions === 0).length;
    assert.ok(empty >= 2, `the planner took no action at least twice while "slow" ran (got ${empty})`);
    assert.deepEqual(outcomes(h).sort(), ['t1:done', 't2:done', 't3:done']);
  } finally {
    h.cleanup();
  }
});

test('replay: a run-alone research task is not starved by follow-ups, so the deliverable that depends on it gets written', async () => {
  const h = await makeHarness({
    workers: 3,
    planner: (n, { board, store }) => {
      if (n === 1) {
        store.update({ dod: TEST_PLAN.dod, deliverables: ['REVIEW.md — the review'] });
        board.add([
          task('extract', { touches: ['PLAN_SUMMARY.md'] }),
          task('quick', { touches: ['q.txt'] }),
          task('research'), // no touches: runs alone (the planner left them off in the live run)
          task('synth', { deps: ['t3'], touches: ['REVIEW.md'] }),
        ]);
        return;
      }
      if (n === 2) {
        board.add([task('follow-up', { touches: ['notes/f.md'] })]); // small, touched, added while "research" waits
        return;
      }
      if (board.byStatus('pending').length + board.running().length === 0) return { declare: 'REVIEW.md written' };
    },
    worker: async (t, cwd) => {
      const ms: Record<string, number> = { extract: 200, quick: 10, research: 50, synth: 10, 'follow-up': 10 };
      await sleep(ms[t.title] ?? 10);
      const file: Record<string, string> = { extract: 'PLAN_SUMMARY.md', quick: 'q.txt', research: 'notes/r.md', synth: 'REVIEW.md', 'follow-up': 'notes/f.md' };
      write(cwd, file[t.title], t.title);
      return done(t.title, { followups: t.title === 'quick' ? ['look closer'] : [] });
    },
  });
  try {
    assert.equal(await h.orch.run(), 'completed');
    const starts = h.events().filter((e) => e.type === 'task_start').map((e) => e.title);
    assert.ok(starts.indexOf('research') < starts.indexOf('follow-up'), `research must start before the younger follow-up: ${starts.join(', ')}`);
    assert.ok(fs.existsSync(path.join(h.ws.wsDir, 'REVIEW.md')));
    assert.doesNotMatch(h.store.meta.stopReason ?? '', /stalled/);
    assert.match(fs.readFileSync(h.store.paths.report, 'utf8'), /- ✅ `REVIEW\.md — the review`/);
  } finally {
    h.cleanup();
  }
});

test('every session is recorded with its role when it is created (ira stats reads roles from events, not folder names)', async () => {
  const h = await makeHarness({
    workers: 1,
    planner: (n, { board, store }) => {
      if (n === 1) {
        store.update({ dod: TEST_PLAN.dod, deliverables: ['out.txt'] });
        board.add([task('make out')]);
        return;
      }
      return { declare: 'out.txt exists' };
    },
    worker: (_t, cwd) => {
      write(cwd, 'out.txt', 'ready\n');
      return done('wrote out.txt');
    },
    verifier: () => ({ pass: true }),
    finalVerifier: passAll,
    redTeam: () => [],
  });
  try {
    assert.equal(await h.orch.run(), 'completed');
    const sessions = h.events().filter((e) => e.type === 'session');
    assert.deepEqual([...new Set(sessions.map((e) => e.role))].sort(), ['finalverify', 'planner', 'redteam', 'verifier', 'worker']);
    assert.ok(sessions.every((e) => typeof e.file === 'string' && e.file.length > 0), 'every event names its session file');
    const worker = sessions.find((e) => e.role === 'worker');
    assert.deepEqual([worker.id, worker.attempt], ['t1', 1]);
    const verifier = sessions.find((e) => e.role === 'verifier');
    assert.deepEqual([verifier.id, verifier.attempt], ['t1', 1], 'the verifier is tied to the attempt it reviewed');
    assert.equal(sessions.find((e) => e.role === 'planner').id, undefined);
  } finally {
    h.cleanup();
  }
});

test('final-verify window scales with the run (clamp 4%, 11–30 min) and the reserve grows to hold the drain + window + margin, capped at 25%', () => {
  const cfg = structuredClone(DEFAULT_CONFIG);
  const min = (ms: number) => Math.round(ms / 6_000) / 10; // minutes, to 0.1
  const rows: Array<[hours: number, window: number, reserve: number]> = [
    [1, 11, 15], // reserve wants drain 10 (3+3 workers, 1+3 verifiers) + 11 + 2 = 23 min, capped at 25% of 1 h
    [2, 11, 23],
    [4, 11, 23],
    [8, 19.2, 31.2],
    [12, 28.8, 40.8],
    [24, 30, 72], // 5% of the run is already more than enough
  ];
  for (const [hours, window, reserve] of rows) {
    assert.equal(min(finalVerifyWindowMs(cfg, hours * 3_600_000)), window, `${hours} h window`);
    assert.equal(min(wrapUpReserveMs(cfg, hours * 3_600_000)), reserve, `${hours} h reserve`);
  }
  const off = structuredClone(DEFAULT_CONFIG);
  off.finalVerify.enabled = false;
  assert.equal(min(wrapUpReserveMs(off, 2 * 3_600_000)), 15, 'without final verification the reserve holds no time for it');
  const noVerifier = structuredClone(DEFAULT_CONFIG);
  noVerifier.verifier.enabled = false;
  assert.equal(min(wrapUpReserveMs(noVerifier, 2 * 3_600_000)), 19, 'without task verifiers the drain is only the workers’ 3 + 3 min');
});

test('splitFinalVerify: the hard timeout comes after the budget, leaving the graceful stop to deliver the verdict', () => {
  const m = 60_000;
  assert.deepEqual(splitFinalVerify(19 * m, 3 * m), { budgetMs: 16 * m, hardMs: 19 * m }, '8 h run: 16 min checking + 3 min to deliver');
  assert.deepEqual(splitFinalVerify(11 * m, 3 * m), { budgetMs: 8 * m, hardMs: 11 * m }, '2–4 h run: 8 min checking, as before, + 3 min');
  assert.deepEqual(splitFinalVerify(4 * m, 3 * m), { budgetMs: m, hardMs: 4 * m }, 'a short window keeps the full graceful stop; checking gets the rest');
  assert.equal(splitFinalVerify(3 * m, 3 * m), undefined, 'no room to check and still stop gracefully: skip');
  assert.equal(splitFinalVerify(Number.NaN, 3 * m), undefined);
  for (let w = 0; w <= 30 * m; w += 15_000) {
    const t = splitFinalVerify(w, 3 * m);
    if (t) assert.ok(t.budgetMs > 0 && t.budgetMs < t.hardMs && t.hardMs <= w, `window ${w} ms: ${JSON.stringify(t)}`);
  }
});

test('endgame: a writer stranded behind a failed writer does not count, so the planner is asked for a new one instead of a stall', async () => {
  const h: Harness = await makeHarness({
    workers: 1,
    deadlineMs: 3000,
    cfg: { maxAttempts: 1, wrapUp: { reserveMinMs: 300, reserveFraction: 0, workerGraceMs: 100, hardStopMs: 0, finalVerifyMarginMs: 100, endgameMinMs: 60_000, endgameFraction: 0, endgameMaxMs: 60_000 } }, // endgame: last 900 ms of work time
    planner: (n, { board, store, prompt }) => {
      if (n === 1) {
        store.update({ dod: structuredClone(TEST_PLAN.dod), deliverables: ['REPORT.md'] });
        board.add([task('synth', { touches: ['REPORT.md'] })]);
        board.add([task('qa', { touches: ['REPORT.md'], deps: ['t1'] })]); // run E's t7: a review that may fix REPORT.md
        return;
      }
      if (fs.existsSync(path.join(h.ws.wsDir, 'REPORT.md'))) return { declare: 'done' };
      if (/ENDGAME/.test(prompt) && !board.all().some((t) => t.title === 'write report again')) board.add([task('write report again', { touches: ['REPORT.md'] })]);
    },
    worker: async (t, cwd) => {
      if (t.title === 'synth') {
        await sleep(1900); // into the endgame, then fails like E's lost write: no file
        return done('wrote nothing');
      }
      write(cwd, 'REPORT.md', 'the report');
      return done();
    },
  });
  try {
    await h.orch.run();
    assert.doesNotMatch(String(h.store.meta.stopReason ?? ''), /stalled/, 'not a stall while time was left');
    assert.ok(h.plannerPrompts.some((p) => /ENDGAME/.test(p)), 'the planner was asked for a writer');
    assert.equal(h.board.get('t1')!.status, 'failed');
    assert.ok(fs.existsSync(path.join(h.ws.wsDir, 'REPORT.md')), 'the new writer delivered the report');
  } finally {
    h.cleanup();
  }
});

test('a context overflow is retried with feedback that names the cause, not a bare "try again"', async () => {
  const h = await makeHarness({
    workers: 1,
    planner: (n, { board, store }) => {
      if (n === 1) {
        store.update({ dod: TEST_PLAN.dod });
        board.add([task('research', { touches: ['notes.md'] })]);
        return;
      }
      return { declare: 'done' };
    },
    worker: (_t, cwd, { attempt }) => {
      if (attempt === 1) return 'context-overflow'; // run D's t14: a 3.2 MB web_fetch filled the context
      write(cwd, 'notes.md', 'findings');
      return done();
    },
  });
  try {
    assert.equal(await h.orch.run(), 'completed');
    const retry = h.workerPrompts.get('t1')![1];
    assert.match(retry, /outgrew the model's context window/);
    assert.match(retry, /do not fetch raw data files/);
    assert.doesNotMatch(retry, /Try again\./);
  } finally {
    h.cleanup();
  }
});

test('endgame: a writer behind a failed NON-writer is relaxed and starts (it is not counted as stranded)', async () => {
  const h: Harness = await makeHarness({
    workers: 1,
    deadlineMs: 4000,
    // reserve 300 ms, endgame = the last 1200 ms of work time: it begins at ~2.5 s
    cfg: { maxAttempts: 1, wrapUp: { reserveMinMs: 300, reserveFraction: 0, workerGraceMs: 100, hardStopMs: 0, finalVerifyMarginMs: 100, endgameMinMs: 60_000, endgameFraction: 0, endgameMaxMs: 60_000 } },
    planner: async (n, { board, store, prompt }) => {
      if (n === 1) {
        store.update({ dod: structuredClone(TEST_PLAN.dod), deliverables: ['REPORT.md'] });
        board.add([task('research', { touches: ['notes.md'] })]);
        board.add([task('write report', { touches: ['REPORT.md'], deps: ['t1'] })]);
        return;
      }
      if (fs.existsSync(path.join(h.ws.wsDir, 'REPORT.md'))) return { declare: 'done' };
      if (/blocked by failed dependencies/.test(prompt)) await sleep(800); // still thinking when the endgame begins
    },
    worker: async (t, cwd) => {
      if (t.title === 'research') {
        await sleep(1950); // fails for good BEFORE the endgame: the writer is left behind a failed non-writer
        return done('nothing');
      }
      write(cwd, 'REPORT.md', 'the report');
      return done();
    },
  });
  try {
    await h.orch.run();
    assert.equal(h.board.get('t1')!.status, 'failed');
    assert.ok(h.events().some((e) => e.type === 'endgame_relaxed' && e.id === 't2'), 'the failed research dependency was dropped');
    assert.equal(h.board.get('t2')!.status, 'done', 'the writer started and delivered');
    assert.ok(fs.existsSync(path.join(h.ws.wsDir, 'REPORT.md')));
  } finally {
    h.cleanup();
  }
});

test('a session error on the LAST attempt keeps work that passes the gate as partial (before it, the task retries)', async () => {
  const h = await makeHarness({
    workers: 1,
    cfg: { maxAttempts: 2 },
    planner: (n, { board, store }) => {
      if (n === 1) {
        store.update({ dod: TEST_PLAN.dod });
        board.add([task('research', { touches: ['notes.md'] })]);
        return;
      }
      return { declare: 'done' };
    },
    worker: (_t, cwd, { attempt }) => {
      write(cwd, 'notes.md', `findings from attempt ${attempt}`);
      return 'context-overflow'; // both attempts overflow, like run D's t14
    },
  });
  try {
    assert.equal(await h.orch.run(), 'completed');
    const t = h.board.get('t1')!;
    assert.equal(t.attempts, 2, 'the first error retried');
    assert.equal(t.status, 'done');
    assert.equal(t.result!.status, 'partial', 'the last attempt kept its work');
    assert.match(fs.readFileSync(path.join(h.ws.wsDir, 'notes.md'), 'utf8'), /findings/);
  } finally {
    h.cleanup();
  }
});

const dod2 = () => [
  { id: 'd1', text: 'out.txt exists', status: 'unknown' as const },
  { id: 'd2', text: 'out.txt says ready', status: 'unknown' as const },
];
test('after a reopen, wrap-up verifies again: the report must not keep the reopened round’s verdicts', async () => {
  const h = await makeHarness({
    workers: 1,
    planner: (n, { board, store, prompt }) => {
      if (n === 1) {
        store.update({ dod: dod2() });
        board.add([task('make out', { touches: ['out.txt'] })]);
        return;
      }
      if (/FINAL VERIFICATION FAILED/.test(prompt)) return void board.add([task('fix d2', { touches: ['fixed.txt'] })]);
      if (!board.all().some((t) => t.title === 'fix d2')) return { declare: 'done' };
      // after the fix: never declares again, so the run ends as stalled and wrap-up has to verify the fixed branch
    },
    worker: (t, cwd) => {
      write(cwd, t.title === 'fix d2' ? 'fixed.txt' : 'out.txt', 'ready');
      return done();
    },
    finalVerifier: (c) =>
      c.call === 1 ? { items: [{ id: 'd1', status: 'pass', evidence: 'exists' }, { id: 'd2', status: 'fail', evidence: 'not ready yet' }] } : { items: [{ id: 'd1', status: 'pass', evidence: 'ok' }, { id: 'd2', status: 'pass', evidence: 'fixed' }] },
  });
  try {
    assert.equal(await h.orch.run(), 'stopped');
    assert.match(String(h.store.meta.stopReason), /stalled/);
    assert.equal(h.finalPrompts.length, 2, 'wrap-up verified the fixed branch');
    assert.match(h.finalPrompts[1], /\(no claim: verifying at wrap-up\)/);
    assert.deepEqual(h.store.meta.dod.map((d) => d.status), ['pass', 'pass'], 'not round 1\'s fail');
  } finally {
    h.cleanup();
  }
});

test('endgame: a review task touching the missing deliverable is not its writer, so the planner is asked for one', async () => {
  const h: Harness = await makeHarness({
    workers: 1,
    deadlineMs: 4000,
    cfg: { maxAttempts: 1, wrapUp: { reserveMinMs: 300, reserveFraction: 0, workerGraceMs: 100, hardStopMs: 0, finalVerifyMarginMs: 100, endgameMinMs: 60_000, endgameFraction: 0, endgameMaxMs: 60_000 } }, // endgame from ~2.5 s
    planner: (n, { board, store, prompt }) => {
      if (n === 1) {
        store.update({ dod: structuredClone(TEST_PLAN.dod), deliverables: ['REPORT.md'] });
        board.add([task('synth', { touches: ['REPORT.md'] }), task('qa', { kind: 'review', touches: ['REPORT.md'] })]);
        return;
      }
      if (fs.existsSync(path.join(h.ws.wsDir, 'REPORT.md'))) return { declare: 'done' };
      if (/ENDGAME/.test(prompt) && !board.all().some((t) => t.title === 'write report again')) board.add([task('write report again', { touches: ['REPORT.md'] })]);
    },
    worker: async (t, cwd) => {
      if (t.title === 'synth') {
        await sleep(2550); // fails for good inside the endgame
        return done('nothing');
      }
      if (t.title === 'qa') {
        await sleep(1500); // a long review: as "the writer" it would hold the only slot past the deadline
        return done('reviewed');
      }
      write(cwd, 'REPORT.md', 'the report');
      return done();
    },
  });
  try {
    await h.orch.run();
    assert.ok(h.plannerPrompts.some((p) => /ENDGAME/.test(p)), 'the planner was asked for a writer');
    assert.ok(fs.existsSync(path.join(h.ws.wsDir, 'REPORT.md')), 'the new writer delivered the report');
    const starts = h.events().filter((e) => e.type === 'task_start').map((e) => e.id);
    assert.ok(starts.indexOf('t3') < starts.indexOf('t2') || !starts.includes('t2'), `the review did not take the slot before the writer: ${starts}`);
  } finally {
    h.cleanup();
  }
});

test('endgame: a steered non-writer’s verifier is stopped too, so the writer gets the slot', async () => {
  const h: Harness = await makeHarness({
    workers: 1,
    deadlineMs: 4000,
    cfg: { wrapUp: { reserveMinMs: 300, reserveFraction: 0, workerGraceMs: 100, verifierGraceMs: 100, hardStopMs: 0, finalVerifyMarginMs: 100, endgameMinMs: 60_000, endgameFraction: 0, endgameMaxMs: 60_000 } }, // endgame from ~2.5 s
    planner: (n, { board, store }) => {
      if (n === 1) {
        store.update({ dod: structuredClone(TEST_PLAN.dod), deliverables: ['REPORT.md'] });
        board.add([task('research', { touches: ['notes.md'] }), task('synth', { touches: ['REPORT.md'], deps: ['t1'] })]);
        return;
      }
      if (fs.existsSync(path.join(h.ws.wsDir, 'REPORT.md'))) return { declare: 'done' };
    },
    worker: async (t, cwd, { agent }) => {
      if (t.title === 'research') {
        for (let i = 0; i < 1000 && !agent.steers.length; i++) await sleep(5); // researches until the endgame steers it
        write(cwd, 'notes.md', 'findings');
        return done();
      }
      write(cwd, 'REPORT.md', 'the report');
      return done();
    },
    verifier: async (_t, { agent }) => {
      await agent.idle(5000); // a long review: past the deadline unless it is stopped
      return { pass: true };
    },
  });
  try {
    await h.orch.run();
    assert.ok(h.events().some((e) => e.type === 'endgame_steer' && e.id === 't1'));
    assert.ok(fs.existsSync(path.join(h.ws.wsDir, 'REPORT.md')), 'the writer ran before the deadline');
  } finally {
    h.cleanup();
  }
});

test('server pause: `ira stop` during it ends the run promptly, not after the pause limit', async () => {
  let waits = 0;
  const h = await makeHarness({
    workers: 1,
    serverUp: async () => false,
    waitServer: async (signal) => {
      waits++;
      for (let i = 0; i < 1000 && !signal.aborted; i++) await sleep(5); // the server stays down for 5 s
      return false;
    },
    planner: (n, { board, store }) => {
      store.update({ dod: TEST_PLAN.dod });
      board.add([task('needs model')]);
    },
    worker: () => 'server-error',
  });
  try {
    const t0 = Date.now();
    setTimeout(() => fs.writeFileSync(h.store.paths.stopFlag, ''), 400);
    assert.equal(await h.orch.run(), 'stopped');
    assert.ok(Date.now() - t0 < 3000, `ended after ${Date.now() - t0} ms`);
    assert.equal(h.store.meta.stopReason, 'stopped by user');
    assert.equal(waits, 1);
    assert.equal(h.board.get('t1')!.status, 'pending', 'task preserved for resume');
  } finally {
    h.cleanup();
  }
});

test('server pause: by default the run waits out an outage (the old 30-min limit ended runs with hours left); a short pauseMaxMs gives up', async () => {
  for (const pauseMaxMs of [undefined, 100]) {
    const back = Date.now() + 600;
    let calls = 0;
    const h = await makeHarness({
      workers: 1,
      cfg: { server: { ...(pauseMaxMs ? { pauseMaxMs } : {}), pollMs: 20 } },
      serverUp: async () => Date.now() > back,
      planner: (n, { board, store }) => {
        if (n === 1) {
          store.update({ dod: TEST_PLAN.dod });
          board.add([task('needs model', { touches: ['out.txt'] })]);
          return;
        }
        return { declare: 'done' };
      },
      worker: (_t, cwd) => {
        if (++calls === 1) return 'server-error';
        write(cwd, 'out.txt', 'done');
        return done();
      },
    });
    try {
      if (!pauseMaxMs) {
        assert.equal(await h.orch.run(), 'completed');
        assert.ok(h.events().some((e) => e.type === 'server_up'));
      } else {
        assert.equal(await h.orch.run(), 'stopped');
        assert.match(h.store.meta.stopReason!, /model server unreachable for/);
      }
    } finally {
      h.cleanup();
    }
  }
});

test('resume after a dead daemon: the interrupted attempt’s uncommitted work is saved and carried into its rerun', async () => {
  let sawWip = false;
  const h = await makeHarness({
    workers: 1,
    planner: (n, { store }) => {
      if (n === 1) return void store.update({ dod: TEST_PLAN.dod });
      return { declare: 'done' };
    },
    worker: (_t, cwd) => {
      sawWip = fs.existsSync(path.join(cwd, 'wip.md'));
      write(cwd, 'out.md', 'finished');
      return done();
    },
  });
  try {
    // What a killed daemon leaves: t1 running, its worktree holding unsaved work.
    h.board.add([task('long research', { touches: ['wip.md', 'out.md'] })]);
    h.board.start('t1');
    write(await h.ws.createTaskWorktree('t1'), 'wip.md', 'an hour of notes');
    assert.equal(await h.orch.run(), 'completed');
    assert.ok(sawWip, 'the rerun started from the saved work');
    assert.ok(h.events().some((e) => e.type === 'stale_worktree_saved' && e.id === 't1'));
    assert.ok(h.events().some((e) => e.type === 'carry_forward' && e.applied === true));
    assert.match(fs.readFileSync(path.join(h.ws.wsDir, 'wip.md'), 'utf8'), /an hour of notes/);
  } finally {
    h.cleanup();
  }
});

test('endgame with no writer drops a planner that was already running, so the endgame planner is asked at once', async () => {
  let normalAborted = false;
  const h: Harness = await makeHarness({
    workers: 1,
    deadlineMs: 4000,
    cfg: { maxAttempts: 1, wrapUp: { reserveMinMs: 300, reserveFraction: 0, workerGraceMs: 100, hardStopMs: 0, finalVerifyMarginMs: 100, endgameMinMs: 60_000, endgameFraction: 0, endgameMaxMs: 60_000 } }, // endgame from ~2.5 s
    planner: async (n, { board, store, prompt }) => {
      if (n === 1) {
        store.update({ dod: structuredClone(TEST_PLAN.dod), deliverables: ['REPORT.md'] });
        board.add([task('synth', { touches: ['REPORT.md'] })]);
        return;
      }
      if (fs.existsSync(path.join(h.ws.wsDir, 'REPORT.md'))) return { declare: 'done' };
      if (/ENDGAME/.test(prompt)) return void board.add([task('write report again', { touches: ['REPORT.md'] })]);
      // A normal planner call ("no open tasks", after synth failed at ~1 s) that is still reading when the endgame starts.
      const t0 = Date.now();
      while (Date.now() - t0 < 3000 && !h.events().some((e) => e.type === 'endgame_planner_dropped')) await sleep(5);
      normalAborted = h.events().some((e) => e.type === 'endgame_planner_dropped');
    },
    worker: async (t, cwd) => {
      if (t.title === 'synth') {
        await sleep(1000); // fails for good before the endgame
        return done('nothing');
      }
      write(cwd, 'REPORT.md', 'the report');
      return done();
    },
  });
  try {
    await h.orch.run();
    assert.ok(normalAborted, 'the running planner was dropped');
    assert.ok(fs.existsSync(path.join(h.ws.wsDir, 'REPORT.md')), 'the endgame planner added a writer in time');
  } finally {
    h.cleanup();
  }
});

test('endgame: a steered non-writer whose rushed review rejects it is kept as partial, so its files reach the writer', async () => {
  let writerSawNotes = false;
  const h: Harness = await makeHarness({
    workers: 1,
    // Early in a real endgame there is still "time for fixes" (more than the reserve + 10 min of work left), which is when
    // a rejection used to queue a retry that could never start. So: 11 min of work left, an 11-min endgame that starts
    // ~1.5 s in, and a run started 30 min ago (the endgame is at most 30% of the run).
    deadlineMs: 11 * 60_000 + 1500,
    cfg: { maxAttempts: 2, wrapUp: { reserveMinMs: 300, reserveFraction: 0, workerGraceMs: 100, verifierGraceMs: 100, hardStopMs: 0, finalVerifyMarginMs: 100, endgameMinMs: 11 * 60_000, endgameFraction: 0, endgameMaxMs: 11 * 60_000 } },
    planner: (n, { board, store }) => {
      if (n === 1) {
        store.update({ dod: structuredClone(TEST_PLAN.dod), deliverables: ['REPORT.md'] });
        board.add([task('research', { touches: ['notes.md'] }), task('synth', { touches: ['REPORT.md'], deps: ['t1'] })]);
        return;
      }
      if (fs.existsSync(path.join(h.ws.wsDir, 'REPORT.md'))) return { declare: 'done' };
    },
    worker: async (t, cwd, { agent }) => {
      if (t.title === 'research') {
        for (let i = 0; i < 1000 && !agent.steers.length; i++) await sleep(5);
        write(cwd, 'notes.md', 'findings');
        return done();
      }
      writerSawNotes = fs.existsSync(path.join(cwd, 'notes.md'));
      write(cwd, 'REPORT.md', 'the report');
      return done();
    },
    verifier: (t) => (t.title === 'research' ? { pass: false, issues: ['only two sources'] } : { pass: true }),
  });
  try {
    h.store.update({ startedAt: new Date(Date.now() - 30 * 60_000).toISOString() });
    await h.orch.run();
    assert.ok(h.events().some((e) => e.type === 'endgame_steer' && e.id === 't1'), 'steered by the endgame');
    const t1 = h.board.get('t1')!;
    assert.equal(t1.status, 'done');
    assert.equal(t1.result!.status, 'partial');
    assert.ok(t1.result!.followups.some((f) => /only two sources/.test(f)));
    assert.ok(writerSawNotes, 'the writer started with its notes on the branch');
    assert.deepEqual(outcomes(h), ['t1:done', 't2:done'], 'no retry of the non-writer');
  } finally {
    h.cleanup();
  }
});

test('a crash in settle saves the attempt’s work for the retry; a crash after complete leaves the task done', async () => {
  let attempts = 0;
  let sawWip = false;
  const h = await makeHarness({
    workers: 1,
    cfg: { maxAttempts: 2 },
    planner: (n, { board, store }) => {
      if (n === 1) {
        store.update({ dod: TEST_PLAN.dod });
        board.add([task('research', { touches: ['wip.md'] }), task('other', { touches: ['b.md'] })]);
        return;
      }
      return { declare: 'done' };
    },
    worker: (t, cwd) => {
      if (t.title === 'research') {
        if (++attempts === 2) sawWip = fs.existsSync(path.join(cwd, 'wip.md'));
        write(cwd, 'wip.md', `attempt ${attempts}`);
      } else write(cwd, 'b.md', 'b');
      return done();
    },
  });
  try {
    const ws = h.ws as any;
    const changed = ws.changedFiles.bind(ws);
    let threw = false;
    ws.changedFiles = async (id: string) => {
      if (id === 't1' && !threw) {
        threw = true;
        throw new Error('index.lock exists'); // an internal error after the worker wrote its files
      }
      return changed(id);
    };
    const remove = ws.removeTaskWorktree.bind(ws);
    let removed = 0;
    ws.removeTaskWorktree = async (id: string) => {
      await remove(id);
      if (id === 't2' && h.board.get('t2')?.status === 'done' && removed++ === 0) throw new Error('EACCES'); // after complete
    };
    assert.equal(await h.orch.run(), 'completed');
    assert.ok(h.events().some((e) => e.type === 'task_crash' && e.id === 't1'));
    assert.ok(h.events().some((e) => e.type === 'stale_worktree_saved' && e.id === 't1'));
    assert.equal(h.events().filter((e) => e.type === 'stale_worktree_saved' && e.id === 't1').length, 1, 'saved once: the retry does not find the worktree and save the same work again');
    assert.ok(sawWip, 'the retry started from the crashed attempt’s files');
    assert.ok(h.events().some((e) => e.type === 'task_crash' && e.id === 't2'));
    assert.equal(h.board.get('t2')!.status, 'done', 'merged work is not turned back into a retry');
    assert.equal(h.events().filter((e) => e.type === 'task_start' && e.id === 't2').length, 1);
  } finally {
    h.cleanup();
  }
});

test('resume with a leftover worktree git cannot read: its files are copied and the rerun is pointed at them', async () => {
  const h = await makeHarness({
    workers: 1,
    planner: (n, { store }) => {
      if (n === 1) return void store.update({ dod: TEST_PLAN.dod });
      return { declare: 'done' };
    },
    worker: (_t, cwd) => {
      write(cwd, 'out.md', 'finished');
      return done();
    },
  });
  try {
    h.board.add([task('long research', { touches: ['wip.md', 'out.md'] })]);
    h.board.start('t1');
    const dir = await h.ws.createTaskWorktree('t1');
    write(dir, 'wip.md', 'an hour of notes');
    fs.writeFileSync(path.join(dir, '.git'), 'gitdir: /nonexistent\n'); // the daemon died and left it unreadable
    assert.equal(await h.orch.run(), 'completed');
    const copy = h.ws.filesCopyPath('t1', 1);
    assert.equal(fs.readFileSync(path.join(copy, 'wip.md'), 'utf8'), 'an hour of notes');
    assert.match(h.workerPrompts.get('t1')![0], new RegExp(`files were saved to ${copy.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}`));
  } finally {
    h.cleanup();
  }
});

test('a requeued attempt that is redone and rejected keeps both saves, and the next attempt is told about the earlier one', async () => {
  let outage = false;
  let call = 0;
  const h = await makeHarness({
    workers: 1,
    cfg: { maxAttempts: 3 },
    serverUp: async () => !outage,
    waitServer: async () => {
      outage = false;
      return true;
    },
    planner: (n, { board, store }) => {
      if (n === 1) {
        store.update({ dod: TEST_PLAN.dod });
        board.add([task('research', { touches: ['notes.md'] })]);
        return;
      }
      return { declare: 'done' };
    },
    worker: (_t, cwd) => {
      call++;
      if (call === 1) {
        write(cwd, 'notes.md', 'v1: the careful first pass');
        outage = true;
        return 'server-error';
      }
      const f = path.join(cwd, 'notes.md');
      const have = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '';
      write(cwd, 'notes.md', `${have}\n${call === 2 ? 'v2: more' : 'v3'}`); // builds on what was carried
      return done();
    },
    verifier: (_t, { call }) => (call === 1 ? { pass: false, issues: ['too thin'] } : { pass: true }),
  });
  try {
    assert.equal(await h.orch.run(), 'completed');
    assert.deepEqual(outcomes(h), ['t1:requeued', 't1:retry', 't1:done']);
    assert.match(fs.readFileSync(path.join(path.dirname(h.ws.patchPath('t1', 1)), 't1-a1.1.patch'), 'utf8'), /careful first pass/);
    assert.match(h.workerPrompts.get('t1')![2], /Earlier saves of this task's work are also kept \(they may already be in this checkout\): \S*t1-a1\.1\.patch/);
  } finally {
    h.cleanup();
  }
});

test('a last attempt that errors keeps the carried-forward work as partial with the reviewer’s issues as followups', async () => {
  let call = 0;
  const h = await makeHarness({
    workers: 1,
    cfg: { maxAttempts: 3 },
    planner: (n, { board, store }) => {
      if (n === 1) {
        store.update({ dod: TEST_PLAN.dod });
        board.add([task('research', { touches: ['notes.md'] })]);
        return;
      }
      return { declare: 'done' };
    },
    worker: (_t, cwd) => {
      if (++call <= 2) {
        write(cwd, 'notes.md', call === 1 ? 'two sources' : 'three sources');
        return done();
      }
      return 'context-overflow'; // errors before changing anything: only the carried work is there
    },
    verifier: (_t, { call }) => ({ pass: false, issues: [call === 1 ? 'only two sources' : 'no dates on the sources'] }),
  });
  try {
    assert.equal(await h.orch.run(), 'completed');
    const t = h.board.get('t1')!;
    assert.equal(t.result!.status, 'partial');
    assert.ok(t.result!.followups.includes('Unresolved reviewer issue: no dates on the sources'), JSON.stringify(t.result!.followups));
    assert.ok(!t.result!.followups.some((f) => /only two sources/.test(f)), 'an issue the next attempt fixed is not listed');
  } finally {
    h.cleanup();
  }
});

test('an outage that outlasts the work time is named in the stop reason, and wrap-up does not verify against a dead server', async () => {
  let up = true;
  const h = await makeHarness({
    workers: 1,
    deadlineMs: 3000,
    cfg: { server: { pollMs: 20 }, wrapUp: { reserveMinMs: 600, reserveFraction: 0, workerGraceMs: 150, hardStopMs: 0, finalVerifyMarginMs: 100, finalVerifyFraction: 0, finalVerifyMinMs: 400, finalVerifyMaxMs: 400 }, budgets: { finalizeGraceMs: 150 } },
    serverUp: async () => up,
    planner: (n, { board, store }) => {
      if (n === 1) {
        store.update({ dod: dod2(), deliverables: ['out.txt'] });
        board.add([task('make out', { touches: ['out.txt'] }), task('more', { touches: ['more.txt'], deps: ['t1'] })]);
      }
    },
    worker: (t, cwd) => {
      if (t.title === 'make out') {
        write(cwd, 'out.txt', 'ready');
        return done();
      }
      up = false; // the server dies for good
      return 'server-error';
    },
    finalVerifier: passAll,
  });
  try {
    assert.equal(await h.orch.run(), 'stopped');
    assert.match(h.store.meta.stopReason!, /^deadline reached while the model server was unreachable \(for /);
    assert.equal(h.finalPrompts.length, 0);
    assert.ok(h.events().some((e) => e.type === 'final_verify_skipped' && /unreachable/.test(String(e.reason))));
  } finally {
    h.cleanup();
  }
});

test('a merge-conflicted attempt whose redo is rejected: its save is kept and offered to the next attempt', async () => {
  const calls = new Map<string, number>();
  const h = await makeHarness({
    workers: 2,
    cfg: { maxAttempts: 2 },
    planner: (n, { board, store }) => {
      if (n === 1) {
        store.update({ dod: TEST_PLAN.dod });
        board.add([task('edit one', { touches: ['one'] }), task('edit two', { touches: ['two'] })]); // both really edit shared.txt
        return;
      }
      return { declare: 'both applied' };
    },
    worker: async (t, cwd) => {
      const n = (calls.get(t.id) ?? 0) + 1;
      calls.set(t.id, n);
      const f = path.join(cwd, 'shared.txt');
      const existing = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : 'base\n';
      await sleep(t.id === 't1' ? 10 : 80); // t1 merges first, t2 conflicts
      write(cwd, 'shared.txt', `${existing}${t.id}-${n === 1 ? 'the verified first attempt' : 'redo ' + n}\n`);
      return done();
    },
    // t2's redo (its 2nd verification) is rejected; everything else passes.
    verifier: (t, { call }) => (t.id === 't2' && call === 3 ? { pass: false, issues: ['redo lost detail'] } : { pass: true }),
  });
  try {
    assert.equal(await h.orch.run(), 'completed');
    assert.deepEqual(outcomes(h).filter((o) => o.startsWith('t2')), ['t2:retry', 't2:retry', 't2:done']);
    const kept = h.ws.displacedPatches('t2');
    assert.equal(kept.length, 1);
    assert.match(fs.readFileSync(kept[0], 'utf8'), /the verified first attempt/);
    assert.match(h.workerPrompts.get('t2')![2], new RegExp(`Earlier saves of this task's work are also kept \\(they may already be in this checkout\\): \\S*${path.basename(kept[0]).replace(/\./g, '\\.')}`));
  } finally {
    h.cleanup();
  }
});

test('an attempt that puts its findings in chat instead of a file: the text is kept and the retry pointed at it', async () => {
  let call = 0;
  const findings = '## Constrained decoding\n' + 'A finding with a source. '.repeat(80);
  const h = await makeHarness({
    workers: 1,
    cfg: { maxAttempts: 2 },
    planner: (n, { board, store }) => {
      if (n === 1) {
        store.update({ dod: TEST_PLAN.dod });
        board.add([task('research', { touches: ['notes.md'] })]);
        return;
      }
      return { declare: 'done' };
    },
    worker: (_t, cwd, { agent }) => {
      if (++call === 1) {
        agent.turn(2000, { stopReason: 'stop', content: [{ type: 'text', text: findings }] }); // the notes, as text
        return done('researched');
      }
      write(cwd, 'notes.md', 'written from the saved text');
      return done();
    },
  });
  try {
    assert.equal(await h.orch.run(), 'completed');
    const saved = h.ws.chatPath('t1', 1);
    assert.equal(fs.readFileSync(saved, 'utf8').trim(), findings.trim());
    assert.match(h.workerPrompts.get('t1')![1], new RegExp(`put its findings in its closing messages instead of a file \\(\\d+ chars, saved at ${saved.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}\\)`));
    assert.ok(h.events().some((e) => e.type === 'chat_salvaged' && e.id === 't1'));
  } finally {
    h.cleanup();
  }
});

test('findings left in chat are kept when the session then errors (before the last attempt)', async () => {
  let call = 0;
  const h = await makeHarness({
    workers: 1,
    cfg: { maxAttempts: 2 },
    planner: (n, { board, store }) => {
      if (n === 1) {
        store.update({ dod: TEST_PLAN.dod });
        board.add([task('research', { touches: ['notes.md'] })]);
        return;
      }
      return { declare: 'done' };
    },
    worker: (_t, cwd, { agent }) => {
      if (++call === 1) {
        agent.turn(2000, { stopReason: 'stop', content: [{ type: 'text', text: 'Findings. '.repeat(150) }] });
        return 'context-overflow';
      }
      write(cwd, 'notes.md', 'from the saved text');
      return done();
    },
  });
  try {
    assert.equal(await h.orch.run(), 'completed');
    assert.ok(fs.existsSync(h.ws.chatPath('t1', 1)));
    assert.match(h.workerPrompts.get('t1')![1], /put its findings in its closing messages instead of a file/);
  } finally {
    h.cleanup();
  }
});

test('endgame: the main deliverable comes first, so research tasks for declared notes files are not its "writers"', async () => {
  const h: Harness = await makeHarness({
    workers: 1,
    deadlineMs: 4000,
    cfg: { wrapUp: { reserveMinMs: 300, reserveFraction: 0, workerGraceMs: 100, hardStopMs: 0, finalVerifyMarginMs: 100, endgameMinMs: 60_000, endgameFraction: 0, endgameMaxMs: 60_000 } }, // endgame from ~2.5 s
    planner: (n, { board, store }) => {
      if (n === 1) {
        // As kapitsa-qwen's planner did: the notes are declared deliverables too, and the synthesis waits on all research.
        store.update({ dod: structuredClone(TEST_PLAN.dod), deliverables: ['REPORT.md — the answer', 'notes/a.md', 'notes/b.md'] });
        board.add([task('research a', { touches: ['notes/a.md'] }), task('research b', { touches: ['notes/b.md'] }), task('synth', { touches: ['REPORT.md'], deps: ['t1', 't2'] })]);
        return;
      }
      if (fs.existsSync(path.join(h.ws.wsDir, 'REPORT.md'))) return { declare: 'done' };
    },
    worker: async (t, cwd, { agent }) => {
      if (t.title === 'research a') {
        for (let i = 0; i < 1000 && !agent.steers.length; i++) await sleep(5); // researches until told to finish
        write(cwd, 'notes/a.md', 'notes');
        return done();
      }
      if (t.title === 'research b') {
        await sleep(3000); // would take the rest of the run
        write(cwd, 'notes/b.md', 'notes');
        return done();
      }
      write(cwd, 'REPORT.md', 'the report');
      return done();
    },
  });
  try {
    await h.orch.run();
    assert.ok(fs.existsSync(path.join(h.ws.wsDir, 'REPORT.md')), 'the report was written');
    const starts = h.events().filter((e) => e.type === 'task_start').map((e) => e.id);
    assert.ok(!starts.includes('t2') || starts.indexOf('t3') < starts.indexOf('t2'), `synthesis before more research: ${starts}`);
    const eg = h.events().find((e) => e.type === 'endgame')!;
    assert.deepEqual([eg.missing, eg.alsoMissing], [['REPORT.md'], ['notes/a.md', 'notes/b.md']]);
  } finally {
    h.cleanup();
  }
});

test('endgameWindowMs: at least 1.5x the median task so far (a slow setup starts the synthesis in time), at most 30% of the run', async () => {
  const { endgameWindowMs } = await import('../src/loop.js');
  const { DEFAULT_CONFIG } = await import('../src/config.js');
  const w = DEFAULT_CONFIG.wrapUp;
  const min = (n: number) => n * 60_000;
  // Splash on a 2 h run (tasks 11-19 min): the configured 25 min stands.
  assert.equal(endgameWindowMs(w, min(120), [11, 13, 15, 19].map(min)), min(25));
  // kapitsa-qwen (tasks 19.5-31 min): 1.5 x 28 = 42, capped at 30% of the run.
  assert.equal(endgameWindowMs(w, min(120), [19.5, 28, 31].map(min)), min(36));
  assert.equal(endgameWindowMs(w, min(240), [19.5, 28, 31].map(min)), min(42));
  // One task is not enough to judge; nor are bad timestamps.
  assert.equal(endgameWindowMs(w, min(120), [min(40), NaN, -5]), min(25));
  // A 12 h run with quick tasks keeps the configured cap.
  assert.equal(endgameWindowMs(w, min(720), [10, 12].map(min)), min(60));
});

test('endgame ends once the main deliverable exists: notes still missing do not hold the slots or ask the planner for them', async () => {
  const h: Harness = await makeHarness({
    workers: 2,
    deadlineMs: 4000,
    cfg: { maxAttempts: 1, wrapUp: { reserveMinMs: 300, reserveFraction: 0, workerGraceMs: 100, hardStopMs: 0, finalVerifyMarginMs: 100, endgameMinMs: 60_000, endgameFraction: 0, endgameMaxMs: 60_000 } }, // endgame from ~2.5 s
    planner: (n, { board, store }) => {
      if (n === 1) {
        store.update({ dod: structuredClone(TEST_PLAN.dod), deliverables: ['REPORT.md — the answer', 'notes/b.md'] });
        board.add([task('synth', { touches: ['REPORT.md'] }), task('research b', { touches: ['notes/b.md'] })]);
        return;
      }
      if (fs.existsSync(path.join(h.ws.wsDir, 'REPORT.md'))) return { declare: 'done' };
    },
    worker: async (t, cwd, { agent }) => {
      if (t.title === 'synth') {
        await sleep(2700); // lands inside the endgame
        write(cwd, 'REPORT.md', 'the report');
        return done();
      }
      for (let i = 0; i < 1000 && !agent.steers.length; i++) await sleep(5); // told to finish: ends without notes/b.md
      return done('ran out');
    },
  });
  try {
    assert.equal(await h.orch.run(), 'completed');
    assert.ok(!h.plannerPrompts.some((p) => /ENDGAME[\s\S]*notes\/b\.md/.test(p)), 'no endgame planner for the notes');
  } finally {
    h.cleanup();
  }
});

test('planAhead: a finished task with nothing pending and a task still running asks the planner then, once per finished task; off by default', async () => {
  for (const planAhead of [false, true]) {
    const seen: string[] = []; // the board at each plan-ahead call
    const h: Harness = await makeHarness({
      workers: 2,
      cfg: { planAhead },
      planner: (n, { board, store, prompt }) => {
        if (/Nothing is queued behind/.test(prompt)) seen.push(`done ${board.byStatus('done').map((t) => t.id)} running ${board.byStatus('running').map((t) => t.id)}`);
        if (n === 1) {
          store.update({ dod: TEST_PLAN.dod, deliverables: ['a.txt'], approach: 'x' });
          board.add([task('quick', { touches: ['q'] }), task('slow', { touches: ['s'] })]);
          return;
        }
        if (board.byStatus('pending').length + board.byStatus('running').length === 0) return { declare: 'done' };
        if (n === 2 && planAhead) board.add([task('next', { touches: ['n'] })]); // planned while "slow" runs
      },
      worker: async (t, cwd, { agent }) => {
        // "slow" outlasts what the test watches for, however long git takes (a fixed 400 ms did not on a starved machine).
        const over = () => (planAhead ? seen.length >= 2 : h.events().some((e) => e.type === 'task_end' && e.id === 't1'));
        for (const end = Date.now() + 15_000; t.title === 'slow' && !over() && !agent.aborted && Date.now() < end; ) await sleep(10);
        write(cwd, `${t.touches![0]}/${t.id}.txt`, 'x\n');
        return done(t.title);
      },
    });
    try {
      assert.equal(await h.orch.run(), 'completed');
      if (!planAhead) {
        assert.deepEqual(seen, [], 'off: no plan-ahead calls');
        const order = h.events().filter((e) => e.type === 'planner_start' || e.type === 'task_end').map((e) => (e.type === 'task_end' ? `end:${e.id}` : 'plan'));
        assert.deepEqual(order, ['plan', 'end:t1', 'end:t2', 'plan'], 'off: the planner waits for the board to empty');
      } else {
        // t1 done -> plan (adds t3) -> t3 done -> plan (adds nothing) -> t2 done -> the board is empty: plan (declares).
        // Not one call per tick, and none once the last task is done (it is still being cleaned up then).
        assert.deepEqual(seen, ['done t1 running t2', 'done t1,t3 running t2']);
        assert.equal(h.plannerCalls, 4);
        assert.deepEqual(h.plannerTopups, [false, true, true, true], 'every call once a plan exists is a top-up');
      }
    } finally {
      h.cleanup();
    }
  }
});

test('planAhead: a task waiting on a running one is not startable work; a ready one is', async () => {
  for (const blocked of [true, false]) {
    const seen: Array<{ ready: string[]; running: string[]; why: string }> = []; // the board at each plan-ahead call
    const h: Harness = await makeHarness({
      workers: 2,
      cfg: { planAhead: true },
      planner: (n, { board, store, prompt }) => {
        const why = /Nothing is queued behind|No queued task can start yet \(waiting on other tasks: [^)]*\)/.exec(prompt)?.[0];
        if (why) seen.push({ ready: board.ready().map((t) => t.id), running: board.byStatus('running').map((t) => t.id), why });
        if (n === 1) {
          store.update({ dod: TEST_PLAN.dod, deliverables: ['a.txt'], approach: 'x' });
          // t3 waits for t2 (blocked) or for nothing, but shares t1's files, so it starts only once t1 is done.
          board.add([task('quick', { touches: ['q'] }), task('slow', { touches: ['s'] }), task('after', { touches: blocked ? ['a'] : ['q'], ...(blocked ? { deps: ['t2'] } : {}) })]);
          return;
        }
        if (board.byStatus('pending').length + board.byStatus('running').length === 0) return { declare: 'done' };
      },
      worker: async (t, cwd, { agent }) => {
        // Tasks run until the call the test watches for was made (or 15 s: a trigger that never fires fails below).
        const until = t.title === 'quick' ? 0 : t.title === 'after' && blocked ? 2 : 1;
        for (const end = Date.now() + 15_000; seen.length < until && !agent.aborted && Date.now() < end; ) await sleep(10);
        write(cwd, `${t.touches![0]}/${t.id}.txt`, 'x\n');
        return done(t.title);
      },
    });
    try {
      assert.equal(await h.orch.run(), 'completed');
      // Blocked: t1 ends while t3 waits for t2, so nothing can start: the planner is asked then (and again once t3 runs).
      // Not blocked: t3 starts the moment t1 ends, then runs alone with t2: asked only when nothing is ready.
      assert.ok(seen.every((r) => r.ready.length === 0), 'never while a task was ready to start');
      // The first version waited for t2 to end; asking on every tick would add calls while t2 runs.
      if (blocked) assert.deepEqual(seen.map((r) => r.running), [['t2'], ['t3']], 'once while t3 waited for t2, once while t3 ran');
      if (blocked) assert.deepEqual(seen.map((r) => r.why), ['No queued task can start yet (waiting on other tasks: t3)', 'Nothing is queued behind'], 'the planner is told which it is');
      else assert.deepEqual(seen[0]?.running, ['t2', 't3'], 'asked once t3, which was ready, had started');
    } finally {
      h.cleanup();
    }
  }
});

test('planAhead: a retry is not a finished task (nothing new to plan around)', async () => {
  const seen: string[] = [];
  const h = await makeHarness({
    workers: 2,
    cfg: { planAhead: true },
    planner: (n, { board, store, prompt }) => {
      if (/Nothing is queued behind/.test(prompt)) seen.push(`done ${board.byStatus('done').map((t) => t.id)}`);
      if (n === 1) {
        store.update({ dod: TEST_PLAN.dod, deliverables: ['a.txt'], approach: 'x' });
        board.add([task('flaky', { touches: ['f'] }), task('slow', { touches: ['s'] })]);
        return;
      }
      if (board.byStatus('pending').length + board.byStatus('running').length === 0) return { declare: 'done' };
    },
    worker: async (t, cwd) => {
      await sleep(t.title === 'slow' ? 500 : 30);
      if (t.title === 'flaky' && t.attempts === 1) return done('wrote nothing'); // the gate sends it back: a retry
      write(cwd, `${t.touches![0]}/${t.id}.txt`, 'x\n');
      return done(t.title);
    },
  });
  try {
    assert.equal(await h.orch.run(), 'completed');
    assert.ok(outcomes(h).includes('t1:retry'), 'the first attempt was retried');
    assert.deepEqual(seen, ['done t1'], 'asked once, after t1 was done; not when its retry started');
  } finally {
    h.cleanup();
  }
});

test('final verification: traces of the run in the main deliverable are always reported; the verifier sees them only with enforceTraces', async () => {
  for (const enforceTraces of [false, true]) {
    const h = await makeHarness({
      workers: 1,
      cfg: { finalVerify: { enforceTraces } },
      planner: (n, { board, store }) => {
        if (n === 1) {
          store.update({ dod: structuredClone(TEST_PLAN.dod), deliverables: ['REPORT.md', 'notes/a.md'] });
          board.add([task('write it', { touches: ['REPORT.md', 'notes'] })]);
          return;
        }
        return { declare: 'REPORT.md exists' };
      },
      worker: (_t, cwd) => {
        write(cwd, 'notes/a.md', 'findings\n');
        write(cwd, 'REPORT.md', '# Report\nCorroboration (added this task) for t1, see notes/a.md.\n');
        return done('wrote it');
      },
      finalVerifier: passAll,
    });
    try {
      assert.equal(await h.orch.run(), 'completed');
      const prompt = h.finalPrompts[0];
      assert.equal(h.store.meta.traces?.processCount, 1, 'scanned either way');
      assert.match(fs.readFileSync(h.store.paths.report, 'utf8'), /\*\*For its reader:\*\* REPORT\.md has 1 line naming tasks or the work itself, pointers to 1 working file/);
      if (!enforceTraces) {
        assert.doesNotMatch(prompt, /for its reader/, 'observe only: the verifier is not told');
        continue;
      }
      assert.match(prompt, /# REPORT\.md for its reader/);
      assert.match(prompt, /1 line names a task id or talks about the work itself:\n- Corroboration \(added this task\)/);
      assert.match(prompt, /It points to working files: notes\/a\.md\./);
      assert.match(prompt, /report the criterion that covers REPORT\.md as not met/);
    } finally {
      h.cleanup();
    }
  }
});

test('final verification: a report that checked nothing (every criterion unchecked) is not a verified head; wrap-up checks again', async () => {
  const h = await makeHarness({
    workers: 1,
    deadlineMs: 3000,
    cfg: WRAP_CFG,
    planner: (n, { board, store }) => {
      if (n === 1) {
        store.update({ dod: structuredClone(TEST_PLAN.dod) });
        board.add([task('make it')]);
        return;
      }
      return { declare: 'done' };
    },
    worker: (_t, cwd) => {
      write(cwd, 'out.txt', 'ready');
      return done();
    },
    finalVerifier: (c) => (c.call === 1 ? { items: [{ id: 'd1', status: 'unchecked', evidence: 'stopped before checking' }] } : { items: [{ id: 'd1', status: 'pass', evidence: 'checked in wrap-up' }] }),
  });
  try {
    await h.orch.run();
    assert.equal(h.finalPrompts.length, 2, 'wrap-up checked the head the first round never looked at');
    assert.equal(h.store.meta.dod[0].status, 'pass');
  } finally {
    h.cleanup();
  }
});

/** One task that writes REPORT.md under its own check, which fails. */
async function failingCheck(o: { maxAttempts?: number; endsIn?: number; files?: boolean; result?: 'done' | 'no-result' }) {
  const h: Harness = await makeHarness({
    workers: 1,
    cfg: { maxAttempts: o.maxAttempts ?? 1 },
    planner: (n, { board, store }) => {
      if (n > 1) return { declare: 'ok' };
      store.update({ dod: TEST_PLAN.dod, deliverables: ['REPORT.md'] });
      board.add([task('write the report', { touches: ['REPORT.md'], check: 'grep -q never REPORT.md' })]);
    },
    worker: (t, cwd) => {
      if (o.endsIn !== undefined) h.endsIn(o.endsIn);
      if (o.files !== false) write(cwd, 'REPORT.md', '# R\n\n## Summary\n\nDo it.\n');
      return o.result === 'no-result' ? 'no-result' : done('wrote it');
    },
  });
  await h.orch.run();
  const read = fs.existsSync(path.join(h.ws.wsDir, 'REPORT.md')) ? fs.readFileSync(path.join(h.ws.wsDir, 'REPORT.md'), 'utf8') : undefined;
  return { h, read, t1: h.board.get('t1')!, report: fs.readFileSync(h.store.paths.report, 'utf8') };
}

test('a report that fails only its own check, with no retry to come, is kept as partial and the report says so first', async () => {
  // Run 2026-12-02-0321: a broken planner check rejected a finished REPORT.md three minutes before the deadline.
  for (const o of [{ maxAttempts: 1 }, { maxAttempts: 3, endsIn: 5 * 60_000 }, { maxAttempts: 1, result: 'no-result' as const }]) {
    const { h, read, t1, report } = await failingCheck(o);
    try {
      assert.equal(read, '# R\n\n## Summary\n\nDo it.\n', JSON.stringify(o));
      assert.deepEqual([t1.status, t1.result?.status, t1.attempts], ['done', 'partial', 1]);
      assert.ok(h.events().some((e) => e.type === 'kept_failing_check' && e.check === 'grep -q never REPORT.md' && e.why === 'exited 1'));
      assert.match(report, /\*\*Check first\*\* \(below the answer\): 1 task kept although its own check failed/);
      assert.match(report, /\*\*Kept although its own check failed \(read these first\):\*\*\n- t1's own check `grep -q never REPORT\.md` exited 1; its work was kept because no retry could run\./);
      assert.equal(report.split("t1's own check").length - 1, 1, 'not again among the follow-ups');
      assert.match(report, /## The answer[^]*> Do it\./);
    } finally {
      h.cleanup();
    }
  }
});

test('a failing check still means another attempt while one can come; no files is never kept', async () => {
  const retry = await failingCheck({ maxAttempts: 2 });
  try {
    const ev = retry.h.events().filter((e) => e.type === 'task_end' || e.type === 'kept_failing_check').map((e) => e.outcome ?? e.type);
    assert.deepEqual(ev, ['retry', 'kept_failing_check', 'done'], 'retried while it could be; kept on the last attempt');
    assert.match(retry.h.workerPrompts.get('t1')![1], /Check command `grep -q never REPORT\.md` exited 1/);
  } finally {
    retry.h.cleanup();
  }
  const empty = await failingCheck({ maxAttempts: 1, files: false });
  try {
    assert.equal(empty.t1.status, 'failed');
    assert.ok(!empty.h.events().some((e) => e.type === 'kept_failing_check'));
  } finally {
    empty.h.cleanup();
  }
});

test('a late conflict settles with work kept for its failing check', async () => {
  const { h, read, t2, late } = await lateConflict({ t1: { 'notes/a.md': 'the researcher' }, t2: { 'REPORT.md': 'the report', 'notes/a.md': 'the writer' }, taskCheck: 'grep -q never REPORT.md' });
  try {
    assert.deepEqual([t2, read('REPORT.md'), read('notes/a.md')], [['t2:done'], 'the report', 'the researcher']);
    assert.deepEqual(late?.dropped, ['notes/a.md']);
    assert.ok(h.events().some((e) => e.type === 'kept_failing_check' && e.id === 't2'));
  } finally {
    h.cleanup();
  }
});
