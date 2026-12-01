import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readJson } from './fsutil.js';

export type ThinkingLevel = 'minimal' | 'low' | 'medium' | 'high';
export type Role = 'preflight' | 'planner' | 'worker' | 'verifier' | 'finalverify' | 'redteam';

export interface RoleThinking {
  level: ThinkingLevel;
  /** Max reasoning tokens per request (`thinking_token_budget`). */
  budget: number;
}

export interface IraConfig {
  /**
   * Parallel agent loops. Splash serves requests concurrently, but how much a second one adds depends on the version
   * (`ira stats`, net output tok/s by requests in flight): before 1.7.0, 1 → 2 gave +61-72% (Nov 15-16); on 1.7.0 only
   * +2-13% (Nov 23, two 1 h runs), so a second worker there mostly splits the same throughput; on 1.7.1, +26%
   * (37.2 -> 47.0 tok/s, Nov 24, one 1 h run, run 2026-11-24-0344). It moves with the Splash version: re-check with `ira stats`.
   */
  workers: number;
  maxAttempts: number;
  /** pi provider/model; unset => pi's own default from ~/.pi/agent/settings.json. */
  model: { provider?: string; id?: string };
  thinking: Record<Role, RoleThinking>;
  /** Per-task limits. Tokens/tool calls are primary; wall clock is a backstop (K sessions share one decode queue). */
  budgets: {
    taskOutputTokens: number;
    taskToolCalls: number;
    taskWallClockMs: number;
    /** Fraction of any budget at which the worker is told to wrap up. */
    steerAt: number;
    /** Grace after the abort-and-finalize prompt before the session is disposed. */
    finalizeGraceMs: number;
  };
  /** Independent review of each `done` work task before it is committed. */
  verifier: { enabled: boolean; budgets: { outputTokens: number; toolCalls: number; wallClockMs: number } };
  /** After the planner declares completion: check every done-criterion against the final branch. */
  finalVerify: {
    enabled: boolean;
    maxFixRounds: number;
    budgets: { outputTokens: number; toolCalls: number; wallClockMs: number };
    /**
     * Treat traces of the run in the main deliverable (src/traces.ts) as defects: the final verifier is told to fail the
     * criterion covering it, and workers get a rule to keep them out. Off: the scan is only reported in RUN_REPORT.md.
     */
    enforceTraces: boolean;
  };
  /** One adversarial pass over the finished deliverable; material findings become fix tasks. */
  redTeam: { enabled: boolean; maxFixTasks: number; budgets: { outputTokens: number; toolCalls: number; wallClockMs: number } };
  failurePolicy: { replanAfter: number; wrapUpAfter: number };
  /**
   * Experiment (off by default): also ask the planner when a task has finished since it last ran, no task is ready to start
   * (tasks waiting on unfinished dependencies don't count) and tasks are still running, so the next free worker finds work
   * instead of waiting for a planner call. At most one call per finished task.
   */
  planAhead: boolean;
  /**
   * Experiment (unset by default): the thinking for planner calls made once a plan exists (top-ups; the first plan keeps
   * `thinking.planner`). On a template that puts the level in the system prompt (Qwen3.8), top-up sessions then share
   * a second prompt prefix, so the first top-up misses the prefix cache.
   */
  plannerTopupThinking?: RoleThinking;
  /**
   * `workerGraceMs`: once wrap-up starts, in-flight workers are told to finish; after this long they are cut off and finalized.
   * `hardStopMs`: everything still running is aborted this long before the deadline.
   * `finalVerify{Fraction,MinMs,MaxMs}`: the wrap-up verification's window, clamp(fraction × run, min, max). It ends with a
   * graceful stop of `budgets.finalizeGraceMs` in which only report_dod is allowed; the hard timeout comes after it. Before,
   * the hard timeout fell at the same instant as the budget: 2 of 8 runs lost their verdict, one while writing it.
   * `finalVerifyMaxMs` caps the whole window (checking + stop); a min above it is clamped down to it. The run-level check
   * runs inside the window, so it uses up checking time, never the stop.
   * `finalVerifyMarginMs`: left free between the window and the deadline (verification is skipped if less than twice it
   * remains). A verdict being written when the window ends may use up to all of it, but never the last half before the
   * deadline (verdictHoldMs).
   * `verifierGraceMs`: once wrap-up starts, a running task verifier is told to deliver its verdict; after this long it is finalized.
   * The reserve grows when needed to hold the drain (workerGraceMs + finalizeGraceMs for the last workers, then
   * verifierGraceMs + finalizeGraceMs for their verifiers) + the window + the margin, still capped at 25% of the run.
   * Live drains took 3.7 and 8.8 min (Nov 23 runs A, B) against the 3 min reserved before.
   * `endgame*`: the last stretch of work time before the reserve, clamp(fraction × run, min, max) and never more than
   * 30% of the run. While a declared deliverable file is still missing in it, only tasks that write it start, their
   * waits on unfinished tasks are dropped, and other running tasks are told to save and finish.
   */
  wrapUp: {
    reserveMinMs: number;
    reserveFraction: number;
    workerGraceMs: number;
    hardStopMs: number;
    finalVerifyFraction: number;
    finalVerifyMinMs: number;
    finalVerifyMaxMs: number;
    finalVerifyMarginMs: number;
    verifierGraceMs: number;
    endgameMinMs: number;
    endgameFraction: number;
    endgameMaxMs: number;
    /** The endgame lasts at least this many times the median duration of the tasks done so far (a slow setup's synthesis). */
    endgameTaskFactor: number;
  };
  server: { pauseMaxMs: number; pollMs: number };
  /** Path of the pi web extension providing web_search/web_fetch. */
  webExtension: string;
  /** Regex sources (case-insensitive) matched against bash commands; a match blocks the call. */
  guard: { denyBash: string[] };
  sandbox: { extraWritable: string[]; extraDenyRead: string[] };
}

