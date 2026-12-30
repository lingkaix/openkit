import { allocateEntityId } from '@openkit/protocol';
import {
  NON_API_EXPOSURE_METADATA,
  OPERATION_METADATA,
  VAULT_OPERATION_IDS,
} from '@openkit/protocol/operations';
import { describe, expect, it } from 'vitest';
import {
  GENERATIVE_UI_OPERATION_DEFINITIONS,
  KERNEL_REMAINING_OPERATION_DEFINITIONS,
} from './generative-operations.js';
import type { OperationDefinition } from './operation-contract.js';
import {
  ARTIFACT_OPERATION_DEFINITIONS,
  assertOperationMetadataParity,
  assertOperationNames,
  composeOperationTables,
  KERNEL_OPERATION_DEFINITIONS,
  NON_API_EXPOSURE_DEFINITIONS,
  OPERATION_DEFINITIONS,
  OPERATION_REGISTRY,
  operationHttpPath,
  operationModelInput,
  operationToolName,
  operationUsesBootstrapSecret,
  PRODUCT_OPERATION_DEFINITIONS,
  WORKSPACE_OPERATION_DEFINITIONS,
} from './operation-definitions.js';
import { VAULT_OPERATION_DEFINITIONS } from './vault-operations.js';
import { WORKSPACE_LIFECYCLE_OPERATION_DEFINITIONS } from './workspace-lifecycle-operations.js';

it('preserves hyphens when projecting canonical operation names', () => {
  expect(operationToolName('knowledge.health-check')).toBe('knowledge_health-check');
});

describe('canonical operation names', () => {
  it('checks the actual complete operation composition', () => {
    assertOperationNames(Object.keys(OPERATION_DEFINITIONS));
  });

  it('accepts canonical segments, the exact model limit, and reused contracts', () => {
    expect(() =>
      assertOperationNames(['work.read-item', 'work.read-item', `a.${'b'.repeat(38)}`])
    ).not.toThrow();
  });

  it.each([
    'read',
    'work_read',
    'Work.read',
    'work..read',
    'work.-read',
    'work.read_1',
    'work.read-',
  ])('refuses invalid canonical grammar: %s', (id) => {
    expect(() => assertOperationNames([id])).toThrow('Invalid operation name');
  });

  it('refuses model names beyond the limit', () => {
    expect(() => assertOperationNames([`a.${'b'.repeat(39)}`])).toThrow('exceeds 40 characters');
  });

  it('refuses distinct names that collide after provider hyphen folding', () => {
    expect(() => assertOperationNames(['work.read-item', 'work.read.item'])).toThrow(
      'Operation Tool name collision: work.read-item and work.read.item'
    );
  });
});

it('rejects duplicate operation ids instead of silently overwriting an included family', () => {
  expect(() =>
    composeOperationTables(KERNEL_OPERATION_DEFINITIONS, KERNEL_OPERATION_DEFINITIONS)
  ).toThrow('Duplicate operation id: kernel.apps.get');
});

