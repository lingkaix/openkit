import { readFileSync } from 'node:fs';
import { PresentReleaseIdentitySchema, type ReleaseBuildIdentity } from '@openkit/app-api-schemas';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { BootConfigError } from '../config/mode.js';
import {
  classifyReleaseWorkerImage,
  RELEASE_IDENTITY_PATH,
  type ReleaseWorkerImageResolution,
  SOURCE_BUILD_WORKER_IMAGE,
} from './release-worker-image.js';

/** Complete release identity fact read once at startup and handed down without later file reads. */
export interface BootReleaseIdentity {
  readonly build: ReleaseBuildIdentity;
  readonly workerImage: ReleaseWorkerImageResolution;
}

/**
 * Single reader of the App release identity file admitted at boot.
 *
 * Reads `release-identity.json` once and derives both the closed `ReleaseBuildIdentity` and its
 * `ReleaseWorkerImageResolution`. A missing image file may use the source build's adjacent
 * generated identity file; missing identities report both build fields null and `source-build`
 * Worker image status. An unreadable or malformed core identity file fails boot configuration
 * with `invalid_release_identity`, while a missing or invalid `workerImage.reference` inside a
 * valid identity file is recorded as `missing-in-release` without preventing startup. Changing
 * the file on disk takes effect only after restarting NanoCore.
 *
 * @param path Identity file path. Production uses the image path.
 * @param sourceBuildPath Optional source-build fallback used only when the first file is absent.
 * @returns Closed release identity plus its classified Worker image fact.
 * @throws BootConfigError with code invalid_release_identity when a present file is malformed.
 */
export function readBootReleaseIdentity(
  path: string | URL = RELEASE_IDENTITY_PATH,
  sourceBuildPath?: string | URL
): BootReleaseIdentity {
  let bytes: Buffer;
  try {
    bytes = readFileSync(path);
  } catch (error) {
    try {
      logRedactedErrorCause('replaced_error', error);
    } catch {
      // A cause log cannot replace the fixed result.
    }
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      const fallback =
        sourceBuildPath ??
        (path === RELEASE_IDENTITY_PATH
          ? new URL('../source-build-identity.json', import.meta.url)
          : undefined);
      return fallback
        ? readBootReleaseIdentity(fallback)
        : {
            build: { releaseTag: null, sourceCommit: null },
            workerImage: SOURCE_BUILD_WORKER_IMAGE,
          };
    }
    throw new BootConfigError(
      'invalid_release_identity',
      'Release identity file could not be read.',
      { cause: error }
    );
  }

  let parsed: unknown;
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    parsed = JSON.parse(text);
  } catch (cause) {
    throw new BootConfigError(
      'invalid_release_identity',
      'Release identity file is not valid JSON.',
      { cause }
    );
  }

  const admitted = PresentReleaseIdentitySchema.safeParse(parsed);
  if (!admitted.success) {
    throw new BootConfigError(
      'invalid_release_identity',
      'Release identity file has an unknown core shape or a value outside the closed release identity.'
    );
  }
  return {
    build: admitted.data,
    workerImage: classifyReleaseWorkerImage(parsed),
  };
}

/**
 * Convenience projection returning only the closed `ReleaseBuildIdentity` from the single boot
 * reader (`readBootReleaseIdentity`). Call only at startup or test setup, never on Main request
 * paths.
 */
export function readReleaseIdentity(
  path: string | URL = RELEASE_IDENTITY_PATH,
  sourceBuildPath?: string | URL
): ReleaseBuildIdentity {
  return readBootReleaseIdentity(path, sourceBuildPath).build;
}
