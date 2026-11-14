import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Command } from 'commander';
import { Board } from './board.js';
import { iraHome, loadConfig, resolveModel } from './config.js';
import { formatDuration, nextClockTime, parseDuration, readJson } from './fsutil.js';
import { renderMorning } from './journal.js';
import { RunStore, createRun, listRuns, resolveRun, runPaths, type RunMeta } from './run.js';
import { gitCommonDir, sandboxed, writeSeatbeltProfile } from './sandbox.js';
import { isServerUp } from './server.js';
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
  preflight?: boolean;
}

async function startRun(objective: string, o: StartOptions): Promise<number> {
  const home = iraHome();
  const cfg = loadConfig(home);
  const model = resolveModel(cfg);
  if (!(await isServerUp(model.serverUrl))) {
    console.error(`The model server is not ready at ${model.serverUrl}/ready.\nStart it first (e.g. \`splash serve --model ${model.id}\`) and retry.`);
    return 1;
  }
  if (o.until && o.maxTime) throw new Error('Use either --until or --max-time, not both');
  const now = new Date();
  const deadline = o.until ? nextClockTime(o.until, now) : new Date(now.getTime() + (parseDuration(o.maxTime ?? '8h') ?? NaN));
  if (!deadline || Number.isNaN(deadline.getTime())) throw new Error('Could not parse --until (HH:MM) / --max-time (e.g. 8h, 45m)');
  const workers = o.workers ? Number(o.workers) : cfg.workers;
  if (!Number.isInteger(workers) || workers < 1 || workers > 8) throw new Error('--workers must be an integer 1-8');
  const repoPath = o.repo ? path.resolve(o.repo) : undefined;

  const meta = createRun({ home, objective, deadline, workers, repoPath, check: o.check, now });
  const store = RunStore.open(meta.runDir);
  const { ws, warnings } = await Workspace.init({ runDir: meta.runDir, slug: meta.slug, objective: meta.objective, repoPath });
  store.update({ branch: ws.branch, baseSha: ws.baseSha });
  writeSeatbeltProfile(store.paths.seatbelt, { runDir: meta.runDir, repoGitDir: repoPath ? gitCommonDir(repoPath) : undefined, extraWritable: cfg.sandbox.extraWritable, extraDenyRead: cfg.sandbox.extraDenyRead });
  for (const w of warnings) console.error(`warning: ${w}`);

  const entry = process.argv[1];
  const { command, args } = sandboxed(process.execPath, [...process.execArgv, entry, '__daemon', meta.runDir], store.paths.seatbelt);
  const logFd = o.foreground ? undefined : fs.openSync(store.paths.daemonLog, 'a');
  const child = spawn(command, args, { cwd: meta.runDir, detached: !o.foreground, stdio: o.foreground ? 'inherit' : ['ignore', logFd!, logFd!], env: process.env });
  store.update({ pid: child.pid });
  console.log(`Run ${meta.id}\n  branch ${ws.branch} · workers ${workers} · until ${deadline.toLocaleString()} (${formatDuration(deadline.getTime() - now.getTime())})`);

  if (o.foreground) {
    const code: number = await new Promise((r) => child.on('close', (c) => r(c ?? 1)));
    console.log(`\nDone (exit ${code}). Report: ${store.paths.morning}`);
    return code;
  }
  child.unref();
  console.log(`\nRunning in the background (pid ${child.pid}).\n  ira status          progress\n  ira log -f          live event stream\n  ira stop            graceful stop (add --now to abort immediately)\n  ira morning         the report (also at ${store.paths.morning})`);
  return 0;
}

export async function runCli(argv: string[]): Promise<void> {
  const program = new Command().name('ira').description('Overnight general-purpose agent on a local model').version('2.0.0-dev');

  program
    .argument('[objective]', 'what to accomplish (research, build, fix, analyse...)')
    .option('--repo <path>', 'work on a git repo: IRA uses its own branch and worktree, never your checkout')
    .option('--until <HH:MM>', 'wall-clock deadline (next occurrence)')
    .option('--max-time <duration>', 'run for at most this long (default 8h)')
    .option('--workers <n>', 'parallel workers (default 2; Splash decodes serially, so more rarely helps)')
    .option('--check <cmd>', 'shell command that must pass before work is accepted (e.g. "npm test")')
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

  program.command('morning [run]').description('print the morning report').action(async (r?: string) => {
    const meta = ref(r);
    const p = runPaths(meta.runDir);
    if (fs.existsSync(p.morning)) return void console.log(fs.readFileSync(p.morning, 'utf8'));
    const ws = Workspace.open(meta.runDir, meta.slug, meta.branch, meta.repoPath, meta.baseSha);
    console.log(renderMorning({ meta, tasks: loadBoard(meta).all(), commits: await ws.commitsSinceBase().catch(() => []) }));
  });

  program.command('__daemon <runDir>', { hidden: true }).action(async (runDir: string) => {
    const { runDaemon } = await import('./daemon.js');
    process.exit(await runDaemon(runDir));
  });

  await program.parseAsync(argv);
}
