import fs from 'node:fs';
import path from 'node:path';
import { appendLine, formatDuration } from './fsutil.js';
import { deliverablePath, type Task } from './board.js';
import type { RunMeta, RunPaths } from './run.js';
import type { CheckFacts } from './stats.js';
import type { Answer } from './answer.js';

/** Append-only logs: events.jsonl (machine), journal.md (human timeline), assumptions.md (flagged guesses). */
export class Journal {
  constructor(private paths: RunPaths) {}

  event(type: string, data: Record<string, unknown> = {}): void {
    appendLine(this.paths.events, JSON.stringify({ ts: new Date().toISOString(), type, ...data }));
  }

  entry(markdown: string, now = new Date()): void {
    const hhmm = now.toTimeString().slice(0, 5);
    appendLine(this.paths.journal, `## ${hhmm} ${markdown.trim()}\n`);
  }

  assumptions(task: Pick<Task, 'id' | 'title'>, items: string[]): void {
    for (const a of items) appendLine(this.paths.assumptions, `- [${task.id}] ${task.title}: ${a}`);
  }
}

/** One deterministic journal line block for a finished task attempt. */
export function journalEntryForTask(t: Task, outcome: 'done' | 'retry' | 'failed', note?: string): string {
  const head = `${t.id} ${t.title} — ${outcome === 'done' ? 'DONE' : outcome === 'retry' ? `RETRY (attempt ${t.attempts}/${t.maxAttempts})` : 'FAILED'}`;
  const lines = [head];
  if (t.result?.summary) lines.push(t.result.summary.trim());
  if (note) lines.push(note.trim());
  if (t.commit) lines.push(`commit ${t.commit.slice(0, 8)}`);
  return lines.join('\n');
}

// ----------------------------------------------------------------------------------------------
// RUN_REPORT.md
// ----------------------------------------------------------------------------------------------

export interface ReportInput {
  meta: RunMeta;
  tasks: Task[];
  /** `git log --format='%h %s'` of the run branch since the base, newest first. */
  commits: string[];
  /** One-line web evidence summary (searches / pages actually read). */
  evidence?: string;
  /** Declared deliverable files that do not exist in the workspace. When given, deliverables are marked ✅/❌. */
  missingDeliverables?: string[];
  /** Run-health lines from the logs (stats.healthLines), rendered under Stats. */
  health?: string[];
  /** What the run searched and read, in one line of the header (stats.webLine). */
  web?: string;
  /** The main deliverable's own summary (answer.mainAnswer). */
  answer?: Answer;
  /** Late merge conflicts that were settled (stats.reportNumbers). */
  conflicts?: LateConflict[];
  /** Tasks kept although their own check failed (stats.reportNumbers). */
  keptFailing?: KeptFailing[];
  /** How far the final checks went (stats.reportNumbers). */
  checked?: CheckFacts;
  /** A condition the whole run should be read under, right below the outcome (stats.searchAlert). */
  alert?: string;
  now?: Date;
}

/** Declared deliverables that name a file (see `deliverablePath`) which does not exist under `wsDir`. */
export function missingDeliverables(deliverables: string[], wsDir: string): string[] {
  const out: string[] = [];
  for (const d of deliverables) {
    const p = deliverablePath(d);
    if (p && !fs.existsSync(path.join(wsDir, p))) out.push(p);
  }
  return out;
}

const ICON = { pass: '✅', fail: '❌', unknown: '❔' } as const;

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function elapsed(meta: RunMeta, now = new Date()): string {
  return formatDuration((meta.endedAt ? new Date(meta.endedAt) : now).getTime() - new Date(meta.startedAt).getTime());
}

/** Planned checks run to 400 characters of grep (Nov 23-26); only a short one is worth reading in the headline. */
const checkName = (cmd: string) => (cmd.length <= 40 ? `\`${cmd}\`` : 'the check command');

/** How the run ended and what it got done. Reaching the deadline is the usual end of a long run, not a failure. */
function ending(meta: RunMeta, tasks: Task[]): string {
  const took = elapsed(meta);
  const how =
    meta.status === 'completed' ? `declared complete by the planner after ${took}`
    : meta.stopReason === 'deadline reached' ? `used its full time: ${took}`
    : `ended after ${took}${meta.stopReason ? `, ${meta.stopReason}` : ''}`;
  const live = tasks.filter((t) => t.status !== 'cancelled');
  return live.length ? `${how}, ${live.filter((t) => t.status === 'done').length} of ${plural(live.length, 'task')} done` : how;
}

