import { runDataRootRestoreCli } from '../src/workspace/data-root-restore-cli.js';

try {
  await runDataRootRestoreCli(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
