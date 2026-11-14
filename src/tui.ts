import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import type { RunTelemetry, StepTelemetry } from './types.js';
import { formatDuration, formatTokens } from './cli.js';
import { isPidDead, atomicWriteJson } from './state.js';

const ESC = '\x1b';
const ALT_SCREEN_ENTER = `${ESC}[?1049h`;
const ALT_SCREEN_EXIT = `${ESC}[?1049l`;
const HIDE_CURSOR = `${ESC}[?25l`;
const SHOW_CURSOR = `${ESC}[?25h`;
const CLEAR_SCREEN = `${ESC}[2J${ESC}[H`;

const COLOR_RESET = `${ESC}[0m`;
const COLOR_BOLD = `${ESC}[1m`;
const COLOR_DIM = `${ESC}[2m`;
const COLOR_INVERT = `${ESC}[7m`;
const COLOR_GREEN = `${ESC}[32m`;
const COLOR_CYAN = `${ESC}[36m`;
const COLOR_YELLOW = `${ESC}[33m`;
const COLOR_MAGENTA = `${ESC}[35m`;
const COLOR_BLUE = `${ESC}[34m`;
const COLOR_RED = `${ESC}[31m`;

export const CSI_PATTERN = '\\x1b\\[[0-9:;]*[@-~]';

export function stripAnsi(str: string): string {
  return str.replace(new RegExp(CSI_PATTERN, 'g'), '');
}

export function sliceAnsi(str: string, maxVisible: number): string {
  if (maxVisible <= 0) return '';
  const re = new RegExp(CSI_PATTERN, 'g');
  let visibleCount = 0;
  let result = '';
  let lastIndex = 0;
  let hasAnsi = false;

  let match: RegExpExecArray | null;
  while ((match = re.exec(str)) !== null) {
    hasAnsi = true;
    const textSegment = str.slice(lastIndex, match.index);
    if (textSegment.length > 0) {
      for (const char of textSegment) {
        if (visibleCount < maxVisible) {
          result += char;
          visibleCount++;
        } else {
          break;
        }
      }
    }
    if (visibleCount >= maxVisible) {
      break;
    }
    result += match[0];
    lastIndex = re.lastIndex;
  }

  if (visibleCount < maxVisible && lastIndex < str.length) {
    const remaining = str.slice(lastIndex);
    for (const char of remaining) {
      if (visibleCount < maxVisible) {
        result += char;
        visibleCount++;
      } else {
        break;
      }
    }
  }

  if (hasAnsi) {
    result += COLOR_RESET;
  }
  return result;
}

export function defaultRunTelemetry(runDir: string, overrides: Partial<RunTelemetry> = {}): RunTelemetry {
  return {
    pid: 0,
    runDir,
    objective: 'Loading run...',
    status: 'running',
    currentWave: 0,
    maxWaves: 3,
    elapsedMs: 0,
    maxTimeMs: 14400000,
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    steps: [],
    aggregateTools: {},
    aggregateTokens: {
      input: 0,
      output: 0,
      visibleOutputEst: 0,
      avgThinkRatio: 0,
      avgTokPerSec: 0,
    },
    shrinkageEvents: 0,
    leadRetries: 0,
    yolo: false,
    ...overrides,
  };
}

export function truncatePad(str: string, maxLen: number, pad = true): string {
  if (maxLen <= 0) return '';
  const sanitized = str.replace(/[\r\n]+/g, ' ');
  const plain = stripAnsi(sanitized);
  const visibleLen = Array.from(plain).length;

  if (visibleLen > maxLen) {
    if (maxLen <= 3) {
      return sliceAnsi(sanitized, maxLen);
    }
    return sliceAnsi(sanitized, maxLen - 3) + '...' + COLOR_RESET;
  }

  if (pad && visibleLen < maxLen) {
    return sanitized + ' '.repeat(maxLen - visibleLen);
  }
  return sanitized;
}

