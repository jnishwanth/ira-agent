import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { Board } from '../src/board.js';
import { createRun, RunStore } from '../src/run.js';
import { Workspace } from '../src/workspace.js';
import { applyPlan, formatPlan, parsePlanJson, runPreflight, terminalIO, type PreflightFactory } from '../src/preflight.js';
import type { PlanReview, PreflightIO, ProposedPlan, Question } from '../src/agent/tools.js';
import { FakeAgent } from './helpers/fake-agent.js';

const PLAN: ProposedPlan = {
  definitionOfDone: ['wordfreq.py prints the top N words', 'tests pass'],
  deliverables: ['wordfreq.py', 'test_wordfreq.py'],
  approach: 'Implement, then test.',
  check: 'python3 -m unittest -q',
  assumptions: ['Python 3 stdlib only'],
  tasks: [
    { title: 'Implement', instructions: 'write wordfreq.py', doneWhen: 'it runs', touches: ['wordfreq.py'] },
    { title: 'Tests', instructions: 'write tests', doneWhen: 'they pass', after: [0], touches: ['test_wordfreq.py'] },
  ],
};

/** A scripted human. */
function scriptedIO(answers: string[][], reviews: PlanReview[]): PreflightIO & { asked: Question[][]; reviewed: ProposedPlan[]; notes: string[] } {
  const asked: Question[][] = [];
  const reviewed: ProposedPlan[] = [];
  const notes: string[] = [];
  return {
    asked,
    reviewed,
    notes,
    note: (m) => notes.push(m),
    async ask(qs) {
      asked.push(qs);
      return answers.shift() ?? qs.map(() => '');
    },
    async review(plan) {
      reviewed.push(plan);
      return reviews.shift() ?? { action: 'quit' };
    },
  };
}

/** A fake model: its script drives the real pre-flight tools exactly like an LLM tool-calling would. */
function modelThatCalls(script: (call: (tool: string, args: any) => Promise<any>) => Promise<void>): PreflightFactory {
  return async ({ tools }) => ({
    guard: { finalizing: false },
    dispose() {},
    agent: new FakeAgent(async (_t, ag) => {
      const call = async (name: string, args: any) => {
        const t: any = tools.find((x) => x.name === name);
        assert.ok(t, `tool ${name} is offered`);
        ag.tool();
        const r = await t.execute('id', args);
        ag.turn(30);
        return r;
      };
      await script(call);
    }),
  });
}

const run = (io: PreflightIO, factory: PreflightFactory) => runPreflight({ objective: 'make wordfreq', cwd: process.cwd(), io, factory });

test('preflight: question -> answers returned to the model -> plan approved', async () => {
  const io = scriptedIO([['', 'Use argparse']], [{ action: 'approve', plan: PLAN }]);
  let answersText = '';
  const res = await run(
    io,
    modelThatCalls(async (call) => {
      const r = await call('ask_user', { questions: [{ question: 'Which Python?', default: '3.11+' }, { question: 'CLI parsing library?' }] });
      answersText = r.content[0].text;
      await call('propose_plan', PLAN);
    }),
  );
  assert.equal(res.status, 'approved');
  assert.equal(res.questionsAsked, 2);
  assert.deepEqual(res.plan, PLAN);
  assert.match(answersText, /Q: Which Python\?\nA: \(no preference\) use the default: 3\.11\+/, 'empty answer falls back to the default');
  assert.match(answersText, /Q: CLI parsing library\?\nA: Use argparse/);
  assert.equal(io.reviewed.length, 1);
});

test('preflight: revise sends the feedback back to the model, which revises; the second plan is the one approved', async () => {
  const revised: ProposedPlan = { ...PLAN, approach: 'Revised approach.', check: undefined };
  const io = scriptedIO([], [{ action: 'revise', feedback: 'no unittest, use pytest' }, { action: 'approve', plan: revised }]);
  let feedbackSeen = '';
  const res = await run(
    io,
    modelThatCalls(async (call) => {
      const r1 = await call('propose_plan', PLAN);
      feedbackSeen = r1.content[0].text;
      assert.notEqual(r1.terminate, true, 'revise must not end the session');
      await call('propose_plan', revised);
    }),
  );
  assert.equal(res.status, 'approved');
  assert.match(feedbackSeen, /The user asked for changes:\nno unittest, use pytest[\s\S]*call propose_plan again/);
  assert.equal(res.plan!.approach, 'Revised approach.');
  assert.equal(io.reviewed.length, 2);
});

