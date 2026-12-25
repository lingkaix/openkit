import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { WORKER_CONTRACT_LABEL, WORKER_CONTRACT_V2 } from '@openkit/worker-protocol';
import { describe, expect, it } from 'vitest';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const manifestPath = join(repoRoot, 'containers', 'images.json');

/** Repository-owned container image catalog used by local Docker helpers and release CI. */
interface ContainerImageManifest {
  /** Manifest schema version. */
  readonly schemaVersion: number;
  /** Container registry hostname. */
  readonly registry: string;
  /** Declared image entries. */
  readonly images: readonly ContainerImageEntry[];
}

/** One buildable container image entry. */
interface ContainerImageEntry {
  /** Stable image identifier for scripts and CI. */
  readonly id: string;
  /** Repository name below the registry owner. */
  readonly repository: string;
  /** Dockerfile path relative to the repository root. */
  readonly dockerfile: string;
  /** Docker build context path relative to the repository root. */
  readonly context: string;
  /** Product role for the image. */
  readonly kind: 'app' | 'worker' | 'test';
  /** Whether version-tag releases publish this image. */
  readonly release: boolean;
  /** Whether release verification must inspect this image without registry credentials. */
  readonly anonymousPull?: boolean;
  /** Target build platforms. */
  readonly platforms: readonly string[];
  /** Smoke script path relative to the repository root. */
  readonly smoke: string;
  /** In-container smoke command installed by the Dockerfile. */
  readonly smokeCommand: string;
  /** Local development image tag used by helper scripts. */
  readonly localTag: string;
  /** Catalog-declared runtime set; omit when that set is empty. */
  readonly runtimes?: readonly string[];
  /** Direct base image for release reproducibility and CI review. */
  readonly baseImage?: string;
  /** Worker execution contract implemented by the image. */
  readonly workerContract?: string;
  /** Docker build target for a shared multi-target Dockerfile. */
  readonly target?: string;
}

describe('container image manifest', () => {
  it('declares the live image catalog with existing Dockerfiles and smoke scripts', () => {
    const manifest = readManifest();

    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.registry).toBe('ghcr.io');
    expect(manifest.images.map((image) => image.id)).toEqual(
      expect.arrayContaining(['app', 'worker-common', 'worker-runtimes', 'test-env'])
    );

    for (const image of manifest.images) {
      expect(image.repository).toMatch(/^openkit-/);
      expect(image.context).toBe('.');
      expect(image.platforms.length).toBeGreaterThan(0);
      expect(image.localTag).toMatch(/^openkit\//);
      expect(image.smokeCommand).toMatch(/^openkit-/);
      expect(image.dockerfile).not.toMatch(/^\//);
      expect(image.smoke).not.toMatch(/^\//);
      expect(image.context).not.toMatch(/^\//);
      expect(existsSync(join(repoRoot, image.dockerfile))).toBe(true);
      expect(existsSync(join(repoRoot, image.smoke))).toBe(true);
    }
  });

  it('publishes worker-common as a releaseable empty declared runtime set', () => {
    const manifest = readManifest();
    const workers = manifest.images.filter((image) => image.kind === 'worker');
    const base = workers.find((image) => image.id === 'worker-common');

    expect(base).toEqual(
      expect.objectContaining({
        dockerfile: 'containers/workers/Dockerfile',
        kind: 'worker',
        release: true,
        anonymousPull: true,
        smoke: 'containers/workers/openkit-worker-common-base-smoke.sh',
        target: 'worker-common',
      })
    );
    expect(base).not.toHaveProperty('runtimes');
    expect(base).not.toHaveProperty('workerContract');
    expect(base?.baseImage).toBeTruthy();
    expect(manifest.images.filter((image) => image.anonymousPull)).toEqual([base]);

    const deployment = workers.find((image) => image.id === 'worker-runtimes');
    expect(deployment).toMatchObject({
      repository: 'openkit-worker-runtimes',
      dockerfile: 'containers/workers/Dockerfile',
      kind: 'worker',
      release: true,
      runtimes: ['codex', 'pi', 'opencode', 'deepseek'],
      target: 'worker-runtimes',
      workerContract: WORKER_CONTRACT_V2,
      smoke: 'containers/worker-runtimes/smoke.sh',
      smokeCommand: 'openkit-worker-runtimes-smoke',
      localTag: 'openkit/worker-runtimes:dev',
    });
    const workerDockerfile = readFileSync(join(repoRoot, deployment?.dockerfile ?? ''), 'utf8');
    const contractLabels = [
      ...workerDockerfile.matchAll(
        new RegExp(`^LABEL ${WORKER_CONTRACT_LABEL.replaceAll('.', '\\.')}="([^"]+)"$`, 'gm')
      ),
    ].map((match) => match[1]);
    expect(contractLabels).toEqual([WORKER_CONTRACT_V2]);
    expect(workers.map((image) => image.id)).toEqual(['worker-common', 'worker-runtimes']);
    for (const image of workers) expect(image).not.toHaveProperty('runtime');
    expect(deployment?.baseImage).toBeTruthy();
    expect(new Set(workers.map((image) => image.target)).size).toBe(workers.length);
  });

  it('pins every release image base by digest', () => {
    const manifest = readManifest();
    const releaseImages = manifest.images.filter((image) => image.release);

    expect(releaseImages.map((image) => image.id)).toEqual(
      expect.arrayContaining(['app', 'worker-common', 'worker-runtimes'])
    );
    for (const image of releaseImages) {
      expect(image.baseImage).toMatch(/@sha256:[a-f0-9]{64}$/);
    }
  });

  it('does not publish the test execution image on release tags', () => {
    const manifest = readManifest();
    const testEnv = manifest.images.find((image) => image.id === 'test-env');

    expect(testEnv).toMatchObject({
      kind: 'test',
      release: false,
    });
  });
});

/**
 * Reads the repository image manifest.
 *
 * @returns Parsed image manifest.
 */
function readManifest(): ContainerImageManifest {
  return JSON.parse(readFileSync(manifestPath, 'utf8')) as ContainerImageManifest;
}
