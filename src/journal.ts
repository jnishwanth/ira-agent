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
  const late = meta.redTeam?.late ? meta.redTeam.taskIds.length : 0;
  if (late) open.push(`the red team found ${plural(late, 'material problem')} too late to fix (see Red team)`);
  if (missing?.length) open.push(`${missing.slice(0, 2).map((f) => `\`${f}\``).join(', ')}${missing.length > 2 ? ` and ${missing.length - 2} more` : ''} ${missing.length === 1 ? 'was' : 'were'} not written`);
  if (meta.check && checked?.checkOk === false && !checked.stale) open.push(`${checkName(meta.check)} fails`);
  const but = open.length ? `${pass === total ? ', but ' : '; '}${open.join(' and ')}` : '';
  const icon = fail || open.length ? '⚠️' : unknown ? '❔' : '✅';
  const rest = [fail ? `${fail} failed` : '', unknown ? `${unknown} not checked` : ''].filter(Boolean).join(', ');
  const claim =
    unknown === total ? '**No criterion was checked**'
    : pass === total ? `**${total === 1 ? 'The one criterion' : `All ${total} criteria`} passed the final check**`
    : `**${pass} of ${total} criteria passed the final check**, ${rest}`;
  return `${icon} ${claim}${but}${end}`;
}

function redTeamState(meta: RunMeta, tasks: Task[]): string {
  const r = meta.redTeam;
  if (!r.ran) return `not run${r.skipped ? ` (${r.skipped})` : ''}`;
  if (r.stopped) return 'stopped before it reported';
  if (!r.findings.length) return r.reported ? 'ran, found no problems' : r.reported === false ? 'ran, but did not report' : 'ran, no findings recorded';
  const fixed = tasks.filter((t) => r.taskIds.includes(t.id) && t.status === 'done').length;
  return `ran, ${plural(r.findings.length, 'finding')}${r.taskIds.length ? `, ${fixed} of ${plural(r.taskIds.length, 'fix task')} done` : ''}`;
}

/** Who vouches for the headline, and how far they looked. Nothing here for a run that is still going. */
function checkedLine({ meta, tasks, checked: c }: ReportInput): string | undefined {
  if (meta.status === 'running' || meta.status === 'paused') return undefined;
  const parts: string[] = [];
  if (c?.stale) parts.push('work merged after the last final check, so what it found is shown as not checked.');
  else if (meta.dod.some((d) => d.status !== 'unknown')) parts.push('by the same model that did the work.');
  else parts.push('no final check gave a verdict.');
  if (c && !c.stale && c.verdicts > 0 && c.pages) parts.push(`It re-opened ${c.pages.reopened || 'none'} of the ${plural(c.pages.cited, 'page')} \`${c.pages.path}\` cites.`);
  if (meta.check && !c?.stale) parts.push(`${checkName(meta.check)} ${c?.checkOk === undefined ? 'was not run by a final check' : c.checkOk ? 'passes' : 'fails'}.`.replace(/^t/, 'T'));
  parts.push(`Red team: ${redTeamState(meta, tasks)}.`);
  return `**How it was checked:** ${parts.join(' ')}`;
}

function answerLines(a: Answer): string[] {
  if (a.text) return [`From \`${a.path}\`, "${a.heading}", word for word:`, '', ...a.text.split('\n').map((l) => `> ${l}`.trimEnd())];
  if (a.heading) return [`In \`${a.path}\`, "${a.heading}" (${a.words!.toLocaleString('en-US')} words, too long to quote here).`];
  return [`\`${a.path}\` has no summary.${a.sections?.length ? ` Its sections: ${a.sections.join('; ')}.` : ''}`];
}

function notChecked(out: string[], items: string[] | undefined, label: string): void {
  if (!items?.length) return;
  out.push('', `**${label}:**`);
  for (const t of items) out.push(`- ${t.trim().replace(/\n/g, ' ')}`);
}

