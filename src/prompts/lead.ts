import type {
  LeadTurnOutput,
  WorkerTask,
  Ledger,
} from '../types.js';

export interface LeadPromptOptions {
  objective: string;
  contextManifest: string;
  ledger: Ledger;
  currentDocument: string;
  latestWaveFindings?: Array<{ taskId: string; title?: string; markdown: string }>;
  budget: {
    currentWave: number;
    maxWaves: number;
    elapsedMs: number;
    maxTimeMs: number;
    forceFinalSynthesis: boolean;
  };
  yolo?: boolean;
}

export function formatLedgerForPrompt(ledger: Ledger, maxQueries = 60, maxUrls = 80): string {
  const recentQueries = ledger.queries.slice(-maxQueries);
  const recentUrls = ledger.urls.slice(-maxUrls);

  if (recentQueries.length === 0 && recentUrls.length === 0) {
    return '(No queries executed or URLs fetched yet)';
  }

  const sections: string[] = [];

  if (recentQueries.length > 0) {
    sections.push(
      `Previously Executed Search Queries (${recentQueries.length} most recent):\n` +
        recentQueries.map((q) => `- "${q}"`).join('\n')
    );
  }

  if (recentUrls.length > 0) {
    sections.push(
      `Previously Fetched URLs (${recentUrls.length} most recent):\n` +
        recentUrls.map((u) => `- ${u}`).join('\n')
    );
  }

  return sections.join('\n\n');
}

