#!/usr/bin/env node
import { main } from '../src/cli.js';

// `agent-ctrlz list | head` closes the pipe early: stop quietly.
process.stdout.on('error', (e) => {
  if (e.code === 'EPIPE') process.exit(0);
  throw e;
});

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (e) => {
    process.stderr.write(`agent-ctrlz: ${e && e.message ? e.message : e}\n`);
    process.exitCode = 1;
  },
);
