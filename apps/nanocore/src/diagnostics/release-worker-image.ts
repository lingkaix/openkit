import type { ReleaseBuildIdentity } from '@openkit/app-api-schemas';

/**
 * Image path of the App release identity file.
 *
 * The identity is a file, not an image ENV. The App-update helper replays every
 * old container Config.Env entry as --env, so an ENV identity from the previous
 * image would override the new image after every update.
 * https://github.com/lingkaix/openkit/issues/239 records that replay.
 */
export const RELEASE_IDENTITY_PATH = '/usr/local/lib/openkit/release-identity.json';

/** Development Worker image reference used only by source builds without a pinned release image. */
export const DEV_WORKER_IMAGE_REF = 'openkit/worker-runtimes:dev';

/**
 * Exact digest-pinned Worker image coordinate emitted by `scripts/release-candidate.mjs`
 * (`ghcr.io/<owner>/openkit-worker-runtimes@sha256:<64 hex>`, matching `containers/images.json`
 * and NanoHost's tag-free registry reference rules).
 */
const RELEASE_WORKER_IMAGE_REFERENCE_PATTERN =
  /^ghcr\.io\/[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?\/openkit-worker-runtimes@sha256:[a-f0-9]{64}$/;

/** Classification of the release Worker image record carried by the App build. */
export type ReleaseWorkerImageResolution =
  | { readonly status: 'source-build'; readonly reference: null; readonly releaseTag: null }
  | { readonly status: 'pinned'; readonly reference: string; readonly releaseTag: string | null }
  | {
      readonly status: 'missing-in-release';
      readonly reference: null;
      readonly releaseTag: string | null;
      readonly reason: string;
    };

/** Source-build Worker image classification used when no tagged release image is present. */
export const SOURCE_BUILD_WORKER_IMAGE: ReleaseWorkerImageResolution = {
  status: 'source-build',
  reference: null,
  releaseTag: null,
};

/**
 * Purely classifies the parsed `release-identity.json` object into the running App's Worker image
 * state without touching the filesystem. Missing or malformed `workerImage.reference` entries on
 * a release never throw so the server still starts and reports an actionable setup diagnostic.
 */
export function classifyReleaseWorkerImage(parsed: unknown): ReleaseWorkerImageResolution {
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return {
      status: 'missing-in-release',
      reference: null,
      releaseTag: null,
      reason:
        'The release identity file is malformed, so the pinned Worker image reference is missing. Set runtime.image.ref on this Agent or install a release that carries workerImage.reference.',
    };
  }

  const record = parsed as { readonly releaseTag?: unknown; readonly workerImage?: unknown };
  const releaseTag =
    typeof record.releaseTag === 'string' && record.releaseTag.trim().length > 0
      ? record.releaseTag.trim()
      : null;

  if (record.workerImage === undefined) {
    if (releaseTag === null) {
      return SOURCE_BUILD_WORKER_IMAGE;
    }
    return {
      status: 'missing-in-release',
      reference: null,
      releaseTag,
      reason: `Release ${releaseTag} does not include a pinned Worker image reference. Set runtime.image.ref on this Agent or install a release that carries workerImage.reference.`,
    };
  }

  const workerImage = record.workerImage;
  const reference =
    typeof workerImage === 'object' && workerImage !== null && 'reference' in workerImage
      ? (workerImage as { readonly reference?: unknown }).reference
      : undefined;
  if (typeof reference === 'string' && RELEASE_WORKER_IMAGE_REFERENCE_PATTERN.test(reference)) {
    return { status: 'pinned', reference, releaseTag };
  }

  return {
    status: 'missing-in-release',
    reference: null,
    releaseTag,
    reason: releaseTag
      ? `Release ${releaseTag} has an invalid workerImage.reference in its release identity. Set runtime.image.ref on this Agent or install a release with a digest-pinned Worker image.`
      : 'The release identity file has an invalid workerImage.reference. Set runtime.image.ref on this Agent or fix the release identity file.',
  };
}

/** Pure in-memory fallback when a service context supplies only `ReleaseBuildIdentity`. */
export function fallbackReleaseWorkerImage(
  releaseIdentity?: ReleaseBuildIdentity
): ReleaseWorkerImageResolution {
  if (!releaseIdentity || releaseIdentity.releaseTag === null) {
    return SOURCE_BUILD_WORKER_IMAGE;
  }
  return {
    status: 'missing-in-release',
    reference: null,
    releaseTag: releaseIdentity.releaseTag,
    reason: `Release ${releaseIdentity.releaseTag} does not include a pinned Worker image reference. Set runtime.image.ref on this Agent or install a release that carries workerImage.reference.`,
  };
}

/** Resolves the startup Worker image fact carried by `CoreServices` without touching the filesystem. */
export function resolveCoreReleaseWorkerImage(services: {
  readonly releaseIdentity?: ReleaseBuildIdentity | undefined;
  readonly releaseWorkerImage?: ReleaseWorkerImageResolution | undefined;
}): ReleaseWorkerImageResolution {
  return services.releaseWorkerImage ?? fallbackReleaseWorkerImage(services.releaseIdentity);
}