describe('operation definitions', () => {
  it('keeps declared API framing and status facts consistent', () => {
    const successStatuses = [200, 201, 202, 204];
    for (const [id, declared] of Object.entries(OPERATION_DEFINITIONS)) {
      const definition: OperationDefinition = declared;
      expect(['json', 'streaming'], id).toContain(definition.binding);
      expect(definition.returnsOneTimeSecret, id).toBeTypeOf('boolean');
      expect(definition.mutating, id).toBeTypeOf('boolean');
      expect(successStatuses, id).toContain(definition.successStatus);
      if (definition.successStatuses !== undefined) {
        expect(definition.successStatuses.length, id).toBeGreaterThan(0);
        expect(new Set(definition.successStatuses).size, id).toBe(
          definition.successStatuses.length
        );
        expect(definition.successStatuses, id).toContain(definition.successStatus);
        for (const status of definition.successStatuses)
          expect(successStatuses, id).toContain(status);
      }
      if (definition.invalidInputCode !== undefined)
        expect(definition.invalidInputCode.length, id).toBeGreaterThan(0);
    }
  });

  it('admits logical null for a declared bodyless JSON success', () => {
    for (const [id, declared] of Object.entries(OPERATION_DEFINITIONS)) {
      const definition: OperationDefinition = declared;
      const statuses = definition.successStatuses ?? [definition.successStatus];
      if (definition.binding === 'json' && statuses.includes(204))
        expect(definition.outputSchema.safeParse(null).success, id).toBe(true);
    }
  });

  it('derives model views from complete schemas without bound identities', () => {
    for (const [id, definition] of Object.entries(KERNEL_OPERATION_DEFINITIONS)) {
      expect(operationHttpPath(id)).toBe(`/api/app/operations/${id}`);
      expect(operationToolName(id)).toBe(id.replaceAll('.', '_'));
      expect(definition.inputSchema.safeParse({}).success).toBe(false);
      const model = operationModelInput(definition.inputSchema, ['workspaceId', 'requestId']);
      expect(model.shape).not.toHaveProperty('workspaceId');
      expect(model.shape).not.toHaveProperty('requestId');
    }
    expect(new Set(Object.keys(KERNEL_OPERATION_DEFINITIONS).map(operationToolName)).size).toBe(
      Object.keys(KERNEL_OPERATION_DEFINITIONS).length
    );
  });
});

it('derives Artifact metadata views with bound identity omitted and feedback refinements retained', () => {
  const imported = operationModelInput(
    ARTIFACT_OPERATION_DEFINITIONS['artifact.import'].inputSchema,
    ['workspaceId', 'requestId']
  );
  expect(imported.shape).not.toHaveProperty('content');
  expect(imported.shape.requestId).toBeUndefined();
  expect(
    imported.safeParse({
      title: 'Exact JSON',
      mediaType: 'application/json',
      byteLength: -1,
      contentDigest: `sha256:${'a'.repeat(64)}`,
    }).success
  ).toBe(false);
  expect(
    imported.safeParse({
      title: 'Exact JSON',
      mediaType: 'application/json',
      byteLength: 11,
      contentDigest: `sha256:${'a'.repeat(64)}`,
    }).success
  ).toBe(true);
  const decision = operationModelInput(
    ARTIFACT_OPERATION_DEFINITIONS['artifact.review.decide'].inputSchema,
    ['workspaceId', 'requestId']
  );
  expect(
    decision.safeParse({
      artifactId: 'ar_00000000-0000-7b5d-82ba-fa20d4518e2f',
      artifactVersion: 1,
      decision: 'redo',
    }).success
  ).toBe(false);
  expect(
    decision.safeParse({
      artifactId: 'ar_00000000-0000-7b5d-82ba-fa20d4518e2f',
      artifactVersion: 1,
      decision: 'redo',
      feedback: 'Try again.',
    }).success
  ).toBe(true);
});

describe('automation, scheduler and recovery definitions', () => {
  it('uses strict complete inputs and preserves model-view validation and mutation posture', () => {
    const workspaceId = allocateEntityId('ws');
    const threadId = allocateEntityId('th');
    const automationId = allocateEntityId('auto');
    const cases = [
      ['automation.list', {}, false],
      [
        'automation.create',
        {
          workspaceId,
          threadId,
          name: 'Morning',
          intervalSeconds: 60,
          prompt: 'Work',
        },
        true,
      ],
      ['automation.update', { automationId, expectedRevision: 1, status: 'paused' }, true],
      ['automation.delete', { automationId }, true],
      [
        'automation.event-admit',
        {
          workspaceId,
          threadId,
          turnId: allocateEntityId('tu'),
          eventKey: 'source/event-1',
          input: 'Handle this isolated case.',
        },
        true,
      ],
      ['scheduler.list', { workspaceId }, false],
      ['scheduler.cancel', { workspaceId, queueEntryId: 'queue_one' }, true],
      ['recovery.worker-list', {}, false],
      [
        'recovery.checkpoint-retry',
        {
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          threadId: 'th_00000000-0000-72dd-bb30-52b75b130790',
          turnId: 'tu_00000000-0000-758f-aacd-ffed207941ea',
          requestId: 'req_one',
        },
        true,
      ],
    ] as const;
    for (const [id, input, mutating] of cases) {
      const definition = PRODUCT_OPERATION_DEFINITIONS[id];
      expect(definition.mutating).toBe(mutating);
      expect(definition.inputSchema.safeParse(input).success).toBe(true);
      expect(
        definition.inputSchema.safeParse({
          ...input,
          userId: 'usr_00000000-0000-7ad7-ba5f-fa99ffbd2c06',
        }).success
      ).toBe(false);
      expect(
        operationModelInput(definition.inputSchema, []).safeParse({ ...input, invented: true })
          .success
      ).toBe(false);
    }
    expect(PRODUCT_OPERATION_DEFINITIONS['automation.delete'].outputSchema.parse(null)).toBeNull();
    expect(PRODUCT_OPERATION_DEFINITIONS['automation.delete'].successStatus).toBe(204);
  });
});

