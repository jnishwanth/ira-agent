import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { done, makeHarness, passAll, write, type Harness } from './helpers/harness.js';
import { sleep, type FakeAgent } from './helpers/fake-agent.js';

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

test('final verify: every criterion checked against a disposable checkout; statuses + evidence recorded; the report says they all passed', async () => {
  const h = await makeHarness({ workers: 1, planner: planOnceThenDeclare, worker: writer, finalVerifier: passAll });
  try {
    assert.equal(await h.orch.run(), 'completed');
    assert.deepEqual(h.store.meta.dod.map((d) => [d.status, d.evidence]), [['pass', 'verified d1'], ['pass', 'verified d2']]);
    assert.match(h.finalPrompts[0], /# What the planner claims\nout\.txt exists and says ready/);
    assert.match(h.finalPrompts[0], /- t1 \[done\]/, 'the verifier sees what was completed');
    assert.ok(!fs.existsSync(h.ws.taskDir('final')), 'disposable checkout removed');
    assert.equal((await h.ws.log()).includes('final'), false);
    const report = fs.readFileSync(h.store.paths.report, 'utf8');
    assert.match(report, /✅ \*\*All 2 criteria passed the final check\*\* \(declared complete by the planner after/);
    assert.match(report, /\*\*How it was checked:\*\* by the same model that did the work\./);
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
    const md = fs.readFileSync(h.store.paths.report, 'utf8');
    assert.match(md, /⚠️ \*\*1 of 2 criteria passed the final check\*\*, 1 failed/);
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
    assert.deepEqual(h.events().filter((e) => e.type === 'final_check').map((e) => e.ok), [false, true], 'recorded when it runs, whatever the session after it does');
    assert.match(fs.readFileSync(h.store.paths.report, 'utf8'), /✅ [^]*`test -f ok\.txt` passes\./);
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
    assert.match(fs.readFileSync(h.store.paths.report, 'utf8'), /❔ \*\*No criterion was checked\*\* \(declared complete by the planner/);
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
    assert.deepEqual(h.store.meta.redTeam.fixes, ['t2', 't3', null], 'which finding each task fixes');
    assert.match(h.workerPrompts.get('t2')![0], /repro for Unvalidated input crashes it[\s\S]*Suggested fix: fix Unvalidated/);
    const md = fs.readFileSync(h.store.paths.report, 'utf8');
    assert.match(md, /## Check first[\s\S]*Red-team findings without a finished fix:\*\*\n- \[low\] Typo in help text[\s\S]*### Red-team findings that were fixed \(2\)\n\n- \[high\] Unvalidated input crashes it[\s\S]*Fix tasks: t2, t3/);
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
      assert.match(fs.readFileSync(h.store.paths.report, 'utf8'), out.length ? /Red team: ran, 1 finding\./ : /Red team: ran, found no problems\./);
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
    assert.match(fs.readFileSync(h.store.paths.report, 'utf8'), /Red team: ran, but did not report\./, 'not a clean bill');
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
    assert.match(fs.readFileSync(h.store.paths.report, 'utf8'), /✅ out\.txt exists/);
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
    assert.match(fs.readFileSync(h.store.paths.report, 'utf8'), /Red team: not run \(no time left\)\./);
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

test('wrap-up final verifier that ignores the steer still delivers when finalized; unchecked criteria and leftovers reach run.json and RUN_REPORT.md', async () => {
  const h: Harness = await makeHarness({
    workers: 1,
    cfg: {
      // The window (3 s: 2 s of checking, a 1 s graceful stop) also pays for its checkout, which takes a while on a starved
      // machine; the reserve is only an upper bound (the worker brings the deadline close, h.endsIn).
      wrapUp: { reserveMinMs: 15_000, reserveFraction: 0, workerGraceMs: 4000, hardStopMs: 0, finalVerifyMarginMs: 100, finalVerifyFraction: 0, finalVerifyMinMs: 3000, finalVerifyMaxMs: 3000 },
      budgets: { finalizeGraceMs: 1000 },
    },
    planner: (n, { board, store }) => {
      if (n === 1) {
        store.update({ dod: dod2(), deliverables: ['out.txt'] });
        board.add([task('long job')]);
      }
    },
    worker: async (_t, cwd, { agent }) => {
      write(cwd, 'out.txt', 'ready');
      h.endsIn(15_050);
      while (!agent.steers.length && !agent.aborted) await new Promise((r) => setTimeout(r, 5));
      return done('wrapped up when told', { status: 'partial' });
    },
    finalVerifierHearsAll: true,
    finalVerifier: async ({ text, prompt, agent }) => {
      if (text === prompt) {
        await agent.idle(10_000); // keeps exploring and ignores the steer (Nov 15), until the budget aborts it
        return 'no-report';
      }
      if (!/Do not call any tool except report_dod/.test(text)) return 'no-report';
      return {
        items: [
          { id: 'd1', status: 'pass', evidence: 'out.txt exists' },
          { id: 'd2', status: 'unchecked', evidence: 'did not get to read out.txt' },
        ],
        notChecked: ['read out.txt and confirm it says ready'],
      };
    },
  });
  try {
    assert.equal(await h.orch.run(), 'stopped');
    const fv = events(h, 'final_verify');
    assert.equal(fv.length, 1);
    assert.equal(fv[0].reason, 'finished', 'finalized and delivered, not killed by the hard timeout');
    assert.deepEqual(fv[0].items, ['d1:pass', 'd2:unchecked']);
    assert.deepEqual(h.store.meta.dod.map((d) => d.status), ['pass', 'unknown'], 'unchecked is not a failure');
    assert.deepEqual(h.store.meta.finalVerify?.notChecked, ['read out.txt and confirm it says ready']);
    const report = fs.readFileSync(h.store.paths.report, 'utf8');
    assert.match(report, /Not checked before verification had to stop:\*\*\n- read out\.txt and confirm it says ready/);
  } finally {
    h.cleanup();
  }
});

test('red-team leftovers: what it meant to try but did not get to is kept and shown in RUN_REPORT.md', async () => {
  const h = await makeHarness({
    workers: 1,
    planner: planOnceThenDeclare,
    worker: writer,
    finalVerifier: passAll,
    redTeam: () => ({ findings: [finding('Typo in help text', 'low')], notChecked: ['run the tool on an empty file'] }),
  });
  try {
    assert.equal(await h.orch.run(), 'completed');
    assert.deepEqual(h.store.meta.redTeam.notChecked, ['run the tool on an empty file']);
    assert.match(fs.readFileSync(h.store.paths.report, 'utf8'), /Not tried before the red team had to stop:\*\*\n- run the tool on an empty file/);
  } finally {
    h.cleanup();
  }
});

test('wrap-up: the run-level check runs inside the window and uses up checking time, never the graceful stop', async () => {
  let startAt = 0;
  let finalizeAt = 0;
  const h = await makeHarness({
    workers: 1,
    check: 'sleep 0.4', // a slow run-level check (review: a 3-min `npm test` timed from the window start ate the whole stop)
    cfg: { wrapUp: { finalVerifyFraction: 0, finalVerifyMinMs: 1000, finalVerifyMaxMs: 1000 }, budgets: { finalizeGraceMs: 300 } },
    planner: (n, { board, store }) => {
      if (n === 1) {
        store.update({ dod: dod2() });
        board.add([task('make out')]);
      } // later calls take no action => stalled => wrap-up verification
    },
    worker: writer,
    finalVerifierHearsAll: true,
    finalVerifier: async ({ text, prompt, agent }) => {
      if (text === prompt) {
        startAt = Date.now(); // after the worktree and the ≥400 ms check
        await agent.idle(5_000); // ignores the steer, until the budget aborts it
        return 'no-report';
      }
      if (!/Do not call any tool except report_dod/.test(text)) return 'no-report';
      finalizeAt = Date.now();
      return passAll({ store: h.store } as any);
    },
  });
  try {
    assert.equal(await h.orch.run(), 'stopped');
    const fv = events(h, 'final_verify');
    assert.equal(fv.length, 1);
    assert.equal(fv[0].reason, 'finished', 'the stop was kept whole after the check, so the verdict landed');
    // Checking time is 1000 − check (≥400) − stop (300) ≤ 300 ms. Sized as if the check took no time, it would be 700 ms
    // and the session would overrun its window into the deadline margin.
    assert.ok(finalizeAt - startAt < 500, `checking time ${finalizeAt - startAt} ms came out of the window, not on top of it`);
    assert.deepEqual(h.store.meta.dod.map((d) => d.status), ['pass', 'pass']);
  } finally {
    h.cleanup();
  }
});

test('a later round that could not check a criterion keeps the earlier verdict as a note; leftovers belong to their own round', async () => {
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
      return { declare: 'done' };
    },
    worker: (t, cwd) => {
      write(cwd, t.title === 'fix d2' ? 'fixed.txt' : 'out.txt', 'ready');
      return done();
    },
    finalVerifier: (c) =>
      c.call === 1
        ? { items: [{ id: 'd1', status: 'pass', evidence: 'exists' }, { id: 'd2', status: 'fail', evidence: 'lacks ready' }], notChecked: ['an old leftover'] }
        : { items: [{ id: 'd1', status: 'unchecked', evidence: 'ran out of time' }, { id: 'd2', status: 'pass', evidence: 'fixed' }] },
  });
  try {
    assert.equal(await h.orch.run(), 'completed', String(h.store.meta.stopReason));
    assert.equal(h.finalPrompts.length, 2);
    const [d1, d2] = h.store.meta.dod;
    assert.equal(d1.status, 'unknown', 'fix tasks ran since the earlier pass, so it is unknown now');
    assert.equal(d1.evidence, 'Earlier round: pass: exists. Not re-checked: ran out of time');
    assert.equal(d2.status, 'pass');
    assert.deepEqual(h.store.meta.finalVerify?.notChecked, [], 'round 2 left nothing over; round 1’s list is gone');
    const report = fs.readFileSync(h.store.paths.report, 'utf8');
    assert.match(report, /❔ out\.txt exists\n {2}- note: Earlier round: pass: exists\. Not re-checked: ran out of time/);
    assert.doesNotMatch(report, /an old leftover/);
  } finally {
    h.cleanup();
  }
});

test('a round that delivers no report clears the previous round’s leftovers (they described an older branch)', async () => {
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
      return { declare: 'done' };
    },
    worker: (t, cwd) => {
      write(cwd, t.title === 'fix d2' ? 'fixed.txt' : 'out.txt', 'ready');
      return done();
    },
    finalVerifier: (c) => (c.call === 1 ? { items: [{ id: 'd1', status: 'pass', evidence: 'exists' }, { id: 'd2', status: 'fail', evidence: 'lacks ready' }], notChecked: ['an old leftover'] } : 'no-report'),
  });
  try {
    assert.equal(await h.orch.run(), 'completed', String(h.store.meta.stopReason));
    assert.equal(h.store.meta.finalVerify, undefined);
    assert.doesNotMatch(fs.readFileSync(h.store.paths.report, 'utf8'), /an old leftover/);
  } finally {
    h.cleanup();
  }
});

test('final verification is told which cited URLs no web_fetch in the run opened, and RUN_REPORT.md counts them', async () => {
  const h = await makeHarness({
    workers: 1,
    planner: (n, { board, store }) => {
      if (n === 1) {
        store.update({ dod: dod2(), deliverables: ['REPORT.md — the answer, with citations'] });
        board.add([task('make report', { touches: ['REPORT.md'] })]);
        return;
      }
      return { declare: 'REPORT.md written' };
    },
    worker: (_t, cwd) => {
      write(cwd, 'REPORT.md', 'Claim A [1]. Claim B [2].\n\n[1] https://www.a.example/paper/\n[2] https://b.example/blog.\n');
      // The worker's session log: one web_fetch that opened only the first source.
      const dir = path.join(h.store.paths.sessions, 't1-a1');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 's.jsonl'), JSON.stringify({ type: 'message', timestamp: new Date().toISOString(), message: { role: 'toolResult', toolCallId: 'c1', toolName: 'web_fetch', content: [{ type: 'text', text: 'page' }], details: { pages: [{ url: 'https://a.example/paper', status: 'ok', code: 200 }] }, isError: false } }) + '\n');
      return done();
    },
    finalVerifier: passAll,
  });
  try {
    assert.equal(await h.orch.run(), 'completed');
    assert.match(h.finalPrompts[0], /Of 2 URLs cited in the deliverables, 1 was never opened with web_fetch during this run/);
    assert.match(h.finalPrompts[0], /- https:\/\/b\.example\/blog\n/);
    assert.doesNotMatch(h.finalPrompts[0], /- https:\/\/www\.a\.example/, 'the opened one (www and slash aside) is not listed');
    assert.deepEqual(h.store.meta.citations, { cited: 2, unopenedCount: 1, unopened: ['https://b.example/blog'] });
    assert.deepEqual(h.events().filter((e) => e.type === 'quote_check_final').map((e) => [e.path, e.checked]), [['REPORT.md', 0]], 'every round, quotes or not: `ira stats` shows the last');
    assert.equal(h.store.meta.quotes, undefined);
    assert.match(fs.readFileSync(h.store.paths.report, 'utf8'), /\*\*Citations:\*\* 1 of 2 cited URLs were opened during the run\. Never opened \(check these claims first\):\n- https:\/\/b\.example\/blog/);
    const stats = fs.readFileSync(h.store.paths.report, 'utf8').split('## Stats')[1];
    assert.match(stats, /- Cited URLs opened during the run: 1\/2 \(50%\)/, 'the health lines are written at wrap-up');
    assert.match(stats, /- Trouble: none/);
  } finally {
    h.cleanup();
  }
});