export const DEFAULT_CONFIG: IraConfig = {
  workers: 2,
  maxAttempts: 2,
  model: {},
  // The level is one sentence the Qwen3.8 chat template adds to the system prompt. `high` IS its `xhigh` (the template
  // aliases it; Splash 1.7.0 offers low/medium/xhigh, default xhigh): "think carefully, validate key assumptions,
  // consider plausible alternatives". `medium` adds nothing; `low` asks for brief thinking. The budget is the hard cap
  // (thinking_token_budget) and rarely binds: 3% of planner turns, 1% of worker turns, 10% of verifier turns (Nov 15-16).
  thinking: {
    preflight: { level: 'medium', budget: 4096 },
    // Kept at high (A/B Nov 23, Splash 1.7.0, runs 2026-11-23-0716 vs -0846): medium cut planner thinking per turn 59%,
    // ~2.6 min in that 1 h run; extrapolated to earlier multi-hour runs, 3-12% of model time, scaling with how often the
    // planner is called. Its specs got vaguer (no report structure, so the answer ended up last; no citation-verification
    // task), and that cost scales with planner calls too: every spec steers hours of worker time.
    planner: { level: 'high', budget: 8192 },
    worker: { level: 'medium', budget: 4096 },
    verifier: { level: 'low', budget: 2048 },
    finalverify: { level: 'medium', budget: 4096 },
    redteam: { level: 'high', budget: 8192 },
  },
  budgets: {
    taskOutputTokens: 25_000, // ≈ 14 min of exclusive decode at ~30 tok/s
    taskToolCalls: 40,
    taskWallClockMs: 45 * 60_000,
    steerAt: 0.75,
    finalizeGraceMs: 3 * 60_000,
  },
  verifier: { enabled: true, budgets: { outputTokens: 6000, toolCalls: 12, wallClockMs: 8 * 60_000 } },
  // enforceTraces off (user decision, Nov 25): structure matters to a human reader, but it comes after finding the best
  // model/engine setup and a baseline; enforcing it would mix fix rounds into that comparison. Observed meanwhile.
  finalVerify: { enabled: true, maxFixRounds: 2, budgets: { outputTokens: 15_000, toolCalls: 40, wallClockMs: 15 * 60_000 }, enforceTraces: false },
  redTeam: { enabled: true, maxFixTasks: 3, budgets: { outputTokens: 20_000, toolCalls: 40, wallClockMs: 20 * 60_000 } },
  failurePolicy: { replanAfter: 5, wrapUpAfter: 8 },
  // Both A/B'd on 3 h runs (user decision, Nov 25): worker slots sat idle 21% of the time while the planner ran, and the
  // planner took 19-27% of all output on 3 h runs, mostly top-ups adding 1-3 tasks each.
  planAhead: false,
  // finalVerifyMinMs 11 min = the 8 min of checking runs had before + the 3-min graceful stop (run A's last turn took 2.4 min).
  // finalVerifyFraction 0.04 (chosen with the user, Nov 24) grows the window with the run: 8 h -> 19 min, 12 h -> 29 min.
  // finalVerifyMaxMs 30 min: a cap so a day-long run does not spend an hour verifying; no final verification so far needed more
  // than its 8 min to check. verifierGraceMs 60 s: the value the task verifier's wrap-up grace always had (was inline in loop.ts).
  // endgameTaskFactor 1.5: the synthesis takes about as long as a research task, plus room to start it; kapitsa-qwen's tasks
  // took 20-30 min (Splash 11-19), so its fixed 25-min endgame was shorter than one task (Nov 25).
  wrapUp: { reserveMinMs: 15 * 60_000, reserveFraction: 0.05, workerGraceMs: 3 * 60_000, hardStopMs: 3 * 60_000, finalVerifyFraction: 0.04, finalVerifyMinMs: 11 * 60_000, finalVerifyMaxMs: 30 * 60_000, finalVerifyMarginMs: 2 * 60_000, verifierGraceMs: 60_000, endgameMinMs: 25 * 60_000, endgameFraction: 0.15, endgameMaxMs: 60 * 60_000, endgameTaskFactor: 1.5 },
  // pauseMaxMs: how long to wait for a server that went away. The wait also ends at the wrap-up reserve, so 24 h means "as
  // long as there is work time" for any run up to a day (Nov 25: the old 30 min ended runs with hours left). Set it lower
  // to give up sooner.
  server: { pauseMaxMs: 24 * 60 * 60_000, pollMs: 15_000 },
  webExtension: path.join(os.homedir(), '.pi/agent/extensions/web/index.ts'),
  guard: {
    denyBash: [
      '\\bgit\\s+push\\b',
      '(^|[;&|(\\s])gh\\s',
      '\\bnpm\\s+publish\\b',
      '\\b(sudo|launchctl|crontab|osascript)\\b',
      '(^|[;&|(\\s])security\\s',
      '\\bgit\\s+remote\\s+(add|set-url)\\b',
      '\\b(curl|wget)\\b[^\\n]*\\|\\s*(sudo\\s+)?(ba|z)?sh\\b',
      '\\brm\\s+-[a-z]*r[a-z]*f?[a-z]*\\s+(/|~|\\$HOME)(\\s|/|$)',
    ],
  },
  sandbox: { extraWritable: [], extraDenyRead: [] },
};

