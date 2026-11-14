#!/usr/bin/env node
import { runCli } from '../src/cli.js';

runCli(process.argv).catch((err: unknown) => {
  console.error(`ira: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
