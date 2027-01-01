// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { OPERATION_REGISTRY } from '@openkit/app-api-schemas';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Caller,
  type Core,
  disposeCores,
  ok,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import {
  namesWorkspace,
  PUBLISHED_OPERATIONS,
  publishedInput,
} from '../test-support/operation-inputs.js';
import { type ContentRead, writeWorkspaceContent } from '../test-support/workspace-content.js';

/** The facts that the shared operation catalog declares about each published operation. */
const CATALOG = OPERATION_REGISTRY as unknown as Readonly<
  Record<string, { readonly mutating: boolean; readonly scope: { readonly kind: string } }>
>;

const ZERO = '00000000-0000-7000-8000-000000000000';
const DIGEST = `sha256:${'0'.repeat(64)}`;

/** Well-formed members of the inputs whose rules a JSON schema cannot state. */
const gateway = { scopeKind: 'server', ownerId: 'server', kind: 'gateway', instanceId: 'default' };
const WELL_FORMED: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  'config.read': { key: gateway },
  'config.list-revisions': { key: gateway },
  'config.export': { key: gateway },
  'config.validate': { key: gateway },
  'config.apply': { key: gateway },
  'administration.connector-stage': {
    declaration: {
      kind: 'http-openapi',
      authentication: { kind: 'none' },
      actions: [
        {
          id: 'lookup',
          purpose: 'Find an item.',
          effect: 'read',
          objectType: 'item',
          targets: ['itemId'],
          dataClass: 'workspace',
          openapi: {
            method: 'GET',
            path: '/items',
            response: { successStatus: [200], emptyBody: true },
          },
        },
      ],
    },
  },
  'action.connector-check': {
    entryId: 'orders',
    endpoint: 'https://orders.example.test',
    declaration: {
      kind: 'http-openapi',
      authentication: { kind: 'none' },
      actions: [
        {
          id: 'lookup',
          purpose: 'Find an order.',
          effect: 'read',
          objectType: 'order',
          targets: ['orderId'],
          dataClass: 'workspace',
          openapi: {
            method: 'GET',
            path: '/orders/{orderId}',
            parameters: [
              {
                name: 'orderId',
                in: 'path',
                required: true,
                schema: { type: 'string', maxLength: 20 },
              },
            ],
            response: { successStatus: [204], emptyBody: true },
          },
        },
      ],
    },
  },
  'artifact.import-inline': { contentBase64: '', byteLength: 0 },
  'automation.create': { intervalSeconds: 60 },
  'catalog.skill-candidate-submit': {
    tree: [{ kind: 'file', path: 'SKILL.md', contentBase64: 'IyBTa2lsbA==' }],
  },
  'catalog.skill-import': {
    tree: [{ kind: 'file', path: 'SKILL.md', contentBase64: 'IyBTa2lsbA==' }],
  },
  'composer.transcribe': { audio: 'UklGRg==' },
  'evaluation.judgement-add': {
    judgement: {
      kind: 'accept',
      note: null,
      extensions: {},
      choice: null,
      target: {
        kind: 'artifact-version',
        artifactId: `ar_${ZERO}`,
        artifactVersion: 1,
        contentDigest: DIGEST,
      },
    },
  },
  'material.range-correct': {
    target: {
      kind: 'material-range',
      materialId: `mat_${ZERO}`,
      revisionId: `mrev_${ZERO}`,
      contentDigest: DIGEST,
      start: 0,
      end: 6,
      originalText: 'sample',
    },
  },
  'vault.secret-create': { material: randomUUID() },
  'vault.secret-edit': { displayName: 'Updated' },
  'vault.secret-rotate': { material: randomUUID() },
  'vault.server-mcp-secret-create': { material: randomUUID() },
  'vault.server-mcp-secret-rotate': { material: randomUUID(), expectedVersion: 1 },
  'vault.withdrawal-preview': { referenceId: `vault_${ZERO}` },
  'workspace.resource-access-request': {
    change: { resource: { family: 'thread', id: `th_${ZERO}` }, replacement: null },
  },
};

/**
 * Operations whose input repeats state that only an authorized caller can read, such as a confirmation text.
 *
 * A made-up input can fail validation before the refusal; it must not succeed either way.
 */
const BOUND_INPUT = new Set([
  'administration.connector-select',
  'knowledge.proposal.draft',
  'knowledge.schema.apply',
  'worker-environment.activate',
  'worker-environment.purge',
  'workspace.delete',
  'workspace.invitation-redeem',
]);