test('preflight: quit => status quit; an invalid plan is bounced to the model WITHOUT bothering the human', async () => {
  const quitIO = scriptedIO([], [{ action: 'quit' }]);
  assert.equal((await run(quitIO, modelThatCalls(async (call) => void (await call('propose_plan', PLAN))))).status, 'quit');

  const io = scriptedIO([], [{ action: 'approve', plan: PLAN }]);
  let bounced = '';
  const bad = { ...PLAN, tasks: [{ title: 'only', instructions: 'i', doneWhen: 'd', after: [3] }] };
  const res = await run(
    io,
    modelThatCalls(async (call) => {
      const r = await call('propose_plan', bad);
      bounced = r.content[0].text;
      await call('propose_plan', PLAN);
    }),
  );
  assert.match(bounced, /The plan has errors[\s\S]*"after" index 3/);
  assert.equal(io.reviewed.length, 1, 'only the valid plan reached the human');
  assert.equal(res.status, 'approved');
});

test('preflight: at most 5 questions in total, no matter how the model splits them', async () => {
  const io = scriptedIO([], [{ action: 'approve', plan: PLAN }]);
  const qs = (n: number, tag: string) => Array.from({ length: n }, (_, i) => ({ question: `${tag}${i}?` }));
  let third = '';
  const res = await run(
    io,
    modelThatCalls(async (call) => {
      await call('ask_user', { questions: qs(4, 'a') });
      await call('ask_user', { questions: qs(3, 'b') }); // only 1 more allowed
      third = (await call('ask_user', { questions: qs(1, 'c') })).content[0].text;
      await call('propose_plan', PLAN);
    }),
  );
  assert.equal(res.questionsAsked, 5);
  assert.deepEqual(io.asked.map((q) => q.length), [4, 1], 'the second call was truncated, the third refused');
  assert.match(third, /No more questions/);
});

test('preflight: a model that never proposes a plan yields no-plan (the CLI then lets the planner plan)', async () => {
  const res = await run(scriptedIO([], []), modelThatCalls(async () => {}));
  assert.equal(res.status, 'no-plan');
  assert.match(res.error!, /without proposing a plan/);
});

