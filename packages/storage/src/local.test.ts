// openkit-test-platform: posix
import {
  type FileHandle,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as treeStorage from './local.js';
import { removeDurableFile } from './local.js';

const mutation = vi.hoisted(() => ({
  afterPath: undefined as undefined | ((path: string) => Promise<void>),
  opened: undefined as undefined | ((handle: FileHandle) => void),
}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    lstat: async (...args: unknown[]) => {
      const result = await Reflect.apply(actual.lstat, actual, args);
      await mutation.afterPath?.(String(args[0]));
      return result;
    },
    open: async (...args: unknown[]) => {
      const result = await Reflect.apply(actual.open, actual, args);
      try {
        mutation.opened?.(result);
        await mutation.afterPath?.(String(args[0]));
        return result;
      } catch (error) {
        await result.close();
        throw error;
      }
    },
  };
});

const fixtures: { directory: string }[] = [];

/** One real root and a separate staging area, each removed after the test. */
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'storage-local-'));
  const root = join(directory, 'originals');
  const stagingRoot = join(directory, 'staging');
  await mkdir(join(root, 'docs'), { recursive: true });
  await mkdir(stagingRoot);
  fixtures.push({ directory });
  const locator = { path: 'docs/original.bin' };
  const bytes = Buffer.from([0, 255, 128, 1, 2, 13, 10, 0, 100]);
  await writeFile(join(root, locator.path), bytes);
  return { directory, root, stagingRoot, locator, bytes };
}

afterEach(async () => {
  mutation.afterPath = undefined;
  mutation.opened = undefined;
  for (const f of fixtures.splice(0)) {
    await rm(f.directory, { recursive: true, force: true });
  }
});