it('derives complete strict Generative model views and preserves the schema collection refinement', () => {
  const definitions = {
    ...KERNEL_REMAINING_OPERATION_DEFINITIONS,
    ...GENERATIVE_UI_OPERATION_DEFINITIONS,
  };
  expect(Object.keys(definitions)).toHaveLength(13);
  for (const definition of Object.values(definitions)) {
    const model = operationModelInput(definition.inputSchema, [
      'workspaceId',
      'requestId',
      'threadId',
      'turnId',
    ]);
    for (const key of ['workspaceId', 'requestId', 'threadId', 'turnId'])
      expect(model.shape).not.toHaveProperty(key);
    expect(model.safeParse({ unowned: true }).success).toBe(false);
  }
  const model = operationModelInput(definitions['kernel.apps.create'].inputSchema, [
    'workspaceId',
    'requestId',
  ]);
  const collection = {
    name: 'entries',
    type: 'base',
    description: 'Entries',
    fields: [{ name: 'note', type: 'text', required: true, description: 'Note' }],
    indexes: [],
  };
  const proposal = {
    format: 'openkit.light-app',
    schemaVersion: 1,
    title: 'Proof',
    purpose: 'Proof',
    collections: [collection],
  };
  expect(model.safeParse(proposal).success).toBe(true);
  expect(model.safeParse({ ...proposal, collections: [collection, collection] }).success).toBe(
    false
  );
  expect(model.safeParse({ ...proposal, unowned: true }).success).toBe(false);
});

it('retains deletion confirmation refinements in complete and model inputs and refuses caller authority selectors', () => {
  const schema = WORKSPACE_LIFECYCLE_OPERATION_DEFINITIONS['workspace.delete'].inputSchema;
  const input = {
    workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    requestId: '00000000-0000-4000-8000-000000000023',
    expectedRegistryRevision: 3,
    confirmation: 'permanently-delete-workspace:ws_00000000-0000-7000-8000-000000000001:3',
  };
  expect(schema.safeParse(input).success).toBe(true);
  expect(
    schema.safeParse({
      ...input,
      confirmation: 'permanently-delete-workspace:ws_00000000-0000-7000-8000-000000000001:2',
    }).success
  ).toBe(false);
  expect(schema.safeParse({ ...input, expectedRegistryRevision: 0 }).success).toBe(false);
  expect(schema.safeParse({ ...input, administratorEligible: true }).success).toBe(false);
  const model = operationModelInput(schema, ['workspaceId', 'requestId']);
  expect(
    model.safeParse({ expectedRegistryRevision: 3, confirmation: input.confirmation }).success
  ).toBe(true);
  expect(
    model.safeParse({
      expectedRegistryRevision: 3,
      confirmation: 'permanently-delete-workspace:ws_00000000-0000-7000-8000-000000000001:2',
    }).success
  ).toBe(false);
  const disable = WORKSPACE_LIFECYCLE_OPERATION_DEFINITIONS['user.disable'].inputSchema;
  expect(
    disable.safeParse({
      targetUserId: 'usr_01890f3e-0000-7000-8000-000000000001',
      requestId: input.requestId,
    }).success
  ).toBe(true);
  expect(
    disable.safeParse({
      userId: 'usr_00000000-0000-7e74-a359-c1b196ff8ccb',
      requestId: input.requestId,
    }).success
  ).toBe(false);
});

