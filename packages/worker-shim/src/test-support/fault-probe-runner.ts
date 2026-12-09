import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/** Result of running one scripted-peer fault probe in an isolated Node supervisor. */
export interface FaultProbeResult {
  readonly code: number | null;
  readonly output: string;
}

/**
 * Runs one adapter fault probe in an isolated child Node process with strict unhandled-rejection
 * semantics so any leaked rejection or stream error fails the scenario immediately.
 */
export function runFaultProbe(probeModuleUrl: URL, scenario: string): Promise<FaultProbeResult> {
  const script = `
    import { registerHooks } from 'node:module';
    import { readFileSync, existsSync } from 'node:fs';
    import ts from 'typescript6';
    registerHooks({
      resolve(specifier, context, next) {
        if (specifier.endsWith('.js') && specifier.startsWith('.') && context.parentURL) {
          const candidate = new URL(specifier.slice(0, -3) + '.ts', context.parentURL);
          if (existsSync(candidate)) return { url: candidate.href, shortCircuit: true };
        }
        return next(specifier, context);
      },
      load(url, context, next) {
        if (url.endsWith('.ts')) {
          return {
            format: 'module',
            shortCircuit: true,
            source: ts.transpileModule(readFileSync(new URL(url), 'utf8'), {
              compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023 },
            }).outputText,
          };
        }
        return next(url, context);
      },
    });
    await import(${JSON.stringify(probeModuleUrl.href)});
  `;
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ['--unhandled-rejections=strict', '--input-type=module', '--eval', script, scenario],
      {
        cwd: fileURLToPath(new URL('../../', import.meta.url)),
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );
    let output = '';
    child.stdout.on('data', (bytes) => {
      output += bytes;
    });
    child.stderr.on('data', (bytes) => {
      output += bytes;
    });
    child.once('error', reject);
    child.once('exit', (code) => resolve({ code, output }));
  });
}

/** A probe deadline that never leaves a timer running after the deciding observation. */
export function probeDeadline<T, F>(
  pending: Promise<T>,
  milliseconds: number,
  fallback: F
): Promise<T | F> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    pending,
    new Promise<F>((resolve) => {
      timer = setTimeout(() => resolve(fallback), milliseconds);
    }),
  ]).finally(() => clearTimeout(timer));
}
