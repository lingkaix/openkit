// openkit-test-platform: posix
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { findLiveFiles } from './live-data-root.js';
import { checkStoredBytes } from './vault-values.js';

let root: string;
let stage: string;
let shelf: string;
let source: string;
let destination: string;
let visited: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'live-data-root-'));
  stage = join(root, 'z', 'stage');
  shelf = join(root, 'a');
  source = join(stage, 'file');
  destination = join(shelf, 'backup');
  visited = join(shelf, 'visited');
  mkdirSync(stage, { recursive: true });
  mkdirSync(shelf);
  writeFileSync(visited, 'clean');
  writeFileSync(source, 'needle');
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

const matches = (bytes: Buffer) => bytes.includes('needle');

it.each(['clean', 'needle'])(
  'checks the actual contents after a move to a visited parent: %s',
  (value) => {
    writeFileSync(source, value);
    let sawShelf = false;
    let moved = false;
    const found = findLiveFiles(root, matches, {
      read(path) {
        if (path === visited) sawShelf = true;
        if (path === source) {
          expect(sawShelf).toBe(true);
          renameSync(stage, destination);
          moved = true;
        }
        return readFileSync(path);
      },
    });
    expect(moved).toBe(true);
    expect(found).toEqual(value === 'needle' ? [join(destination, 'file')] : []);
  }
);

it('finds publication after listing the destination but before listing the source parent', () => {
  let moved = false;
  const found = findLiveFiles(root, matches, {
    read(path) {
      if (!moved && path === visited) {
        renameSync(stage, destination);
        moved = true;
      }
      return readFileSync(path);
    },
  });
  expect(moved).toBe(true);
  expect(found).toEqual([join(destination, 'file')]);
});

it('reports the forbidden read before any later fault, even when publication changes the bytes', () => {
  writeFileSync(visited, 'needle');
  let reads = 0;
  expect(() =>
    findLiveFiles(
      root,
      (bytes, path) => {
        if (matches(bytes) && path === visited) throw new Error('forbidden at the old location');
        return false;
      },
      {
        read(path) {
          if (reads++) throw Object.assign(new Error('later fault'), { code: 'EIO' });
          const bytes = readFileSync(path);
          renameSync(shelf, join(root, 'published'));
          writeFileSync(join(root, 'published', 'visited'), 'clean');
          return bytes;
        },
      }
    )
  ).toThrow('forbidden at the old location');
  expect(reads).toBe(1);
});

it('does not add a hit from an interrupted pass to the complete result', () => {
  const found = findLiveFiles(root, matches, {
    read(path) {
      const bytes = readFileSync(path);
      if (path === source) {
        renameSync(stage, destination);
        writeFileSync(join(destination, 'file'), 'clean');
      }
      return bytes;
    },
  });
  expect(found).toEqual([]);
});

it.each(['lost', 'replaced', 'second link'])('refuses a file it cannot account for: %s', (how) => {
  if (how === 'second link') linkSync(source, join(shelf, 'alias'));
  let first = true;
  expect(() =>
    findLiveFiles(root, matches, {
      read(path) {
        if (path === source && first) {
          first = false;
          unlinkSync(path);
          if (how === 'replaced') writeFileSync(path, 'clean');
        }
        return readFileSync(path);
      },
    })
  ).toThrow(/Unaccounted.*stage/);
});

it('requires even a journal that disappears during an unrestricted search', () => {
  const journal = join(root, 'workspace.sqlite-journal');
  writeFileSync(journal, 'clean');
  expect(() =>
    findLiveFiles(root, matches, {
      read(path) {
        if (path === journal) unlinkSync(path);
        return readFileSync(path);
      },
    })
  ).toThrow(/Unaccounted.*sqlite-journal/);
});

it.each([/-(?:wal|shm|journal)$/, /\.sqlite|\.db/])(
  'selects regular files only, not directories or previously selected identities: %s',
  (excluded) => {
    const selectFile = (name: string) => !excluded.test(name);
    const journal = join(root, 'workspace.sqlite-journal');
    const published = join(shelf, 'copy.sqlite-journal');
    writeFileSync(journal, 'needle');
    const found = findLiveFiles(root, matches, {
      selectFile,
      read(path) {
        expect(path).not.toBe(journal);
        if (path === source) renameSync(stage, published);
        return readFileSync(path);
      },
    });
    const moved = join(published, 'file');
    expect(found).toEqual([moved]);
    expect(() =>
      findLiveFiles(
        root,
        (bytes) => {
          if (matches(bytes)) throw new Error('forbidden inside directory');
          return false;
        },
        { selectFile }
      )
    ).toThrow('forbidden inside directory');
    expect(() =>
      findLiveFiles(root, matches, {
        selectFile,
        read(path) {
          if (path === moved) renameSync(path, join(published, 'hidden.sqlite-journal'));
          return readFileSync(path);
        },
      })
    ).toThrow(/Unaccounted.*file/);
  }
);

it('bounds a search when the file never stays in place', () => {
  const other = join(stage, 'other');
  let moves = 0;
  expect(() =>
    findLiveFiles(root, matches, {
      read(path) {
        if (path === source || path === other) {
          moves++;
          renameSync(path, path === source ? other : source);
        }
        return readFileSync(path);
      },
    })
  ).toThrow(/Incomplete Data Root search.*stage/);
  expect(moves).toBeGreaterThan(1);
});

it('propagates a non-missing read error without another attempt', () => {
  const failure = Object.assign(new Error('read failed'), { code: 'EIO' });
  let reads = 0;
  expect(() =>
    findLiveFiles(root, matches, {
      read() {
        reads++;
        throw failure;
      },
    })
  ).toThrow(failure);
  expect(reads).toBe(1);
});

it('allows the persistent owner parent but refuses even an empty stage of the deleted owner', () => {
  const emptyStageParent = join(root, 'target');
  mkdirSync(emptyStageParent);
  expect(findLiveFiles(root, matches, { emptyStageParent })).toEqual([source]);
  mkdirSync(join(emptyStageParent, 'stage-empty'));
  expect(() => findLiveFiles(root, matches, { emptyStageParent })).toThrow(/target staging/);
});

it('checks stored bytes across file boundaries without publishing the value on failure', () => {
  writeFileSync(join(root, 'b'), 'first');
  writeFileSync(join(root, 'z', 'direct'), 'middle');
  checkStoredBytes({ dataRoot: root }, { present: 'firstcleanmiddleneedle' });
  expect(() => checkStoredBytes({ dataRoot: root }, { forbidden: ['cleanmiddle'] })).toThrow(
    /Forbidden stored bytes/
  );
});