export function iraHome(): string {
  return process.env.IRA_HOME || path.join(os.homedir(), '.ira');
}

type Plain = Record<string, unknown>;
const isPlain = (v: unknown): v is Plain => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Deep-merge `over` onto `base`; arrays and scalars in `over` replace. Unknown keys are kept. */
export function deepMerge<T>(base: T, over: unknown): T {
  if (!isPlain(base) || !isPlain(over)) return (over === undefined ? base : (over as T));
  const out: Plain = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = k in out ? deepMerge(out[k], v) : v;
  return out as T;
}

/**
 * Thinking settings and experiment switches that differ from the defaults, e.g. "planner level=medium (default high)",
 * "planAhead=true (default false)". Printed when a run
 * starts: an experiment's config.json left behind would otherwise change every later run without a word.
 */
export function settingOverrides(cfg: IraConfig): string[] {
  const out: string[] = [];
  if (cfg.planAhead) out.push('planAhead=true (default false)');
  if (cfg.plannerTopupThinking) out.push(`planner top-up level=${cfg.plannerTopupThinking.level} budget=${cfg.plannerTopupThinking.budget} (default: as the planner)`);
  for (const role of Object.keys(DEFAULT_CONFIG.thinking) as Role[]) {
    const d = DEFAULT_CONFIG.thinking[role];
    const c = cfg.thinking[role];
    if (c.level !== d.level) out.push(`${role} level=${c.level} (default ${d.level})`);
    if (c.budget !== d.budget) out.push(`${role} budget=${c.budget} (default ${d.budget})`);
  }
  return out;
}

