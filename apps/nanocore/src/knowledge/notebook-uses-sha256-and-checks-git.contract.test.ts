// openkit-test-platform: posix
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it, onTestFinished } from 'vitest';
import { arrangeConversationPolicy } from '../test-support/conversation-policy.js';
import {
  type Core,
  disposeCores,
  ok,
  type Person,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import {
  lastToolResult,
  type ModelProvider,
  startModelProvider,
  useModelProvider,
} from '../test-support/model-provider-stub.js';
import { page } from '../test-support/workspace-content.js';

/*
 * Every new notebook uses SHA-256 and reftable, carries schema/scope-schema.yaml in its commit
 * tree, answers with 64-hex revision IDs, refuses 40-hex revision IDs, and Core fails boot in
 * plain words when Git is older than 2.45, missing, or unreadable without creating Data Root files.
 */

const HEX_64 = /^[a-f0-9]{64}$/;
const OLD_SHA1 = 'a'.repeat(40);

let core: Core;
let provider: ModelProvider;
let team: Awaited<ReturnType<typeof seedTeam>>;
const call = (operation: string, input: object, person: Person) =>
  core.call(operation, input as Readonly<Record<string, unknown>>, person.session);

beforeAll(async () => {
  team = await seedTeam();
  provider = await startModelProvider();
  await useModelProvider(team.dataRoot, provider);
  await arrangeConversationPolicy(team.dataRoot, team.administrator.userId);
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
});
afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

function gitConfig(repoPath: string, args: readonly string[]): string {
  return execFileSync('git', [`--git-dir=${repoPath}`, ...args], { encoding: 'utf8' }).trim();
}

it('new notebooks use SHA-256 with schema in the Git tree, return 64-hex IDs, and refuse 40-hex IDs across Workspace, User, and Server', async () => {
  // 1. Workspace scope
  const wsList = ok(
    await call('knowledge.notebook.list', { workspaceId: team.workspaceId }, team.owner)
  );
  expect(wsList.notebookRevision).toMatch(HEX_64);
  const wsRepo = join(team.dataRoot, 'workspaces', team.workspaceId, 'knowledge', 'notebook.git');
  expect(gitConfig(wsRepo, ['rev-parse', '--show-object-format'])).toBe('sha256');
  expect(gitConfig(wsRepo, ['rev-parse', '--show-ref-format'])).toBe('reftable');
  expect(
    gitConfig(wsRepo, ['cat-file', '-p', `${wsList.notebookRevision}:schema/scope-schema.yaml`])
  ).toContain('schema_version:');

  // Refuses 40-hex baseRevision on Workspace edits and history
  const wsPage = page('Harbour', 'Boats dock at six.', {
    kind: 'workspace',
    workspaceId: team.workspaceId,
  });
  expect(
    await call(
      'knowledge.notebook.create',
      {
        workspaceId: team.workspaceId,
        baseRevision: OLD_SHA1,
        path: 'harbour.md',
        summary: 'Add harbour',
        content: wsPage,
      },
      team.owner
    )
  ).toMatchObject({ status: 400 });
  expect(
    await call(
      'knowledge.notebook.history',
      { workspaceId: team.workspaceId, revision: OLD_SHA1 },
      team.owner
    )
  ).toMatchObject({ status: 400 });

  // Refuses editing schema/scope-schema.yaml through notebook edit operations
  expect(
    await call(
      'knowledge.notebook.update',
      {
        workspaceId: team.workspaceId,
        baseRevision: wsList.notebookRevision,
        changes: [{ path: 'schema/scope-schema.yaml', content: 'schema_version: hacked\n' }],
        summary: 'Attempt direct schema edit',
      },
      team.owner
    )
  ).toMatchObject({ status: 400 });

  // 2. User Memory scope
  const memCreated = ok(
    await call(
      'memory.create',
      {
        baseRevision: null,
        pageId: 'tea',
        summary: 'Add tea',
        content: page('Tea', 'Jasmine.', { kind: 'user', userId: team.owner.userId }),
      },
      team.owner
    )
  );
  expect(memCreated.notebookRevision).toMatch(HEX_64);
  const memRepo = join(team.dataRoot, 'users', team.owner.userId, 'memory', 'notebook.git');
  expect(gitConfig(memRepo, ['rev-parse', '--show-object-format'])).toBe('sha256');
  expect(gitConfig(memRepo, ['rev-parse', '--show-ref-format'])).toBe('reftable');
  expect(
    gitConfig(memRepo, [
      'cat-file',
      '-p',
      `${memCreated.notebookRevision}:schema/scope-schema.yaml`,
    ])
  ).toContain('schema_version:');

  // Refuses 40-hex baseRevision on User Memory
  expect(
    await call(
      'memory.update',
      {
        baseRevision: OLD_SHA1,
        pageId: 'tea',
        summary: 'Old sha1 update',
        content: page('Tea', 'Oolong.', { kind: 'user', userId: team.owner.userId }),
      },
      team.owner
    )
  ).toMatchObject({ status: 400 });

  // 3. Server Knowledge scope: read-only retrieval creates nothing; first write initializes SHA-256 + reftable.
  const administered = ok(await call('workspace.list', {}, team.administrator)).items[0].workspace
    .id;
  const unusedSrvRetrieval = ok(
    await call(
      'knowledge.retrieval',
      {
        workspaceId: administered,
        query: 'runbook',
        sourceScope: 'server',
      },
      team.administrator
    )
  );
  expect(unusedSrvRetrieval.sourceScope).toBeNull();
  expect(unusedSrvRetrieval.notebookRevision).toBeNull();

  provider.answer = (request) => ({
    toolCalls: [
      lastToolResult(request) === undefined
        ? {
            name: 'knowledge_notebook_edit',
            arguments: {
              changes: [
                {
                  path: 'runbook.md',
                  content: page('Runbook', 'Check the service status.', { kind: 'server' }),
                },
              ],
            },
          }
        : { name: 'knowledge_notebook_update', arguments: { summary: 'Add runbook.' } },
    ],
  });
  const srvMaintained = ok(
    await call('knowledge.server.maintain', { instruction: 'Add runbook.' }, team.administrator)
  );
  const srvProposal = ok(
    await call(
      'knowledge.server.proposal.read',
      { proposalId: srvMaintained.proposalId },
      team.administrator
    )
  );
  const srvAccepted = ok(
    await call(
      'knowledge.server.proposal.decide',
      {
        proposalId: srvMaintained.proposalId,
        proposalDigest: srvProposal.proposalDigest,
        baseRevision: srvProposal.baseRevision,
        candidateRevision: srvProposal.candidateRevision,
        decision: 'accepted',
      },
      team.administrator
    )
  );
  expect(srvAccepted.notebookRevision).toMatch(HEX_64);
  const srvRepo = join(team.dataRoot, 'server', 'knowledge', 'notebook.git');
  expect(gitConfig(srvRepo, ['rev-parse', '--show-object-format'])).toBe('sha256');
  expect(gitConfig(srvRepo, ['rev-parse', '--show-ref-format'])).toBe('reftable');
  expect(
    gitConfig(srvRepo, [
      'cat-file',
      '-p',
      `${srvAccepted.notebookRevision}:schema/scope-schema.yaml`,
    ])
  ).toContain('schema_version:');

  // Refuses 40-hex revision on Server Knowledge Proposal decision
  expect(
    await call(
      'knowledge.server.proposal.decide',
      {
        proposalId: `kp_${'1'.repeat(64)}`,
        proposalDigest: `sha256:${'2'.repeat(64)}`,
        baseRevision: OLD_SHA1,
        candidateRevision: 'b'.repeat(64),
        decision: 'rejected',
      },
      team.administrator
    )
  ).toMatchObject({ status: 400 });
});

it.each([
  {
    label: 'Git older than 2.45',
    script: '#!/bin/sh\necho "git version 2.39.5"\n',
    expected: /Git 2\.45 or newer is required for Knowledge notebooks, found Git 2\.39/,
  },
  {
    label: 'unreadable git version output',
    script: '#!/bin/sh\necho "not a git version"\n',
    expected:
      /Git 2\.45 or newer is required for Knowledge notebooks, found unreadable git version output/,
  },
  {
    label: 'no git on PATH',
    script: null,
    expected: /Git 2\.45 or newer is required for Knowledge notebooks, no git found/,
  },
])(
  'Core fails boot in plain words when Git is $label and leaves the Data Root empty',
  async ({ script, expected }) => {
    const dir = mkdtempSync(join(tmpdir(), 'git-boot-check-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const fakeBin = join(dir, 'bin');
    const dataRoot = join(dir, 'data-root');
    execFileSync('mkdir', ['-p', fakeBin, dataRoot]);
    if (script !== null) {
      const fakeGit = join(fakeBin, 'git');
      writeFileSync(fakeGit, script, 'utf8');
      chmodSync(fakeGit, 0o755);
    }

    await expect(
      startCore({
        dataRoot,
        mode: 'local',
        env: { PATH: script === null ? fakeBin : `${fakeBin}:${process.env.PATH ?? ''}` },
      })
    ).rejects.toThrow(expected);

    expect(readdirSync(dataRoot)).toEqual([]);
  }
);