/**
 * What the final check established. 10 of 16 runs with every criterion passing used to be headed "Stopped early", because
 * the deadline ended them. A tick only when nothing is left open: an unchecked criterion, a late red-team finding, a file
 * that was not written or a failing check command takes it away.
 */
function outcomeLine({ meta, tasks, missingDeliverables: missing, checked }: ReportInput): string {
  const total = meta.dod.length;
  const count = (s: 'pass' | 'fail' | 'unknown') => meta.dod.filter((d) => d.status === s).length;
  const [pass, fail, unknown] = [count('pass'), count('fail'), count('unknown')];
  if (meta.status === 'failed') return `❌ **Run failed**${meta.stopReason ? ` — ${meta.stopReason}` : ''}`;
  if (meta.status === 'running' || meta.status === 'paused') return `⏳ **Still ${meta.status}** (${pass}/${total} done-criteria met so far)`;
  const end = ` (${ending(meta, tasks)})`;
  if (total === 0) return `⚠️ **Finished, but no definition of done was recorded**${end}`;
  const open: string[] = [];
  // Low findings are suggestions: the loop never queues a fix for them.
  const material = openFindings(meta, tasks).filter((f) => !f.startsWith('[low]')).length;
  if (meta.redTeam.late && meta.redTeam.taskIds.length) open.push(`the red team found ${plural(meta.redTeam.taskIds.length, 'material problem')} too late to fix (see Check first)`);
  else if (material) open.push(`${plural(material, 'material problem')} the red team found ${material === 1 ? 'is' : 'are'} not fixed (see Check first)`);
  if (missing?.length) open.push(`${missing.slice(0, 2).map((f) => `\`${f}\``).join(', ')}${missing.length > 2 ? ` and ${missing.length - 2} more` : ''} ${missing.length === 1 ? 'was' : 'were'} not written`);
  if (meta.check && checked?.checkOk === false && !checked.checkStale) open.push(`${checkName(meta.check)} fails`);
  const but = open.length ? `${pass === total ? ', but ' : '; '}${open.join(' and ')}` : '';
  const icon = fail || open.length ? '⚠️' : unknown ? '❔' : '✅';
  const rest = [fail ? `${fail} failed` : '', unknown ? `${unknown} not checked` : ''].filter(Boolean).join(', ');
  const claim =
    unknown === total ? '**No criterion was checked**'
    : pass === total ? `**${total === 1 ? 'The one criterion' : `All ${total} criteria`} passed the final check**`
    : `**${pass} of ${total} criteria passed the final check**, ${rest}`;
  return `${icon} ${claim}${but}${end}`;
}

/** Work kept as partial (out of budget, or rejected late) completes its task too, but did not finish the fix. */
const isFixed = (t: Task) => t.status === 'done' && t.result?.status === 'done';

function redTeamState(meta: RunMeta, tasks: Task[]): string {
  const r = meta.redTeam;
  if (!r.ran) return `not run${r.skipped ? ` (${r.skipped})` : ''}`;
  if (r.stopped) return 'stopped before it reported';
  if (!r.findings.length) return r.reported ? 'ran, found no problems' : r.reported === false ? 'ran, but did not report' : 'ran, no findings recorded';
  const fixed = tasks.filter((t) => r.taskIds.includes(t.id) && isFixed(t)).length;
  return `ran, ${plural(r.findings.length, 'finding')}${r.taskIds.length ? `, ${fixed} of ${plural(r.taskIds.length, 'fix task')} done` : ''}`;
}

/** Who vouches for the headline, and how far they looked. Nothing here for a run that is still going. */
function checkedLine({ meta, tasks, checked: c }: ReportInput): string | undefined {
  if (meta.status === 'running' || meta.status === 'paused') return undefined;
  const parts: string[] = [];
  if (c?.stale) parts.push('work merged after the last final check, so what it found is shown as not checked.');
  else if (meta.dod.some((d) => d.status !== 'unknown')) parts.push('by the same model that did the work.');
  else parts.push('no final check gave a verdict.');
  if (c && !c.stale && c.pages && meta.dod.some((d) => d.status !== 'unknown')) parts.push(`It re-opened ${c.pages.reopened || 'none'} of the ${plural(c.pages.cited, 'page')} \`${c.pages.path}\` cites.`);
  const ran = c?.checkOk === undefined ? 'was not run by a final check' : c.checkStale ? `${c.checkOk ? 'passed' : 'failed'} before the last work merged` : c.checkOk ? 'passes' : 'fails';
  if (meta.check) parts.push(`${checkName(meta.check)} ${ran}.`.replace(/^t/, 'T'));
  parts.push(`Red team: ${redTeamState(meta, tasks)}.`);
  return `**How it was checked:** ${parts.join(' ')}`;
}

