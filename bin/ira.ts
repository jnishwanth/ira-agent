#!/usr/bin/env node
import { runCli } from '../src/cli.js';

runCli(process.argv).catch((err) => {
  console.error(`\nIRA Fatal Error: ${err.message}`);
  process.exit(1);
});
