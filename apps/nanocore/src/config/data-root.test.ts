// openkit-test-platform: posix
import fs from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import * as dataRootModule from './data-root.js';

const { resolveDataRoot } = dataRootModule;
const resolveTelemetryDirectory = (
  dataRootModule as { resolveTelemetryDirectory?: (dataRoot: string) => string | undefined }
).resolveTelemetryDirectory!;

const tempParents: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const parent of tempParents.splice(0)) {
    await rm(parent, { recursive: true, force: true });
  }
});

describe('resolveDataRoot', () => {
  it('resolves the default data root to an absolute system temp path', () => {
    expect(resolveDataRoot({})).toBe(resolve(tmpdir(), 'openkit-nanocore-data'));
  });

  it('honors a relative OPENKIT_DATA_ROOT value', () => {
    expect(resolveDataRoot({ OPENKIT_DATA_ROOT: 'tmp/openkit-data' })).toBe(
      resolve(process.cwd(), 'tmp/openkit-data')
    );
  });

  it('honors an absolute OPENKIT_DATA_ROOT value', () => {
    const absoluteRoot = resolve(process.cwd(), 'absolute-data');

    expect(resolveDataRoot({ OPENKIT_DATA_ROOT: absoluteRoot })).toBe(absoluteRoot);
  });
});

describe('resolveTelemetryDirectory', () => {
  it('derives one canonical .telemetry sibling across direct and symlinked data roots', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'data-root-telemetry-'));
    tempParents.push(parent);
    const canonical = join(parent, 'canonical-data');
    const alias = join(parent, 'alias-data');
    await mkdir(canonical, { mode: 0o700 });
    await symlink(canonical, alias, 'dir');

    const expected = `${fs.realpathSync(canonical)}.telemetry`;
    expect(resolveTelemetryDirectory(canonical)).toBe(expected);
    expect(resolveTelemetryDirectory(alias)).toBe(expected);
  });

  it('refuses container-layer fallback when dataRoot is a mountpoint without a mounted .telemetry sibling', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'data-root-mount-'));
    tempParents.push(parent);
    const dataRoot = join(parent, 'openkit');
    await mkdir(dataRoot, { mode: 0o700 });
    const canonicalRoot = fs.realpathSync(dataRoot);
    const canonicalParent = fs.realpathSync(parent);
    const sibling = `${canonicalRoot}.telemetry`;

    const realStatSync = fs.statSync.bind(fs);
    const realLstatSync = fs.lstatSync.bind(fs);
    let siblingDev = 100;

    vi.spyOn(fs, 'statSync').mockImplementation(((target: fs.PathLike, options?: unknown) => {
      const stats = realStatSync(target, options as never);
      const pathText = String(target);
      if (pathText === canonicalParent) return Object.assign(stats, { dev: 100 });
      if (pathText === canonicalRoot) return Object.assign(stats, { dev: 200 });
      return stats;
    }) as typeof fs.statSync);
    vi.spyOn(fs, 'lstatSync').mockImplementation(((target: fs.PathLike, options?: unknown) => {
      const stats = realLstatSync(target, options as never);
      if (String(target) === sibling) return Object.assign(stats, { dev: siblingDev });
      return stats;
    }) as typeof fs.lstatSync);

    // 1. Unmounted (absent) sibling returns undefined instead of allowing container-layer creation.
    expect(resolveTelemetryDirectory(dataRoot)).toBeUndefined();

    // 2. Directory present on the parent container layer (same dev as parent) is still refused.
    await mkdir(sibling, { mode: 0o700 });
    siblingDev = 100;
    expect(resolveTelemetryDirectory(dataRoot)).toBeUndefined();

    // 3. Symlink or regular file at sibling path is refused even with distinct dev.
    await rm(sibling, { recursive: true, force: true });
    const outside = join(parent, 'outside');
    await mkdir(outside, { mode: 0o700 });
    await symlink(outside, sibling, 'dir');
    siblingDev = 300;
    expect(resolveTelemetryDirectory(dataRoot)).toBeUndefined();

    await rm(sibling, { recursive: true, force: true });
    await writeFile(sibling, 'not-a-directory');
    expect(resolveTelemetryDirectory(dataRoot)).toBeUndefined();

    // 4. Mounted non-symlink directory (dev !== parent.dev) is admitted.
    await rm(sibling, { recursive: true, force: true });
    await mkdir(sibling, { mode: 0o700 });
    siblingDev = 300;
    expect(resolveTelemetryDirectory(dataRoot)).toBe(sibling);
  });

  it('returns undefined instead of throwing when Data Root stat fails with EIO', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'data-root-eio-'));
    tempParents.push(parent);
    const dataRoot = join(parent, 'openkit');
    await mkdir(dataRoot, { mode: 0o700 });

    vi.spyOn(fs, 'statSync').mockImplementation(() => {
      throw Object.assign(new Error('Input/output error'), { code: 'EIO' });
    });

    expect(resolveTelemetryDirectory(dataRoot)).toBeUndefined();
  });
});
