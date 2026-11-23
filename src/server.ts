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
  /** e.g. "Splash 1.7.0"; undefined when the version command is unavailable. Splash reports it only through its CLI. */
  version?: string;
  /** Reasoning efforts the server advertises for the model (Splash lists efforts whose chat-template renderings differ). */
  efforts?: string[];
  defaultEffort?: string;
}

/**
 * What the model server says about itself and the model, for the run record. Splash was upgraded between runs once
 * (1.7.0, Nov 18) and nothing recorded it. Never throws: whatever cannot be read stays undefined.
 */
export async function describeServer(serverUrl: string, modelId: string, o: { timeoutMs?: number; version?: () => Promise<string | undefined> } = {}): Promise<ServerSetup> {
  const timeoutMs = o.timeoutMs ?? 3000;
  const [models, version] = await Promise.all([
    fetch(`${serverUrl}/v1/models`, { signal: AbortSignal.timeout(timeoutMs) }).then((r) => (r.ok ? r.json() : undefined)).catch(() => undefined),
    (o.version ?? (() => splashVersion(timeoutMs)))().catch(() => undefined),
  ]);
  const reasoning = (models as any)?.data?.find((m: any) => m?.id === modelId)?.reasoning;
  return {
    version,
    efforts: Array.isArray(reasoning?.efforts) ? reasoning.efforts.map(String) : undefined,
    defaultEffort: typeof reasoning?.default === 'string' ? reasoning.default : undefined,
  };
}

function splashVersion(timeoutMs: number): Promise<string | undefined> {
  return new Promise((resolve) => execFile('splash', ['--version'], { timeout: timeoutMs }, (err, stdout) => resolve(err ? undefined : stdout.trim() || undefined)));
}
