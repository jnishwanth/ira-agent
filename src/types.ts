export interface RunConfig {
  objective: string;
  contextPaths: string[];
  maxWaves: number;
  maxTimeMs: number;
  workerTimeoutMs: number;
  concurrency: number; // 0 = unlimited
  allowBash: boolean;
  runDir: string;
  model?: string;
  preventSleep: boolean;
  yolo?: boolean;
}

export type TaskEffort = 'low' | 'medium' | 'high';

export interface WorkerTask {
  id: string;          // e.g., "w1-t1"
  title: string;
  prompt: string;      // Self-contained instructions, search angles, or files/lines to inspect
  effort?: TaskEffort; // 'low' | 'medium' | 'high'
}

export interface WorkerResult {
  taskId: string;
  title: string;
  status: 'completed' | 'timeout' | 'failed';
  markdown: string;
  queriesExecuted: string[];
  urlsFetched: string[];
  durationMs: number;
  tokens: { input: number; output: number };
  error?: string;
  telemetry?: StepTelemetry;
}

export interface LeadTurnOutput {
  status: 'continue' | 'done';
  waveSummary: string;
  nextWave: WorkerTask[];
  documentMarkdown: string;
}

export interface RunState {
  objective: string;
  status: 'running' | 'completed' | 'interrupted' | 'failed';
  startedAt: string;
  updatedAt: string;
  elapsedMs: number;
  currentWave: number;
  pendingWaveTasks: WorkerTask[];
  completedWaves: number;
  totalTokens: { input: number; output: number };
  config: RunConfig;
}

export interface Ledger {
  queries: string[];
  urls: string[];
}

export interface ContextEntry {
  path: string;
  sizeBytes: number;
  lineCount: number;
  headings: Array<{ line: number; text: string }>;
}

export type ThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export const DEFAULT_WORKER_TOOLS = [
  'web_search',
  'web_fetch',
  'read',
  'grep',
  'find',
  'ls',
] as const;

export const BASH_WORKER_TOOLS = [
  'web_search',
  'web_fetch',
  'read',
  'grep',
  'find',
  'ls',
  'write',
  'edit',
  'bash',
] as const;

export const LEAD_TOOLS: readonly string[] = Object.freeze([]);

export interface ToolCallRecord {
  tool: string;
  argPreview: string;
  startedAt: string;
  durationMs: number;
  outputBytes?: number;
  isError?: boolean;
}

export interface StepTelemetry {
  stepId: string;
  wave: number;
  role: 'lead' | 'worker';
  title: string;
  effort: 'low' | 'medium' | 'high';
  status: 'pending' | 'running' | 'completed' | 'failed' | 'timeout';
  startedAt: string;
  endedAt?: string;
  durationMs: number;
  llmComputeMs: number;
  toolIoMs: number;
  timeToFirstTokenMs?: number;
  turns: number;
  tokens: {
    initialInput: number;
    peakInput: number;
    cumulativeInput: number;
    output: number;
    visibleOutputEst: number;
    thinkRatio: number;
    tokPerSec: number;
  };
  toolCalls: ToolCallRecord[];
  toolCounts: Record<string, { count: number; totalMs: number }>;
  currentActivity: string;
  error?: string;
}

export interface RunTelemetry {
  pid: number;
  runDir: string;
  objective: string;
  status: 'running' | 'completed' | 'interrupted' | 'failed';
  currentWave: number;
  maxWaves: number;
  elapsedMs: number;
  maxTimeMs: number;
  startedAt: string;
  updatedAt: string;
  steps: StepTelemetry[];
  aggregateTools: Record<string, { count: number; totalMs: number }>;
  aggregateTokens: {
    input: number;
    output: number;
    visibleOutputEst: number;
    avgThinkRatio: number;
    avgTokPerSec: number;
  };
  shrinkageEvents: number;
  leadRetries: number;
  yolo?: boolean;
}

export interface PiRunOptions {
  prompt: string;
  thinking?: ThinkingLevel;
  tools?: string | string[];
  allowBash?: boolean;
  timeoutMs?: number;
  seatbeltPath?: string;
  useSandbox?: boolean;
  cwd?: string;
  model?: string;
  taskId?: string;
  maxTurns?: number;
  maxToolCalls?: number;
  salvageThinking?: ThinkingLevel;
  onStatusUpdate?: (taskId: string, status: string) => void;
  onTelemetryUpdate?: (telemetry: Partial<StepTelemetry>) => void;
}

export interface PiOutput {
  text: string;
  queriesExecuted: string[];
  urlsFetched: string[];
  tokens: { input: number; output: number };
  durationMs: number;
  llmComputeMs?: number;
  toolIoMs?: number;
  timeToFirstTokenMs?: number;
  turns?: number;
  visibleOutputEst?: number;
  thinkRatio?: number;
  tokPerSec?: number;
  toolCalls?: ToolCallRecord[];
  toolCounts?: Record<string, { count: number; totalMs: number }>;
}

export class FatalModelServerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FatalModelServerError';
  }
}

export class WorkerTimeoutError extends Error {
  public partialOutput: PiOutput;
  constructor(message: string, partialOutput: PiOutput) {
    super(message);
    this.name = 'WorkerTimeoutError';
    this.partialOutput = partialOutput;
  }
}
