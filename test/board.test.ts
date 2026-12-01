import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Board, isExclusive, isInert, touchesOverlap, type NewTask } from '../src/board.js';
import { formatDuration, nextClockTime, parseDuration, slugify } from '../src/fsutil.js';
import { renderBoard } from '../src/agent/prompts.js';

const nt = (title: string, extra: Partial<NewTask> = {}): NewTask => ({
  title,
  instructions: `do ${title}`,
  doneWhen: `${title} is done`,
  ...extra,
});
const RESULT = { status: 'done' as const, summary: 's', assumptions: [], followups: [] };

test('touchesOverlap: equal, nested and sibling prefixes', () => {
  assert.equal(touchesOverlap(['src/a'], ['src/a']), true);
  assert.equal(touchesOverlap(['src'], ['src/a/b.ts']), true);
  assert.equal(touchesOverlap(['src/a/b.ts'], ['src']), true);
  assert.equal(touchesOverlap(['src/a'], ['src/ab']), false, 'prefix match must be path-segment aware');
  assert.equal(touchesOverlap(['docs/'], ['./docs']), true, 'normalizes ./ and trailing /');
  assert.equal(touchesOverlap(['a'], ['b']), false);
});

test('add: assigns sequential ids, validates required fields and deps', () => {
  const b = new Board();
  const r = b.add([nt('one'), { title: 'bad', instructions: '', doneWhen: '' }, nt('three', { deps: ['t99'] })]);
  assert.deepEqual(r.added.map((t) => t.id), ['t1']);
  assert.equal(r.errors.length, 2);
  assert.match(r.errors[0], /required/);
  assert.match(r.errors[1], /unknown dependency/);
  const r2 = b.add([nt('two', { deps: ['t1'] })]);
  assert.equal(r2.added[0].id, 't2', 'ids keep increasing and never reuse a rejected slot');
});

test('runnable: respects deps and limit, in creation order', () => {
  const b = new Board();
  b.add([nt('a', { touches: ['a'] }), nt('b', { deps: ['t1'], touches: ['b'] }), nt('c', { touches: ['c'] }), nt('d', { touches: ['d'] })]);
  assert.deepEqual(b.runnable(10).map((t) => t.id), ['t1', 't3', 't4'], 't2 waits for t1');
  assert.deepEqual(b.runnable(2).map((t) => t.id), ['t1', 't3']);
  b.start('t1');
  b.complete('t1', RESULT);
  assert.ok(b.runnable(10).map((t) => t.id).includes('t2'), 't2 unblocked once t1 is done');
});

test('runnable: overlapping touches never run together; review tasks with no touches are unconstrained', () => {
  const b = new Board();
  b.add([nt('a', { touches: ['src/auth'] }), nt('b', { touches: ['src/auth/login.ts'] }), nt('c', { touches: ['docs'] }), nt('d', { kind: 'review' })]);
  assert.deepEqual(b.runnable(10).map((t) => t.id), ['t1', 't3', 't4'], 't2 conflicts with t1 inside one batch');
  b.start('t1');
  assert.deepEqual(b.runnable(10).map((t) => t.id), ['t3', 't4'], 't2 still blocked by the RUNNING t1');
  b.complete('t1', RESULT);
  assert.ok(b.runnable(10).map((t) => t.id).includes('t2'));
});

