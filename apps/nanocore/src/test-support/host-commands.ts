import { deepStrictEqual, throws } from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  EMPTY_BUILD_CONTEXT_DIGEST,
  EMPTY_BUILD_CONTEXT_REF,
  WORKER_CREDENTIAL_FILE_REQUIREMENT,
  type WorkerCredentialFileBinding,
  WorkerCredentialFileBindingSchema,
} from '@openkit/config-schema';
import {
  type HostDesiredObject,
  HostDesiredObjectSchema,
  HostDesiredSetSchema,
  HostObjectWantSchema,
} from '@openkit/worker-protocol';
import { z } from 'zod';
import { buildTurnSandboxObjectSpec } from '../hosts/nanohost-sandbox-objects.js';
import { buildTurnTransferObjectInput } from '../hosts/nanohost-transfer-objects.js';
import { buildTurnImageObjectInput } from '../runtime/nanohost-image-journal.js';
import type { WorkerSandboxPolicyIntent } from '../runtime/worker-sandbox-policy.js';
import { WorkerSandboxPolicyIntentSchema } from '../runtime/worker-sandbox-policy-schema.js';
import { materializeRuntimeImage } from '../worker-environments/worker-environment-preparation.js';

/*
 * Prints every command that Core can send to a Host, as one answer of the object exchange.
 *
 * The Host test `what_core_sends_is_what_the_host_accepts` runs the built file and gives the output to
 * the parsers of the Host. Nobody stores a copy, so a change of a builder or of the wire reaches the
 * Host in the next run. The script fails when a field or a fixed value of the wire has no command here.
 */

const sha256 = (text: string) => `sha256:${createHash('sha256').update(text).digest('hex')}`;
const sandboxId = 'sbxi_00000000-0000-7000-8000-000000000001';
const attemptId = 'attempt_00000000-0000-7000-8000-000000000001';
const identity = { backendSessionId: sandboxId, packageSnapshotId: 'aepsnap_host-commands' };
const storage = {
  attachmentGeneration: 1,
  layoutDigest: sha256('layout'),
  scopeDigest: sha256('scope'),
  storageRef: 'wst_00000000-0000-7000-8000-000000000001',
  targets: [
    { target: '/openkit/threads', volumeRef: 'wsv_00000000000000000000000000000001' },
    { target: '/sandbox', volumeRef: 'wsv_00000000000000000000000000000002' },
    { target: '/workspace', volumeRef: 'wsv_00000000000000000000000000000003' },
  ],
};
const policyIntent: WorkerSandboxPolicyIntent = {
  additionalFilesystemGrants: [
    { access: 'read-only', path: '/openkit/sessions' },
    { access: 'read-write', path: '/workspace/worktrees/wsl_1' },
  ],
  additionalNetworkEndpoints: [
    {
      ...{ access: 'read-only', allowEncodedSlash: true, protocol: 'rest' },
      ...{
        name: 'packages_0',
        host: 'packages.example.com',
        port: 443,
        binaries: ['/usr/bin/node'],
      },
    },
    {
      ...{ access: 'read-write', protocol: 'rest' },
      ...{ name: 'uploads_1', host: 'uploads.example.com', port: 443, binaries: ['/usr/bin/curl'] },
    },
    {
      rules: [
        { method: 'GET', path: '/v1/items' },
        { method: 'POST', path: '/v1/items' },
      ],
      protocol: 'rest',
      ...{ name: 'items_2', host: 'items.example.com', port: 8443, binaries: ['/usr/bin/curl'] },
    },
  ],
};
const { format, access, requiredProtection } = WORKER_CREDENTIAL_FILE_REQUIREMENT;
const credentialBindings: WorkerCredentialFileBinding[] = [
  {
    ...{ declarationId: 'registry', planId: 'plan-1', receiptId: 'receipt-1' },
    material: { referenceId: 'vault_00000000-0000-7000-8000-000000000001', version: 1, format },
    target: { kind: 'file', path: '/sandbox/.registry/token' },
    ...{ access, requiredProtection },
  },
];

const dockerfile = 'FROM docker.io/library/alpine\n';
const build = materializeRuntimeImage({
  kind: 'build',
  ...{ contextRef: EMPTY_BUILD_CONTEXT_REF, contextDigest: EMPTY_BUILD_CONTEXT_DIGEST },
  input: { kind: 'dockerfile', content: dockerfile, digest: sha256(dockerfile) },
  arguments: { b: 'é "2"', a: '1', B: '3' },
  egress: [{ host: 'packages.example.com', port: 443 }],
  ...{ layerLimit: 128, outputLimitBytes: 1_048_576, timeLimitSeconds: 60 },
});
if (build.kind !== 'build') throw new Error('Core made no build of a build.');
const imageDigest = sha256('image');
const images = [
  buildTurnImageObjectInput('image.acquire', {
    imageReference: `docker.io/library/alpine@${imageDigest}`,
  }),
  buildTurnImageObjectInput('image.build', {
    ...build,
    ...{ dockerfile, dockerfileDigest: build.input.digest },
  }),
  buildTurnImageObjectInput('image.inspect', { imageDigest }),
  { spec: { operation: 'presence' as const, imageDigest } },
].map(({ spec }) => ({ kind: 'image' as const, spec }));

const sandboxes = [{ credentialBindings }, {}].map((secretFiles) => ({
  kind: 'sandbox' as const,
  spec: buildTurnSandboxObjectSpec({
    ...{ identity, attemptId },
    originPhysicalEpoch: 'hepoch_00000000-0000-7000-8000-000000000001',
    create: { imageDigest, policyIntent, storage, ...secretFiles },
    binding: { sandboxBindingRef: 'binding-1', sandboxIntegrationBindingRef: 'integration-1' },
  }),
}));