test('final verification is told which quotes in the main deliverable no page says, where the pages are saved, and RUN_REPORT.md lists them first', async () => {
  const h = await makeHarness({
    workers: 1,
    planner: (n, { board, store }) => {
      if (n === 1) {
        store.update({ dod: dod2(), deliverables: ['REPORT.md — the answer', 'notes/'] });
        board.add([task('make report', { touches: ['REPORT.md', 'notes/'], instructions: 'Open with the brief: "answer in plain words please".' })]);
        return;
      }
      return { declare: 'REPORT.md written' };
    },
    worker: (_t, cwd) => {
      write(cwd, 'REPORT.md', '# Answer\n\nOwners say "it ran quietly for six summers". Experts say "the warranty covers ten years". Forums: "service was slow but fair". The brief: "answer in plain words please".\n');
      write(cwd, 'notes/n.md', 'Also "a note quote that is nowhere at all".');
      fs.mkdirSync(h.store.paths.pages, { recursive: true });
      fs.writeFileSync(path.join(h.store.paths.pages, 'p1.md'), '---\nurl: https://a.example/review\ntitle: "A review"\nstatus: ok\n---\n\nIt ran quietly for six summers.\n');
      const dir = path.join(h.store.paths.sessions, 't1-a1');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 's.jsonl'), JSON.stringify({ type: 'message', message: { role: 'toolResult', toolCallId: 'c1', toolName: 'web_search', isError: false, content: [{ type: 'text', text: '1. A forum - service was slow but fair, they said' }] } }) + '\n');
      return done();
    },
    finalVerifier: passAll,
  });
  try {
    assert.equal(await h.orch.run(), 'completed');
    const p = h.finalPrompts[0];
    assert.match(p, /# Quotes in REPORT\.md not found word for word \(IRA's check\)\nOf 4 quotes/);
    assert.match(p, /On nothing the run read \(1\)[^\n]*\n- "the warranty covers ten years"\n/);
    assert.match(p, /Only in search snippets \(1\)[^\n]*\n- "service was slow but fair"\n/);
    assert.doesNotMatch(p, /a note quote/, 'the main deliverable only: the notes were checked when their task settled');
    assert.ok(p.includes(`# Pages this run read\nAll 1 are saved whole in ${h.store.paths.pages}, one file each; ${h.store.paths.pagesIndex} lists`));
    assert.equal(fs.readFileSync(h.store.paths.pagesIndex, 'utf8'), 'file\tstatus\turl\ttitle\np1.md\tok\thttps://a.example/review\tA review\n');
    assert.deepEqual(h.store.meta.quotes, { path: 'REPORT.md', checked: 4, notFoundCount: 1, notFound: ['the warranty covers ten years'], snippetCount: 1, snippetOnly: ['service was slow but fair'] });
    const ev = h.events().find((e) => e.type === 'quote_check_final');
    assert.deepEqual([ev.path, ev.checked, ev.notFound, ev.snippetOnly], ['REPORT.md', 4, 1, 1], "a quote of the task's own instructions is not flagged");
    const md = fs.readFileSync(h.store.paths.report, 'utf8');
    assert.match(md, /\*\*Check first\*\*[^\n]*2 quotes on no page the run read/);
    assert.match(md, /\*\*Quotes:\*\* 2 of 4 quotes in REPORT\.md are on no page the run read\. Check these first:\nOn nothing the run read \(1\)[^\n]*\n- "the warranty covers ten years"\nOnly in search snippets \(1\)[^\n]*\n- "service was slow but fair"/);
  } finally {
    h.cleanup();
  }
});

