import fs from 'node:fs';
import { Board } from './board.js';
import { iraHome, loadConfig, resolveModel } from './config.js';
import { readJson } from './fsutil.js';
import { Journal } from './journal.js';
import { Orchestrator, persistBoard } from './loop.js';
import { scoreNotes } from './rank.js';
import { RunStore } from './run.js';
import { describeServer, isServerUp } from './server.js';
import { sleepManager } from './sleep.js';
import { Evidence } from './evidence.js';
import { checkSearch, webExtensionHash } from './websearch.js';
import { Workspace } from './workspace.js';
import { QuoteChecker, taskTexts } from './quotes.js';
import { piSessionFactory } from './agent/factory.js';
import { loadProjectInstructions } from './agent/prompts.js';
import { createAgentEnv, webToolsProblem } from './agent/session.js';

/** The unattended process: runs one run to completion. Returns the process exit code. */
export async function runDaemon(runDir: string): Promise<number> {
  const store = RunStore.open(runDir);
  const journal = new Journal(store.paths);
  const cfg = loadConfig(iraHome());
  const board = (() => {
    const saved = readJson<ReturnType<Board['toJSON']>>(store.paths.board);
    return saved ? Board.fromJSON(saved, cfg.maxAttempts) : new Board(cfg.maxAttempts);
  })();
  const persist = () => persistBoard(store, board);

  // Nobody is waiting on an unattended run, so web_search may wait out a rate-limit cool-down (up to 90 s per
  // call) instead of returning nothing; the decode queue serves other sessions meanwhile. Read by the web extension.
  process.env.WEB_SEARCH_WAIT_MS ??= '90000';
  // Keep every page the run reads, whole: the session logs hold only the slices the model was shown, and a claim can be
  // checked later only against what it rests on. Read by the web extension.
  process.env.WEB_PAGES_DIR = store.paths.pages;

  const sleepOn = sleepManager.start(true);
  // What this daemon runs with. Recorded on every daemon start, not once per run: a resumed daemon reloads
  // config.json and may find a different Splash (it was upgraded between runs once, unrecorded).
  // Experiments only when on, so a run without them records what it always did.
  const experiments = { ...(cfg.planAhead ? { planAhead: true } : {}), ...(cfg.plannerTopupThinking ? { plannerTopupThinking: cfg.plannerTopupThinking } : {}) };
  const setup = await (async () => {
    const webHash = webExtensionHash(cfg.webExtension);
    const recorded = { thinking: cfg.thinking, ...(Object.keys(experiments).length ? { experiments } : {}), ...(webHash ? { webExtension: webHash } : {}) };
    try {
      const model = resolveModel(cfg);
      return { ...recorded, model: { provider: model.provider, id: model.id }, server: await describeServer(model.serverUrl, model.id, { engineHint: model.provider }) };
    } catch {
      return recorded;
    }
  })();
  journal.event('daemon_start', { pid: process.pid, sleepLock: sleepOn, node: process.version, ...setup });

  // First signal: graceful stop (running tasks finish, RUN_REPORT.md written). Second: stop now.
  let signals = 0;
  const onSignal = () => {
    fs.writeFileSync(store.paths.stopFlag, ++signals > 1 ? 'now' : '');
    journal.event('signal', { count: signals });
  };
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);

  // Checked here too, not only by the CLI: this is the process that will search. A run whose search is down goes on (the user
  // is gone, and not all work needs it), but the planner, the workers and the report say so.
  const evidence = new Evidence(`${store.paths.state}/evidence.json`);
  const search = await checkSearch(cfg.webExtension, webToolsProblem);
  journal.event('search_check', { ...search });
  evidence.noteCheck(search);
  if (search.state === 'failed') journal.entry(`Web search is down: ${search.detail ?? 'no answer'}. The run starts without it; planner and workers are told.`);

  try {
    const env = await createAgentEnv(cfg, store.paths);
    const ws = Workspace.open(runDir, store.meta.slug, store.meta.branch, store.meta.repoPath, store.meta.baseSha);
    const projectInstructions = loadProjectInstructions(ws.wsDir);
    // One reader of what the run read, shared by the workers' finish_task and the loop: it rereads only what grew.
    const quotes = new QuoteChecker({ pagesDir: store.paths.pages, sessionsDir: store.paths.sessions, texts: () => [store.meta.objective] });
    const orch = new Orchestrator({
      store,
      board,
      ws,
      journal,
      cfg,
      factory: piSessionFactory(env, { board, store, persist, quotes: async (task, cwd) => quotes.checkFiles(cwd, await ws.touchedFiles(task.id), taskTexts(task)) }),
      quotes,
      promptCtx: () => ({ meta: store.meta, projectInstructions }),
      serverUp: () => isServerUp(env.model.serverUrl),
      evidence,
      // Only Splash has the endpoint (rank.ts).
      rankNotes: 'server' in setup && setup.server.engine === 'splash' ? (notes, signal) => scoreNotes(env.model.serverUrl, env.model.id, notes, signal) : undefined,
    });
    const end = await orch.run();
    return end === 'failed' ? 1 : 0;
  } catch (err: any) {
    journal.event('daemon_error', { error: String(err?.stack ?? err) });
    store.update({ status: 'failed', phase: 'done', endedAt: new Date().toISOString(), stopReason: `daemon error: ${err?.message ?? err}` });
    return 1;
  } finally {
    sleepManager.stop();
  }
}