it('rejects a bootstrap-secret credential mixed with another credential during composition', () => {
  expect(() =>
    composeOperationTables({
      'bootstrap.consume': { credentials: ['bootstrap-secret', 'deployment-administrator'] },
    })
  ).toThrow('Bootstrap-secret credential must be exclusive: bootstrap.consume');
  expect(
    composeOperationTables({
      'bootstrap.consume': { credentials: ['bootstrap-secret'] },
    })
  ).toHaveProperty('bootstrap.consume');
});

it('registers native MCP dispatch without exposing an API or model operation', () => {
  const native = OPERATION_REGISTRY['mcp.call-tool'];
  expect(native.binding).toBe('native');
  expect(native.policyOperation).toBe('tool.use');
  expect(native.crossings).toEqual(['dispatch']);
  expect(native.stages).toContain('decide');
  expect(OPERATION_DEFINITIONS).not.toHaveProperty('mcp.call-tool');
  expect(
    native.inputSchema.safeParse({ serverId: 'issues', toolName: 'read', arguments: {} }).success
  ).toBe(true);
  expect(
    native.inputSchema.safeParse({
      serverId: 'issues',
      toolName: 'read',
      arguments: {},
      credentials: 'excluded',
    }).success
  ).toBe(false);
  assertOperationNames(Object.keys(OPERATION_REGISTRY));
});

it('publishes the named-resource request and distinct confirmed apply contracts', () => {
  expect(OPERATION_DEFINITIONS['workspace.resource-access-request'].policyOperation).toBe(
    'workspace.write'
  );
  expect(OPERATION_DEFINITIONS['workspace.resource-access-apply'].policyOperation).toBe(
    'workspace.configure'
  );
  expect(OPERATION_DEFINITIONS['workspace.resource-access-apply'].inputSchema.shape).toHaveProperty(
    'approvalRequestId'
  );
  expect(
    OPERATION_DEFINITIONS['workspace.resource-access-apply'].inputSchema.shape
  ).not.toHaveProperty('requestId');
});

// Launch classification lives in scripts/operation-stability.json. This test only
// checks the closed class; the snapshot validator checks each id and settled digest.
it('marks every API and native operation with a closed stability class', () => {
  for (const [id, definition] of Object.entries(OPERATION_REGISTRY))
    expect(['settled', 'release-coupled', 'experimental'], id).toContain(definition.stability);
});