test('`ira stop --now` during final verification stops it at once (the work loop is not ticking there)', async () => {
  const h = await makeHarness({
    workers: 1,
    redTeam: () => [],
    planner: (n, { board, store }) => {
      if (n === 1) {
        store.update({ dod: dod2() });
        board.add([task('make out', { touches: ['out.txt'] })]);
        return;
      }
      return { declare: 'done' };
    },
    worker: (_t, cwd) => {
      write(cwd, 'out.txt', 'ready');
      return done();
    },
    finalVerifier: async ({ agent }) => {
      setTimeout(() => fs.writeFileSync(h.store.paths.stopFlag, 'now'), 200);
      await agent.idle(6000); // a long verification
      return 'no-report' as const;
    },
  });
  try {
    const t0 = Date.now();
    assert.equal(await h.orch.run(), 'stopped', 'an aborted verification is not a pass');
    assert.ok(Date.now() - t0 < 3000, `ended after ${Date.now() - t0} ms`);
    assert.equal(h.store.meta.stopReason, 'stopped by user');
    assert.ok(!h.store.meta.redTeam.ran, 'no red team after a stop');
    assert.match(fs.readFileSync(h.store.paths.report, 'utf8'), /Red team: not run \(the run ended before it\)\./);
  } finally {
    h.cleanup();
  }
});