export function renderReport(input: ReportInput): string {
  const { meta, tasks, commits } = input;
  const now = input.now ?? new Date();
  const end = meta.endedAt ? new Date(meta.endedAt) : now;
  const elapsedMs = end.getTime() - new Date(meta.startedAt).getTime();
  const out: string[] = [];
  const h = (s: string) => out.push(`\n## ${s}\n`);

  out.push(`# Run report: ${meta.objective.split('\n')[0].slice(0, 120)}`);
  out.push('');
  out.push(outcomeLine(input));
  const how = checkedLine(input);
  if (how) out.push('', how);
  if (input.alert) out.push('', `⚠️ ${input.alert}`);
  out.push('');
  out.push(`- Run: \`${meta.id}\` · ${formatDuration(elapsedMs)} · phase \`${meta.phase}\``);
  out.push(`- Branch: \`${meta.branch}\`${meta.repoPath ? ` in \`${meta.repoPath}\`` : ''}`);
  out.push(`- Workspace: \`${meta.runDir}/ws\``);
  if (input.web) out.push(`- ${input.web}`);

  if (input.answer) {
    h('The answer');
    out.push(...answerLines(input.answer));
  }

  // 1. Flagged assumptions come first: these are decisions the agent made for you.
  const assumed = tasks.flatMap((t) => (t.result?.assumptions ?? []).map((a) => ({ id: t.id, title: t.title, text: a })));
  const seen = new Set<string>();
  const uniq = assumed.filter((a) => {
    const k = a.text.trim().toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  h(`⚠️ Assumptions I made for you (${uniq.length})`);
  if (uniq.length === 0) out.push('None flagged.');
  else {
    out.push('These were guesses made instead of waiting for you. Overturn any that are wrong:\n');
    for (const a of uniq) out.push(`- ${a.text.trim()}  _(${a.id}: ${a.title})_`);
  }

  // 2. Definition of done
  h('Definition of done');
  if (meta.dod.length === 0) out.push('_No criteria recorded._');
  // An unknown criterion's text says what was not checked (and any earlier verdict), not observed proof.
  for (const d of meta.dod) out.push(`- ${ICON[d.status]} ${d.text}${d.evidence ? `\n  - ${d.status === 'unknown' ? 'note' : 'evidence'}: ${d.evidence.trim().replace(/\n/g, ' ').slice(0, 300)}` : ''}`);
  // What the final verifier meant to check but did not get to before it had to stop: the reader's to-do list.
  notChecked(out, meta.finalVerify?.notChecked, 'Not checked before verification had to stop');
  if (meta.citations?.cited) {
    const c = meta.citations;
    const count = (g: { unopened: string[]; unopenedCount?: number }) => g.unopenedCount ?? g.unopened.length; // run.json keeps only the first 30
    // The main deliverable's own citations first: the notes cite many more URLs, mostly search results kept for later.
    const g = c.primary ?? c;
    const n = count(g);
    const where = c.primary ? `URLs cited in ${c.primary.path}` : 'cited URLs';
    const overall = c.primary ? ` (${c.cited - count(c)} of ${c.cited} across all deliverables)` : '';
    out.push('', `**Citations:** ${g.cited - n} of ${g.cited} ${where} were opened during the run${overall}${n ? '. Never opened (check these claims first):' : '.'}`);
    for (const u of g.unopened.slice(0, 10)) out.push(`- ${u}`);
    if (n > 10) out.push(`- (+${n - 10} more)`);
  }
  if (meta.traces) {
    const t = meta.traces;
    const parts = [
      t.processCount ? `${t.processCount} line${t.processCount === 1 ? '' : 's'} naming tasks or the work itself` : '',
      t.files.length ? `pointers to ${t.files.length} working file${t.files.length === 1 ? '' : 's'}` : '',
      t.noAnswerFirst ? (t.noAnswerFirst.later ? `the summary at ${t.noAnswerFirst.later.atPct}%` : 'no summary up front') : '',
    ].filter(Boolean);
    out.push('', `**For its reader:** ${t.path} has ${parts.join(', ')} (at final verification).`);
    for (const l of t.process.slice(0, 5)) out.push(`- ${l}`);
  }

  // 3. Deliverables and how to review
  h('What was produced');
  // Declared is not produced: a stopped run listed its missing REVIEW.md here as if it existed.
  const missing = input.missingDeliverables;
  const mark = (d: string) => {
    const p = deliverablePath(d);
    if (!missing || !p) return '';
    return missing.includes(p) ? '❌ ' : '✅ ';
  };
  if (meta.deliverables.length) for (const d of meta.deliverables) out.push(`- ${mark(d)}\`${d}\`${mark(d) === '❌ ' ? ' (not written)' : ''}`);
  else out.push('_No deliverables declared._');
  out.push('');
  out.push(`${commits.length} commit${commits.length === 1 ? '' : 's'} on \`${meta.branch}\`:`);
  out.push('');
  out.push('```');
  out.push(...(commits.length ? commits.slice(0, 40) : ['(none)']));
  if (commits.length > 40) out.push(`… and ${commits.length - 40} more`);
  out.push('```');

  h('Review it');
  out.push('```sh');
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

  // 4. Problems
  const failed = tasks.filter((t) => t.status === 'failed');
  const blockedOrCancelled = tasks.filter((t) => t.status === 'cancelled');
  h(`Failed tasks (${failed.length})`);
  if (failed.length === 0) out.push('None.');
  for (const t of failed) {
    out.push(`- **${t.id} ${t.title}**: ${t.error ?? 'failed'}`);
    const last = t.feedback.at(-1);
    if (last && last !== t.error) out.push(`  - last feedback: ${last.replace(/\n/g, ' ').slice(0, 300)}`);
    out.push(`  - partial work (if any): \`.ira/attempts/${t.id}-a*.patch\` (or \`${t.id}-a*-files/\`)`);
  }
  if (blockedOrCancelled.length) out.push(`\nCancelled: ${blockedOrCancelled.map((t) => `${t.id} ${t.title}`).join('; ')}`);

  if (meta.redTeam.stopped) out.push('', '**Red team:** stopped by the user before it reported; it found nothing only because it did not finish.');
  if (meta.redTeam.findings.length || meta.redTeam.notChecked?.length) {
    h('Red-team findings');
    for (const f of meta.redTeam.findings) out.push(`- ${f.trim()}`);
    notChecked(out, meta.redTeam.notChecked, 'Not tried before the red team had to stop');
    if (meta.redTeam.taskIds.length) out.push(`\nFix tasks: ${meta.redTeam.taskIds.join(', ')}${meta.redTeam.late ? ' (queued too late to run: not done)' : ''}`);
  }

  // 5. Follow-ups workers reported. The planner may already have turned some into later tasks and the report
  // cannot tell which, so this is labelled as reported, not as open.
  const followups = [...new Set(tasks.flatMap((t) => t.result?.followups ?? []).map((f) => f.trim()).filter(Boolean))];
  if (followups.length) {
    h('Follow-ups reported by workers');
    out.push('_The planner may already have handled some of these in later tasks; check the task commits above._\n');
    for (const f of followups.slice(0, 20)) out.push(`- ${f}`);
  }

  // 6. Stats
  const counts = { done: 0, failed: 0, pending: 0, cancelled: 0, running: 0 };
  for (const t of tasks) counts[t.status]++;
  const attempts = tasks.reduce((a, t) => a + t.attempts, 0);
  const tokPerSec = elapsedMs > 0 ? meta.tokens.output / (elapsedMs / 1000) : 0;
  h('Stats');
  out.push(`- Tasks: ${counts.done} done, ${counts.failed} failed, ${counts.cancelled} cancelled, ${counts.pending + counts.running} unfinished (${attempts} attempts)`);
  out.push(`- Tokens: ${meta.tokens.input.toLocaleString('en-US')} in / ${meta.tokens.output.toLocaleString('en-US')} out (${tokPerSec.toFixed(1)} output tok/s averaged over the run)`);
  if (input.evidence) out.push(`- ${input.evidence}`);
  for (const l of input.health ?? []) out.push(`- ${l}`);
  out.push(`- Started ${meta.startedAt}${meta.endedAt ? `, ended ${meta.endedAt}` : ''}`);
  out.push('');
  return out.join('\n');
}
