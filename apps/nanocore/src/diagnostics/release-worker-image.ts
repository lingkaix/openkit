import { z } from 'zod';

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

const releasePlatforms = z
  .array(
    z.object({
      platform: z.enum(['linux/amd64', 'linux/arm64']),
      digest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    })
  )
  .length(2)
  .refine(([a, b]) => a?.platform !== b?.platform);

/** A tagged release with the complete platform pair required for automatic selection. */
export interface PairedWorkerImage {
  readonly reference: string;
  readonly releaseTag: string;
  readonly platforms: z.infer<typeof releasePlatforms>;
}

/** Classification of the release Worker image record carried by the App build. */
export type ReleaseWorkerImageResolution =
  | { readonly status: 'source-build'; readonly reference: null; readonly releaseTag: null }
  | {
      readonly status: 'pinned';
      readonly reference: string;
      readonly releaseTag: string | null;
      readonly platforms: PairedWorkerImage['platforms'];
    }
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
 * state without touching the filesystem. Missing or malformed Worker image records on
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

  const workerImage = record.workerImage as {
    readonly reference?: unknown;
    readonly platforms?: unknown;
  } | null;
  const reference = workerImage?.reference;
  if (typeof reference === 'string' && RELEASE_WORKER_IMAGE_REFERENCE_PATTERN.test(reference)) {
    const platforms = releasePlatforms.safeParse(workerImage?.platforms);
    if (!platforms.success)
      return {
        status: 'missing-in-release',
        reference: null,
        releaseTag,
        reason:
          'The workerImage.platforms list must contain one digest for linux/amd64 and one for linux/arm64. Set runtime.image.ref on this Agent or install a release with a complete Worker image record.',
      };
    return { status: 'pinned', reference, releaseTag, platforms: platforms.data };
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
