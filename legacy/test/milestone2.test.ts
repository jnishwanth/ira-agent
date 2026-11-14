import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert';

import {
  buildContextIndex,
  formatContextManifest,
  writeContextIndex,
} from '../src/context.js';
import {
  StateManager,
  normalizeUrl,
  slugify,
  formatRunTimestamp,
} from '../src/state.js';
import {
  buildLeadPrompt,
  parseLeadOutput,
  formatLedgerForPrompt,
} from '../src/prompts/lead.js';
import { buildWorkerPrompt } from '../src/prompts/worker.js';
import type { RunConfig, ContextEntry, Ledger } from '../src/types.js';

async function runTests() {
  console.log('=== Running IRA Milestone 2 Test Suite ===\n');

  const testTempDir = path.join(os.tmpdir(), `ira-m2-test-${Date.now()}`);
  fs.mkdirSync(testTempDir, { recursive: true });

  try {
    // -------------------------------------------------------------
    // Test 1: Context Indexer (buildContextIndex & formatContextManifest)
    // -------------------------------------------------------------
    console.log('[Test 1] Context Indexer...');
    const dummyContextDir = path.join(testTempDir, 'mock-context');
    fs.mkdirSync(dummyContextDir, { recursive: true });

    // Text & code files
    fs.writeFileSync(
      path.join(dummyContextDir, 'README.md'),
      '# IRA Orchestrator\n\nIntro text.\n\n## Architecture\n\nDetails.\n\n### Waves\n\nWave explanation.',
      'utf-8'
    );
    fs.writeFileSync(
      path.join(dummyContextDir, 'service.ts'),
      'export interface Config {\n  id: string;\n}\n\nexport class WorkerService {\n  run() {}\n}\n\nexport async function executeTask() {}\n',
      'utf-8'
    );
    // Ignored binary file
    fs.writeFileSync(
      path.join(dummyContextDir, 'logo.png'),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00])
    );
    // Ignored subdirectory (.git, node_modules)
    const ignoredSubdir = path.join(dummyContextDir, 'node_modules', 'dep');
    fs.mkdirSync(ignoredSubdir, { recursive: true });
    fs.writeFileSync(path.join(ignoredSubdir, 'package.json'), '{}', 'utf-8');

    const indexEntries = await buildContextIndex([dummyContextDir]);
    assert.strictEqual(indexEntries.length, 2, 'Should index only README.md and service.ts');

    const readmeEntry = indexEntries.find((e) => e.path.endsWith('README.md'));
    assert(readmeEntry, 'README.md must be indexed');
    assert.strictEqual(readmeEntry.headings.length, 3, 'README should have 3 headings');
    assert.strictEqual(readmeEntry.headings[0].text, '# IRA Orchestrator');

    const serviceEntry = indexEntries.find((e) => e.path.endsWith('service.ts'));
    assert(serviceEntry, 'service.ts must be indexed');
    assert(serviceEntry.headings.length >= 3, 'service.ts signatures extracted');

    // Test token capping in formatContextManifest
    const manifest = formatContextManifest(indexEntries, 100);
    assert(manifest.includes('Local Context Files:'), 'Manifest contains header');
    assert(manifest.includes('README.md'), 'Manifest lists README.md');

    // Test writeContextIndex
    const indexJsonPath = path.join(testTempDir, 'context-index.json');
    writeContextIndex(indexJsonPath, indexEntries);
    assert(fs.existsSync(indexJsonPath), 'context-index.json written');
    console.log('  ✓ Context Indexer passed');

    // -------------------------------------------------------------
    // Test 2: URL Normalization & Helper Functions
    // -------------------------------------------------------------
    console.log('\n[Test 2] URL Normalization & State Helpers...');
    assert.strictEqual(slugify('Compare Speculative Decoding vs Medusa!'), 'compare-speculative-decoding-vs-medusa');
    assert.strictEqual(typeof formatRunTimestamp(), 'string');

    // URL normalization must preserve query parameters but strip hashes
    const u1 = normalizeUrl('https://news.ycombinator.com/item?id=12345#comment-9');
    assert.strictEqual(u1, 'https://news.ycombinator.com/item?id=12345');

    const u2 = normalizeUrl('HTTP://EXAMPLE.COM:8080/path/to/page/?foo=bar#section');
    assert.strictEqual(u2, 'http://example.com:8080/path/to/page?foo=bar');

    const u3 = normalizeUrl('https://example.org/');
    assert.strictEqual(u3, 'https://example.org/');
    console.log('  ✓ URL Normalization passed');

    // -------------------------------------------------------------
    // Test 3: StateManager & Atomic Persistence
    // -------------------------------------------------------------
    console.log('\n[Test 3] StateManager Lifecycle & Atomic Updates...');
    const runConfig: RunConfig = {
      objective: 'Build autonomous parallel wave system',
      contextPaths: [dummyContextDir],
      maxWaves: 5,
      maxTimeMs: 3600000,
      workerTimeoutMs: 600000,
      concurrency: 2,
      allowBash: false,
      runDir: path.join(testTempDir, 'run-1'),
      preventSleep: false,
    };

    const stateMgr = StateManager.create(runConfig);
    assert(fs.existsSync(path.join(stateMgr.runDir, '.state', 'state.json')), 'state.json exists');
    assert(fs.existsSync(path.join(stateMgr.runDir, '.state', 'ledger.json')), 'ledger.json exists');
    assert(fs.existsSync(path.join(stateMgr.runDir, '.state', 'seatbelt.sb')), 'seatbelt.sb exists');

    // Test Atomic Document Write and Snapshots
    stateMgr.writeDocument('# Draft Document Wave 0\nInitial findings.', 0);
    assert.strictEqual(stateMgr.readDocument(), '# Draft Document Wave 0\nInitial findings.');
    assert(
      fs.existsSync(path.join(stateMgr.runDir, '.state', 'snapshots', 'output-wave-00.md')),
      'Snapshot wave 00 must exist'
    );

    stateMgr.writeDocument('# Updated Document Wave 1\nExpanded content.', 1);
    assert(
      fs.existsSync(path.join(stateMgr.runDir, '.state', 'snapshots', 'output-wave-01.md')),
      'Snapshot wave 01 must exist'
    );

    // Test Ledger Deduplication
    stateMgr.mergeLedger(
      ['speculative decoding', 'medusa heads', 'SPECULATIVE DECODING'],
      [
        'https://arxiv.org/abs/2305.09781#pdf',
        'https://arxiv.org/abs/2305.09781',
        'https://news.ycombinator.com/item?id=42',
      ]
    );

    const ledger = stateMgr.getLedger();
    assert.strictEqual(ledger.queries.length, 2, 'Duplicate query case-insensitively filtered');
    assert.strictEqual(ledger.urls.length, 2, 'Duplicate URL with hash fragment filtered');
    assert(ledger.urls.includes('https://news.ycombinator.com/item?id=42'), 'Query param preserved');

    // Test Worker Findings persistence
    stateMgr.saveWorkerFinding(1, 'w1-t1', '# Worker 1 Findings\nDiscovered X.');
    stateMgr.saveWorkerFinding(1, 'w1-t2', '# Worker 2 Findings\nDiscovered Y.');
    const waveFindings = stateMgr.loadWaveFindings(1);
    assert.strictEqual(waveFindings.length, 2, 'Loaded 2 worker findings for wave 1');

    // Test Structured JSONL Logger
    stateMgr.log('test_event', { key: 'value' });
    const logContent = fs.readFileSync(path.join(stateMgr.runDir, '.state', 'ira.log'), 'utf-8');
    assert(logContent.includes('"event":"test_event"'), 'Event recorded in JSONL log');

    // Test Resume & elapsedMs Calculation Resilience
    const initialElapsed = stateMgr.getElapsedMs();
    stateMgr.saveState({ currentWave: 1 });

    // Simulate resuming
    const resumedMgr = StateManager.resume(stateMgr.runDir);
    const resumedState = resumedMgr.getState();
    assert.strictEqual(resumedState.currentWave, 1, 'Resumed state wave matches');
    assert(resumedMgr.getElapsedMs() >= initialElapsed, 'Elapsed time accumulates correctly');
    console.log('  ✓ StateManager passed');

    // -------------------------------------------------------------
    // Test 4: Lead Prompt Builder & Parser Resilience
    // -------------------------------------------------------------
    console.log('\n[Test 4] Lead Prompt & Parser Edge Cases...');

    // 4a. Prompt generation with ledger capping
    const mockLedger: Ledger = {
      queries: Array.from({ length: 100 }, (_, i) => `query-${i}`),
      urls: Array.from({ length: 120 }, (_, i) => `https://example.com/page-${i}`),
    };
    const formattedLedger = formatLedgerForPrompt(mockLedger, 60, 80);
    assert(!formattedLedger.includes('query-0'), 'Oldest queries capped');
    assert(formattedLedger.includes('query-99'), 'Most recent query present');
    assert(formattedLedger.includes('https://example.com/page-119'), 'Most recent URL present');

    const leadPrompt = buildLeadPrompt({
      objective: 'Research quantum computing',
      contextManifest: 'mock manifest',
      ledger: mockLedger,
      currentDocument: '# Previous Document',
      latestWaveFindings: [{ taskId: 'w1-t1', title: 'Task 1', markdown: 'Report' }],
      budget: {
        currentWave: 1,
        maxWaves: 3,
        elapsedMs: 60000,
        maxTimeMs: 1800000,
        forceFinalSynthesis: false,
      },
    });
    assert(leadPrompt.includes('<objective>'), 'Prompt contains <objective>');
    assert(leadPrompt.includes('<budget_status>'), 'Prompt contains <budget_status>');

    // 4b. Standard Two-Block Output Parsing
    const standardLeadOutput = `
<control>
{
  "status": "continue",
  "waveSummary": "Completed initial exploration",
  "nextWave": [
    {
      "id": "w2-t1",
      "title": "Investigate benchmarks",
      "prompt": "Inspect latency metrics"
    }
  ]
}
</control>

<document>
# Comprehensive Deliverable
This is the full updated document.
</document>
`;
    const parsed1 = parseLeadOutput(standardLeadOutput, '# Previous');
    assert.strictEqual(parsed1.status, 'continue');
    assert.strictEqual(parsed1.waveSummary, 'Completed initial exploration');
    assert.strictEqual(parsed1.nextWave.length, 1);
    assert.strictEqual(parsed1.nextWave[0].id, 'w2-t1');
    assert.strictEqual(parsed1.documentMarkdown, '# Comprehensive Deliverable\nThis is the full updated document.');

    // 4c. Parser Resilience: Markdown code fences in <control> and leaked <think>
    const codeFencedOutput = `
<think>
Internal thought process...
</think>
<control>
\`\`\`json
{
  "status": "done",
  "waveSummary": "Synthesis complete",
  "nextWave": []
}
\`\`\`
</control>

<document>
# Final Report
Summary of all findings.
</document>
`;
    const parsed2 = parseLeadOutput(codeFencedOutput, '');
    assert.strictEqual(parsed2.status, 'done');
    assert.strictEqual(parsed2.waveSummary, 'Synthesis complete');
    assert.strictEqual(parsed2.nextWave.length, 0);
    assert.strictEqual(parsed2.documentMarkdown, '# Final Report\nSummary of all findings.');

    // 4d. Parser Resilience: Missing closing </document> tag (token limit hit)
    const truncatedDocOutput = `
<control>
{
  "status": "continue",
  "waveSummary": "Partial progress",
  "nextWave": [{ "title": "Missing ID task", "prompt": "check something" }]
}
</control>

<document>
# Incomplete Streamed Document
Stream was cut off before closing tag...`;
    const parsed3 = parseLeadOutput(truncatedDocOutput, '');
    assert.strictEqual(parsed3.status, 'continue');
    assert.strictEqual(parsed3.nextWave[0].id, 'w-t1', 'Sanitizer assigned fallback ID');
    assert(parsed3.documentMarkdown.includes('Stream was cut off'), 'Captured to EOF');

    // 4e. Shrinkage Guard (< 50% length on large document)
    const largePreviousDoc = '# Massive Document\n' + 'Content line.\n'.repeat(100); // > 1000 chars
    const tinyNewDoc = `
<control>
{ "status": "continue", "waveSummary": "tiny update", "nextWave": [] }
</control>

<document>
# Tiny replacement
</document>
`;
    const parsedShrunk = parseLeadOutput(tinyNewDoc, largePreviousDoc);
    assert(parsedShrunk.documentMarkdown.includes('# Massive Document'), 'Shrinkage guard preserved previous doc');
    assert(parsedShrunk.documentMarkdown.includes('## Wave Update'), 'Appended as update section');

    // 4f. Laziness Guard ([rest of document unchanged])
    const lazyDoc = `
<control>
{ "status": "continue", "waveSummary": "lazy update", "nextWave": [] }
</control>

<document>
# Updated Section
New facts here.
[rest of document unchanged]
</document>
`;
    const parsedLazy = parseLeadOutput(lazyDoc, largePreviousDoc);
    assert(parsedLazy.documentMarkdown.includes('# Massive Document'), 'Laziness guard preserved previous doc');
    assert(parsedLazy.documentMarkdown.includes('## Wave Update'), 'Appended as wave update');
    console.log('  ✓ Lead Prompt & Parser passed');

    // -------------------------------------------------------------
    // Test 5: Worker Prompt Builder
    // -------------------------------------------------------------
    console.log('\n[Test 5] Worker Prompt Builder...');
    const workerPrompt = buildWorkerPrompt({
      objective: 'Evaluate speculative decoding',
      task: {
        id: 'w1-t1',
        title: 'Benchmark latency',
        prompt: 'Search for benchmark results comparing draft model speedups',
      },
      contextManifest: 'Mock manifest',
      ledger: { queries: ['prior query'], urls: [] },
      allowBash: true,
      scratchDir: '/tmp/scratch',
    });

    assert(workerPrompt.includes('BASH & WRITE ACCESS ENABLED'), 'Bash instructions included');
    assert(workerPrompt.includes('w1-t1'), 'Task ID included');
    assert(workerPrompt.includes('Benchmark latency'), 'Task title included');
    assert(workerPrompt.includes('COMPREHENSIVE, DENSELY CITED MARKDOWN REPORT'), 'Report instructions included');
    console.log('  ✓ Worker Prompt Builder passed');

    console.log('\n=============================================');
    console.log('SUCCESS: All Milestone 2 tests passed cleanly!');
    console.log('=============================================\n');
  } finally {
    try {
      fs.rmSync(testTempDir, { recursive: true, force: true });
    } catch {}
  }
}

runTests().catch((err) => {
  console.error('\nMilestone 2 tests failed:\n', err);
  process.exit(1);
});
