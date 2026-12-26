// openkit-test-platform: posix
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hashOpenKitTreeEntries } from '@openkit/config-schema';
import { allocateEntityId } from '@openkit/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { initializeSessionWorkspace } from './turn.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

/** Prepares an admitted complete tree independently of the installed filesystem walk. */
function skillFixture() {
  const root = mkdtempSync(join(tmpdir(), 'openkit-installed-skill-'));
  roots.push(root);
  const targetPath = join(root, 'source');
  mkdirSync(join(targetPath, 'empty'), { recursive: true });
  const markdown = Buffer.from(
    '---\nname: sample\ndescription: Read supporting content.\n---\nUse run.sh.\n'
  );
  const script = Buffer.from('#!/bin/sh\ncat message.txt\n');
  const support = Buffer.from('Selected version content.\n');
  writeFileSync(join(targetPath, 'SKILL.md'), markdown, { mode: 0o600 });
  writeFileSync(join(targetPath, 'run.sh'), script, { mode: 0o700 });
  writeFileSync(join(targetPath, 'message.txt'), support, { mode: 0o600 });
  const digest = hashOpenKitTreeEntries([
    { path: 'SKILL.md', kind: 1, content: markdown },
    { path: 'empty', kind: 0 },
    { path: 'run.sh', kind: 2, content: script },
    { path: 'message.txt', kind: 1, content: support },
  ]);
  const identity = {
    launchId: allocateEntityId('launch'),
    threadId: allocateEntityId('th'),
    workspaceId: allocateEntityId('ws'),
  };
  const workspace = join(root, 'workspace');
  const workSlot = join(workspace, 'work');
  const packagePath = join(root, 'package.json');
  writeFileSync(
    packagePath,
    JSON.stringify({
      scope: identity,
      supply: {
        skills: [
          {
            id: 'selected-skill',
            digestFormat: 'openkit-tree-v1',
            integrity: { sha256: digest },
            materialization: { kind: 'filesystem-copy', targetPath },
          },
        ],
      },
      workspace: { root: workspace, inputs: [] },
      extensions: {
        openkit: {
          sessionWorkspace: {
            layout: { slots: [{ kind: 'worktree', access: 'read-write', path: workSlot }] },
          },
        },
      },
    })
  );
  return { identity, packagePath, root, targetPath, workSlot };
}

describe('complete installed Skill verification', () => {
  it('accepts supporting bytes, normalized executability and an empty directory before workspace setup', async () => {
    const f = skillFixture();
    await expect(
      initializeSessionWorkspace(f.packagePath, join(f.root, 'session'), f.identity)
    ).resolves.toBeNull();
    expect(existsSync(f.workSlot)).toBe(true);
  });

  it.each(['supporting bytes', 'empty directory', 'executable flag'] as const)(
    'refuses changed %s before workspace setup',
    async (changed) => {
      const f = skillFixture();
      if (changed === 'supporting bytes')
        writeFileSync(join(f.targetPath, 'message.txt'), 'Changed.');
      if (changed === 'empty directory') rmSync(join(f.targetPath, 'empty'), { recursive: true });
      if (changed === 'executable flag') chmodSync(join(f.targetPath, 'run.sh'), 0o600);
      const failure = await initializeSessionWorkspace(
        f.packagePath,
        join(f.root, 'session'),
        f.identity
      ).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toContain(
        'Installed Skill tree does not match its admitted digest.'
      );
      expect((failure as { skillSupply?: unknown }).skillSupply).toEqual({
        entry: 'selected-skill',
        problem: 'digest_mismatch',
      });
      expect(existsSync(f.workSlot)).toBe(false);
    }
  );

  it('refuses a missing SKILL.md and names the Skill before workspace setup', async () => {
    const f = skillFixture();
    rmSync(join(f.targetPath, 'SKILL.md'));
    const failure = await initializeSessionWorkspace(
      f.packagePath,
      join(f.root, 'session'),
      f.identity
    ).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain('selected-skill');
    expect((failure as { skillSupply?: unknown }).skillSupply).toEqual({
      entry: 'selected-skill',
      problem: 'missing_skill_file',
    });
    expect(existsSync(f.workSlot)).toBe(false);
  });

  it.each([
    [
      'unsupported materialization',
      [
        {
          id: 'bad-skill',
          materialization: { kind: 'remote-url', targetPath: 'https://example.invalid' },
        },
      ],
      { entry: 'bad-skill', problem: 'unsupported_entry' },
      'bad-skill',
    ],
    [
      'malformed entry without materialization',
      [{ id: 'broken-skill' }],
      { entry: 'broken-skill', problem: 'unsupported_entry' },
      'broken-skill',
    ],
    [
      'non-array supply list',
      'not-a-list',
      { entry: null, problem: 'invalid_supply_list' },
      'Skill supply list is invalid',
    ],
  ] as const)(
    'refuses %s instead of dropping it silently before workspace setup',
    async (_label, skills, expectedRefusal, expectedText) => {
      const f = skillFixture();
      const raw = JSON.parse(readFileSync(f.packagePath, 'utf8')) as Record<string, unknown>;
      raw.supply = { skills };
      writeFileSync(f.packagePath, JSON.stringify(raw));
      const failure = await initializeSessionWorkspace(
        f.packagePath,
        join(f.root, 'session'),
        f.identity
      ).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toContain(expectedText);
      expect((failure as { skillSupply?: unknown }).skillSupply).toEqual(expectedRefusal);
      expect(existsSync(f.workSlot)).toBe(false);
    }
  );

  it('refuses duplicate Skill entries before workspace setup', async () => {
    const f = skillFixture();
    const raw = JSON.parse(readFileSync(f.packagePath, 'utf8')) as {
      supply: { skills: unknown[] };
    };
    raw.supply.skills.push(raw.supply.skills[0]);
    writeFileSync(f.packagePath, JSON.stringify(raw));
    const failure = await initializeSessionWorkspace(
      f.packagePath,
      join(f.root, 'session'),
      f.identity
    ).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain('selected-skill');
    expect((failure as { skillSupply?: unknown }).skillSupply).toEqual({
      entry: 'selected-skill',
      problem: 'unsupported_entry',
    });
    expect(existsSync(f.workSlot)).toBe(false);
  });
});
