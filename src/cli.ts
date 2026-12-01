import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Command } from 'commander';
import { mainAnswer } from './answer.js';
import { Board } from './board.js';
import { iraHome, loadConfig, resolveModel, settingOverrides } from './config.js';
import { collectFacts, renderFacts } from './facts.js';
import { formatDuration, nextClockTime, parseDuration, readJson } from './fsutil.js';
import { Journal, missingDeliverables, renderReport } from './journal.js';
import { Evidence } from './evidence.js';
import { persistBoard } from './loop.js';
import { applyPlan, runPreflight, terminalIO } from './preflight.js';
import { createAgentEnv, webToolsProblem } from './agent/session.js';
import { piPreflightFactory } from './agent/factory.js';
import { RunStore, createRun, listRuns, resolveRun, runPaths, type RunMeta } from './run.js';
import { gitCommonDir, sandboxed, writeSeatbeltProfile } from './sandbox.js';
import { collectRunStats, collectTaskStats, renderStats, renderTasks, reportNumbers } from './stats.js';
import { describeServer, isServerUp } from './server.js';
import { checkSearch, searchGate } from './websearch.js';
import { Workspace } from './workspace.js';

const fmtTok = (n: number) => (n < 1000 ? `${n}` : `${(n / 1000).toFixed(1)}k`);

function loadBoard(meta: RunMeta): Board {
  const saved = readJson<ReturnType<Board['toJSON']>>(runPaths(meta.runDir).board);
  return saved ? Board.fromJSON(saved) : new Board();
}

/** One human-readable line per events.jsonl record. */
export function formatEvent(e: any): string {
  const t = String(e.ts ?? '').slice(11, 19);
  const rest: Record<string, unknown> = { ...e };
  delete rest.ts;
  delete rest.type;
  const kv = (keys: string[]) => keys.filter((k) => rest[k] !== undefined && rest[k] !== '').map((k) => `${k}=${typeof rest[k] === 'string' ? rest[k] : JSON.stringify(rest[k])}`).join(' ');
  switch (e.type) {
    case 'task_start': return `${t} ▶ ${e.id} ${e.title} (attempt ${e.attempt})`;
    case 'task_end': return `${t} ${e.outcome === 'done' ? '✔' : e.outcome === 'failed' ? '✖' : '↻'} ${e.id} ${e.outcome}${e.commit ? ` ${e.commit}` : ''} — ${kv(['reason', 'tokens', 'toolCalls'])}`;
    case 'planner_start': return `${t} 🧭 planner: ${e.reason}`;
    case 'planner_end': return `${t} 🧭 planner done (${e.reason}, ${e.actions} action${e.actions === 1 ? '' : 's'}, ${e.open} open task${e.open === 1 ? '' : 's'})`;
    case 'objective_declared': return `${t} ★ objective declared complete: ${String(e.evidence).slice(0, 160)}`;
    case 'server_down': return `${t} ⏸ model server unreachable — paused`;
    case 'server_up': return `${t} ▶ model server back`;
    case 'warning': return `${t} ⚠ ${e.warning}`;
    case 'run_end': return `${t} ■ run ended: ${e.status}${e.reason ? ` (${e.reason})` : ''}`;
    // Before every session was recorded, only workers emitted this (with no role).
    case 'session': return `${t} · session ${e.role ?? 'worker'}${e.id ? ` ${e.id}` : ''}${e.attempt ? ` a${e.attempt}` : ''}`;
    default: return `${t} · ${e.type} ${kv(Object.keys(rest))}`.trim();
  }
}

