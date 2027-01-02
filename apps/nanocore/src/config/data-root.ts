import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';

/**
 * Environment shape used by data-root resolution.
 */
export interface DataRootEnv {
  /** Optional data-root override. */
  OPENKIT_DATA_ROOT?: string;
}

/**
 * Resolves the NanoCore data root to an absolute path.
 *
 * @param env Environment variables to inspect.
 * @returns Absolute data-root path. Defaults to the system temp directory.
 */
export function resolveDataRoot(env: DataRootEnv): string {
  return env.OPENKIT_DATA_ROOT
    ? resolve(process.cwd(), env.OPENKIT_DATA_ROOT)
    : resolve(tmpdir(), 'openkit-nanocore-data');
}

/**
 * Resolves the canonical `<realpath(dataRoot)>.telemetry` sibling directory outside backed-up data.
 *
 * When `dataRoot` is a separate mountpoint from its parent directory (for example `/data/openkit`
 * bind-mounted over container `/data`), local telemetry is admitted only when the `.telemetry`
 * sibling is itself mounted as a non-symlink directory, never falling back to the container layer.
 *
 * @param dataRoot Existing Data Root directory (or symlink to it).
 * @returns Canonical `.telemetry` sibling path, or `undefined` when an expected mount is absent.
 */
export function resolveTelemetryDirectory(dataRoot: string): string | undefined {
  try {
    const canonicalRoot = fs.realpathSync(resolve(dataRoot));
    const parentDir = dirname(canonicalRoot);
    const telemetryDir = `${canonicalRoot}.telemetry`;
    const rootStat = fs.statSync(canonicalRoot);
    const parentStat = fs.statSync(parentDir);
    if (rootStat.dev !== parentStat.dev) {
      const siblingStat = fs.lstatSync(telemetryDir);
      if (
        !siblingStat.isDirectory() ||
        siblingStat.isSymbolicLink() ||
        siblingStat.dev === parentStat.dev
      ) {
        return undefined;
      }
    }
    return telemetryDir;
  } catch {
    return undefined;
  }
}
