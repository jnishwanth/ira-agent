import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Board } from '../src/board.js';
import { gateTask, runCheck, underTouches, type CheckResult } from '../src/verify.js';
import { makeFinishTool, normalizeList, type FinishSink } from '../src/agent/tools.js';

const mkTask = (extra: Record<string, unknown> = {}) => {
  const b = new Board();
  b.add([{ title: 't', instructions: 'i', doneWhen: 'd', ...extra }]);
  return b.get('t1')!;
};
const res = (exitCode: number | null, extra: Partial<CheckResult> = {}): CheckResult => ({ ok: exitCode === 0, exitCode, timedOut: false, output: `out${exitCode}`, ...extra });
/** Fake runner: returns the scripted result per working directory. */
const runner = (byCwd: Record<string, CheckResult>) => async (_cmd: string, cwd: string) => byCwd[cwd];

test('gate: work task must change files; review task need not', async () => {
  assert.equal((await gateTask(mkTask(), [], '/wt', undefined)).ok, false);
  assert.match((await gateTask(mkTask(), [], '/wt', undefined)).feedback[0], /No files were changed/);
  assert.equal((await gateTask(mkTask({ kind: 'review' }), [], '/wt', undefined)).ok, true);
  assert.equal((await gateTask(mkTask(), ['a.ts'], '/wt', undefined)).ok, true);
});

test('gate: passing check -> ok; failing task-level check is always binding, even if the baseline fails too', async () => {
  const t = mkTask({ check: 'pytest' });
  assert.equal((await gateTask(t, ['a'], '/wt', undefined, runner({ '/wt': res(0) }), '/ws')).ok, true);
  const g = await gateTask(t, ['a'], '/wt', 'npm test', runner({ '/wt': res(1), '/ws': res(1) }), '/ws');
  assert.equal(g.ok, false, 'task.check overrides the run-level check and is never excused');
  assert.match(g.feedback[0], /`pytest` exited 1[\s\S]*out1/);
});

test('gate: run-level check is a regression gate: red on the untouched branch => not enforced per task (warning only)', async () => {
  for (const [taskExit, baseExit] of [[5, 5], [1, 5], [2, 1]]) {
    const g = await gateTask(mkTask(), ['a'], '/wt', 'python3 -m unittest -q', runner({ '/wt': res(taskExit), '/ws': res(baseExit) }), '/ws');
    assert.equal(g.ok, true, `task exit ${taskExit}, baseline exit ${baseExit}`);
    assert.match(g.warnings[0], /already failing on the branch/);
  }
});

test('gate: run-level check that passes on the branch binds the task (it would be a regression); no baseline => binding', async () => {
  const regressed = await gateTask(mkTask(), ['a'], '/wt', 'cmd', runner({ '/wt': res(2), '/ws': res(0) }), '/ws');
  assert.equal(regressed.ok, false);
  assert.match(regressed.feedback[0], /exited 2/);
  const noBaseline = await gateTask(mkTask(), ['a'], '/wt', 'cmd', runner({ '/wt': res(5) }));
  assert.equal(noBaseline.ok, false, 'without a baseline checkout there is nothing to excuse it');
});

test('gate: a timed-out check on a green branch is held against the task', async () => {
  const g = await gateTask(mkTask(), ['a'], '/wt', 'cmd', runner({ '/wt': res(null, { timedOut: true }), '/ws': res(0) }), '/ws');
  assert.equal(g.ok, false);
  assert.match(g.feedback[0], /timed out/);
});

test('gate: changes outside declared touches only warn', async () => {
  const g = await gateTask(mkTask({ touches: ['src/auth'] }), ['src/auth/a.ts', 'README.md'], '/wt', undefined);
  assert.equal(g.ok, true);
  assert.match(g.warnings[0], /outside declared touches.*README\.md/);
  assert.equal(underTouches('src/auth/a.ts', ['src/auth']), true);
  assert.equal(underTouches('src/authx/a.ts', ['src/auth']), false);
  assert.equal(underTouches('a.txt', ['a.txt']), true);
});

