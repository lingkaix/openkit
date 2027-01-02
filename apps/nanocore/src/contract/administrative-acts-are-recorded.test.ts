// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  type Core,
  disposeCores,
  ok,
  type Person,
  runningCore,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { placeVaultKey } from '../test-support/stored-credentials.js';

const MATERIAL = 'recorded-act-fixture-material-41c7';

interface AuditRecord {
  readonly id: string;
  readonly outcome: string;
  readonly actor?: { readonly id?: string } | null;
  readonly subject?: { readonly id?: string } | null;
}

let core: Core;
beforeEach(async () => {
  core = await runningCore(core);
});
let team: Awaited<ReturnType<typeof seedTeam>>;

beforeAll(async () => {
  team = await seedTeam();
  await placeVaultKey(team.dataRoot);
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
});

afterAll(disposeCores);

async function crash(): Promise<void> {
  await core.kill();
  core = await startCore({ dataRoot: core.dataRoot, mode: 'server' });
}

/** Every record of the server audit, as the administrator reads it. */
async function recorded(): Promise<{ records: AuditRecord[]; raw: string }> {
  const records: AuditRecord[] = [];
  let raw = '';
  let cursor: string | undefined;
  do {
    const reply = await core.call(
      'audit.server-list',
      { limit: 100, ...(cursor ? { cursor } : {}) },
      team.administrator.session
    );
    const { auditEvents, nextCursor } = ok(reply);
    records.push(...auditEvents);
    raw += reply.raw;
    cursor = nextCursor ?? undefined;
  } while (cursor);
  return { records, raw };
}

/** Performs one act and returns its reply with the records of completed acts that it added. Core makes the daily backups by itself, so their records can appear at any time. */
async function act(
  person: Person,
  operation: string,
  input: Readonly<Record<string, unknown>>,
  requestId: string = randomUUID()
) {
  const before = new Set((await recorded()).records.map(({ id }) => id));
  const reply = ok(await core.call(operation, input, person.session, requestId));
  const added = (await recorded()).records.filter(
    ({ id, outcome, actor }) =>
      !before.has(id) && outcome === 'succeeded' && actor?.id && actor.id !== 'daily-backup'
  );
  return { reply, added, operation, input, requestId, person };
}

/** The act has one record, and it names the person who acted and, where given, what the act was about. */
function expectOne({ added, person, operation }: Awaited<ReturnType<typeof act>>, naming = '') {
  expect(
    added.map(({ actor }) => actor?.id),
    operation
  ).toEqual([person.userId]);
  expect(JSON.stringify(added), operation).toContain(naming);
  return added[0]!;
}

const expiresAt = () => new Date(Date.now() + 3_600_000).toISOString();

describe('the audit', () => {
  it('names the person who changed a credential or a stored secret, without its value, also after a crash', async () => {
    // A-IDN-27, A-IDN-29, A-POL-77, A-STO-42
    const { workspaceId, administrator, member } = team;
    const issued = await act(administrator, 'token.create', {
      scope: 'workspace',
      workspaceIds: [workspaceId],
      ownerUserId: member.userId,
      expiresAt: expiresAt(),
    });
    const { tokenId } = issued.reply.record;
    expectOne(issued, tokenId);
    const rotated = await act(administrator, 'token.rotate', { tokenId, graceSeconds: 0 });
    const nextId = rotated.reply.record.tokenId;
    expectOne(rotated, nextId);
    const tokenRevoked = await act(administrator, 'credential.revoke', {
      kind: 'access-token',
      id: nextId,
    });
    expectOne(tokenRevoked, nextId);

    const stored = await act(administrator, 'vault.secret-create', {
      workspaceId,
      secretKind: 'mcp-credential',
      material: MATERIAL,
    });
    const { referenceId } = stored.reply;
    expectOne(stored);
    const granted = await act(administrator, 'vault.grant-create', {
      workspaceId,
      referenceId,
      injectionPath: 'gateway-only',
      destination: 'https://tool.example.test',
    });
    const { grantId } = granted.reply;
    expectOne(granted);
    const grantRevoked = await act(administrator, 'vault.grant-revoke', { workspaceId, grantId });
    expectOne(grantRevoked);
    const revoked = await act(administrator, 'vault.secret-revoke', { workspaceId, referenceId });
    expectOne(revoked);

    await crash();
    const { records, raw } = await recorded();
    const ids = records.map(({ id }) => id);
    for (const { added } of [issued, rotated, tokenRevoked, stored, granted, grantRevoked, revoked])
      expect(ids).toContain(added[0]!.id);
    for (const secret of [issued.reply.token, rotated.reply.token, MATERIAL])
      expect(raw).not.toContain(secret);
  });

  it('names both the person who acted and the person affected, once for each request', async () => {
    // A-IDN-27, A-POL-77, A-STO-42
    const { workspaceId, administrator, owner, member, outsider } = team;
    const invited = await act(owner, 'workspace.invitation-create', {
      workspaceId,
      inviteeEmail: outsider.email,
    });
    expect(expectOne(invited, workspaceId).subject?.id).toBe(outsider.userId);
    const { items } = ok(await core.call('workspace.member-list', { workspaceId }, owner.session));
    const membership = items.find(({ userId }: { userId: string }) => userId === member.userId);
    const removed = await act(owner, 'workspace.member-remove', {
      workspaceId,
      targetUserId: member.userId,
      expectedRevision: membership.revision,
    });
    expect(expectOne(removed, workspaceId).subject?.id).toBe(member.userId);
    const disabled = await act(administrator, 'user.disable', { targetUserId: outsider.userId });
    expect(expectOne(disabled, outsider.userId).subject?.id).toBe(outsider.userId);

    const { recovery } = ok(
      await core.call('workspace.access-recovery-read', { workspaceId }, administrator.session)
    );
    const recovered = await act(administrator, 'workspace.access-recover', {
      workspaceId,
      action: 'add-self-as-member',
      expectedRegistryRevision: recovery.registryRevision,
    });
    expectOne(recovered, workspaceId);
    await crash();
    const ids = (await recorded()).records.map(({ id }) => id);
    for (const { added } of [invited, removed, disabled, recovered])
      expect(ids).toContain(added[0]!.id);
    // The same request again is not a second act.
    for (const { person, operation, input, requestId } of [invited, removed, disabled, recovered])
      expect((await act(person, operation, input, requestId)).added, operation).toEqual([]);
  });

  it('is readable only for the administrator, or for the members of the Workspace that it is about', async () => {
    // A-POL-54
    const { workspaceId, administrator, owner, outsider } = team;
    ok(await core.call('audit.server-list', {}, administrator.session));
    ok(await core.call('audit.workspace-list', { workspaceId }, owner.session));
    expect((await core.call('audit.server-list', {}, owner.session)).status).toBe(403);
    expect((await core.call('audit.server-list', {}, outsider.session)).status).not.toBe(200);
    const foreign = await core.call('audit.workspace-list', { workspaceId }, outsider.session);
    expect(foreign.status).not.toBe(200);
  });
});
