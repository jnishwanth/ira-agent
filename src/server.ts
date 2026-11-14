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
