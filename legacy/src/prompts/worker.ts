import type { WorkerTask, Ledger } from '../types.js';
import { formatLedgerForPrompt } from './lead.js';

export interface WorkerPromptOptions {
  objective: string;
  task: WorkerTask;
  contextManifest: string;
  ledger: Ledger;
  allowBash?: boolean;
  scratchDir?: string;
  yolo?: boolean;
}

export function buildWorkerPrompt(options: WorkerPromptOptions): string {
  const {
    objective,
    task,
    contextManifest,
    ledger,
    allowBash = false,
    scratchDir,
    yolo = false,
  } = options;

  const formattedLedger = formatLedgerForPrompt(ledger, 60, 80);

  const yoloBashNote = yolo
    ? `  - MAX-ACCURACY / YOLO MODE: Actively use "bash" to create Python/Node scripts in your scratch workspace to empirically verify mathematical models, benchmark algorithms, run unit tests, or reproduce performance claims. Do not rely on assumptions when code execution can establish ground truth.\n`
    : '';

  const bashInstructions = allowBash
    ? `
- BASH & WRITE ACCESS ENABLED:
  - You have access to "bash", "write", and "edit" tools.
  - Your working directory and writable scratch space is: ${scratchDir || '.state/scratch'}
  - You may create scratch files, execute scripts, and run benchmarks inside the scratch workspace.
  - Writing outside the scratch workspace is blocked by the kernel sandbox.
  - CRITICAL: Use "write" and "edit" ONLY for temporary test scripts/data inside the scratch workspace. NEVER write your final report to a file — the orchestrator captures ONLY your final markdown text response.
${yoloBashNote}`
    : `
- READ-ONLY INVESTIGATION:
  - You have read-only tools: "web_search", "web_fetch", "read", "grep", "find", and "ls".
  - You cannot modify files on disk. Output all findings, benchmark results, and analysis directly in your markdown response.
`;

  const webFetchLimit = yolo ? 'at most 6–8 pages TOTAL across your entire task' : 'at most 4 pages TOTAL across your entire task';
  const lengthBudget = yolo
    ? '- Keep your final report UNDER 2,500 WORDS. Prioritize dense comparison tables, exact quotes/citations, empirical benchmark code/output, and concrete numerical metrics over prose padding or conversational filler.'
    : '- Keep your final report STRICTLY UNDER 1,000 WORDS. Prioritize dense comparison tables, exact quotes/citations, and concrete numerical metrics over prose padding or conversational filler.';

  return `<objective>
${objective}
</objective>

<context_index>
${contextManifest}
</context_index>

You are an Investigative Worker for IRA (Autonomous Parallel Wave Orchestrator).
You are dispatched to execute an independent research and analysis task in parallel with other workers.

<assigned_task>
ID: ${task.id}
Title: ${task.title}

Instructions:
${task.prompt}
</assigned_task>

<ledger>
${formattedLedger}
</ledger>

INSTRUCTIONS & TOOL-BUDGET RULES:
1. Tool Usage Discipline & Turn Budget:
   - TURN BUDGET (CRITICAL): You have a strict limit of at most ${yolo ? 5 : 3} tool-calling turns.
     - Turn 1–${yolo ? 3 : 2}: Gather information. Batch multiple "web_search", "web_fetch", or "read" calls together in the SAME turn whenever possible rather than calling tools one by one.
     - By Turn ${yolo ? 4 : 3}: Stop searching/fetching.
     - Final Turn: Write and output your complete, exhaustive markdown report. If you do not stop calling tools before your budget expires, your subprocess will be terminated.
   - For local context files: Check <context_index> first — it already lists exact file paths, line counts, and structural line numbers. Do NOT waste turns running "find", "ls", or exploratory "grep" on files already mapped in <context_index>.
   - Whole-File Read Rule: If a file in <context_index> is <= 800 lines (< 35KB), read the ENTIRE file in a single "read" call without offset/limit line ranges to minimize round-trip turns. Only use "grep" or line-range "read" (offset/limit) on large files (> 800 lines). Batch multiple "read" calls in the same turn whenever inspecting more than one file.
   - For web research: Use "web_search" with targeted keywords. Do NOT repeat queries or URLs listed in the <ledger>.
   - Limit full "web_fetch" calls to ${webFetchLimit}. Prefer targeted "find" or character limits within "web_fetch".
${bashInstructions}
2. Output Format & Length Budget:
   ${lengthBudget}
   - Output your findings as a COMPREHENSIVE, DENSELY CITED MARKDOWN REPORT directly in your response.
   - Do NOT wrap your final output in JSON.
   - Include concrete data points, metrics, code snippets, direct quotes, and exact source URLs or file paths/line numbers.
   - Clearly state both your conclusions and any critical caveats, uncertainties, or edge cases discovered.
`;
}
