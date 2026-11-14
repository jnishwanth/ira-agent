import { spawn, type ChildProcess } from 'node:child_process';
import readline from 'node:readline';
import {
  type PiRunOptions,
  type PiOutput,
  type ToolCallRecord,
  FatalModelServerError,
  WorkerTimeoutError,
} from './types.js';
import { buildPiCommand } from './sandbox.js';

// Global registry of active child processes for process group cleanup
const activeProcesses = new Set<ChildProcess>();

const ANSI_REGEX = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;

export function stripAnsi(str: string): string {
  return str.replace(ANSI_REGEX, '');
}

export function extractToolResultText(payload: any): string {
  if (payload === undefined || payload === null) return '';
  if (typeof payload === 'string') return stripAnsi(payload).trim();

  // Case: { content: [{ type: 'text', text: '...' }] } or array of content blocks
  if (Array.isArray(payload.content)) {
    const texts: string[] = [];
    for (const block of payload.content) {
      if (typeof block === 'string') {
        texts.push(block);
      } else if (block && typeof block.text === 'string') {
        texts.push(block.text);
      } else if (block && block.type === 'text' && typeof block.value === 'string') {
        texts.push(block.value);
      }
    }
    if (texts.length > 0) return stripAnsi(texts.join('\n')).trim();
  }

  if (typeof payload.content === 'string') {
    return stripAnsi(payload.content).trim();
  }

  // Case: message_end where event.message.role === 'toolResult' | 'tool'
  if (payload.role === 'toolResult' || payload.role === 'tool') {
    if (Array.isArray(payload.content)) {
      return extractToolResultText({ content: payload.content });
    }
    if (typeof payload.content === 'string') {
      return stripAnsi(payload.content).trim();
    }
  }

  // Case: Process/bash output object { stdout, stderr }
  if (typeof payload.stdout === 'string') {
    let out = payload.stdout;
    if (typeof payload.stderr === 'string' && payload.stderr.trim()) {
      out += `\nSTDERR:\n${payload.stderr}`;
    }
    return stripAnsi(out).trim();
  }

  if (typeof payload.text === 'string') {
    return stripAnsi(payload.text).trim();
  }

  try {
    return stripAnsi(JSON.stringify(payload, null, 2)).trim();
  } catch {
    return stripAnsi(String(payload)).trim();
  }
}

export function killProcessGroup(pid: number, signal: NodeJS.Signals = 'SIGKILL'): void {
  try {
    process.kill(-pid, signal);
  } catch (err: any) {
    if (err.code !== 'ESRCH') {
      try {
        process.kill(pid, signal);
      } catch {
        // Process might already be dead
      }
    }
  }
}

export function killAllActivePiProcesses(signal: NodeJS.Signals = 'SIGKILL'): void {
  for (const child of activeProcesses) {
    if (child.pid && !child.killed) {
      killProcessGroup(child.pid, signal);
    }
  }
  activeProcesses.clear();
}

// Clean up child processes on unexpected parent exit
process.once('exit', () => {
  killAllActivePiProcesses('SIGKILL');
});

interface AssistantMessage {
  id?: string;
  role: string;
  content: Array<{
    type: string;
    text?: string;
    thinking?: string;
    name?: string;
    arguments?: any;
    [key: string]: any;
  }>;
  usage?: {
    input?: number;
    output?: number;
    reasoning?: number;
    totalTokens?: number;
  };
}

function formatArgPreview(toolName: string, args: any): string {
  if (!args) return '';
  if (toolName === 'web_search') {
    if (Array.isArray(args.queries)) return args.queries.join(', ');
    if (typeof args.query === 'string') return args.query;
  }
  if (toolName === 'web_fetch') {
    if (Array.isArray(args.urls)) return args.urls.join(', ');
    if (typeof args.url === 'string') return args.url;
  }
  if (toolName === 'read') {
    return args.path ? String(args.path) : '';
  }
  if (toolName === 'bash') {
    return args.command ? String(args.command).slice(0, 80) : '';
  }
  try {
    return JSON.stringify(args).slice(0, 80);
  } catch {
    return '';
  }
}