function answerLines(a: Answer): string[] {
  if (a.text) {
    const quote = [`From \`${a.path}\`, "${a.heading}", word for word:`, '', ...a.text.split('\n').map((l) => `> ${l}`.trimEnd())];
    return a.cut ? [...quote, '', `It goes on in \`${a.path}\` (${a.words!.toLocaleString('en-US')} words in all).`] : quote;
  }
  return [`\`${a.path}\` has no summary.${a.sections?.length ? ` Its sections: ${a.sections.join('; ')}.` : ''}`];
}

/** A settled late merge conflict (loop.ts, `late_conflict`): what the reader should know about the files in it. */
export interface LateConflict {
  id: string;
  kept: string[];
  dropped: string[];
  /** The attempt's patch, whole. */
  patch?: string;
}

/** A task kept although its own check failed, because no retry could run (loop.ts, `kept_failing_check`). */
export interface KeptFailing {
  id: string;
  check: string;
  why: string;
}

export const keptLine = (k: KeptFailing) => `${k.id}'s own check \`${clip(k.check, 200)}\` ${k.why}; its work was kept because no retry could run.`;

export function conflictLines(c: LateConflict): string[] {
  const at = c.patch ? `; they are in .ira/attempts/${path.basename(c.patch)}` : '';
  return [
    ...(c.dropped.length ? [`${c.id}'s edits to ${c.dropped.join(', ')} conflicted with another task's and were left out${at}.`] : []),
    ...(c.kept.length ? [`${c.id} replaced the version of ${c.kept.join(', ')} another task had merged (still in the branch's history).`] : []),
  ];
}

interface Note {
  id: string;
  title: string;
  text: string;
}

/** What workers recorded under "assumptions", each once. */
export function workerNotes(tasks: Task[]): Note[] {
  const seen = new Set<string>();
  return tasks
    .flatMap((t) => (t.result?.assumptions ?? []).map((a) => ({ id: t.id, title: t.title, text: a.trim() })))
    .filter((n) => !seen.has(n.text.toLowerCase()) && seen.add(n.text.toLowerCase()));
}

/** Notes by their score, and how many of them go on the front page. Unranked unless every note has a score. */
function byScore(meta: RunMeta, notes: Note[]): { notes: Note[]; front: number } {
  const score = new Map((meta.noteScores ?? []).map((s) => [s.text, s.score]));
  if (!notes.length || notes.some((n) => !score.has(n.text))) return { notes, front: 0 };
  return { notes: [...notes].sort((a, b) => score.get(b.text)! - score.get(a.text)!), front: Math.ceil(notes.length / 2) };
}

const noteLine = (n: Note) => `${n.text}  _(${n.id}: ${n.title})_`;

/** Findings without a finished fix. Runs from before `fixes`: a fix task's title is the finding's, cut at 90 characters. */
function openFindings(meta: RunMeta, tasks: Task[]): string[] {
  const r = meta.redTeam;
  const done = tasks.filter((t) => r.taskIds.includes(t.id) && isFixed(t));
  if (r.fixes) return r.findings.filter((_, i) => !done.some((t) => t.id === r.fixes![i]));
  const titles = done.map((t) => t.title.replace(/^Fix: /, ''));
  return r.findings.filter((f) => !titles.some((title) => f.replace(/^\[\w+\] /, '').startsWith(title)));
}

/** One thing for the reader to check: how the line under the headline counts it, and what "Check first" says. */
interface Group {
  count: string;
  lines: string[];
}

const list = (title: string, items: string[]) => [`**${title}**`, ...items.map((t) => `- ${t.trim().replace(/\n/g, ' ')}`)];

