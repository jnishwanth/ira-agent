import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collectFacts, output, renderFacts } from '../src/facts.js';
import { buildFinalVerifierPrompt, buildPlannerPrompt, buildRedTeamPrompt, buildVerifierPrompt, buildWorkerPrompt, renderRunContext } from '../src/agent/prompts.js';
import { Board } from '../src/board.js';

const now = new Date(2026, 11, 2, 23, 59);
const has = (...tools: string[]) => async (cmd: string) => (cmd === 'sw_vers' ? '27.0.1' : tools.includes(cmd) ? `${cmd} 1.0` : undefined);

test('collectFacts: date, machine, model and the tools that answer, one a line', async () => {
  const facts = await collectFacts({ id: 'q/Qwen3.8-27B' }, { engine: 'splash', version: 'Splash 1.7.4', contextLength: 262144 }, { now, platform: 'darwin', cpu: 'Apple M5 Pro', memBytes: 48 * 2 ** 30, run: has('git', 'node', 'rg') });
  assert.deepEqual(facts, ['Today: 2026-12-02', 'Machine: macOS 27.0.1, Apple M5 Pro, 48 GB', 'Model: q/Qwen3.8-27B on Splash 1.7.4, 262,144-token context', 'Installed: git node rg']);
});

test('collectFacts fails open: what cannot be read is left out', async () => {
  const facts = await collectFacts({ id: 'm' }, {}, { now, platform: 'darwin', cpu: '', memBytes: 0, run: async () => undefined });
  assert.deepEqual(facts, ['Today: 2026-12-02', 'Machine: macOS', 'Model: m']);
  assert.match((await collectFacts({ id: 'm' }, { engine: 'llama-server' }, { now, platform: 'linux', run: has() })).join('\n'), /Machine: (?!macOS)\S+ [^\n]*\nModel: m on llama-server$/);
});

test('output: a command that fails or is not installed has none', async () => {
  assert.equal(await output('/bin/echo', ['hi ']), 'hi');
  assert.equal(await output('/usr/bin/false', []), undefined);
  assert.equal(await output('/no/such/tool', []), undefined);
});

test('collectFacts asks for nothing that names the user or the machine', async () => {
  const asked: string[] = [];
  const text = (await collectFacts({ id: 'm' }, {}, { platform: 'darwin', cpu: 'cpu', memBytes: 2 ** 30, now, run: async (cmd, args) => (asked.push([cmd, ...args].join(' ')), '/Users/secret-user on secret-host') })).join('\n');
  assert.ok(asked.length > 5 && asked.every((c) => /^sw_vers -productVersion$|^\w+ (--version|-version|version)$/.test(c)), asked.join('; '));
  assert.match(text, /\nInstalled: git node npm [^\n]*$/);
  assert.doesNotMatch(text.replace(/^Machine:.*$/m, ''), /secret/, 'what a tool prints is not shown, only that it answers');
});

test('the facts are in every role’s run context, the same bytes, and a run without them keeps its old prompt', () => {
  const facts = ['Today: 2026-12-02', 'Model: m'];
  const meta = { objective: 'o', dod: [], deliverables: [], check: 'npm test' };
  const board = new Board();
  board.add([{ title: 'a', instructions: 'i', doneWhen: 'd' }]);
  const task = board.all()[0];
  const block = renderFacts(facts);
  assert.equal(block, '# Facts about this run\nToday: 2026-12-02\nModel: m\nUse these only where the objective depends on them.');
  const ctx = { meta: { ...meta, facts }, projectInstructions: 'be kind' };
  const context = renderRunContext(ctx);
  assert.ok(context.includes(block));
  assert.ok(context.indexOf('npm test') < context.indexOf(block) && context.indexOf(block) < context.indexOf('be kind'));
  const result = { status: 'done', summary: 's', assumptions: [] };
  const prompts = [buildWorkerPrompt(ctx, task, { outputTokens: 1000, toolCalls: 5 }), buildPlannerPrompt(ctx, board, 'r'), buildVerifierPrompt(ctx, task, result, { text: '', truncated: false }, []), buildFinalVerifierPrompt(ctx, board, undefined, undefined), buildRedTeamPrompt(ctx, board)];
  for (const p of prompts) assert.ok(p.startsWith(context), p.slice(0, 80));
  for (const none of [undefined, []]) assert.equal(renderRunContext({ ...ctx, meta: { ...meta, facts: none } }), renderRunContext({ ...ctx, meta }));
  assert.ok(!renderRunContext({ ...ctx, meta }).includes('Facts'));
});
