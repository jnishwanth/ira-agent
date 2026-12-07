import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { createRoleSession, webToolsProblem, type AgentEnv } from '../src/agent/session.js';
import { INSPECTOR_TOOLS, PLANNER_TOOLS, VERIFIER_TOOLS, WORKER_TOOLS, piSessionFactory } from '../src/agent/factory.js';
import { searchGate } from '../src/websearch.js';
import { DEFAULT_CONFIG } from '../src/config.js';
import { Board } from '../src/board.js';
import { createRun, RunStore } from '../src/run.js';

const registers = (...names: string[]) => `export default function (pi: any) {\n${names.map((n) => `  pi.registerTool({ name: '${n}', label: '${n}', description: '${n}', promptGuidelines: ['about ${n}'], parameters: { type: 'object', properties: {} }, execute: async () => ({ content: [], details: {} }) });`).join('\n')}\n}\n`;

function inTemp<T>(fn: (dir: string, ext: (name: string, body: string) => string) => Promise<T>): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ira-session-'));
  const ext = (name: string, body: string) => {
    fs.mkdirSync(path.join(dir, name), { recursive: true });
    fs.writeFileSync(path.join(dir, name, 'index.ts'), body);
    return path.join(dir, name, 'index.ts');
  };
  return fn(dir, ext).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

test('webToolsProblem: loads the extension as sessions do, and says why they would have no web tools', () =>
  inTemp(async (dir, ext) => {
    // A temp folder of its own: counting the shared one also counted other processes' folders (an `ira start`, Dec 7).
    const own = fs.mkdtempSync(path.join(dir, 'tmp-'));
    const saved = process.env.TMPDIR;
    process.env.TMPDIR = own; // os.tmpdir() reads it on every call
    try {
      assert.equal(await webToolsProblem(ext('good', registers('web_search', 'web_fetch', 'other'))), undefined);
      // the live case (Dec 1): Node and tsx accept a type declared twice, pi's loader does not
      const twice = ext('twice', `export type State = 'ok' | 'failed';\ninterface State { x: number }\n${registers('web_search', 'web_fetch')}`);
      const why = await webToolsProblem(twice);
      assert.match(why!, /^the web extension does not load \(.*Identifier 'State' has already been declared[^\n]*\)$/);
      assert.match(searchGate({ state: 'failed', detail: why }, false).message!, /^Web search is down: the web extension does not load/);
      assert.match((await webToolsProblem(ext('throws', "throw new Error('at load');")))!, /does not load \(.*at load/);
      assert.match((await webToolsProblem(path.join(dir, 'missing', 'index.ts')))!, /does not load/);
      assert.equal(await webToolsProblem(ext('one', registers('web_search'))), 'the web extension has no web_fetch');
      assert.equal(await webToolsProblem(ext('none', registers('other'))), 'the web extension has no web_search and no web_fetch');
      assert.deepEqual(fs.readdirSync(own).filter((f) => f.startsWith('ira-web-')), [], 'no folders left behind (the loader keeps its jiti cache there)');
    } finally {
      if (saved === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = saved;
    }
  }));

test('a real session of each role has exactly its tools', () =>
  inTemp(async (dir, ext) => {
    const meta = createRun({ home: dir, objective: 'o', deadline: new Date(Date.now() + 3_600_000), workers: 1 });
    const store = RunStore.open(meta.runDir);
    const cfg = { ...structuredClone(DEFAULT_CONFIG), webExtension: ext('web', registers('web_search', 'web_fetch', 'web_research')) };
    fs.mkdirSync(store.paths.agentDir, { recursive: true });
    fs.writeFileSync(path.join(store.paths.agentDir, 'models.json'), JSON.stringify({ providers: { fake: { baseUrl: 'http://127.0.0.1:1/v1', api: 'openai-completions', apiKey: 'none', models: [{ id: 'm', reasoning: true, input: ['text'], contextWindow: 1000, maxTokens: 100 }] } } }));
    const modelRuntime = await ModelRuntime.create({ authPath: path.join(store.paths.agentDir, 'auth.json'), modelsPath: path.join(store.paths.agentDir, 'models.json'), allowModelNetwork: false });
    const env = { cfg, model: { provider: 'fake', id: 'm', serverUrl: 'http://127.0.0.1:1' }, modelRuntime, paths: store.paths } as unknown as AgentEnv;
    const factory = piSessionFactory(env, { board: new Board(), store, persist: () => {} });
    const task = { id: 't1', attempts: 1 } as any;
    const pdf = process.platform === 'darwin' ? ['read_pdf'] : [];
    const tools = (handle: any) => {
      const names = [...handle.agent.getActiveToolNames()].sort();
      handle.dispose();
      return names;
    };
    assert.deepEqual(tools(await factory.worker({ task, cwd: dir } as any)), [...WORKER_TOOLS, 'finish_task', ...pdf].sort());
    assert.deepEqual(tools(await factory.verifier({ task, cwd: dir } as any)), [...VERIFIER_TOOLS, 'verdict', ...pdf].sort());
    assert.deepEqual(tools(await factory.finalVerifier({ cwd: dir } as any)), [...INSPECTOR_TOOLS, 'report_dod', ...pdf].sort());
    assert.deepEqual(tools(await factory.redTeam({ cwd: dir } as any)), [...INSPECTOR_TOOLS, 'report_findings', ...pdf].sort());
    assert.deepEqual(tools(await factory.planner({ cwd: dir } as any)), [...PLANNER_TOOLS, 'set_plan', 'add_tasks', 'update_task', 'cancel_task', 'declare_objective_complete', ...pdf].sort());

    // the tools' own guidance reaches the role's system prompt, and only for tools the role has
    const worker = await createRoleSession(env, { role: 'worker', cwd: dir, systemPrompt: 'ROLE', tools: WORKER_TOOLS, customTools: [], extensions: [], web: true, name: 'probe' });
    assert.match(worker.systemPrompt, /- about web_search\n- about web_fetch/);
    assert.doesNotMatch(worker.systemPrompt, /about web_research/);
    worker.dispose();
  }));