function checkFirst(input: ReportInput, ranked: ReturnType<typeof byScore>): Group[] {
  const { meta, tasks } = input;
  const groups: Group[] = [];
  const add = (n: number, count: string, lines: string[]) => n > 0 && groups.push({ count, lines });
  const conflicts = (input.conflicts ?? []).flatMap(conflictLines);
  add(conflicts.length, plural(conflicts.length, 'merge conflict settled late', 'merge conflicts settled late'), list('Merge conflicts with no time for a retry:', conflicts));
  // Before anything else: work the run delivered although its own check said no (run 2026-12-02-0321 lost its finished
  // REPORT.md to a broken check three minutes before the deadline).
  const kept = (input.keptFailing ?? []).map(keptLine);
  add(kept.length, kept.length === 1 ? '1 task kept although its own check failed' : `${kept.length} tasks kept although their own checks failed`, list('Kept although its own check failed (read these first):', kept));
  const c = citationLines(meta);
  add(c.unopened, `${plural(c.unopened, 'cited page')} never opened`, c.lines);
  const q = quoteLines(meta);
  add(q.n, `${plural(q.n, 'quote')} on no page the run read`, q.lines);
  // What the final verifier meant to check but did not get to before it had to stop: the reader's to-do list.
  const unverified = meta.finalVerify?.notChecked ?? [];
  add(unverified.length, `${plural(unverified.length, 'check')} the final verifier did not get to`, list('Not checked before verification had to stop:', unverified));
  const findings = openFindings(meta, tasks);
  const unfinished = meta.redTeam.taskIds.filter((id) => !tasks.some((t) => t.id === id && isFixed(t)));
  add(findings.length, plural(findings.length, 'open red-team finding'), [
    ...list('Red-team findings without a finished fix:', findings),
    ...(unfinished.length ? ['', `Fix tasks: ${unfinished.join(', ')}${meta.redTeam.late ? ' (queued too late to run: not done)' : ''}`] : []),
  ]);
  const untried = meta.redTeam.notChecked ?? [];
  add(untried.length, `${plural(untried.length, 'thing')} the red team did not get to`, list('Not tried before the red team had to stop:', untried));
  const { notes, front } = ranked;
  const what = 'guesses made instead of waiting for you, and gaps they ran into; overturn any that are wrong';
  if (front) add(front, `${front} of ${plural(notes.length, 'note from workers', 'notes from workers')}`, list(`Notes from workers, likely decisions first (${front} of ${notes.length}${front < notes.length ? ', the rest under Details' : ''}): ${what}.`, notes.slice(0, front).map(noteLine)));
  else add(notes.length, plural(notes.length, 'note from workers', 'notes from workers'), [`**Notes from workers:** ${notes.length}, under Details: ${what}.`]);
  return groups;
}