function describeRun(meta: RunMeta, alive: boolean): string {
  const board = loadBoard(meta);
  const c = board.counts();
  const left = Date.parse(meta.deadline) - Date.now();
  const running = board.running().map((t) => `${t.id} "${t.title}" (${formatDuration(Date.now() - Date.parse(t.startedAt ?? new Date().toISOString()))})`);
  return [
    `${meta.id}   ${meta.status.toUpperCase()}${meta.status === 'running' && !alive ? ' (daemon not running!)' : ''}   phase ${meta.phase}${meta.pid ? `   pid ${meta.pid}` : ''}`,
    `  objective: ${meta.objective.split('\n')[0].slice(0, 110)}`,
    `  tasks: ${c.done} done · ${c.running} running · ${c.pending} pending · ${c.failed} failed   tokens: ${fmtTok(meta.tokens.input)} in / ${fmtTok(meta.tokens.output)} out`,
    `  deadline: ${new Date(meta.deadline).toLocaleString()} (${left > 0 ? `in ${formatDuration(left)}` : 'passed'})`,
    ...(running.length ? [`  running: ${running.join('; ')}`] : []),
    ...(meta.stopReason ? [`  stop reason: ${meta.stopReason}`] : []),
    `  branch: ${meta.branch}   workspace: ${meta.runDir}/ws`,
  ].join('\n');
}

interface StartOptions {
  repo?: string;
  until?: string;
  maxTime?: string;
  workers?: string;
  check?: string;
  foreground?: boolean;
  /** commander sets this to false for --no-preflight */
  preflight?: boolean;
  allowNoSearch?: boolean;
}

async function startRun(objective: string, o: StartOptions): Promise<number> {
  const home = iraHome();
  const cfg = loadConfig(home);
  const overrides = settingOverrides(cfg);
  if (overrides.length) console.error(`note: settings differ from the defaults (${path.join(home, 'config.json')}): ${overrides.join(', ')}`);
  const model = resolveModel(cfg);
  if (!(await isServerUp(model.serverUrl))) {
    console.error(`The model server is not ready at ${model.serverUrl}/ready.\nStart it first (e.g. \`splash serve --model ${model.id}\`) and retry.`);
    return 1;
  }
  if (o.until && o.maxTime) throw new Error('Use either --until or --max-time, not both');
  const now = new Date();
  const maxTimeMs = o.until ? undefined : (parseDuration(o.maxTime ?? '8h') ?? NaN);
  let deadline = o.until ? nextClockTime(o.until, now) : new Date(now.getTime() + maxTimeMs!);
  if (!deadline || Number.isNaN(deadline.getTime())) throw new Error('Could not parse --until (HH:MM) / --max-time (e.g. 8h, 45m)');
  const workers = o.workers ? Number(o.workers) : cfg.workers;
  if (!Number.isInteger(workers) || workers < 1 || workers > 8) throw new Error('--workers must be an integer 1-8');
  const repoPath = o.repo ? path.resolve(o.repo) : undefined;
  const search = searchGate(await checkSearch(cfg.webExtension, webToolsProblem), !!o.allowNoSearch);
  if (search.message) console.error(search.message);
  if (!search.start) return 1;

  const meta = createRun({ home, objective, deadline, workers, repoPath, check: o.check, now });
  const store = RunStore.open(meta.runDir);
  const { ws, warnings } = await Workspace.init({ runDir: meta.runDir, slug: meta.slug, objective: meta.objective, repoPath });
  store.update({ branch: ws.branch, baseSha: ws.baseSha, facts: await collectFacts(model, await describeServer(model.serverUrl, model.id, { engineHint: model.provider }), { now }) });
  for (const w of warnings) console.error(`warning: ${w}`);

  // Pre-flight: the user is still here, so this is the moment to ask questions and agree on the plan.
  if (o.preflight !== false && process.stdin.isTTY && process.stdout.isTTY) {
    const io = terminalIO();
    try {
      console.log('\nPre-flight: a few minutes now save a failed run. (Use --no-preflight to skip.)');
      const res = await runPreflight({
        objective: meta.objective,
        cwd: ws.wsDir,
        io,
        factory: piPreflightFactory(await createAgentEnv(cfg, store.paths)),
        serverUp: () => isServerUp(model.serverUrl),
        notes: [...(store.meta.facts ? [`\n${renderFacts(store.meta.facts)}\n`] : []), repoPath ? `The work happens on branch ${ws.branch}, a worktree of ${repoPath}; the user's checkout is never touched.` : 'This is a fresh, empty git workspace.'],
        onSession: (file) => new Journal(store.paths).event('session', { role: 'preflight', file }),
      });
      if (res.status === 'quit') {
        await ws.destroy();
        console.log('Cancelled. Nothing was started and nothing was left behind.');
        return 0;
      }
      if (res.status === 'approved') {
        const board = new Board(cfg.maxAttempts);
        const applied = applyPlan(store, board, res.plan!);
        persistBoard(store, board);
        for (const e of applied.errors) console.error(`warning: plan task skipped: ${e}`);
        console.log(`\nPlan approved: ${applied.added.length} task(s) queued, ${store.meta.dod.length} done-criteria.`);
      } else {
        console.error(`Pre-flight did not produce a plan (${res.error}). Continuing: the planner will plan on its own.`);
      }
    } finally {
      io.close();
    }
  }

  // --max-time is work time: the clock starts now, not while the user was answering pre-flight questions.
  if (maxTimeMs !== undefined) {
    deadline = new Date(Date.now() + maxTimeMs);
    store.update({ deadline: deadline.toISOString() });
  }

  writeSeatbeltProfile(store.paths.seatbelt, { runDir: meta.runDir, repoGitDir: repoPath ? gitCommonDir(repoPath) : undefined, extraWritable: cfg.sandbox.extraWritable, extraDenyRead: cfg.sandbox.extraDenyRead });

  const entry = process.argv[1];
  const { command, args } = sandboxed(process.execPath, [...process.execArgv, entry, '__daemon', meta.runDir], store.paths.seatbelt);
  const logFd = o.foreground ? undefined : fs.openSync(store.paths.daemonLog, 'a');
  const child = spawn(command, args, { cwd: meta.runDir, detached: !o.foreground, stdio: o.foreground ? 'inherit' : ['ignore', logFd!, logFd!], env: process.env });
  store.update({ pid: child.pid });
  console.log(`Run ${meta.id}\n  branch ${ws.branch} · workers ${workers} · until ${deadline.toLocaleString()} (${formatDuration(deadline.getTime() - Date.now())})`);

  if (o.foreground) {
    const code: number = await new Promise((r) => child.on('close', (c) => r(c ?? 1)));
    console.log(`\nDone (exit ${code}). Report: ${store.paths.report}`);
    return code;
  }
  child.unref();
  console.log(`\nRunning in the background (pid ${child.pid}).\n  ira status          progress\n  ira log -f          live event stream\n  ira stop            graceful stop (add --now to abort immediately)\n  ira report          the run report (also at ${store.paths.report})`);
  return 0;
}