test('applyPlan: sets meta + plan.md and seeds the board, resolving `after` indexes to task ids', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ira-pf-')));
  try {
    const meta = createRun({ home: tmp, objective: 'make wordfreq', deadline: new Date(Date.now() + 3600_000), workers: 2 });
    const store = RunStore.open(meta.runDir);
    const board = new Board();
    const r = applyPlan(store, board, PLAN);
    assert.deepEqual(r, { added: ['t1', 't2'], errors: [] });
    assert.equal(store.meta.check, 'python3 -m unittest -q');
    assert.deepEqual(store.meta.dod.map((d) => d.id), ['d1', 'd2']);
    assert.deepEqual(board.get('t2')!.deps, ['t1']);
    assert.deepEqual(board.get('t1')!.touches, ['wordfreq.py']);
    const planMd = fs.readFileSync(store.paths.plan, 'utf8');
    assert.match(planMd, /- \[ \] d1: wordfreq\.py prints the top N words/);
    assert.match(planMd, /python3 -m unittest -q/);

    // a CLI --check given earlier is kept when the plan proposes none
    const keep = createRun({ home: tmp, objective: 'other', deadline: new Date(), workers: 1, check: 'make test' });
    const store2 = RunStore.open(keep.runDir);
    applyPlan(store2, new Board(), { ...PLAN, check: undefined });
    assert.equal(store2.meta.check, 'make test');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('formatPlan shows done-criteria with ids, assumptions, task order and dependencies (1-based)', () => {
  const out = formatPlan(PLAN);
  assert.match(out, /Definition of done:\n  d1\. wordfreq\.py prints the top N words\n  d2\. tests pass/);
  assert.match(out, /Assumptions I'm making[\s\S]*- Python 3 stdlib only/);
  assert.match(out, /1\. Implement\n {5}done when: it runs\n {2}2\. Tests {2}\[after 1\]/);
  assert.match(out, /Check command: python3 -m unittest -q/);
});

test('parsePlanJson validates hand-edited plans', () => {
  assert.equal(parsePlanJson(JSON.stringify(PLAN)).plan!.approach, 'Implement, then test.');
  assert.match(parsePlanJson('{oops').error!, /not valid JSON/);
  assert.match(parsePlanJson(JSON.stringify({ ...PLAN, approach: ' ' })).error!, /approach/);
  assert.match(parsePlanJson(JSON.stringify({ ...PLAN, definitionOfDone: [] })).error!, /definitionOfDone/);
  assert.match(parsePlanJson(JSON.stringify({ ...PLAN, tasks: [] })).error!, /tasks/);
  assert.match(parsePlanJson(JSON.stringify({ ...PLAN, tasks: [{ title: 'x' }] })).error!, /tasks\[0\]/);
  const untouched = { ...PLAN, tasks: [PLAN.tasks[0], { title: 'Docs', instructions: 'write docs', doneWhen: 'written' }] };
  assert.match(parsePlanJson(JSON.stringify(untouched)).error!, /tasks\[1\] "Docs": a work task must name the files/, 'refused before approval, not dropped after it');
});

test('terminalIO: questions use defaults on empty input; review loop handles revise, junk input, and approve', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let printed = '';
  output.on('data', (d) => (printed += d.toString()));
  const io = terminalIO(input, output);
  const send = (line: string) => setImmediate(() => input.write(line + '\n'));
  try {
    // ask: first answered, second left empty
    const asked = io.ask([{ question: 'Name?' }, { question: 'Color?', default: 'blue' }]);
    send('Nish');
    await new Promise((r) => setTimeout(r, 30));
    send('');
    assert.deepEqual(await asked, ['Nish', '']);
    assert.match(printed, /\? \(2\/2\) Color\?\n {2}default: blue/);

    // review: junk, then revise with feedback
    const r1 = io.review(PLAN);
    send('???');
    await new Promise((r) => setTimeout(r, 30));
    send('r');
    await new Promise((r) => setTimeout(r, 30));
    send('please add docs');
    assert.deepEqual(await r1, { action: 'revise', feedback: 'please add docs' });

    // review: approve returns the plan
    const r2 = io.review(PLAN);
    send('a');
    const res = (await r2) as { action: string; plan: ProposedPlan };
    assert.equal(res.action, 'approve');
    assert.equal(res.plan.approach, PLAN.approach);
    assert.match(printed, /Proposed plan/);
  } finally {
    io.close();
  }
});

test('Workspace.destroy: a cancelled repo-mode pre-flight leaves no worktree, branch or run dir behind', async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ira-destroy-')));
  try {
    const { execFileSync } = await import('node:child_process');
    const repo = path.join(tmp, 'repo');
    fs.mkdirSync(repo);
    const sh = (c: string) => execFileSync('/bin/sh', ['-c', c], { cwd: repo, encoding: 'utf8' }).trim();
    sh('git init -q -b main && git config user.email a@b && git config user.name n && echo x > f && git add -A && git commit -q -m init');
    const runDir = path.join(tmp, 'run');
    const { ws } = await Workspace.init({ runDir, slug: 'cancelled', objective: 'x', repoPath: repo });
    assert.ok(fs.existsSync(ws.wsDir));
    assert.match(sh('git branch --list "ira/*"'), /ira\/cancelled/);
    await ws.destroy();
    assert.equal(sh('git branch --list "ira/*"'), '');
    assert.equal(sh('git worktree list').split('\n').length, 1, 'only the main checkout remains');
    assert.ok(!fs.existsSync(runDir));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('preflight: the session is reported through onSession as soon as it exists, so the run records it', async () => {
  const io = scriptedIO([], [{ action: 'approve', plan: PLAN }]);
  const model = modelThatCalls(async (call) => void (await call('propose_plan', PLAN)));
  const files: Array<string | undefined> = [];
  const res = await runPreflight({
    objective: 'make wordfreq',
    cwd: process.cwd(),
    io,
    factory: async (input) => ({ ...(await model(input)), sessionFile: () => '/runs/r/.ira/sessions/preflight/s.jsonl' }),
    onSession: (f) => files.push(f),
  });
  assert.equal(res.status, 'approved');
  assert.deepEqual(files, ['/runs/r/.ira/sessions/preflight/s.jsonl']);
});

test('parsePlanJson returns an error instead of crashing on hand-edited touches or after of the wrong type', () => {
  const withTask = (extra: object) => JSON.stringify({ ...PLAN, tasks: [{ ...PLAN.tasks[0], ...extra }] });
  assert.match(parsePlanJson(withTask({ touches: 'notes/a.md' })).error!, /tasks\[0\]\.touches must be an array of strings/);
  assert.match(parsePlanJson(withTask({ touches: [42] })).error!, /tasks\[0\]\.touches must be an array of strings/);
  assert.match(parsePlanJson(withTask({ after: 0 })).error!, /tasks\[0\]\.after must be an array/);
  assert.match(parsePlanJson(withTask({ after: ['0'] })).error!, /tasks\[0\]\.after must be an array/);
  assert.equal(parsePlanJson(withTask({ touches: ['notes/a.md'] })).error, undefined);
});