function citationLines(meta: RunMeta): { unopened: number; lines: string[] } {
  const c = meta.citations;
  if (!c?.cited) return { unopened: 0, lines: [] };
  const count = (g: { unopened: string[]; unopenedCount?: number }) => g.unopenedCount ?? g.unopened.length; // run.json keeps only the first 30
  // The main deliverable's own citations first: the notes cite many more URLs, mostly search results kept for later.
  const g = c.primary ?? c;
  const n = count(g);
  const where = c.primary ? `URLs cited in ${c.primary.path}` : 'cited URLs';
  const overall = c.primary ? ` (${c.cited - count(c)} of ${c.cited} across all deliverables)` : '';
  return {
    unopened: n,
    lines: [
      `**Citations:** ${g.cited - n} of ${g.cited} ${where} were opened during the run${overall}${n ? '. Never opened (check these claims first):' : '.'}`,
      ...g.unopened.slice(0, 10).map((u) => `- ${u}`),
      ...(n > 10 ? [`- (+${n - 10} more)`] : []),
    ],
  };
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

/**
 * Quotes in the main deliverable that no page the run read says word for word (src/quotes.ts): on nothing at all (from
 * memory, misquoted, or the writer's own words in quotation marks), or only in a search snippet.
 */
function quoteLines(meta: RunMeta): { n: number; lines: string[] } {
  const q = meta.quotes;
  const n = (q?.notFoundCount ?? 0) + (q?.snippetCount ?? 0);
  if (!q || !n) return { n: 0, lines: [] };
  const more = (count: number, shown: string[]) => (count > shown.length ? [`- (+${count - shown.length} more)`] : []);
  return {
    n,
    lines: [
      `**Quotes:** ${n} of ${q.checked} quotes in ${q.path} are on no page the run read. Check these first:`,
      ...(q.notFoundCount ? [`On nothing the run read (${q.notFoundCount}): from memory, misquoted, or own words in quotation marks.`, ...q.notFound.map((t) => `- "${clip(t, 200)}"`), ...more(q.notFoundCount, q.notFound)] : []),
      ...(q.snippetCount ? [`Only in search snippets (${q.snippetCount}): no page with them was opened.`, ...q.snippetOnly.map((t) => `- "${clip(t, 200)}"`), ...more(q.snippetCount, q.snippetOnly)] : []),
    ],
  };
}

/**
 * An unknown criterion's text says what was not checked (and any earlier verdict), not observed proof. What is open is told
 * whole: the verifier says what works first, and 26 of 32 failures were cut before they came to what does not (max 1,059).
 */
const criterion = (d: RunMeta['dod'][number], evidence: boolean) =>
  `- ${ICON[d.status]} ${d.text}${evidence && d.evidence ? `\n  - ${d.status === 'unknown' ? 'note' : 'evidence'}: ${clip(d.evidence.trim().replace(/\n/g, ' '), d.status === 'pass' ? 300 : 3000)}` : ''}`;

/**
 * The front page first (what happened, the answer, what to check, where the files are), then everything else. Its order
 * is the user's (Dec 2): a run with failed criteria must not open with a nice summary, so those come before the answer.
 */
export function renderReport(input: ReportInput): string {
  const { meta, tasks, commits } = input;
  const elapsedMs = (meta.endedAt ? new Date(meta.endedAt) : (input.now ?? new Date())).getTime() - new Date(meta.startedAt).getTime();
  const out: string[] = [];
  const h = (s: string, level = 2) => out.push(`\n${'#'.repeat(level)} ${s}\n`);
  const ranked = byScore(meta, workerNotes(tasks));
  const groups = checkFirst(input, ranked);

  out.push(`# Run report: ${clip(meta.objective.split('\n')[0], 120)}`, '', outcomeLine(input));
  const how = checkedLine(input);
  if (how) out.push('', how);
  if (input.alert) out.push('', `⚠️ ${input.alert}`);
  // The answer can be long: what waits below it is announced here.
  if (groups.length) out.push('', `**Check first** (below${input.answer ? ' the answer' : ''}): ${groups.map((g) => g.count).join(', ')}.`);

  const open = meta.dod.filter((d) => d.status !== 'pass');
  if (open.length) {
    h(`Open criteria (${open.length})`);
    for (const d of open) out.push(criterion(d, true));
  }
  if (input.answer) {
    h('The answer');
    out.push(...answerLines(input.answer));
  }
  if (groups.length) {
    h('Check first');
    out.push(groups.map((g) => g.lines.join('\n')).join('\n\n'));
  }

  h('Files');
  // Declared is not produced: a stopped run listed its missing REVIEW.md here as if it existed.
  const missing = input.missingDeliverables;
  const mark = (d: string) => {
    const p = deliverablePath(d);
    if (!missing || !p) return '';
    return missing.includes(p) ? '❌ ' : '✅ ';
  };
  if (meta.deliverables.length) for (const d of meta.deliverables) out.push(`- ${mark(d)}\`${d}\`${mark(d) === '❌ ' ? ' (not written)' : ''}`);
  else out.push('_No deliverables declared._');
  out.push('', `${plural(commits.length, 'commit')} on \`${meta.branch}\`${meta.repoPath ? ` in \`${meta.repoPath}\`` : ''}; workspace \`${meta.runDir}/ws\`. Review it:`, '', '```sh');
  if (meta.repoPath && meta.baseSha) {
    const base = meta.baseSha.slice(0, 10);
    out.push(`git -C ${meta.repoPath} log --oneline ${base}..${meta.branch}`);
    out.push(`git -C ${meta.repoPath} diff --stat ${base}..${meta.branch}`);
    out.push(`git -C ${meta.repoPath} merge --ff-only ${meta.branch}      # adopt it (nothing was pushed)`);
    out.push(`git -C ${meta.repoPath} worktree remove ${meta.runDir}/ws   # clean up afterwards`);
  } else {
    out.push(`cd ${meta.runDir}/ws && git log --oneline && ls`);
  }
  out.push('```');

  out.push('\n## Details');
  h('Definition of done', 3);
  if (meta.dod.length === 0) out.push('_No criteria recorded._');
  for (const d of meta.dod) out.push(d.status === 'pass' ? criterion(d, true) : `${criterion(d, false)} (see Open criteria)`);
  const cited = citationLines(meta);
  if (cited.lines.length && !cited.unopened) out.push('', ...cited.lines);
  if (meta.traces) {
    const t = meta.traces;
    const parts = [
      t.processCount ? `${t.processCount} line${t.processCount === 1 ? '' : 's'} naming tasks or the work itself` : '',
      t.files.length ? `pointers to ${t.files.length} working file${t.files.length === 1 ? '' : 's'}` : '',
      t.noAnswerFirst ? (t.noAnswerFirst.later ? `the summary at ${t.noAnswerFirst.later.atPct}%` : 'no summary up front') : '',
    ].filter(Boolean);
    out.push('', `**For its reader:** ${t.path} has ${parts.join(', ')} (at final verification).`);
    for (const l of t.process.slice(0, 5)) out.push(`- ${l.replace(/^[-*+]\s+/, '')}`);
  }

  const rest = ranked.notes.slice(ranked.front);
  if (rest.length || !ranked.front) h(`Notes from workers (${rest.length}${ranked.front ? ' more' : ''})`, 3);
  if (!ranked.notes.length) out.push('None.');
  for (const n of rest) out.push(`- ${noteLine(n)}`);

  const failed = tasks.filter((t) => t.status === 'failed');
  const cancelled = tasks.filter((t) => t.status === 'cancelled');
  if (failed.length) {
    h(`Failed tasks (${failed.length})`, 3);
    for (const t of failed) {
      out.push(`- **${t.id} ${t.title}**: ${t.error ?? 'failed'}`);
      const last = t.feedback.at(-1);
      if (last && last !== t.error) out.push(`  - last feedback: ${last.replace(/\n/g, ' ').slice(0, 300)}`);
      out.push(`  - partial work (if any): \`.ira/attempts/${t.id}-a*.patch\` (or \`${t.id}-a*-files/\`)`);
    }
  }
  if (cancelled.length) out.push(`\nCancelled: ${cancelled.map((t) => `${t.id} ${t.title}`).join('; ')}`);

  const stillOpen = openFindings(meta, tasks);
  const settled = meta.redTeam.findings.filter((f) => !stillOpen.includes(f));
  if (settled.length) {
    h(`Red-team findings that were fixed (${settled.length})`, 3);
    for (const f of settled) out.push(`- ${f.trim()}`);
    out.push('', `Fix tasks: ${meta.redTeam.taskIds.filter((id) => tasks.some((t) => t.id === id && isFixed(t))).join(', ')}`);
  }

  // Follow-ups workers reported. The planner may already have turned some into later tasks and the report cannot tell
  // which, so this is labelled as reported, not as open. A late conflict's is on the front page already.
  const conflicts = new Set([...(input.conflicts ?? []).flatMap(conflictLines), ...(input.keptFailing ?? []).map(keptLine)]);
  const followups = [...new Set(tasks.flatMap((t) => t.result?.followups ?? []).map((f) => f.trim()).filter((f) => f && !conflicts.has(f)))];
  if (followups.length) {
    h('Follow-ups reported by workers', 3);
    out.push('_The planner may already have handled some of these in later tasks; check the task commits below._\n');
    for (const f of followups.slice(0, 20)) out.push(`- ${f}`);
  }

  h(`Commits (${commits.length})`, 3);
  out.push('```');
  out.push(...(commits.length ? commits.slice(0, 40) : ['(none)']));
  if (commits.length > 40) out.push(`… and ${commits.length - 40} more`);
  out.push('```');

  const counts = { done: 0, failed: 0, pending: 0, cancelled: 0, running: 0 };
  for (const t of tasks) counts[t.status]++;
  const attempts = tasks.reduce((a, t) => a + t.attempts, 0);
  const tokPerSec = elapsedMs > 0 ? meta.tokens.output / (elapsedMs / 1000) : 0;
  h('Stats', 3);
  out.push(`- Run: \`${meta.id}\` · ${formatDuration(elapsedMs)} · phase \`${meta.phase}\``);
  if (input.web) out.push(`- ${input.web}`);
  out.push(`- Tasks: ${counts.done} done, ${counts.failed} failed, ${counts.cancelled} cancelled, ${counts.pending + counts.running} unfinished (${attempts} attempts)`);
  out.push(`- Tokens: ${meta.tokens.input.toLocaleString('en-US')} in / ${meta.tokens.output.toLocaleString('en-US')} out (${tokPerSec.toFixed(1)} output tok/s averaged over the run)`);
  if (input.evidence) out.push(`- ${input.evidence}`);
  for (const l of input.health ?? []) out.push(`- ${l}`);
  out.push(`- Started ${meta.startedAt}${meta.endedAt ? `, ended ${meta.endedAt}` : ''}`);
  out.push('');
  return out.join('\n');
}