test('a plain `ira stop` during final verification lets it finish, then wraps up as stopped without a red team', async () => {
  let redTeams = 0;
  const h = await makeHarness({
    workers: 1,
    planner: (n, { board, store }) => {
      if (n === 1) {
        store.update({ dod: dod2() });
        board.add([task('make out', { touches: ['out.txt'] })]);
        return;
      }
      return { declare: 'done' };
    },
    worker: (_t, cwd) => {
      write(cwd, 'out.txt', 'ready');
      return done();
    },
    finalVerifier: async (c) => {
      fs.writeFileSync(h.store.paths.stopFlag, '');
      await sleep(300);
      return passAll(c);
    },
    redTeam: () => {
      redTeams++;
      return [];
    },
  });
  try {
    assert.equal(await h.orch.run(), 'stopped');
    assert.equal(h.store.meta.stopReason, 'stopped by user');
    assert.deepEqual(h.store.meta.dod.map((d) => d.status), ['pass', 'pass'], 'the check it was running finished');
    assert.equal(redTeams, 0);
  } finally {
    h.cleanup();
  }
});

test('`ira stop --now` also ends wrap-up’s final verification, which runs on its own timeout', async () => {
  const h = await makeHarness({
    workers: 1,
    deadlineMs: 6000,
    cfg: { wrapUp: { reserveMinMs: 5000, reserveFraction: 0, workerGraceMs: 150, hardStopMs: 0, finalVerifyMarginMs: 100, finalVerifyFraction: 0, finalVerifyMinMs: 4000, finalVerifyMaxMs: 4000 }, budgets: { finalizeGraceMs: 150 } },
    planner: (n, { board, store }) => {
      if (n === 1) {
        store.update({ dod: dod2(), deliverables: ['out.txt'] });
        board.add([task('make out', { touches: ['out.txt'] })]);
      }
    },
    worker: (_t, cwd) => {
      write(cwd, 'out.txt', 'ready');
      return done();
    },
    finalVerifier: async ({ agent }) => {
      setTimeout(() => fs.writeFileSync(h.store.paths.stopFlag, 'now'), 200);
      await agent.idle(6000);
      return 'no-report' as const;
    },
  });
  try {
    const t0 = Date.now();
    assert.equal(await h.orch.run(), 'stopped');
    assert.ok(Date.now() - t0 < 2500, `ended after ${Date.now() - t0} ms`);
    assert.ok(fs.existsSync(h.store.paths.report));
  } finally {
    h.cleanup();
  }
});

