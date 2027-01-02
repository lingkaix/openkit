// openkit-test-platform: posix
import { randomBytes } from 'node:crypto';
import { readdir, readFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { OPERATION_REGISTRY } from '@openkit/app-api-schemas';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  type Caller,
  type Core,
  type CoreStart,
  disposeCores,
  joinWorkspace,
  MOVABLE_CLOCK,
  ok,
  runningCore,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { createMcpHttpStub, type McpHttpStub } from '../test-support/mcp-http-stub.js';
import { PUBLISHED_OPERATIONS, publishedInput } from '../test-support/operation-inputs.js';
import {
  openOperator,
  placeVaultKey,
  presentCredential,
  type RegisteredTool,
  registerTool,
} from '../test-support/stored-credentials.js';
import { installWorkspaceMoveCopy } from '../test-support/vault-values.js';

const CATALOG = OPERATION_REGISTRY as unknown as Readonly<
  Record<string, { readonly mutating: boolean }>
>;

let core: Core;

beforeEach(async () => {
  core = await runningCore(core);
});
let upstream: McpHttpStub;
let operator: Caller;
let team: Awaited<ReturnType<typeof seedTeam>>;
let keyFilePath: string;
let tool: RegisteredTool;
/** Every secret that a case gave to Core. */
const secrets: string[] = [];

function newSecret(): string {
  const secret = `fixture-secret-${randomBytes(12).toString('hex')}`;
  secrets.push(secret);
  return secret;
}

beforeAll(async () => {
  team = await seedTeam();
  keyFilePath = await placeVaultKey(team.dataRoot);
  upstream = await createMcpHttpStub();
  core = await start(team.dataRoot);
  operator = await openOperator(core, team.administrator);
  tool = await registerTool(core, operator, { kind: 'server' }, upstream.url);
});

afterAll(async () => {
  await disposeCores();
  await upstream?.close();
});

function start(dataRoot: string, clock: Partial<CoreStart> = {}): Promise<Core> {
  return startCore({ dataRoot, mode: 'server', ...clock });
}

async function administer(operation: string, input: Readonly<Record<string, unknown>>) {
  return ok(await core.call(operation, input, operator));
}

async function storeSecret(): Promise<{
  readonly referenceId: string;
  readonly secret: string;
  readonly currentVersion: number;
}> {
  const secret = newSecret();
  const stored = await administer('vault.server-mcp-secret-create', { material: secret });
  expect(stored.status).toBe('active');
  return { referenceId: stored.referenceId, secret, currentVersion: stored.currentVersion };
}

async function grant(referenceId: string, terms = {}): Promise<string> {
  const issued = await administer('vault.server-mcp-grant-create', {
    referenceId,
    destination: new URL(upstream.url).origin,
    ...terms,
  });
  return issued.grantId;
}

/** Asks the upstream tool server for its tools, with the credential that this grant allows. */
function useGrant(grantId: string) {
  return presentCredential(core, operator, upstream, tool, grantId);
}

async function expectUsable(grantId: string, secret: string): Promise<void> {
  const { reply, presented } = await useGrant(grantId);
  ok(reply);
  expect(presented.length).toBeGreaterThan(0);
  expect(new Set(presented)).toEqual(new Set([`Bearer ${secret}`]));
}

/** The use is refused before anything reaches the upstream server. */
async function expectRefused(grantId: string): Promise<void> {
  const { reply, presented } = await useGrant(grantId);
  expect(reply.status, reply.raw).toBeGreaterThanOrEqual(400);
  expect(presented).toEqual([]);
}

/** The use is refused, and a crash does not bring it back. */
async function expectUnusable(grantId: string, clock: Partial<CoreStart> = {}): Promise<void> {
  await expectRefused(grantId);
  await core.kill();
  core = await start(core.dataRoot, clock);
  await expectRefused(grantId);
}

describe('a stored secret', () => {
  it('reaches the intended server while its grant is current, also after a crash', async () => {
    // A-VLT-3, A-VLT-7
    const { referenceId, secret } = await storeSecret();
    const grantId = await grant(referenceId);
    await expectUsable(grantId, secret);
    await core.kill();
    core = await start(core.dataRoot);
    await expectUsable(grantId, secret);
  });

  it('is not usable from the moment that its grant is revoked, while another grant stays usable', async () => {
    // A-VLT-8, A-VLT-13
    const { referenceId, secret } = await storeSecret();
    const [revoked, kept] = [await grant(referenceId), await grant(referenceId)];
    await expectUsable(revoked, secret);
    await administer('vault.server-mcp-grant-revoke', { grantId: revoked });
    await expectUnusable(revoked);
    await expectUsable(kept, secret);
  });

  it('is not usable through any grant after the secret itself is revoked', async () => {
    // A-VLT-7, A-VLT-13, A-VLT-15
    const { referenceId, secret } = await storeSecret();
    const grantId = await grant(referenceId);
    await expectUsable(grantId, secret);
    await administer('vault.server-mcp-secret-revoke', { referenceId });
    await expectUnusable(grantId);
    const reply = await core.call(
      'vault.server-mcp-grant-create',
      { referenceId, destination: new URL(upstream.url).origin },
      operator
    );
    expect(reply.status).toBeGreaterThanOrEqual(400);
  });

  it('is not usable after its grant expires', async () => {
    // A-VLT-14
    await core.stop();
    core = await start(core.dataRoot, MOVABLE_CLOCK);
    const { referenceId, secret } = await storeSecret();
    const lifetimeMs = 600_000;
    const expiresAt = new Date(core.now() + lifetimeMs).toISOString();
    const grantId = await grant(referenceId, { expiresAt });
    await expectUsable(grantId, secret);
    await core.passTime(lifetimeMs);
    await expectUnusable(grantId, { daysLater: lifetimeMs / 86_400_000 });
    await core.stop();
    core = await start(core.dataRoot);
  });

  it('is usable only for the purpose that a narrowed grant keeps', async () => {
    // A-VLT-3, A-VLT-8
    const { referenceId, secret } = await storeSecret();
    const narrow = (grantId: string, targetCapabilityId: string) =>
      core.call(
        'vault.server-mcp-grant-narrow',
        { grantId, constraints: { targetCapabilityId } },
        operator
      );
    // The tool list is what a preview reads.
    const wide = await grant(referenceId);
    const kept = ok(await narrow(wide, 'mcp.list-tools')).grant.grantId;
    await expectUsable(kept, secret);
    await expectRefused(wide);
    const other = ok(await narrow(await grant(referenceId), 'mcp.call-tool')).grant.grantId;
    await expectUnusable(other);
    expect((await narrow(other, 'mcp.list-tools')).status).toBeGreaterThanOrEqual(400);
    await expectRefused(other);
  });

  it('is not usable while the Vault is locked or has no key, and is usable again afterwards', async () => {
    // A-VLT-15
    const { referenceId, secret } = await storeSecret();
    const grantId = await grant(referenceId);
    ok(await core.call('vault.lock', {}, team.administrator.session));
    await expectRefused(grantId);
    ok(await core.call('vault.unlock', {}, team.administrator.session));
    await expectUsable(grantId, secret);

    await core.stop();
    await rename(keyFilePath, `${keyFilePath}.away`);
    core = await start(core.dataRoot);
    await expectRefused(grantId);
    await core.stop();
    await rename(`${keyFilePath}.away`, keyFilePath);
    core = await start(core.dataRoot);
    await expectUsable(grantId, secret);
  });

  it('keeps Server Vault administration and lock with an administrator', async () => {
    // A-POL-60
    const { referenceId, secret, currentVersion } = await storeSecret();
    const grantId = await grant(referenceId);
    const { workspaceId, owner, member } = team;
    for (const caller of [owner.session, member.session, {}])
      for (const [operation, input] of [
        ['vault.server-mcp-secret-create', { material: newSecret() }],
        [
          'vault.server-mcp-secret-rotate',
          { referenceId, expectedVersion: currentVersion, material: newSecret() },
        ],
        ['vault.server-mcp-secret-revoke', { referenceId }],
        ['vault.server-mcp-grant-create', { referenceId }],
        ['vault.server-mcp-grant-revoke', { grantId }],
        ['vault.server-mcp-reference-list', {}],
        ['vault.server-mcp-grant-list', {}],
        ['vault.lock', {}],
      ] as const) {
        const reply = await core.call(operation, input, caller);
        expect([401, 403], `${operation}: ${reply.raw}`).toContain(reply.status);
      }
    const unauthenticatedCreate = await core.call(
      'vault.secret-create',
      { workspaceId, secretKind: 'api-key', material: newSecret() },
      {}
    );
    expect([401, 403]).toContain(unauthenticatedCreate.status);
    for (const caller of [owner.session, member.session]) {
      const created = ok(
        await core.call(
          'vault.secret-create',
          { workspaceId, secretKind: 'api-key', material: newSecret() },
          caller
        )
      );
      expect(created.referenceId).toEqual(expect.any(String));
    }
    await expectUsable(grantId, secret);
  });

  it('lets an active member and an administrator rebind an unbound Workspace reference', async () => {
    // A-POL-60, A-POL-128
    const { administrator, owner, member, outsider } = team;
    const createdWorkspace = ok(
      await core.call('workspace.create', { name: 'Rebind check' }, owner.session)
    );
    const workspaceId = (createdWorkspace.workspaceId ?? createdWorkspace.id) as string;
    await joinWorkspace(core, workspaceId, owner, member);
    const stored = ok(
      await core.call(
        'vault.secret-create',
        { workspaceId, secretKind: 'api-key', material: newSecret() },
        administrator.session
      )
    );
    const referenceId = stored.referenceId as string;
    const storedForAdmin = ok(
      await core.call(
        'vault.secret-create',
        { workspaceId, secretKind: 'api-key', material: newSecret() },
        administrator.session
      )
    );
    const adminReferenceId = storedForAdmin.referenceId as string;
    expect(adminReferenceId).not.toBe(referenceId);
    await core.stop();
    installWorkspaceMoveCopy(core.dataRoot, workspaceId);
    core = await start(core.dataRoot);
    const beforeRebind = ok(
      await core.call('vault.reference-list', { workspaceId }, administrator.session)
    ) as { items: { referenceId: string; status: string }[] };
    expect(beforeRebind.items.find((entry) => entry.referenceId === referenceId)?.status).toBe(
      'unbound'
    );
    expect(beforeRebind.items.find((entry) => entry.referenceId === adminReferenceId)?.status).toBe(
      'unbound'
    );

    const outsiderReply = await core.call(
      'vault.reference-rebind',
      {
        workspaceId,
        referenceId,
        materialBase64: Buffer.from(newSecret()).toString('base64'),
      },
      outsider.session
    );
    expect(outsiderReply.status, outsiderReply.raw).toBe(403);
    const afterRefusal = ok(
      await core.call('vault.reference-list', { workspaceId }, administrator.session)
    ) as { items: { referenceId: string; status: string }[] };
    expect(afterRefusal.items.find((entry) => entry.referenceId === referenceId)?.status).toBe(
      'unbound'
    );

    const memberRebound = ok(
      await core.call(
        'vault.reference-rebind',
        {
          workspaceId,
          referenceId,
          materialBase64: Buffer.from(newSecret()).toString('base64'),
        },
        member.session
      )
    );
    expect(memberRebound.status).toBe('active');
    expect(memberRebound.referenceId).not.toBe(referenceId);
    expect(memberRebound.referenceId).not.toBe(adminReferenceId);
    const afterMember = ok(
      await core.call('vault.reference-list', { workspaceId }, administrator.session)
    ) as { items: { referenceId: string; status: string }[] };
    expect(afterMember.items.find((entry) => entry.referenceId === referenceId)?.status).toBe(
      'unbound'
    );
    expect(afterMember.items.find((entry) => entry.referenceId === adminReferenceId)?.status).toBe(
      'unbound'
    );
    expect(
      afterMember.items.find((entry) => entry.referenceId === memberRebound.referenceId)?.status
    ).toBe('active');

    const administratorRebound = ok(
      await core.call(
        'vault.reference-rebind',
        {
          workspaceId,
          referenceId: adminReferenceId,
          materialBase64: Buffer.from(newSecret()).toString('base64'),
        },
        administrator.session
      )
    );
    expect(administratorRebound.status).toBe('active');
    expect(administratorRebound.referenceId).not.toBe(adminReferenceId);
    expect(administratorRebound.referenceId).not.toBe(referenceId);
    expect(administratorRebound.referenceId).not.toBe(memberRebound.referenceId);
    const afterAdministrator = ok(
      await core.call('vault.reference-list', { workspaceId }, administrator.session)
    ) as { items: { referenceId: string; status: string }[] };
    expect(afterAdministrator.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ referenceId, status: 'unbound' }),
        expect.objectContaining({ referenceId: adminReferenceId, status: 'unbound' }),
        expect.objectContaining({ referenceId: memberRebound.referenceId, status: 'active' }),
        expect.objectContaining({
          referenceId: administratorRebound.referenceId,
          status: 'active',
        }),
      ])
    );
  });

  it('lets the Workspace owner and an administrator withdraw Workspace secrets and grants while refusing a member and the owner of another Workspace', async () => {
    // A-IDN-21, A-POL-23, A-POL-60
    const { workspaceId, administrator, owner, member, outsider } = team;
    // Member also owns a separate Workspace, and outsider owns another Workspace, to prove ownership never crosses Workspaces.
    const memberOwnedWs = ok(
      await core.call('workspace.create', { name: 'Member Owned' }, member.session)
    ).id as string;
    const outsiderOwnedWs = ok(
      await core.call('workspace.create', { name: 'Outsider Owned' }, outsider.session)
    ).id as string;
    expect(memberOwnedWs).not.toBe(workspaceId);
    expect(outsiderOwnedWs).not.toBe(workspaceId);

    const secretForOwner = ok(
      await core.call(
        'vault.secret-create',
        { workspaceId, secretKind: 'api-key', material: newSecret() },
        administrator.session
      )
    );
    const grantForOwner = ok(
      await core.call(
        'vault.grant-create',
        {
          workspaceId,
          referenceId: secretForOwner.referenceId,
          injectionPath: 'gateway-only',
          destination: 'https://tool.example.test',
        },
        administrator.session
      )
    );
    const secretForAdmin = ok(
      await core.call(
        'vault.secret-create',
        { workspaceId, secretKind: 'api-key', material: newSecret() },
        administrator.session
      )
    );
    const grantForAdmin = ok(
      await core.call(
        'vault.grant-create',
        {
          workspaceId,
          referenceId: secretForAdmin.referenceId,
          injectionPath: 'gateway-only',
          destination: 'https://tool.example.test',
        },
        administrator.session
      )
    );

    // The owner of another Workspace cannot administer this Workspace vault.
    for (const [operation, input] of [
      ['vault.secret-create', { workspaceId, secretKind: 'api-key', material: newSecret() }],
      [
        'vault.secret-rotate',
        { workspaceId, referenceId: secretForOwner.referenceId, material: newSecret() },
      ],
      [
        'vault.grant-create',
        { workspaceId, referenceId: secretForOwner.referenceId, injectionPath: 'gateway-only' },
      ],
      [
        'vault.grant-narrow',
        {
          workspaceId,
          grantId: grantForOwner.grantId,
          constraints: { targetCapabilityId: 'mcp.list-tools' },
        },
      ],
      ['vault.grant-revoke', { workspaceId, grantId: grantForOwner.grantId }],
      ['vault.secret-revoke', { workspaceId, referenceId: secretForOwner.referenceId }],
    ] as const) {
      const reply = await core.call(operation, input, outsider.session);
      expect(reply.status, `${operation}: ${reply.raw}`).toBe(403);
    }

    // An active member may add and replace items, and still cannot approve grants or withdraw an item another person added.
    ok(
      await core.call(
        'vault.secret-create',
        { workspaceId, secretKind: 'api-key', material: newSecret() },
        member.session
      )
    );
    ok(
      await core.call(
        'vault.secret-rotate',
        { workspaceId, referenceId: secretForOwner.referenceId, material: newSecret() },
        member.session
      )
    );
    for (const [operation, input] of [
      [
        'vault.grant-create',
        { workspaceId, referenceId: secretForOwner.referenceId, injectionPath: 'gateway-only' },
      ],
      [
        'vault.grant-narrow',
        {
          workspaceId,
          grantId: grantForOwner.grantId,
          constraints: { targetCapabilityId: 'mcp.list-tools' },
        },
      ],
      ['vault.grant-revoke', { workspaceId, grantId: grantForOwner.grantId }],
      ['vault.secret-revoke', { workspaceId, referenceId: secretForOwner.referenceId }],
    ] as const) {
      const reply = await core.call(operation, input, member.session);
      expect(reply.status, `${operation}: ${reply.raw}`).toBe(403);
    }

    // Plain member loses nothing readable or personal: lists and own login inventory stay available.
    expect((await core.call('vault.reference-list', { workspaceId }, member.session)).status).toBe(
      200
    );
    expect((await core.call('vault.grant-list', { workspaceId }, member.session)).status).toBe(200);
    expect((await core.call('vault.use-list', { workspaceId }, member.session)).status).toBe(200);
    expect((await core.call('vault.login-list', {}, member.session)).status).toBe(200);

    // The Workspace owner may add and replace items, and still cannot approve grants.
    ok(
      await core.call(
        'vault.secret-create',
        { workspaceId, secretKind: 'api-key', material: newSecret() },
        owner.session
      )
    );
    ok(
      await core.call(
        'vault.secret-rotate',
        { workspaceId, referenceId: secretForOwner.referenceId, material: newSecret() },
        owner.session
      )
    );
    for (const [operation, input] of [
      [
        'vault.grant-create',
        { workspaceId, referenceId: secretForOwner.referenceId, injectionPath: 'gateway-only' },
      ],
      [
        'vault.grant-narrow',
        {
          workspaceId,
          grantId: grantForOwner.grantId,
          constraints: { targetCapabilityId: 'mcp.list-tools' },
        },
      ],
    ] as const) {
      const reply = await core.call(operation, input, owner.session);
      expect(reply.status, `${operation}: ${reply.raw}`).toBe(403);
    }

    // Secrets and grants are still active after all refused attempts.
    const refsBeforeWithdraw = ok(
      await core.call('vault.reference-list', { workspaceId }, member.session)
    ) as { items: { referenceId: string; status: string }[] };
    expect(
      refsBeforeWithdraw.items.find((entry) => entry.referenceId === secretForOwner.referenceId)
        ?.status
    ).toBe('active');

    // Workspace owner withdraws both a grant and a secret of their own Workspace.
    const ownerRevokedGrant = ok(
      await core.call(
        'vault.grant-revoke',
        { workspaceId, grantId: grantForOwner.grantId },
        owner.session
      )
    );
    expect(ownerRevokedGrant.status).toBe('revoked');

    const ownerRevokedSecret = ok(
      await core.call(
        'vault.secret-revoke',
        { workspaceId, referenceId: secretForOwner.referenceId },
        owner.session
      )
    );
    expect(ownerRevokedSecret.status).toBe('revoked');

    // Administrator retains grant narrowing and withdrawal.
    const narrowed = ok(
      await core.call(
        'vault.grant-narrow',
        {
          workspaceId,
          grantId: grantForAdmin.grantId,
          constraints: { targetCapabilityId: 'mcp.list-tools' },
        },
        administrator.session
      )
    );
    expect(narrowed.grant.status).toBe('active');
    const adminRevokedGrant = ok(
      await core.call(
        'vault.grant-revoke',
        { workspaceId, grantId: narrowed.grant.grantId },
        administrator.session
      )
    );
    expect(adminRevokedGrant.status).toBe('revoked');
    const adminRevokedSecret = ok(
      await core.call(
        'vault.secret-revoke',
        { workspaceId, referenceId: secretForAdmin.referenceId },
        administrator.session
      )
    );
    expect(adminRevokedSecret.status).toBe('revoked');
  });

  it('is replaced by a rotation, and the former value is not used again', async () => {
    // A-VLT-12
    const { referenceId, secret, currentVersion } = await storeSecret();
    const grantId = await grant(referenceId);
    await expectUsable(grantId, secret);
    const next = newSecret();
    const rotated = await administer('vault.server-mcp-secret-rotate', {
      referenceId,
      expectedVersion: currentVersion,
      material: next,
    });
    expect(rotated.referenceId).toBe(referenceId);
    await expectUsable(grantId, next);
  });

  it('never appears in a reply, in the process output or in a file of the Data Root', async () => {
    // A-VLT-6, A-VLT-24, A-VLT-25, A-STO-119
    const { workspaceId, owner, administrator } = team;
    const material = newSecret();
    await administer('vault.secret-create', { workspaceId, secretKind: 'api-key', material });
    const { referenceId, secret: used } = await storeSecret();
    await expectUsable(await grant(referenceId), used);
    const needles = secrets.flatMap((secret) => [
      secret,
      Buffer.from(secret).toString('base64').replace(/=+$/, ''),
      Buffer.from(secret).toString('hex'),
    ]);
    const shows = (text: string) => needles.some((needle) => text.includes(needle));

    const listed = await administer('vault.server-mcp-reference-list', {});
    expect(JSON.stringify(listed)).toContain(referenceId);
    const fixed = { workspaceId, referenceId, mcpId: tool.mcpId, limit: 50 };
    const callers: readonly Caller[] = [operator, administrator.session, owner.session];
    const answered = new Set<string>();
    for (const operation of PUBLISHED_OPERATIONS)
      if (!operation.query.length && CATALOG[operation.id]?.mutating === false)
        for (const caller of callers) {
          const reply = await core.call(operation.id, publishedInput(operation, fixed), caller);
          expect(shows(reply.raw), operation.id).toBe(false);
          if (reply.status === 200) answered.add(operation.id);
        }
    // A refusal shows nothing of itself, so the reads about secrets must have answered.
    expect([...answered]).toEqual(
      expect.arrayContaining([
        'vault.reference-list',
        'vault.grant-list',
        'vault.use-list',
        'vault.server-mcp-reference-list',
        'vault.server-mcp-grant-list',
        'audit.workspace-list',
        'audit.server-list',
      ])
    );
    expect(shows(core.output()), 'process output').toBe(false);
    await core.stop();
    for (const entry of await readdir(core.dataRoot, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const path = join(entry.parentPath, entry.name);
      expect(shows(await readFile(path, 'latin1')), path).toBe(false);
    }
    core = await start(core.dataRoot);
  });
});
