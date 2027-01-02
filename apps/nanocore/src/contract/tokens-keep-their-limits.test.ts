// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { OPERATION_REGISTRY } from '@openkit/app-api-schemas';
import { allocateEntityId } from '@openkit/protocol';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  type Caller,
  type Core,
  copyRoot,
  disposeCores,
  joinWorkspace,
  ok,
  runningCore,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import {
  configureModelProvider,
  proposePolicy,
  startModelProvider,
} from '../test-support/model-provider-stub.js';
import { PUBLISHED_OPERATIONS, publishedInput } from '../test-support/operation-inputs.js';

const CATALOG = OPERATION_REGISTRY as unknown as Readonly<
  Record<string, { readonly mutating: boolean }>
>;

let core: Core;

beforeEach(async () => {
  core = await runningCore(core);
});
let team: Awaited<ReturnType<typeof seedTeam>>;
/** A second Workspace of the same member; the Tokens in this file do not name it. */
let otherId: string;
/** The secret part of every Token that a case received. */
const secrets: string[] = [];

beforeAll(async () => {
  team = await seedTeam();
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server', movableClock: true });
  const { owner, member } = team;
  otherId = ok(await core.call('workspace.create', { name: 'Unnamed' }, owner.session)).id;
  await joinWorkspace(core, otherId, owner, member);
});

afterAll(disposeCores);

async function crash(): Promise<void> {
  await core.kill();
  core = await startCore({ dataRoot: core.dataRoot, mode: 'server', movableClock: true });
}

const bearer = (token: string): Caller => {
  secrets.push(token);
  return { authorization: `Bearer ${token}` };
};

async function issue() {
  const { workspaceId, member, administrator } = team;
  const { token, record } = ok(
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
  );
  return { tokenId: record.tokenId as string, caller: bearer(token) };
}

async function rotate(tokenId: string, graceSeconds: number) {
  const { token, record } = ok(
    await core.call('token.rotate', { tokenId, graceSeconds }, team.administrator.session)
  );
  return { tokenId: record.tokenId as string, caller: bearer(token) };
}

const status = async (caller: Caller, workspaceId = team.workspaceId) =>
  (await core.call('workspace.read', { workspaceId }, caller)).status;

/** The Token acts for its owner in the Workspace that it names, and nowhere else. */
async function expectLimited(caller: Caller): Promise<void> {
  const { workspaceId, member } = team;
  const created = ok(
    await core.call(
      'thread.create',
      { workspaceId, name: 'By Token', visibility: 'workspace' },
      caller
    )
  );
  expect(created.owner.workspaceId).toBe(workspaceId);
  expect(await status(caller, otherId)).toBe(403);
  const refused = await core.call('thread.create', { workspaceId: otherId, name: 'No' }, caller);
  expect(refused.status).toBe(403);
  const listed = ok(await core.call('workspace.list', {}, caller));
  expect(listed.items.map((item: { workspace: { id: string } }) => item.workspace.id)).toEqual([
    workspaceId,
  ]);
  // Its owner has both.
  expect(await status(member.session, otherId)).toBe(200);
}

