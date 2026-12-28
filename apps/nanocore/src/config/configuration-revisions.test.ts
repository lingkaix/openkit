import { policyDigest, sha256CanonicalJson } from '@openkit/protocol/digest';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { OperationError } from '../operation-error-core.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { StorageOperationRefusalError } from '../storage/storage-operation-refusal.js';
import {
  computeReviewContextDigest,
  createConfigurationRevisionRegistry,
  createConfigurationRevisionService,
  createKindRevisionStorageOperations,
  defineConfigurationRevisionKind,
  parseStrictRevisionJsonc,
  type StoredRevisionRecord,
} from './index.js';

interface MockDoc {
  readonly schemaVersion: 1;
  readonly label: string;
}

const MockDocSchema = z.strictObject({
  schemaVersion: z.literal(1),
  label: z.string().min(1),
});

function createMockKind<TKind extends string>(kindName: TKind) {
  const heads = new Map<string, string>();
  const revisions = new Map<string, StoredRevisionRecord<MockDoc>>();

  return defineConfigurationRevisionKind<
    TKind,
    MockDoc,
    { readonly changed: boolean; readonly from: string; readonly to: string },
    { readonly expectedHeadRevisionId: string; readonly proposed: MockDoc },
    {
      readonly requestId: string;
      readonly expectedHeadRevisionId: string;
      readonly proposed: MockDoc;
    },
    { readonly label: string },
    { readonly ok: true }
  >({
    kind: kindName,
    ownerModule: 'Policy',
    supportedScopes: ['server', 'workspace'] as const,
    schemaVersion: 1,
    requiredFormatVersion: 1,
    maxTextBytes: 16 * 1024,
    codec: {
      parseDocument: (_scope, raw) => MockDocSchema.parse(raw),
      parseText: (_scope, text) =>
        MockDocSchema.parse(parseStrictRevisionJsonc(text, 16 * 1024, 'mock JSONC')),
      formatExportText: (_scope, doc) => `${JSON.stringify(doc, null, 2)}\n`,
      contentDigest: (doc) => policyDigest(['mock-doc.v1', doc]),
      validateExtensions: (raw) => {
        if (raw === null) return null;
        return z.strictObject({ schemaVersion: z.literal(1) }).parse(JSON.parse(raw));
      },
    },
    store: {
      readHeadIdInTx: (_tx, scope) =>
        heads.get(scope.kind === 'server' ? 'server' : scope.workspaceId) ?? null,
      readRevisionInTx: (_tx, _scope, revisionId) => revisions.get(revisionId) ?? null,
      listRevisionsInTx: (_tx, _scope, page) => ({
        items: [...revisions.values()].slice(0, page.limit),
        more: false,
      }),
      findByRequestKeyInTx: (_tx, _scope, requestKey) =>
        [...revisions.values()].find((rev) => rev.publication?.requestKey === requestKey) ?? null,
      writeInitialInTx: (_tx, scope, record) => {
        revisions.set(record.revisionId, record);
        heads.set(scope.kind === 'server' ? 'server' : scope.workspaceId, record.revisionId);
      },
      writePublicationInTx: (_tx, scope, expectedHead, record) => {
        const key = scope.kind === 'server' ? 'server' : scope.workspaceId;
        if (heads.get(key) !== expectedHead) {
          throw new StorageOperationRefusalError('stale', {
            owner: 'Policy',
            check: 'mock-cas',
            stage: 'commit',
          });
        }
        revisions.set(record.revisionId, record);
        heads.set(key, record.revisionId);
      },
    },
    compare: {
      diff: (_ctx, _scope, base, proposed) => ({
        changed: base.document.label !== proposed.label,
        from: base.document.label,
        to: proposed.label,
      }),
      canonicalPreviewInput: (
        _scope,
        input: { expectedHeadRevisionId: string; proposed: MockDoc }
      ) => ({
        proposed: MockDocSchema.parse(input.proposed),
        expectedHeadRevisionId: input.expectedHeadRevisionId,
        canonicalInput: { proposed: MockDocSchema.parse(input.proposed) },
      }),
      canonicalPublishInput: (
        scope,
        input: { requestId: string; expectedHeadRevisionId: string; proposed: MockDoc }
      ) => {
        const proposed = MockDocSchema.parse(input.proposed);
        const canonicalInput = { proposed };
        return {
          requestId: input.requestId,
          requestKey: `${scope.kind === 'server' ? 'server' : scope.workspaceId}:${input.requestId}`,
          expectedHeadRevisionId: input.expectedHeadRevisionId,
          proposed,
          canonicalInput,
          semanticInput: canonicalInput,
          originalInputHash: sha256CanonicalJson(canonicalInput),
        };
      },
      derivePublicationRevisionId: (args) =>
        policyDigest(['mock-revision.v1', args.scope, args.predecessorRevisionId, args.decisionId]),
      deriveInitialRevisionId: (args) =>
        policyDigest(['mock-init.v1', args.scope, args.contentDigest]),
    },
    authority: {
      previewInputSchema: z.strictObject({
        expectedHeadRevisionId: z.string().min(1),
        proposed: MockDocSchema,
      }),
      publishInputSchema: z.strictObject({
        requestId: z.string().min(1),
        expectedHeadRevisionId: z.string().min(1),
        proposed: MockDocSchema,
      }),
      initInputSchema: z.strictObject({ label: z.string().min(1) }),
      readsWorkspacesForPreview: () => [],
      readsWorkspacesForPublish: () => [],
      relevantWorkspaceIdsForPreview: () => [],
      relevantWorkspaceIdsForPublish: () => [],
      authorizeReadInTx: () => {},
      evaluatePublishInTx: () => ({ ok: true as const }),
      recordPublicationEvidenceInTx: () => ({
        decisionId: 'pd_00000000-0000-7000-8000-000000000001',
        auditEventId: 'aud_00000000-0000-7000-8000-000000000001',
        decidingActor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
        proposer: { kind: 'human', id: 'usr_00000000-0000-7000-8000-000000000001' },
        rationale: 'mock',
      }),
      recheckBeforeCommitInTx: () => {},
      inspectPriorRequestOnMissInTx: () => 'never-happened',
      prepareInitialInTx: () => ({}),
    },
  });
}

