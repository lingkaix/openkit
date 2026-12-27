// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { watch } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { shutdownCoreStorageClient } from '../storage/core-write-entry.js';
import {
  type Caller,
  type Core,
  copyRoot,
  disposeCores,
  ok,
  partOfSetup,
  type Reply,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { createMcpHttpStub, type McpHttpStub } from '../test-support/mcp-http-stub.js';
import { eventually } from '../test-support/outside-host.js';
import {
  openOperator,
  placeVaultKey,
  presentCredential,
  type RegisteredTool,
  registerTool,
} from '../test-support/stored-credentials.js';
import { storedBytes } from '../test-support/vault-values.js';
import {
  type ContentRead,
  writeKnowledge,
  writeWorkspaceContent,
} from '../test-support/workspace-content.js';
import { readVaultItem } from '../vault/vault-storage.js';

/** Codes with which Core says that another storage operation holds the Workspace for a moment. */
const BUSY = ['workspace_frozen', 'capacity-exceeded'];

let team: Awaited<ReturnType<typeof seedTeam>>;
let upstream: McpHttpStub;
let operator: Caller;
/** A tool of the Workspace, and the grant by which it gets the stored secret of the Workspace. */
let secret: () => {
  readonly tool: RegisteredTool;
  readonly grantId: string;
  readonly referenceId: string;
};
let storedValue: () => Uint8Array;
/** The deployment with an archived Workspace that has content, a Token and a stored secret. */
let archived: string;
/** The registry revision that a person sees when a case begins. */
let revision: number;
let content: readonly ContentRead[];
let knowledge: () => readonly ContentRead[];
let bearer: Caller;

function start(dataRoot: string): Promise<Core> {
  // A deletion records the build that made its last backup.
  return startCore({ dataRoot, mode: 'server', identified: true });
}

/** Starts one more copy of the deployment for a case. */
async function resume(dataRoot?: string): Promise<Core> {
  const core = await start(dataRoot ?? (await copyRoot(archived)));
  const { items } = ok(await call(core, 'workspace.list', {}, team.owner.session));
  const isIt = ({ workspace }: { workspace: { id: string } }) => workspace.id === team.workspaceId;
  revision = items.find(isIt).registryRevision;
  return core;
}

/** Calls one operation, and waits while a backup that Core takes by itself holds the Workspace. */
async function call(
  core: Core,
  operation: string,
  input: Readonly<Record<string, unknown>>,
  caller?: Caller,
  requestId?: string
): Promise<Reply> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const reply = await core.call(operation, input, caller, requestId);
    if (!BUSY.includes(reply.body?.code) || Date.now() > deadline) return reply;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

function remove(core: Core, caller: Caller, requestId: string = randomUUID(), change = {}) {
  const { workspaceId } = team;
  return call(
    core,
    'workspace.delete',
    {
      workspaceId,
      expectedRegistryRevision: revision,
      confirmation: `permanently-delete-workspace:${workspaceId}:${revision}`,
      ...change,
    },
    caller,
    requestId
  );
}

/** Counts the changes of the files of a Core, and ends its process right after the `last` one. */
function watchChanges(core: Core, last = Number.POSITIVE_INFINITY) {
  let changes = 0;
  const watcher = watch(core.dataRoot, { recursive: true }, (kind) => {
    if (kind !== 'rename') return;
    changes += 1;
    if (changes === last) void core.kill();
  });
  return {
    /** Stops counting, and says how many changes there were. */
    stop: (): number => {
      watcher.close();
      return changes;
    },
  };
}

const callers = (): readonly (readonly [string, Caller])[] => [
  ['the owner', team.owner.session],
  ['a member', team.member.session],
  ['a Token of a member', bearer],
  ['an administrator', team.administrator.session],
];

/** Whether each caller reads the content; a Workspace is open to all of them or closed to all of them. */
async function access(core: Core, reads = content): Promise<'open' | 'closed'> {
  const seen = new Set<string>();
  for (const [name, caller] of callers()) {
    for (const { name: what, operation, input, marker } of reads) {
      const reply = await call(core, operation, input, caller);
      if (reply.status !== 200) expect(reply.raw, `${what} for ${name}`).not.toContain(marker);
      seen.add(reply.status === 200 ? 'open' : 'closed');
    }
    const listed = await call(core, 'workspace.list', {}, caller);
    seen.add(listed.raw.includes(team.workspaceId) ? 'open' : 'closed');
  }
  expect([...seen]).toHaveLength(1);
  return seen.has('open') ? 'open' : 'closed';
}

beforeAll(async () => {
  team = await seedTeam();
  await placeVaultKey(team.dataRoot);
  upstream = await createMcpHttpStub();
  let core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
  const { workspaceId, owner, member, administrator } = team;
  // A Knowledge source of an archived Workspace has no reader today, so this file cannot use it as a witness.
  knowledge = await partOfSetup(async () =>
    (await writeKnowledge(core, workspaceId, owner)).filter(
      ({ operation }) => operation !== 'knowledge.source.read'
    )
  );
  content = await writeWorkspaceContent(core, workspaceId, owner);
  bearer = {
    authorization: `Bearer ${
      ok(
        await core.call(
          'token.create',
          {
            scope: 'workspace',
            workspaceIds: [workspaceId],
            ownerUserId: member.userId,
            expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          },
          administrator.session
        )
      ).token
    }`,
  };
  operator = await openOperator(core, administrator);
  secret = await partOfSetup(async () => {
    const owned = { kind: 'workspace', workspaceId } as const;
    const tool = await registerTool(core, operator, owned, upstream.url);
    const material = { secretKind: 'mcp-credential', material: 'fixture-workspace-secret' };
    const { referenceId } = ok(
      await core.call('vault.secret-create', { workspaceId, ...material }, operator)
    );
    const grant = {
      workspaceId,
      referenceId,
      injectionPath: 'gateway-only',
      destination: new URL(upstream.url).origin,
    };
    const { grantId } = ok(await core.call('vault.grant-create', grant, operator));
    const { reply, presented } = await presentCredential(core, operator, upstream, tool, grantId);
    ok(reply);
    expect(presented).toContain('Bearer fixture-workspace-secret');
    return { tool, grantId, referenceId };
  });
  await core.stop();

  // Ask the Vault of the stopped deployment for the bytes to look for after deletion.
  storedValue = await partOfSetup(async () => {
    try {
      const previous = await readVaultItem(
        team.dataRoot,
        { ownerScope: 'workspace', workspaceId },
        secret().referenceId
      );
      if (!previous?.sealed) throw new Error('The original Workspace has no saved value.');
      return previous.sealed.ciphertext;
    } finally {
      await shutdownCoreStorageClient(team.dataRoot);
    }
  });
  core = await start(team.dataRoot);
  // An archive can be accepted first and complete later; the same request then tells its state.
  const archive = () => core.call('workspace.archive', { workspaceId }, owner.session);
  await eventually('the archive', async () =>
    (await archive()).body?.state === 'archived' ? true : undefined
  );
  expect(await access(core)).toBe('open');
  await core.stop();
  archived = core.dataRoot;
});

afterAll(async () => {
  await disposeCores();
  await upstream?.close();
});

describe('a deleted Workspace', () => {
  it('gives nobody its content or its place in a list, also after a crash', async () => {
    // A-STO-101, A-POL-121
    let core = await resume();
    const requestId = randomUUID();
    const deletion = ok(await remove(core, team.owner.session, requestId));
    expect(deletion.deletion).toMatchObject({ workspaceId: team.workspaceId, status: 'deleted' });
    for (const restarted of [false, true]) {
      if (restarted) {
        await core.kill();
        core = await start(core.dataRoot);
      }
      expect(await access(core)).toBe('closed');
      for (const [name, caller] of callers()) {
        const { workspaceId } = team;
        const revived = await call(core, 'workspace.unarchive', { workspaceId }, caller);
        expect(revived.status, `${name}: ${revived.raw}`).toBeGreaterThanOrEqual(400);
      }
    }
    // The same request is answered with the same deletion.
    expect(ok(await remove(core, team.owner.session, requestId)).deletion).toMatchObject({
      workspaceId: team.workspaceId,
      status: 'deleted',
    });
  });

  it('leaves nobody the use of its stored secret, also after a crash', async () => {
    // A-STO-101, A-VLT-13
    const { tool, grantId } = secret();
    let core = await resume();
    ok(await remove(core, team.owner.session));
    for (const restarted of [false, true]) {
      if (restarted) {
        await core.kill();
        core = await start(core.dataRoot);
      }
      const { reply, presented } = await presentCredential(core, operator, upstream, tool, grantId);
      expect(reply.status, reply.raw).toBeGreaterThanOrEqual(400);
      expect(presented).toEqual([]);
    }
  });

  it('takes its stored secrets along, and none of another Workspace', async () => {
    // A-STO-101; ENG-DELETED-FINAL-1223
    const { owner } = team;
    const core = await resume();
    const other = ok(await call(core, 'workspace.create', { name: 'Other team' }, owner.session));
    const kept = { secretKind: 'mcp-credential', material: 'fixture-other-secret' };
    const { referenceId } = ok(
      await call(core, 'vault.secret-create', { workspaceId: other.id, ...kept }, operator)
    );
    expect((await storedBytes(core)).includes(storedValue())).toBe(true);
    ok(await remove(core, owner.session));
    expect((await storedBytes(core)).includes(storedValue())).toBe(false);
    // Issuing this grant requires the current value of the other Workspace to open.
    ok(
      await call(
        core,
        'vault.grant-create',
        {
          workspaceId: other.id,
          referenceId,
          injectionPath: 'gateway-only',
          destination: new URL(upstream.url).origin,
        },
        operator
      )
    );
  });

  it('takes its stored secrets along while nobody can open the Vault', async () => {
    // A-STO-101; ENG-DELETED-FINAL-1223
    const { owner } = team;
    const dataRoot = await copyRoot(archived);
    const path = join(dataRoot, 'config', 'server.jsonc');
    const { vault: _key, ...locked } = JSON.parse(await readFile(path, 'utf8'));
    await writeFile(path, JSON.stringify(locked));
    const core = await resume(dataRoot);
    expect((await storedBytes(core)).includes(storedValue())).toBe(true);
    ok(await remove(core, owner.session));
    expect((await storedBytes(core)).includes(storedValue())).toBe(false);
  });

  it('gives nobody its Knowledge, also after a crash', async () => {
    // A-STO-101
    const reads = knowledge();
    let core = await resume();
    expect(await access(core, reads)).toBe('open');
    ok(await remove(core, team.owner.session));
    expect(await access(core, reads)).toBe('closed');
    await core.kill();
    core = await start(core.dataRoot);
    expect(await access(core, reads)).toBe('closed');
  });

  it('is deleted by its owner or a current administrator, never by an ordinary member', async () => {
    // A-POL-23, A-POL-76; SUP-WS-DELETE-RIGHTS-1222
    const core = await resume();
    for (const caller of [team.member.session, bearer]) {
      const refused = await remove(core, caller);
      expect(refused.status, refused.raw).toBe(403);
    }
    expect(await access(core)).toBe('open');
    ok(await remove(core, team.administrator.session));
    expect(await access(core)).toBe('closed');
  });

  it('needs a current authority, the exact confirmation and the current revision', async () => {
    // A-POL-23, A-FLT-58
    const core = await resume();
    const { workspaceId, owner, outsider } = team;
    const older = revision - 1;
    for (const [name, reply] of [
      ['no credential', await remove(core, {})],
      ['a person outside the Workspace', await remove(core, outsider.session)],
      ['no confirmation', await remove(core, owner.session, undefined, { confirmation: 'yes' })],
      [
        'an older revision',
        await remove(core, owner.session, undefined, {
          expectedRegistryRevision: older,
          confirmation: `permanently-delete-workspace:${workspaceId}:${older}`,
        }),
      ],
    ] as const)
      expect(reply.status, `${name}: ${reply.raw}`).toBeGreaterThanOrEqual(400);
    expect(await access(core)).toBe('open');
  });

  it('is closed or complete, never something between, wherever a crash interrupts its deletion', async () => {
    // A-STO-101, A-FLT-57
    // How far a deletion is shows in the changes of its files, and a busy machine does not shift them.
    const whole = await resume();
    const files = watchChanges(whole);
    ok(await remove(whole, team.owner.session));
    // The crashes come closer and closer to the change that decides between open and closed.
    let [open, closed] = [0, files.stop()];
    await whole.stop();

    let interrupted = 0;
    while (closed - open > 1) {
      const last = Math.floor((open + closed) / 2);
      let core = await resume();
      const requestId = randomUUID();
      const crash = watchChanges(core, last);
      const reply = await remove(core, team.owner.session, requestId).catch(() => undefined);
      crash.stop();
      await core.kill();
      core = await start(core.dataRoot);
      const state = await access(core);
      if (reply?.status === 200) expect(state).toBe('closed');
      else interrupted += 1;
      if (state === 'closed') closed = last;
      else open = last;
      // Without an answer the outcome is unknown; the same request settles it.
      const settled = await remove(core, team.owner.session, requestId);
      expect(settled.status, `after change ${last} of a deletion: ${settled.raw}`).toBe(200);
      expect(await access(core)).toBe('closed');
      expect((await storedBytes(core)).includes(storedValue())).toBe(false);
      await core.stop();
    }
    expect(interrupted).toBeGreaterThan(0);
  }, 300_000);
});
