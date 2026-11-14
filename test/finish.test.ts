import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { done, makeHarness, passAll, write, type Harness } from './helpers/harness.js';

/** Fresh objects every time: final verification mutates criterion statuses in place. */
const dod2 = () => [
  { id: 'd1', text: 'out.txt exists', status: 'unknown' as const },
  { id: 'd2', text: 'out.txt says ready', status: 'unknown' as const },
];
const task = (title: string, extra: Record<string, unknown> = {}) => ({ title, instructions: `do ${title}`, doneWhen: `${title} done`, ...extra });
const writer = (_t: any, cwd: string) => {
  write(cwd, 'out.txt', 'ready');
  return done('wrote out.txt');
};
/** Plans one task on call 1, declares on every later call. */
const planOnceThenDeclare = (n: number, { board, store }: any) => {
  if (n === 1) {
    store.update({ dod: dod2(), deliverables: ['out.txt'] });
    board.add([task('make out')]);
    return;
  }
  return { declare: 'out.txt exists and says ready (commit by t1)' };
};
const events = (h: Harness, type: string) => h.events().filter((e) => e.type === type);

test('final verify: every criterion checked against a disposable checkout; statuses + evidence recorded; report says "Objective met"', async () => {
  const h = await makeHarness({ workers: 1, planner: planOnceThenDeclare, worker: writer, finalVerifier: passAll });
  try {
    assert.equal(await h.orch.run(), 'completed');
    assert.deepEqual(h.store.meta.dod.map((d) => [d.status, d.evidence]), [['pass', 'verified d1'], ['pass', 'verified d2']]);
    assert.match(h.finalPrompts[0], /# What the planner claims\nout\.txt exists and says ready/);
    assert.match(h.finalPrompts[0], /- t1 \[done\]/, 'the verifier sees what was completed');
    assert.ok(!fs.existsSync(h.ws.taskDir('final')), 'disposable checkout removed');
    assert.equal((await h.ws.log()).includes('final'), false);
    assert.match(fs.readFileSync(h.store.paths.morning, 'utf8'), /Objective met\*\* \(2\/2 done-criteria verified\)/);
    assert.equal(events(h, 'final_verify').length, 1);
  } finally {
    h.cleanup();
  }
});

test('final verify failure reopens the run: planner gets the failure, adds a fix, run re-verifies and completes', async () => {
  let declares = 0;
  const h = await makeHarness({
    workers: 1,
    planner: (n, { board, store, prompt }) => {
      if (n === 1) {
        store.update({ dod: dod2() });
        board.add([task('make out')]);
        return;
      }
      if (/FINAL VERIFICATION FAILED/.test(prompt)) {
        board.add([task('fix d2')]);
        return;
      }
      declares++;
      return { declare: `declaration ${declares}` };
    },
    worker: (t, cwd) => {
      write(cwd, t.title === 'fix d2' ? 'fixed.txt' : 'out.txt', 'ready');
      return done();
    },
    finalVerifier: (c) =>
      c.call === 1
        ? { items: [{ id: 'd1', status: 'pass', evidence: 'exists' }, { id: 'd2', status: 'fail', evidence: 'header lacks the word ready' }] }
        : passAll(c),
  });
  try {
    assert.equal(await h.orch.run(), 'completed', String(h.store.meta.stopReason));
    assert.equal(h.finalPrompts.length, 2);
    assert.match(h.plannerPrompts.find((p) => /FINAL VERIFICATION FAILED/.test(p))!, /FINAL VERIFICATION FAILED \(round 1\)[\s\S]*d2: header lacks the word ready/);
    assert.deepEqual(h.store.meta.dod.map((d) => d.status), ['pass', 'pass']);
    assert.equal(h.board.get('t2')!.title, 'fix d2');
    assert.equal(h.board.get('t2')!.status, 'done');
    assert.match(h.finalPrompts[1], /declaration 2/);
  } finally {
    h.cleanup();
  }
});

test('final verify that never passes stops reopening after maxFixRounds and reports the failure honestly', async () => {
  const h = await makeHarness({
    workers: 1,
    planner: (n, { board, store, prompt }) => {
      if (n === 1) {
        store.update({ dod: dod2() });
        board.add([task('make out')]);
        return;
      }
      if (/FINAL VERIFICATION FAILED/.test(prompt)) {
        board.add([task(`attempt fix ${n}`)]);
        return;
      }
      return { declare: 'done now' };
    },
    worker: (t, cwd) => {
      write(cwd, `${t.id}.txt`, 'x');
      return done();
    },
    finalVerifier: () => ({ items: [{ id: 'd1', status: 'pass', evidence: 'ok' }, { id: 'd2', status: 'fail', evidence: 'still wrong' }] }),
  });
  try {
    assert.equal(await h.orch.run(), 'completed');
    assert.equal(h.finalPrompts.length, 3, 'initial + 2 fix rounds, then give up');
    assert.deepEqual(h.store.meta.dod.map((d) => d.status), ['pass', 'fail']);
    const md = fs.readFileSync(h.store.paths.morning, 'utf8');
    assert.match(md, /Partially met\*\*: 1\/2 done-criteria verified, 1 failed/);
    assert.match(md, /❌ out\.txt says ready[\s\S]*still wrong/);
  } finally {
    h.cleanup();
  }
});

test('final verify also runs the run-level check deterministically; a red check reopens the run even if the model passes everything', async () => {
  const h = await makeHarness({
    workers: 1,
    check: 'test -f ok.txt',
    planner: (n, { board, store, prompt }) => {
      if (n === 1) {
        store.update({ dod: dod2() });
        board.add([task('make other')]); // check is red on the baseline, so it is not enforced per task
        return;
      }
      if (/run-level check .* fails on the final branch/.test(prompt)) {
        board.add([task('make ok', { check: 'test -f ok.txt' })]);
        return;
      }
      return { declare: 'all there' };
    },
    worker: (t, cwd) => {
      write(cwd, t.title === 'make ok' ? 'ok.txt' : 'other.txt', 'x');
      return done();
    },
    finalVerifier: passAll,
  });
  try {
    assert.equal(await h.orch.run(), 'completed');
    assert.equal(h.finalPrompts.length, 2);
    assert.match(h.finalPrompts[0], /`test -f ok\.txt` FAILED/);
    assert.match(h.finalPrompts[1], /`test -f ok\.txt` PASSED/);
    assert.equal(h.board.get('t2')!.title, 'make ok');
  } finally {
    h.cleanup();
  }
});

test('final verify infrastructure trouble fails open: no report => statuses stay unknown, run still completes, wrap-up does not retry', async () => {
  const h = await makeHarness({ workers: 1, planner: planOnceThenDeclare, worker: writer, finalVerifier: () => 'no-report' });
  try {
    assert.equal(await h.orch.run(), 'completed');
    assert.deepEqual(h.store.meta.dod.map((d) => d.status), ['unknown', 'unknown']);
    assert.equal(h.finalPrompts.length, 1, 'attempted once only');
    assert.match(fs.readFileSync(h.store.paths.morning, 'utf8'), /Declared complete\*\* by the planner\. 0\/2/);
  } finally {
    h.cleanup();
  }
});

// ------------------------------------------------------------------------ red team
const finding = (title: string, severity: 'high' | 'medium' | 'low') => ({ title, severity, evidence: `repro for ${title}`, fix: `fix ${title}` });

test('red team: material findings become fix tasks (low ignored), run reopens, fixes land, re-verify, red team is NOT repeated', async () => {
  const h = await makeHarness({
    workers: 1,
    planner: planOnceThenDeclare,
    worker: (t, cwd) => {
      write(cwd, t.id === 't1' ? 'out.txt' : `${t.id}.txt`, 'ready');
      return done();
    },
    finalVerifier: passAll,
    redTeam: () => [finding('Unvalidated input crashes it', 'high'), finding('Wrong exit code on error', 'medium'), finding('Typo in help text', 'low')],
  });
  try {
    assert.equal(await h.orch.run(), 'completed', String(h.store.meta.stopReason));
    assert.equal(h.redPrompts.length, 1, 'exactly one red-team pass');
    assert.deepEqual(h.board.all().map((t) => t.title), ['make out', 'Fix: Unvalidated input crashes it', 'Fix: Wrong exit code on error']);
    assert.equal(h.board.counts().done, 3);
    assert.equal(h.finalPrompts.length, 2, 'verified again after the fixes');
    assert.equal(h.store.meta.redTeam.ran, true);
    assert.deepEqual(h.store.meta.redTeam.taskIds, ['t2', 't3']);
    assert.match(h.workerPrompts.get('t2')![0], /repro for Unvalidated input crashes it[\s\S]*Suggested fix: fix Unvalidated/);
    const md = fs.readFileSync(h.store.paths.morning, 'utf8');
    assert.match(md, /## Red-team findings[\s\S]*\[high\] Unvalidated input crashes it[\s\S]*\[low\] Typo in help text[\s\S]*Fix tasks: t2, t3/);
  } finally {
    h.cleanup();
  }
});

test('red team: respects maxFixTasks; no findings or only low findings => no reopen', async () => {
  const many = await makeHarness({
    workers: 1,
    cfg: { redTeam: { maxFixTasks: 1 } },
    planner: planOnceThenDeclare,
    worker: (t, cwd) => (write(cwd, `${t.id}.txt`, 'ready'), done()),
    finalVerifier: passAll,
    redTeam: ({ call }) => (call === 1 ? [finding('A', 'high'), finding('B', 'high'), finding('C', 'medium')] : []),
  });
  try {
    assert.equal(await many.orch.run(), 'completed');
    assert.equal(many.board.all().filter((t) => t.title.startsWith('Fix:')).length, 1);
  } finally {
    many.cleanup();
  }

  for (const out of [[], [finding('nit', 'low')]]) {
    const h = await makeHarness({ workers: 1, planner: planOnceThenDeclare, worker: writer, finalVerifier: passAll, redTeam: () => out });
    try {
      assert.equal(await h.orch.run(), 'completed');
      assert.equal(h.board.all().length, 1, 'no fix tasks');
      assert.equal(h.finalPrompts.length, 1, 'no re-verification needed');
      assert.equal(h.redPrompts.length, 1);
    } finally {
      h.cleanup();
    }
  }
});

test('red team that returns nothing (flaky) fails open', async () => {
  const h = await makeHarness({ workers: 1, planner: planOnceThenDeclare, worker: writer, finalVerifier: passAll, redTeam: () => 'no-report' });
  try {
    assert.equal(await h.orch.run(), 'completed');
    assert.equal(h.store.meta.redTeam.ran, true);
    assert.equal(h.board.all().length, 1);
  } finally {
    h.cleanup();
  }
});

// ------------------------------------------------------------------------ wrap-up + time guard
test('stalled/deadline-style stop still verifies the done-criteria at wrap-up, so the report states what is true', async () => {
  const h = await makeHarness({
    workers: 1,
    planner: (n, { board, store }) => {
      if (n === 1) {
        store.update({ dod: dod2() });
        board.add([task('make out')]);
      }
      // later calls take no action and never declare => stalled
    },
    worker: writer,
    finalVerifier: passAll,
  });
  try {
    assert.equal(await h.orch.run(), 'stopped');
    assert.match(h.store.meta.stopReason!, /stalled/);
    assert.equal(h.finalPrompts.length, 1);
    assert.match(h.finalPrompts[0], /\(no claim: verifying at wrap-up\)/);
    assert.deepEqual(h.store.meta.dod.map((d) => d.status), ['pass', 'pass']);
    assert.match(fs.readFileSync(h.store.paths.morning, 'utf8'), /✅ out\.txt exists/);
  } finally {
    h.cleanup();
  }
});

test('a user stop skips wrap-up verification (the user wants out now)', async () => {
  const h = await makeHarness({
    workers: 1,
    planner: (n, { board, store }) => {
      store.update({ dod: dod2() });
      board.add([task('make out')]);
    },
    worker: (t, cwd) => {
      fs.writeFileSync(h.store.paths.stopFlag, '');
      return writer(t, cwd);
    },
    finalVerifier: passAll,
  });
  try {
    assert.equal(await h.orch.run(), 'stopped');
    assert.equal(h.finalPrompts.length, 0);
  } finally {
    h.cleanup();
  }
});

test('not enough time left to act on a failure: no reopen, no red team, honest report', async () => {
  const h = await makeHarness({
    workers: 1,
    deadlineMs: 12 * 60_000, // reserve 3m + 10m needed for fixes > 12m remaining
    planner: planOnceThenDeclare,
    worker: writer,
    finalVerifier: () => ({ items: [{ id: 'd1', status: 'pass', evidence: 'ok' }, { id: 'd2', status: 'fail', evidence: 'nope' }] }),
    redTeam: () => [finding('x', 'high')],
  });
  try {
    assert.equal(await h.orch.run(), 'completed');
    assert.equal(h.finalPrompts.length, 1);
    assert.equal(h.redPrompts.length, 0);
    assert.equal(h.store.meta.dod[1].status, 'fail');
    assert.equal(h.plannerCalls, 2, 'no extra planner call to fix anything');
  } finally {
    h.cleanup();
  }
});

test('the removed disposable worktrees leave no stray branches behind', async () => {
  const h = await makeHarness({ workers: 1, planner: planOnceThenDeclare, worker: writer, finalVerifier: passAll, redTeam: () => [] });
  try {
    await h.orch.run();
    const { git } = await import('../src/workspace.js');
    const branches = (await git(h.ws.wsDir, ['branch', '--list', 'ira-wt/*'])).stdout.trim();
    assert.equal(branches, '');
    assert.ok(!fs.existsSync(path.join(h.ws.wtRoot, 'final')) && !fs.existsSync(path.join(h.ws.wtRoot, 'redteam')));
  } finally {
    h.cleanup();
  }
});
