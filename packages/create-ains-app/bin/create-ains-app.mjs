#!/usr/bin/env node
import { main } from '../../../foundation/development/scaffold/src/create.mjs';

main(process.argv.slice(2)).catch((error) => {
  console.error(`✖ ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