export function buildLeadPrompt(options: LeadPromptOptions): string {
  const {
    objective,
    contextManifest,
    ledger,
    currentDocument,
    latestWaveFindings = [],
    budget,
    yolo = false,
  } = options;

  const formattedLedger = formatLedgerForPrompt(ledger, 60, 80);
  const isWave0 = budget.currentWave === 0;

  let findingsSection = '(No prior worker findings — Wave 0 initialization)';
  if (latestWaveFindings.length > 0) {
    findingsSection = latestWaveFindings
      .map(
        (f) =>
          `### Worker [${f.taskId}]${f.title ? `: ${f.title}` : ''}\n\n${f.markdown}`
      )
      .join('\n\n---\n\n');
  }

  const elapsedMin = (budget.elapsedMs / 60000).toFixed(1);
  const maxTimeMin = (budget.maxTimeMs / 60000).toFixed(1);

  const maxWorkers = yolo ? 4 : 3;
  const dispatchRule = yolo
    ? `- If Wave 0: create the initial document framework and dispatch 2 to 4 targeted parallel worker tasks in nextWave (at most 4 workers per wave).
   - Dispatch AT MOST 4 parallel worker tasks in any wave.
   - ADVERSARIAL VERIFICATION MANDATE: You are running in MAX-ACCURACY / YOLO MODE. You are strictly PROHIBITED from concluding with status: "done" before at least 2 worker waves have completed (when maxWaves >= 2). Every primary hypothesis, performance claim, and architectural trade-off MUST be stress-tested by an opposing/critic worker task auditing failure modes, edge cases, and empirical counter-arguments before concluding.`
    : `- If Wave 0: create the initial document framework and dispatch 2 to 3 targeted parallel worker tasks in nextWave (at most 3 workers per wave).
   - Dispatch AT MOST 3 parallel worker tasks in any wave.
   - EARLY EXIT: Conclude immediately (status: "done", nextWave: []) as soon as the core objective is answered and verified. Do not invent filler tasks.`;

  const wave0OutlineRule = isWave0
    ? `- WAVE 0 INITIAL OUTLINE: You are in Wave 0. There are no worker findings yet. Keep <document> strictly UNDER 400 WORDS: an initial framing outline with main headings and initial hypotheses. Do NOT write an exhaustive essay now — your primary job in Wave 0 is to rapidly plan and dispatch worker tasks (< 60s).\n   `
    : '';

  const docCompactionRule = yolo
    ? `${wave0OutlineRule}- INTERMEDIATE DRAFT COMPACTION: While status is "continue", keep <document> comprehensive (up to 4,000 words: structured evidence ledger, key hypotheses, empirical code/math findings, and executive thesis). Never shrink an existing document below 50% of its prior character length.
   - FINAL EXPANSION: Expand into the full, exhaustive, cited deliverable (up to 45,000 characters / ~6,500 words) ONLY when status is "done" or Final Synthesis is Required.
   - SYNTHESIZE AND COMPACT: Do NOT concatenate worker reports verbatim. Actively distill, cross-reference, and eliminate redundancy.
   - LENGTH CEILING: Keep <document> strictly under 45,000 characters (~6,500 words) while preserving all key benchmarks, citations, architecture decisions, and trade-offs.`
    : `${wave0OutlineRule}- INTERMEDIATE DRAFT COMPACTION: While status is "continue", keep <document> concise (800–1,500 words: structured evidence ledger, key hypotheses, and executive thesis). Never shrink an existing document below 50% of its prior character length.
   - FINAL EXPANSION: Expand into the full, exhaustive, cited deliverable (up to 25,000 characters / ~3,500 words) ONLY when status is "done" or Final Synthesis is Required.
   - SYNTHESIZE AND COMPACT: Do NOT concatenate worker reports verbatim. Actively distill, cross-reference, and eliminate redundancy.
   - LENGTH CEILING: Keep <document> strictly under 25,000 characters (~3,500 words) while preserving all key benchmarks, citations, architecture decisions, and trade-offs.`;

  return `<objective>
${objective}
</objective>

<context_index>
${contextManifest}
</context_index>

You are the Lead Orchestrator for IRA (Autonomous Parallel Wave Orchestrator).
Your role is to orchestrate parallel waves of investigative workers to research, reason through, and assemble a single, high-quality, comprehensive deliverable document.

<ledger>
${formattedLedger}
</ledger>

<current_document>
${currentDocument.trim() ? currentDocument : '(Empty — Wave 0 initialization)'}
</current_document>

<latest_wave_findings>
${findingsSection}
</latest_wave_findings>

<budget_status>
- Current Wave: ${budget.currentWave} / ${budget.maxWaves}
- Elapsed Time: ${elapsedMin}m / ${maxTimeMin}m
- Final Synthesis Required: ${budget.forceFinalSynthesis ? 'YES — You MUST conclude the run with status: "done" and nextWave: []' : 'NO'}
</budget_status>

CRITICAL INSTRUCTIONS:
1. Two-Block Output Contract:
   You MUST respond strictly with two XML blocks: <control> and <document>.
   Do NOT output anything outside of these two blocks.

2. <control> Block:
   Must contain valid JSON specifying:
   {
     "status": "continue" | "done",
     "waveSummary": "Brief explanation of progress made and remaining gaps",
     "nextWave": [
       {
         "id": "w${budget.currentWave + 1}-t1",
         "title": "Clear 4-8 word title",
         "prompt": "Self-contained worker prompt detailing search questions, local files to read, and specific angle to analyze.",
         "effort": "low" | "medium" | "high"
       }
     ]
   }
   - Effort levels: "low" for targeted fact lookups, file reading, or specific web queries; "medium" for analysis, benchmarks, or comparison; "high" for deep multi-angle synthesis.
   ${dispatchRule}
   - If Final Synthesis Required is YES, set status to "done" and nextWave to [].
   - If research is complete and the deliverable is exhaustive, set status to "done" and nextWave to [].
   - For engineering decisions, spawn dialectical workers (e.g., Worker A argues Option X; Worker B audits failure modes/costs of Option X).
   - Do NOT repeat queries or URLs already in <ledger>.

3. <document> Block:
   Must contain the COMPLETE, FULL replacement for "output.md".
   - You MUST NEVER write placeholders like "[rest of document unchanged]" or "... omitted ...".
   ${docCompactionRule}
   - Write professional, dense, and structured Markdown.

Format your response exactly as follows:
<control>
{
  "status": "${budget.forceFinalSynthesis ? 'done' : 'continue'}",
  "waveSummary": "...",
  "nextWave": []
}
</control>

<document>
# Full Updated Deliverable Content
</document>
`;
}