describe('protocol static operation metadata parity', () => {
  it('matches live OPERATION_REGISTRY, NON_API_EXPOSURE_DEFINITIONS, and VAULT_OPERATION_DEFINITIONS', () => {
    assertOperationMetadataParity(
      OPERATION_REGISTRY,
      VAULT_OPERATION_DEFINITIONS,
      OPERATION_METADATA,
      VAULT_OPERATION_IDS
    );
    expect(NON_API_EXPOSURE_DEFINITIONS).toBe(NON_API_EXPOSURE_METADATA);
    expect(Object.isFrozen(OPERATION_METADATA)).toBe(true);
    expect(Object.isFrozen(NON_API_EXPOSURE_METADATA)).toBe(true);
    expect(Object.isFrozen(VAULT_OPERATION_IDS)).toBe(true);
  });

  it('preserves Workspace creation policy and Workspace read admission', () => {
    for (const operations of [WORKSPACE_OPERATION_DEFINITIONS, OPERATION_DEFINITIONS]) {
      expect(operations['workspace.create']).toMatchObject({
        policyOperation: 'workspace.write',
        mutating: true,
      });
      expect(operations['workspace.read'].scope).toEqual({
        kind: 'body-workspace',
        field: 'workspaceId',
      });
    }
  });

  it('selects bootstrap admission exclusively from App credentials', () => {
    const bootstrap = OPERATION_DEFINITIONS['bootstrap.consume'];
    expect(bootstrap.credentials).toEqual(['bootstrap-secret']);
    expect(operationUsesBootstrapSecret({ ...bootstrap, credentials: ['user-session'] })).toBe(
      false
    );
    for (const [id, definition] of Object.entries(OPERATION_DEFINITIONS))
      expect(operationUsesBootstrapSecret(definition), id).toBe(id === 'bootstrap.consume');
  });

  it('preserves the native MCP dispatch stages defined by Mediation', () => {
    expect(OPERATION_REGISTRY['mcp.call-tool'].stages).toEqual([
      'propose',
      'decide',
      'commit',
      'completed',
    ]);
  });

  it('rejects missing, extra, changed, or stale metadata entries as negative controls', () => {
    const { 'workspace.create': _removed, ...missingEntry } = OPERATION_METADATA;
    expect(() =>
      assertOperationMetadataParity(OPERATION_REGISTRY, VAULT_OPERATION_DEFINITIONS, missingEntry)
    ).toThrow(/key mismatch/);

    const extraEntry = {
      ...OPERATION_METADATA,
      'synthetic.extra': OPERATION_METADATA['workspace.create'],
    };
    expect(() =>
      assertOperationMetadataParity(OPERATION_REGISTRY, VAULT_OPERATION_DEFINITIONS, extraEntry)
    ).toThrow(/key mismatch/);

    const changedPolicy = {
      ...OPERATION_METADATA,
      'workspace.create': {
        ...OPERATION_METADATA['workspace.create'],
        policyOperation: 'workspace.read' as const,
      },
    };
    expect(() =>
      assertOperationMetadataParity(OPERATION_REGISTRY, VAULT_OPERATION_DEFINITIONS, changedPolicy)
    ).toThrow(/policyOperation mismatch for workspace\.create/);

    const changedMutating = {
      ...OPERATION_METADATA,
      'workspace.create': {
        ...OPERATION_METADATA['workspace.create'],
        mutating: false,
      },
    };
    expect(() =>
      assertOperationMetadataParity(
        OPERATION_REGISTRY,
        VAULT_OPERATION_DEFINITIONS,
        changedMutating
      )
    ).toThrow(/mutating mismatch for workspace\.create/);

    const changedScope = {
      ...OPERATION_METADATA,
      'workspace.read': {
        ...OPERATION_METADATA['workspace.read'],
        scope: { kind: 'user' as const },
      },
    };
    expect(() =>
      assertOperationMetadataParity(OPERATION_REGISTRY, VAULT_OPERATION_DEFINITIONS, changedScope)
    ).toThrow(/scope mismatch for workspace\.read/);

    const changedBootstrap = {
      ...OPERATION_METADATA,
      'bootstrap.consume': {
        ...OPERATION_METADATA['bootstrap.consume'],
        usesBootstrapSecret: false,
      },
    };
    expect(() =>
      assertOperationMetadataParity(
        OPERATION_REGISTRY,
        VAULT_OPERATION_DEFINITIONS,
        changedBootstrap
      )
    ).toThrow(/usesBootstrapSecret mismatch for bootstrap\.consume/);

    const changedNativePoints = {
      ...OPERATION_METADATA,
      'mcp.call-tool': {
        ...OPERATION_METADATA['mcp.call-tool'],
        insertionPoints: {
          ...OPERATION_METADATA['mcp.call-tool'].insertionPoints,
          stages: ['decide' as const],
        },
      },
    };
    expect(() =>
      assertOperationMetadataParity(
        OPERATION_REGISTRY,
        VAULT_OPERATION_DEFINITIONS,
        changedNativePoints
      )
    ).toThrow(/insertionPoints mismatch for mcp\.call-tool/);

    expect(() =>
      assertOperationMetadataParity(
        OPERATION_REGISTRY,
        VAULT_OPERATION_DEFINITIONS,
        OPERATION_METADATA,
        VAULT_OPERATION_IDS.slice(1)
      )
    ).toThrow(/Vault operation metadata IDs/);
  });
});