const storages = (['inspect', 'purge'] as const).map((operation) => ({
  kind: 'storage' as const,
  spec: { operation, storageRef: storage.storageRef, attachmentGeneration: 1 },
}));

const file = { entryKind: 'file', executable: false, byteLength: 4, body: Buffer.from('text') };
const head = { tree: 'a'.repeat(40), manifest: 'b'.repeat(40) };
const collect = {
  ...{ storageRef: storage.storageRef, scopeDigest: storage.scopeDigest, attachmentGeneration: 1 },
  ...{ workSlot: 'wsl_1', checkValues: { runtimeEnv: [], loopbackDigests: [] } },
};
const place = { sandboxId, slot: 'session', maxByteLength: 1024 };
const work = { turnId: 'tu_00000000-0000-7000-8000-000000000001', launchId: 'launch-1' };
// The Host refuses the entire revision if even one final export path exceeds its byte bound.
const launch = 'launch_00000000-0000-7000-8000-000000000001';
const directories = Array(18).fill('界'.repeat(80)).join('/');
throws(
  () =>
    buildTurnTransferObjectInput('file.export', {
      identity,
      attemptId,
      carriage: {
        ...place,
        ...work,
        launchId: launch,
        slot: 'turn-output',
        relativePath: `${launch}/outputs/${directories}/report.md`,
        presence: 'optional',
        purpose: 'artifact-submission',
        submissionRequestId: 'submission-1',
      },
    }),
  /Invalid NanoHost transfer path/
);
const transfers = [
  ...[
    { slot: 'worker-supply', relativePath: 'skills', entryKind: 'directory' },
    { slot: 'package-config', relativePath: 'package.json', ...file, sha256: sha256('text') },
    { slot: 'runtime-credential', relativePath: '.registry/token', ...file },
    { slot: 'runtime-credential', relativePath: 'provider', ...file, providerBinding: {} },
  ].map((carriage) =>
    buildTurnTransferObjectInput('reference.import', {
      ...{ identity, attemptId, carriage: { sandboxId, attachmentGeneration: 1, ...carriage } },
    })
  ),
  ...[
    {
      ...{ relativePath: 'turn/events.jsonl', presence: 'required', purpose: 'terminal', ...work },
      ...{ terminalBarrierProved: true, finalStatusAccepted: true },
    },
    {
      ...{ relativePath: 'report.md', presence: 'optional', purpose: 'artifact-submission' },
      ...{ submissionRequestId: 'submission-1', ...work },
    },
  ].map((carriage) =>
    buildTurnTransferObjectInput('file.export', {
      ...{ identity, attemptId, carriage: { ...place, ...carriage } },
    })
  ),
  ...[
    { mode: 'baseline', collectionId: 'baseline' },
    { mode: 'capture', collectionId: 'turn-end-1', acceptedBase: head, previousHead: head },
  ].map((carriage) =>
    buildTurnTransferObjectInput('workspace.collect', {
      ...{ identity, attemptId, carriage: { sandboxId, ...collect, ...carriage } },
    })
  ),
].map(({ spec }) => ({ kind: 'transfer' as const, spec }));

const objects = [...images, ...sandboxes, ...storages, ...transfers].flatMap((command, index) =>
  HostObjectWantSchema.options.map((want) => ({ id: `${index}-${want}`, want, ...command }))
) as HostDesiredObject[];

type JsonSchema = z.core.JSONSchema.BaseSchema;

/** The fixed values that tell the members of a union apart, for example "transfer.import". */
const nameOf = ({ properties = {} }: JsonSchema) =>
  Object.values(properties).flatMap((field) =>
    typeof field === 'object' && field.const !== undefined ? [String(field.const)] : []
  );

/** The fields and the fixed values of a schema that none of the values has. */
function unused(schema: JsonSchema, values: readonly unknown[], path: string): string[] {
  const members = (schema.oneOf ?? schema.anyOf) as JsonSchema[] | undefined;
  if (members)
    return members.flatMap((member) => {
      const name = nameOf(member);
      const own = values.filter((value) =>
        member.type === 'null'
          ? value === null
          : value !== null && name.every((part) => Object.values(value as object).includes(part))
      );
      return unused(member, own, [path, ...name].filter(Boolean).join('.'));
    });
  if (values.length === 0) return [path];
  if (schema.enum)
    return schema.enum
      .filter((value) => !values.includes(value))
      .map((value) => `${path}=${value}`);
  if (schema.items) return unused(schema.items as JsonSchema, values.flat(), `${path}[]`);
  return Object.entries(schema.properties ?? {}).flatMap(([field, member]) =>
    unused(
      member as JsonSchema,
      values.flatMap((value) =>
        Object.hasOwn(value as object, field) ? [(value as Record<string, unknown>)[field]] : []
      ),
      `${path}.${field}`
    )
  );
}

const withoutCommand = [
  ...unused(z.toJSONSchema(HostDesiredObjectSchema), objects, ''),
  ...unused(z.toJSONSchema(WorkerSandboxPolicyIntentSchema), [policyIntent], 'policyIntent'),
  ...unused(z.toJSONSchema(WorkerCredentialFileBindingSchema), credentialBindings, 'secretFile'),
];
deepStrictEqual(
  withoutCommand,
  [],
  'A field or value of the wire has no command here. Give each one that Core sends a command.'
);

process.stdout.write(
  JSON.stringify(
    HostDesiredSetSchema.parse({
      schemaVersion: 1,
      session: {
        physicalEpoch: 'hepoch_00000000-0000-7000-8000-000000000001',
        connectionGeneration: 1,
      },
      ...{ revision: 1, objects },
    })
  )
);
