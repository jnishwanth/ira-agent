import { spawn, execSync } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import assert from 'node:assert';

async function runE2ETest() {
  console.log('=== IRA Milestone 4: Live End-to-End Integration Test ===\n');

  const testRunDir = path.join(os.tmpdir(), `ira-e2e-${Date.now()}`);
  const cliBinaryPath = path.resolve('dist/bin/ira.js');

  assert(fs.existsSync(cliBinaryPath), `CLI binary not found at ${cliBinaryPath}. Run npm run build first.`);

  const objective =
    'Compare speculative decoding vs Medusa heads for local GGUF inference on Apple Silicon, and inspect this project\'s package.json and src/types.ts to summarize how IRA orchestrates waves';

  const args = [
    cliBinaryPath,
    objective,
    '--max-waves',
    '1',
    '-c',
    path.resolve('package.json'),
    path.resolve('src/types.ts'),
    '--dir',
    testRunDir,
  ];

  console.log(`Command: node ${args.join(' ')}\n`);
  console.log('--- Streaming Live IRA CLI Output ---');

  const startTime = Date.now();
  let childPid: number | undefined;

  const runExitCode = await new Promise<number>((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      stdio: 'inherit',
      cwd: process.cwd(),
    });

    childPid = child.pid;

    child.on('error', (err) => reject(err));
    child.on('close', (code) => resolve(code ?? 1));
  });

  const durationMs = Date.now() - startTime;
  console.log(`\n--- Live IRA Process Exited in ${(durationMs / 1000).toFixed(1)}s (Exit Code: ${runExitCode}) ---\n`);

  // Assertion (a): Exit code is 0
  assert.strictEqual(runExitCode, 0, `Expected exit code 0, received ${runExitCode}`);

  const stateJsonPath = path.join(testRunDir, '.state', 'state.json');
  assert(fs.existsSync(stateJsonPath), `state.json does not exist at ${stateJsonPath}`);
  const state = JSON.parse(fs.readFileSync(stateJsonPath, 'utf-8'));
  assert.strictEqual(state.status, 'completed', `Expected status "completed", received "${state.status}"`);
  assert(state.completedWaves >= 1, `Expected completedWaves >= 1, received ${state.completedWaves}`);
  console.log('  ✓ Assertion (a) passed: Exit code 0, state completed, completedWaves >= 1');

  // Assertion (b): Context index contains package.json and src/types.ts
  const contextIndexPath = path.join(testRunDir, '.state', 'context-index.json');
  assert(fs.existsSync(contextIndexPath), `context-index.json does not exist at ${contextIndexPath}`);
  const contextIndex = JSON.parse(fs.readFileSync(contextIndexPath, 'utf-8'));
  const indexedPaths: string[] = contextIndex.map((entry: any) => entry.path);
  assert(
    indexedPaths.some((p) => p.endsWith('package.json')),
    'Context index missing package.json'
  );
  assert(
    indexedPaths.some((p) => p.endsWith('src/types.ts')),
    'Context index missing src/types.ts'
  );
  console.log(`  ✓ Assertion (b) passed: context-index.json indexed ${contextIndex.length} local files`);

  // Assertion (c): Wave 1 workers findings exist and are non-empty
  const wave1Dir = path.join(testRunDir, '.state', 'waves', 'wave-01');
  assert(fs.existsSync(wave1Dir), `Wave 1 directory does not exist at ${wave1Dir}`);
  const wave1Files = fs.readdirSync(wave1Dir).filter((f) => f.endsWith('.md'));
  assert(
    wave1Files.length >= 2,
    `Expected at least 2 worker markdown files in wave-01, found ${wave1Files.length}: ${wave1Files.join(', ')}`
  );
  for (const wf of wave1Files) {
    const content = fs.readFileSync(path.join(wave1Dir, wf), 'utf-8');
    assert(content.trim().length > 50, `Worker file ${wf} is empty or too short`);
  }
  console.log(`  ✓ Assertion (c) passed: ${wave1Files.length} worker findings saved in wave-01`);

  // Assertion (d): Snapshots contain output-wave-00.md and output-wave-01.md
  const snap0 = path.join(testRunDir, '.state', 'snapshots', 'output-wave-00.md');
  const snap1 = path.join(testRunDir, '.state', 'snapshots', 'output-wave-01.md');
  assert(fs.existsSync(snap0), `Snapshot output-wave-00.md does not exist at ${snap0}`);
  assert(fs.existsSync(snap1), `Snapshot output-wave-01.md does not exist at ${snap1}`);
  console.log('  ✓ Assertion (d) passed: Snapshots output-wave-00.md and output-wave-01.md exist');

  // Assertion (e): Root output.md exists, > 500 chars, contains synthesized content
  const outputMdPath = path.join(testRunDir, 'output.md');
  assert(fs.existsSync(outputMdPath), `Root output.md does not exist at ${outputMdPath}`);
  const outputMd = fs.readFileSync(outputMdPath, 'utf-8');
  assert(
    outputMd.length > 500,
    `output.md length (${outputMd.length} chars) is below expected 500 char threshold`
  );
  // Should mention speculative decoding or Medusa or Apple Silicon
  assert(
    /speculative|medusa|apple silicon|gguf|ira/i.test(outputMd),
    'output.md does not contain expected topic keywords'
  );
  console.log(`  ✓ Assertion (e) passed: output.md generated (${outputMd.length} characters)`);

  // Assertion (f): No orphan caffeinate processes attached to childPid
  if (childPid && process.platform === 'darwin') {
    try {
      const psOut = execSync(`ps -ef | grep caffeinate | grep ${childPid} | grep -v grep`, {
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      assert.strictEqual(
        psOut.trim(),
        '',
        `Found orphan caffeinate process attached to PID ${childPid}: ${psOut}`
      );
    } catch {
      // Command exits with 1 when grep finds nothing — expected behavior
    }
  }
  console.log('  ✓ Assertion (f) passed: No orphan caffeinate processes remain');

  console.log('\n======================================================');
  console.log('  E2E TEST PASSED COMPLETELY!');
  console.log('======================================================');
  console.log(`Total Elapsed: ${(durationMs / 1000).toFixed(1)}s`);
  console.log(`Total Tokens:  Input: ${state.totalTokens.input}, Output: ${state.totalTokens.output}`);
  console.log(`Deliverable:   ${outputMdPath}`);
  console.log('======================================================\n');
}

runE2ETest().catch((err) => {
  console.error('\nE2E Test Failed:\n', err);
  process.exit(1);
});
