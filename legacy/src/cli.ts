import { Command } from 'commander';
import { spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { type RunConfig } from './types.js';
import { Orchestrator, type OrchestratorUI } from './orchestrator.js';
import { StateManager, getDefaultRunsDir, atomicWriteJson, type RunSummary } from './state.js';
import { killAllActivePiProcesses } from './pi-runner.js';
import { sleepManager } from './sleep.js';
import { startTUI } from './tui.js';

export function parseDuration(input: string | undefined, defaultMs: number): number {
  if (!input) return defaultMs;

  const trimmed = input.trim();
  const match = trimmed.match(/^(\d+(?:\.\d+)?)\s*(s|m|h|d|ms)?$/i);
  if (!match) {
    const num = Number(trimmed);
    return isNaN(num) ? defaultMs : num;
  }

  const value = parseFloat(match[1]);
  const unit = (match[2] || 'ms').toLowerCase();

  switch (unit) {
    case 's':
      return Math.round(value * 1000);
    case 'm':
      return Math.round(value * 60 * 1000);
    case 'h':
      return Math.round(value * 3600 * 1000);
    case 'd':
      return Math.round(value * 86400 * 1000);
    case 'ms':
    default:
      return Math.round(value);
  }
}

export function formatDuration(ms: number): string {
  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (hours > 0) {
    return `${String(hours).padStart(2, '0')}h ${String(minutes).padStart(2, '0')}m`;
  }
  return `${String(minutes).padStart(2, '0')}m ${String(seconds).padStart(2, '0')}s`;
}

export function formatTokens(tokens: number): string {
  if (tokens < 1000) return `${tokens}`;
  return `${(tokens / 1000).toFixed(1)}k`;
}

function formatRunTable(runs: RunSummary[]): string {
  const headers = ['RUN ID', 'STATUS', 'PID', 'WAVE', 'ELAPSED', 'TOKENS', 'DELIVERABLE'];
  const rows = runs.map((r) => [
    r.id,
    r.yolo ? `${r.status.toUpperCase()} [⚡ YOLO]` : r.status.toUpperCase(),
    r.isAlive ? `${r.pid} (active)` : `${r.pid || '--'} (dead)`,
    `${r.currentWave}/${r.maxWaves}`,
    formatDuration(r.elapsedMs),
    `${formatTokens(r.tokens.input)} in / ${formatTokens(r.tokens.output)} out`,
    r.outputPath,
  ]);

  const colWidths = headers.map((h, i) => {
    const maxVal = Math.max(...rows.map((row) => (row[i] || '').length));
    return Math.max(h.length, maxVal);
  });

  const renderRow = (row: string[]) =>
    row.map((val, i) => val.padEnd(colWidths[i])).join('  ');

  const divider = colWidths.map((w) => '─'.repeat(w)).join('  ');

  return [renderRow(headers), divider, ...rows.map(renderRow)].join('\n');
}

export class TerminalUI implements OrchestratorUI {
  private currentWave = 0;
  private maxWaves = 3;
  private workerStatuses = new Map<string, string>();
  private startTime = Date.now();
  private totalTokens = 0;
  private isLead = false;

  constructor(maxWaves: number) {
    this.maxWaves = maxWaves;
  }

  setTotalTokens(tokens: number) {
    this.totalTokens = tokens;
  }

  onWaveStart(wave: number, isLead: boolean, taskCount: number): void {
    this.currentWave = wave;
    this.isLead = isLead;
    this.workerStatuses.clear();

    if (isLead) {
      this.render();
      console.log(`\n🌊 [Wave ${wave}] Starting Lead Turn...`);
    } else {
      console.log(`\n⚡ [Wave ${wave}] Dispatching ${taskCount} parallel worker tasks...`);
      this.render();
    }
  }

  onWorkerStatus(taskId: string, status: string): void {
    this.workerStatuses.set(taskId, status);
    this.render();
  }

  onLeadComplete(wave: number, summary: string, nextWaveCount: number): void {
    console.log(`\n✓ [Wave ${wave}] Lead Synthesis Complete.`);
    if (summary) {
      console.log(`  Summary: ${summary}`);
    }
    if (nextWaveCount > 0) {
      console.log(`  Next wave tasks queued: ${nextWaveCount}`);
    }
  }

  onLog(message: string): void {
    console.log(`  ℹ ${message}`);
  }

  private render(): void {
    const elapsed = formatDuration(Date.now() - this.startTime);
    const badges: string[] = [];

    for (const [id, st] of this.workerStatuses.entries()) {
      badges.push(`[${id}: ${st}]`);
    }

    const workerLine = badges.length > 0 ? ` ${badges.join(' ')}` : '';
    const statusLine = `[Wave ${this.currentWave}/${this.maxWaves}] [${elapsed}] [Tokens: ${formatTokens(this.totalTokens)}]${this.isLead ? ' [Lead Turn]' : workerLine}`;

    if (process.stdout.isTTY) {
      process.stdout.write(`\r\x1b[K${statusLine}`);
    }
  }
}

let activeStateManager: StateManager | null = null;

function setupSignalHandlers() {
  const handleSignal = (signal: string, exitCode: number) => {
    console.log(`\n\nReceived ${signal}. Cleaning up child processes and releasing sleep lock...`);

    killAllActivePiProcesses('SIGKILL');
    sleepManager.stop();

    if (activeStateManager) {
      activeStateManager.saveState({ status: 'interrupted' });
      const outputPath = path.join(activeStateManager.runDir, 'output.md');
      console.log(`\nRun state saved: INTERRUPTED`);
      console.log(`Latest deliverable: ${outputPath}`);
      console.log(`To resume this run, execute:\n  ira --resume ${activeStateManager.runDir}\n`);
    }

    process.exit(exitCode);
  };

  process.once('SIGINT', () => handleSignal('SIGINT', 130));
  process.once('SIGTERM', () => handleSignal('SIGTERM', 143));
}

function resolveRunDir(target?: string, baseDir: string = getDefaultRunsDir()): string | null {
  if (target) {
    const resolved = path.resolve(target);
    if (fs.existsSync(resolved)) return resolved;
    const inRuns = path.resolve(baseDir, target);
    if (fs.existsSync(inRuns)) return inRuns;
    const inLocalRuns = path.resolve('./runs', target);
    if (fs.existsSync(inLocalRuns)) return inLocalRuns;
    return null;
  }

  const runs = StateManager.listRuns(baseDir);
  return runs.length > 0 ? runs[0].runDir : null;
}

export async function runCli(argv: string[]): Promise<void> {
  const program = new Command();

  program
    .name('ira')
    .description('Autonomous Parallel Wave Orchestrator for local LLM agents')
    .version('0.1.0');

  // Subcommand: ira status (alias ps, list)
  program
    .command('status')
    .alias('ps')
    .alias('list')
    .description('List recent IRA runs and their process status')
    .option('--dir <path>', 'Base runs directory')
    .action((options, cmd) => {
      const runsDir = options.dir || cmd?.parent?.opts()?.dir || getDefaultRunsDir();
      const runs = StateManager.listRuns(runsDir);
      if (runs.length === 0) {
        console.log(`\nNo IRA runs found in ${runsDir}\n`);
        return;
      }
      console.log(`\nIRA Runs in ${path.resolve(runsDir)}:\n`);
      console.log(formatRunTable(runs) + '\n');
    });

  // Subcommand: ira attach [run-dir] (alias watch)
  program
    .command('attach [run-dir]')
    .alias('watch')
    .description('Attach interactive full-screen TUI to an active or completed run')
    .option('--dir <path>', 'Base runs directory')
    .action(async (runDirArg, options, cmd) => {
      const baseDir = options?.dir || cmd?.parent?.opts()?.dir || getDefaultRunsDir();
      const targetDir = resolveRunDir(runDirArg, baseDir);
      if (!targetDir) {
        console.error(`Error: Run directory not found: ${runDirArg || `(none in ${baseDir})`}`);
        process.exit(1);
      }
      await startTUI(targetDir, false);
    });

  // Subcommand: ira stop [run-dir]
  program
    .command('stop [run-dir]')
    .description('Stop an active background IRA run')
    .option('--dir <path>', 'Base runs directory')
    .action((runDirArg, options, cmd) => {
      const baseDir = options?.dir || cmd?.parent?.opts()?.dir || getDefaultRunsDir();
      const targetDir = resolveRunDir(runDirArg, baseDir);
      if (!targetDir) {
        console.error(`Error: Run directory not found: ${runDirArg || `(none in ${baseDir})`}`);
        process.exit(1);
      }

      const telemetryFile = path.join(targetDir, '.state', 'telemetry.json');
      const stateFile = path.join(targetDir, '.state', 'state.json');

      let pid = 0;
      if (fs.existsSync(telemetryFile)) {
        try {
          const tele = JSON.parse(fs.readFileSync(telemetryFile, 'utf-8'));
          pid = tele.pid;
        } catch {}
      }

      if (!pid && fs.existsSync(stateFile)) {
        try {
          const st = JSON.parse(fs.readFileSync(stateFile, 'utf-8'));
          pid = st.pid;
        } catch {}
      }

      if (!pid) {
        console.log(`No active PID found for run: ${path.basename(targetDir)}`);
        return;
      }

      try {
        process.kill(pid, 'SIGTERM');
        console.log(`✓ Sent SIGTERM to PID ${pid} for run ${path.basename(targetDir)}`);

        // Reconcile status to interrupted
        if (fs.existsSync(telemetryFile)) {
          const tele = JSON.parse(fs.readFileSync(telemetryFile, 'utf-8'));
          tele.status = 'interrupted';
          atomicWriteJson(telemetryFile, tele);
        }
        if (fs.existsSync(stateFile)) {
          const st = JSON.parse(fs.readFileSync(stateFile, 'utf-8'));
          st.status = 'interrupted';
          atomicWriteJson(stateFile, st);
        }
      } catch (err: any) {
        if (err.code === 'ESRCH') {
          console.log(`Process PID ${pid} is already stopped.`);
        } else {
          console.error(`Failed to stop process ${pid}: ${err.message}`);
        }
      }
    });

  // Root Command: ira "<objective>" [options]
  program
    .argument('[objective]', 'Research objective or reasoning goal')
    .option('-c, --context <paths...>', 'Local files or directories to index for context', [])
    .option('--max-waves <n>', 'Maximum number of Lead-Worker waves')
    .option('--max-time <duration>', 'Total wall-clock limit (e.g. 15m, 2h, 4h)')
    .option('--worker-timeout <dur>', 'Timeout per individual Worker subprocess')
    .option('--concurrency <n>', 'Max concurrent Workers per wave (0 = uncapped)')
    .option('--allow-bash', 'Grant workers write, edit, and bash tools inside sandbox', false)
    .option('-d, --detach', 'Run orchestrator in detached background mode', false)
    .option('--internal-daemon', 'Internal flag for spawned background daemon process', false)
    .option('--resume <run-dir>', 'Resume an interrupted run directory')
    .option('--dir <path>', 'Custom output run directory path')
    .option('--model <name>', 'Optional model override passed to pi')
    .option('--no-sleep-lock', 'Disable caffeinate wake lock', false)
    .option('--yolo', 'Max-accuracy mode: force high thinking on all steps, enable sandboxed bash, expand timeouts/caps, and require adversarial verification', false)
    .action(async (objectiveArg: string | undefined, options: any) => {
      // Refinement 5: Subcommand safety check so subcommands are never swallowed as objective
      const lowerObj = (objectiveArg || '').trim().toLowerCase();
      if (['status', 'ps', 'list', 'attach', 'watch', 'stop'].includes(lowerObj)) {
        return;
      }

      // Validate that objective or --resume is provided
      if (!objectiveArg && !options.resume && !options.dir) {
        console.error('Error: <objective> is required unless resuming via --resume <run-dir>');
        program.help({ error: true });
        return;
      }

      setupSignalHandlers();

      let config: RunConfig;
      let stateManager: StateManager;

      if (options.resume) {
        const resumeDir = path.resolve(options.resume);
        if (!fs.existsSync(resumeDir)) {
          console.error(`Error: Resume directory not found at ${resumeDir}`);
          process.exit(1);
        }

        stateManager = StateManager.resume(resumeDir);
        const existingState = stateManager.getState();

        config = {
          ...existingState.config,
          maxWaves: options.maxWaves !== undefined ? parseInt(options.maxWaves, 10) : existingState.config.maxWaves,
          maxTimeMs: options.maxTime !== undefined ? parseDuration(options.maxTime, existingState.config.maxTimeMs) : existingState.config.maxTimeMs,
          workerTimeoutMs: options.workerTimeout !== undefined ? parseDuration(options.workerTimeout, existingState.config.workerTimeoutMs) : existingState.config.workerTimeoutMs,
          concurrency: options.concurrency !== undefined ? parseInt(options.concurrency, 10) : existingState.config.concurrency,
          allowBash: options.allowBash ?? existingState.config.allowBash,
          preventSleep: options.sleepLock !== false,
          model: options.model ?? existingState.config.model,
          yolo: options.yolo ?? existingState.config.yolo,
        };
      } else if (options.internalDaemon && options.dir) {
        // Internal daemon process picking up pre-created directory
        const runDir = path.resolve(options.dir);
        stateManager = StateManager.resume(runDir, process.pid);
        config = stateManager.getState().config;
      } else {
        const isYolo = Boolean(options.yolo);
        const defaultMaxWaves = isYolo ? 5 : 3;
        const maxWaves = options.maxWaves !== undefined ? parseInt(options.maxWaves, 10) : defaultMaxWaves;

        const defaultWorkerTimeoutMs = isYolo ? 25 * 60 * 1000 : 10 * 60 * 1000;
        const workerTimeoutMs = options.workerTimeout !== undefined ? parseDuration(options.workerTimeout, defaultWorkerTimeoutMs) : defaultWorkerTimeoutMs;

        const maxTimeMs = options.maxTime !== undefined ? parseDuration(options.maxTime, 4 * 3600 * 1000) : 4 * 3600 * 1000;
        const concurrency = options.concurrency !== undefined && !isNaN(parseInt(options.concurrency, 10)) ? parseInt(options.concurrency, 10) : 2;
        const allowBash = isYolo ? true : Boolean(options.allowBash);

        config = {
          objective: objectiveArg!,
          contextPaths: options.context || [],
          maxWaves,
          maxTimeMs,
          workerTimeoutMs,
          concurrency,
          allowBash,
          runDir: options.dir ? path.resolve(options.dir) : '',
          model: options.model,
          preventSleep: options.sleepLock !== false,
          yolo: isYolo,
        };

        // Refinement 1: Pre-initialize run directory with full RunConfig
        stateManager = StateManager.create(config);
      }

      activeStateManager = stateManager;

      // Case 1: --detach flag requested
      if (options.detach) {
        const cliBinary = path.resolve('dist/bin/ira.js');
        const daemonArgs = [cliBinary, '--internal-daemon', '--dir', stateManager.runDir];
        if (config.yolo) {
          daemonArgs.push('--yolo');
        }

        const daemonProcess = spawn(process.execPath, daemonArgs, {
          detached: true,
          stdio: 'ignore',
          cwd: process.cwd(),
        });

        stateManager.setPid(daemonProcess.pid!);
        daemonProcess.unref();

        console.log('\n======================================================');
        console.log('  IRA Run Started in Background');
        console.log('======================================================');
        console.log(`Run ID:        ${path.basename(stateManager.runDir)}`);
        console.log(`Run Directory: ${stateManager.runDir}`);
        console.log(`Daemon PID:    ${daemonProcess.pid}`);
        console.log(`Deliverable:   ${path.join(stateManager.runDir, 'output.md')}`);
        console.log('\nTo view live progress:');
        console.log(`  ira attach ${stateManager.runDir}`);
        console.log('\nTo check process status:');
        console.log(`  ira status`);
        console.log('\nTo stop this run:');
        console.log(`  ira stop ${stateManager.runDir}`);
        console.log('======================================================\n');
        process.exit(0);
      }

      // Case 2: Interactive TTY foreground run (Refinement 2: True Detachable Foreground TTY)
      if (process.stdout.isTTY && !options.internalDaemon) {
        const cliBinary = path.resolve('dist/bin/ira.js');
        const daemonArgs = [cliBinary, '--internal-daemon', '--dir', stateManager.runDir];
        if (config.yolo) {
          daemonArgs.push('--yolo');
        }

        const daemonProcess = spawn(process.execPath, daemonArgs, {
          detached: true,
          stdio: 'ignore',
          cwd: process.cwd(),
        });

        stateManager.setPid(daemonProcess.pid!);
        daemonProcess.unref();

        // Immediately attach full-screen interactive TUI
        await startTUI(stateManager.runDir, true);
        return;
      }

      // Case 3: Internal Daemon OR Non-TTY mode (e.g. automated test suites, CI)
      const ui = new TerminalUI(config.maxWaves);

      const orchestrator = new Orchestrator(config, {
        ui,
        stateManager,
      });

      try {
        const finalDocPath = await orchestrator.run();
        if (!options.internalDaemon) {
          console.log('\n\n======================================================');
          console.log('  IRA Run Completed Successfully!');
          console.log('======================================================');
          console.log(`Final Deliverable: ${finalDocPath}`);
          console.log(`Total Waves:       ${stateManager.getState().completedWaves}`);
          console.log(
            `Total Tokens:      Input: ${stateManager.getState().totalTokens.input}, Output: ${stateManager.getState().totalTokens.output}`
          );
          console.log('======================================================\n');
        }
        process.exit(0);
      } catch (err: any) {
        console.error(`\nIRA Run Failed: ${err.message}`);
        activeStateManager?.saveState({ status: 'failed' });
        process.exit(1);
      }
    });

  await program.parseAsync(argv);
}