test('runnable: a work task that declares no touches is unknown territory and runs alone', () => {
  const b = new Board();
  b.add([nt('known', { touches: ['notes/a.md'] }), nt('mystery'), nt('other', { touches: ['notes/b.md'] }), nt('look', { kind: 'review' })]);
  // t1 starts; the mystery task conflicts with it, and the younger t3 waits behind the mystery task (no starvation)
  assert.deepEqual(b.runnable(10).map((t) => t.id), ['t1', 't4']);
  b.start('t1');
  assert.deepEqual(b.runnable(10).map((t) => t.id), ['t4'], 'mystery waits while anything that changes files runs');
  b.complete('t1', RESULT);
  assert.deepEqual(b.runnable(10).map((t) => t.id), ['t2', 't4']);
  b.start('t2');
  assert.deepEqual(b.runnable(10).map((t) => t.id), ['t4'], 'and while it runs it blocks every other file-changing task');
  b.add([nt('late', { touches: ['z'] })]);
  assert.deepEqual(b.runnable(10).map((t) => t.id), ['t4']);
  b.complete('t2', RESULT);
  assert.deepEqual(b.runnable(10).map((t) => t.id), ['t3', 't4', 't5'], 'disjoint touched tasks run together again');
});

test('fail: requeues with feedback until maxAttempts, then fails permanently', () => {
  const b = new Board();
  b.add([nt('a', { maxAttempts: 2 })]);
  b.start('t1');
  let t = b.fail('t1', 'tests failed', { feedback: ['npm test: 2 failing'] });
  assert.equal(t.status, 'pending');
  assert.equal(t.attempts, 1);
  assert.deepEqual(t.feedback, ['npm test: 2 failing']);
  b.start('t1');
  t = b.fail('t1', 'still failing');
  assert.equal(t.status, 'failed');
  assert.ok(t.endedAt);
  assert.equal(b.runnable(5).length, 0);
});

test('fail with consumeAttempt:false does not burn an attempt (server outage)', () => {
  const b = new Board();
  b.add([nt('a', { maxAttempts: 1 })]);
  b.start('t1');
  const t = b.fail('t1', 'model server down', { consumeAttempt: false });
  assert.equal(t.status, 'pending', 'would be failed if the attempt had been consumed');
  assert.equal(t.attempts, 0);
});

test('failed/cancelled dependencies make dependents blocked, not runnable', () => {
  const b = new Board();
  b.add([nt('a', { maxAttempts: 1 }), nt('b', { deps: ['t1'] }), nt('c', { deps: ['t2'] })]);
  b.start('t1');
  b.fail('t1', 'nope');
  assert.deepEqual(b.blocked().map((t) => t.id), ['t2']);
  assert.equal(b.runnable(5).length, 0);
  assert.equal(b.isIdle(), true, 'nothing can run: planner must act');
});

test('cancel/update only touch pending tasks; running cannot be cancelled', () => {
  const b = new Board();
  b.add([nt('a'), nt('b')]);
  b.start('t1');
  assert.throws(() => b.cancel('t1'), /abort it first/);
  assert.throws(() => b.update('t1', { title: 'x' }), /status is running/);
  assert.equal(b.cancel('t2').status, 'cancelled');
  assert.throws(() => b.update('t2', { deps: ['t2'] }), /status is cancelled/);
  b.add([nt('c')]);
  assert.throws(() => b.update('t3', { deps: ['t3'] }), /invalid dependency/);
  assert.equal(b.update('t3', { touches: ['./x/'] }).touches[0], 'x');
});

test('JSON round trip + recoverInterrupted returns running tasks to pending without burning attempts', () => {
  const b = new Board();
  b.add([nt('a'), nt('b')]);
  b.start('t1');
  const copy = Board.fromJSON(JSON.parse(JSON.stringify(b.toJSON())));
  assert.equal(copy.get('t1')?.status, 'running');
  const recovered = copy.recoverInterrupted();
  assert.deepEqual(recovered.map((t) => t.id), ['t1']);
  assert.equal(copy.get('t1')?.status, 'pending');
  assert.equal(copy.get('t1')?.attempts, 0);
  assert.equal(copy.add([nt('c')]).added[0].id, 't3', 'sequence survives the round trip');
});

