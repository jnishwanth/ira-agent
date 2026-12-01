import { execFile } from 'node:child_process';

/**
 * Health of the local model server. No stderr regex guessing: ask the server. Splash answers `/ready` (503 while the
 * model loads); Kapitsa has no `/ready` but answers `/health`. Only a missing route (404) moves on to the next one: a
 * server that has the route and says "not ready" is not up.
 */
export async function isServerUp(serverUrl: string, timeoutMs = 3000): Promise<boolean> {
  for (const route of ['/ready', '/health']) {
    try {
      const r = await fetch(`${serverUrl}${route}`, { signal: AbortSignal.timeout(timeoutMs) });
      if (r.ok) return true;
      if (r.status !== 404) return false;
    } catch {
      return false;
    }
  }
  return false;
}

export interface WaitOptions {
  maxMs: number;
  pollMs: number;
  /** Called once per poll while the server is down. */
  onWait?: (waitedMs: number) => void;
  signal?: AbortSignal;
  /** Injectable for tests. */
  check?: () => Promise<boolean>;
  sleep?: (ms: number) => Promise<void>;
}

/** Poll until the server answers. Resolves true when it is back, false if `maxMs` passes or the signal aborts. */
export async function waitForServer(serverUrl: string, o: WaitOptions): Promise<boolean> {
  const check = o.check ?? (() => isServerUp(serverUrl));
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let waited = 0;
  for (;;) {
    if (await check()) return true;
    if (o.signal?.aborted || waited >= o.maxMs) return false;
    o.onWait?.(waited);
    await sleep(o.pollMs);
    waited += o.pollMs;
  }
}

export interface ServerSetup {
  /**
   * Which inference engine answered, lowercased ("splash", "kapitsa"): a known engine from the HTTP `Server` header or the
   * model's `owned_by`, else a non-generic `Server` header, else the pi provider's name. Splash and Kapitsa share port 8000,
   * so the provider name is the last resort.
   */
  engine?: string;
  /** e.g. "Splash 1.7.0": the running server's where it can be told (runningSplash), else the installed CLI's. */
  version?: string;
  /** The context window the server gives the model (`max_model_len` / `context_length`). */
  contextLength?: number;
  /** Reasoning efforts the server advertises for the model (Splash lists efforts whose chat-template renderings differ). */
  efforts?: string[];
  defaultEffort?: string;
}

/**
 * What the model server says about itself and the model, for the run record. Splash was upgraded between runs once
 * (1.7.0, Nov 18) and nothing recorded it. Never throws: whatever cannot be read stays undefined.
 */
export async function describeServer(
  serverUrl: string,
  modelId: string,
  o: { timeoutMs?: number; version?: (engine: string) => Promise<string | undefined>; running?: (serverUrl: string) => Promise<string | undefined>; engineHint?: string } = {},
): Promise<ServerSetup> {
  const timeoutMs = o.timeoutMs ?? 3000;
  const res = await fetch(`${serverUrl}/v1/models`, { signal: AbortSignal.timeout(timeoutMs) }).catch(() => undefined);
  const models = res?.ok ? await res.json().catch(() => undefined) : undefined;
  const model = (models as any)?.data?.find((m: any) => m?.id === modelId);
  // The server names itself in its `Server` header. `owned_by` names the engine only for some engines (Splash "splash",
  // Kapitsa "nace"); for others it may be the model's maker, so it counts only when it is a known engine. Otherwise the pi
  // provider's name (the daemon passes it), which also covers a server that is still loading.
  // A known engine wins from either field (a proxy's "Server: nginx" must not hide owned_by "nace"). Then a header that
  // names some other engine ("llama-server": the server knows itself better than the pi provider's label does), then the
  // hint, and only then a generic web server's name or the model's owner.
  const header = engineName(res?.headers.get('server'));
  const owner = engineName(model?.owned_by);
  const known = (n?: string) => (n && ENGINE_CLIS.has(n) ? n : undefined);
  const engine = known(header) ?? known(owner) ?? (header && !GENERIC_SERVERS.has(header) ? header : undefined) ?? engineName(o.engineHint) ?? owner ?? header;
  // Kapitsa reports its version over HTTP (no exec needed). Splash does not, and its CLI may be newer than the server:
  // Homebrew replaced 1.7.3 under a running server, and three days of runs would have been recorded as 1.7.4 (Dec 1).
  const own = engine === 'kapitsa' && !o.version ? await kapitsaVersion(serverUrl, timeoutMs) : engine === 'splash' ? await (o.running ?? ((u) => runningSplash(u, timeoutMs)))(serverUrl).catch(() => undefined) : undefined;
  const version = own ?? (engine ? await (o.version ?? ((e) => engineVersion(e, timeoutMs)))(engine).catch(() => undefined) : undefined);
  const reasoning = model?.reasoning;
  const ctx = Number(model?.max_model_len ?? model?.context_length);
  return {
    engine,
    version,
    contextLength: Number.isFinite(ctx) && ctx > 0 ? ctx : undefined,
    efforts: Array.isArray(reasoning?.efforts) ? reasoning.efforts.map(String) : undefined,
    defaultEffort: typeof reasoning?.default === 'string' ? reasoning.default : undefined,
  };
}

