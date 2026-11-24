import { execFile } from 'node:child_process';

/** Health of the local model server (Splash `/ready`). No stderr regex guessing: ask the server. */
export async function isServerUp(serverUrl: string, timeoutMs = 3000): Promise<boolean> {
  try {
    const r = await fetch(`${serverUrl}/ready`, { signal: AbortSignal.timeout(timeoutMs) });
    return r.ok;
  } catch {
    return false;
  }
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
   * Which inference engine answered, as it names itself (HTTP `Server` header, else the model's `owned_by`), lowercased:
   * "splash", "kapitsa". Both serve on port 8000, so the pi provider's name alone could be wrong.
   */
  engine?: string;
  /** e.g. "Splash 1.7.0"; undefined when the version command is unavailable. Splash reports it only through its CLI. */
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
  o: { timeoutMs?: number; version?: (engine: string) => Promise<string | undefined>; engineHint?: string } = {},
): Promise<ServerSetup> {
  const timeoutMs = o.timeoutMs ?? 3000;
  const res = await fetch(`${serverUrl}/v1/models`, { signal: AbortSignal.timeout(timeoutMs) }).catch(() => undefined);
  const models = res?.ok ? await res.json().catch(() => undefined) : undefined;
  const model = (models as any)?.data?.find((m: any) => m?.id === modelId);
  // The server names itself; while it is still loading, fall back to the pi provider's name (the daemon passes it).
  const engine = engineName(res?.headers.get('server')) ?? engineName(model?.owned_by) ?? engineName(o.engineHint);
  const version = engine ? await (o.version ?? ((e) => engineVersion(e, timeoutMs)))(engine).catch(() => undefined) : undefined;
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

/** The engine's own name, lowercased, from a header like "Splash" or "Kapitsa/0.2.40". */
function engineName(v: unknown): string | undefined {
  const m = typeof v === 'string' ? /^[A-Za-z][\w-]*/.exec(v.trim()) : null;
  return m ? m[0].toLowerCase() : undefined;
}

/** Engines whose CLI reports the version. Only these are ever executed: the name comes from a server's reply. */
const ENGINE_CLIS = new Set(['splash', 'kapitsa']);

export function engineVersion(engine: string, timeoutMs = 3000): Promise<string | undefined> {
  if (!ENGINE_CLIS.has(engine)) return Promise.resolve(undefined);
  return new Promise((resolve) => execFile(engine, ['--version'], { timeout: timeoutMs }, (err, stdout) => resolve(err ? undefined : stdout.trim().split('\n')[0] || undefined)));
}
