import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(
  new URL('../../../../skills/openkit-ops/scripts/openkit', import.meta.url)
);

/** Calls the bundled administrator command against the disposable Core without logging credentials or payloads. */
export function runCliOp(
  core: { readonly baseUrl: string },
  token: string,
  operation: string,
  input: Readonly<Record<string, unknown>>
): Promise<{ readonly exitCode: number; readonly envelope: Record<string, unknown> }> {
  const env = { ...process.env, OPENKIT_NANOCORE_URL: core.baseUrl, OPENKIT_NANOCORE_TOKEN: token };
  return new Promise((resolve, reject) => {
    const child = execFile(
      process.execPath,
      [cli, 'ops', 'call', operation, '--input', '-'],
      { env, timeout: 30_000, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout) => {
        const exitCode = error ? error.code : 0;
        if (typeof exitCode !== 'number') {
          reject(new Error(`Administrator command did not complete: ${operation}`));
          return;
        }
        try {
          resolve({ exitCode, envelope: JSON.parse(stdout) });
        } catch {
          reject(new Error(`Administrator command returned invalid JSON: ${operation}`));
        }
      }
    );
    child.stdin?.end(JSON.stringify(input));
  });
}
