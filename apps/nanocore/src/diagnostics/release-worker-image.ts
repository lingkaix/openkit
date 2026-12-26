import { readFileSync } from 'node:fs';

/**
 * Image path of the App release identity file.
 *
 * The identity is a file, not an image ENV. The App-update helper replays every
 * old container Config.Env entry as --env, so an ENV identity from the previous
 * image would override the new image after every update.
 * https://github.com/lingkaix/openkit/issues/239 records that replay.
 */
export const RELEASE_IDENTITY_PATH = '/usr/local/lib/openkit/release-identity.json';

const WORKER_IMAGE_REFERENCE_PATTERN = /^[^@\s]+@sha256:[a-f0-9]{64}$/;

/**
 * Reads the release build's digest-pinned Worker image reference when present.
 * Returns null for source builds or when the file omits a valid `workerImage.reference`.
 */
export function readReleaseWorkerImageReference(
  path: string | URL = RELEASE_IDENTITY_PATH
): string | null {
  try {
    const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
      readFileSync(path)
    );
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || !('workerImage' in parsed)) {
      return null;
    }
    const workerImage = (parsed as { readonly workerImage?: unknown }).workerImage;
    if (typeof workerImage !== 'object' || workerImage === null || !('reference' in workerImage)) {
      return null;
    }
    const reference = (workerImage as { readonly reference?: unknown }).reference;
    return typeof reference === 'string' && WORKER_IMAGE_REFERENCE_PATTERN.test(reference)
      ? reference
      : null;
  } catch {
    return null;
  }
}
