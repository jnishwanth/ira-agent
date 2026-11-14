import path from 'node:path';
import {
  type RunConfig,
  type WorkerTask,
  type WorkerResult,
  type LeadTurnOutput,
  type StepTelemetry,
  type TaskEffort,
  type PiOutput,
  WorkerTimeoutError,
  FatalModelServerError,
  DEFAULT_WORKER_TOOLS,
  BASH_WORKER_TOOLS,
  LEAD_TOOLS,
} from './types.js';
import { StateManager } from './state.js';
import {
  buildContextIndex,
  formatContextManifest,
  writeContextIndex,
} from './context.js';
import { buildLeadPrompt, parseLeadOutput } from './prompts/lead.js';
import { buildWorkerPrompt } from './prompts/worker.js';
import { runPi } from './pi-runner.js';
import { sleepManager } from './sleep.js';

export interface OrchestratorUI {
  onWaveStart?: (wave: number, isLead: boolean, taskCount: number) => void;
  onWorkerStatus?: (taskId: string, status: string) => void;
  onLeadComplete?: (wave: number, summary: string, nextWaveCount: number) => void;
  onLog?: (message: string) => void;
  onStepTelemetry?: (step: StepTelemetry) => void;
}

export interface OrchestratorOptions {
  runner?: typeof runPi;
  ui?: OrchestratorUI;
  stateManager?: StateManager;
}

export class Orchestrator {
  public config: RunConfig;
  public stateManager: StateManager;
  private runner: typeof runPi;
  private ui?: OrchestratorUI;
  private contextManifest = '';

  constructor(config: RunConfig, options: OrchestratorOptions = {}) {
    this.config = { ...config };
    this.runner = options.runner ?? runPi;
    this.ui = options.ui;

    if (options.stateManager) {
      this.stateManager = options.stateManager;
    } else if (config.runDir && StateManager.exists(config.runDir)) {
      this.stateManager = StateManager.resume(config.runDir);
    } else {
      this.stateManager = StateManager.create(this.config);
      // Ensure runDir matches resolved directory from stateManager
      this.config.runDir = this.stateManager.runDir;
    }
  }

  getReserveMs(): number {
    return Math.min(120_000, Math.floor(this.config.maxTimeMs * 0.25));
  }

  getRemainingTimeMs(): number {
    const elapsed = this.stateManager.getElapsedMs();
    return Math.max(0, this.config.maxTimeMs - elapsed);
  }

  getWorkerTimeoutMs(): number {
    const remainingMs = this.getRemainingTimeMs();
    const reserveMs = this.getReserveMs();
    const availableMs = remainingMs - reserveMs;
    return Math.max(30_000, Math.min(this.config.workerTimeoutMs, availableMs));
  }

