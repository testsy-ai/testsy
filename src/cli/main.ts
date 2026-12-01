#!/usr/bin/env node
/** The testsy command: see src/cli/commands.ts. */
import { runCli } from './commands.js';
runCli(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e) => {
    console.error(String(e?.stack ?? e));
    process.exit(2);
  },
);
