/**
 * Traces of IRA's own process left in the main deliverable, which is written for its reader: task ids, notes about the
 * work ("added this task", "the planner"), pointers to working files, and an answer that comes last. In the Nov 25 blind
 * judging, 2 of 3 reports had them (splash-inkling's scored 1/5 on structure: "t6", "t11", "Corroboration (added this
 * task)", the summary at the end, after 17 tasks had each appended to it). Deterministic and the same for every model;
 * shown to the final verifier like the citation gaps.
 */
import fs from 'node:fs';
import path from 'node:path';

export interface ProcessTraces {
  path: string;
  /** Lines that name a board task id, or talk about the work itself. */
  process: string[];
  /** Other workspace files the text points to (notes and the like the reader may not have). */
  files: string[];
  /** Set when a long document has no summary or answer among its first top-level sections: the summary-like section it
   * has further down, if any. */
  noAnswerFirst?: { later?: { heading: string; atPct: number } };
}

const PHRASES = /\b(this|that|the previous|an earlier|a later|the next|another) task\b|\btask t\d+\b|\(added (in |by |during )?this (task|pass)\)|\badded (in|by|during) (this|t\d+)\b|\bthe planner\b/i;
const SUMMARY = /\b(executive summary|summary|overview|tl;?dr|bottom line|short answer|answer|key (findings|takeaways)|recommendations?|recommended|conclusions?|verdict)\b/i;
const clip = (s: string) => (s.length > 160 ? `${s.slice(0, 157)}...` : s);

/** The traces in `text`. `taskIds`: the board's ids (t1, t2, ...); `workFiles`: the workspace's other files, relative. */
export function findTraces(file: string, text: string, taskIds: string[], workFiles: string[]): ProcessTraces {
  const ids = new Set(taskIds);
  const process: string[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const id = (line.match(/(?<![\w.-])t\d+(?![\w-]|\.\w)/g) ?? []).some((t) => ids.has(t)); // not t2.micro or x-t2
    if (id || PHRASES.test(line)) process.push(clip(line));
  }
  // A file is pointed to by its relative path, or by its name when that name is unique in the workspace.
  const byName = new Map<string, number>();
  for (const f of workFiles) byName.set(path.basename(f), (byName.get(path.basename(f)) ?? 0) + 1);
  const named = (s: string) => new RegExp(`(^|[^\\w./-])${s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\w/-])`).test(text);
  const files = workFiles.filter((f) => f !== file && (named(f) || (f.includes('/') && byName.get(path.basename(f)) === 1 && named(path.basename(f)))));
  // Top-level sections: the smallest heading level used at least twice (the title is used once). Answer first means a
  // summary-like one starts in the first 20% (Nov 25: of the two reports judged "answer last", one had none and one had
  // its executive summary at 88%; the one judged fine had it at 1%). Per-technique "### Recommendation" subsections do
  // not count.
  const heads = [...text.matchAll(/^(#{1,6})\s+(.+)$/gm)].map((h) => ({ level: h[1].length, title: h[2].trim(), at: h.index! }));
  const levels = [1, 2, 3, 4, 5, 6].filter((l) => heads.filter((h) => h.level === l).length >= 2);
  const top = heads.filter((h) => h.level === levels[0]);
  let noAnswerFirst: ProcessTraces['noAnswerFirst'];
  if (text.length >= 3000 && top.length >= 3) {
    const pct = (at: number) => Math.round((100 * at) / text.length);
    const first = top.find((h) => SUMMARY.test(h.title));
    if (!first || pct(first.at) > 20) noAnswerFirst = first ? { later: { heading: clip(`${'#'.repeat(first.level)} ${first.title}`), atPct: pct(first.at) } } : {};
  }
  return { path: file, process, files, ...(noAnswerFirst ? { noAnswerFirst } : {}) };
}

export const traceCount = (t: ProcessTraces) => t.process.length + t.files.length + (t.noAnswerFirst ? 1 : 0);

/** Every file in the workspace except IRA's own and git's, relative to it. */
function workspaceFiles(wsDir: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, rel: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === '.git' || e.name === '.ira' || e.name === 'node_modules') continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(path.join(dir, e.name), r);
      else if (e.isFile()) out.push(r);
    }
  };
  walk(wsDir, '');
  return out;
}

/** The traces in the main deliverable of a workspace, or undefined if it does not exist (or is not text). */
export function processTraces(wsDir: string, main: string | undefined, taskIds: string[]): ProcessTraces | undefined {
  if (!main) return undefined;
  const file = path.join(wsDir, main);
  if (!fs.existsSync(file) || !/\.(md|markdown|txt|rst|adoc|html?)$/i.test(main)) return undefined;
  return findTraces(main, fs.readFileSync(file, 'utf8'), taskIds, workspaceFiles(wsDir));
}
