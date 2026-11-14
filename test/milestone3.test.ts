import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert';
import { execSync } from 'node:child_process';

import { parseDuration, formatDuration, formatTokens } from '../src/cli.js';
import { Orchestrator } from '../src/orchestrator.js';
import { StateManager } from '../src/state.js';
import type { RunConfig, WorkerTask, PiRunOptions, PiOutput } from '../src/types.js';

async function runMilestone3Tests() {
  console.log('=== Running IRA Milestone 3 Test Suite ===\n');

  const testTempDir = path.join(os.tmpdir(), `ira-m3-test-${Date.now()}`);
  fs.mkdirSync(testTempDir, { recursive: true });

  try {
    // -------------------------------------------------------------
    // Test 1: Duration & Formatting Helpers
    // -------------------------------------------------------------
    console.log('[Test 1] Duration Parsing & Formatting...');
    assert.strictEqual(parseDuration('30s', 0), 30_000);
    assert.strictEqual(parseDuration('15m', 0), 900_000);
    assert.strictEqual(parseDuration('4h', 0), 14_400_000);
    assert.strictEqual(parseDuration('1d', 0), 86_400_000);
    assert.strictEqual(parseDuration('500', 0), 500);
    assert.strictEqual(parseDuration(undefined, 10_000), 10_000);

    assert.strictEqual(formatDuration(90_000), '01m 30s');
    assert.strictEqual(formatDuration(3_720_000), '01h 02m');
    assert.strictEqual(formatTokens(8_420), '8.4k');
    assert.strictEqual(formatTokens(420), '420');
    console.log('  ✓ Duration parsing and formatting passed');

    // -------------------------------------------------------------
    // Test 2: Proportional Synthesis Reserve Calculation
    // -------------------------------------------------------------
    console.log('\n[Test 2] Proportional Synthesis Reserve...');
    const shortRunConfig: RunConfig = {
      objective: 'Short testing run',
      contextPaths: [],
      maxWaves: 2,
      maxTimeMs: 120_000, // 2 minutes total
      workerTimeoutMs: 600_000,
      concurrency: 1,
      allowBash: false,
      runDir: path.join(testTempDir, 'short-run'),
      preventSleep: false,
    };

    const orchestratorShort = new Orchestrator(shortRunConfig);
    const reserveMs = orchestratorShort.getReserveMs();
    // 25% of 120,000 is 30,000 (< 120,000)
    assert.strictEqual(reserveMs, 30_000, 'Proportional reserve for 2m run should be 30s, not 2m');
    assert(orchestratorShort.getWorkerTimeoutMs() >= 30_000, 'Worker timeout has 30s lower bound');
    console.log('  ✓ Proportional synthesis reserve passed');

    // -------------------------------------------------------------
    // Test 3: Bounded Concurrency Pool Execution
    // -------------------------------------------------------------
    console.log('\n[Test 3] Bounded Concurrency Pool Execution...');
    let activeWorkers = 0;
    let maxObservedActiveWorkers = 0;
    const executedTaskIds: string[] = [];

    const mockWorkerRunner = async (options: PiRunOptions): Promise<PiOutput> => {
      activeWorkers++;
      maxObservedActiveWorkers = Math.max(maxObservedActiveWorkers, activeWorkers);
      executedTaskIds.push(options.taskId || 'unknown');

      // Small async delay to simulate execution overlap
      await new Promise((r) => setTimeout(r, 25));

      activeWorkers--;
      return {
        text: `Findings for ${options.taskId}`,
        queriesExecuted: [`query-${options.taskId}`],
        urlsFetched: [`https://example.com/${options.taskId}`],
        tokens: { input: 100, output: 50 },
        durationMs: 25,
      };
    };

    const poolTasks: WorkerTask[] = Array.from({ length: 6 }, (_, i) => ({
      id: `w1-t${i + 1}`,
      title: `Task ${i + 1}`,
      prompt: `Prompt ${i + 1}`,
    }));

    const poolConfig: RunConfig = {
      objective: 'Pool testing',
      contextPaths: [],
      maxWaves: 1,
      maxTimeMs: 60_000,
      workerTimeoutMs: 10_000,
      concurrency: 2, // Max 2 parallel
      allowBash: false,
      runDir: path.join(testTempDir, 'pool-run'),
      preventSleep: false,
    };

    const poolOrchestrator = new Orchestrator(poolConfig, {
      runner: mockWorkerRunner,
    });

    // Manually test runWorkerPool through orchestrator
    const poolResults = await (poolOrchestrator as any).runWorkerPool(poolTasks, 5000);
    assert.strictEqual(poolResults.length, 6, 'All 6 pool tasks completed');
    assert(maxObservedActiveWorkers <= 2, `Max active workers (${maxObservedActiveWorkers}) exceeded concurrency limit of 2`);
    assert.strictEqual(executedTaskIds.length, 6, 'All tasks executed');
    console.log('  ✓ Concurrency pool limiter passed');

    // -------------------------------------------------------------
    // Test 4: Empty-Wave & Lead Retry Guard
    // -------------------------------------------------------------
    console.log('\n[Test 4] Empty-Wave & Lead Retry Guards...');
    let leadCallCount = 0;

    const mockRetryRunner = async (options: PiRunOptions): Promise<PiOutput> => {
      leadCallCount++;
      if (leadCallCount === 1) {
        // Fail on first attempt
        throw new Error('Simulated transient model error');
      }
      // Succeed on retry with empty nextWave but status "continue"
      return {
        text: `<control>\n{ "status": "continue", "waveSummary": "Recovered", "nextWave": [] }\n</control>\n<document>\n# Document content\n</document>`,
        queriesExecuted: [],
        urlsFetched: [],
        tokens: { input: 100, output: 100 },
        durationMs: 10,
      };
    };

    const retryConfig: RunConfig = {
      objective: 'Retry and empty wave test',
      contextPaths: [],
      maxWaves: 3,
      maxTimeMs: 60_000,
      workerTimeoutMs: 10_000,
      concurrency: 0,
      allowBash: false,
      runDir: path.join(testTempDir, 'retry-run'),
      preventSleep: false,
    };

    const retryOrchestrator = new Orchestrator(retryConfig, {
      runner: mockRetryRunner,
    });

    const finalDoc = await retryOrchestrator.run();
    assert(fs.existsSync(finalDoc), 'Final output.md generated');
    assert.strictEqual(leadCallCount, 2, 'Lead turn retried exactly once after transient failure');
    assert.strictEqual(
      retryOrchestrator.stateManager.getState().status,
      'completed',
      'Orchestrator completed despite Lead returning continue with nextWave: []'
    );
    console.log('  ✓ Empty-wave and Lead retry guards passed');

    // -------------------------------------------------------------
    // Test 5: Hard Budget Override Verification
    // -------------------------------------------------------------
    console.log('\n[Test 5] Hard Budget Override...');
    // Lead prompt tries to keep continuing forever despite maxWaves = 1
    const unrulyLeadRunner = async (options: PiRunOptions): Promise<PiOutput> => {
      return {
        text: `<control>\n{ "status": "continue", "waveSummary": "Wants to keep going", "nextWave": [{ "id": "illegal-w2", "title": "Illegal", "prompt": "bad" }] }\n</control>\n<document>\n# Final Document\n</document>`,
        queriesExecuted: [],
        urlsFetched: [],
        tokens: { input: 50, output: 50 },
        durationMs: 5,
      };
    };

    const budgetConfig: RunConfig = {
      objective: 'Budget override test',
      contextPaths: [],
      maxWaves: 1, // Cap at wave 1
      maxTimeMs: 60_000,
      workerTimeoutMs: 10_000,
      concurrency: 0,
      allowBash: false,
      runDir: path.join(testTempDir, 'budget-run'),
      preventSleep: false,
    };

    const budgetOrchestrator = new Orchestrator(budgetConfig, {
      runner: unrulyLeadRunner,
    });

    await budgetOrchestrator.run();
    const budgetState = budgetOrchestrator.stateManager.getState();
    assert.strictEqual(budgetState.status, 'completed', 'Run completed cleanly');
    assert.strictEqual(budgetState.completedWaves, 1, 'Completed exactly at maxWaves');
    assert.strictEqual(budgetState.pendingWaveTasks.length, 0, 'Hard budget cleared pendingWaveTasks');
    console.log('  ✓ Hard budget override passed');

    // -------------------------------------------------------------
    // Test 6: Exact --resume Mid-Wave Recovery (Failure Stub Re-run)
    // -------------------------------------------------------------
    console.log('\n[Test 6] Exact --resume State Machine Recovery...');
    const resumeTestDir = path.join(testTempDir, 'resume-run');
    const initialConfig: RunConfig = {
      objective: 'Resume recovery test',
      contextPaths: [],
      maxWaves: 2,
      maxTimeMs: 120_000,
      workerTimeoutMs: 10_000,
      concurrency: 0,
      allowBash: false,
      runDir: resumeTestDir,
      preventSleep: false,
    };

    // 1. Manually set up an interrupted wave 1 state with 2 tasks:
    // - t1: successfully completed
    // - t2: failure stub (Status: TIMEOUT/FAILED)
    const initialMgr = StateManager.create(initialConfig);
    initialMgr.writeDocument('# Wave 0 Initial Document', 0);
    initialMgr.saveWorkerFinding(1, 'w1-t1', '# Valid Findings for Task 1\nSuccess.');
    initialMgr.saveWorkerFinding(
      1,
      'w1-t2',
      '# Task Failed: Task 2\nTask ID: w1-t2\nStatus: TIMEOUT/FAILED\nError: timed out'
    );

    initialMgr.saveState({
      currentWave: 1,
      pendingWaveTasks: [
        { id: 'w1-t1', title: 'Task 1', prompt: 'Prompt 1' },
        { id: 'w1-t2', title: 'Task 2', prompt: 'Prompt 2' },
      ],
      status: 'interrupted',
    });

    const resumedWorkerRuns: string[] = [];

    const resumeRunner = async (options: PiRunOptions): Promise<PiOutput> => {
      const taskId = options.taskId || 'lead';
      resumedWorkerRuns.push(taskId);

      if (taskId.startsWith('lead')) {
        return {
          text: `<control>\n{ "status": "done", "waveSummary": "All tasks synthesized", "nextWave": [] }\n</control>\n<document>\n# Complete Resumed Deliverable\n</document>`,
          queriesExecuted: [],
          urlsFetched: [],
          tokens: { input: 100, output: 100 },
          durationMs: 10,
        };
      }

      return {
        text: `Successfully resolved ${taskId} on retry`,
        queriesExecuted: [],
        urlsFetched: [],
        tokens: { input: 50, output: 50 },
        durationMs: 10,
      };
    };

    const resumedOrchestrator = new Orchestrator(initialConfig, {
      runner: resumeRunner,
      stateManager: initialMgr,
    });

    await resumedOrchestrator.run();

    // Verify task execution:
    // - w1-t1 should NOT have run (already completed)
    // - w1-t2 MUST have run (failure stub re-run)
    // - lead-w1 MUST have run
    assert(!resumedWorkerRuns.includes('w1-t1'), 'Completed task w1-t1 was skipped');
    assert(resumedWorkerRuns.includes('w1-t2'), 'Failed task w1-t2 was retried on resume');
    assert(resumedWorkerRuns.some((id) => id.startsWith('lead')), 'Lead synthesis ran');

    const finalState = initialMgr.getState();
    assert.strictEqual(finalState.status, 'completed', 'State transitioned to completed');
    console.log('  ✓ Mid-wave --resume recovery and failure stub retry passed');

    // -------------------------------------------------------------
    // Test 7: CLI Binary Help Check
    // -------------------------------------------------------------
    console.log('\n[Test 7] CLI Binary Help Output...');
    const helpOutput = execSync('node dist/bin/ira.js --help', { encoding: 'utf-8' });
    assert(helpOutput.includes('Usage: ira [options]'), 'CLI usage string matches');
    assert(helpOutput.includes('--resume <run-dir>'), 'Resume option listed');
    assert(helpOutput.includes('--max-waves <n>'), 'Max waves option listed');
    assert(helpOutput.includes('--allow-bash'), 'Allow bash option listed');
    console.log('  ✓ CLI Binary help contract verified');

    console.log('\n=============================================');
    console.log('SUCCESS: All Milestone 3 tests passed cleanly!');
    console.log('=============================================\n');
  } finally {
    try {
      fs.rmSync(testTempDir, { recursive: true, force: true });
    } catch {}
  }
}

runMilestone3Tests().catch((err) => {
  console.error('\nMilestone 3 tests failed:\n', err);
  process.exit(1);
});