  private async runWorkerTask(task: WorkerTask, timeoutMs: number): Promise<WorkerResult> {
    const seatbeltPath = path.join(this.stateManager.runDir, '.state', 'seatbelt.sb');
    const scratchDir = path.join(this.stateManager.runDir, '.state', 'scratch');

    const prompt = buildWorkerPrompt({
      objective: this.config.objective,
      task,
      contextManifest: this.contextManifest,
      ledger: this.stateManager.getLedger(),
      allowBash: this.config.allowBash,
      scratchDir,
      yolo: this.config.yolo,
    });

    const tools = this.config.allowBash ? [...BASH_WORKER_TOOLS] : [...DEFAULT_WORKER_TOOLS];
    const cwd = this.config.allowBash ? scratchDir : this.stateManager.runDir;
    // In normal mode, clamp worker effort to 'low'. In yolo mode, run tool-gathering at 'medium' to prevent ~1500 think tokens per turn before tool calls.
    const effort: TaskEffort = this.config.yolo ? 'medium' : 'low';
    const wave = this.stateManager.getState().currentWave;

    this.ui?.onWorkerStatus?.(task.id, 'starting');

    const stepStartIso = new Date().toISOString();
    const stepTele: StepTelemetry = {
      stepId: task.id,
      wave,
      role: 'worker',
      title: task.title,
      effort,
      status: 'running',
      startedAt: stepStartIso,
      durationMs: 0,
      llmComputeMs: 0,
      toolIoMs: 0,
      turns: 0,
      tokens: {
        initialInput: 0,
        peakInput: 0,
        cumulativeInput: 0,
        output: 0,
        visibleOutputEst: 0,
        thinkRatio: 0,
        tokPerSec: 0,
      },
      toolCalls: [],
      toolCounts: {},
      currentActivity: 'starting',
    };

    this.stateManager.upsertStepTelemetry(stepTele);
    this.stateManager.recordEvent('step_start', { stepId: task.id, wave, role: 'worker', title: task.title });

    try {
      const output = await this.runner({
        prompt,
        thinking: effort,
        tools,
        timeoutMs,
        seatbeltPath,
        useSandbox: true,
        cwd,
        model: this.config.model,
        taskId: task.id,
        maxTurns: this.config.yolo ? 6 : 4,
        maxToolCalls: this.config.yolo ? 12 : 8,
        salvageThinking: 'high',
        onStatusUpdate: (id, st) => {
          this.ui?.onWorkerStatus?.(id, st);
          stepTele.currentActivity = st;
          this.stateManager.upsertStepTelemetry(stepTele);
        },
        onTelemetryUpdate: (partial) => {
          Object.assign(stepTele, partial);
          this.stateManager.upsertStepTelemetry(stepTele);
          this.ui?.onStepTelemetry?.(stepTele);
        },
      });

      // Save successful markdown output
      this.stateManager.saveWorkerFinding(wave, task.id, output.text);

      // Merge queries and URLs into ledger
      this.stateManager.mergeLedger(output.queriesExecuted, output.urlsFetched);

      // Record tokens
      this.stateManager.recordTokens(output.tokens.input, output.tokens.output);

      // Update step telemetry
      stepTele.status = 'completed';
      stepTele.endedAt = new Date().toISOString();
      stepTele.durationMs = output.durationMs;
      stepTele.llmComputeMs = output.llmComputeMs ?? Math.max(1, output.durationMs);
      stepTele.toolIoMs = output.toolIoMs ?? 0;
      stepTele.timeToFirstTokenMs = output.timeToFirstTokenMs ?? output.durationMs;
      stepTele.turns = output.turns ?? 1;
      stepTele.tokens = {
        initialInput: output.tokens.input,
        peakInput: output.tokens.input,
        cumulativeInput: output.tokens.input,
        output: output.tokens.output,
        visibleOutputEst: output.visibleOutputEst ?? Math.ceil(output.text.length / 4),
        thinkRatio: output.thinkRatio ?? 0,
        tokPerSec: output.tokPerSec ?? 0,
      };
      stepTele.toolCalls = output.toolCalls ?? [];
      stepTele.toolCounts = output.toolCounts ?? {};
      stepTele.currentActivity = 'done';

      this.stateManager.upsertStepTelemetry(stepTele);
      this.stateManager.recordEvent('step_end', { stepId: task.id, status: 'completed', durationMs: output.durationMs });

      this.ui?.onWorkerStatus?.(task.id, 'done');
      this.ui?.onStepTelemetry?.(stepTele);

      return {
        taskId: task.id,
        title: task.title,
        status: 'completed',
        markdown: output.text,
        queriesExecuted: output.queriesExecuted,
        urlsFetched: output.urlsFetched,
        durationMs: output.durationMs,
        tokens: output.tokens,
        telemetry: stepTele,
      };
    } catch (err: any) {
      if (err instanceof FatalModelServerError) {
        stepTele.status = 'failed';
        stepTele.error = err.message;
        stepTele.endedAt = new Date().toISOString();
        this.stateManager.upsertStepTelemetry(stepTele);
        this.stateManager.recordEvent('step_end', { stepId: task.id, status: 'failed', error: err.message });
        throw err;
      }

      const isTimeout = err instanceof WorkerTimeoutError || /timed out/i.test(err?.message || '');
      const failureStatus = isTimeout ? 'timeout' : 'failed';
      const partial: PiOutput | undefined = err?.partialOutput;

      let failureMarkdown = `# Task Failed: ${task.title}
Task ID: ${task.id}
Status: TIMEOUT/FAILED
Error: ${err?.message || 'Unknown error occurred'}
`;
      if (partial?.text) {
        failureMarkdown += `\n## Partial Worker Output Prior to Timeout\n${partial.text}\n`;
      }

      this.stateManager.saveWorkerFinding(wave, task.id, failureMarkdown);

      if (partial?.tokens && (partial.tokens.input > 0 || partial.tokens.output > 0)) {
        this.stateManager.recordTokens(partial.tokens.input, partial.tokens.output);
      }

      stepTele.status = failureStatus;
      stepTele.error = err?.message;
      stepTele.endedAt = new Date().toISOString();
      stepTele.durationMs = partial?.durationMs ?? timeoutMs;
      stepTele.llmComputeMs = partial?.llmComputeMs ?? Math.max(1, stepTele.durationMs);
      stepTele.toolIoMs = partial?.toolIoMs ?? 0;
      stepTele.timeToFirstTokenMs = partial?.timeToFirstTokenMs ?? stepTele.durationMs;
      stepTele.turns = partial?.turns ?? stepTele.turns;
      if (partial?.tokens) {
        stepTele.tokens = {
          initialInput: partial.tokens.input,
          peakInput: partial.tokens.input,
          cumulativeInput: partial.tokens.input,
          output: partial.tokens.output,
          visibleOutputEst: partial.visibleOutputEst ?? Math.ceil((partial.text?.length || 0) / 4),
          thinkRatio: partial.thinkRatio ?? 0,
          tokPerSec: partial.tokPerSec ?? 0,
        };
      }
      stepTele.toolCalls = partial?.toolCalls ?? stepTele.toolCalls ?? [];
      stepTele.toolCounts = partial?.toolCounts ?? stepTele.toolCounts ?? {};
      stepTele.currentActivity = failureStatus;

      this.stateManager.upsertStepTelemetry(stepTele);
      this.stateManager.recordEvent('step_end', { stepId: task.id, status: failureStatus, error: err?.message });

      this.ui?.onWorkerStatus?.(task.id, failureStatus);
      this.ui?.onStepTelemetry?.(stepTele);

      return {
        taskId: task.id,
        title: task.title,
        status: failureStatus,
        markdown: failureMarkdown,
        queriesExecuted: partial?.queriesExecuted ?? [],
        urlsFetched: partial?.urlsFetched ?? [],
        durationMs: stepTele.durationMs,
        tokens: partial?.tokens ?? { input: 0, output: 0 },
        error: err?.message,
        telemetry: stepTele,
      };
    }
  }