test('`ira stop` during the red team: its findings do not reopen the run; --now records it as stopped, not clean', async () => {
  for (const now of [false, true]) {
    const h = await makeHarness({
      workers: 1,
      planner: (n, { board, store }) => {
        if (n === 1) {
          store.update({ dod: dod2() });
          board.add([task('make out', { touches: ['out.txt'] })]);
          return;
        }
        return { declare: 'done' };
      },
      worker: (_t, cwd) => {
        write(cwd, 'out.txt', 'ready');
        return done();
      },
      finalVerifier: passAll,
      redTeam: async ({ agent }) => {
        fs.writeFileSync(h.store.paths.stopFlag, now ? 'now' : '');
        if (now) {
          await agent.idle(6000);
          return 'no-report' as const;
        }
        await sleep(300); // the watcher sees the flag while the red team is still working
        return [finding('Crashes on empty input', 'high')];
      },
    });
    try {
      const t0 = Date.now();
      assert.equal(await h.orch.run(), 'stopped', `now=${now}`);
      assert.ok(Date.now() - t0 < 3000);
      assert.ok(!h.events().some((e) => e.type === 'task_start' && e.id !== 't1'), 'no fix task ran');
      const report = fs.readFileSync(h.store.paths.report, 'utf8');
      if (now) {
        assert.equal(h.store.meta.redTeam.stopped, true);
        assert.match(report, /Red team: stopped before it reported\./);
      } else {
        assert.doesNotMatch(report, /\*\*Red team:\*\* stopped/);
        assert.equal(h.finalPrompts.length, 1, 'wrap-up does not verify a stopped run again');
      }
    } finally {
      h.cleanup();
    }
  }
});

test('a server outage during final verification is not a pass: the run waits for the server and verifies again', async () => {
  let outage = false;
  const h = await makeHarness({
    workers: 1,
    serverUp: async () => !outage,
    waitServer: async () => {
      outage = false;
      return true;
    },
    planner: (n, { board, store }) => {
      if (n === 1) {
        store.update({ dod: dod2() });
        board.add([task('make out', { touches: ['out.txt'] })]);
        return;
      }
      return { declare: 'done' };
    },
    worker: (_t, cwd) => {
      write(cwd, 'out.txt', 'ready');
      return done();
    },
    finalVerifier: (c) => {
      if (c.call === 1) {
        outage = true;
        return 'server-error';
      }
      return passAll(c);
    },
  });
  try {
    assert.equal(await h.orch.run(), 'completed');
    assert.equal(h.finalPrompts.length, 2, 'verified again once the server was back');
    assert.deepEqual(h.store.meta.dod.map((d) => d.status), ['pass', 'pass']);
    assert.ok(h.events().some((e) => e.type === 'server_up'));
  } finally {
    h.cleanup();
  }
});

test('a red team that finishes too late to fix anything does not reopen a verified run', async () => {
  const h = await makeHarness({
    workers: 1,
    planner: (n, { board, store }) => {
      if (n === 1) {
        store.update({ dod: dod2() });
        board.add([task('make out', { touches: ['out.txt'] })]);
        return;
      }
      return { declare: 'done' };
    },
    worker: (_t, cwd) => {
      write(cwd, 'out.txt', 'ready');
      return done();
    },
    finalVerifier: passAll,
    redTeam: ({ }) => {
      // The red team took long: only 5 min are left when it reports (less than the reserve + 10 min a fix needs).
      h.store.update({ deadline: new Date(Date.now() + 5 * 60_000).toISOString() });
      return [finding('Crashes on empty input', 'high')];
    },
  });
  try {
    assert.equal(await h.orch.run(), 'completed', 'still the verified, completed run');
    assert.equal(h.finalPrompts.length, 1, 'no second verification of an unchanged branch');
    assert.ok(h.board.all().some((t) => t.title.startsWith('Fix:') && t.status === 'pending'), 'the fix task is left for review');
    assert.ok(!h.events().some((e) => e.type === 'task_start' && e.id !== 't1'));
    const report = fs.readFileSync(h.store.paths.report, 'utf8');
    assert.match(report, /⚠️ \*\*All 2 criteria passed the final check\*\*, but the red team found 1 material problem too late to fix/, 'no tick over an open problem');
    assert.match(report, /Red team: ran, 1 finding, 0 of 1 fix task done\./);
    assert.match(report, /Fix tasks: t2 \(queued too late to run: not done\)/);
  } finally {
    h.cleanup();
  }
});

test('a red team that loses the server runs again once it is back, without verifying the unchanged branch again', async () => {
  let outage = false;
  const h = await makeHarness({
    workers: 1,
    serverUp: async () => !outage,
    waitServer: async () => {
      outage = false;
      return true;
    },
    planner: (n, { board, store }) => {
      if (n === 1) {
        store.update({ dod: dod2() });
        board.add([task('make out', { touches: ['out.txt'] })]);
        return;
      }
      return { declare: 'done' };
    },
    worker: (_t, cwd) => {
      write(cwd, 'out.txt', 'ready');
      return done();
    },
    finalVerifier: passAll,
    redTeam: ({ call }) => {
      if (call === 1) {
        outage = true;
        return 'server-error';
      }
      return [];
    },
  });
  try {
    assert.equal(await h.orch.run(), 'completed');
    assert.equal(h.redPrompts.length, 2, 'the red team ran again');
    assert.equal(h.finalPrompts.length, 1, 'the verdict was reused');
    assert.ok(h.events().some((e) => e.type === 'final_verify_reused'));
    assert.equal(h.store.meta.redTeam.ran, true);
  } finally {
    h.cleanup();
  }
});

