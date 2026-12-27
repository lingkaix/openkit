// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  type Core,
  disposeCores,
  ok,
  seedTeam,
  startCore,
  walkLiveTree,
} from '../test-support/core-process.js';
import { openOperator, placeVaultKey } from '../test-support/stored-credentials.js';

let team: Awaited<ReturnType<typeof seedTeam>>;
let core: Core;
beforeAll(async () => {
  team = await seedTeam();
  await placeVaultKey(team.dataRoot);
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });
});
afterAll(async () => {
  await disposeCores();
});

it('lets members maintain items and the creator withdraw one without granting approval rights', async () => {
  // A-POL-128, A-VLT-32
  const { workspaceId, member, administrator, outsider } = team;
  const input = { workspaceId, secretKind: 'api-key', material: randomUUID(), peopleMaySee: true };
  expect((await core.call('vault.secret-create', input, outsider.session)).status).toBe(403);
  const { referenceId } = ok(await core.call('vault.secret-create', input, member.session));
  const item = { workspaceId, referenceId };
  ok(await core.call('vault.secret-rotate', { ...item, material: randomUUID() }, member.session));
  ok(await core.call('vault.secret-edit', { ...item, peopleMaySee: false }, member.session));
  expect(
    (
      await core.call(
        'vault.grant-create',
        { ...item, destination: 'https://tool.example.test' },
        member.session
      )
    ).status
  ).toBe(403);
  expect(
    (await core.call('vault.secret-reveal', { ...item, confirmed: true }, member.session)).status
  ).toBe(403);
  const other = ok(
    await core.call(
      'vault.secret-create',
      { ...input, material: randomUUID() },
      administrator.session
    )
  );
  for (const operation of [
    'vault.withdrawal-preview',
    'vault.secret-revoke',
    'vault.secret-emergency-revoke',
  ]) {
    expect(
      (await core.call(operation, { workspaceId, referenceId: other.referenceId }, member.session))
        .status
    ).toBe(403);
  }
  ok(await core.call('vault.withdrawal-preview', item, member.session));
  expect(ok(await core.call('vault.secret-revoke', item, member.session)).status).toBe('revoked');
});

it('shows fields once in a confirmed session and leaves only use evidence', async () => {
  // A-VLT-3, A-VLT-6, A-VLT-28, A-POL-102
  const { workspaceId, administrator, member, outsider } = team;
  const value = randomUUID();
  const base64 = Buffer.from(randomUUID()).toString('base64');
  const fields = [
    { id: 'name', type: 'text', value },
    { id: 'document', type: 'file', base64 },
  ];
  const { referenceId } = ok(
    await core.call(
      'vault.secret-create',
      { workspaceId, secretKind: 'api-key', fields, peopleMaySee: true },
      administrator.session
    )
  );
  const input = { workspaceId, referenceId, confirmed: true };
  expect(
    (await core.call('vault.secret-reveal', { workspaceId, referenceId }, member.session)).status
  ).toBe(400);
  for (const caller of [outsider.session, await openOperator(core, administrator)]) {
    expect((await core.call('vault.secret-reveal', input, caller)).status).toBe(403);
  }
  const shown = await core.call('vault.secret-reveal', input, member.session);
  expect(shown.status).toBe(200);
  expect(shown.raw.split('\n\n')[0]).toMatch(/cache-control: no-store/i);
  expect(shown.body.fields.length).toBe(fields.length);
  for (const expected of fields) {
    const actual = shown.body.fields.find((field: { id: string }) => field.id === expected.id);
    expect(
      actual?.type === expected.type &&
        actual?.value === expected.value &&
        actual?.base64 === expected.base64
    ).toBe(true);
  }
  const history = await core.call('vault.use-list', { workspaceId }, member.session);
  expect(ok(history).vaultUseRecords).toContainEqual(
    expect.objectContaining({
      vaultReferenceId: referenceId,
      resolvingPath: 'person',
      outcome: 'succeeded',
      auditEventId: expect.any(String),
    })
  );
  for (const needle of [value, base64]) {
    expect(shown.raw.split(needle).length).toBe(2);
    expect(history.raw.includes(needle) || core.output().includes(needle)).toBe(false);
  }
  for (const file of await walkLiveTree(core.dataRoot)) {
    if (file.kind !== 'file') continue;
    const bytes = await readFile(file.path);
    expect(bytes.includes(value) || bytes.includes(base64)).toBe(false);
  }
  const item = { workspaceId, referenceId };
  const preview = ok(await core.call('vault.withdrawal-preview', item, administrator.session));
  expect(preview.workersWithValue).toMatchObject({
    shownToPerson: true,
    turns: [],
    hiddenCount: 0,
  });
  expect(preview.workersUsingThroughOpenKit).not.toHaveProperty('shownToPerson');
  const result = ok(await core.call('vault.secret-revoke', item, administrator.session));
  expect(result.keptByTurns).toMatchObject({ shownToPerson: true, turns: [], hiddenCount: 0 });
});
