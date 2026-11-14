import fs from 'node:fs';
import path from 'node:path';
import type {
  RunConfig,
  RunState,
  Ledger,
  StepTelemetry,
  RunTelemetry,
} from './types.js';
import { writeSeatbeltProfile } from './sandbox.js';

export function slugify(text: string, maxLen = 40): string {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLen)
    .replace(/-+$/, '');
  return slug || 'objective';
}

export function formatRunTimestamp(date = new Date()): string {
  const YYYY = date.getFullYear();
  const MM = String(date.getMonth() + 1).padStart(2, '0');
  const DD = String(date.getDate()).padStart(2, '0');
  const HH = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const ss = String(date.getSeconds()).padStart(2, '0');
  return `${YYYY}-${MM}-${DD}-${HH}${mm}${ss}`;
}

let tmpSeq = 0;

export function atomicWriteJson(filePath: string, data: unknown): void {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${++tmpSeq}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf-8');
  fs.renameSync(tmp, filePath);
}

export function atomicWriteString(filePath: string, content: string): void {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${++tmpSeq}.tmp`;
  fs.writeFileSync(tmp, content, 'utf-8');
  fs.renameSync(tmp, filePath);
}

export function isPidDead(pid: number): boolean {
  if (!pid || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return false;
  } catch (err: any) {
    return err?.code === 'ESRCH'; // EPERM means process exists under another user/container
  }
}

export function getDefaultRunsDir(): string {
  return process.env.IRA_RUNS_DIR || '~/agent/ira/runs';
}

export function normalizeUrl(rawUrl: string): string {
  try {
    const urlObj = new URL(rawUrl.trim());
    // Strip hash fragment
    urlObj.hash = '';

    // Protocol and hostname are automatically normalized to lowercase by new URL()
    // Trim trailing slash on path if path !== '/'
    if (urlObj.pathname.length > 1 && urlObj.pathname.endsWith('/')) {
      urlObj.pathname = urlObj.pathname.slice(0, -1);
    }

    // Preserve query search params (?id=123)
    return urlObj.toString();
  } catch {
    // Fallback for non-standard or relative URLs
    return rawUrl.trim().split('#')[0].replace(/\/+$/, '');
  }
}

export interface RunSummary {
  id: string;
  runDir: string;
  pid: number;
  isAlive: boolean;
  status: 'running' | 'completed' | 'interrupted' | 'failed';
  objective: string;
  currentWave: number;
  maxWaves: number;
  elapsedMs: number;
  tokens: { input: number; output: number };
  outputPath: string;
  yolo?: boolean;
}

export class StateManager {
  public runDir: string;
  private stateFilePath: string;
  private ledgerFilePath: string;
  private logFilePath: string;
  private seatbeltFilePath: string;
  private outputFilePath: string;
  private telemetryFilePath: string;
  private eventsFilePath: string;

  private currentState: RunState;
  private currentLedger: Ledger;
  private currentTelemetry: RunTelemetry;

  // Track session start and prior accumulated elapsed time for --resume resilience
  private priorElapsedMs = 0;
  private currentSessionStartMs = Date.now();

  constructor(
    runDir: string,
    initialState?: RunState,
    initialLedger?: Ledger,
    initialTelemetry?: RunTelemetry
  ) {
    this.runDir = path.resolve(runDir);
    this.stateFilePath = path.join(this.runDir, '.state', 'state.json');
    this.ledgerFilePath = path.join(this.runDir, '.state', 'ledger.json');
    this.logFilePath = path.join(this.runDir, '.state', 'ira.log');
    this.seatbeltFilePath = path.join(this.runDir, '.state', 'seatbelt.sb');
    this.outputFilePath = path.join(this.runDir, 'output.md');
    this.telemetryFilePath = path.join(this.runDir, '.state', 'telemetry.json');
    this.eventsFilePath = path.join(this.runDir, '.state', 'events.jsonl');

    this.currentState = initialState ?? {
      objective: '',
      status: 'running',
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      elapsedMs: 0,
      currentWave: 0,
      pendingWaveTasks: [],
      completedWaves: 0,
      totalTokens: { input: 0, output: 0 },
      config: {
        objective: '',
        contextPaths: [],
        maxWaves: 3,
        maxTimeMs: 4 * 3600 * 1000,
        workerTimeoutMs: 10 * 60 * 1000,
        concurrency: 0,
        allowBash: false,
        runDir: this.runDir,
        preventSleep: true,
      },
    };

    this.priorElapsedMs = this.currentState.elapsedMs || 0;
    this.currentSessionStartMs = Date.now();

    this.currentLedger = initialLedger ?? {
      queries: [],
      urls: [],
    };

    this.currentTelemetry = initialTelemetry ?? {
      pid: process.pid,
      runDir: this.runDir,
      objective: this.currentState.objective,
      status: this.currentState.status,
      currentWave: this.currentState.currentWave,
      maxWaves: this.currentState.config.maxWaves,
      elapsedMs: this.currentState.elapsedMs,
      maxTimeMs: this.currentState.config.maxTimeMs,
      startedAt: this.currentState.startedAt,
      updatedAt: this.currentState.updatedAt,
      steps: [],
      aggregateTools: {},
      aggregateTokens: {
        input: 0,
        output: 0,
        visibleOutputEst: 0,
        avgThinkRatio: 0,
        avgTokPerSec: 0,
      },
      shrinkageEvents: 0,
      leadRetries: 0,
      yolo: Boolean(this.currentState.config?.yolo),
    };
  }

  static create(config: RunConfig, customPid?: number): StateManager {
    let runDir = config.runDir;
    if (!runDir) {
      const timestamp = formatRunTimestamp();
      const slug = slugify(config.objective);
      const baseName = `${timestamp}-${slug}`;
      const parentDir = getDefaultRunsDir();
      runDir = path.resolve(parentDir, baseName);
      if (fs.existsSync(runDir)) {
        let suffix = 2;
        while (fs.existsSync(path.resolve(parentDir, `${baseName}-${suffix}`))) {
          suffix++;
        }
        runDir = path.resolve(parentDir, `${baseName}-${suffix}`);
      }
    } else {
      runDir = path.resolve(runDir);
    }

    // Ensure all required state subdirectories exist
    fs.mkdirSync(path.join(runDir, '.state', 'waves'), { recursive: true });
    fs.mkdirSync(path.join(runDir, '.state', 'snapshots'), { recursive: true });
    fs.mkdirSync(path.join(runDir, '.state', 'scratch'), { recursive: true });

    // Generate macOS seatbelt profile
    writeSeatbeltProfile(runDir);

    const nowIso = new Date().toISOString();
    const initialState: RunState = {
      objective: config.objective,
      status: 'running',
      startedAt: nowIso,
      updatedAt: nowIso,
      elapsedMs: 0,
      currentWave: 0,
      pendingWaveTasks: [],
      completedWaves: 0,
      totalTokens: { input: 0, output: 0 },
      config: {
        ...config,
        runDir,
      },
    };

    const initialLedger: Ledger = {
      queries: [],
      urls: [],
    };

    const initialTelemetry: RunTelemetry = {
      pid: customPid || process.pid,
      runDir,
      objective: config.objective,
      status: 'running',
      currentWave: 0,
      maxWaves: config.maxWaves,
      elapsedMs: 0,
      maxTimeMs: config.maxTimeMs,
      startedAt: nowIso,
      updatedAt: nowIso,
      steps: [],
      aggregateTools: {},
      aggregateTokens: {
        input: 0,
        output: 0,
        visibleOutputEst: 0,
        avgThinkRatio: 0,
        avgTokPerSec: 0,
      },
      shrinkageEvents: 0,
      leadRetries: 0,
      yolo: Boolean(config.yolo),
    };

    const manager = new StateManager(runDir, initialState, initialLedger, initialTelemetry);
    manager.saveState(initialState);
    manager.saveLedger();
    manager.saveTelemetry();
    manager.log('run_initialized', { objective: config.objective, runDir });
    manager.recordEvent('run_initialized', { objective: config.objective, runDir });

    return manager;
  }

  static exists(runDir: string): boolean {
    const resolved = path.resolve(runDir);
    return fs.existsSync(path.join(resolved, '.state', 'state.json'));
  }

  static resume(runDir: string, customPid?: number): StateManager {
    const resolvedRunDir = path.resolve(runDir);
    const stateFile = path.join(resolvedRunDir, '.state', 'state.json');
    const ledgerFile = path.join(resolvedRunDir, '.state', 'ledger.json');
    const telemetryFile = path.join(resolvedRunDir, '.state', 'telemetry.json');

    if (!fs.existsSync(stateFile)) {
      throw new Error(`Cannot resume: state file not found at ${stateFile}`);
    }

    const stateRaw = fs.readFileSync(stateFile, 'utf-8');
    let loadedState: RunState;
    try {
      loadedState = JSON.parse(stateRaw);
    } catch (err: any) {
      throw new Error(`Cannot resume run at ${resolvedRunDir}: failed to parse state.json: ${err.message}`);
    }

    let loadedLedger: Ledger = { queries: [], urls: [] };
    if (fs.existsSync(ledgerFile)) {
      try {
        loadedLedger = JSON.parse(fs.readFileSync(ledgerFile, 'utf-8'));
      } catch (err: any) {
        try {
          fs.copyFileSync(ledgerFile, `${ledgerFile}.bak`);
        } catch {}
        loadedLedger = { queries: [], urls: [] };
      }
    }

    let loadedTelemetry: RunTelemetry | undefined;
    if (fs.existsSync(telemetryFile)) {
      try {
        loadedTelemetry = JSON.parse(fs.readFileSync(telemetryFile, 'utf-8'));
      } catch (err: any) {
        try {
          fs.copyFileSync(telemetryFile, `${telemetryFile}.bak`);
        } catch {}
        loadedTelemetry = undefined;
      }
    }

    // Ensure directories exist
    fs.mkdirSync(path.join(resolvedRunDir, '.state', 'waves'), { recursive: true });
    fs.mkdirSync(path.join(resolvedRunDir, '.state', 'snapshots'), { recursive: true });
    fs.mkdirSync(path.join(resolvedRunDir, '.state', 'scratch'), { recursive: true });

    // Re-generate or verify seatbelt
    writeSeatbeltProfile(resolvedRunDir);

    const manager = new StateManager(resolvedRunDir, loadedState, loadedLedger, loadedTelemetry);
    if (customPid) {
      manager.currentTelemetry.pid = customPid;
    }
    manager.saveTelemetry();
    manager.log('run_resumed', {
      wave: loadedState.currentWave,
      priorElapsedMs: manager.priorElapsedMs,
    });
    manager.recordEvent('run_resumed', {
      wave: loadedState.currentWave,
      priorElapsedMs: manager.priorElapsedMs,
    });

    return manager;
  }

  static listRuns(runsBaseDir = getDefaultRunsDir()): RunSummary[] {
    const resolvedBase = path.resolve(runsBaseDir);
    if (!fs.existsSync(resolvedBase)) {
      return [];
    }

    const entries = fs.readdirSync(resolvedBase, { withFileTypes: true });
    const summaries: RunSummary[] = [];

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const runDir = path.join(resolvedBase, entry.name);
      const statePath = path.join(runDir, '.state', 'state.json');
      const telemetryPath = path.join(runDir, '.state', 'telemetry.json');

      if (!fs.existsSync(statePath)) continue;

      try {
        const state: RunState = JSON.parse(fs.readFileSync(statePath, 'utf-8'));
        let telemetry: RunTelemetry | null = null;
        if (fs.existsSync(telemetryPath)) {
          try {
            telemetry = JSON.parse(fs.readFileSync(telemetryPath, 'utf-8'));
          } catch {}
        }

        const pid = telemetry?.pid || 0;
        let isAlive = false;

        if (pid > 0) {
          if (isPidDead(pid)) {
            isAlive = false;
            // Refinement 3: Stale PID reconciliation
            if (state.status === 'running' || telemetry?.status === 'running') {
              state.status = 'interrupted';
              atomicWriteJson(statePath, state);
              if (telemetry) {
                telemetry.status = 'interrupted';
                atomicWriteJson(telemetryPath, telemetry);
              }
            }
          } else {
            isAlive = true;
          }
        }

        summaries.push({
          id: entry.name,
          runDir,
          pid,
          isAlive,
          status: state.status,
          objective: state.objective,
          currentWave: state.currentWave,
          maxWaves: state.config.maxWaves,
          elapsedMs: state.elapsedMs,
          tokens: state.totalTokens,
          outputPath: path.join(runDir, 'output.md'),
          yolo: Boolean(state.config?.yolo || telemetry?.yolo),
        });
      } catch {
        // Skip unparseable run dirs
      }
    }

    // Sort descending by id (timestamp-prefixed)
    summaries.sort((a, b) => b.id.localeCompare(a.id));
    return summaries;
  }

  getElapsedMs(): number {
    return this.priorElapsedMs + (Date.now() - this.currentSessionStartMs);
  }

  getState(): RunState {
    this.currentState.elapsedMs = this.getElapsedMs();
    this.currentState.updatedAt = new Date().toISOString();
    return { ...this.currentState };
  }

  getLedger(): Ledger {
    return {
      queries: [...this.currentLedger.queries],
      urls: [...this.currentLedger.urls],
    };
  }

  getTelemetry(): RunTelemetry {
    this.currentTelemetry.elapsedMs = this.getElapsedMs();
    this.currentTelemetry.updatedAt = new Date().toISOString();
    return JSON.parse(JSON.stringify(this.currentTelemetry));
  }

  setPid(pid: number): void {
    this.currentTelemetry.pid = pid;
    this.saveTelemetry();
  }

  saveState(updates?: Partial<RunState>): RunState {
    if (updates) {
      this.currentState = {
        ...this.currentState,
        ...updates,
        totalTokens: updates.totalTokens
          ? { ...updates.totalTokens }
          : { ...this.currentState.totalTokens },
        config: updates.config
          ? { ...updates.config }
          : { ...this.currentState.config },
      };

      // Keep telemetry in sync with state status
      if (updates.status) {
        this.currentTelemetry.status = updates.status;
      }
      if (typeof updates.currentWave === 'number') {
        this.currentTelemetry.currentWave = updates.currentWave;
      }
    }

    this.currentState.elapsedMs = this.getElapsedMs();
    this.currentState.updatedAt = new Date().toISOString();

    atomicWriteJson(this.stateFilePath, this.currentState);

    this.saveTelemetry();
    return { ...this.currentState };
  }

  private saveLedger(): void {
    atomicWriteJson(this.ledgerFilePath, this.currentLedger);
  }

  mergeLedger(newQueries: string[], newUrls: string[]): Ledger {
    let changed = false;

    // Deduplicate queries case-insensitively while preserving original trimmed casing
    const existingQueriesLower = new Set(
      this.currentLedger.queries.map((q) => q.toLowerCase().trim())
    );

    for (const rawQuery of newQueries) {
      const trimmed = rawQuery.trim();
      const lower = trimmed.toLowerCase();
      if (trimmed && !existingQueriesLower.has(lower)) {
        existingQueriesLower.add(lower);
        this.currentLedger.queries.push(trimmed);
        changed = true;
      }
    }

    // Deduplicate URLs (strip hash, preserve query params, lowercase domain)
    const existingUrlsLower = new Set(
      this.currentLedger.urls.map((u) => normalizeUrl(u).toLowerCase())
    );

    for (const rawUrl of newUrls) {
      const normalized = normalizeUrl(rawUrl);
      const lower = normalized.toLowerCase();
      if (normalized && !existingUrlsLower.has(lower)) {
        existingUrlsLower.add(lower);
        this.currentLedger.urls.push(normalized);
        changed = true;
      }
    }

    if (changed) {
      this.saveLedger();
    }

    return this.getLedger();
  }

  writeDocument(markdown: string, wave?: number): void {
    atomicWriteString(this.outputFilePath, markdown);

    if (wave !== undefined) {
      const waveStr = String(wave).padStart(2, '0');
      const snapshotPath = path.join(
        this.runDir,
        '.state',
        'snapshots',
        `output-wave-${waveStr}.md`
      );
      atomicWriteString(snapshotPath, markdown);
    }

    this.log('document_updated', {
      wave,
      bytes: Buffer.byteLength(markdown, 'utf-8'),
    });
    this.recordEvent('document_updated', {
      wave,
      bytes: Buffer.byteLength(markdown, 'utf-8'),
    });
  }

  readDocument(): string {
    if (fs.existsSync(this.outputFilePath)) {
      return fs.readFileSync(this.outputFilePath, 'utf-8');
    }
    return '';
  }

  saveWorkerFinding(wave: number, taskId: string, markdown: string): string {
    const waveDir = path.join(
      this.runDir,
      '.state',
      'waves',
      `wave-${String(wave).padStart(2, '0')}`
    );
    fs.mkdirSync(waveDir, { recursive: true });

    const filePath = path.join(waveDir, `${taskId}.md`);
    atomicWriteString(filePath, markdown);

    this.log('worker_finding_saved', { wave, taskId, filePath });
    this.recordEvent('worker_finding_saved', { wave, taskId, filePath });
    return filePath;
  }

  loadWaveFindings(wave: number): Array<{ taskId: string; markdown: string }> {
    const waveDir = path.join(
      this.runDir,
      '.state',
      'waves',
      `wave-${String(wave).padStart(2, '0')}`
    );

    if (!fs.existsSync(waveDir)) {
      return [];
    }

    const files = fs.readdirSync(waveDir).filter((f) => f.endsWith('.md'));
    const findings: Array<{ taskId: string; markdown: string }> = [];

    for (const file of files) {
      const taskId = path.basename(file, '.md');
      const markdown = fs.readFileSync(path.join(waveDir, file), 'utf-8');
      findings.push({ taskId, markdown });
    }

    return findings;
  }

  log(event: string, payload: Record<string, any> = {}): void {
    const entry = {
      timestamp: new Date().toISOString(),
      event,
      ...payload,
    };
    try {
      fs.appendFileSync(this.logFilePath, `${JSON.stringify(entry)}\n`, 'utf-8');
    } catch {
      // Ignore logging failures
    }
  }

  recordEvent(type: string, data: Record<string, any> = {}): void {
    const eventObj = {
      timestamp: new Date().toISOString(),
      type,
      ...data,
    };
    try {
      fs.appendFileSync(this.eventsFilePath, `${JSON.stringify(eventObj)}\n`, 'utf-8');
    } catch {
      // Ignore event stream write failure
    }
  }

  recordTokens(input: number, output: number): void {
    this.currentState.totalTokens.input += input;
    this.currentState.totalTokens.output += output;
    this.saveState();
  }

  upsertStepTelemetry(step: StepTelemetry): void {
    const idx = this.currentTelemetry.steps.findIndex((s) => s.stepId === step.stepId);
    if (idx >= 0) {
      this.currentTelemetry.steps[idx] = { ...this.currentTelemetry.steps[idx], ...step };
    } else {
      this.currentTelemetry.steps.push({ ...step });
    }

    this.recalculateAggregates();
    this.saveTelemetry();
  }

  recordShrinkageEvent(): void {
    this.currentTelemetry.shrinkageEvents += 1;
    this.saveTelemetry();
    this.recordEvent('shrinkage_guard_triggered', {});
  }

  recordLeadRetry(): void {
    this.currentTelemetry.leadRetries += 1;
    this.saveTelemetry();
    this.recordEvent('lead_retry_triggered', {});
  }

  private recalculateAggregates(): void {
    const tools: Record<string, { count: number; totalMs: number }> = {};
    let totalInput = 0;
    let totalOutput = 0;
    let totalVisibleEst = 0;
    let thinkRatioSum = 0;
    let tokPerSecSum = 0;
    let stepsWithTokens = 0;

    for (const s of this.currentTelemetry.steps) {
      if (s.toolCounts) {
        for (const [toolName, info] of Object.entries(s.toolCounts)) {
          if (!tools[toolName]) tools[toolName] = { count: 0, totalMs: 0 };
          tools[toolName].count += info.count;
          tools[toolName].totalMs += info.totalMs;
        }
      }

      if (s.tokens) {
        totalInput += s.tokens.cumulativeInput || s.tokens.initialInput || 0;
        totalOutput += s.tokens.output || 0;
        totalVisibleEst += s.tokens.visibleOutputEst || 0;

        if (s.tokens.output > 0) {
          thinkRatioSum += s.tokens.thinkRatio;
          tokPerSecSum += s.tokens.tokPerSec;
          stepsWithTokens++;
        }
      }
    }

    this.currentTelemetry.aggregateTools = tools;
    this.currentTelemetry.aggregateTokens = {
      input: totalInput,
      output: totalOutput,
      visibleOutputEst: totalVisibleEst,
      avgThinkRatio:
        stepsWithTokens > 0 ? Math.round((thinkRatioSum / stepsWithTokens) * 100) / 100 : 0,
      avgTokPerSec:
        stepsWithTokens > 0 ? Math.round((tokPerSecSum / stepsWithTokens) * 10) / 10 : 0,
    };
  }

  saveTelemetry(): void {
    this.currentTelemetry.elapsedMs = this.getElapsedMs();
    this.currentTelemetry.updatedAt = new Date().toISOString();
    this.currentTelemetry.status = this.currentState.status;
    this.currentTelemetry.currentWave = this.currentState.currentWave;

    try {
      atomicWriteJson(this.telemetryFilePath, this.currentTelemetry);
    } catch {
      // Ignore atomic write error
    }
  }
}