test('a declaration after a failed round whose fixes all failed is verified again, not given the old verdict', async () => {
  const h = await makeHarness({
    workers: 1,
    cfg: { maxAttempts: 1 },
    planner: (n, { board, store, prompt }) => {
      if (n === 1) {
        store.update({ dod: dod2() });
        board.add([task('make out', { touches: ['out.txt'] })]);
        return;
      }
      if (/FINAL VERIFICATION FAILED/.test(prompt) && !board.all().some((t) => t.title === 'fix d2')) return void board.add([task('fix d2', { touches: ['fixed.txt'] })]);
      return { declare: 'done' };
    },
    worker: (t, cwd) => {
      if (t.title === 'fix d2') return done('could not'); // changes nothing: fails, nothing merges
      write(cwd, 'out.txt', 'ready');
      return done();
    },
    finalVerifier: (c) => (c.call === 1 ? { items: [{ id: 'd1', status: 'pass', evidence: 'ok' }, { id: 'd2', status: 'fail', evidence: 'not yet' }] } : passAll(c)),
  });
  try {
    await h.orch.run();
    assert.ok(h.finalPrompts.length >= 2, 'checked again');
    assert.ok(!h.events().some((e) => e.type === 'final_verify_reused'));
  } finally {
    h.cleanup();
  }
});

test('a verification that failed open is not reused after the red team loses the server', async () => {
  let outage = false;
  const h = await makeHarness({
    workers: 1,
    serverUp: async () => !outage,
    waitServer: async () => {
      outage = false;
      return true;
    },
    planner: (n, { board, store }) => {
      if (n === 1) {
        store.update({ dod: dod2() });
        board.add([task('make out', { touches: ['out.txt'] })]);
        return;
      }
      return { declare: 'done' };
    },
    worker: (_t, cwd) => {
      write(cwd, 'out.txt', 'ready');
      return done();
    },
    finalVerifier: (c) => (c.call === 1 ? ('no-report' as const) : passAll(c)), // round 1 checked nothing
    redTeam: ({ call }) => {
      if (call === 1) {
        outage = true;
        return 'server-error';
      }
      return [];
    },
  });
  try {
    assert.equal(await h.orch.run(), 'completed');
    assert.equal(h.finalPrompts.length, 2, 'verified for real once the server was back');
    assert.deepEqual(h.store.meta.dod.map((d) => d.status), ['pass', 'pass']);
  } finally {
    h.cleanup();
  }
});

test('wrap-up final verification cut short by the server: the report says the criteria were not checked', async () => {
  let up = true;
  const h = await makeHarness({
    workers: 1,
    serverUp: async () => up,
    planner: (n, { board, store }) => {
      if (n === 1) {
        store.update({ dod: dod2(), deliverables: ['out.txt'] });
        board.add([task('make out', { touches: ['out.txt'] })]);
      }
      // never declares: the run stalls and wrap-up verifies
    },
    worker: (_t, cwd) => {
      write(cwd, 'out.txt', 'ready');
      return done();
    },
    finalVerifier: () => {
      up = false;
      return 'server-error';
    },
  });
  try {
    assert.equal(await h.orch.run(), 'stopped');
    assert.ok(h.events().some((e) => e.type === 'final_verify_lost_to_server' && e.wrapUp === true));
    assert.match(fs.readFileSync(h.store.paths.report, 'utf8'), /every done-criterion: the model server went away during this check/);
  } finally {
    h.cleanup();
  }
});