/** Names an engine gives itself in `owned_by` that differ from its CLI: Kapitsa's models say "nace" (its quantizer). */
const ENGINE_ALIASES: Record<string, string> = { nace: 'kapitsa' };

/** The engine's own name, lowercased, from a header like "Splash" or "Kapitsa/0.2.40". */
function engineName(v: unknown): string | undefined {
  const m = typeof v === 'string' ? /^[A-Za-z][\w-]*/.exec(v.trim()) : null;
  const name = m?.[0].toLowerCase();
  return name ? (ENGINE_ALIASES[name] ?? name) : undefined;
}

async function kapitsaVersion(serverUrl: string, timeoutMs: number): Promise<string | undefined> {
  try {
    const r = await fetch(`${serverUrl}/api/version`, { signal: AbortSignal.timeout(timeoutMs) });
    const v = r.ok ? ((await r.json()) as any)?.version : undefined;
    return typeof v === 'string' && v ? `Kapitsa ${v}` : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The version of the Splash that is serving `serverUrl`, from the program its process runs (Homebrew's path names it). Only for a
 * server on this machine: a pid means nothing elsewhere. `lsof`, not `ps`: the daemon's Seatbelt sandbox refuses setuid programs.
 */
export async function runningSplash(serverUrl: string, timeoutMs = 3000, programs = openPrograms): Promise<string | undefined> {
  let host: string;
  try {
    host = new URL(serverUrl).hostname;
  } catch {
    return undefined;
  }
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(host)) return undefined;
  try {
    const r = await fetch(`${serverUrl}/status`, { signal: AbortSignal.timeout(timeoutMs) });
    const pid = r.ok ? ((await r.json()) as any)?.instance?.pid : undefined;
    if (!Number.isInteger(pid) || pid <= 1) return undefined;
    const version = /\/Cellar\/splash\/(\d[\w.]*)\//.exec(await programs(pid, timeoutMs))?.[1];
    return version ? `Splash ${version}` : undefined;
  } catch {
    return undefined;
  }
}

function openPrograms(pid: number, timeoutMs: number): Promise<string> {
  return new Promise((resolve) => execFile('/usr/sbin/lsof', ['-nP', '-a', '-p', String(pid), '-d', 'txt', '-Fn'], { timeout: timeoutMs }, (_err, stdout) => resolve(stdout ?? '')));
}

/** Web servers and frameworks whose `Server` header says nothing about the inference engine behind them. */
const GENERIC_SERVERS = new Set(['nginx', 'apache', 'caddy', 'envoy', 'traefik', 'uvicorn', 'gunicorn', 'hypercorn', 'werkzeug', 'python', 'basehttp', 'cpp-httplib', 'node', 'express']);

/** Engines whose CLI reports the version. Only these are ever executed: the name comes from a server's reply. */
const ENGINE_CLIS = new Set(['splash', 'kapitsa']);

export function engineVersion(engine: string, timeoutMs = 3000): Promise<string | undefined> {
  if (!ENGINE_CLIS.has(engine)) return Promise.resolve(undefined);
  return new Promise((resolve) => execFile(engine, ['--version'], { timeout: timeoutMs }, (err, stdout) => resolve(err ? undefined : stdout.trim().split('\n')[0] || undefined)));
}
