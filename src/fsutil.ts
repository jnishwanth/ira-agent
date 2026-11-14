import fs from 'node:fs';
import path from 'node:path';

let tmpSeq = 0;

function atomicWrite(filePath: string, data: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${++tmpSeq}.tmp`;
  fs.writeFileSync(tmp, data, 'utf8');
  fs.renameSync(tmp, filePath);
}

export function atomicWriteString(filePath: string, content: string): void {
  atomicWrite(filePath, content);
}

export function atomicWriteJson(filePath: string, data: unknown): void {
  atomicWrite(filePath, JSON.stringify(data, null, 2) + '\n');
}

export function readJson<T>(filePath: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
  } catch {
    return undefined;
  }
}

export function appendLine(filePath: string, line: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, line.endsWith('\n') ? line : line + '\n', 'utf8');
}

export function slugify(text: string, maxLen = 40): string {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLen)
    .replace(/-+$/, '');
  return slug || 'run';
}

export function isPidDead(pid: number): boolean {
  if (!pid || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return false;
  } catch (err: any) {
    return err?.code === 'ESRCH'; // EPERM => exists under another user
  }
}

/** `30s`, `15m`, `4h`, `1d`, `500ms`, or a bare number of milliseconds. Returns undefined if unparseable. */
export function parseDuration(input: string | undefined): number | undefined {
  if (!input) return undefined;
  const m = input.trim().match(/^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)?$/i);
  if (!m) return undefined;
  const v = parseFloat(m[1]);
  switch ((m[2] ?? 'ms').toLowerCase()) {
    case 's': return Math.round(v * 1_000);
    case 'm': return Math.round(v * 60_000);
    case 'h': return Math.round(v * 3_600_000);
    case 'd': return Math.round(v * 86_400_000);
    default: return Math.round(v);
  }
}

export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return `${h}h${String(m).padStart(2, '0')}m`;
  if (m > 0) return `${m}m${String(s % 60).padStart(2, '0')}s`;
  return `${s}s`;
}

/** Next occurrence of a local wall-clock time like `07:30` (today if still ahead, else tomorrow). */
export function nextClockTime(hhmm: string, now = new Date()): Date | undefined {
  const m = hhmm.trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return undefined;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return undefined;
  const d = new Date(now);
  d.setHours(h, min, 0, 0);
  if (d.getTime() <= now.getTime()) d.setDate(d.getDate() + 1);
  return d;
}

export function runTimestamp(date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}`;
}
