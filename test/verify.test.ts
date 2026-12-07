import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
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
  assert.deepEqual(g.ownCheck, { cmd: 'pytest', why: 'exited 1' }, 'its own check is all that failed');
  assert.equal((await gateTask(t, [], '/wt', undefined, runner({ '/wt': res(1) }))).ownCheck, undefined, 'nothing changed either');
  assert.equal((await gateTask(mkTask(), ['a'], '/wt', 'npm test', runner({ '/wt': res(1), '/ws': res(0) }), '/ws')).ownCheck, undefined, 'the run-level check: a regression, never kept');
  assert.deepEqual((await gateTask(t, ['a'], '/wt', undefined, runner({ '/wt': res(null, { timedOut: true }) }))).ownCheck, { cmd: 'pytest', why: 'timed out' });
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

test('finish_task with a quote check: sends the result back once, keeps it pending, records the second call as it is', async () => {
  const found = { checked: 4, notFound: [{ quote: 'words from memory here', file: 'REPORT.md' }], snippetOnly: [] };
  const mk = (f: any, guard: { finalizing: boolean; stopping?: boolean; wrappingUp?: boolean } = { finalizing: false }) => {
    const sink: FinishSink = { calls: 0 };
    let checks = 0;
    const tool: any = makeFinishTool(sink, { quotes: async () => (checks++, typeof f === 'function' ? f() : f), guard });
    return { sink, tool, checks: () => checks, guard };
  };
  const a = mk(found);
  const r1 = await a.tool.execute('1', { status: 'done', summary: 'first' });
  assert.notEqual(r1.terminate, true, 'the session goes on');
  assert.match(r1.content[0].text, /^QUOTE CHECK: not recorded yet[\s\S]*"words from memory here" \(REPORT\.md\)/);
  assert.equal(a.sink.result, undefined);
  assert.equal(a.sink.pending!.summary, 'first', 'kept: the session may end before the second call');
  const r2 = await a.tool.execute('2', { status: 'done', summary: 'second' });
  assert.equal(r2.terminate, true);
  assert.equal(a.sink.result!.summary, 'second');
  assert.equal(a.checks(), 1, 'once per session');

  for (const guard of [{ finalizing: true, stopping: true, wrappingUp: true }, { finalizing: false, stopping: true, wrappingUp: true }]) {
    const b = mk(found, guard);
    assert.equal((await b.tool.execute('1', { status: 'done', summary: 's' })).terminate, true, 'out of budget or told to finish now: recorded');
    assert.equal(b.checks(), 0);
  }
  const steered = mk(found, { finalizing: false, stopping: true }); // "close to your budget": a turn is left
  assert.notEqual((await steered.tool.execute('1', { status: 'done', summary: 's' })).terminate, true, 'the near-budget steer still gets the reply');
  const late = mk(() => {
    late.guard.finalizing = true; // the budget ran out while the check ran
    return found;
  });
  assert.equal((await late.tool.execute('1', { status: 'done', summary: 's' })).terminate, true);
  for (const [f, status] of [[{ checked: 2, notFound: [], snippetOnly: [] }, 'done'], [() => Promise.reject(new Error('boom')), 'done'], [found, 'failed']] as const) {
    const c = mk(f);
    assert.equal((await c.tool.execute('1', { status, summary: 's' })).terminate, true, `${status}: recorded`);
    assert.equal(c.sink.result!.status, status);
  }
  const snippets = mk({ checked: 1, notFound: [], snippetOnly: [{ quote: 'a cut forum snippet', file: 'n.md' }] });
  assert.match((await snippets.tool.execute('1', { status: 'partial', summary: 's' })).content[0].text, /Only in search results/);
  assert.match((makeFinishTool({ calls: 0 }) as any).promptGuidelines.join(' '), /word for word/);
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

test('underTouches: "" and "." (whole tree) cover every file, so ["."] tasks get no false scope warnings', () => {
  assert.equal(underTouches('src/a.ts', ['']), true);
  assert.equal(underTouches('src/a.ts', ['.']), true);
  const b = new Board();
  b.add([{ title: 'all', instructions: 'i', doneWhen: 'd', touches: ['.'] }]);
  assert.equal(underTouches('deep/x/y.md', b.get('t1')!.touches), true);
});

test('touchesError + update_task: a work task cannot be edited into having no touches', async () => {
  const { touchesError, makePlannerTools } = await import('../src/agent/tools.js');
  const { createRun, RunStore } = await import('../src/run.js');
  assert.equal(touchesError('review', []), undefined);
  assert.equal(touchesError('work', ['.']), undefined);
  assert.match(touchesError(undefined, ['  '])!, /must name the files/);
  const tmp = fs.mkdtempSync(path.join((await import('node:os')).tmpdir(), 'ira-tools-'));
  try {
    const store = RunStore.open(createRun({ home: tmp, objective: 'x', deadline: new Date(Date.now() + 3600_000), workers: 1 }).runDir);
    const board = new Board();
    board.add([{ title: 'w', instructions: 'i', doneWhen: 'd', touches: ['a'] }, { title: 'r', instructions: 'i', doneWhen: 'd', kind: 'review' }]);
    const tools = makePlannerTools({ board, store, persist: () => {}, declared: {}, actions: { count: 0 } });
    const update = tools.find((t) => t.name === 'update_task')! as any;
    const r1 = await update.execute('1', { id: 't1', touches: [] });
    assert.match(r1.content[0].text, /ERROR t1: a work task must name the files/);
    assert.deepEqual(board.get('t1')!.touches, ['a'], 'unchanged');
    await update.execute('2', { id: 't1', touches: ['b', ' '] });
    assert.deepEqual(board.get('t1')!.touches, ['b'], 'blank entries are dropped, not turned into the whole tree');
    await update.execute('3', { id: 't2', touches: [] });
    assert.deepEqual(board.get('t2')!.touches, [], 'review tasks may have none');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('report_dod accepts unchecked criteria (only once told to stop) and a notChecked list; report_findings keeps notChecked', async () => {
  const { makeDodTool, makeFindingsTool } = await import('../src/agent/tools.js');
  const dod: { report?: any; calls: number } = { calls: 0 };
  const state = { stopping: false, finalizing: false };
  const tool = makeDodTool(dod, state) as any;
  const args = { items: [{ id: ' d1 ', status: 'unchecked', evidence: ' ran out of time ' }, { id: 'd2', status: 'pass', evidence: 'ok' }], notChecked: ['  open the cited URL  '] };
  const early = await tool.execute('1', args);
  assert.equal(dod.report, undefined, 'with time left, unchecked is refused and nothing is recorded');
  assert.notEqual(early.terminate, true, 'the session goes on so it can check');
  assert.match(early.content[0].text, /Check d1 now/);
  state.stopping = true; // runAgent steered it, or wrap-up began
  const late = await tool.execute('2', args);
  assert.equal(late.terminate, true);
  assert.deepEqual(dod.report, { items: [{ id: 'd1', status: 'unchecked', evidence: 'ran out of time' }, { id: 'd2', status: 'pass', evidence: 'ok' }], notChecked: ['open the cited URL'] });
  const old: { report?: any; calls: number } = { calls: 0 };
  await (makeDodTool(old, { stopping: false, finalizing: false }) as any).execute('1', { items: [{ id: 'd1', status: 'pass', evidence: 'ok' }] });
  assert.deepEqual(old.report.notChecked, [], 'no leftovers given: an empty list');
  const red: { findings?: any; notChecked?: string[]; calls: number } = { calls: 0 };
  await (makeFindingsTool(red) as any).execute('1', { findings: [], notChecked: ['fuzz the parser'] });
  assert.deepEqual([red.findings, red.notChecked], [[], ['fuzz the parser']]);
});

test('add_tasks: a call with more than 8 tasks adds the first 8 and names the rest; near the live cap it adds what fits', async () => {
  const { makePlannerTools } = await import('../src/agent/tools.js');
  const { PLANNER_BOARD_TOOLS } = await import('../src/agent/run-agent.js');
  const { createRun, RunStore } = await import('../src/run.js');
  const tmp = fs.mkdtempSync(path.join((await import('node:os')).tmpdir(), 'ira-tools-'));
  try {
    const store = RunStore.open(createRun({ home: tmp, objective: 'x', deadline: new Date(Date.now() + 3600_000), workers: 1 }).runDir);
    const mk = (board: Board) => makePlannerTools({ board, store, persist: () => {}, declared: {}, actions: { count: 0 } });
    const tasks = (n: number, from = 1) => Array.from({ length: n }, (_, i) => ({ title: `task ${from + i}`, instructions: 'i', doneWhen: 'd', touches: [`f${from + i}.md`] }));

    const tools = mk(new Board());
    for (const name of PLANNER_BOARD_TOOLS) assert.ok(tools.some((t) => t.name === name), `${name} is a planner tool`);
    const add = tools.find((t) => t.name === 'add_tasks')! as any;
    assert.equal(add.parameters.properties.tasks.maxItems, undefined, 'no schema limit: the model would lose the whole call to it');

    const board = new Board();
    const r = await mk(board).find((t) => t.name === 'add_tasks')!.execute('1', { tasks: tasks(10) } as any, undefined, undefined, undefined as any);
    const reply = (r as any).content[0].text;
    assert.equal(board.byStatus('pending').length, 8);
    assert.match(reply, /^Added: tasks\[0\]→t1, tasks\[1\]→t2, .*tasks\[7\]→t8\./, 'each position gets its id, for deps in the next call');
    assert.match(reply, /NOT ADDED \(2; at most 8 per call; add them in another call now \(room for 12 more\)\): tasks\[8\] "task 9"; tasks\[9\] "task 10"\. When you re-send them/);

    const dup = new Board();
    dup.add(tasks(1, 2)); // "task 2" already exists: tasks[1] of the call is a duplicate
    const r2 = await mk(dup).find((t) => t.name === 'add_tasks')!.execute('1', { tasks: tasks(9) } as any, undefined, undefined, undefined as any);
    assert.match((r2 as any).content[0].text, /tasks\[0\]→t2, tasks\[1\]→not added, tasks\[2\]→t3,/, 'a failed position stays visible, so ids are not shifted');

    const twelve = new Board();
    twelve.add(tasks(12, 100));
    const filled = await mk(twelve).find((t) => t.name === 'add_tasks')!.execute('1', { tasks: tasks(10) } as any, undefined, undefined, undefined as any);
    assert.equal(twelve.byStatus('pending').length, 20);
    assert.match((filled as any).content[0].text, /NOT ADDED \(2; the board is full \(20 pending\/running\); add them once some finish\)/, 'not "another call now", which would be refused');

    const full = new Board();
    full.add(tasks(18, 100));
    const near = await mk(full).find((t) => t.name === 'add_tasks')!.execute('1', { tasks: tasks(5) } as any, undefined, undefined, undefined as any);
    assert.equal(full.byStatus('pending').length, 20, 'only what fits under the cap of 20');
    assert.match((near as any).content[0].text, /NOT ADDED \(3; the board is full/);
    const none = await mk(full).find((t) => t.name === 'add_tasks')!.execute('1', { tasks: tasks(1, 50) } as any, undefined, undefined, undefined as any);
    assert.match((none as any).content[0].text, /^Refused: 20 tasks are already pending\/running/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
