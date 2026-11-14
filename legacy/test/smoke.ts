import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runPi } from '../src/pi-runner.js';
import { writeSeatbeltProfile, buildPiCommand } from '../src/sandbox.js';
import { sleepManager } from '../src/sleep.js';
import { spawnSync } from 'node:child_process';

async function main() {
  console.log('=== IRA Milestone 1 Smoke Test ===\n');

  // 1. Sleep Lock Verification
  console.log('[1/4] Verifying macOS caffeinate sleep lock...');
  const lockStarted = sleepManager.start(true);
  console.log(`  Sleep lock started: ${lockStarted}, active: ${sleepManager.isActive()}`);
  if (process.platform === 'darwin' && !sleepManager.isActive()) {
    throw new Error('Expected sleep lock to be active on darwin');
  }
  sleepManager.stop();
  console.log(`  Sleep lock stopped, active: ${sleepManager.isActive()}`);

  // 2. Setup Sandbox & Run Directory
  console.log('\n[2/4] Setting up run workspace & compiling Seatbelt profile...');
  const testRunDir = path.join(os.tmpdir(), `ira-smoke-${Date.now()}`);
  fs.mkdirSync(testRunDir, { recursive: true });

  const seatbeltPath = writeSeatbeltProfile(testRunDir);
  console.log(`  Run dir: ${testRunDir}`);
  console.log(`  Seatbelt profile: ${seatbeltPath}`);

  // 3. Test Sandbox File System Constraints
  console.log('\n[3/4] Testing sandbox write restrictions...');
  const forbiddenFile = path.join(os.homedir(), `ira_forbidden_${Date.now()}.tmp`);
  const scratchFile = path.join(testRunDir, '.state', 'scratch', 'allowed.tmp');

  // Attempt write to forbidden home directory path under sandbox-exec
  const forbiddenCmd = buildPiCommand(
    ['-e', `fs.writeFileSync('${forbiddenFile}', 'bad')`],
    seatbeltPath,
    true
  );
  // Using node inside sandbox to test profile boundaries
  const testForbidden = spawnSync(
    '/usr/bin/sandbox-exec',
    ['-f', seatbeltPath, process.execPath, '-e', `require('fs').writeFileSync('${forbiddenFile}', 'bad')`],
    { encoding: 'utf-8' }
  );

  if (testForbidden.status === 0 && fs.existsSync(forbiddenFile)) {
    try { fs.unlinkSync(forbiddenFile); } catch {}
    throw new Error(`Sandbox FAILED: was able to write to forbidden home dir: ${forbiddenFile}`);
  }
  console.log(`  Sandbox successfully blocked forbidden write to ${forbiddenFile} (exit code: ${testForbidden.status})`);

  // Attempt write to allowed scratch path under sandbox-exec
  const testAllowed = spawnSync(
    '/usr/bin/sandbox-exec',
    ['-f', seatbeltPath, process.execPath, '-e', `require('fs').writeFileSync('${scratchFile}', 'good')`],
    { encoding: 'utf-8' }
  );
  if (testAllowed.status !== 0 || !fs.existsSync(scratchFile)) {
    throw new Error(`Sandbox FAILED: write to scratch dir was blocked: ${testAllowed.stderr}`);
  }
  console.log(`  Sandbox successfully allowed write to scratch workspace: ${scratchFile}`);

  // 4. Parallel Worker Execution against Splash Server
  console.log('\n[4/4] Spawning 2 parallel workers under sandbox-exec against local Splash daemon...');
  const packageJsonPath = path.resolve('package.json');
  const statusUpdates: Array<{ taskId: string; status: string; time: number }> = [];

  const startTime = Date.now();

  const w1Promise = runPi({
    taskId: 'w1-t1',
    prompt: 'Concisely summarize the 3 main principles of Unix philosophy in 3 bullet points.',
    thinking: 'low',
    tools: '',
    seatbeltPath,
    useSandbox: true,
    cwd: testRunDir,
    onStatusUpdate: (taskId, status) => {
      console.log(`  [Update] ${taskId}: ${status}`);
      statusUpdates.push({ taskId, status, time: Date.now() - startTime });
    },
  });

  const w2Promise = runPi({
    taskId: 'w1-t2',
    prompt: `Use the read tool to inspect "${packageJsonPath}". What is the package name and what are its scripts? Answer in markdown.`,
    thinking: 'low',
    tools: 'read',
    seatbeltPath,
    useSandbox: true,
    cwd: testRunDir,
    onStatusUpdate: (taskId, status) => {
      console.log(`  [Update] ${taskId}: ${status}`);
      statusUpdates.push({ taskId, status, time: Date.now() - startTime });
    },
  });

  console.log('  Both workers launched concurrently. Awaiting responses...');
  const [w1Result, w2Result] = await Promise.all([w1Promise, w2Promise]);
  const totalElapsed = Date.now() - startTime;

  console.log(`\nAll workers finished in ${totalElapsed}ms!`);

  // Validate Worker 1 (Reasoning, no tools)
  console.log('\n--- Worker 1 Result (w1-t1) ---');
  console.log(`Duration: ${w1Result.durationMs}ms`);
  console.log(`Tokens: input=${w1Result.tokens.input}, output=${w1Result.tokens.output}`);
  console.log(`Output preview:\n${w1Result.text.slice(0, 200)}...\n`);

  if (!w1Result.text || w1Result.text.length < 20) {
    throw new Error('Worker 1 produced insufficient output');
  }
  if (/<think>/i.test(w1Result.text)) {
    throw new Error('Worker 1 leaked <think> tags in final output');
  }

  // Validate Worker 2 (Tool use: read package.json)
  console.log('--- Worker 2 Result (w1-t2) ---');
  console.log(`Duration: ${w2Result.durationMs}ms`);
  console.log(`Tokens: input=${w2Result.tokens.input}, output=${w2Result.tokens.output}`);
  console.log(`Output preview:\n${w2Result.text.slice(0, 200)}...\n`);

  if (!w2Result.text || !w2Result.text.includes('ira')) {
    throw new Error('Worker 2 output did not mention "ira" from package.json');
  }
  if (/<think>/i.test(w2Result.text)) {
    throw new Error('Worker 2 leaked <think> tags in final output');
  }

  const w2UsedRead = statusUpdates.some((u) => u.taskId === 'w1-t2' && u.status === 'read');
  console.log(`Worker 2 tool status update received: ${w2UsedRead}`);
  if (!w2UsedRead) {
    console.warn('Warning: onStatusUpdate for "read" was not caught, checking output confirmation');
  }

  // Clean up
  try {
    fs.rmSync(testRunDir, { recursive: true, force: true });
  } catch {}

  console.log('\nSUCCESS! Milestone 1 smoke test passed completely.\n');
}

main().catch((err) => {
  console.error('\nSmoke test failed with error:\n', err);
  process.exit(1);
});