test('the "too late to fix" note is on every outcome headline, not only when all criteria passed', async () => {
  const { renderReport } = await import('../src/journal.js');
  const { createRun } = await import('../src/run.js');
  const os = await import('node:os');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ira-late-'));
  try {
    const meta = createRun({ home, objective: 'o', deadline: new Date(Date.now() + 3_600_000), workers: 1 });
    meta.status = 'completed';
    meta.dod = [{ id: 'd1', text: 'a', status: 'pass' }, { id: 'd2', text: 'b', status: 'fail' }];
    meta.redTeam = { ran: true, late: true, findings: ['[high] X'], taskIds: ['t5', 't6'] };
    assert.match(renderReport({ meta, tasks: [], commits: [] }), /⚠️ \*\*1 of 2 criteria passed the final check\*\*, 1 failed; the red team found 2 material problems too late to fix/);
    meta.dod[1].status = 'unknown';
    assert.match(renderReport({ meta, tasks: [], commits: [] }), /⚠️ \*\*1 of 2 criteria passed the final check\*\*, 1 not checked; the red team found 2 material problems too late to fix/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('an older verdict is not reused once a later check of the same head failed open', async () => {
  let outage = false;
  const h = await makeHarness({
    workers: 1,
    cfg: { maxAttempts: 1 },
    serverUp: async () => !outage,
    waitServer: async () => {
      outage = false;
      return true;
    },
    planner: (n, { board, store, prompt }) => {
      if (n === 1) {
        store.update({ dod: dod2() });
        board.add([task('make out', { touches: ['out.txt'] })]);
        return;
      }
      if (/FINAL VERIFICATION FAILED/.test(prompt) && !board.all().some((t) => t.title === 'fix d2')) return void board.add([task('fix d2', { touches: ['fixed.txt'] })]);
      return { declare: 'done' };
    },
    worker: (t, cwd) => {
      if (t.title === 'fix d2') return done('could not'); // fails: the head stays the same
      write(cwd, 'out.txt', 'ready');
      return done();
    },
    finalVerifier: (c) => (c.call === 1 ? { items: [{ id: 'd1', status: 'pass', evidence: 'ok' }, { id: 'd2', status: 'fail', evidence: 'not yet' }] } : c.call === 2 ? ('no-report' as const) : passAll(c)),
    redTeam: ({ call }) => {
      if (call === 1) {
        outage = true;
        return 'server-error';
      }
      return [];
    },
  });
  try {
    await h.orch.run();
    assert.equal(h.finalPrompts.length, 3, 'checked again instead of reusing round 1');
    assert.ok(!h.events().some((e) => e.type === 'final_verify_reused'));
  } finally {
    h.cleanup();
  }
});

test('wrap-up check lost to the server: verdicts from an earlier branch state become unknown, so the headline does not claim them', async () => {
  let up = true;
  const h = await makeHarness({
    workers: 1,
    serverUp: async () => up,
    planner: (n, { board, store }) => {
      if (n === 1) {
        store.update({ dod: dod2(), deliverables: ['out.txt'] });
        board.add([task('make out', { touches: ['out.txt'] })]);
        return;
      }
      if (n === 2) return { declare: 'done' };
      // after the red team's fix: never declares again, so the run stalls and wrap-up checks the new head
    },
    worker: (t, cwd) => {
      write(cwd, t.title.startsWith('Fix') ? 'fix.txt' : 'out.txt', 'ready');
      return done();
    },
    finalVerifier: (c) => {
      if (c.call === 1) return passAll(c);
      up = false;
      return 'server-error';
    },
    redTeam: () => [finding('Crashes on empty input', 'high')],
  });
  try {
    assert.equal(await h.orch.run(), 'stopped');
    assert.deepEqual(h.store.meta.dod.map((d) => d.status), ['unknown', 'unknown']);
    assert.match(h.store.meta.dod[0].evidence!, /^Earlier round: pass: .*Not re-checked since work merged after it\./);
    assert.doesNotMatch(fs.readFileSync(h.store.paths.report, 'utf8'), /✅ \*\*/);
  } finally {
    h.cleanup();
  }
});

test('a wrap-up that cannot check the new head (no time left) does not keep the old verdicts as if they were about it', async () => {
  const h = await makeHarness({
    workers: 1,
    planner: (n, { board, store }) => {
      if (n === 1) {
        store.update({ dod: dod2(), deliverables: ['out.txt'] });
        board.add([task('make out', { touches: ['out.txt'] })]);
        return;
      }
      if (n === 2) return { declare: 'done' };
    },
    worker: (t, cwd) => {
      write(cwd, t.title.startsWith('Fix') ? 'fix.txt' : 'out.txt', 'ready');
      if (t.title.startsWith('Fix')) h.store.update({ deadline: new Date(Date.now() + 1000).toISOString() }); // and then time runs out
      return done();
    },
    finalVerifier: passAll,
    redTeam: () => [finding('Crashes on empty input', 'high')],
  });
  try {
    await h.orch.run();
    assert.equal(h.finalPrompts.length, 1, 'no time to check the fixed branch');
    assert.deepEqual(h.store.meta.dod.map((d) => d.status), ['unknown', 'unknown']);
    assert.ok(h.events().some((e) => e.type === 'verdicts_stale'));
    assert.doesNotMatch(fs.readFileSync(h.store.paths.report, 'utf8'), /✅ \*\*/);
  } finally {
    h.cleanup();
  }
});

test('wrap-up final verifier: the time its session takes to start comes out of checking, not out of the graceful stop', async () => {
  const h: Harness = await makeHarness({
    workers: 1,
    cfg: {
      wrapUp: { reserveMinMs: 15_000, reserveFraction: 0, workerGraceMs: 4000, hardStopMs: 0, finalVerifyMarginMs: 100, finalVerifyFraction: 0, finalVerifyMinMs: 4000, finalVerifyMaxMs: 4000 },
      budgets: { finalizeGraceMs: 1200 },
    },
    planner: (n, { board, store }) => {
      if (n === 1) {
        store.update({ dod: dod2(), deliverables: ['out.txt'] });
        board.add([task('long job')]);
      }
    },
    worker: async (_t, cwd, { agent }) => {
      write(cwd, 'out.txt', 'ready');
      h.endsIn(15_050);
      while (!agent.steers.length && !agent.aborted) await new Promise((r) => setTimeout(r, 5));
      return done('wrapped up when told', { status: 'partial' });
    },
    finalVerifierStartMs: 1500,
    finalVerifierHearsAll: true,
    finalVerifier: async ({ text, prompt, agent }) => {
      if (text === prompt) await agent.idle(10_000); // checks until its budget ends
      if (!/Do not call any tool except report_dod/.test(text)) return 'no-report';
      return { items: [{ id: 'd1', status: 'pass', evidence: 'out.txt exists' }, { id: 'd2', status: 'pass', evidence: 'says ready' }] };
    },
  });
  try {
    assert.equal(await h.orch.run(), 'stopped');
    const fv = events(h, 'final_verify');
    assert.equal(fv.length, 1);
    assert.equal(fv[0].reason, 'finished', 'finalized and delivered: the budget ended before the window did');
    assert.deepEqual(fv[0].items, ['d1:pass', 'd2:pass']);
  } finally {
    h.cleanup();
  }
});

test('verdictHoldMs: up to the margin, never into its last half before the deadline', async () => {
  const { verdictHoldMs } = await import('../src/loop.js');
  assert.equal(verdictHoldMs(20_000, 10_000, 2000), 2000, 'time to spare: the whole margin');
  assert.equal(verdictHoldMs(12_000, 10_000, 2000), 1000, 'the window ends at the margin: half of it stays free');
  assert.equal(verdictHoldMs(10_500, 10_000, 2000), 0, 'already inside it: no hold');
});

test('wrap-up final verifier: the window’s end waits for a report_dod being written, for a limited time; stop --now does not wait', async () => {
  const run = async (marginMs: number, script: (o: { agent: FakeAgent; h: Harness; since: () => number }) => Promise<boolean>) => {
    const h: Harness = await makeHarness({
      workers: 1,
      cfg: {
        wrapUp: { reserveMinMs: 25_000, reserveFraction: 0, workerGraceMs: 4000, hardStopMs: 0, finalVerifyMarginMs: marginMs, finalVerifyFraction: 0, finalVerifyMinMs: 2500, finalVerifyMaxMs: 2500 },
        budgets: { finalizeGraceMs: 300 },
      },
      planner: (n, { board, store }) => {
        if (n === 1) {
          store.update({ dod: dod2(), deliverables: ['out.txt'] });
          board.add([task('long job')]);
        }
      },
      worker: async (_t, cwd, { agent }) => {
        write(cwd, 'out.txt', 'ready');
        h.endsIn(25_050);
        while (!agent.steers.length && !agent.aborted) await new Promise((r) => setTimeout(r, 5));
        return done('wrapped up when told', { status: 'partial' });
      },
      finalVerifier: async ({ agent }) => {
        const t0 = Date.now(); // the window ends at most 2.5 s from here
        agent.startToolCall('report_dod');
        if (!(await script({ agent, h, since: () => Date.now() - t0 }))) return 'no-report';
        return { items: [{ id: 'd1', status: 'pass', evidence: 'exists' }, { id: 'd2', status: 'pass', evidence: 'ready' }] };
      },
    });
    try {
      assert.equal(await h.orch.run(), 'stopped');
      assert.ok(h.store.msUntilDeadline() > 0, 'the run ended before its deadline');
      return { statuses: h.store.meta.dod.map((d) => d.status) };
    } finally {
      h.cleanup();
    }
  };
  // Written past the window's end, within the margin: it lands.
  const held = await run(5000, async ({ agent, since }) => {
    await agent.idle(3500);
    assert.ok(since() > 2500 || agent.aborted);
    return !agent.aborted;
  });
  assert.deepEqual(held.statuses, ['pass', 'pass'], 'held until the verdict landed');
  // Never finishes: cut off once the hold runs out (else it would run the script's 15 s out).
  let cut = 0;
  const capped = await run(600, async ({ agent, since }) => {
    await agent.idle(15_000);
    cut = since();
    return !agent.aborted;
  });
  assert.deepEqual(capped.statuses, ['unknown', 'unknown']);
  assert.ok(cut < 10_000, `the hold is capped (cut off after ${cut} ms)`);
  // `ira stop --now` during the hold cuts it at once.
  let stopped = 0;
  const now = await run(10_000, async ({ agent, h, since }) => {
    await agent.idle(3000);
    if (agent.aborted) return false;
    const at = since();
    fs.writeFileSync(h.store.paths.stopFlag, 'now');
    await agent.idle(15_000);
    stopped = since() - at;
    return !agent.aborted;
  });
  assert.deepEqual(now.statuses, ['unknown', 'unknown']);
  assert.ok(stopped > 0 && stopped < 4000, `stop --now does not wait (${stopped} ms)`);
});

test('a red team that is turned off says so, not that there was no time', async () => {
  const h = await makeHarness({ workers: 1, cfg: { redTeam: { enabled: false } }, planner: planOnceThenDeclare, worker: writer, finalVerifier: passAll });
  try {
    assert.equal(await h.orch.run(), 'completed');
    assert.match(fs.readFileSync(h.store.paths.report, 'utf8'), /✅ \*\*All 2 criteria passed[^]*Red team: not run \(turned off\)\./);
  } finally {
    h.cleanup();
  }
});

test('a red team whose session could not start did not report; it did not find nothing', async () => {
  const h = await makeHarness({ workers: 1, planner: planOnceThenDeclare, worker: writer, finalVerifier: passAll, redTeam: () => [] });
  const start = h.ws.createTaskWorktree.bind(h.ws);
  h.ws.createTaskWorktree = (id: string, ...rest: any[]) => (id === 'redteam' ? Promise.reject(new Error('disk full')) : (start as any)(id, ...rest));
  try {
    assert.equal(await h.orch.run(), 'completed');
    assert.ok(h.events().some((e) => e.type === 'red_team_error'));
    assert.match(fs.readFileSync(h.store.paths.report, 'utf8'), /Red team: ran, but did not report\./);
  } finally {
    h.cleanup();
  }
});

test('a resumed run still knows which branch state its verdicts were about', async () => {
  // The head was only kept in memory: after a restart, work merged and no time to check it, the old passes read as "all passed".
  const h = await makeHarness({
    workers: 1,
    cfg: { finalVerify: { enabled: false } },
    planner: (n, { board, store }) => {
      if (n === 1) {
        store.update({ dod: dod2().map((d) => ({ ...d, status: 'pass' as const, evidence: 'seen' })), deliverables: ['out.txt'], verdictHead: 'feedface' });
        board.add([task('make out', { touches: ['out.txt'] })]);
        return;
      }
      return { declare: 'done' };
    },
    worker: writer,
  });
  try {
    await h.orch.run();
    assert.deepEqual(h.store.meta.dod.map((d) => d.status), ['unknown', 'unknown']);
    assert.match(fs.readFileSync(h.store.paths.report, 'utf8'), /❔ \*\*No criterion was checked\*\*[^]*work merged after the last final check/);
  } finally {
    h.cleanup();
  }
});