test('runCheck: captures output and exit code; kills the process group on timeout', async () => {
  const ok = await runCheck('echo hello; echo oops >&2; exit 3', process.cwd(), 10_000);
  assert.equal(ok.ok, false);
  assert.equal(ok.exitCode, 3);
  assert.match(ok.output, /hello/);
  assert.match(ok.output, /oops/);
  assert.equal((await runCheck('exit 0', process.cwd(), 10_000)).ok, true);

  const t0 = Date.now();
  const slow = await runCheck('sleep 30 & sleep 30', process.cwd(), 150);
  assert.equal(slow.timedOut, true);
  assert.equal(slow.ok, false);
  assert.ok(Date.now() - t0 < 5000, 'did not wait for the sleeping children');
});

test('normalizeList: flattens arrays serialised inside strings, strips stray brackets, drops empties', () => {
  assert.deepEqual(normalizeList(['a', '  b  ', '']), ['a', 'b']);
  assert.deepEqual(normalizeList(['["x", "y"]']), ['x', 'y']);
  assert.deepEqual(normalizeList(['["Task 1 may need reconciling."']), ['Task 1 may need reconciling.']);
  assert.deepEqual(normalizeList(['plain [with] brackets']), ['plain [with] brackets']);
  assert.deepEqual(normalizeList(undefined), []);
});

test('finish_task tool: records a normalised result once, terminates, ignores a second call', async () => {
  const sink: FinishSink = { calls: 0 };
  const tool: any = makeFinishTool(sink);
  const r1 = await tool.execute('1', { status: 'done', summary: ' did it ', assumptions: ['["guess one", "guess two"]'], followups: [''] });
  assert.equal(r1.terminate, true);
  assert.deepEqual(sink.result, { status: 'done', summary: 'did it', assumptions: ['guess one', 'guess two'], followups: [] });
  const r2 = await tool.execute('2', { status: 'failed', summary: 'changed my mind' });
  assert.equal(sink.calls, 2);
  assert.equal(sink.result!.status, 'done', 'first result wins');
  assert.match(r2.content[0].text, /already recorded/);
});

test('verdict tool: first verdict wins, issues are normalised, and a "fail" without an issue is not a silent rejection', async () => {
  const { makeVerdictTool } = await import('../src/agent/tools.js');
  const mk = () => {
    const sink: { verdict?: any; calls: number } = { calls: 0 };
    return { sink, tool: makeVerdictTool(sink) as any };
  };
  const a = mk();
  const r = await a.tool.execute('1', { pass: false, issues: ['  missing tests  '], evidence: ' looked ' });
  assert.equal(r.terminate, true);
  assert.deepEqual(a.sink.verdict, { pass: false, issues: ['missing tests'], concerns: [], evidence: 'looked' });
  await a.tool.execute('2', { pass: true, issues: [], evidence: 'changed my mind' });
  assert.equal(a.sink.verdict.pass, false, 'first verdict wins');

  const b = mk();
  await b.tool.execute('1', { pass: false, issues: [], concerns: ['vague unease'], evidence: 'e' });
  assert.equal(b.sink.verdict.pass, true, 'a rejection must name a concrete issue');
  assert.match(b.sink.verdict.concerns.join(' '), /vague unease[\s\S]*gave no concrete issue/);
});

test('wrapUpTexts names the right result tool for each role', async () => {
  const { wrapUpTexts, NUDGE_TEXT, FINALIZE_TEXT } = await import('../src/agent/run-agent.js');
  assert.match(wrapUpTexts('verdict').finalize, /Call verdict NOW/);
  assert.match(wrapUpTexts('verdict').nudge, /Call it now with your judgment/);
  assert.match(wrapUpTexts('verdict').steer, /call verdict now/);
  assert.equal(wrapUpTexts('finish_task').nudge, NUDGE_TEXT);
  assert.equal(wrapUpTexts('finish_task').finalize, FINALIZE_TEXT);
});