  private async runWorkerPool(tasks: WorkerTask[], timeoutMs: number): Promise<WorkerResult[]> {
    const concurrency = this.config.concurrency;

    if (concurrency <= 0 || tasks.length <= concurrency) {
      // Unbounded: dispatch all concurrently
      return Promise.all(tasks.map((task) => this.runWorkerTask(task, timeoutMs)));
    }

    // Bounded worker pool
    const results: WorkerResult[] = new Array(tasks.length);
    let nextIndex = 0;

    const runWorkerSlot = async (): Promise<void> => {
      while (nextIndex < tasks.length) {
        const index = nextIndex++;
        const task = tasks[index];
        results[index] = await this.runWorkerTask(task, timeoutMs);
      }
    };

    const poolWorkers = Array.from({ length: concurrency }, () => runWorkerSlot());
    await Promise.all(poolWorkers);

    return results;
  }

  private async runLeadTurn(
    currentWave: number,
    waveFindings: Array<{ taskId: string; markdown: string }>,
    forceFinalSynthesis: boolean
  ): Promise<LeadTurnOutput> {
    const seatbeltPath = path.join(this.stateManager.runDir, '.state', 'seatbelt.sb');
    const previousDoc = this.stateManager.readDocument();

    // Wave 0 Lead runs at 'medium' to frame problems in <60s; Wave 1+ Lead runs at 'high' for deep synthesis.
    const effort: TaskEffort = currentWave === 0 ? 'medium' : 'high';
    const stepId = `lead-w${currentWave}`;
    const stepStartIso = new Date().toISOString();

    const prompt = buildLeadPrompt({
      objective: this.config.objective,
      contextManifest: this.contextManifest,
      ledger: this.stateManager.getLedger(),
      currentDocument: previousDoc,
      latestWaveFindings: waveFindings,
      budget: {
        currentWave,
        maxWaves: this.config.maxWaves,
        elapsedMs: this.stateManager.getElapsedMs(),
        maxTimeMs: this.config.maxTimeMs,
        forceFinalSynthesis,
      },
      yolo: this.config.yolo,
    });

    const stepTele: StepTelemetry = {
      stepId,
      wave: currentWave,
      role: 'lead',
      title: currentWave === 0 ? 'Wave 0 Problem Framing & Task Planning' : `Wave ${currentWave} Synthesis`,
      effort,
      status: 'running',
      startedAt: stepStartIso,
      durationMs: 0,
      llmComputeMs: 0,
      toolIoMs: 0,
      turns: 0,
      tokens: {
        initialInput: 0,
        peakInput: 0,
        cumulativeInput: 0,
        output: 0,
        visibleOutputEst: 0,
        thinkRatio: 0,
        tokPerSec: 0,
      },
      toolCalls: [],
      toolCounts: {},
      currentActivity: 'synthesizing',
    };

    this.stateManager.upsertStepTelemetry(stepTele);
    this.stateManager.recordEvent('step_start', { stepId, wave: currentWave, role: 'lead' });

    const executeLeadCall = async () => {
      const output = await this.runner({
        prompt,
        thinking: effort,
        tools: [...LEAD_TOOLS],
        timeoutMs: this.config.yolo
          ? Math.max(1_800_000, this.config.workerTimeoutMs * 2)
          : Math.max(900_000, this.config.workerTimeoutMs * 2),
        seatbeltPath,
        useSandbox: true,
        cwd: this.stateManager.runDir,
        model: this.config.model,
        taskId: stepId,
        onStatusUpdate: (_, st) => {
          this.ui?.onWorkerStatus?.(stepId, st);
          stepTele.currentActivity = st;
          this.stateManager.upsertStepTelemetry(stepTele);
        },
        onTelemetryUpdate: (partial) => {
          Object.assign(stepTele, partial);
          this.stateManager.upsertStepTelemetry(stepTele);
          this.ui?.onStepTelemetry?.(stepTele);
        },
      });

      this.stateManager.recordTokens(output.tokens.input, output.tokens.output);

      stepTele.status = 'completed';
      stepTele.endedAt = new Date().toISOString();
      stepTele.durationMs = output.durationMs;
      stepTele.llmComputeMs = output.llmComputeMs ?? Math.max(1, output.durationMs);
      stepTele.toolIoMs = output.toolIoMs ?? 0;
      stepTele.timeToFirstTokenMs = output.timeToFirstTokenMs ?? output.durationMs;
      stepTele.turns = output.turns ?? 1;
      stepTele.tokens = {
        initialInput: output.tokens.input,
        peakInput: output.tokens.input,
        cumulativeInput: output.tokens.input,
        output: output.tokens.output,
        visibleOutputEst: output.visibleOutputEst ?? Math.ceil(output.text.length / 4),
        thinkRatio: output.thinkRatio ?? 0,
        tokPerSec: output.tokPerSec ?? 0,
      };
      stepTele.toolCalls = output.toolCalls ?? [];
      stepTele.toolCounts = output.toolCounts ?? {};
      stepTele.currentActivity = 'done';

      this.stateManager.upsertStepTelemetry(stepTele);
      this.stateManager.recordEvent('step_end', { stepId, status: 'completed', durationMs: output.durationMs });
      this.ui?.onStepTelemetry?.(stepTele);

      const parsed = parseLeadOutput(output.text, previousDoc);
      if (previousDoc.length > 1000 && parsed.documentMarkdown.includes('## Wave Update')) {
        this.stateManager.recordShrinkageEvent();
      }

      return parsed;
    };

    // Lead turn retry guard: max 1 retry on parser or runner failure
    try {
      const parsed = await executeLeadCall();
      if (parsed.status === 'continue' && parsed.nextWave.length === 0) {
        parsed.status = 'done';
      }
      return parsed;
    } catch (firstErr: any) {
      if (firstErr instanceof FatalModelServerError) {
        stepTele.status = 'failed';
        stepTele.error = firstErr.message;
        stepTele.endedAt = new Date().toISOString();
        this.stateManager.upsertStepTelemetry(stepTele);
        throw firstErr;
      }

      this.stateManager.recordLeadRetry();
      this.ui?.onLog?.(`Lead turn wave ${currentWave} encountered an issue: ${firstErr.message}. Retrying once...`);

      try {
        const retryParsed = await executeLeadCall();
        if (retryParsed.status === 'continue' && retryParsed.nextWave.length === 0) {
          retryParsed.status = 'done';
        }
        return retryParsed;
      } catch (secondErr: any) {
        stepTele.status = 'failed';
        stepTele.error = secondErr.message;
        stepTele.endedAt = new Date().toISOString();
        this.stateManager.upsertStepTelemetry(stepTele);
        this.stateManager.recordEvent('step_end', { stepId, status: 'failed', error: secondErr.message });
        throw new Error(`Lead turn wave ${currentWave} failed after retry: ${secondErr.message}`);
      }
    }
  }