export function validateConfig(c: IraConfig): string[] {
  const errs: string[] = [];
  if (!Number.isInteger(c.workers) || c.workers < 1 || c.workers > 8) errs.push('workers must be an integer 1-8');
  if (!Number.isInteger(c.maxAttempts) || c.maxAttempts < 1) errs.push('maxAttempts must be >= 1');
  if (c.budgets.steerAt <= 0 || c.budgets.steerAt >= 1) errs.push('budgets.steerAt must be in (0,1)');
  if (c.budgets.taskOutputTokens < 1000) errs.push('budgets.taskOutputTokens is too small to be useful (<1000)');
  if (c.failurePolicy.wrapUpAfter <= c.failurePolicy.replanAfter) errs.push('failurePolicy.wrapUpAfter must exceed replanAfter');
  // typeof: a JSON string ("0.15") compares as a number in JS and would slip past a plain >= check.
  const num = (v: unknown, min: number, max = Infinity) => typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;
  if (!num(c.wrapUp.endgameTaskFactor, 0)) errs.push('wrapUp.endgameTaskFactor must be a number >= 0');
  for (const k of ['verifierGraceMs', 'finalVerifyMinMs', 'finalVerifyMarginMs'] as const) if (!num(c.wrapUp[k], 0)) errs.push(`wrapUp.${k} must be a number >= 0`);
  for (const k of ['endgameMinMs', 'endgameMaxMs'] as const) if (!num(c.wrapUp[k], 0)) errs.push(`wrapUp.${k} must be a number >= 0`);
  if (!num(c.wrapUp.endgameFraction, 0, 0.3)) errs.push('wrapUp.endgameFraction must be a number in [0, 0.3]');
  for (const [role, t] of Object.entries(c.thinking)) if (!(t.budget > 0)) errs.push(`thinking.${role}.budget must be > 0`);
  if (typeof c.planAhead !== 'boolean') errs.push('planAhead must be true or false');
  if (typeof c.finalVerify.enforceTraces !== 'boolean') errs.push('finalVerify.enforceTraces must be true or false');
  const top = c.plannerTopupThinking;
  if (top !== undefined && (!['minimal', 'low', 'medium', 'high'].includes(top?.level) || !(typeof top?.budget === 'number' && top.budget > 0)))
    errs.push('plannerTopupThinking must be { level: minimal|low|medium|high, budget: > 0 }');
  const w = c.wrapUp;
  // A window no longer than the graceful stop leaves the final verifier no time to check anything. (Before Nov 24,
  // finalVerifyMaxMs capped only the checking time; an old 8-min value is still valid: 5 min checking + the 3-min stop.)
  if (!(w.finalVerifyMaxMs > c.budgets.finalizeGraceMs)) errs.push('wrapUp.finalVerifyMaxMs (the whole final-verify window, checking + stop) must exceed budgets.finalizeGraceMs (the stop)');
  if (!num(w.finalVerifyFraction, 0) || !(w.finalVerifyFraction < 0.25)) errs.push('wrapUp.finalVerifyFraction must be in [0, 0.25)');
  for (const p of c.guard.denyBash) {
    try { new RegExp(p, 'i'); } catch { errs.push(`guard.denyBash has an invalid regex: ${p}`); }
  }
  return errs;
}

/** Defaults <- `<home>/config.json`. Throws with all problems listed if the result is invalid. */
export function loadConfig(home = iraHome(), overrides: unknown = {}): IraConfig {
  const file = readJson<unknown>(path.join(home, 'config.json'));
  const cfg = deepMerge(deepMerge(structuredClone(DEFAULT_CONFIG), file), overrides);
  const errs = validateConfig(cfg);
  if (errs.length) throw new Error(`Invalid IRA config:\n  - ${errs.join('\n  - ')}`);
  return cfg;
}

// ---------- model resolution from pi's own configuration ----------

export interface ResolvedModel {
  provider: string;
  id: string;
  /** Server root without `/v1`, for `/ready` health checks. */
  serverUrl: string;
}

/** The provider/model IRA should use, defaulting to whatever pi itself is configured for. */
export function resolveModel(cfg: IraConfig, piAgentDir = path.join(os.homedir(), '.pi/agent')): ResolvedModel {
  const settings = readJson<{ defaultProvider?: string; defaultModel?: string }>(path.join(piAgentDir, 'settings.json')) ?? {};
  const provider = cfg.model.provider ?? settings.defaultProvider;
  const id = cfg.model.id ?? settings.defaultModel;
  if (!provider || !id) throw new Error('No model configured: set model.provider/model.id in ~/.ira/config.json or a default model in pi');
  const models = readJson<{ providers?: Record<string, { baseUrl?: string }> }>(path.join(piAgentDir, 'models.json'));
  const baseUrl = models?.providers?.[provider]?.baseUrl;
  if (!baseUrl) throw new Error(`Provider "${provider}" has no baseUrl in ${path.join(piAgentDir, 'models.json')}`);
  return { provider, id, serverUrl: baseUrl.replace(/\/v1\/?$/, '').replace(/\/$/, '') };
}

/**
 * Write a run-local pi agent dir (models.json + empty auth.json) for one provider, enabling the
 * `thinking_token_budget` request field on its models. Selecting the model by exact id from this
 * dir avoids pi's `provider/id:thinking` pattern parsing (the cause of v0's false "fatal" warning).
 */
export function writeRunAgentDir(dir: string, provider: string, piAgentDir = path.join(os.homedir(), '.pi/agent')): string {
  const global = readJson<{ providers?: Record<string, any> }>(path.join(piAgentDir, 'models.json'));
  const src = global?.providers?.[provider];
  if (!src) throw new Error(`Provider "${provider}" not found in ${path.join(piAgentDir, 'models.json')}`);
  const prov = structuredClone(src);
  for (const m of prov.models ?? []) m.compat = { ...(m.compat ?? {}), thinkingTokenBudgetField: 'thinking_token_budget' };
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'models.json'), JSON.stringify({ providers: { [provider]: prov } }, null, 2));
  fs.writeFileSync(path.join(dir, 'auth.json'), '{}');
  return dir;
}
