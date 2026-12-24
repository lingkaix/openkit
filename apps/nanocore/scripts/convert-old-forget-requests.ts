import { runConvertOldForgetRequestsCli } from '../src/storage/convert-old-forget-requests.js';

try {
  runConvertOldForgetRequestsCli(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
