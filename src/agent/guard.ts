import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { changesDirectory, writeTargets } from './bash.js';

export interface GuardState {
  /** Set by the watchdog when the budget is spent: only the session's result tool (`finalizeTools`) may run. */
  finalizing: boolean;
  /** Set by the watchdog once the session is told to stop (steered, wrap-up, or finalizing). report_dod accepts `unchecked` only then. */
  stopping?: boolean;
  /** Told to finish now: the run's wrap-up or the endgame's stop for this task, or finalizing. Not the near-budget steer, which leaves budget for a turn. */
  wrappingUp?: boolean;
  blocked: Array<{ tool: string; detail: string; reason: string }>;
}

export interface GuardOptions {
  /** The only tree write/edit may touch (besides temp dirs): the task worktree. */
  root: string;
  /** Regex sources (case-insensitive) matched against bash commands. */
  denyBash: string[];
  /** Tools that stay allowed while finalizing. */
  finalizeTools?: string[];
  /** What a finalizing session that calls another tool is told to do instead. Default: call its first finalize tool. */
  finalizeHint?: string;
}

const real = (p: string): string => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};

const TEMP_ROOTS = ['/tmp', '/private/tmp', '/private/var/folders'];
const DEVICES = new Set(['/dev/null', '/dev/stdout', '/dev/stderr', '/dev/tty']);

/** Resolve a (possibly relative, possibly not-yet-existing) path against root, following symlinks of the nearest existing parent. */
export function resolveForWrite(root: string, p: string): string {
  const abs = path.resolve(root, p.replace(/^~(?=$|\/)/, os.homedir()));
  let probe = abs;
  const tail: string[] = [];
  while (!fs.existsSync(probe) && path.dirname(probe) !== probe) {
    tail.unshift(path.basename(probe));
    probe = path.dirname(probe);
  }
  return path.join(real(probe), ...tail);
}

export function isInside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * How each block reason starts. The model sees the full reason as the tool result; `ira stats` classifies a blocked
 * call by these prefixes, so they live here once instead of being copied.
 */
export const BLOCK_REASONS = {
  budget: 'Your budget is exhausted.',
  policy: 'Blocked by IRA safety policy',
  outside: 'Writes are limited to your task workspace',
  pdf: 'read shows only the raw bytes of a PDF',
} as const;

export function makeGuard(opts: GuardOptions): { extension: ExtensionFactory; state: GuardState } {
  const state: GuardState = { finalizing: false, blocked: [] };
  const root = real(opts.root);
  const deny = opts.denyBash.map((s) => new RegExp(s, 'i'));
  const finalizeTools = new Set(opts.finalizeTools ?? ['finish_task']);
  // Name the session's own result tool: the final verifier, verifier and red team have no finish_task. Until wrap-up
  // final verification got a real finalize step (Nov 24) this message never reached them; now it can, mid graceful stop.
  const resultTool = [...finalizeTools][0];

  const block = (tool: string, detail: string, reason: string) => {
    state.blocked.push({ tool, detail: detail.slice(0, 200), reason });
    return { block: true as const, reason };
  };

  const extension: ExtensionFactory = (pi) => {
    pi.on('tool_call', (event) => {
      const tool = event.toolName;
      const input = (event.input ?? {}) as Record<string, unknown>;

      if (state.finalizing && !finalizeTools.has(tool)) {
        return block(tool, tool, `${BLOCK_REASONS.budget} Do not call any other tool: ${opts.finalizeHint ?? `call ${resultTool} now with what you have.`}`);
      }

      if (tool === 'bash') {
        const cmd = String(input.command ?? '');
        const hit = deny.find((r) => r.test(cmd));
        if (hit) {
          // The planner's finalize tools are board edits, not a result tool to report a problem in.
          const report = opts.finalizeHint ? '' : `, or report it in ${resultTool}`;
          return block(tool, cmd, `${BLOCK_REASONS.policy} (publishing, privilege escalation and remote-code patterns are not allowed). Do not retry it or work around it; choose another approach${report}.`);
        }
        // Best-effort: the write tool's confinement for bash redirects and tee (Inkling-2-mini writes every file through
        // bash, Nov 25). Seatbelt stays the hard boundary; a target the text cannot place (one that starts with a variable
        // other than $HOME, or a relative one after a cd) is left to it.
        const cd = changesDirectory(cmd);
        for (const written of writeTargets(cmd)) {
          const raw = written.replace(/^\$(HOME\b|\{HOME\})/, '~');
          if (/^[$`]/.test(raw) || (cd && !/^[/~]/.test(raw))) continue;
          const target = resolveForWrite(root, raw);
          if (DEVICES.has(target) || target.startsWith('/dev/fd/') || isInside(root, target) || TEMP_ROOTS.some((t) => isInside(t, target))) continue;
          return block(tool, cmd, `${BLOCK_REASONS.outside} (${root}). This command would write ${target}, which is outside it.`);
        }
      }

      // It "succeeds" with "%PDF-1.7 …", which a live run took for the content (Nov 16). Only where read_pdf exists (pdf.ts).
      if (tool === 'read' && process.platform === 'darwin' && /\.pdf$/i.test(String(input.path ?? ''))) return block(tool, String(input.path), `${BLOCK_REASONS.pdf}. Use read_pdf instead.`);

      if (tool === 'write' || tool === 'edit') {
        const target = resolveForWrite(root, String(input.path ?? ''));
        const ok = isInside(root, target) || TEMP_ROOTS.some((t) => isInside(t, target));
        if (!ok) {
          return block(tool, String(input.path), `${BLOCK_REASONS.outside} (${root}). ${target} is outside it.`);
        }
      }
      return undefined;
    });
  };

  return { extension, state };
}