/** Byte-stream operations take their metadata in the query string. */
const QUERY: Readonly<Record<string, string>> = {
  artifactId: `ar_${ZERO}`,
  artifactVersion: '1',
  byteLength: '0',
  contentDigest: DIGEST,
  expectedArtifactVersion: '1',
  mediaType: 'text/plain',
  summary: 'null',
  threadId: `th_${ZERO}`,
  title: 'Sample',
};

let core: Core;
let team: Awaited<ReturnType<typeof seedTeam>>;
let content: readonly ContentRead[];
let readOnly: Caller;

beforeAll(async () => {
  team = await seedTeam();
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
  content = await writeWorkspaceContent(core, team.workspaceId, team.owner);
  const issued = ok(
    await core.call(
      'token.create',
      {
        scope: 'workspace-readonly',
        workspaceIds: [team.workspaceId],
        ownerUserId: team.owner.userId,
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      },
      team.administrator.session
    )
  );
  readOnly = { authorization: `Bearer ${issued.token}` };
});

afterAll(disposeCores);

/** Calls each operation once with a well-formed input and describes every reply that is not the expected refusal. */
async function unexpected(
  operations: readonly (typeof PUBLISHED_OPERATIONS)[number][],
  caller: Caller,
  refusals: readonly number[]
): Promise<string[]> {
  const found: string[] = [];
  for (const operation of operations) {
    const fixed = { workspaceId: team.workspaceId, ...WELL_FORMED[operation.id] };
    const input = publishedInput(operation, fixed);
    const reply = operation.query.length
      ? await core.request(
          `/api/app/operations/${operation.id}?${new URLSearchParams(
            operation.query.map((name) => [name, { ...QUERY, ...fixed }[name] as string])
          )}`,
          {
            method: operation.method,
            headers: { 'x-openkit-request-id': randomUUID() },
            ...(operation.method === 'GET' ? {} : { body: '' }),
          },
          caller
        )
      : await core.call(operation.id, input, caller);
    // 501 names a retired operation; it did nothing.
    const refused = [...refusals, 501, ...(BOUND_INPUT.has(operation.id) ? [400] : [])];
    if (!refused.includes(reply.status) || content.some(({ marker }) => reply.raw.includes(marker)))
      found.push(`${operation.id}: ${reply.status} ${reply.body?.code ?? ''}`);
  }
  return found;
}

describe('published operations deny by default', () => {
  it('answers no operation without a credential, except the one that sets up the deployment', async () => {
    // A-POL-23, A-IDN-24: only the bootstrap secret, which this deployment has used, replaces a credential.
    const operations = PUBLISHED_OPERATIONS.filter(({ id }) => id !== 'bootstrap.consume');
    expect(operations.length).toBeGreaterThan(100);
    expect(await unexpected(operations, {}, [401])).toEqual([]);
    // One more character makes an issued Token an unknown one.
    expect(
      await unexpected(operations, { authorization: `${readOnly.authorization}x` }, [401])
    ).toEqual([]);
  });

  it('answers no Workspace operation for a person outside the Workspace', async () => {
    // A-POL-23, A-POL-26: a known Workspace identity is not authority.
    const operations = PUBLISHED_OPERATIONS.filter(namesWorkspace);
    expect(operations.length).toBeGreaterThan(50);
    expect(await unexpected(operations, team.outsider.session, [403, 404])).toEqual([]);
  });

  it('refuses every change through a read-only credential of the Workspace owner', async () => {
    // A-IDN-5, A-POL-79: the credential restricts its owner, whatever the owner may do.
    for (const { name, operation, input, marker } of content) {
      const { status, raw } = await core.call(operation, input, readOnly);
      expect([status, raw.includes(marker)], name).toEqual([200, true]);
    }
    const operations = PUBLISHED_OPERATIONS.filter(
      (operation) => namesWorkspace(operation) && CATALOG[operation.id]?.mutating
    );
    expect(operations.length).toBeGreaterThan(50);
    expect(await unexpected(operations, readOnly, [403])).toEqual([]);
  });

  it('refuses every deployment operation for the owner of a Workspace', async () => {
    // A-POL-60, A-POL-62: Workspace ownership is not technical administration.
    const operations = PUBLISHED_OPERATIONS.filter(
      ({ id }) => CATALOG[id]?.scope.kind === 'server' && id !== 'bootstrap.consume'
    );
    expect(operations.length).toBeGreaterThan(20);
    expect(await unexpected(operations, team.owner.session, [403])).toEqual([]);
  });
});
