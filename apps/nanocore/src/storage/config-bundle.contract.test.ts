// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { type ActorRef, allocateEntityId } from '@openkit/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type Core,
  disposeCores,
  fixtureRoot,
  neverInReplies,
  ok,
  readStandingConfig,
  startCore,
} from '../test-support/core-process.js';
import { placeVaultKey } from '../test-support/stored-credentials.js';

afterEach(disposeCores);

const server = { scopeKind: 'server', ownerId: 'server' } as const;
const gateway = { ...server, kind: 'gateway', instanceId: 'default' };

async function submitBundle(core: Core, input: Readonly<Record<string, unknown>>) {
  const requestId = randomUUID();
  return core.call(
    'config.bundle-apply',
    {
      ...server,
      requestId,
      reason: 'Install the reviewed Server settings.',
      ...input,
    },
    {},
    requestId
  );
}

it('exports only a credential placeholder and imports both members only with an active target binding', async () => {
  const sourceRoot = join(await fixtureRoot(), 'data');
  await placeVaultKey(sourceRoot);
  const source = await startCore({ dataRoot: sourceRoot, mode: 'local' });
  const provider = { ...server, kind: 'provider', instanceId: 'portable' };
  const initial = await readStandingConfig(source, {}, provider);
  const sourceRef = `vault://${allocateEntityId('vault')}`;
  const material = randomUUID();
  neverInReplies(material, 'source Provider key');
  const requestId = randomUUID();
  ok(
    await source.call(
      'config.apply',
      {
        key: provider,
        requestId,
        targetGeneration: initial.targetGeneration,
        expectedRevisionId: initial.currentRevisionId,
        initialProviderApiKey: material,
        text: JSON.stringify({
          schemaVersion: 2,
          id: provider.instanceId,
          kind: 'direct',
          vendor: 'openai',
          displayName: 'Portable Provider',
          models: ['gpt-5'],
          credentialSource: { kind: 'vault-key', secretRef: sourceRef },
        }),
        reason: 'Create the source Provider.',
      },
      {},
      requestId
    )
  );
  const exported = ok(
    await source.call('config.bundle-export', {
      ...server,
      keys: [gateway, provider].map(({ kind, instanceId }) => ({ kind, instanceId })),
    })
  );
  const slot = 'provider:portable.credentialSource:secretRef';
  expect(exported.unboundCredentials).toEqual([slot]);
  expect(JSON.stringify(exported)).not.toContain(sourceRef);
  expect(
    JSON.parse(exported.files['documents/provider/portable.json']).credentialSource.secretRef
  ).toEqual({ unboundCredential: slot });
  await source.stop();

  const targetRoot = join(await fixtureRoot(), 'data');
  await placeVaultKey(targetRoot);
  const target = await startCore({ dataRoot: targetRoot, mode: 'local' });
  const destination = await readStandingConfig(target, {}, { ...provider, instanceId: 'openai' });
  const targetRef = destination.document.credentialSource.secretRef;
  expect(targetRef).not.toBe(sourceRef);
  ok(
    await target.call('vault.provider-api-key-set', {
      providerId: 'openai',
      expectedSecretRef: targetRef,
      apiKey: randomUUID(),
    })
  );
  const prior = await readStandingConfig(target, {}, gateway);
  const absent = await readStandingConfig(target, {}, provider);
  expect(absent.currentRevisionId).toBeNull();
  const input = {
    manifest: exported.manifest,
    files: exported.files,
  };
  expect(ok(await submitBundle(target, { ...input, dryRun: true })).missingBindings).toEqual([
    slot,
  ]);
  expect((await submitBundle(target, input)).status).toBe(400);
  expect((await readStandingConfig(target, {}, gateway)).currentRevisionId).toBe(
    prior.currentRevisionId
  );
  expect((await readStandingConfig(target, {}, provider)).currentRevisionId).toBeNull();
  const bound = { ...input, bindings: { credentials: { [slot]: targetRef } } };
  expect(ok(await submitBundle(target, { ...bound, dryRun: true })).missingBindings).toEqual([]);
  expect(ok(await submitBundle(target, bound)).results).toHaveLength(2);
  expect((await readStandingConfig(target, {}, gateway)).currentRevisionId).not.toBe(
    prior.currentRevisionId
  );
  expect((await readStandingConfig(target, {}, provider)).document.credentialSource).toEqual({
    kind: 'vault-key',
    secretRef: targetRef,
  });
}, 90_000);

it('rejects a different scope, changed member bytes and native backup markers before bundle publication', async () => {
  const core = await startCore({ dataRoot: await fixtureRoot(), mode: 'local' });
  const before = await readStandingConfig(core, {}, gateway);
  const { manifest, files } = ok(
    await core.call('config.bundle-export', {
      ...server,
      keys: [{ kind: gateway.kind, instanceId: gateway.instanceId }],
    })
  );
  const input = {
    manifest,
    files,
  };
  expect(ok(await submitBundle(core, { ...input, dryRun: true })).results).toHaveLength(1);
  const path = manifest.documents[0].path;
  for (const change of [
    { manifest: { ...manifest, scopeKind: 'workspace' } },
    { files: { [path]: `${files[path]} ` } },
    { manifest: { ...manifest, backupFormatVersion: 1 } },
  ]) {
    expect((await submitBundle(core, { ...input, ...change })).status).toBe(400);
  }
  expect((await readStandingConfig(core, {}, gateway)).currentRevisionId).toBe(
    before.currentRevisionId
  );
}, 60_000);