export async function startTUI(runDir: string, exitOnComplete = false): Promise<void> {
  const resolvedRunDir = path.resolve(runDir);
  const telemetryPath = path.join(resolvedRunDir, '.state', 'telemetry.json');
  const eventsPath = path.join(resolvedRunDir, '.state', 'events.jsonl');
  const statePath = path.join(resolvedRunDir, '.state', 'state.json');
  const outputPath = path.join(resolvedRunDir, 'output.md');

  if (!fs.existsSync(resolvedRunDir)) {
    console.error(`Error: Run directory not found at ${resolvedRunDir}`);
    process.exit(1);
  }

  let selectedIndex = 0;
  let viewMode: 'inspector' | 'preview' = 'inspector';
  let isCleanedUp = false;
  let pollTimer: NodeJS.Timeout | null = null;
  const allowProcessExit = !process.env.IRA_NO_EXIT;

  let resolveExit!: () => void;
  const exitPromise = new Promise<void>((r) => {
    resolveExit = r;
  });

  // Caching by mtimeMs and size
  let cachedTeleMtime = 0;
  let cachedTeleSize = 0;
  let cachedTelemetry: RunTelemetry | null = null;

  let cachedOutMtime = 0;
  let cachedOutSize = 0;
  let cachedOutputLines: string[] = ['(No output.md content written yet)'];

  // Terminal setup
  if (process.stdout.isTTY) {
    process.stdout.write(`${ALT_SCREEN_ENTER}${HIDE_CURSOR}${CLEAR_SCREEN}`);
  }

  const onResize = () => {
    if (isCleanedUp) return;
    if (process.stdout.isTTY) {
      process.stdout.write(CLEAR_SCREEN);
    }
    render();
  };

  process.stdout.on('resize', onResize);
  process.on('SIGWINCH', onResize);

  function cleanupTerminal(detachMsg?: string) {
    if (isCleanedUp) return;
    isCleanedUp = true;

    process.stdout.off('resize', onResize);
    process.off('SIGWINCH', onResize);

    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }

    if (process.stdin.isTTY) {
      try {
        process.stdin.off('keypress', onKeypress);
        process.stdin.setRawMode(false);
        process.stdin.pause();
      } catch {}
    }

    process.off('exit', onExit);
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigterm);

    if (process.stdout.isTTY) {
      process.stdout.write(`${SHOW_CURSOR}${ALT_SCREEN_EXIT}`);
    }

    if (detachMsg) {
      console.log(`\n${detachMsg}\n`);
    }

    resolveExit();
  }

  const onExit = () => cleanupTerminal();
  const onSigint = () => {
    cleanupTerminal(`Detached from ${resolvedRunDir}. Re-attach anytime with: ira attach ${resolvedRunDir}`);
    if (allowProcessExit) process.exit(0);
  };
  const onSigterm = () => {
    cleanupTerminal();
    if (allowProcessExit) process.exit(0);
  };

  process.on('exit', onExit);
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);

  const onKeypress = (_str: string, key: readline.Key) => {
    if (!key || isCleanedUp) return;

    if (key.name === 'q' || key.name === 'escape' || (key.ctrl && key.name === 'c')) {
      let pid = 0;
      try {
        if (cachedTelemetry?.pid) {
          pid = cachedTelemetry.pid;
        } else if (fs.existsSync(telemetryPath)) {
          const tele = JSON.parse(fs.readFileSync(telemetryPath, 'utf-8'));
          pid = tele.pid;
        }
      } catch {}

      cleanupTerminal(
        `Detached from ${path.basename(resolvedRunDir)}. Run continues in background${pid ? ` (PID ${pid})` : ''}.\nRe-attach anytime with:\n  ira attach ${resolvedRunDir}`
      );
      if (allowProcessExit) process.exit(0);
    } else if (key.name === 'k' && key.shift) {
      // Shift+K: Kill daemon
      try {
        if (fs.existsSync(telemetryPath)) {
          const tele = JSON.parse(fs.readFileSync(telemetryPath, 'utf-8'));
          if (tele.pid && tele.pid > 0) {
            process.kill(tele.pid, 'SIGTERM');
            tele.status = 'interrupted';
            atomicWriteJson(telemetryPath, tele);
            if (fs.existsSync(statePath)) {
              try {
                const st = JSON.parse(fs.readFileSync(statePath, 'utf-8'));
                st.status = 'interrupted';
                atomicWriteJson(statePath, st);
              } catch {}
            }
          }
        }
      } catch {}
      render();
    } else if (key.name === 'up' || key.name === 'k') {
      selectedIndex = Math.max(0, selectedIndex - 1);
      render();
    } else if (key.name === 'down' || key.name === 'j') {
      const maxIdx = Math.max(0, (cachedTelemetry?.steps?.length || 1) - 1);
      selectedIndex = Math.min(maxIdx, selectedIndex + 1);
      render();
    } else if (key.name === 'o') {
      viewMode = viewMode === 'inspector' ? 'preview' : 'inspector';
      render();
    }
  };

  if (process.stdin.isTTY) {
    readline.emitKeypressEvents(process.stdin);
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on('keypress', onKeypress);
  }

  function render() {
    if (isCleanedUp) return;

    const cols = process.stdout.columns || 100;
    const height = process.stdout.rows || 32;
    const safeWidth = Math.max(60, cols - 2);
    const width = safeWidth;

    let telemetry: RunTelemetry;
    try {
      const teleStat = fs.statSync(telemetryPath, { throwIfNoEntry: false });
      if (teleStat) {
        if (!cachedTelemetry || teleStat.mtimeMs !== cachedTeleMtime || teleStat.size !== cachedTeleSize) {
          cachedTelemetry = JSON.parse(fs.readFileSync(telemetryPath, 'utf-8'));
          cachedTeleMtime = teleStat.mtimeMs;
          cachedTeleSize = teleStat.size;
        }
        telemetry = { ...cachedTelemetry! };
      } else {
        telemetry = defaultRunTelemetry(resolvedRunDir);
      }
    } catch {
      telemetry = cachedTelemetry ? { ...cachedTelemetry } : defaultRunTelemetry(resolvedRunDir);
    }

    // Stale PID reconciliation (in-memory only; does NOT write to disk)
    let isAlive = false;
    if (telemetry.pid && telemetry.pid > 0) {
      if (isPidDead(telemetry.pid)) {
        isAlive = false;
        if (telemetry.status === 'running') {
          telemetry.status = 'interrupted';
        }
      } else {
        isAlive = true;
      }
    }

    const steps = telemetry.steps || [];
    if (selectedIndex >= steps.length) {
      selectedIndex = Math.max(0, steps.length - 1);
    }

    const buf: string[] = [];

    // --- TOP HEADER ---
    const runId = path.basename(resolvedRunDir);
    let statusBadge = `${COLOR_BOLD}${COLOR_YELLOW}● RUNNING${COLOR_RESET}`;
    if (telemetry.status === 'completed') {
      statusBadge = `${COLOR_BOLD}${COLOR_GREEN}✓ COMPLETED${COLOR_RESET}`;
    } else if (telemetry.status === 'interrupted') {
      statusBadge = `${COLOR_BOLD}${COLOR_RED}⚠ INTERRUPTED${COLOR_RESET}`;
    } else if (telemetry.status === 'failed') {
      statusBadge = `${COLOR_BOLD}${COLOR_RED}✗ FAILED${COLOR_RESET}`;
    }

    const pidText = telemetry.pid ? `${COLOR_DIM}(PID ${telemetry.pid})${COLOR_RESET}` : '';
    const elapsedText = formatDuration(telemetry.elapsedMs);
    const maxTimeText = formatDuration(telemetry.maxTimeMs);
    const tokRate = telemetry.aggregateTokens?.avgTokPerSec ? `${telemetry.aggregateTokens.avgTokPerSec} tok/s` : '--';

    const yoloBadge = telemetry.yolo ? ` ${COLOR_BOLD}${COLOR_MAGENTA}[⚡ YOLO: HIGH THINKING]${COLOR_RESET}` : '';
    buf.push(truncatePad(`${COLOR_BOLD}${COLOR_CYAN}IRA ORCHESTRATOR${COLOR_RESET} ─ ${COLOR_BOLD}${runId}${COLOR_RESET} [${statusBadge} ${pidText}]${yoloBadge}`, width));
    buf.push(truncatePad(`${COLOR_DIM}Objective:${COLOR_RESET} ${telemetry.objective}`, width));
    buf.push(
      truncatePad(
        `${COLOR_DIM}Progress:${COLOR_RESET} Wave ${telemetry.currentWave}/${telemetry.maxWaves}  ` +
        `${COLOR_DIM}Elapsed:${COLOR_RESET} ${elapsedText} / ${maxTimeText}  ` +
        `${COLOR_DIM}Velocity:${COLOR_RESET} ${COLOR_BOLD}${tokRate}${COLOR_RESET}`,
        width
      )
    );
    buf.push('─'.repeat(width));

    // Compute GPU vs Tool IO split & totals
    const totalIn = formatTokens(telemetry.aggregateTokens?.input || 0);
    const totalOut = formatTokens(telemetry.aggregateTokens?.output || 0);
    const thinkPct = Math.round((telemetry.aggregateTokens?.avgThinkRatio || 0) * 100);

    let totalToolMs = 0;
    let totalLlmMs = 0;
    for (const s of steps) {
      totalToolMs += s.toolIoMs || 0;
      totalLlmMs += s.llmComputeMs || 0;
    }
    const totalComputeTime = totalToolMs + totalLlmMs;
    const gpuPct = totalComputeTime > 0 ? Math.round((totalLlmMs / totalComputeTime) * 100) : 50;
    const ioPct = 100 - gpuPct;

    const midTopRow = 5;

    if (width < 95) {
      // --- COMPACT SINGLE-COLUMN LAYOUT (< 95 columns) ---
      buf.push(truncatePad(`${COLOR_BOLD}STEP PIPELINE${COLOR_RESET} ${COLOR_DIM}(${steps.length} steps)${COLOR_RESET}`, width));

      if (steps.length === 0) {
        buf.push(truncatePad(`${COLOR_DIM}  (Initializing steps...)${COLOR_RESET}`, width));
      } else {
        const compactMaxSteps = Math.max(3, Math.min(5, Math.floor((height - midTopRow) * 0.25)));
        const startIdx = Math.max(0, Math.min(selectedIndex - Math.floor(compactMaxSteps / 2), steps.length - compactMaxSteps));
        const endIdx = Math.min(steps.length, startIdx + compactMaxSteps);

        for (let i = startIdx; i < endIdx; i++) {
          const step = steps[i];
          const isSelected = i === selectedIndex;

          let icon = `${COLOR_DIM}○${COLOR_RESET}`;
          if (step.status === 'completed') icon = `${COLOR_GREEN}✓${COLOR_RESET}`;
          else if (step.status === 'running') icon = `${COLOR_YELLOW}●${COLOR_RESET}`;
          else if (step.status === 'failed' || step.status === 'timeout') icon = `${COLOR_RED}✗${COLOR_RESET}`;

          const dur = step.durationMs ? `${(step.durationMs / 1000).toFixed(0)}s` : '--';
          const inTok = formatTokens(step.tokens?.initialInput || 0);
          const outTok = formatTokens(step.tokens?.output || 0);
          const lineContent = `${icon} ${step.stepId}: ${step.title} ${COLOR_DIM}${dur} (${inTok}/${outTok})${COLOR_RESET}`;

          if (isSelected) {
            buf.push(`${COLOR_INVERT}${truncatePad(lineContent, width)}${COLOR_RESET}`);
          } else {
            buf.push(truncatePad(lineContent, width));
          }
        }
      }

      buf.push('─'.repeat(width));
      buf.push(
        truncatePad(
          `${COLOR_BOLD}TELEMETRY:${COLOR_RESET} ${totalIn} in / ${totalOut} out  ` +
          `| ${COLOR_GREEN}GPU ${gpuPct}%${COLOR_RESET}/${COLOR_BLUE}IO ${ioPct}%${COLOR_RESET}  ` +
          `| Think: ${thinkPct}%`,
          width
        )
      );

      const topTools = Object.entries(telemetry.aggregateTools || {})
        .sort((a, b) => b[1].count - a[1].count)
        .slice(0, 2);
      if (topTools.length > 0) {
        const toolStr = topTools
          .map(([name, info]) => `${name}: ${info.count} (${(info.totalMs / 1000).toFixed(1)}s)`)
          .join(', ');
        buf.push(truncatePad(`${COLOR_DIM}Tools:${COLOR_RESET} ${toolStr}`, width));
      }
    } else {
      // --- STANDARD TWO-COLUMN SPLIT (>= 95 columns) ---
      const midHeight = Math.max(8, Math.floor((height - midTopRow) * 0.45));
      const leftWidth = Math.floor(width * 0.48);
      const rightWidth = width - leftWidth - 1;

      const leftLines: string[] = [];
      leftLines.push(`${COLOR_BOLD}STEP PIPELINE${COLOR_RESET} ${COLOR_DIM}(${steps.length} steps)${COLOR_RESET}`);

      if (steps.length === 0) {
        leftLines.push(`${COLOR_DIM}  (Initializing steps...)${COLOR_RESET}`);
      } else {
        const visibleCount = midHeight - 2;
        const startIdx = Math.max(0, Math.min(selectedIndex - Math.floor(visibleCount / 2), steps.length - visibleCount));
        const endIdx = Math.min(steps.length, startIdx + visibleCount);

        for (let i = startIdx; i < endIdx; i++) {
          const step = steps[i];
          const isSelected = i === selectedIndex;

          let icon = `${COLOR_DIM}○${COLOR_RESET}`;
          if (step.status === 'completed') icon = `${COLOR_GREEN}✓${COLOR_RESET}`;
          else if (step.status === 'running') icon = `${COLOR_YELLOW}●${COLOR_RESET}`;
          else if (step.status === 'failed' || step.status === 'timeout') icon = `${COLOR_RED}✗${COLOR_RESET}`;

          let effortBadge = `${COLOR_DIM}[med]${COLOR_RESET}`;
          if (step.effort === 'low') effortBadge = `${COLOR_CYAN}[low]${COLOR_RESET}`;
          else if (step.effort === 'high') effortBadge = `${COLOR_MAGENTA}[high]${COLOR_RESET}`;

          const dur = step.durationMs ? `${(step.durationMs / 1000).toFixed(0)}s` : '--';
          const inTok = formatTokens(step.tokens?.initialInput || 0);
          const outTok = formatTokens(step.tokens?.output || 0);

          const label = `${step.stepId}: ${step.title}`;
          const truncatedLabel = truncatePad(label, Math.max(10, leftWidth - 24), false);
          const lineContent = `${icon} ${effortBadge} ${truncatedLabel} ${COLOR_DIM}${dur} (${inTok}/${outTok})${COLOR_RESET}`;

          if (isSelected) {
            leftLines.push(`${COLOR_INVERT}${truncatePad(lineContent, leftWidth - 1, true)}${COLOR_RESET}`);
          } else {
            leftLines.push(truncatePad(lineContent, leftWidth - 1, true));
          }
        }
      }

      // Right Pane: Telemetry & Insights
      const rightLines: string[] = [];
      rightLines.push(`${COLOR_BOLD}TELEMETRY & INSIGHTS${COLOR_RESET}`);
      rightLines.push(
        `${COLOR_DIM}Tokens In/Out:${COLOR_RESET} ${totalIn} in / ${totalOut} out  ` +
        `${COLOR_DIM}Avg Think Ratio:${COLOR_RESET} ${thinkPct}%`
      );
      rightLines.push(
        `${COLOR_DIM}Compute Split:${COLOR_RESET} ${COLOR_GREEN}GPU ${gpuPct}%${COLOR_RESET} / ${COLOR_BLUE}Tool I/O ${ioPct}%${COLOR_RESET}`
      );

      // Tool usage table
      rightLines.push(`${COLOR_DIM}Tool Execution:${COLOR_RESET}`);
      const toolEntries = Object.entries(telemetry.aggregateTools || {}).sort((a, b) => b[1].count - a[1].count);
      if (toolEntries.length === 0) {
        rightLines.push(`  ${COLOR_DIM}(No tool calls executed yet)${COLOR_RESET}`);
      } else {
        for (const [toolName, info] of toolEntries.slice(0, 3)) {
          const secs = (info.totalMs / 1000).toFixed(1);
          rightLines.push(`  • ${COLOR_BOLD}${toolName}${COLOR_RESET}: ${info.count} calls (${secs}s total)`);
        }
      }

      // Merge Left & Right lines
      const maxMidLines = Math.max(leftLines.length, rightLines.length, midHeight - 1);
      for (let i = 0; i < maxMidLines; i++) {
        const l = truncatePad(leftLines[i] || '', leftWidth, true);
        const r = truncatePad(rightLines[i] || '', rightWidth, false);
        buf.push(`${l}│${r}`);
      }
    }

    buf.push('─'.repeat(width));

    // --- BOTTOM PANE: INSPECTOR OR OUTPUT PREVIEW ---
    const bottomHeight = height - buf.length - 2;
    const selectedStep = steps[selectedIndex];

    if (viewMode === 'preview') {
      buf.push(`${COLOR_BOLD}DELIVERABLE PREVIEW (output.md)${COLOR_RESET} ${COLOR_DIM}[Press 'o' to view Step Inspector]${COLOR_RESET}`);
      try {
        const outStat = fs.statSync(outputPath, { throwIfNoEntry: false });
        if (outStat) {
          if (outStat.mtimeMs !== cachedOutMtime || outStat.size !== cachedOutSize) {
            const docContent = fs.readFileSync(outputPath, 'utf-8');
            cachedOutputLines = docContent ? docContent.split('\n') : ['(No output.md content written yet)'];
            cachedOutMtime = outStat.mtimeMs;
            cachedOutSize = outStat.size;
          }
        } else {
          cachedOutputLines = ['(No output.md content written yet)'];
          cachedOutMtime = 0;
          cachedOutSize = 0;
        }
      } catch {}

      for (let i = 0; i < Math.max(1, bottomHeight - 1); i++) {
        const line = cachedOutputLines[i] || '';
        buf.push(truncatePad(line, width, false));
      }
    } else {
      if (!selectedStep) {
        buf.push(`${COLOR_BOLD}STEP INSPECTOR${COLOR_RESET} ─ ${COLOR_DIM}(Select a step above to inspect)${COLOR_RESET}`);
        for (let i = 0; i < Math.max(1, bottomHeight - 1); i++) {
          buf.push('');
        }
      } else {
        const stepHeader = `${COLOR_BOLD}STEP: ${selectedStep.stepId} (${selectedStep.role})${COLOR_RESET} ─ ${selectedStep.title} [Status: ${selectedStep.status}]`;
        buf.push(truncatePad(stepHeader, width));

        const ttft = selectedStep.timeToFirstTokenMs ? `${selectedStep.timeToFirstTokenMs}ms` : '--';
        const tokSec = selectedStep.tokens?.tokPerSec ? `${selectedStep.tokens.tokPerSec}` : '--';
        const thinkR = Math.round((selectedStep.tokens?.thinkRatio || 0) * 100);
        const act = selectedStep.currentActivity || 'idle';

        buf.push(
          `${COLOR_DIM}Turns:${COLOR_RESET} ${selectedStep.turns || 1}  ` +
          `${COLOR_DIM}TTFT:${COLOR_RESET} ${ttft}  ` +
          `${COLOR_DIM}Speed:${COLOR_RESET} ${tokSec} tok/s  ` +
          `${COLOR_DIM}Think Ratio:${COLOR_RESET} ${thinkR}%  ` +
          `${COLOR_DIM}Activity:${COLOR_RESET} ${COLOR_YELLOW}${act}${COLOR_RESET}`
        );

        const recentCalls = selectedStep.toolCalls || [];
        if (recentCalls.length === 0) {
          buf.push(`${COLOR_DIM}No external tool calls recorded for this step.${COLOR_RESET}`);
        } else {
          buf.push(`${COLOR_DIM}Recent Tool Calls (${recentCalls.length}):${COLOR_RESET}`);
          for (const tc of recentCalls.slice(-Math.max(1, bottomHeight - 4))) {
            const tcDur = (tc.durationMs / 1000).toFixed(2);
            buf.push(`  ↳ ${COLOR_CYAN}${tc.tool}${COLOR_RESET}: "${truncatePad(tc.argPreview, width - 35)}" ${COLOR_DIM}(${tcDur}s)${COLOR_RESET}`);
          }
        }
      }
    }

    // --- FOOTER ---
    const footer =
      width < 95
        ? `${COLOR_INVERT} [q] Detach ${COLOR_RESET} ${COLOR_INVERT} [Shift+K] Stop ${COLOR_RESET} ${COLOR_INVERT} [↑/↓] Step ${COLOR_RESET} ${COLOR_INVERT} [o] Doc ${COLOR_RESET}`
        : `${COLOR_INVERT} [q/Esc] Detach (Keep Running) ${COLOR_RESET} ` +
          `${COLOR_INVERT} [Shift+K] Stop Run ${COLOR_RESET} ` +
          `${COLOR_INVERT} [↑/↓] Select Step ${COLOR_RESET} ` +
          `${COLOR_INVERT} [o] Toggle Doc Preview ${COLOR_RESET}`;
    buf.push(truncatePad(footer, width));

    // Write buffer in single draw call, clearing remainder of screen to avoid ghost lines
    if (process.stdout.isTTY) {
      const screenOutput =
        `${ESC}[H` +
        buf.slice(0, height).map((l) => truncatePad(l, safeWidth, false) + `${ESC}[K`).join('\r\n') +
        `${ESC}[J`;
      process.stdout.write(screenOutput);
    }

    // Auto-exit if completed or failed and requested
    if (exitOnComplete && (telemetry.status === 'completed' || telemetry.status === 'failed')) {
      const exitMsg = telemetry.status === 'completed'
        ? `Run ${path.basename(resolvedRunDir)} completed successfully.`
        : `Run ${path.basename(resolvedRunDir)} failed.`;
      cleanupTerminal(exitMsg);
      if (allowProcessExit) process.exit(0);
    }
  }

  // Initial draw & 250ms polling loop
  render();
  if (!isCleanedUp) {
    pollTimer = setInterval(render, 250);
  }

  return exitPromise;
}