  async run(): Promise<string> {
    // 1. Sleep Lock Management
    if (this.config.preventSleep) {
      sleepManager.start(true);
    }

    try {
      // 2. Index Local Context Files (-c)
      if (this.config.contextPaths.length > 0) {
        const entries = await buildContextIndex(this.config.contextPaths);
        const indexJsonPath = path.join(this.stateManager.runDir, '.state', 'context-index.json');
        writeContextIndex(indexJsonPath, entries);
        this.contextManifest = formatContextManifest(entries);
      } else {
        this.contextManifest = '(No local context files provided via -c/--context)';
      }

      // 3. Unified State Machine Loop
      while (true) {
        const state = this.stateManager.getState();
        const currentWave = state.currentWave;

        // a) Worker Wave Execution (Wave 1..N or resumed mid-wave)
        if (state.pendingWaveTasks.length > 0) {
          const existingFindings = this.stateManager.loadWaveFindings(currentWave);
          // Only skip tasks with valid, completed output; retry failure stubs
          const completedTaskIds = new Set(
            existingFindings
              .filter((f) => !f.markdown.includes('Status: TIMEOUT/FAILED'))
              .map((f) => f.taskId)
          );

          const unfinishedTasks = state.pendingWaveTasks.filter(
            (task) => !completedTaskIds.has(task.id)
          );

          if (unfinishedTasks.length > 0) {
            this.ui?.onWaveStart?.(currentWave, false, unfinishedTasks.length);
            const workerTimeoutMs = this.getWorkerTimeoutMs();
            await this.runWorkerPool(unfinishedTasks, workerTimeoutMs);
          }

          // Mark pending tasks cleared for this wave
          this.stateManager.saveState({ pendingWaveTasks: [] });
          this.stateManager.recordEvent('wave_tasks_cleared', { wave: currentWave });

          // Failure Short-Circuit: If all workers for this wave timed out or failed, do not launch Lead synthesis!
          const allWaveFindings = this.stateManager.loadWaveFindings(currentWave);
          if (
            allWaveFindings.length > 0 &&
            allWaveFindings.every((f) => f.markdown.includes('Status: TIMEOUT/FAILED'))
          ) {
            this.stateManager.saveState({
              status: 'failed',
              pendingWaveTasks: [],
            });
            this.stateManager.recordEvent('all_workers_failed', {
              wave: currentWave,
              failedTaskCount: allWaveFindings.length,
            });
            throw new Error(
              `All ${allWaveFindings.length} workers in wave ${currentWave} timed out or failed. Halting run immediately without synthesis.`
            );
          }
        }

        // b) Compute Deadline & Force Final Synthesis
        const remainingMs = this.getRemainingTimeMs();
        const reserveMs = this.getReserveMs();
        const forceFinalSynthesis =
          currentWave >= this.config.maxWaves || remainingMs <= reserveMs;

        // c) Lead Turn (Wave findings empty on Wave 0)
        const waveFindings =
          currentWave > 0 ? this.stateManager.loadWaveFindings(currentWave) : [];

        this.ui?.onWaveStart?.(currentWave, true, 0);
        const leadOutput = await this.runLeadTurn(currentWave, waveFindings, forceFinalSynthesis);

        // d) Hard Budget Override: LLM cannot override hard wave or time limit
        if (forceFinalSynthesis) {
          leadOutput.status = 'done';
          leadOutput.nextWave = [];
        }

        // Deterministic Code Enforcement of the 2-Wave Adversarial Minimum in --yolo mode
        if (this.config.yolo && !forceFinalSynthesis) {
          const minWaves = Math.min(2, this.config.maxWaves);
          if (currentWave < minWaves) {
            if (leadOutput.status === 'done' || leadOutput.nextWave.length === 0) {
              this.stateManager.recordEvent('yolo_adversarial_mandate_enforced', {
                currentWave,
                minWaves,
                originalStatus: leadOutput.status,
              });
              leadOutput.status = 'continue';
              if (leadOutput.nextWave.length === 0) {
                leadOutput.nextWave = [
                  {
                    id: `w${currentWave + 1}-t1`,
                    title: 'Adversarial Audit & Edge-Case Verification',
                    prompt: `Perform an adversarial audit of the current deliverable draft (output.md). Stress-test all core claims, mathematical calculations, performance benchmarks, and edge cases. Identify failure modes, counter-hypotheses, and omitted constraints, and provide empirical evidence or verification scripts.`,
                    effort: 'high',
                  },
                ];
              }
            }
          }
        }

        // Persist updated output.md and wave snapshot
        this.stateManager.writeDocument(leadOutput.documentMarkdown, currentWave);
        this.stateManager.saveState({
          completedWaves: currentWave,
        });
        this.stateManager.recordEvent('wave_complete', { wave: currentWave, summary: leadOutput.waveSummary });

        this.ui?.onLeadComplete?.(
          currentWave,
          leadOutput.waveSummary,
          leadOutput.nextWave.length
        );

        // e) Termination Check
        if (leadOutput.status === 'done' || leadOutput.nextWave.length === 0) {
          this.stateManager.saveState({
            status: 'completed',
            pendingWaveTasks: [],
          });
          this.stateManager.recordEvent('run_completed', {
            totalWaves: currentWave,
            deliverable: path.join(this.stateManager.runDir, 'output.md'),
          });
          break;
        }

        // Advance to next wave
        const nextWaveNum = currentWave + 1;
        this.stateManager.saveState({
          currentWave: nextWaveNum,
          pendingWaveTasks: leadOutput.nextWave,
        });
      }

      return path.join(this.stateManager.runDir, 'output.md');
    } finally {
      if (this.config.preventSleep) {
        sleepManager.stop();
      }
    }
  }
}
