// openkit-test-platform: posix
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { removeKnowledgePackageFilesSync } from './local.js';

const fault = vi.hoisted(() => ({
  copy: undefined as string | undefined,
  mkdir: undefined as string | undefined,
  measure: undefined as string | undefined,
  remove: undefined as string | undefined,
  error: undefined as Error | undefined,
}));
// Only selected native faults change; all original bytes and failure residue stay real.
vi.mock('node:fs', async (load) => {
  const fs = await load<typeof import('node:fs')>();
  return {
    ...fs,
    mkdirSync(...args: Parameters<typeof fs.mkdirSync>) {
      if (String(args[0]) === fault.mkdir) throw fault.error;
      return fs.mkdirSync(...args);
    },
    copyFileSync(...args: Parameters<typeof fs.copyFileSync>) {
      if (String(args[1]) === fault.copy) {
        fs.writeFileSync(args[1], fs.readFileSync(args[0]).subarray(0, 3), { flag: 'wx' });
        throw fault.error;
      }
      return fs.copyFileSync(...args);
    },
    openSync(...args: Parameters<typeof fs.openSync>) {
      if (String(args[0]) === fault.measure) throw fault.error;
      return fs.openSync(...args);
    },
    rmSync(...args: Parameters<typeof fs.rmSync>) {
      if (String(args[0]) === fault.remove) throw fault.error;
      return fs.rmSync(...args);
    },
  };
});
const roots: string[] = [];
afterEach(() => {
  fault.copy = fault.mkdir = fault.measure = fault.remove = undefined;
  fault.error = undefined;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const bytes = Buffer.from([0, 255, 128, 13, 10, 0, 254]);
/** Real disposable originals and the caller's existing transient progress; no product rows are fabricated. */
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'storage-knowledge-install-'));
  roots.push(root);
  const workspace = join(root, 'workspace');
  mkdirSync(workspace);
  const source = join(root, 'original');
  writeFileSync(source, bytes);
  const copied: string[] = [];
  const directories = new Set<string>();
  const capacity = {
    recorded: [] as number[],
    recordWritten(count: number) {
      expect(this).toBe(capacity);
      this.recorded.push(count);
    },
    release: vi.fn(),
  };
  return { root, workspace, source, copied, directories, capacity };
}

it('removes files then deepest selected directories without removing existing parents or siblings', () => {
  const f = fixture();
  const top = join(f.workspace, 'top');
  const deep = join(top, 'long-child');
  mkdirSync(deep, { recursive: true });
  const a = join(top, 'a');
  const b = join(deep, 'b');
  writeFileSync(a, bytes);
  writeFileSync(b, bytes);
  const sibling = join(f.workspace, 'unselected');
  writeFileSync(sibling, bytes);
  removeKnowledgePackageFilesSync([a, b, join(top, 'already-absent')], new Set([top, deep]));
  expect(existsSync(top)).toBe(false);
  expect(readFileSync(sibling)).toEqual(bytes);
  expect(() => removeKnowledgePackageFilesSync([a, b], new Set([top, deep]))).toThrow(
    expect.objectContaining({ code: 'ENOENT' })
  );
});

it('refuses a selected directory that holds an unlisted file and keeps its bytes', () => {
  const f = fixture();
  const top = join(f.workspace, 'top');
  mkdirSync(top);
  const listed = join(top, 'listed');
  writeFileSync(listed, bytes);
  const unlisted = join(top, 'unlisted');
  writeFileSync(unlisted, bytes);
  expect(() => removeKnowledgePackageFilesSync([listed], new Set([top]))).toThrow(
    expect.objectContaining({ code: 'ENOTEMPTY' })
  );
  expect(readFileSync(unlisted)).toEqual(bytes);
  expect(existsSync(top)).toBe(true);
});

it('stops selected cleanup at the first native file-removal failure', () => {
  const f = fixture();
  const first = join(f.workspace, 'first');
  const later = join(f.workspace, 'later');
  writeFileSync(first, bytes);
  writeFileSync(later, bytes);
  fault.remove = first;
  fault.error = new Error('Injected removal');
  expect(() => removeKnowledgePackageFilesSync([first, later], new Set())).toThrow(fault.error);
  expect(readFileSync(first)).toEqual(bytes);
  expect(readFileSync(later)).toEqual(bytes);
});
