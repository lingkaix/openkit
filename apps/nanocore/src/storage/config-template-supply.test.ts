import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { ensureConfigTemplateSurface, ensureLayout } from './fs-layout.js';

const roots: string[] = [];
function freshRoot() {
  const root = mkdtempSync(join(tmpdir(), 'openkit-first-config-'));
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it('does not publish the layout marker when initial configuration fails', () => {
  const root = freshRoot();
  const agents = join(root, 'config', 'agents');
  mkdirSync(join(root, 'config'));
  writeFileSync(agents, 'not a directory');
  expect(() => ensureLayout(root)).toThrow();
  expect(existsSync(join(root, 'server', 'layout.json'))).toBe(false);
  rmSync(agents);
  ensureLayout(root);
  expect(existsSync(join(agents, 'pi.agent.jsonc'))).toBe(true);
  expect(existsSync(join(root, 'server', 'layout.json'))).toBe(true);
});

it('completes an interrupted first copy and preserves every published file on restart', () => {
  const root = freshRoot();
  const agents = join(root, 'config', 'agents');
  const providers = join(root, 'config', 'providers');
  const snapshot = () =>
    [agents, providers].flatMap((directory) =>
      readdirSync(directory)
        .sort()
        .map((name) => {
          const path = join(directory, name);
          return { path, content: readFileSync(path, 'utf8') };
        })
    );
  ensureConfigTemplateSurface(root);
  const initial = snapshot();
  const partial = [
    join(agents, 'pi.agent.jsonc'),
    join(providers, 'openrouter-default.provider.jsonc'),
    join(providers, 'openai-codex-subscription.provider.jsonc.example'),
  ];
  for (const path of partial) rmSync(path);
  expect(existsSync(join(root, 'server', 'layout.json'))).toBe(false);
  ensureLayout(root);
  const supplied = snapshot();
  expect(supplied.map(({ path }) => path)).toEqual(initial.map(({ path }) => path));
  for (const { path, content } of initial)
    if (!partial.includes(path)) expect(readFileSync(path, 'utf8') === content).toBe(true);
  ensureConfigTemplateSurface(root);
  ensureLayout(root);
  expect(snapshot()).toEqual(supplied);
});

it('keeps empty Agent and provider directories empty including examples after initial supply', () => {
  const root = freshRoot();
  ensureLayout(root);
  const directories = ['agents', 'providers'].map((name) => join(root, 'config', name));
  for (const directory of directories) {
    const files = readdirSync(directory);
    expect(files.length).toBeGreaterThan(0);
    for (const name of files) rmSync(join(directory, name));
  }
  ensureConfigTemplateSurface(root);
  ensureLayout(root);
  for (const directory of directories) expect(readdirSync(directory)).toEqual([]);
});

it.each(['team.agent.jsonc', 'pi.agent.jsonc'])(
  'respects an operator-provided %s on first start',
  (name) => {
    const reference = freshRoot();
    ensureConfigTemplateSurface(reference);
    const supplied = join(reference, 'config', 'agents');
    const root = freshRoot();
    const agents = join(root, 'config', 'agents');
    mkdirSync(agents, { recursive: true });
    const authored = join(agents, name);
    const content = `// Team Agent\n${readFileSync(join(supplied, 'pi.agent.jsonc'), 'utf8')}`;
    writeFileSync(authored, content);
    ensureConfigTemplateSurface(root);
    ensureLayout(root);
    expect(readdirSync(agents).sort()).toEqual(
      name === 'team.agent.jsonc' ? [name] : readdirSync(supplied).sort()
    );
    expect(readFileSync(authored, 'utf8')).toBe(content);
    expect(existsSync(join(root, 'config', 'providers', 'openrouter-default.provider.jsonc'))).toBe(
      true
    );
  }
);

it('withholds the marker while an Agent directory sync fails even after the files are visible', () => {
  const root = freshRoot();
  const agents = join(root, 'config', 'agents');
  const last = join(agents, 'pi.agent.jsonc');
  const marker = join(root, 'server', 'layout.json');
  const sync = fs.fsyncSync;
  const fault = vi.spyOn(fs, 'fsyncSync').mockImplementation((fd) => {
    if (existsSync(last) && fs.fstatSync(fd).ino === fs.statSync(agents).ino)
      throw new Error('Agent directory sync failed');
    sync(fd);
  });
  syncBuiltinESMExports();
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(() => ensureLayout(root)).toThrow('Agent directory sync failed');
      expect(existsSync(last)).toBe(true);
      expect(existsSync(marker)).toBe(false);
    }
  } finally {
    fault.mockRestore();
    syncBuiltinESMExports();
  }
  ensureLayout(root);
  expect(existsSync(marker)).toBe(true);
});