describe('an access Token', () => {
  it('acts only in the Workspaces that it names, also after a crash', async () => {
    // A-IDN-4, A-IDN-5, A-IDN-28
    const { caller } = await issue();
    await expectLimited(caller);
    await crash();
    await expectLimited(caller);
  });

  it('is replaced by a rotation with the same limits, and ends at once without a grace period', async () => {
    // A-IDN-5, A-IDN-7
    const first = await issue();
    const next = await rotate(first.tokenId, 0);
    for (const restarted of [false, true]) {
      if (restarted) await crash();
      expect(await status(first.caller)).toBe(401);
      await expectLimited(next.caller);
    }
  });

  it('ends after the grace period of its rotation', async () => {
    // A-IDN-7, A-IDN-28
    const first = await issue();
    const next = await rotate(first.tokenId, 60);
    expect(await status(first.caller)).toBe(200);
    await core.passTime(60_000);
    expect(await status(first.caller)).toBe(401);
    expect(await status(next.caller)).toBe(200);
  });

  it('explains read-only write refusal, MCP scope/issuer limits, unverified membership, delegation targets/caller, and rotation causes without disclosing hidden resources', async () => {
    const { workspaceId, owner, member, administrator } = team;
    const future = () => new Date(Date.now() + 3_600_000).toISOString();

    // Row 4: read-only Token gets write_access_required ONLY on a Workspace where it holds read
    // authority and the write limit is the only reason; out-of-scope and missing Workspaces stay
    // workspace_access_denied.
    const readonlyIssued = ok(
      await core.call(
        'token.create',
        {
          scope: 'workspace-readonly',
          workspaceIds: [workspaceId],
          ownerUserId: member.userId,
          expiresAt: future(),
          forMcpClient: true,
        },
        administrator.session
      )
    );
    const readonlyCaller = bearer(readonlyIssued.token);
    expect((await core.call('thread.list', { workspaceId }, readonlyCaller)).status).toBe(200);
    const readonlyWrite = await core.call(
      'thread.create',
      { workspaceId, name: 'Blocked by read-only' },
      readonlyCaller
    );
    expect(readonlyWrite).toMatchObject({
      status: 403,
      body: {
        code: 'write_access_required',
        message: 'This connection can only read. Approve one with write access.',
      },
    });
    const missingWsId = 'ws_00000000-0000-7000-8000-00000000dead';
    const readonlyOutOfScope = await core.call(
      'thread.create',
      { workspaceId: otherId, name: 'Out of scope' },
      readonlyCaller
    );
    const readonlyMissing = await core.call(
      'thread.create',
      { workspaceId: missingWsId, name: 'Missing' },
      readonlyCaller
    );
    expect(readonlyOutOfScope).toMatchObject({
      status: 403,
      body: { code: 'workspace_access_denied' },
    });
    expect(readonlyMissing).toMatchObject({
      status: 403,
      body: { code: 'workspace_access_denied' },
    });
    expect(readonlyOutOfScope.body.message).toBe(readonlyMissing.body.message);
    const readonlyHumanOnly = await core.call(
      'workspace.ownership-transfer',
      { workspaceId, targetUserId: member.userId, expectedRegistryRevision: 1 },
      readonlyCaller
    );
    expect(readonlyHumanOnly).toMatchObject({
      status: 403,
      body: { code: 'workspace_access_denied' },
    });

    // Row 6: server-admin Token cannot be created for MCP (400 token_scope_not_for_mcp);
    // a Token cannot issue a server-admin Token (403 human_session_required).
    const mcpAdminScope = await core.call(
      'token.create',
      {
        scope: 'server-admin',
        workspaceIds: [],
        ownerUserId: administrator.userId,
        expiresAt: future(),
        forMcpClient: true,
      },
      administrator.session
    );
    expect(mcpAdminScope).toMatchObject({
      status: 400,
      body: {
        code: 'token_scope_not_for_mcp',
        message: 'A server administrator Token cannot be used for MCP. Choose a Workspace scope.',
      },
    });

    const plainAdmin = ok(
      await core.call(
        'token.create',
        {
          scope: 'server-admin',
          workspaceIds: [],
          ownerUserId: administrator.userId,
          expiresAt: future(),
        },
        administrator.session
      )
    );
    const plainAdminCaller = bearer(plainAdmin.token);
    const delegatedAdmin = ok(
      await core.call(
        'token.create',
        {
          scope: 'server-admin',
          workspaceIds: [],
          ownerUserId: administrator.userId,
          expiresAt: future(),
        },
        administrator.session
      )
    );
    ok(
      await core.call(
        'token.set-delegation',
        { tokenId: delegatedAdmin.record.tokenId, enabled: true },
        administrator.session
      )
    );
    const delegatedCaller = bearer(delegatedAdmin.token);

    const tokenIssuesAdmin = await core.call(
      'token.create',
      {
        scope: 'server-admin',
        workspaceIds: [],
        ownerUserId: administrator.userId,
        expiresAt: future(),
      },
      delegatedCaller
    );
    expect(tokenIssuesAdmin).toMatchObject({
      status: 403,
      body: {
        code: 'human_session_required',
        message:
          'Only a signed-in person can do this. Sign in to OpenKit in the Web and do it there.',
      },
    });

    const undelegatedIssuesWorkspace = await core.call(
      'token.create',
      {
        scope: 'workspace',
        workspaceIds: [workspaceId],
        ownerUserId: member.userId,
        expiresAt: future(),
      },
      plainAdminCaller
    );
    expect(undelegatedIssuesWorkspace).toMatchObject({
      status: 403,
      body: {
        code: 'human_session_required',
        message:
          'Only a signed-in person can do this. Sign in to OpenKit in the Web and do it there.',
      },
    });

    // Row 7: non-member Workspace and missing Workspace give one identical 409 access_token_owner_unverified.
    const ownerOnlyWs = ok(
      await core.call('workspace.create', { name: 'Owner Only' }, owner.session)
    ).id as string;
    const notMember = await core.call(
      'token.create',
      {
        scope: 'workspace',
        workspaceIds: [ownerOnlyWs],
        ownerUserId: member.userId,
        expiresAt: future(),
      },
      administrator.session
    );
    const missingWsIssue = await core.call(
      'token.create',
      {
        scope: 'workspace',
        workspaceIds: [missingWsId],
        ownerUserId: member.userId,
        expiresAt: future(),
      },
      administrator.session
    );
    const expectedUnverified = {
      status: 409,
      body: {
        code: 'access_token_owner_unverified',
        message:
          "The owner's membership in the chosen Workspaces could not be confirmed. No Token was made. Check the membership, then try again.",
      },
    };
    expect(notMember).toMatchObject(expectedUnverified);
    expect(missingWsIssue).toMatchObject(expectedUnverified);

    // Row 8: target (own non-admin or revoked token -> 409 access_token_not_delegable; missing and
    // foreign keep 403 core.auth.scope_forbidden) and caller (server owner with ordinary admin Token
    // reads sign-in sentence).
    const ownUserToken = ok(
      await core.call(
        'token.create',
        {
          scope: 'user',
          workspaceIds: [],
          ownerUserId: administrator.userId,
          expiresAt: future(),
        },
        administrator.session
      )
    );
    const revokedAdminToken = ok(
      await core.call(
        'token.create',
        {
          scope: 'server-admin',
          workspaceIds: [],
          ownerUserId: administrator.userId,
          expiresAt: future(),
        },
        administrator.session
      )
    );
    ok(
      await core.call(
        'credential.revoke',
        { kind: 'access-token', id: revokedAdminToken.record.tokenId },
        administrator.session
      )
    );
    const expectedNotDelegable = {
      status: 409,
      body: {
        code: 'access_token_not_delegable',
        message: 'Only a current administrator Token can get this. Create one.',
      },
    };
    expect(
      await core.call(
        'token.set-delegation',
        { tokenId: ownUserToken.record.tokenId, enabled: true },
        administrator.session
      )
    ).toMatchObject(expectedNotDelegable);
    expect(
      await core.call(
        'token.set-delegation',
        { tokenId: revokedAdminToken.record.tokenId, enabled: true },
        administrator.session
      )
    ).toMatchObject(expectedNotDelegable);

    const foreignToken = await issue();
    const missingDelegation = await core.call(
      'token.set-delegation',
      { tokenId: 'tok_00000000-0000-7000-8000-00000000dead', enabled: true },
      administrator.session
    );
    const foreignDelegation = await core.call(
      'token.set-delegation',
      { tokenId: foreignToken.tokenId, enabled: true },
      administrator.session
    );
    expect(missingDelegation).toMatchObject({
      status: 403,
      body: { code: 'core.auth.scope_forbidden' },
    });
    expect(foreignDelegation).toMatchObject({
      status: 403,
      body: { code: 'core.auth.scope_forbidden' },
    });
    expect(foreignDelegation.body.message).toBe(missingDelegation.body.message);

    const ownerWithAdminToken = await core.call(
      'token.set-delegation',
      { tokenId: plainAdmin.record.tokenId, enabled: true },
      plainAdminCaller
    );
    expect(ownerWithAdminToken).toMatchObject({
      status: 403,
      body: {
        code: 'core.auth.scope_forbidden',
        message: 'Sign in to OpenKit as the server owner to change this.',
      },
    });

    // Row 9: token.rotate distinguishes missing (404) from already rotated and ended (409 access_token_not_rotatable).
    const toRotate = await issue();
    await rotate(toRotate.tokenId, 0);
    const rotateAgain = await core.call(
      'token.rotate',
      { tokenId: toRotate.tokenId, graceSeconds: 0 },
      administrator.session
    );
    expect(rotateAgain).toMatchObject({
      status: 409,
      body: { code: 'access_token_not_rotatable' },
    });
    expect(String(rotateAgain.body.message)).toMatch(/already rotated/i);

    const rotateRevoked = await core.call(
      'token.rotate',
      { tokenId: revokedAdminToken.record.tokenId, graceSeconds: 0 },
      administrator.session
    );
    expect(rotateRevoked).toMatchObject({
      status: 409,
      body: { code: 'access_token_not_rotatable' },
    });
    expect(String(rotateRevoked.body.message)).toMatch(/ended/i);
    expect(rotateRevoked.body.message).not.toBe(rotateAgain.body.message);

    const shortLived = ok(
      await core.call(
        'token.create',
        {
          scope: 'workspace',
          workspaceIds: [workspaceId],
          ownerUserId: member.userId,
          expiresAt: new Date(Date.now() + 30_000).toISOString(),
        },
        administrator.session
      )
    );
    await core.passTime(60_000);
    const rotateExpired = await core.call(
      'token.rotate',
      { tokenId: shortLived.record.tokenId, graceSeconds: 0 },
      administrator.session
    );
    expect(rotateExpired).toMatchObject({
      status: 409,
      body: { code: 'access_token_not_rotatable' },
    });
    expect(String(rotateExpired.body.message)).toMatch(/ended/i);

    const rotateMissing = await core.call(
      'token.rotate',
      { tokenId: 'tok_00000000-0000-7000-8000-00000000dead', graceSeconds: 0 },
      administrator.session
    );
    expect(rotateMissing).toMatchObject({
      status: 404,
      body: { code: 'access_token_not_found' },
    });
  });

  it('keeps read-only write refusals general when Workspace read is prohibited or interruption relies on self-protection fallback', async () => {
    const { workspaceId, owner, member, administrator } = team;
    const future = () => new Date(Date.now() + 3_600_000).toISOString();
    const prohibit = (id: string, actions: readonly string[]) => ({
      id,
      kind: 'permission',
      state: 'active',
      effect: 'prohibit',
      grant: { kind: 'ordinary' },
      author: { kind: 'human', id: administrator.userId },
      authority: { kind: 'human', userId: administrator.userId },
      authoredAt: '2026-12-25T00:00:00.000Z',
      scope: {
        subjects: [{ kind: 'human', id: member.userId }],
        actions: [...actions],
        resources: [
          {
            kind: 'container',
            container: { owner: { kind: 'server' }, kind: 'server', id: 'server' },
          },
        ],
      },
      lifetime: {
        anchor: { owner: { kind: 'server' }, kind: 'server', id: 'server' },
      },
    });

    const provider = await startModelProvider();
    const isolated = await startCore({
      dataRoot: await copyRoot(team.dataRoot),
      mode: 'server',
    });
    try {
      await configureModelProvider(isolated, administrator.session, provider);
      const readonlyIssued = ok(
        await isolated.call(
          'token.create',
          {
            scope: 'workspace-readonly',
            workspaceIds: [workspaceId],
            ownerUserId: member.userId,
            expiresAt: future(),
            forMcpClient: true,
          },
          administrator.session
        )
      );
      const readonlyCaller = bearer(readonlyIssued.token);
      const threadId = ok(
        await isolated.call('thread.create', { workspaceId, name: 'Policy probe' }, owner.session)
      ).id as string;

      // A1: When Server Policy prohibits workspace.read alone, thread.create must stay
      // workspace_access_denied rather than claiming write access would suffice.
      const readProhibitProposal = await proposePolicy(
        isolated,
        provider,
        administrator,
        (document) => ({
          ...document,
          statements: [
            ...document.statements,
            prohibit('prohibit-member-ws-read', ['workspace.read']),
          ],
        })
      );
      ok(
        await isolated.call(
          'administration.configuration-apply',
          readProhibitProposal,
          administrator.session
        )
      );
      expect(await isolated.call('workspace.read', { workspaceId }, readonlyCaller)).toMatchObject({
        status: 403,
        body: { code: 'workspace_access_denied' },
      });
      expect(
        await isolated.call(
          'thread.create',
          { workspaceId, name: 'Blocked while read prohibited' },
          readonlyCaller
        )
      ).toMatchObject({
        status: 403,
        body: { code: 'workspace_access_denied' },
      });

      // A2: When Server Policy prohibits turn.run alone, workspace.read and workspace.write still
      // hold (thread.create gives write_access_required), while turn.interrupt relies on the
      // provisional self-protective fallback and must stay workspace_access_denied across Turns.
      const turnProhibitProposal = await proposePolicy(
        isolated,
        provider,
        administrator,
        (document) => ({
          ...document,
          statements: [
            ...document.statements.filter(
              (statement: { id?: string }) => statement.id !== 'prohibit-member-ws-read'
            ),
            prohibit('prohibit-member-turn-run', ['turn.run']),
          ],
        })
      );
      ok(
        await isolated.call(
          'administration.configuration-apply',
          turnProhibitProposal,
          administrator.session
        )
      );
      expect((await isolated.call('workspace.read', { workspaceId }, readonlyCaller)).status).toBe(
        200
      );
      expect(
        await isolated.call(
          'thread.create',
          { workspaceId, name: 'Blocked only by read-only' },
          readonlyCaller
        )
      ).toMatchObject({
        status: 403,
        body: {
          code: 'write_access_required',
          message: 'This connection can only read. Approve one with write access.',
        },
      });
      const interruptReqA = randomUUID();
      const interruptA = await isolated.call(
        'turn.interrupt',
        { workspaceId, threadId, turnId: allocateEntityId('tu'), requestId: interruptReqA },
        readonlyCaller,
        interruptReqA
      );
      const interruptReqB = randomUUID();
      const interruptB = await isolated.call(
        'turn.interrupt',
        { workspaceId, threadId, turnId: allocateEntityId('tu'), requestId: interruptReqB },
        readonlyCaller,
        interruptReqB
      );
      expect(interruptA).toMatchObject({
        status: 403,
        body: { code: 'workspace_access_denied' },
      });
      expect(interruptB).toMatchObject({
        status: 403,
        body: { code: 'workspace_access_denied' },
      });
      expect(interruptA.body.message).toBe(interruptB.body.message);
    } finally {
      await isolated.stop();
      await provider.close();
    }
  });

  it('is shown once, and never in a later reply, in the process output or in a stored file', async () => {
    // A-IDN-8, A-IDN-29
    const { workspaceId, member, administrator } = team;
    const { tokenId } = await issue();
    const shows = (text: string) => secrets.some((secret) => text.includes(secret));
    const listed = await core.call('credential.list', {}, member.session);
    expect(listed.raw).toContain(tokenId);
    for (const operation of PUBLISHED_OPERATIONS)
      if (!operation.query.length && CATALOG[operation.id]?.mutating === false)
        for (const { session } of [member, administrator]) {
          const input = publishedInput(operation, { workspaceId, tokenId, limit: 50 });
          const reply = await core.call(operation.id, input, session);
          expect(shows(reply.raw), operation.id).toBe(false);
        }
    expect(shows(core.output()), 'process output').toBe(false);
    await core.stop();
    for (const entry of await readdir(core.dataRoot, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const path = join(entry.parentPath, entry.name);
      expect(shows(await readFile(path, 'latin1')), path).toBe(false);
    }
    core = await startCore({ dataRoot: core.dataRoot, mode: 'server' });
  });
});
