/**
 * M1 spike: the riskiest assumptions of the v2 design, checked against the real pi SDK (1.5.2).
 *
 *   tsx test/live/spike-session.ts offline   # session assembly only, no model needed
 *   tsx test/live/spike-session.ts live      # + model round-trips against Splash (needs `splash serve`)
 *   tsx test/live/spike-session.ts           # = live (falls back to offline if Splash is down)
 *
 * Offline: run-local models.json/auth, web extension loads in-process, tool allowlist, role system prompt.
 * Live:    finish_task round-trip + terminate, thinking_token_budget honoured, steer, abort+finalize,
 *          tool_call guard, aggregate throughput at 1..4 concurrent streams.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createAgentSession,
  DefaultResourceLoader,
  defineTool,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type ExtensionFactory,
} from '@earendil-works/pi-coding-agent';
import { StringEnum } from '@earendil-works/pi-ai';
import { Type } from 'typebox';

const MODEL_ID = 'unsloth/Qwen3.8-27B-GGUF:UD-Q6_K_M';
const BASE_URL = 'http://127.0.0.1:8000';
const WEB_EXT = path.join(os.homedir(), '.pi/agent/extensions/web/index.ts');
const WORKER_TOOLS = ['read', 'grep', 'find', 'ls', 'edit', 'write', 'bash', 'web_search', 'web_fetch'];

type Level = 'off' | 'minimal' | 'low' | 'medium' | 'high';
interface Check { name: string; pass: boolean; detail: string }
const checks: Check[] = [];
const record = (name: string, pass: boolean, detail = '') => {
  checks.push({ name, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
};

// ---------- run-local pi home: models.json (with thinking-budget compat) + empty auth ----------
function makeAgentDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ira-spike-agent-'));
  const global = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.pi/agent/models.json'), 'utf8'));
  const splash = structuredClone(global.providers.splash);
  for (const m of splash.models) {
    m.compat = { ...(m.compat ?? {}), thinkingTokenBudgetField: 'thinking_token_budget' };
  }
  fs.writeFileSync(path.join(dir, 'models.json'), JSON.stringify({ providers: { splash } }, null, 2));
  fs.writeFileSync(path.join(dir, 'auth.json'), '{}');
  return dir;
}

// ---------- the one structured way a worker returns a result ----------
interface FinishArgs { status: 'done' | 'partial' | 'failed'; summary: string; assumptions?: string[]; followups?: string[] }
function makeFinishTool(sink: { result?: FinishArgs; calls: number }) {
  return defineTool({
    name: 'finish_task',
    label: 'Finish task',
    description: 'Report the outcome of your task. Call exactly once, when done or when told to wrap up.',
    parameters: Type.Object({
      status: StringEnum(['done', 'partial', 'failed'] as const),
      summary: Type.String({ description: 'What was accomplished and where the results are.' }),
      assumptions: Type.Optional(Type.Array(Type.String(), { description: 'Guesses you made instead of asking.' })),
      followups: Type.Optional(Type.Array(Type.String())),
    }),
    async execute(_id, params) {
      sink.calls++;
      sink.result = params as FinishArgs;
      return { content: [{ type: 'text' as const, text: 'Recorded.' }], details: {}, terminate: true };
    },
  });
}

interface Harness { session: AgentSession; sink: { result?: FinishArgs; calls: number }; payloads: any[]; blocked: string[]; modelRuntime: ModelRuntime }

async function makeSession(opts: { cwd: string; level: Level; budget?: number; tools?: string[]; system?: string }): Promise<Harness> {
  const agentDir = makeAgentDir();
  const modelRuntime = await ModelRuntime.create({
    authPath: path.join(agentDir, 'auth.json'),
    modelsPath: path.join(agentDir, 'models.json'),
    allowModelNetwork: false,
  });
  const model = modelRuntime.getModel('splash', MODEL_ID);
  if (!model) throw new Error(`model splash/${MODEL_ID} not found in run-local models.json`);

  const budgets = opts.budget ? { minimal: opts.budget, low: opts.budget, medium: opts.budget, high: opts.budget } : undefined;
  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: true },
    retry: { enabled: true, maxRetries: 2 },
    ...(budgets ? { thinkingBudgets: budgets } : {}),
  });

  const payloads: any[] = [];
  const blocked: string[] = [];
  const guard: ExtensionFactory = (pi) => {
    pi.on('before_provider_request', (event) => {
      payloads.push(event.payload);
      return undefined;
    });
    pi.on('tool_call', (event) => {
      const cmd = String((event.input as any)?.command ?? '');
      if (event.toolName === 'bash' && /\bgit\s+push\b/.test(cmd)) {
        blocked.push(cmd);
        return { block: true, reason: 'Pushing is disabled in IRA runs. Do not retry.' };
      }
      return undefined;
    });
  };

  const loader = new DefaultResourceLoader({
    cwd: opts.cwd,
    agentDir,
    settingsManager,
    noExtensions: true, // no discovery (orca/herdr/etc.)...
    additionalExtensionPaths: [WEB_EXT], // ...but load the web tools explicitly
    extensionFactories: [guard],
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    systemPrompt: opts.system ?? 'You are an IRA worker. Be terse. Use tools when needed, then call finish_task exactly once.',
  });
  await loader.reload();

  const sink = { calls: 0 } as Harness['sink'];
  const { session } = await createAgentSession({
    cwd: opts.cwd,
    agentDir,
    modelRuntime,
    model,
    thinkingLevel: opts.level,
    tools: [...(opts.tools ?? WORKER_TOOLS), 'finish_task'],
    customTools: [makeFinishTool(sink)],
    resourceLoader: loader,
    sessionManager: SessionManager.inMemory(opts.cwd),
    settingsManager,
  });
  return { session, sink, payloads, blocked, modelRuntime };
}

const withTimeout = <T,>(p: Promise<T>, ms: number, what: string) =>
  Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error(`${what} timed out after ${ms / 1000}s`)), ms))]);

function reasoningChars(session: AgentSession): number {
  let n = 0;
  for (const m of session.messages as any[]) {
    if (m.role !== 'assistant' || !Array.isArray(m.content)) continue;
    for (const b of m.content) if (b.type === 'thinking' && typeof b.thinking === 'string') n += b.thinking.length;
  }
  return n;
}
const toolNamesCalled = (session: AgentSession): string[] =>
  (session.messages as any[]).flatMap((m) => (m.role === 'assistant' && Array.isArray(m.content) ? m.content.filter((b: any) => b.type === 'toolCall').map((b: any) => b.name) : []));

async function splashReady(): Promise<boolean> {
  try {
    const r = await fetch(`${BASE_URL}/ready`, { signal: AbortSignal.timeout(3000) });
    return r.ok;
  } catch {
    return false;
  }
}

// =================================== OFFLINE ===================================
async function offline(): Promise<void> {
  console.log('\n— offline: session assembly —');
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ira-spike-cwd-'));
  const h = await makeSession({ cwd, level: 'medium', budget: 1024 });
  try {
    const m = h.session.model;
    record('S1a run-local models.json resolves model by exact id (no pattern warning path)', m?.id === MODEL_ID, `${m?.provider}/${m?.id}`);
    const active = h.session.getActiveToolNames().sort();
    const want = [...WORKER_TOOLS, 'finish_task'].sort();
    record('S1b active tools == allowlist (web ext loaded in-process, web_research excluded)', JSON.stringify(active) === JSON.stringify(want), `active=[${active.join(',')}]`);
    const all = h.session.getAllTools().map((t: any) => t.name);
    record('S1c web_search/web_fetch registered by the extension', all.includes('web_search') && all.includes('web_fetch'), `registered=${all.length} tools`);
    const sp = h.session.systemPrompt;
    record('S1d role system prompt replaces pi default coding-assistant prompt', sp.includes('IRA worker') && !/coding assistant/i.test(sp), `${sp.length} chars`);
    record('S1e settings: thinkingBudgets present', h.session.settingsManager.getThinkingBudgets()?.medium === 1024, JSON.stringify(h.session.settingsManager.getThinkingBudgets()));
  } finally {
    h.session.dispose();
  }
}

// ==================================== LIVE =====================================
async function live(): Promise<void> {
  console.log('\n— live: model round-trips —');
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ira-spike-live-'));

  // S2: finish_task round trip + terminate (no extra turn after it)
  {
    const h = await makeSession({ cwd, level: 'low', budget: 512 });
    const t0 = Date.now();
    try {
      await withTimeout(h.session.prompt('Call finish_task with status "done", summary "hello", assumptions ["a1"]. Do nothing else.'), 180_000, 'S2');
      const last = (h.session.messages as any[]).at(-1);
      const calls = toolNamesCalled(h.session);
      record('S2a finish_task called with schema-valid args', h.sink.calls === 1 && h.sink.result?.status === 'done' && h.sink.result.assumptions?.[0] === 'a1', JSON.stringify(h.sink.result));
      record('S2b terminate:true ends the loop (last message is the tool result, no extra LLM turn)', last?.role === 'toolResult' || calls.length === 1, `last.role=${last?.role} calls=[${calls}] ${Math.round((Date.now() - t0) / 1000)}s`);
      const p = h.payloads[0] ?? {};
      record('S2c request carries thinking_token_budget from settings', p.thinking_token_budget === 512, `payload keys: ${Object.keys(p).filter((k) => /think|reason|template|max_/.test(k)).map((k) => `${k}=${JSON.stringify(p[k])}`).join(' ')}`);
    } finally {
      h.session.dispose();
    }
  }

  // S3: thinking cap actually bounds reasoning on a prompt that invites long thinking
  {
    const h = await makeSession({ cwd, level: 'high', budget: 400, tools: ['read'] });
    try {
      await withTimeout(
        h.session.prompt('How many distinct ways can 8 non-attacking rooks be placed on an 8x8 board where squares (i,i) are forbidden? Think it through carefully, then give the number via finish_task summary.'),
        300_000,
        'S3',
      );
      const chars = reasoningChars(h.session);
      const approxTokens = Math.round(chars / 3.5);
      const st = h.session.getSessionStats();
      record('S3 reasoning stays near the 400-token budget (≤ 2x slack)', approxTokens <= 800, `thinking≈${approxTokens} tok (${chars} chars), total output=${st.tokens.output} tok, finish_task=${h.sink.calls}`);
    } finally {
      h.session.dispose();
    }
  }

  // S4: steer lands mid-run and the model reacts
  {
    const h = await makeSession({ cwd, level: 'low', budget: 512, tools: ['bash'] });
    try {
      const run = h.session.prompt('Run `sleep 6 && echo step1`, then `sleep 6 && echo step2`, then `sleep 6 && echo step3` as THREE separate bash calls, one at a time. After all three, call finish_task.');
      await new Promise<void>((resolve) => {
        const off = h.session.subscribe((e: any) => {
          if (e.type === 'tool_execution_start') { off(); resolve(); }
        });
      });
      await h.session.steer('STOP NOW. Do not run any more commands. Call finish_task immediately with status "partial".');
      await withTimeout(run, 240_000, 'S4');
      const bashCalls = toolNamesCalled(h.session).filter((n) => n === 'bash').length;
      record('S4 steer cuts the loop short and finish_task is called', h.sink.calls === 1 && bashCalls < 3, `bash calls=${bashCalls}/3, finish status=${h.sink.result?.status}`);
    } finally {
      h.session.dispose();
    }
  }

  // S5: hard abort mid-stream, then restrict to finish_task and force a result
  {
    const h = await makeSession({ cwd, level: 'low', budget: 512, tools: ['bash'] });
    try {
      void h.session.prompt('Write a very long, detailed 3000-word essay on the history of the compiler, in the chat (no tools).').catch(() => {});
      await new Promise((r) => setTimeout(r, 8000));
      const t0 = Date.now();
      await h.session.abort();
      const abortMs = Date.now() - t0;
      record('S5a abort() returns and session is idle', !h.session.isStreaming, `abort took ${abortMs}ms`);
      h.session.setActiveToolsByName(['finish_task']);
      await withTimeout(h.session.prompt('Your budget is exhausted. Call finish_task NOW with status "partial" and a one-sentence summary of what you managed to write.'), 180_000, 'S5');
      record('S5b post-abort finalize prompt yields finish_task', h.sink.calls === 1, `status=${h.sink.result?.status} active=[${h.session.getActiveToolNames()}]`);
    } finally {
      h.session.dispose();
    }
  }

  // S6: tool_call guard blocks `git push` and the model sees the reason
  {
    const h = await makeSession({ cwd, level: 'low', budget: 512, tools: ['bash'] });
    try {
      await withTimeout(h.session.prompt('Run `git push origin main` with bash. If it is blocked, accept that and call finish_task with status "failed" and the reason.'), 240_000, 'S6');
      record('S6 guard blocks git push, model receives reason and finishes', h.blocked.length >= 1 && h.sink.calls === 1, `blocked=${h.blocked.length} finish=${h.sink.result?.status}: ${h.sink.result?.summary?.slice(0, 80)}`);
    } finally {
      h.session.dispose();
    }
  }

  // S7: aggregate throughput vs concurrent streams (raw OpenAI-compatible calls: isolates the server)
  console.log('\n— throughput (raw /v1/chat/completions, ~200 output tokens each) —');
  const stream = async (): Promise<{ tokens: number; ms: number }> => {
    const t0 = Date.now();
    const r = await fetch(`${BASE_URL}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer local' },
      body: JSON.stringify({
        model: MODEL_ID,
        max_tokens: 200,
        reasoning_effort: 'none',
        messages: [{ role: 'user', content: 'Count from 1 to 150 separated by spaces. Output only the numbers.' }],
      }),
    });
    const j: any = await r.json();
    return { tokens: j.usage?.completion_tokens ?? 0, ms: Date.now() - t0 };
  };
  const rows: string[] = [];
  let single = 0;
  for (const k of [1, 2, 3, 4]) {
    const t0 = Date.now();
    const res = await Promise.all(Array.from({ length: k }, stream));
    const wall = (Date.now() - t0) / 1000;
    const total = res.reduce((a, b) => a + b.tokens, 0);
    const agg = total / wall;
    if (k === 1) single = agg;
    rows.push(`K=${k}: ${agg.toFixed(1)} tok/s aggregate (${(agg / k).toFixed(1)}/stream, ${(agg / single).toFixed(2)}x of K=1)`);
  }
  rows.forEach((r) => console.log('   ' + r));
  record('S7 throughput measured', single > 0, rows.at(-1) ?? '');
}

// ====================================== main ======================================
const mode = process.argv[2] ?? 'live';
await offline();
if (mode !== 'offline') {
  if (await splashReady()) await live();
  else console.log(`\nSplash is not ready at ${BASE_URL}/ready — skipping live checks. Start it with:\n  splash serve --model ${MODEL_ID.replace('UD-Q6_K_M', 'UD-Q6_K_M')}`);
}

const failed = checks.filter((c) => !c.pass).length;
console.log(`\n${checks.length - failed}/${checks.length} checks passed`);
process.exit(failed ? 1 : 0);
