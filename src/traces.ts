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

// Narrow on purpose: "this task", "the planner" or "t3 instances" are ordinary prose in research on ML tasks, urban
// planning or AWS. IRA's leftovers look like "(added this task)", "added in this pass", "(t6 quantification)", "[t8]".
const PHRASES = /\((added|updated|revised|new)( in| by| during)? (this|t\d+)( task| pass)?\)|\b(added|updated|revised) (in|by|during) (this|a later|an earlier|the previous) (task|pass)\b|\btask t\d+\b/i;
const TASK_ID = /[([]t\d+(?![\w-]|\.\w)/g; // "(t6 ...", "[t8]"; not "(t2.micro" or "(t3-large"
export const SUMMARY = /\b(executive summary|summary|overview|tl;?dr|bottom line|short answer|answer|key (findings|takeaways)|recommendations?|recommended|conclusions?|verdict)\b/i;
const clip = (s: string) => (s.length > 160 ? `${s.slice(0, 157)}...` : s);

export interface Heading {
  level: number;
  title: string;
  /** Where its line starts and ends. */
  at: number;
  end: number;
}

/** A document's headings, and `top`: the level of its main sections, the smallest one used at least twice (the title is used once). */
export function headings(text: string): { heads: Heading[]; top?: number } {
  // Not inside fenced code: a "# install" comment in a bash block is not a heading. Blanked, not cut, so offsets hold.
  // Indented too (code in a list item), and a longer fence closes only on one at least as long.
  const prose = text.replace(/^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?^[ \t]*\1[`~]*[ \t]*$/gm, (b) => b.replace(/[^\n]/g, ' '));
  const heads = [...prose.matchAll(/^(#{1,6})\s+(.+)$/gm)].map((h) => ({ level: h[1].length, title: h[2].trim(), at: h.index!, end: h.index! + h[0].length }));
  return { heads, top: [1, 2, 3, 4, 5, 6].find((l) => heads.filter((h) => h.level === l).length >= 2) };
}

/** The traces in `text`. `taskIds`: the board's ids (t1, t2, ...); `workFiles`: the workspace's other files, relative. */
export function findTraces(file: string, text: string, taskIds: string[], workFiles: string[], allFiles: string[] = workFiles): ProcessTraces {
  const ids = new Set(taskIds);
  const process: string[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const id = (line.match(TASK_ID) ?? []).some((t) => ids.has(t.slice(1)));
    if (id || PHRASES.test(line)) process.push(clip(line));
  }
  // A file is pointed to by its relative path, or by its name when that name is unique in the workspace (all files:
  // in --repo mode "README.md" may mean the user's own).
  const byName = new Map<string, number>();
  for (const f of new Set([...allFiles, ...workFiles])) byName.set(path.basename(f), (byName.get(path.basename(f)) ?? 0) + 1);
  const named = (s: string) => new RegExp(`(^|[^\\w./-])${s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\w/-])`).test(text);
  // A bare name counts only with an extension: "scripts/run" is not pointed to by "the run finished".
  const files = workFiles.filter((f) => f !== file && (named(f) || (f.includes('/') && /\.\w+$/.test(f) && byName.get(path.basename(f)) === 1 && named(path.basename(f)))));
  // Answer first means that a summary-like main section starts in the first 20% (Nov 25: of the two reports judged "answer
  // last", one had none and one had its executive summary at 88%; the one judged fine had it at 1%). Per-technique
  // "### Recommendation" subsections do not count.
  const doc = headings(text);
  const top = doc.heads.filter((h) => h.level === doc.top);
  let noAnswerFirst: ProcessTraces['noAnswerFirst'];
  if (text.length >= 3000 && top.length >= 3) {
    const pct = (at: number) => Math.round((100 * at) / text.length);
    const first = top.find((h) => SUMMARY.test(h.title));
    if (!first || pct(first.at) > 20) noAnswerFirst = first ? { later: { heading: clip(`${'#'.repeat(first.level)} ${first.title}`), atPct: pct(first.at) } } : {};
  }
  return { path: file, process, files, ...(noAnswerFirst ? { noAnswerFirst } : {}) };
}

export const traceCount = (t: ProcessTraces) => t.process.length + t.files.length + (t.noAnswerFirst ? 1 : 0);

/**
 * The traces in the main deliverable of a workspace, or undefined if it does not exist (or is not text). `workFiles`:
 * the files the run added (Workspace.filesAddedSinceBase), so a README that names the user's own src/cli.ts in --repo
 * mode is not pointing to a working file.
 */
export function processTraces(wsDir: string, main: string | undefined, taskIds: string[], workFiles: string[], allFiles?: string[]): ProcessTraces | undefined {
  if (!main) return undefined;
  const file = path.join(wsDir, main);
  if (!fs.existsSync(file) || !/\.(md|markdown|txt|rst|adoc|html?)$/i.test(main)) return undefined;
  return findTraces(main, fs.readFileSync(file, 'utf8'), taskIds, workFiles, allFiles);
}