test('counts and isIdle', () => {
  const b = new Board();
  assert.equal(b.isIdle(), true);
  b.add([nt('a')]);
  assert.equal(b.isIdle(), false);
  b.start('t1');
  assert.equal(b.isIdle(), false, 'running work means not idle');
  b.complete('t1', RESULT, 'abc123');
  assert.deepEqual(b.counts(), { pending: 0, running: 0, done: 1, failed: 0, cancelled: 0 });
  assert.equal(b.isIdle(), true);
});

test('fsutil: parseDuration / formatDuration / slugify / nextClockTime', () => {
  assert.equal(parseDuration('30s'), 30_000);
  assert.equal(parseDuration('1.5h'), 5_400_000);
  assert.equal(parseDuration('45m'), 2_700_000);
  assert.equal(parseDuration('250'), 250);
  assert.equal(parseDuration('soon'), undefined);
  assert.equal(formatDuration(3_725_000), '1h02m');
  assert.equal(formatDuration(65_000), '1m05s');
  assert.equal(slugify('Compare A vs. B!! (fast)'), 'compare-a-vs-b-fast');
  assert.equal(slugify('???'), 'run');

  const now = new Date(2026, 10, 15, 23, 0, 0);
  const t = nextClockTime('07:30', now)!;
  assert.equal(t.getDate(), 16, 'rolls to tomorrow when the time has passed');
  assert.equal(t.getHours(), 7);
  assert.equal(nextClockTime('23:30', now)!.getDate(), 15, 'same day when still ahead');
  assert.equal(nextClockTime('25:00', now), undefined);
});