/** Private metadata retirement acknowledges the exact parent directory's durable entry change. */
describe('trusted durable file removal', () => {
  it('refuses failed parent sync after unlink and synchronizes both missing-entry retry and present removal', async () => {
    const f = await fixture();
    const destinationPath = join(f.root, f.locator.path);
    const parent = await stat(join(f.root, 'docs'));
    const syncFailure = new Error('Injected removal parent synchronization failure.');
    let failSync = true;
    let synchronized = false;
    mutation.opened = (handle) => {
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        const current = await handle.stat();
        const selected = current.dev === parent.dev && current.ino === parent.ino;
        if (selected && failSync) throw syncFailure;
        await sync();
        if (selected) synchronized = true;
      };
    };
    await expect(removeDurableFile({ destinationPath })).rejects.toBe(syncFailure);
    await expect(lstat(destinationPath)).rejects.toMatchObject({ code: 'ENOENT' });
    // An absent entry cannot acknowledge a prior uncertain unlink without syncing its parent.
    await expect(removeDurableFile({ destinationPath })).rejects.toBe(syncFailure);
    failSync = false;
    await expect(removeDurableFile({ destinationPath })).resolves.toBeUndefined();
    expect(synchronized).toBe(true);
    await writeFile(destinationPath, f.bytes);
    synchronized = false;
    await expect(removeDurableFile({ destinationPath })).resolves.toBeUndefined();
    expect(synchronized).toBe(true);
    await expect(lstat(destinationPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('refuses final, parent and concurrently substituted symlinks without removing outside or parked bytes', async () => {
    const f = await fixture();
    const outside = join(f.directory, 'outside');
    await mkdir(outside);
    const outsideFile = join(outside, 'original.bin');
    await writeFile(outsideFile, 'Unselected outside bytes.');
    const finalLink = join(f.root, 'docs', 'link.bin');
    await symlink(outsideFile, finalLink);
    await expect(removeDurableFile({ destinationPath: finalLink })).rejects.toThrow();
    await symlink(outside, join(f.root, 'alias'));
    await expect(
      removeDurableFile({ destinationPath: join(f.root, 'alias', 'original.bin') })
    ).rejects.toThrow();
    let replaced = false;
    mutation.afterPath = async (path) => {
      if (replaced || !path.endsWith('/docs')) return;
      replaced = true;
      await rename(join(f.root, 'docs'), join(f.root, 'parked-docs'));
      await symlink(outside, join(f.root, 'docs'));
    };
    await expect(
      removeDurableFile({ destinationPath: join(f.root, f.locator.path) })
    ).rejects.toThrow();
    expect(replaced).toBe(true);
    expect(await readFile(outsideFile, 'utf8')).toBe('Unselected outside bytes.');
    expect(await readFile(join(f.root, 'parked-docs', 'original.bin'))).toEqual(f.bytes);
  });
});

/** Canonical directory MOVE retains path refusal, durable parent ordering and descriptor cleanup. */
describe('trusted canonical directory ensure and sync', () => {
  it('creates missing parents and synchronizes each published entry before creating its child', async () => {
    const f = await fixture();
    const parent = join(f.root, 'new-parent');
    const child = join(parent, 'new-child');
    const rootIdentity = await stat(f.root);
    const published: string[] = [];
    const descriptors: FileHandle[] = [];
    mutation.opened = (handle) => {
      descriptors.push(handle);
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        const current = await handle.stat();
        if (current.dev === rootIdentity.dev && current.ino === rootIdentity.ino) {
          expect((await lstat(parent)).isDirectory()).toBe(true);
          await expect(lstat(child)).rejects.toMatchObject({ code: 'ENOENT' });
          await sync();
          published.push('parent');
          return;
        }
        const parentIdentity = published.length > 0 ? await lstat(parent) : null;
        if (
          parentIdentity &&
          current.dev === parentIdentity.dev &&
          current.ino === parentIdentity.ino
        ) {
          // The canonical MOVE contract commits the parent entry before the child can be used.
          expect(published).toEqual(['parent']);
          expect((await lstat(child)).isDirectory()).toBe(true);
          await sync();
          published.push('child');
          return;
        }
        await sync();
      };
    };
    await treeStorage.ensureTreeDirectory(child);
    expect(published).toEqual(['parent', 'child']);
    expect(await readdir(parent)).toEqual(['new-child']);
    expect(await readdir(child)).toEqual([]);
    for (const descriptor of descriptors) {
      await expect(descriptor.stat()).rejects.toMatchObject({ code: 'EBADF' });
    }
  });

  it('propagates failed parent synchronization before child creation and closes descriptors before retry', async () => {
    const f = await fixture();
    const parent = join(f.root, 'new-parent');
    const child = join(parent, 'new-child');
    const rootIdentity = await stat(f.root);
    const refusal = new Error('Independent canonical parent sync refusal.');
    const descriptors: FileHandle[] = [];
    mutation.opened = (handle) => {
      descriptors.push(handle);
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        const current = await handle.stat();
        if (current.dev === rootIdentity.dev && current.ino === rootIdentity.ino) throw refusal;
        await sync();
      };
    };
    await expect(treeStorage.ensureTreeDirectory(child)).rejects.toBe(refusal);
    expect((await lstat(parent)).isDirectory()).toBe(true);
    await expect(lstat(child)).rejects.toMatchObject({ code: 'ENOENT' });
    for (const descriptor of descriptors) {
      await expect(descriptor.stat()).rejects.toMatchObject({ code: 'EBADF' });
    }
    mutation.opened = undefined;
    await treeStorage.ensureTreeDirectory(child);
    expect(await readdir(parent)).toEqual(['new-child']);
    expect(await readdir(child)).toEqual([]);
  });

  it.each(['ensure', 'sync'] as const)(
    'refuses regular files and final symlinks during %s',
    async (operation) => {
      const f = await fixture();
      const outside = join(f.directory, 'outside');
      const regular = join(f.root, 'regular.bin');
      const link = join(f.root, 'link');
      await mkdir(outside);
      await writeFile(join(outside, 'sentinel.bin'), 'Unselected outside bytes.');
      await writeFile(regular, 'Regular file bytes.');
      await symlink(outside, link);
      const descriptors: FileHandle[] = [];
      mutation.opened = (handle) => {
        descriptors.push(handle);
      };
      const execute =
        operation === 'ensure' ? treeStorage.ensureTreeDirectory : treeStorage.syncTreeDirectory;
      for (const path of [regular, link]) {
        await expect(execute(path)).rejects.toThrow();
        if (operation === 'ensure') {
          await expect(execute(join(path, 'missing-child'))).rejects.toThrow();
        }
      }
      expect((await lstat(link)).isSymbolicLink()).toBe(true);
      expect(await readFile(regular, 'utf8')).toBe('Regular file bytes.');
      expect(await readFile(join(outside, 'sentinel.bin'), 'utf8')).toBe(
        'Unselected outside bytes.'
      );
      expect(await readdir(outside)).toEqual(['sentinel.bin']);
      for (const descriptor of descriptors) {
        await expect(descriptor.stat()).rejects.toMatchObject({ code: 'EBADF' });
      }
    }
  );

  it.each(['sync', 'stat'] as const)(
    'propagates an exact directory %s failure and closes its descriptor',
    async (failure) => {
      const f = await fixture();
      const refusal = new Error(`Independent canonical directory ${failure} refusal.`);
      let descriptorStat!: FileHandle['stat'];
      mutation.opened = (handle) => {
        descriptorStat = handle.stat.bind(handle);
        if (failure === 'stat') {
          handle.stat = (async () => {
            throw refusal;
          }) as FileHandle['stat'];
        } else {
          handle.sync = async () => {
            throw refusal;
          };
        }
      };
      await expect(treeStorage.syncTreeDirectory(f.root)).rejects.toBe(refusal);
      await expect(descriptorStat()).rejects.toMatchObject({ code: 'EBADF' });
      expect((await lstat(f.root)).isDirectory()).toBe(true);
      expect(await readFile(join(f.root, f.locator.path))).toEqual(f.bytes);
    }
  );
});

/** COORD 11:01 ZIP move: private writes retain accounting, cleanup and truthful publication failures. */
describe('trusted private tree failure paths', () => {
  it('records actual short writes before validation refusal and leaves cleanup with the tree owner', async () => {
    const f = await fixture();
    expect(typeof treeStorage.writePrivateTreeFile).toBe('function');
    const root = await treeStorage.createPrivateTree(f.stagingRoot, 'zip-');
    const path = join(root, 'member.bin');
    const bytes = Buffer.from('123456789');
    const source = Readable.from([bytes]);
    const events: string[] = [];
    const recorded: number[] = [];
    const invalid = new Error('Independent member validation refusal.');
    let sink!: FileHandle;
    mutation.opened = (handle) => {
      sink = handle;
      const write = handle.write.bind(handle);
      handle.write = (async (buffer: Buffer, offset = 0) => {
        events.push('write');
        return write(buffer, offset, Math.min(2, buffer.length - offset));
      }) as FileHandle['write'];
    };
    await expect(
      treeStorage.writePrivateTreeFile({
        path,
        source,
        signal: new AbortController().signal,
        onChunk: (chunk) => {
          expect(chunk).toEqual(bytes);
          events.push('chunk');
        },
        onWritten: (count) => {
          recorded.push(count);
          events.push('written');
        },
        validate: () => {
          events.push('validate');
          throw invalid;
        },
        cancellationMessage: 'Independent extraction cancellation.',
      })
    ).rejects.toBe(invalid);
    expect(recorded).toEqual([2, 2, 2, 2, 1]);
    expect(events).toEqual(['chunk', ...recorded.flatMap(() => ['write', 'written']), 'validate']);
    expect(source.destroyed).toBe(true);
    await expect(sink.stat()).rejects.toMatchObject({ code: 'EBADF' });
    expect(await readFile(path)).toEqual(bytes);
    await treeStorage.removePrivateTree(root);
    await expect(lstat(root)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(join(f.root, f.locator.path))).toEqual(f.bytes);
  });

  it('closes a destination acquired after cancellation without consuming or accounting for a chunk', async () => {
    const f = await fixture();
    expect(typeof treeStorage.writePrivateTreeFile).toBe('function');
    const root = await treeStorage.createPrivateTree(f.stagingRoot, 'zip-');
    const path = join(root, 'member.bin');
    const source = Readable.from([Buffer.from('unconsumed')]);
    // The ZIP source acquisition owner already owns stream errors before the sink is opened.
    source.on('error', () => {});
    const controller = new AbortController();
    let reachedOpen!: () => void;
    let releaseOpen!: () => void;
    const entered = new Promise<void>((resolve) => {
      reachedOpen = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseOpen = resolve;
    });
    let sink!: FileHandle;
    mutation.opened = (handle) => {
      sink = handle;
    };
    mutation.afterPath = async (openedPath) => {
      if (openedPath !== path) return;
      reachedOpen();
      await gate;
    };
    const onChunk = vi.fn(),
      onWritten = vi.fn(),
      validate = vi.fn();
    const work = treeStorage.writePrivateTreeFile({
      path,
      source,
      signal: controller.signal,
      onChunk,
      onWritten,
      validate,
      cancellationMessage: 'Independent extraction cancellation.',
    });
    const rejected = expect(work).rejects.toThrow('cancelled during destination open');
    await entered;
    controller.abort(new Error('cancelled during destination open'));
    releaseOpen();
    await rejected;
    expect(source.destroyed).toBe(true);
    expect(onChunk).not.toHaveBeenCalled();
    expect(onWritten).not.toHaveBeenCalled();
    expect(validate).not.toHaveBeenCalled();
    await expect(sink.stat()).rejects.toMatchObject({ code: 'EBADF' });
    expect(await readFile(path)).toEqual(Buffer.alloc(0));
    await treeStorage.removePrivateTree(root);
    expect(await readdir(f.stagingRoot)).toEqual([]);
    expect(await readFile(join(f.root, f.locator.path))).toEqual(f.bytes);
  });

  it('refuses zero write progress without charging unwritten bytes or validating a partial member', async () => {
    const f = await fixture();
    expect(typeof treeStorage.writePrivateTreeFile).toBe('function');
    const root = await treeStorage.createPrivateTree(f.stagingRoot, 'zip-');
    const path = join(root, 'member.bin');
    const source = Readable.from([Buffer.from('not written')]);
    let sink!: FileHandle;
    mutation.opened = (handle) => {
      sink = handle;
      handle.write = (async (buffer: Buffer) => ({
        bytesWritten: 0,
        buffer,
      })) as FileHandle['write'];
    };
    const onWritten = vi.fn(),
      validate = vi.fn();
    await expect(
      treeStorage.writePrivateTreeFile({
        path,
        source,
        signal: new AbortController().signal,
        onChunk: () => {},
        onWritten,
        validate,
        cancellationMessage: 'Independent extraction cancellation.',
      })
    ).rejects.toThrow('no progress');
    expect(onWritten).not.toHaveBeenCalled();
    expect(validate).not.toHaveBeenCalled();
    expect(source.destroyed).toBe(true);
    await expect(sink.stat()).rejects.toMatchObject({ code: 'EBADF' });
    await treeStorage.removePrivateTree(root);
    expect(await readdir(f.stagingRoot)).toEqual([]);
    expect(await readFile(join(f.root, f.locator.path))).toEqual(f.bytes);
  });

  it('retains accepted partial-write accounting when a later sink write fails', async () => {
    const f = await fixture();
    expect(typeof treeStorage.writePrivateTreeFile).toBe('function');
    const root = await treeStorage.createPrivateTree(f.stagingRoot, 'zip-');
    const path = join(root, 'member.bin');
    const bytes = Buffer.from('partially written');
    const source = Readable.from([bytes]);
    const refusal = new Error('Independent sink write refusal.');
    let sink!: FileHandle;
    let writes = 0;
    mutation.opened = (handle) => {
      sink = handle;
      const write = handle.write.bind(handle);
      handle.write = (async (buffer: Buffer, offset = 0) => {
        if (writes++ > 0) throw refusal;
        return write(buffer, offset, 2);
      }) as FileHandle['write'];
    };
    const recorded: number[] = [];
    const validate = vi.fn();
    await expect(
      treeStorage.writePrivateTreeFile({
        path,
        source,
        signal: new AbortController().signal,
        onChunk: () => {},
        onWritten: (count) => {
          recorded.push(count);
        },
        validate,
        cancellationMessage: 'Independent extraction cancellation.',
      })
    ).rejects.toBe(refusal);
    expect(recorded).toEqual([2]);
    expect(validate).not.toHaveBeenCalled();
    expect(source.destroyed).toBe(true);
    await expect(sink.stat()).rejects.toMatchObject({ code: 'EBADF' });
    expect(await readFile(path)).toEqual(bytes.subarray(0, 2));
    await treeStorage.removePrivateTree(root);
    expect(await readdir(f.stagingRoot)).toEqual([]);
    expect(await readFile(join(f.root, f.locator.path))).toEqual(f.bytes);
  });

  it('reports metadata synchronization failure after accounting accepted bytes and closing the file', async () => {
    const f = await fixture();
    expect(typeof treeStorage.writePrivateTreeMetadata).toBe('function');
    const root = await treeStorage.createPrivateTree(f.stagingRoot, 'zip-complete-');
    const path = join(root, 'inventory.json');
    const bytes = Buffer.from('{"files":[],"directories":[]}');
    const refusal = new Error('Independent inventory sync refusal.');
    const recorded: number[] = [];
    let sink!: FileHandle;
    mutation.opened = (handle) => {
      sink = handle;
      handle.sync = async () => {
        expect(recorded).toEqual([bytes.length]);
        throw refusal;
      };
    };
    await expect(
      treeStorage.writePrivateTreeMetadata(path, bytes, (count) => {
        recorded.push(count);
      })
    ).rejects.toBe(refusal);
    await expect(sink.stat()).rejects.toMatchObject({ code: 'EBADF' });
    expect(await readFile(path)).toEqual(bytes);
    await treeStorage.removePrivateTree(root);
    expect(await readFile(join(f.root, f.locator.path))).toEqual(f.bytes);
  });

  it('preserves a moved complete tree when its publication parent synchronization fails', async () => {
    const f = await fixture();
    expect(typeof treeStorage.movePrivateTree).toBe('function');
    const stage = await treeStorage.createPrivateTree(f.stagingRoot, 'zip-complete-');
    await treeStorage.makePrivateTreeDirectory(join(stage, 'tree', 'empty'));
    await writeFile(join(stage, 'tree', 'member.bin'), 'complete member');
    await treeStorage.writePrivateTreeMetadata(
      join(stage, 'inventory.json'),
      Buffer.from('complete inventory'),
      () => {}
    );
    const parent = join(f.root, 'derived');
    await treeStorage.ensureTreeDirectory(parent);
    const destination = join(parent, 'zip-v1');
    await treeStorage.movePrivateTree(stage, destination);
    const parentIdentity = await stat(parent);
    const refusal = new Error('Independent publication parent sync refusal.');
    mutation.opened = (handle) => {
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        const current = await handle.stat();
        if (current.dev === parentIdentity.dev && current.ino === parentIdentity.ino) throw refusal;
        await sync();
      };
    };
    await expect(treeStorage.syncTreeDirectory(parent)).rejects.toBe(refusal);
    await expect(lstat(stage)).rejects.toMatchObject({ code: 'ENOENT' });
    // The former private name is absent; cleanup must not infer ownership of the moved destination.
    await treeStorage.removePrivateTree(stage);
    expect(await readFile(join(destination, 'tree', 'member.bin'), 'utf8')).toBe('complete member');
    expect(await readFile(join(destination, 'inventory.json'), 'utf8')).toBe('complete inventory');
    expect(await readdir(join(destination, 'tree', 'empty'))).toEqual([]);
    expect(await readFile(join(f.root, f.locator.path))).toEqual(f.bytes);
  });
});
