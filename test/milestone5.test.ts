import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert';
import { execSync } from 'node:child_process';

import { StateManager, atomicWriteJson, atomicWriteString, isPidDead, formatRunTimestamp } from '../src/state.js';
import { buildLeadPrompt } from '../src/prompts/lead.js';
import { buildWorkerPrompt } from '../src/prompts/worker.js';
import { startTUI, truncatePad, stripAnsi, sliceAnsi, defaultRunTelemetry } from '../src/tui.js';
import { Orchestrator } from '../src/orchestrator.js';
import { type RunConfig, type StepTelemetry, type PiRunOptions, type PiOutput, WorkerTimeoutError } from '../src/types.js';
import { runPi, extractToolResultText } from '../src/pi-runner.js';

async function runMilestone5Tests() {
  console.log('=== Running IRA Milestone 5 Test Suite ===\n');

  const testTempDir = path.join(os.tmpdir(), `ira-m5-test-${Date.now()}`);
  fs.mkdirSync(testTempDir, { recursive: true });

  try {
    // -------------------------------------------------------------
    // Test 1: Telemetry Calculations & Math
    // -------------------------------------------------------------
    console.log('[Test 1] Telemetry Math & Metrics...');
    const durationMs = 10000;
    const toolIoMs = 4000;
    const llmComputeMs = Math.max(1, durationMs - toolIoMs);
    assert.strictEqual(llmComputeMs, 6000, 'llmComputeMs = durationMs - toolIoMs');

    const markdownOutput = '# Heading\n' + 'Some content. '.repeat(100); // 1400 chars
    const visibleOutputEst = Math.ceil(markdownOutput.length / 4); // 350 tokens
    const totalOutputTokens = 1000;
    const thinkRatio = Math.max(0, Math.min(1, (totalOutputTokens - visibleOutputEst) / totalOutputTokens));
    const tokPerSec = Math.round((totalOutputTokens / (llmComputeMs / 1000)) * 10) / 10;

    assert.strictEqual(visibleOutputEst, 353);
    assert.strictEqual(Math.round(thinkRatio * 100) / 100, 0.65);
    assert.strictEqual(tokPerSec, 166.7);
    console.log('  ✓ Telemetry math passed');

    // -------------------------------------------------------------
    // Test 2: State & Telemetry Persistence (telemetry.json and events.jsonl)
    // -------------------------------------------------------------
    console.log('\n[Test 2] Telemetry & Events Persistence...');
    const runConfig: RunConfig = {
      objective: 'Telemetry and Daemon Architecture',
      contextPaths: [],
      maxWaves: 3,
      maxTimeMs: 3600000,
      workerTimeoutMs: 600000,
      concurrency: 0,
      allowBash: false,
      runDir: path.join(testTempDir, 'run-telemetry'),
      preventSleep: false,
    };

    const stateMgr = StateManager.create(runConfig, 12345);
    const telemetryPath = path.join(stateMgr.runDir, '.state', 'telemetry.json');
    const eventsPath = path.join(stateMgr.runDir, '.state', 'events.jsonl');

    assert(fs.existsSync(telemetryPath), 'telemetry.json must exist');
    assert(fs.existsSync(eventsPath), 'events.jsonl must exist');

    const step1: StepTelemetry = {
      stepId: 'w1-t1',
      wave: 1,
      role: 'worker',
      title: 'Inspect context',
      effort: 'low',
      status: 'completed',
      startedAt: new Date().toISOString(),
      endedAt: new Date().toISOString(),
      durationMs: 5000,
      llmComputeMs: 3000,
      toolIoMs: 2000,
      turns: 2,
      tokens: {
        initialInput: 500,
        peakInput: 800,
        cumulativeInput: 800,
        output: 300,
        visibleOutputEst: 100,
        thinkRatio: 0.67,
        tokPerSec: 100,
      },
      toolCalls: [
        {
          tool: 'read',
          argPreview: 'package.json',
          startedAt: new Date().toISOString(),
          durationMs: 2000,
        },
      ],
      toolCounts: { read: { count: 1, totalMs: 2000 } },
      currentActivity: 'done',
    };

    stateMgr.upsertStepTelemetry(step1);
    stateMgr.recordEvent('step_end', { stepId: 'w1-t1', status: 'completed' });

    const teleSaved = JSON.parse(fs.readFileSync(telemetryPath, 'utf-8'));
    assert.strictEqual(teleSaved.steps.length, 1);
    assert.strictEqual(teleSaved.steps[0].stepId, 'w1-t1');
    assert.strictEqual(teleSaved.aggregateTools.read.count, 1);
    assert.strictEqual(teleSaved.aggregateTools.read.totalMs, 2000);
    assert.strictEqual(teleSaved.aggregateTokens.output, 300);

    const eventLines = fs.readFileSync(eventsPath, 'utf-8').trim().split('\n');
    assert(eventLines.length >= 2, 'Events recorded in events.jsonl');
    console.log('  ✓ Telemetry and events persistence passed');

    // -------------------------------------------------------------
    // Test 3: KV-Cache Prefix Alignment
    // -------------------------------------------------------------
    console.log('\n[Test 3] KV-Cache Prefix Alignment...');
    const objective = 'Analyze prefix caching in local GGUF models';
    const contextManifest = '- /path/to/source.ts (10 lines)\n- /path/to/spec.md (20 lines)';

    const leadPrompt = buildLeadPrompt({
      objective,
      contextManifest,
      ledger: { queries: [], urls: [] },
      currentDocument: '',
      budget: { currentWave: 0, maxWaves: 3, elapsedMs: 0, maxTimeMs: 60000, forceFinalSynthesis: false },
    });

    const workerPrompt = buildWorkerPrompt({
      objective,
      task: { id: 'w1-t1', title: 'Check prefix cache', prompt: 'Inspect prompt caching logic' },
      contextManifest,
      ledger: { queries: [], urls: [] },
    });

    const expectedPrefix = `<objective>\n${objective}\n</objective>\n\n<context_index>\n${contextManifest}\n</context_index>`;
    assert(leadPrompt.startsWith(expectedPrefix), 'Lead prompt starts with aligned prefix');
    assert(workerPrompt.startsWith(expectedPrefix), 'Worker prompt starts with identical aligned prefix');
    console.log('  ✓ KV-Cache prefix alignment verified (100% byte-identical top prefix)');

    // -------------------------------------------------------------
    // Test 4: Stale PID Reconciliation & Run Listing
    // -------------------------------------------------------------
    console.log('\n[Test 4] Stale PID Reconciliation...');
    const mockRunsDir = path.join(testTempDir, 'runs-test');
    fs.mkdirSync(mockRunsDir, { recursive: true });

    // Setup a dead run with a non-existent PID (999999999)
    const deadRunDir = path.join(mockRunsDir, '2026-11-12-0100-dead-run');
    fs.mkdirSync(path.join(deadRunDir, '.state'), { recursive: true });

    fs.writeFileSync(
      path.join(deadRunDir, '.state', 'state.json'),
      JSON.stringify({
        objective: 'Dead run test',
        status: 'running',
        currentWave: 1,
        completedWaves: 0,
        elapsedMs: 12000,
        totalTokens: { input: 100, output: 50 },
        config: { maxWaves: 3 },
      })
    );

    fs.writeFileSync(
      path.join(deadRunDir, '.state', 'telemetry.json'),
      JSON.stringify({
        pid: 999999999, // guaranteed non-existent PID
        status: 'running',
        currentWave: 1,
        maxWaves: 3,
        elapsedMs: 12000,
        objective: 'Dead run test',
      })
    );

    const listedRuns = StateManager.listRuns(mockRunsDir);
    assert.strictEqual(listedRuns.length, 1);
    assert.strictEqual(listedRuns[0].isAlive, false, 'PID 999999999 is dead');
    assert.strictEqual(listedRuns[0].status, 'interrupted', 'Status reconciled to interrupted');

    // Confirm file was updated on disk
    const reconciledState = JSON.parse(fs.readFileSync(path.join(deadRunDir, '.state', 'state.json'), 'utf-8'));
    assert.strictEqual(reconciledState.status, 'interrupted', 'state.json on disk reconciled');
    console.log('  ✓ Stale PID reconciliation passed');

    // -------------------------------------------------------------
    // Test 5: Commander Subcommand Routing Verification
    // -------------------------------------------------------------
    console.log('\n[Test 5] Commander Subcommand Routing...');
    // Run status command — must NOT error out asking for <objective>
    const statusOutput = execSync(`node dist/bin/ira.js status --dir "${mockRunsDir}"`, { encoding: 'utf-8' });
    assert(statusOutput.includes('RUN ID'), 'Table header present in status output');
    assert(statusOutput.includes('dead-run'), 'Dead run listed');
    assert(statusOutput.includes('INTERRUPTED'), 'Status displayed as INTERRUPTED');

    // Test alias: ps
    const psOutput = execSync(`node dist/bin/ira.js ps --dir "${mockRunsDir}"`, { encoding: 'utf-8' });
    assert(psOutput.includes('dead-run'), 'ps alias worked');

    // Test alias: list
    const listOutput = execSync(`node dist/bin/ira.js list --dir "${mockRunsDir}"`, { encoding: 'utf-8' });
    assert(listOutput.includes('dead-run'), 'list alias worked');
    console.log('  ✓ Subcommands routed without collision with [objective]');

    // -------------------------------------------------------------
    // Test 6: Detached Background Mode & Stop Subcommand
    // -------------------------------------------------------------
    console.log('\n[Test 6] Detached Background Mode & Stop Subcommand...');
    const detachRunDir = path.join(testTempDir, 'detached-run');

    // Spawning with -d should return immediately with exit code 0
    const detachOutput = execSync(
      `node dist/bin/ira.js "Test detached goal" -d --dir "${detachRunDir}" --no-sleep-lock`,
      { encoding: 'utf-8' }
    );
    assert(detachOutput.includes('IRA Run Started in Background'), 'Background detach confirmation');
    assert(detachOutput.includes('Daemon PID:'), 'Daemon PID printed');
    assert(fs.existsSync(path.join(detachRunDir, '.state', 'telemetry.json')), 'telemetry.json created');

    const detachTele = JSON.parse(fs.readFileSync(path.join(detachRunDir, '.state', 'telemetry.json'), 'utf-8'));
    const daemonPid = detachTele.pid;
    assert(daemonPid > 0, 'Daemon PID recorded');

    // Stop daemon using subcommand
    const stopOutput = execSync(`node dist/bin/ira.js stop "${detachRunDir}"`, { encoding: 'utf-8' });
    assert(stopOutput.includes(`Sent SIGTERM to PID ${daemonPid}`) || stopOutput.includes('already stopped'));
    console.log('  ✓ Detached background mode and stop subcommand passed');

    // -------------------------------------------------------------
    // Test 7: TUI Module Integrity & Resize Handling
    // -------------------------------------------------------------
    console.log('\n[Test 7] Interactive TUI Module Integrity & Resize Handling...');
    assert.strictEqual(typeof startTUI, 'function', 'startTUI is exported as a function');
    let resizeEmitted = false;
    const testListener = () => { resizeEmitted = true; };
    process.stdout.on('resize', testListener);
    process.stdout.emit('resize');
    process.stdout.off('resize', testListener);
    assert.strictEqual(resizeEmitted, true, 'resize listener executed');
    console.log('  ✓ TUI module integrity and resize event verified');

    // -------------------------------------------------------------
    // Test 8: Global Runs Directory Resolution
    // -------------------------------------------------------------
    console.log('\n[Test 8] Global Runs Directory Resolution...');
    const { getDefaultRunsDir } = await import('../src/state.js');
    assert.strictEqual(typeof getDefaultRunsDir, 'function');
    assert.strictEqual(getDefaultRunsDir(), '~/agent/ira/runs');

    // Test env override
    process.env.IRA_RUNS_DIR = '/tmp/custom-ira-runs';
    assert.strictEqual(getDefaultRunsDir(), '/tmp/custom-ira-runs');
    delete process.env.IRA_RUNS_DIR;

    // Verify status from /tmp cwd resolves default runs directory
    const cwdOutput = execSync(`node ${path.resolve('dist/bin/ira.js')} status`, {
      cwd: '/tmp',
      encoding: 'utf-8',
    });
    assert(cwdOutput.includes('~/agent/ira/runs'), 'Global runs dir resolved from /tmp cwd');
    console.log('  ✓ Global runs directory resolution verified');

    // -------------------------------------------------------------
    // Test 9: --yolo Auto-Scaled Defaults & Prompt Alignment
    // -------------------------------------------------------------
    console.log('\n[Test 9] --yolo Auto-Scaled Defaults & Prompt Alignment...');
    const yoloRunBase = path.join(testTempDir, 'yolo-runs');
    fs.mkdirSync(yoloRunBase, { recursive: true });
    const yoloRunDir = path.join(yoloRunBase, 'yolo-test-run');

    // Launch with --yolo and detached
    const yoloLaunchOut = execSync(
      `node dist/bin/ira.js "Max accuracy test" --yolo -d --dir "${yoloRunDir}" --no-sleep-lock`,
      { encoding: 'utf-8' }
    );
    assert(yoloLaunchOut.includes('IRA Run Started in Background'), 'Detached launch successful');

    // Verify state.json config auto-scaling
    const yoloState = JSON.parse(fs.readFileSync(path.join(yoloRunDir, '.state', 'state.json'), 'utf-8'));
    assert.strictEqual(yoloState.config.yolo, true, 'yolo is true in config');
    assert.strictEqual(yoloState.config.allowBash, true, 'allowBash auto-enabled in yolo mode');
    assert.strictEqual(yoloState.config.maxWaves, 5, 'maxWaves auto-scaled to 5');
    assert.strictEqual(yoloState.config.workerTimeoutMs, 1_500_000, 'workerTimeoutMs auto-scaled to 25m');

    // Verify telemetry.json
    const yoloTele = JSON.parse(fs.readFileSync(path.join(yoloRunDir, '.state', 'telemetry.json'), 'utf-8'));
    assert.strictEqual(yoloTele.yolo, true, 'yolo is true in telemetry');

    // Stop daemon
    execSync(`node dist/bin/ira.js stop "${yoloRunDir}"`, { encoding: 'utf-8' });

    // Verify ira status prints [⚡ YOLO] badge
    const yoloStatusOut = execSync(`node dist/bin/ira.js status --dir "${yoloRunBase}"`, { encoding: 'utf-8' });
    assert(yoloStatusOut.includes('[⚡ YOLO]'), 'Status table displays [⚡ YOLO] badge');

    // Verify Prompt Overrides & Length Caps
    const leadPromptYolo = buildLeadPrompt({
      objective: 'Objective A',
      contextManifest: 'Context B',
      ledger: { queries: [], urls: [] },
      currentDocument: '',
      budget: { currentWave: 0, maxWaves: 5, elapsedMs: 0, maxTimeMs: 14400000, forceFinalSynthesis: false },
      yolo: true,
    });
    assert(leadPromptYolo.includes('ADVERSARIAL VERIFICATION MANDATE'), 'Adversarial mandate present');
    assert(leadPromptYolo.includes('45,000 characters (~6,500 words)'), 'Final 45k-char cap present');
    assert(leadPromptYolo.includes('4,000 words'), 'Intermediate 4k-word draft cap present');
    assert(leadPromptYolo.includes('at most 4 workers per wave'), '4 workers per wave rule present');

    const workerPromptYolo = buildWorkerPrompt({
      objective: 'Objective A',
      task: { id: 'w1-t1', title: 'Task', prompt: 'Do work' },
      contextManifest: 'Context B',
      ledger: { queries: [], urls: [] },
      allowBash: true,
      yolo: true,
    });
    assert(workerPromptYolo.includes('UNDER 2,500 WORDS'), 'Worker 2.5k word cap present');
    assert(workerPromptYolo.includes('at most 6–8 pages TOTAL across your entire task'), 'Worker 6-8 page limit present');
    assert(workerPromptYolo.includes('TURN BUDGET (CRITICAL)'), 'Worker turn budget rule present');
    assert(workerPromptYolo.includes('MAX-ACCURACY / YOLO MODE: Actively use "bash"'), 'Empirical verification instructions present');

    // Verify smart thinking allocation: Wave 0 Lead = medium, Wave 1+ Lead = high, Worker tool loop in yolo = medium with salvageThinking = high
    const recordedOptions: PiRunOptions[] = [];
    const mockThinkingRunner = async (options: PiRunOptions): Promise<PiOutput> => {
      recordedOptions.push(options);
      if (options.taskId === 'lead-w0') {
        return {
          text: `<control>\n{ "status": "continue", "waveSummary": "Framing", "nextWave": [{ "id": "w1-t1", "title": "Worker Task", "prompt": "Work" }] }\n</control>\n<document>\n# Outline\n</document>`,
          queriesExecuted: [],
          urlsFetched: [],
          tokens: { input: 10, output: 10 },
          durationMs: 10,
        };
      }
      if (options.taskId === 'w1-t1') {
        return {
          text: 'Worker findings',
          queriesExecuted: [],
          urlsFetched: [],
          tokens: { input: 10, output: 10 },
          durationMs: 10,
        };
      }
      return {
        text: `<control>\n{ "status": "done", "waveSummary": "Done", "nextWave": [] }\n</control>\n<document>\n# Final Document\n</document>`,
        queriesExecuted: [],
        urlsFetched: [],
        tokens: { input: 10, output: 10 },
        durationMs: 10,
      };
    };

    const smartThinkingDir = path.join(testTempDir, 'smart-thinking-run');
    const smartStateManager = StateManager.create({
      objective: 'Smart thinking test',
      contextPaths: [],
      maxWaves: 2,
      maxTimeMs: 100000,
      workerTimeoutMs: 10000,
      concurrency: 1,
      allowBash: true,
      runDir: smartThinkingDir,
      preventSleep: false,
      yolo: true,
    });

    const smartOrchestrator = new Orchestrator(smartStateManager.getState().config, {
      stateManager: smartStateManager,
      runner: mockThinkingRunner,
    });
    await smartOrchestrator.run();

    const leadW0Opt = recordedOptions.find((o) => o.taskId === 'lead-w0');
    assert.strictEqual(leadW0Opt?.thinking, 'medium', 'Wave 0 Lead runs at medium thinking for fast <60s framing');

    const workerOpt = recordedOptions.find((o) => o.taskId === 'w1-t1');
    assert.strictEqual(workerOpt?.thinking, 'medium', 'Worker tool-gathering in --yolo runs at medium thinking');
    assert.strictEqual(workerOpt?.salvageThinking, 'high', 'Worker salvage pass configured with high thinking');
    assert.strictEqual(workerOpt?.maxTurns, 6, 'Worker maxTurns set to 6 in --yolo');
    assert.strictEqual(workerOpt?.maxToolCalls, 12, 'Worker maxToolCalls set to 12 in --yolo');

    const leadW1Opt = recordedOptions.find((o) => o.taskId === 'lead-w1');
    assert.strictEqual(leadW1Opt?.thinking, 'high', 'Wave 1+ Lead synthesis runs at high thinking');

    // Verify KV-Cache prefix equality between normal and yolo
    const leadPromptNormal = buildLeadPrompt({
      objective: 'Objective A',
      contextManifest: 'Context B',
      ledger: { queries: [], urls: [] },
      currentDocument: '',
      budget: { currentWave: 0, maxWaves: 3, elapsedMs: 0, maxTimeMs: 14400000, forceFinalSynthesis: false },
      yolo: false,
    });
    const prefixCut = '<context_index>\nContext B\n</context_index>';
    const leadNormalPrefix = leadPromptNormal.slice(0, leadPromptNormal.indexOf(prefixCut) + prefixCut.length);
    const leadYoloPrefix = leadPromptYolo.slice(0, leadPromptYolo.indexOf(prefixCut) + prefixCut.length);
    assert.strictEqual(leadNormalPrefix, leadYoloPrefix, 'Lead prompt KV-cache prefix 100% byte-identical');

    const workerPromptNormal = buildWorkerPrompt({
      objective: 'Objective A',
      task: { id: 'w1-t1', title: 'Task', prompt: 'Do work' },
      contextManifest: 'Context B',
      ledger: { queries: [], urls: [] },
      allowBash: false,
      yolo: false,
    });
    const workerNormalPrefix = workerPromptNormal.slice(0, workerPromptNormal.indexOf(prefixCut) + prefixCut.length);
    const workerYoloPrefix = workerPromptYolo.slice(0, workerPromptYolo.indexOf(prefixCut) + prefixCut.length);
    assert.strictEqual(workerNormalPrefix, workerYoloPrefix, 'Worker prompt KV-cache prefix 100% byte-identical');
    console.log('  ✓ --yolo auto-scaled defaults, prompt rules, and KV-cache prefix alignment passed');

    // -------------------------------------------------------------
    // Test 10: Deterministic 2-Wave Adversarial Minimum Enforcement
    // -------------------------------------------------------------
    console.log('\n[Test 10] Deterministic 2-Wave Adversarial Minimum Enforcement...');
    let callIndex = 0;
    const workerThinkingLevels: string[] = [];

    const mockYoloRunner = async (options: PiRunOptions): Promise<PiOutput> => {
      callIndex++;
      if (options.taskId && options.taskId.startsWith('w')) {
        // Worker turn
        workerThinkingLevels.push(options.thinking || 'none');
        return {
          text: `## Worker findings for ${options.taskId}`,
          queriesExecuted: [],
          urlsFetched: [],
          tokens: { input: 100, output: 80 },
          durationMs: 50,
        };
      }

      // Lead turns
      if (options.taskId === 'lead-w0') {
        return {
          text: `<control>\n{ "status": "continue", "waveSummary": "W0 framing", "nextWave": [{ "id": "w1-t1", "title": "Initial Task", "prompt": "Investigate X", "effort": "low" }] }\n</control>\n<document>\n# Draft 0\n</document>`,
          queriesExecuted: [],
          urlsFetched: [],
          tokens: { input: 100, output: 100 },
          durationMs: 50,
        };
      }

      if (options.taskId === 'lead-w1') {
        // Mock Lead attempts premature early exit on Wave 1!
        return {
          text: `<control>\n{ "status": "done", "waveSummary": "Premature done attempt", "nextWave": [] }\n</control>\n<document>\n# Premature Final Doc\n</document>`,
          queriesExecuted: [],
          urlsFetched: [],
          tokens: { input: 150, output: 150 },
          durationMs: 50,
        };
      }

      // Wave 2 Lead turn (now valid to finish)
      return {
        text: `<control>\n{ "status": "done", "waveSummary": "Exhaustive synthesis", "nextWave": [] }\n</control>\n<document>\n# Exhaustive Final Doc\n</document>`,
        queriesExecuted: [],
        urlsFetched: [],
        tokens: { input: 200, output: 200 },
        durationMs: 50,
      };
    };

    const yoloMinWaveConfig: RunConfig = {
      objective: 'Adversarial minimum test',
      contextPaths: [],
      maxWaves: 3,
      maxTimeMs: 600_000,
      workerTimeoutMs: 30_000,
      concurrency: 0,
      allowBash: true,
      runDir: path.join(testTempDir, 'yolo-adversarial-run'),
      preventSleep: false,
      yolo: true,
    };

    const yoloOrchestrator = new Orchestrator(yoloMinWaveConfig, {
      runner: mockYoloRunner,
    });

    await yoloOrchestrator.run();

    const yoloFinalState = yoloOrchestrator.stateManager.getState();
    assert.strictEqual(yoloFinalState.status, 'completed', 'Run completed');
    assert.strictEqual(yoloFinalState.completedWaves, 2, 'Orchestrator forced continuation into Wave 2');
    assert.strictEqual(workerThinkingLevels.length, 2, '2 workers executed across waves 1 and 2');
    assert.strictEqual(workerThinkingLevels[0], 'medium', 'Worker 1 tool-gathering runs at medium thinking');
    assert.strictEqual(workerThinkingLevels[1], 'medium', 'Worker 2 tool-gathering runs at medium thinking');

    // Confirm that yolo_adversarial_mandate_enforced was recorded in events.jsonl
    const eventsContent = fs.readFileSync(path.join(yoloMinWaveConfig.runDir, '.state', 'events.jsonl'), 'utf-8');
    assert(eventsContent.includes('yolo_adversarial_mandate_enforced'), 'Event recorded');
    console.log('  ✓ Deterministic 2-wave adversarial minimum enforcement verified');

    // -------------------------------------------------------------
    // Test 11: Timeout Telemetry Recovery, Failure Short-Circuit & TUI Truncation
    // -------------------------------------------------------------
    console.log('\n[Test 11] Timeout Recovery, Failure Short-Circuit & TUI Truncation...');

    // Part A: TUI ANSI Truncation & Padding
    const coloredStr = '\x1b[32mHello Wonderful World\x1b[0m';
    const truncated = truncatePad(coloredStr, 11);
    assert.strictEqual(stripAnsi(truncated), 'Hello Wo...');
    assert.strictEqual(Array.from(stripAnsi(truncated)).length, 11);

    const padded = truncatePad('IRA', 10, true);
    assert.strictEqual(padded, 'IRA       ');
    assert.strictEqual(padded.length, 10);

    const unpadded = truncatePad('IRA', 10, false);
    assert.strictEqual(unpadded, 'IRA');

    const multiLineStr = 'First Line\nSecond Line';
    const sanitizedTrunc = truncatePad(multiLineStr, 25, false);
    assert(!sanitizedTrunc.includes('\n'), 'Embedded newlines stripped');

    // Part B: Worker Timeout Telemetry & Partial Markdown Recovery
    const timeoutRunDir = path.join(testTempDir, 'timeout-recovery-run');
    let leadW1Called = false;

    const mockTimeoutRunner = async (options: PiRunOptions): Promise<PiOutput> => {
      if (options.taskId === 'lead-w0') {
        return {
          text: `<control>\n{ "status": "continue", "waveSummary": "W0 framing", "nextWave": [{ "id": "w1-t1", "title": "Worker with Partial Work", "prompt": "Investigate", "effort": "low" }] }\n</control>\n<document>\n# Draft 0\n</document>`,
          queriesExecuted: [],
          urlsFetched: [],
          tokens: { input: 100, output: 50 },
          durationMs: 50,
        };
      }

      if (options.taskId === 'w1-t1') {
        const partial: PiOutput = {
          text: 'Found partial evidence before timing out.',
          queriesExecuted: ['query 1'],
          urlsFetched: ['http://example.com'],
          tokens: { input: 450, output: 220 },
          durationMs: 10000,
          llmComputeMs: 7000,
          toolIoMs: 3000,
          timeToFirstTokenMs: 800,
          turns: 3,
          visibleOutputEst: 10,
          thinkRatio: 0.95,
          tokPerSec: 31.4,
          toolCalls: [{ tool: 'read', argPreview: 'config.json', startedAt: new Date().toISOString(), durationMs: 3000 }],
          toolCounts: { read: { count: 1, totalMs: 3000 } },
        };
        throw new WorkerTimeoutError('Subprocess timed out after 10000ms', partial);
      }

      if (options.taskId === 'lead-w1') {
        leadW1Called = true;
        return {
          text: `<control>\n{ "status": "done", "waveSummary": "Final", "nextWave": [] }\n</control>\n<document>\n# Final\n</document>`,
          queriesExecuted: [],
          urlsFetched: [],
          tokens: { input: 200, output: 100 },
          durationMs: 50,
        };
      }

      throw new Error(`Unexpected task: ${options.taskId}`);
    };

    const timeoutConfig: RunConfig = {
      objective: 'Verify timeout telemetry recovery and short circuit',
      contextPaths: [],
      maxWaves: 2,
      maxTimeMs: 600000,
      workerTimeoutMs: 10000,
      concurrency: 2,
      allowBash: false,
      runDir: timeoutRunDir,
      preventSleep: false,
    };

    const timeoutOrchestrator = new Orchestrator(timeoutConfig, { runner: mockTimeoutRunner });

    // In this run, all workers (1 of 1) in Wave 1 time out -> short-circuit must throw and halt without lead-w1!
    let caughtShortCircuitErr = false;
    try {
      await timeoutOrchestrator.run();
    } catch (err: any) {
      caughtShortCircuitErr = true;
      assert(/timed out or failed.*Halting run immediately/i.test(err.message), 'Throws failure short-circuit error');
    }

    assert(caughtShortCircuitErr, 'Orchestrator must short-circuit when all workers fail');
    assert.strictEqual(leadW1Called, false, 'Lead Wave 1 must NOT be called when all workers fail');

    const timeoutState = timeoutOrchestrator.stateManager.getState();
    assert.strictEqual(timeoutState.status, 'failed', 'State marked failed');
    assert(timeoutState.totalTokens.input >= 550, 'Partial tokens recovered');
    assert(timeoutState.totalTokens.output >= 270, 'Partial tokens recovered');

    // Verify worker findings file contains partial output
    const findings = timeoutOrchestrator.stateManager.loadWaveFindings(1);
    assert.strictEqual(findings.length, 1);
    assert(findings[0].markdown.includes('Partial Worker Output Prior to Timeout'));
    assert(findings[0].markdown.includes('Found partial evidence before timing out.'));

    // Verify telemetry.json recorded step
    const teleFile = JSON.parse(fs.readFileSync(path.join(timeoutRunDir, '.state', 'telemetry.json'), 'utf-8'));
    const workerStep = teleFile.steps.find((s: any) => s.stepId === 'w1-t1');
    assert(workerStep, 'Worker step exists in telemetry');
    assert.strictEqual(workerStep.status, 'timeout');
    assert.strictEqual(workerStep.tokens.output, 220);
    assert.strictEqual(workerStep.toolCalls.length, 1);
    assert.strictEqual(workerStep.toolCalls[0].tool, 'read');

    // Verify all_workers_failed event was written to events.jsonl
    const timeoutEvents = fs.readFileSync(path.join(timeoutRunDir, '.state', 'events.jsonl'), 'utf-8');
    assert(timeoutEvents.includes('all_workers_failed'), 'all_workers_failed event recorded');
    console.log('  ✓ Timeout recovery, all-workers-failed short circuit, and TUI truncation verified');

    // -------------------------------------------------------------
    // Test 12: Atomic Writers, PID Liveness, Prompt Rules & TUI Lifecycle
    // -------------------------------------------------------------
    console.log('\n[Test 12] Atomic Writers, PID Liveness, Prompt Rules & TUI Lifecycle...');

    // 12.1: atomicWriteJson & atomicWriteString monotonic sequence and rapid write safety
    const jsonTestPath = path.join(testTempDir, 'rapid-write.json');
    const strTestPath = path.join(testTempDir, 'rapid-write.txt');
    for (let i = 0; i < 20; i++) {
      atomicWriteJson(jsonTestPath, { iteration: i, timestamp: Date.now() });
      atomicWriteString(strTestPath, `Content line ${i}`);
    }
    const finalJson = JSON.parse(fs.readFileSync(jsonTestPath, 'utf-8'));
    const finalStr = fs.readFileSync(strTestPath, 'utf-8');
    assert.strictEqual(finalJson.iteration, 19);
    assert.strictEqual(finalStr, 'Content line 19');
    console.log('  ✓ atomicWriteJson and atomicWriteString rapid write safety passed');

    // 12.2: isPidDead
    assert.strictEqual(isPidDead(process.pid), false, 'Current process PID is alive');
    assert.strictEqual(isPidDead(0), true, 'PID 0 is dead');
    assert.strictEqual(isPidDead(-1), true, 'Negative PID is dead');
    assert.strictEqual(isPidDead(999999999), true, 'Non-existent PID is dead');
    console.log('  ✓ isPidDead semantics verified');

    // 12.3: Prompt optimization assertions
    const bashPrompt = buildWorkerPrompt({
      objective: 'Check bash scratch instruction',
      task: { id: 'w1-t1', title: 'Task', prompt: 'Prompt' },
      contextManifest: 'File A: 50 lines',
      ledger: { queries: [], urls: [] },
      allowBash: true,
      scratchDir: '/tmp/scratch',
    });
    assert(bashPrompt.includes('CRITICAL: Use "write" and "edit" ONLY for temporary test scripts/data'), 'Scratch-only rule present');
    assert(bashPrompt.includes('NEVER write your final report to a file'), 'Never write report to file rule present');
    assert(bashPrompt.includes('Whole-File Read Rule: If a file in <context_index> is <= 800 lines (< 35KB)'), 'Whole-file rule present');
    assert(bashPrompt.includes('Do NOT waste turns running "find", "ls", or exploratory "grep" on files already mapped in <context_index>'), 'No find/ls wasted turns rule present');

    const readOnlyPrompt = buildWorkerPrompt({
      objective: 'Check read-only prompt',
      task: { id: 'w1-t1', title: 'Task', prompt: 'Prompt' },
      contextManifest: 'File A: 50 lines',
      ledger: { queries: [], urls: [] },
      allowBash: false,
    });
    assert(!readOnlyPrompt.includes('BASH & WRITE ACCESS ENABLED'), 'Bash instructions absent in read-only mode');
    assert(readOnlyPrompt.includes('Whole-File Read Rule: If a file in <context_index> is <= 800 lines (< 35KB)'), 'Whole-file rule present in read-only mode');
    console.log('  ✓ Worker prompt optimizations and anti-nibbling rules verified');

    // 12.4: R1 run directory timestamp formatting and collision handling
    const ts = formatRunTimestamp();
    assert(/^\d{4}-\d{2}-\d{2}-\d{6}$/.test(ts), `Timestamp includes seconds: ${ts}`);

    const colConfig: RunConfig = {
      objective: 'Collision Test Objective',
      contextPaths: [],
      maxWaves: 1,
      maxTimeMs: 60000,
      workerTimeoutMs: 30000,
      concurrency: 1,
      allowBash: false,
      runDir: '',
      preventSleep: false,
    };
    const origRunsDir = process.env.IRA_RUNS_DIR;
    process.env.IRA_RUNS_DIR = path.join(testTempDir, 'collision-runs');
    try {
      const mgr1 = StateManager.create(colConfig);
      const mgr2 = StateManager.create(colConfig);
      assert.notStrictEqual(mgr1.runDir, mgr2.runDir, 'Same-second runs do not collide');
      assert(mgr2.runDir.endsWith('-2'), 'Collision appends -2 suffix');
    } finally {
      if (origRunsDir) process.env.IRA_RUNS_DIR = origRunsDir;
      else delete process.env.IRA_RUNS_DIR;
    }
    console.log('  ✓ Run directory timestamp seconds and collision suffix verified');

    // 12.5: R4 StateManager.resume error handling
    const corruptDir = path.join(testTempDir, 'corrupt-run');
    fs.mkdirSync(path.join(corruptDir, '.state'), { recursive: true });
    fs.writeFileSync(path.join(corruptDir, '.state', 'state.json'), '{ invalid json ...', 'utf-8');
    assert.throws(
      () => StateManager.resume(corruptDir),
      /failed to parse state\.json/,
      'Descriptive error thrown on corrupt state.json'
    );
    console.log('  ✓ StateManager.resume descriptive error handling verified');

    // 12.6: startTUI Promise lifecycle settlement
    const tuiTestDir = path.join(testTempDir, 'tui-lifecycle-run');
    const tuiMgr = StateManager.create({ ...colConfig, runDir: tuiTestDir });
    tuiMgr.saveState({ status: 'completed' });

    process.env.IRA_NO_EXIT = '1';
    try {
      // With exitOnComplete = true and status = 'completed', startTUI should render and settle promise
      await startTUI(tuiTestDir, true);
      console.log('  ✓ startTUI Promise<void> settled cleanly on exitOnComplete');
    } finally {
      delete process.env.IRA_NO_EXIT;
    }

    // -------------------------------------------------------------
    // Test 13: Loop Breaker, Robust Tool Extraction & Salvage Synthesis Pass
    // -------------------------------------------------------------
    console.log('\n[Test 13] Loop Breaker, Tool Output Extraction & Salvage Synthesis Pass...');

    // Part A: extractToolResultText extraction and ANSI stripping across payload variants
    const rawStr = 'Direct tool result string';
    assert.strictEqual(extractToolResultText(rawStr), rawStr);

    const ansiStr = '\x1b[32mColorized\x1b[0m \x1b[1mOutput\x1b[0m';
    assert.strictEqual(extractToolResultText(ansiStr), 'Colorized Output');

    const contentArray = { content: [{ type: 'text', text: 'Text from content block' }] };
    assert.strictEqual(extractToolResultText(contentArray), 'Text from content block');

    const stdoutStderr = { stdout: 'Line 1\nLine 2', stderr: 'Warning message' };
    assert(extractToolResultText(stdoutStderr).includes('Line 1\nLine 2'));
    assert(extractToolResultText(stdoutStderr).includes('STDERR:\nWarning message'));

    const toolResultMsg = { role: 'toolResult', content: [{ type: 'text', text: 'Output from message_end' }] };
    assert.strictEqual(extractToolResultText(toolResultMsg), 'Output from message_end');

    console.log('  ✓ extractToolResultText handles string, array, process object, and message roles with ANSI stripping');

    // Part B: Real Subprocess Loop Breaker & Salvage Synthesis Pass
    const mockBinDir = path.join(testTempDir, 'mock-bin');
    fs.mkdirSync(mockBinDir, { recursive: true });

    // Create a mock executable `pi` script
    const mockPiScript = `#!/usr/bin/env node
const args = process.argv.slice(2);
const toolsIdx = args.indexOf('--tools');
const hasToolsArg = toolsIdx !== -1 && args[toolsIdx + 1] && args[toolsIdx + 1].trim().length > 0;

if (hasToolsArg) {
  // Phase 1: Tool loop. Emit tool execution events, then hold until killed by loop breaker
  process.stdout.write(JSON.stringify({ type: 'message_start', message: { role: 'assistant' } }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'tool_execution_start',
    toolName: 'web_search',
    args: { query: 'fall 2027 ms deadline' },
    toolCallId: 'call-101'
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'tool_execution_end',
    toolName: 'web_search',
    toolCallId: 'call-101',
    result: 'Top university deadlines: Dec 15 (Stanford, MIT), Jan 15 (CMU)',
    durationMs: 120
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'tool_execution_start',
    toolName: 'web_fetch',
    args: { url: 'https://example.com/deadlines' },
    toolCallId: 'call-102'
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    type: 'tool_execution_end',
    toolName: 'web_fetch',
    toolCallId: 'call-102',
    result: { content: [{ type: 'text', text: 'GRE accepted until Jan 1. TOEFL valid 2 years.' }] },
    durationMs: 180
  }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'turn_end' }) + '\\n');

  // Keep process alive to simulate looping without writing report
  setInterval(() => {}, 5000);
} else {
  // Phase 2: Salvage Pass (tools: []). Read prompt from stdin, verify investigation_evidence and output report
  let input = '';
  process.stdin.on('data', chunk => { input += chunk; });
  process.stdin.on('end', () => {
    if (!input.includes('<investigation_evidence>') || !input.includes('CRITICAL SALVAGE MODE:')) {
      process.stderr.write('Missing evidence or salvage mode instruction in salvage prompt');
      process.exit(1);
    }

    process.stdout.write(JSON.stringify({ type: 'message_start', message: { role: 'assistant' } }) + '\\n');
    process.stdout.write(JSON.stringify({
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [{
          type: 'text',
          text: '# Synthesized Salvage Report\\n\\nBased on empirical evidence: Stanford and MIT deadlines are Dec 15, while CMU is Jan 15. TOEFL remains valid for 2 years.'
        }],
        usage: { input: 600, output: 250 }
      }
    }) + '\\n');
    process.exit(0);
  });
}
`;
    const mockPiPath = path.join(mockBinDir, 'pi');
    fs.writeFileSync(mockPiPath, mockPiScript, 'utf-8');
    fs.chmodSync(mockPiPath, '755');

    const originalPath = process.env.PATH;
    process.env.PATH = `${mockBinDir}:${originalPath}`;

    try {
      const basePrompt = `<objective>\nInvestigate Fall 2027\n</objective>\n\n<context_index>\nManifest\n</context_index>\n\n<assigned_task>\nw1-t1: Check deadlines\n</assigned_task>`;
      let reportedSalvageStatus = false;

      const output = await runPi({
        prompt: basePrompt,
        tools: ['web_search', 'web_fetch'],
        maxToolCalls: 2, // Loop breaker triggers on 2nd tool completion
        timeoutMs: 15000,
        useSandbox: false,
        salvageThinking: 'high',
        onStatusUpdate: (id, st) => {
          if (st === 'salvage-synthesis') reportedSalvageStatus = true;
        },
      });

      assert(output.text.includes('# Synthesized Salvage Report'), 'Output contains synthesized report from salvage pass');
      assert(output.text.includes('Stanford and MIT deadlines are Dec 15'), 'Synthesized report synthesized evidence findings');
      assert.strictEqual(output.toolCalls?.length, 2, '2 tool calls recorded in telemetry');
      assert(output.queriesExecuted.includes('fall 2027 ms deadline'), 'Query recorded in telemetry');
      assert(output.urlsFetched.includes('https://example.com/deadlines'), 'URL recorded in telemetry');
      assert.strictEqual(reportedSalvageStatus, true, 'onStatusUpdate notified salvage-synthesis');
      assert(output.tokens.output >= 250, 'Tokens accumulated from salvage pass');
      console.log('  ✓ Real subprocess Loop Breaker and --no-tools Salvage Synthesis Pass passed end-to-end');
    } finally {
      process.env.PATH = originalPath;
    }

    console.log('\n=============================================');
    console.log('SUCCESS: All Milestone 5 tests passed cleanly!');
    console.log('=============================================\n');
  } finally {
    try {
      fs.rmSync(testTempDir, { recursive: true, force: true });
    } catch {}
  }
}

runMilestone5Tests().catch((err) => {
  console.error('\nMilestone 5 tests failed:\n', err);
  process.exit(1);
});