test('add: a task with the same title as a pending/running/done task is rejected as a duplicate; failed/cancelled may be re-planned', () => {
  const b = new Board();
  assert.equal(b.add([nt('Research the API')]).added.length, 1);
  // the identical call repeated verbatim (a model quirk observed live)
  const again = b.add([nt('Research the API'), nt('  research   THE api ')]);
  assert.equal(again.added.length, 0);
  assert.match(again.errors[0], /duplicate of t1 \(pending, same title\)/);
  assert.equal(b.all().length, 1);

  b.start('t1');
  assert.match(b.add([nt('Research the API')]).errors[0], /duplicate of t1 \(running/);
  b.complete('t1', RESULT);
  assert.match(b.add([nt('Research the API')]).errors[0], /duplicate of t1 \(done/);

  b.add([nt('Flaky job', { maxAttempts: 1 })]);
  b.start('t2');
  b.fail('t2', 'nope');
  assert.equal(b.get('t2')!.status, 'failed');
  assert.equal(b.add([nt('Flaky job')]).added.length, 1, 'a failed task can be re-planned under the same title');

  b.add([nt('Obsolete')]);
  b.cancel('t4');
  assert.equal(b.add([nt('Obsolete')]).added.length, 1, 'so can a cancelled one');
  // duplicates inside a single batch are caught too
  const batch = new Board().add([nt('Same'), nt('Same')]);
  assert.deepEqual([batch.added.length, batch.errors.length], [1, 1]);
});

test('renderBoard shows touches of pending and running tasks so the planner can avoid overlap', () => {
  const b = new Board();
  b.add([nt('edit report', { touches: ['REPORT.md'] }), nt('later', { deps: ['t1'], touches: ['docs', 'README.md'] }), nt('free'), nt('look', { kind: 'review' }), nt('all', { touches: ['.'] })]);
  b.start('t1');
  const text = renderBoard(b);
  assert.match(text, /t1 \[running\] edit report \[touches: REPORT\.md\]/);
  assert.match(text, /t2 \[pending\] later \(after t1\) \[touches: docs, README\.md\]/);
  assert.match(text, /t3 \[pending\] free \[touches: everything — runs alone\]$/m, 'a serialized task says so, or the planner assumes it runs in parallel');
  assert.match(text, /t4 \[pending\] look$/m, 'an inspect-only review task is not serialized');
  assert.match(text, /t5 \[pending\] all \[touches: everything — runs alone\]$/m);
});

test('touches "." means the whole tree; isExclusive / isInert; ready() ignores conflicts', () => {
  assert.equal(touchesOverlap(['.'], ['src/a.ts']), true);
  assert.equal(touchesOverlap(['./'], ['docs']), true);
  assert.equal(isExclusive({ kind: 'work', touches: [] }), true);
  assert.equal(isExclusive({ kind: 'work', touches: ['.'] }), true);
  assert.equal(isExclusive({ kind: 'work', touches: ['notes/a.md'] }), false);
  assert.equal(isExclusive({ kind: 'review', touches: [] }), false);
  assert.equal(isInert({ kind: 'review', touches: [] }), true);
  const b = new Board();
  b.add([nt('a', { touches: ['x'] }), nt('b', { touches: ['x'] }), nt('c', { deps: ['t1'], touches: ['y'] })]);
  b.start('t1');
  assert.deepEqual(b.ready().map((t) => t.id), ['t2'], 'held back by a conflict still counts as queued; unmet deps do not');
  assert.deepEqual(b.runnable(5).map((t) => t.id), []);
});

test('runnable: an exclusive task is not starved by younger tasks that keep filling the free slots', () => {
  // The live run: t1 (touched) runs, t2 must run alone, the planner keeps adding small touched follow-ups.
  const b = new Board();
  b.add([nt('extract', { touches: ['PLAN_SUMMARY.md'] }), nt('baseline research'), nt('look', { kind: 'review' })]);
  assert.deepEqual(b.runnable(2).map((t) => t.id), ['t1', 't3'], 'inert review tasks are never held back');
  b.start('t1');
  b.add([nt('follow-up 1', { touches: ['notes/safety.md'] })]);
  assert.deepEqual(b.runnable(2).map((t) => t.id), ['t3'], 'a younger file-changing task must not jump ahead of the waiting exclusive t2');
  b.complete('t1', RESULT);
  assert.deepEqual(b.runnable(2).map((t) => t.id), ['t2', 't3'], 't2 starts as soon as the running work drains');
  b.start('t2');
  assert.deepEqual(b.runnable(2).map((t) => t.id), ['t3'], 'while it runs it still runs alone');
  b.complete('t2', RESULT);
  assert.deepEqual(b.runnable(2).map((t) => t.id), ['t3', 't4']);
});

test('deliverablePath: the leading relative path of a deliverable line, or nothing', async () => {
  const { deliverablePath } = await import('../src/board.js');
  assert.equal(deliverablePath('REPORT.md — single deliverable: critical path, matrix'), 'REPORT.md');
  assert.equal(deliverablePath('`src/cli.ts`: the new flag'), 'src/cli.ts');
  assert.equal(deliverablePath('notes/ — one file per stream'), 'notes');
  assert.equal(deliverablePath('**results/bench.csv**'), 'results/bench.csv');
  assert.equal(deliverablePath('A short written verdict'), undefined, 'free text is not tracked');
  assert.equal(deliverablePath('/etc/passwd'), undefined);
  assert.equal(deliverablePath('../outside.md'), undefined);
  assert.equal(deliverablePath(''), undefined);
});

test('mayTouch + runnable filter', async () => {
  const { mayTouch } = await import('../src/board.js');
  assert.equal(mayTouch({ kind: 'work', touches: ['REPORT.md'] }, ['REPORT.md']), true);
  assert.equal(mayTouch({ kind: 'work', touches: ['notes/a.md'] }, ['REPORT.md']), false);
  assert.equal(mayTouch({ kind: 'work', touches: [] }, ['REPORT.md']), true, 'no touches = may change anything');
  assert.equal(mayTouch({ kind: 'review', touches: [] }, ['REPORT.md']), false);
  const b = new Board();
  b.add([nt('a', { touches: ['a'] }), nt('b', { touches: ['b'] })]);
  assert.deepEqual(b.runnable(5, (t) => t.title === 'b').map((t) => t.id), ['t2']);
});

test('addTaskBatch (add_tasks, propose_plan) refuses a work task without touches; ["."] and review tasks are fine', async () => {
  const { addTaskBatch } = await import('../src/agent/tools.js');
  const b = new Board();
  const r = addTaskBatch(b, [
    { title: 'research knx', instructions: 'i', doneWhen: 'd' },
    { title: 'refactor all', instructions: 'i', doneWhen: 'd', touches: ['.'] },
    { title: 'inspect', instructions: 'i', doneWhen: 'd', kind: 'review' },
    { title: 'blank', instructions: 'i', doneWhen: 'd', touches: ['  '] },
    { title: 'after the refused one', instructions: 'i', doneWhen: 'd', touches: ['x'], after: [0] },
  ]);
  assert.deepEqual(r.created.map((c) => c?.id), [undefined, 't1', 't2', undefined, undefined]);
  assert.equal(r.errors.length, 3);
  assert.match(r.errors[0], /research knx.*must name the files.*\["\."\]/);
  assert.deepEqual(b.get('t1')!.touches, [''], '"." is stored as the whole tree');
  assert.equal(isExclusive(b.get('t1')!), true);
});

test('a blank touches entry is dropped: it must not turn a one-file task into a whole-tree task', () => {
  const b = new Board();
  b.add([nt('one file', { touches: ['notes/knx.md', '', '  '] })]);
  assert.deepEqual(b.get('t1')!.touches, ['notes/knx.md']);
  assert.equal(isExclusive(b.get('t1')!), false);
});

test('worker prompt names whole-tree touches instead of printing a blank list', async () => {
  const { buildWorkerPrompt } = await import('../src/agent/prompts.js');
  const b = new Board();
  b.add([nt('all', { touches: ['.'] }), nt('one', { touches: ['a.md'] })]);
  const ctx = { meta: { objective: 'o', dod: [], deliverables: [] } };
  const budget = { outputTokens: 1000, toolCalls: 5 };
  assert.match(buildWorkerPrompt(ctx, b.get('t1')!, budget), /Expected to touch: anything \(this task runs alone\)/);
  assert.match(buildWorkerPrompt(ctx, b.get('t2')!, budget), /Expected to touch: a\.md/);
});

test('cannotStart: pending tasks behind a failed or cancelled dependency, transitively', () => {
  const b = new Board();
  b.add([
    { title: 'synth', instructions: 'i', doneWhen: 'd', touches: ['R.md'], maxAttempts: 1 },
    { title: 'qa', instructions: 'i', doneWhen: 'd', touches: ['R.md'], deps: ['t1'] },
    { title: 'polish', instructions: 'i', doneWhen: 'd', touches: ['R.md'], deps: ['t2'] },
    { title: 'other', instructions: 'i', doneWhen: 'd', touches: ['o.md'] },
  ]);
  assert.deepEqual(b.cannotStart(), [], 'nothing failed yet');
  b.start('t1');
  assert.equal(b.fail('t1', 'No files were changed').status, 'failed');
  assert.deepEqual(b.cannotStart().map((t) => t.id), ['t2', 't3'], 'qa directly, polish through qa');
  assert.deepEqual(b.blocked().map((t) => t.id), ['t2'], 'blocked() stays direct');
});

test('update rejects a dependency that would create a cycle (direct or transitive), and names it', () => {
  const b = new Board();
  b.add([nt('a')]);
  b.add([nt('b', { deps: ['t1'] })]);
  b.add([nt('c', { deps: ['t2'] })]);
  assert.throws(() => b.update('t1', { deps: ['t2'] }), /dependency t2 would create a cycle: t1 → t2 → t1/);
  assert.throws(() => b.update('t1', { deps: ['t3'] }), /cycle: t1 → t3 → t2 → t1/);
  assert.deepEqual(b.get('t1')!.deps, [], 'nothing changed');
  b.update('t3', { deps: ['t1', 't2'] }); // a diamond is fine
  assert.deepEqual(b.get('t3')!.deps, ['t1', 't2']);
});

test('fail only applies to a running attempt: a crash after complete() cannot turn merged work back into a retry', () => {
  const b = new Board();
  b.add([nt('a')]);
  assert.throws(() => b.fail('t1', 'x'), /cannot fail t1: status is pending/);
  b.start('t1');
  b.complete('t1', { status: 'done', summary: 's', assumptions: [], followups: [] });
  assert.throws(() => b.fail('t1', 'internal error'), /cannot fail t1: status is done/);
  assert.equal(b.get('t1')!.status, 'done');
});

test('worker prompt lists the three newest displaced saves and says how many older ones there are, and where', async () => {
  const { buildWorkerPrompt } = await import('../src/agent/prompts.js');
  const b = new Board();
  b.add([nt('one', { touches: ['a.md'] })]);
  const ctx = { meta: { objective: 'o', dod: [], deliverables: [] } } as any;
  const displaced = [1, 2, 3, 4, 5].map((k) => `/run/.ira/attempts/t1-a1.${k}.patch`);
  const p = buildWorkerPrompt(ctx, b.get('t1')!, { outputTokens: 1000, toolCalls: 5 }, { applied: true, patch: '/run/.ira/attempts/t1-a1.patch', displaced });
  assert.match(p, /also kept \(they may already be in this checkout\): \/run\/\.ira\/attempts\/t1-a1\.3\.patch, \S+t1-a1\.4\.patch, \S+t1-a1\.5\.patch \(and 2 older ones in \/run\/\.ira\/attempts\)/);
});

test('mainDeliverable: the first declared deliverable that names a file', async () => {
  const { mainDeliverable } = await import('../src/board.js');
  assert.equal(mainDeliverable(['A written verdict, cited', '`REPORT.md` — the answer', 'notes/']), 'REPORT.md');
  assert.equal(mainDeliverable(['only prose']), undefined);
  // Notes listed first (A/B run 2026-11-26-1608).
  for (const [list, main, why] of [
    [['notes/constrained-decoding.md', 'notes/reasoning-effort.md', 'notes/serving.md', 'REPORT.md'], 'REPORT.md', 'the run'],
    [['notes/a.md', 'REPORT.md'], 'REPORT.md', 'one notes file'],
    [['notes/', 'REPORT.md'], 'REPORT.md', 'the folder itself'],
    [['notes/x/a.md', 'research/y/b.csv', 'work/scratch/c.json', 'sources/d.txt', 'REPORT.md'], 'REPORT.md', 'every notes-like folder, at any depth'],
    [['docs/REPORT.md', 'docs/appendix.md', 'data/results.csv'], 'docs/REPORT.md', 'listed first, sharing its folder'],
    [['report/REPORT.md', 'report/sources.md', 'notes/'], 'report/REPORT.md', 'a file named like a notes folder is not in one'],
    [['docs/guide.md', 'docs/api.md', 'README.md'], 'docs/guide.md', 'documents that are the deliverable'],
    [['research/train.py', 'README.md'], 'research/train.py', 'code is not notes'],
    [['Sources/', 'README.md'], 'Sources', 'a Swift package'],
    [['src/semver.js', 'bin/semver.js', 'test/a.test.js', 'README.md'], 'src/semver.js', 'the planner’s order'],
    [['notes/a.md', 'notes/b.md'], 'notes/a.md', 'all notes: the first'],
  ] as const)
    assert.equal(mainDeliverable([...list]), main, why);
});

test('touchesError names the problem for touches that are not a list of strings', async () => {
  const { touchesError } = await import('../src/agent/tools.js');
  assert.match(touchesError('work', 'notes/a.md' as any)!, /must be a list of file or directory paths/);
  assert.match(touchesError('work', [42] as any)!, /must be a list of file or directory paths/);
  assert.equal(touchesError('work', ['notes/a.md']), undefined);
});