describe('Configuration scoped revision owner (A-POL-33, A-POL-34)', () => {
  it('registers typed kinds, rejects duplicate kinds, and refuses unknown kinds without falling through to Policy', async () => {
    const policyMock = createMockKind('policy');
    const secondMock = createMockKind('second-kind');
    const registry = createConfigurationRevisionRegistry([policyMock, secondMock]);

    expect(registry.kinds()).toEqual(['policy', 'second-kind']);
    expect(registry.get('policy').kind.kind).toBe('policy');
    expect(registry.get('second-kind').kind.kind).toBe('second-kind');

    // Duplicate registration fails closed.
    expect(() => createConfigurationRevisionRegistry([policyMock, policyMock])).toThrow(
      /already registered/u
    );

    // Unknown kind never falls through to Policy.
    expect(() => registry.get('unknown-kind')).toThrow(OperationError);
    try {
      registry.get('unknown-kind');
    } catch (error) {
      expect(error).toBeInstanceOf(OperationError);
      expect((error as OperationError).code).toBe('configuration_kind_not_supported');
      expect((error as OperationError).status).toBe(400);
    }

    const service = createConfigurationRevisionService(registry);
    await expect(
      service.readHead('/nonexistent', 'unknown-kind', { kind: 'server' }, CORE_CALLER)
    ).rejects.toMatchObject({ code: 'configuration_kind_not_supported', status: 400 });
  });

  it('allows a second registered kind to generate sealed storage operations without copying revision plumbing', () => {
    const secondMock = createMockKind('mock-widget');
    const bundle = createKindRevisionStorageOperations(secondMock.kind);
    const opNames = Object.values(bundle.ops).map((entry) => entry.op);
    expect(opNames).toEqual([
      'config-revision.mock-widget.server.head.read',
      'config-revision.mock-widget.workspace.head.read',
      'config-revision.mock-widget.server.revision.read',
      'config-revision.mock-widget.workspace.revision.read',
      'config-revision.mock-widget.server.history.list',
      'config-revision.mock-widget.workspace.history.list',
      'config-revision.mock-widget.server.compare.read',
      'config-revision.mock-widget.workspace.compare.read',
      'config-revision.mock-widget.server.export.read',
      'config-revision.mock-widget.workspace.export.read',
      'config-revision.mock-widget.server.preview.read',
      'config-revision.mock-widget.workspace.preview.read',
      'config-revision.mock-widget.server.publish.write',
      'config-revision.mock-widget.workspace.publish.write',
      'config-revision.mock-widget.server.initialize.write',
      'config-revision.mock-widget.workspace.initialize.write',
      'config-revision.mock-widget.server.request.inspect',
      'config-revision.mock-widget.workspace.request.inspect',
    ]);
  });

  it('strictly parses JSONC, strips comments, rejects duplicate keys at any depth, and enforces byte bounds', () => {
    const valid = `{
      // leading comment
      "schemaVersion": 1,
      "nested": {
        /* block comment */
        "items": [
          { "id": "a", "value": 1, },
        ],
      },
    }`;
    expect(parseStrictRevisionJsonc(valid, 4096)).toEqual({
      schemaVersion: 1,
      nested: { items: [{ id: 'a', value: 1 }] },
    });

    // Duplicate key at root.
    expect(() =>
      parseStrictRevisionJsonc('{"schemaVersion": 1, "schemaVersion": 2}', 4096)
    ).toThrow(/Duplicate JSONC key "schemaVersion"/u);

    // Duplicate key nested inside array element object.
    expect(() =>
      parseStrictRevisionJsonc(
        '{"schemaVersion": 1, "statements": [{"id": "s1", "id": "s2"}]}',
        4096
      )
    ).toThrow(/Duplicate JSONC key "id"/u);

    // Non-object root refused.
    expect(() => parseStrictRevisionJsonc('[1, 2, 3]', 4096)).toThrow(/Invalid JSONC/u);

    // Over-limit text refused before parse.
    expect(() => parseStrictRevisionJsonc(`{"a":"${'x'.repeat(200)}"}`, 64)).toThrow(
      /exceeds the maximum allowed size/u
    );
  });

  it('binds reviewContextDigest deterministically to kind, scope, head, canonical input, and generation', () => {
    const base = {
      kind: 'policy',
      scope: { kind: 'server' as const },
      expectedHeadRevisionId: `sha256:${'1'.repeat(64)}`,
      canonicalInput: { proposed: { schemaVersion: 1, statements: [] } },
      generationDigest: `sha256:${'2'.repeat(64)}`,
    };
    const d1 = computeReviewContextDigest(base);
    const d2 = computeReviewContextDigest({ ...base });
    expect(d1).toBe(d2);
    expect(d1).toMatch(/^sha256:[0-9a-f]{64}$/u);

    // Any change to generation (e.g. restore), head, scope, or input changes reviewContextDigest.
    expect(
      computeReviewContextDigest({ ...base, generationDigest: `sha256:${'3'.repeat(64)}` })
    ).not.toBe(d1);
    expect(
      computeReviewContextDigest({ ...base, expectedHeadRevisionId: `sha256:${'4'.repeat(64)}` })
    ).not.toBe(d1);
    expect(
      computeReviewContextDigest({
        ...base,
        scope: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
      })
    ).not.toBe(d1);
  });
});