export async function runCli(argv: string[]): Promise<void> {
  const program = new Command().name('ira').description('General-purpose long-running agent on a local model').version('2.0.0-dev');

  program
    .argument('[objective]', 'what to accomplish (research, build, fix, analyse...)')
    .option('--repo <path>', 'work on a git repo: IRA uses its own branch and worktree, never your checkout')
    .option('--until <HH:MM>', 'wall-clock deadline (next occurrence)')
    .option('--max-time <duration>', 'run for at most this long (default 8h)')
    .option('--workers <n>', 'parallel workers (default 2; Splash shares one machine, so more rarely helps: `ira stats` shows tok/s per requests in flight)')
    .option('--check <cmd>', 'shell command that must pass before work is accepted (e.g. "npm test")')
    .option('--no-preflight', 'skip the interactive questions and plan approval; the planner plans on its own')
    .option('--allow-no-search', 'start even if web search is down (otherwise IRA refuses to start)')
    .option('--foreground', 'run attached to this terminal instead of in the background')
    .action(async (objective: string | undefined, o: StartOptions) => {
      if (!objective) return program.help({ error: true });
      process.exitCode = await startRun(objective, o);
    });

  const ref = (r?: string) => resolveRun(iraHome(), r);

  program.command('status [run]').description('progress of a run (default: the latest) or a list of recent runs').action((r?: string) => {
    if (r || listRuns(iraHome()).length <= 1) {
      const meta = ref(r);
      console.log(describeRun(meta, listRuns(iraHome()).find((x) => x.meta.id === meta.id)?.alive ?? false));
    } else {
      for (const { meta, alive } of listRuns(iraHome()).slice(0, 10)) console.log(describeRun(meta, alive) + '\n');
    }
  });

  program
    .command('log [run]')
    .description('event log of a run')
    .option('-f, --follow', 'keep streaming new events')
    .action(async (r: string | undefined, o: { follow?: boolean }) => {
      const meta = ref(r);
      const file = runPaths(meta.runDir).events;
      let offset = 0;
      const drain = () => {
        if (!fs.existsSync(file)) return;
        const buf = fs.readFileSync(file);
        const chunk = buf.subarray(offset).toString('utf8');
        const lastNl = chunk.lastIndexOf('\n');
        if (lastNl < 0) return;
        offset += Buffer.byteLength(chunk.slice(0, lastNl + 1));
        for (const line of chunk.slice(0, lastNl).split('\n')) {
          try { console.log(formatEvent(JSON.parse(line))); } catch { /* partial line */ }
        }
      };
      drain();
      while (o.follow) {
        await new Promise((res) => setTimeout(res, 1000));
        drain();
        const cur = RunStore.open(meta.runDir).meta;
        if (cur.status !== 'running' && cur.status !== 'paused') { drain(); break; }
      }
    });

  program
    .command('stop [run]')
    .description('stop a run gracefully (running tasks finish, report is written)')
    .option('--now', 'abort running tasks immediately')
    .action((r: string | undefined, o: { now?: boolean }) => {
      const meta = ref(r);
      fs.writeFileSync(runPaths(meta.runDir).stopFlag, o.now ? 'now' : '');
      console.log(`Stop requested for ${meta.id}${o.now ? ' (immediate)' : ' (graceful)'}.`);
    });

  const printReport = async (r?: string) => {
    const meta = ref(r);
    const p = runPaths(meta.runDir);
    if (fs.existsSync(p.report)) return void console.log(fs.readFileSync(p.report, 'utf8'));
    // Still running, or a run from before the rename (it wrote MORNING.md): render from the saved state.
    const ws = Workspace.open(meta.runDir, meta.slug, meta.branch, meta.repoPath, meta.baseSha);
    console.log(renderReport({ meta, tasks: loadBoard(meta).all(), commits: await ws.commitsSinceBase().catch(() => []), evidence: new Evidence(`${p.state}/evidence.json`).line() || undefined, missingDeliverables: fs.existsSync(p.ws) ? missingDeliverables(meta.deliverables, p.ws) : undefined, answer: mainAnswer(p.ws, meta.deliverables), ...reportNumbers(meta.runDir) }));
  };
  program.command('report [run]').description('print the run report').action(printReport);
  program
    .command('stats [runs...]')
    .description('tokens, thinking share, model busy time, tool errors and web pages, one column per run (default: the latest)')
    .option('--json', 'print the raw numbers as JSON')
    .option('--tasks', 'one row per task attempt instead: start, duration, outcome, tokens, largest write, lost saves')
    .action((refs: string[], o: { json?: boolean; tasks?: boolean }) => {
      const dirs = (refs.length ? refs : [undefined]).map((r) => ref(r).runDir);
      if (o.tasks) {
        const per = dirs.map((d) => ({ id: path.basename(d), tasks: collectTaskStats(d) }));
        console.log(o.json ? JSON.stringify(per, null, 2) : per.map((r) => renderTasks(r.id, r.tasks)).join('\n\n'));
        return;
      }
      const stats = dirs.map((d) => collectRunStats(d));
      console.log(o.json ? JSON.stringify(stats, null, 2) : renderStats(stats));
    });
  program.command('morning [run]', { hidden: true }).action(printReport); // old name, kept so habits keep working

  program.command('__daemon <runDir>', { hidden: true }).action(async (runDir: string) => {
    const { runDaemon } = await import('./daemon.js');
    process.exit(await runDaemon(runDir));
  });

  await program.parseAsync(argv);
}