export function extractAssistantMarkdown(messages: AssistantMessage[]): string {
  let text = '';
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (Array.isArray(msg.content)) {
      const textBlocks = msg.content
        .filter((block) => block.type === 'text' && typeof block.text === 'string')
        .map((block) => block.text as string);

      if (textBlocks.length > 0) {
        text = textBlocks.join('\n\n');
        break;
      }
    }
  }
  return text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
}

export async function runPi(options: PiRunOptions): Promise<PiOutput> {
  const {
    prompt,
    thinking = 'medium',
    tools,
    timeoutMs = 600_000,
    seatbeltPath,
    useSandbox = true,
    cwd,
    model,
    taskId = 'task',
    maxTurns,
    maxToolCalls,
    salvageThinking = 'high',
    onStatusUpdate,
    onTelemetryUpdate,
  } = options;

  const startTime = Date.now();
  const hasTools = Boolean(
    tools !== undefined &&
    (Array.isArray(tools) ? tools.length > 0 : String(tools).trim().length > 0)
  );

  const args: string[] = ['--mode', 'json', '--no-session', '-p'];

  if (thinking) {
    args.push('--thinking', thinking);
  }

  if (tools !== undefined) {
    if (Array.isArray(tools)) {
      args.push('--tools', tools.join(','));
    } else {
      args.push('--tools', tools);
    }
  }

  if (model) {
    args.push('--model', model);
  }

  const { command, args: spawnArgs } = buildPiCommand(args, seatbeltPath, useSandbox);

  return new Promise<PiOutput>((resolve, reject) => {
    let settled = false;
    let timer: NodeJS.Timeout | null = null;
    let softTimeoutTimer: NodeJS.Timeout | null = null;
    let softTimeoutTriggered = false;
    let loopBroken = false;
    let loopBreakReason = '';
    let stderrBuffer = '';

    const assistantMessages: AssistantMessage[] = [];
    const queriesExecuted = new Set<string>();
    const urlsFetched = new Set<string>();
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let totalReasoningTokens = 0;
    let initialInputTokens = 0;
    let peakInputTokens = 0;
    let lastReportedStatus: string | null = null;
    const countedMessageIds = new Set<string>();

    let timeToFirstTokenMs: number | undefined;
    let toolIoMs = 0;
    const toolCalls: ToolCallRecord[] = [];
    const toolCounts: Record<string, { count: number; totalMs: number }> = {};
    const activeToolStarts = new Map<string, { tool: string; argPreview: string; start: number }>();

    // Captured tool result excerpts for salvage synthesis pass
    interface CapturedToolExcerpt {
      tool: string;
      argPreview: string;
      text: string;
      callId?: string;
    }
    const capturedExcerpts: CapturedToolExcerpt[] = [];
    const seenExcerptCallIds = new Set<string>();
    let totalExcerptChars = 0;

    function saveToolExcerpt(toolName: string, argPreview: string, rawResult: any, callId?: string) {
      if (callId && seenExcerptCallIds.has(callId)) {
        return;
      }
      const text = extractToolResultText(rawResult);
      if (!text) return;

      if (callId) {
        seenExcerptCallIds.add(callId);
      }

      const cappedText = text.slice(0, 2000);
      const remainingBudget = Math.max(0, 25000 - totalExcerptChars);
      if (remainingBudget > 0) {
        const finalSlice = cappedText.slice(0, remainingBudget);
        capturedExcerpts.push({
          tool: toolName,
          argPreview,
          text: finalSlice,
          callId,
        });
        totalExcerptChars += finalSlice.length;
      }
    }

    function emitLiveTelemetry(activityOverride?: string) {
      const elapsed = Date.now() - startTime;
      const currentToolIo = toolIoMs;
      const currentLlm = Math.max(1, elapsed - currentToolIo);
      const partialText = extractAssistantMarkdown(assistantMessages);
      const visibleOutputEst = Math.ceil(partialText.length / 4);
      const thinkRatio =
        totalOutputTokens > 0
          ? Math.max(0, Math.min(1, (totalOutputTokens - visibleOutputEst) / totalOutputTokens))
          : 0;
      const tokPerSec =
        totalOutputTokens > 0 && currentLlm > 0
          ? Math.round((totalOutputTokens / (currentLlm / 1000)) * 10) / 10
          : 0;

      onTelemetryUpdate?.({
        durationMs: elapsed,
        llmComputeMs: currentLlm,
        toolIoMs: currentToolIo,
        timeToFirstTokenMs,
        turns: Math.max(1, assistantMessages.length),
        tokens: {
          initialInput: initialInputTokens,
          peakInput: peakInputTokens,
          cumulativeInput: totalInputTokens,
          output: totalOutputTokens,
          visibleOutputEst,
          thinkRatio: Math.round(thinkRatio * 100) / 100,
          tokPerSec,
        },
        toolCalls: [...toolCalls],
        toolCounts: { ...toolCounts },
        ...(activityOverride ? { currentActivity: activityOverride } : {}),
      });
    }

    const child = spawn(command, spawnArgs, {
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
      cwd: cwd || process.cwd(),
    });

    activeProcesses.add(child);

    function cleanup() {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (softTimeoutTimer) {
        clearTimeout(softTimeoutTimer);
        softTimeoutTimer = null;
      }
      activeProcesses.delete(child);
    }

    function checkLoopBreakConditions(source: string) {
      if (!hasTools || settled || loopBroken) return;
      // Safeguard 1: Never trigger loop break while a tool is in flight!
      if (activeToolStarts.size > 0) return;

      const turns = assistantMessages.length;
      const toolCount = toolCalls.length;
      const currentText = extractAssistantMarkdown(assistantMessages);

      // If the model already produced a substantial markdown report (>= 200 chars), let it finish naturally
      if (currentText.length >= 200) {
        return;
      }

      let shouldBreak = false;
      let reason = '';

      if (maxToolCalls !== undefined && toolCount >= maxToolCalls) {
        shouldBreak = true;
        reason = `max-tool-calls-exceeded (${toolCount}/${maxToolCalls})`;
      } else if (maxTurns !== undefined && turns >= maxTurns) {
        shouldBreak = true;
        reason = `max-turns-exceeded (${turns}/${maxTurns})`;
      } else if (softTimeoutTriggered) {
        shouldBreak = true;
        reason = `soft-timeout (${Math.round((Date.now() - startTime) / 1000)}s elapsed)`;
      }

      if (shouldBreak) {
        loopBroken = true;
        loopBreakReason = reason;
        onStatusUpdate?.(taskId, 'salvage-synthesis');
        emitLiveTelemetry(`Loop breaker [${reason}] -> killing tool loop for salvage synthesis`);
        if (child.pid && !child.killed) {
          killProcessGroup(child.pid, 'SIGKILL');
        }
      }
    }

    const softTimeoutMs = (hasTools && timeoutMs > 0) ? Math.floor(timeoutMs * 0.72) : 0;
    if (softTimeoutMs > 0) {
      softTimeoutTimer = setTimeout(() => {
        if (!settled && !loopBroken && hasTools) {
          softTimeoutTriggered = true;
          if (activeToolStarts.size === 0) {
            checkLoopBreakConditions('soft-timeout');
          }
        }
      }, softTimeoutMs);
    }

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          cleanup();
          if (child.pid) {
            killProcessGroup(child.pid, 'SIGKILL');
          }

          const elapsed = timeoutMs;
          const currentLlm = Math.max(1, elapsed - toolIoMs);
          const partialText = extractAssistantMarkdown(assistantMessages);
          const visibleOutputEst = Math.ceil(partialText.length / 4);
          const thinkRatio =
            totalOutputTokens > 0
              ? Math.max(0, Math.min(1, (totalOutputTokens - visibleOutputEst) / totalOutputTokens))
              : 0;
          const tokPerSec =
            totalOutputTokens > 0 && currentLlm > 0
              ? Math.round((totalOutputTokens / (currentLlm / 1000)) * 10) / 10
              : 0;

          const partialOutput: PiOutput = {
            text: partialText,
            queriesExecuted: Array.from(queriesExecuted),
            urlsFetched: Array.from(urlsFetched),
            tokens: {
              input: totalInputTokens,
              output: totalOutputTokens,
            },
            durationMs: elapsed,
            llmComputeMs: currentLlm,
            toolIoMs,
            timeToFirstTokenMs: timeToFirstTokenMs || elapsed,
            turns: Math.max(1, assistantMessages.length),
            visibleOutputEst,
            thinkRatio: Math.round(thinkRatio * 100) / 100,
            tokPerSec,
            toolCalls: [...toolCalls],
            toolCounts: { ...toolCounts },
          };

          reject(new WorkerTimeoutError(`Worker ${taskId} timed out after ${timeoutMs}ms`, partialOutput));
        }
      }, timeoutMs);
    }

    // Feed prompt via stdin and close stdin stream
    if (child.stdin) {
      child.stdin.on('error', () => {
        // Ignore EPIPE if child exited early
      });
      child.stdin.write(prompt);
      child.stdin.end();
    }

    child.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString();
      stderrBuffer += text;

      // Fail-fast on Splash/local server daemon issues
      if (
        /ECONNREFUSED|fetch failed|Failed to connect|Splash server error|502 Bad Gateway|503 Service Unavailable/i.test(
          text
        )
      ) {
        if (!settled) {
          settled = true;
          cleanup();
          if (child.pid) {
            killProcessGroup(child.pid, 'SIGKILL');
          }
          reject(new FatalModelServerError(`Splash model daemon connection failed: ${text.trim()}`));
        }
      }
    });

    function markFirstToken() {
      if (timeToFirstTokenMs === undefined) {
        timeToFirstTokenMs = Date.now() - startTime;
        onTelemetryUpdate?.({ timeToFirstTokenMs });
      }
    }

    function recordToolStart(toolName: string, toolArgs: any, callId?: string) {
      markFirstToken();

      const argPreview = formatArgPreview(toolName, toolArgs);
      const key = callId || `${toolName}-${Date.now()}`;
      activeToolStarts.set(key, { tool: toolName, argPreview, start: Date.now() });

      if (toolName === 'web_search') {
        if (toolArgs?.queries && Array.isArray(toolArgs.queries)) {
          for (const q of toolArgs.queries) {
            if (typeof q === 'string' && q.trim()) queriesExecuted.add(q.trim());
          }
        } else if (typeof toolArgs?.query === 'string' && toolArgs.query.trim()) {
          queriesExecuted.add(toolArgs.query.trim());
        }
      } else if (toolName === 'web_fetch') {
        if (toolArgs?.urls && Array.isArray(toolArgs.urls)) {
          for (const u of toolArgs.urls) {
            if (typeof u === 'string' && u.trim()) urlsFetched.add(u.trim());
          }
        } else if (typeof toolArgs?.url === 'string' && toolArgs.url.trim()) {
          urlsFetched.add(toolArgs.url.trim());
        }
      }

      if (lastReportedStatus !== toolName) {
        lastReportedStatus = toolName;
        onStatusUpdate?.(taskId, toolName);
      }

      const activity = argPreview ? `${toolName}: ${argPreview.slice(0, 40)}` : toolName;
      emitLiveTelemetry(activity);
    }

    function recordToolEnd(toolName: string, callId?: string, durationMsOverride?: number, result?: any, isError?: boolean) {
      let duration = durationMsOverride;
      let argPrev = '';
      let startedAt = new Date().toISOString();

      if (callId && activeToolStarts.has(callId)) {
        const info = activeToolStarts.get(callId)!;
        activeToolStarts.delete(callId);
        argPrev = info.argPreview;
        startedAt = new Date(info.start).toISOString();
        if (duration === undefined) {
          duration = Date.now() - info.start;
        }
      } else if (activeToolStarts.size > 0) {
        // Find matching tool name
        for (const [k, info] of activeToolStarts.entries()) {
          if (info.tool === toolName) {
            activeToolStarts.delete(k);
            argPrev = info.argPreview;
            startedAt = new Date(info.start).toISOString();
            if (duration === undefined) {
              duration = Date.now() - info.start;
            }
            break;
          }
        }
      }

      const finalDuration = duration !== undefined ? duration : 0;
      toolIoMs += finalDuration;

      let outputBytes = 0;
      if (result !== undefined) {
        try {
          outputBytes = Buffer.byteLength(typeof result === 'string' ? result : JSON.stringify(result));
        } catch {
          outputBytes = 0;
        }
      }

      toolCalls.push({
        tool: toolName,
        argPreview: argPrev,
        startedAt,
        durationMs: finalDuration,
        outputBytes,
        isError: Boolean(isError),
      });

      if (!toolCounts[toolName]) {
        toolCounts[toolName] = { count: 0, totalMs: 0 };
      }
      toolCounts[toolName].count += 1;
      toolCounts[toolName].totalMs += finalDuration;

      // Capture tool result excerpt
      saveToolExcerpt(toolName, argPrev, result, callId);

      emitLiveTelemetry('thinking');

      // Safeguard 1: Trigger loop break check on tool_execution_end once active in-flight tool count is 0
      if (activeToolStarts.size === 0) {
        checkLoopBreakConditions('tool_execution_end');
      }
    }

    if (child.stdout) {
      const rl = readline.createInterface({
        input: child.stdout,
        crlfDelay: Infinity,
      });

      rl.on('line', (line: string) => {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith('{')) {
          return;
        }

        try {
          const event = JSON.parse(trimmed);

          if (event.type === 'message_update' || event.type === 'message_start') {
            if (event.message?.role === 'assistant' || event.assistantMessageEvent) {
              markFirstToken();
            }
          }

          // Track tool execution events
          if (event.type === 'tool_execution_start') {
            recordToolStart(event.toolName, event.args, event.toolCallId);
          } else if (event.type === 'tool_execution_end') {
            recordToolEnd(event.toolName, event.toolCallId, event.durationMs, event.result, event.isError);
          }

          // Track turn end / agent end
          if (event.type === 'turn_end' || event.type === 'agent_end') {
            if (activeToolStarts.size === 0) {
              checkLoopBreakConditions(event.type);
            }
          }

          // Track full assistant message boundaries (prevent token double-counting across message_end and turn_end)
          if (event.type === 'message_end' && event.message) {
            const msg = event.message as AssistantMessage;

            // Capture standalone toolResult messages if any
            if ((msg.role as string) === 'toolResult' || (msg.role as string) === 'tool') {
              const callId = (msg as any).toolCallId || msg.id;
              saveToolExcerpt((msg as any).toolName || 'tool', '', msg, callId);
            }

            if (msg.role === 'assistant') {
              const msgId = msg.id || (msg as any).responseId || `msg-${assistantMessages.length}`;
              if (!countedMessageIds.has(msgId)) {
                countedMessageIds.add(msgId);
                assistantMessages.push(msg);

                if (msg.usage) {
                  if (typeof msg.usage.input === 'number') {
                    totalInputTokens += msg.usage.input;
                    if (initialInputTokens === 0) initialInputTokens = msg.usage.input;
                    if (msg.usage.input > peakInputTokens) peakInputTokens = msg.usage.input;
                  }
                  if (typeof msg.usage.output === 'number') {
                    totalOutputTokens += msg.usage.output;
                  }
                  if (typeof msg.usage.reasoning === 'number') {
                    totalReasoningTokens += msg.usage.reasoning;
                  }
                }

                // Also check tool calls and toolResult embedded in content blocks
                if (Array.isArray(msg.content)) {
                  for (const block of msg.content) {
                    if (block.type === 'toolCall' && block.name && !activeToolStarts.has(block.id || '')) {
                      recordToolStart(block.name, block.arguments, block.id);
                    } else if (block.type === 'toolResult') {
                      saveToolExcerpt(block.name || 'tool', '', block, block.toolCallId || block.id);
                    }
                  }
                }

                emitLiveTelemetry('generating');
              }
            }
          }
        } catch {
          // Ignore non-JSON diagnostic lines
        }
      });
    }

    child.on('error', (err: any) => {
      if (!settled) {
        settled = true;
        cleanup();
        reject(err);
      }
    });

    child.on('close', async (code: number | null) => {
      if (settled) return;
      settled = true;
      cleanup();

      const durationMs = Date.now() - startTime;
      const llmComputeMs = Math.max(1, durationMs - toolIoMs);

      // Check for connection failure in stderr
      if (
        code !== 0 &&
        /ECONNREFUSED|fetch failed|Failed to connect|Splash|502|503/i.test(stderrBuffer)
      ) {
        reject(new FatalModelServerError(`Splash model daemon connection failed: ${stderrBuffer.trim()}`));
        return;
      }

      // Extract ONLY the final assistant turn's markdown text
      const finalText = extractAssistantMarkdown(assistantMessages);

      // Check if Salvage Pass should trigger:
      // When tools are active, and either loop breaker triggered OR final text is missing/empty while tool evidence exists
      const shouldSalvage =
        hasTools &&
        (loopBroken || (finalText.length < 200 && (capturedExcerpts.length > 0 || toolCalls.length > 0)));

      if (shouldSalvage) {
        let evidenceText = '';
        if (capturedExcerpts.length > 0) {
          evidenceText = capturedExcerpts
            .map((ex, idx) => {
              const header = `### Finding ${idx + 1} [Tool: ${ex.tool}${ex.argPreview ? ` | ${ex.argPreview}` : ''}]`;
              return `${header}\n${ex.text}`;
            })
            .join('\n\n');
        } else if (queriesExecuted.size > 0 || urlsFetched.size > 0) {
          const parts: string[] = [];
          if (queriesExecuted.size > 0) {
            parts.push(`Search queries executed:\n${Array.from(queriesExecuted).map((q) => `- ${q}`).join('\n')}`);
          }
          if (urlsFetched.size > 0) {
            parts.push(`URLs fetched:\n${Array.from(urlsFetched).map((u) => `- ${u}`).join('\n')}`);
          }
          evidenceText = parts.join('\n\n');
        } else {
          evidenceText = 'Tools were executed but produced no textual output.';
        }

        // Safeguard 3: Preserve 100% of the worker's existing KV-cache prefix by directly appending
        const salvagePrompt = `${prompt}\n\n<investigation_evidence>\n${evidenceText}\n</investigation_evidence>\n\nCRITICAL SALVAGE MODE: Your tool-calling budget is complete and tools are now disabled. Using the <investigation_evidence> gathered above, write your complete, densely cited final Markdown report immediately.`;

        const elapsedSoFar = Date.now() - startTime;
        const remainingTimeoutMs = timeoutMs > 0 ? Math.max(120_000, timeoutMs - elapsedSoFar) : 0;

        try {
          onStatusUpdate?.(taskId, 'salvage-synthesis');
          emitLiveTelemetry('Starting --no-tools salvage synthesis pass');

          const salvageOutput = await runPi({
            prompt: salvagePrompt,
            thinking: salvageThinking || 'high',
            tools: [], // Empty tools array disables all tools and prevents nested salvage
            timeoutMs: remainingTimeoutMs,
            seatbeltPath: options.seatbeltPath,
            useSandbox: options.useSandbox,
            cwd: options.cwd,
            model: options.model,
            taskId: `${taskId}-salvage`,
            onStatusUpdate: (id, st) => {
              onStatusUpdate?.(taskId, 'salvage-synthesis');
            },
            onTelemetryUpdate: (partial) => {
              const combinedDuration = elapsedSoFar + (partial.durationMs || 0);
              const combinedToolIo = toolIoMs;
              const combinedLlm = Math.max(1, combinedDuration - combinedToolIo);
              const combinedOutputTokens = totalOutputTokens + (partial.tokens?.output || 0);
              const combinedInputTokens =
                totalInputTokens + (partial.tokens?.cumulativeInput || partial.tokens?.initialInput || 0);
              const visibleOutputEst = partial.tokens?.visibleOutputEst ?? 0;
              const thinkRatio =
                combinedOutputTokens > 0
                  ? Math.max(0, Math.min(1, (combinedOutputTokens - visibleOutputEst) / combinedOutputTokens))
                  : 0;
              const tokPerSec =
                combinedOutputTokens > 0 && combinedLlm > 0
                  ? Math.round((combinedOutputTokens / (combinedLlm / 1000)) * 10) / 10
                  : 0;

              onTelemetryUpdate?.({
                durationMs: combinedDuration,
                llmComputeMs: combinedLlm,
                toolIoMs: combinedToolIo,
                turns: assistantMessages.length + (partial.turns || 1),
                tokens: {
                  initialInput: initialInputTokens || (partial.tokens?.initialInput || 0),
                  peakInput: Math.max(peakInputTokens, partial.tokens?.peakInput || 0),
                  cumulativeInput: combinedInputTokens,
                  output: combinedOutputTokens,
                  visibleOutputEst,
                  thinkRatio: Math.round(thinkRatio * 100) / 100,
                  tokPerSec,
                },
                toolCalls: [...toolCalls],
                toolCounts: { ...toolCounts },
                currentActivity: 'salvage-synthesis',
              });
            },
          });

          const totalDurationMs = Date.now() - startTime;
          const totalLlmComputeMs = Math.max(1, totalDurationMs - toolIoMs);
          const combinedOutputTokens = totalOutputTokens + salvageOutput.tokens.output;
          const combinedInputTokens = totalInputTokens + salvageOutput.tokens.input;
          const visibleOutputEst = Math.ceil(salvageOutput.text.length / 4);
          const thinkRatio =
            combinedOutputTokens > 0
              ? Math.max(0, Math.min(1, (combinedOutputTokens - visibleOutputEst) / combinedOutputTokens))
              : 0;
          const tokPerSec =
            combinedOutputTokens > 0 && totalLlmComputeMs > 0
              ? Math.round((combinedOutputTokens / (totalLlmComputeMs / 1000)) * 10) / 10
              : 0;

          resolve({
            text: salvageOutput.text,
            queriesExecuted: Array.from(new Set([...queriesExecuted, ...salvageOutput.queriesExecuted])),
            urlsFetched: Array.from(new Set([...urlsFetched, ...salvageOutput.urlsFetched])),
            tokens: {
              input: combinedInputTokens,
              output: combinedOutputTokens,
            },
            durationMs: totalDurationMs,
            llmComputeMs: totalLlmComputeMs,
            toolIoMs,
            timeToFirstTokenMs: timeToFirstTokenMs || totalDurationMs,
            turns: assistantMessages.length + (salvageOutput.turns || 1),
            visibleOutputEst,
            thinkRatio: Math.round(thinkRatio * 100) / 100,
            tokPerSec,
            toolCalls,
            toolCounts,
          });
          return;
        } catch (salvageErr: any) {
          const elapsed = Date.now() - startTime;
          const partialText = extractAssistantMarkdown(assistantMessages);
          const partialOutput: PiOutput = {
            text: partialText || salvageErr?.partialOutput?.text || '',
            queriesExecuted: Array.from(queriesExecuted),
            urlsFetched: Array.from(urlsFetched),
            tokens: {
              input: totalInputTokens + (salvageErr?.partialOutput?.tokens?.input || 0),
              output: totalOutputTokens + (salvageErr?.partialOutput?.tokens?.output || 0),
            },
            durationMs: elapsed,
            llmComputeMs: Math.max(1, elapsed - toolIoMs),
            toolIoMs,
            timeToFirstTokenMs: timeToFirstTokenMs || elapsed,
            turns: assistantMessages.length,
            visibleOutputEst: Math.ceil((partialText?.length || 0) / 4),
            toolCalls,
            toolCounts,
          };
          reject(new WorkerTimeoutError(`Salvage pass failed: ${salvageErr?.message || 'timeout'}`, partialOutput));
          return;
        }
      }

      if (code !== 0 && !finalText) {
        reject(new Error(`pi process exited with code ${code}: ${stderrBuffer.trim()}`));
        return;
      }

      const visibleOutputEst = Math.ceil(finalText.length / 4);
      const thinkRatio =
        totalOutputTokens > 0
          ? Math.max(0, Math.min(1, (totalOutputTokens - visibleOutputEst) / totalOutputTokens))
          : 0;

      const tokPerSec =
        totalOutputTokens > 0 && llmComputeMs > 0
          ? Math.round((totalOutputTokens / (llmComputeMs / 1000)) * 10) / 10
          : 0;

      resolve({
        text: finalText,
        queriesExecuted: Array.from(queriesExecuted),
        urlsFetched: Array.from(urlsFetched),
        tokens: {
          input: totalInputTokens,
          output: totalOutputTokens,
        },
        durationMs,
        llmComputeMs,
        toolIoMs,
        timeToFirstTokenMs: timeToFirstTokenMs || durationMs,
        turns: Math.max(1, assistantMessages.length),
        visibleOutputEst,
        thinkRatio: Math.round(thinkRatio * 100) / 100,
        tokPerSec,
        toolCalls,
        toolCounts,
      });
    });
  });
}