export function parseLeadOutput(rawText: string, previousDocument = ''): LeadTurnOutput {
  // Strip any leaked raw <think>...</think> blocks
  const cleaned = rawText.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();

  // 1. Extract <control> block
  const controlOpenIdx = cleaned.indexOf('<control>');
  const controlCloseIdx = cleaned.indexOf('</control>');

  let controlJsonStr = '';
  let controlEndIndex = 0;

  if (controlOpenIdx !== -1 && controlCloseIdx > controlOpenIdx) {
    controlJsonStr = cleaned.slice(controlOpenIdx + '<control>'.length, controlCloseIdx).trim();
    controlEndIndex = controlCloseIdx + '</control>'.length;
  }

  // Strip markdown code fences if model wrapped json in ```json ... ```
  controlJsonStr = controlJsonStr
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  let parsedControl: any = null;
  if (controlJsonStr) {
    try {
      parsedControl = JSON.parse(controlJsonStr);
    } catch {
      // Regex fallback if JSON was slightly malformed
      const statusMatch = controlJsonStr.match(/"status"\s*:\s*"(continue|done)"/i);
      const summaryMatch = controlJsonStr.match(/"waveSummary"\s*:\s*"([^"]+)"/i);
      parsedControl = {
        status: statusMatch ? statusMatch[1].toLowerCase() : 'continue',
        waveSummary: summaryMatch ? summaryMatch[1] : 'Extracted from fallback parse',
        nextWave: [],
      };
    }
  }

  // Safe defaults and sanitization for control
  const status: 'continue' | 'done' =
    parsedControl?.status === 'done' ? 'done' : 'continue';
  const waveSummary: string =
    typeof parsedControl?.waveSummary === 'string'
      ? parsedControl.waveSummary.trim()
      : '';

  const rawNextWave = Array.isArray(parsedControl?.nextWave)
    ? parsedControl.nextWave
    : [];

  const sanitizedNextWave: WorkerTask[] = rawNextWave.map((task: any, idx: number) => {
    const id =
      typeof task?.id === 'string' && task.id.trim()
        ? task.id.trim()
        : `w-t${idx + 1}`;
    const title =
      typeof task?.title === 'string' && task.title.trim()
        ? task.title.trim()
        : `Task ${idx + 1}`;
    const prompt =
      typeof task?.prompt === 'string' ? task.prompt.trim() : '';
    const effort =
      task?.effort === 'low' || task?.effort === 'high' ? task.effort : 'medium';

    return { id, title, prompt, effort };
  });

  // 2. Extract <document> block AFTER </control>
  let docContent = '';
  const searchAfter = controlEndIndex > 0 ? controlEndIndex : 0;
  const docOpenIdx = cleaned.indexOf('<document>', searchAfter);

  if (docOpenIdx !== -1) {
    const docContentStart = docOpenIdx + '<document>'.length;
    // Find LAST index of </document> to prevent early truncation if code block contains </document>
    const docCloseIdx = cleaned.lastIndexOf('</document>');

    if (docCloseIdx > docContentStart) {
      docContent = cleaned.slice(docContentStart, docCloseIdx).trim();
    } else {
      // Missing closing tag (e.g. hit max tokens) — capture to EOF
      docContent = cleaned.slice(docContentStart).trim();
    }
  } else if (controlEndIndex > 0) {
    // If no <document> tag was provided, check if markdown content follows </control>
    let remainder = cleaned.slice(controlEndIndex).trim();
    // Strip optional trailing </document> if model only included closing tag
    remainder = remainder.replace(/<\/document>\s*$/i, '').trim();
    if (remainder.length > 0) {
      docContent = remainder;
    }
  } else if (!cleaned.includes('<control>') && cleaned.length > 0) {
    // Lead output document directly without xml tags
    docContent = cleaned.replace(/<\/document>\s*$/i, '').trim();
  }

  // 3. Shrinkage & Laziness Guard
  const prevDocTrimmed = previousDocument.trim();
  if (prevDocTrimmed.length > 1000) {
    const isShrunk = docContent.length < prevDocTrimmed.length * 0.5;
    const hasPlaceholders =
      /\[(?:unchanged|rest of document|omitted|content unchanged)/i.test(docContent) ||
      /\.\.\.\s*(?:omitted|unchanged)/i.test(docContent);

    if (isShrunk || hasPlaceholders) {
      // Guard triggered: preserve previous document and append new content as an update
      docContent = `${prevDocTrimmed}\n\n## Wave Update\n\n${docContent}`;
    }
  }

  // If new document is completely empty, fallback to previous document
  if (!docContent.trim() && prevDocTrimmed) {
    docContent = prevDocTrimmed;
  }

  return {
    status,
    waveSummary,
    nextWave: sanitizedNextWave,
    documentMarkdown: docContent,
  };
}
