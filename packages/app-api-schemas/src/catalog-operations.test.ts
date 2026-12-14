import { allocateEntityId } from '@openkit/protocol';
import { describe, expect, it } from 'vitest';
import { AGENT_OPERATION_DEFINITIONS } from './agent-operations.js';
import { CATALOG_OPERATION_DEFINITIONS } from './catalog-operations.js';
import {
  OPERATION_DEFINITIONS,
  operationMcpEligible,
  operationModelInput,
} from './operation-definitions.js';
import { SERVER_MCP_OPERATION_DEFINITIONS } from './server-mcp-operations.js';
import { WORKER_OPERATION_DEFINITIONS } from './worker-operations.js';

describe('Agent, Worker and resource catalog definitions', () => {
  it('bounds public Skill import IDs at 255 ASCII characters', () => {
    const schema = CATALOG_OPERATION_DEFINITIONS['catalog.skill-import'].inputSchema;
    const input = {
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      requestId: '00000000-0000-4000-8000-000000000001',
      displayName: 'Proof',
      expectedRevision: 1,
      tree: [{ kind: 'file', path: 'SKILL.md', contentBase64: 'cHJvb2Y=' }],
    };
    expect(schema.safeParse({ ...input, id: 'a'.repeat(255) }).success).toBe(true);
    expect(schema.safeParse({ ...input, id: 'a'.repeat(256) }).success).toBe(false);
  });

  it.each(['select', 'pin', 'remove', 'purge'] as const)(
    'bounds public Skill %s pointers at 255 ASCII characters',
    (command) => {
      const digest = `sha256:${'a'.repeat(64)}`;
      const input = {
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        requestId: '00000000-0000-4000-8000-000000000001',
        expectedRevision: 1,
        ...(command === 'select' ? { digest, expectedCurrentDigest: null } : {}),
        ...(command === 'pin' ? { digest: null, expectedPinDigest: null } : {}),
        ...(command === 'purge' ? { digest } : {}),
      };
      const schema = CATALOG_OPERATION_DEFINITIONS[`catalog.skill-${command}`].inputSchema;
      expect(schema.safeParse({ ...input, skillId: 'a'.repeat(255) }).success).toBe(true);
      expect(schema.safeParse({ ...input, skillId: 'a'.repeat(256) }).success).toBe(false);
    }
  );

  it.each([
    ['BMP', 'é'],
    ['astral', '🧪'],
  ])('bounds public Skill import display names at 256 Unicode code points (%s)', (_, character) => {
    const schema = CATALOG_OPERATION_DEFINITIONS['catalog.skill-import'].inputSchema;
    const input = {
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      requestId: '00000000-0000-4000-8000-000000000001',
      expectedRevision: 1,
      tree: [{ kind: 'file', path: 'SKILL.md', contentBase64: 'cHJvb2Y=' }],
    };
    expect(schema.safeParse({ ...input, displayName: character.repeat(256) }).success).toBe(true);
    expect(schema.safeParse({ ...input, displayName: character.repeat(257) }).success).toBe(false);
  });

  it('rejects wrong-kind Server Vault identifiers at admission', () => {
    const requestId = '00000000-0000-4000-8000-000000000001';
    const referenceId = allocateEntityId('vault');
    const grantId = allocateEntityId('grant');
    const secret = SERVER_MCP_OPERATION_DEFINITIONS['vault.server-mcp-secret-revoke'].inputSchema;
    const grant = SERVER_MCP_OPERATION_DEFINITIONS['vault.server-mcp-grant-revoke'].inputSchema;
    const create = SERVER_MCP_OPERATION_DEFINITIONS['vault.server-mcp-grant-create'].inputSchema;
    expect(secret.safeParse({ requestId, referenceId }).success).toBe(true);
    expect(grant.safeParse({ requestId, grantId }).success).toBe(true);
    expect(secret.safeParse({ requestId, referenceId: grantId }).success).toBe(false);
    expect(create.safeParse({ requestId, referenceId: grantId }).success).toBe(false);
    expect(grant.safeParse({ requestId, grantId: referenceId }).success).toBe(false);
  });

  it('composes strict JSON operations with truthful MCP and mutation facts', () => {
    const definitions = {
      ...AGENT_OPERATION_DEFINITIONS,
      ...WORKER_OPERATION_DEFINITIONS,
      ...CATALOG_OPERATION_DEFINITIONS,
    };
    expect(Object.keys(definitions)).toHaveLength(28);
    const digest = `sha256:${'a'.repeat(64)}`;
    const tree = [{ kind: 'file', path: 'SKILL.md', contentBase64: 'cHJvb2Y=' }];
    const validModelInputs = {
      'agent.start': {
        scopeKey: 'chat:th_00000000-0000-7000-8000-000000000001',
        expectedRevision: 1,
      },
      'agent.health-refresh': {},
      'agent.list': {},
      'agent.read': { agentId: 'agent_proof' },
      'worker.list': {},
      'catalog.read': {},
      'catalog.skill-list': {},
      'catalog.skill-version-list': { skillId: 'proof' },
      'catalog.skill-version-read': { skillId: 'proof', digest },
      'catalog.skill-update-check': { skillId: 'proof', digest },
      'catalog.skill-content-read': { skillId: 'proof', digest, path: 'SKILL.md' },
      'catalog.skill-diff': { skillId: 'proof', baseDigest: digest, candidateDigest: digest },
      'catalog.skill-remove': { skillId: 'proof', expectedRevision: 1 },
      'catalog.skill-purge': { skillId: 'proof', digest, expectedRevision: 1 },
      'catalog.skill-import': { displayName: 'Proof', expectedRevision: 1, tree },
      'catalog.skill-candidate-submit': {
        skillId: 'proof',
        baseDigest: digest,
        expectedRevision: 1,
        summary: 'Proof candidate',
        tree,
      },
      'catalog.skill-candidate-decide': {
        candidateId: 'cand_00000000-0000-755a-9cf1-f372129db2e4',
        decision: 'promoted',
        expectedCurrentDigest: digest,
        expectedRevision: 1,
      },
      'catalog.skill-candidate-withdraw': {
        candidateId: allocateEntityId('cand'),
        expectedRevision: 1,
      },
      'catalog.skill-select': {
        skillId: 'proof',
        digest,
        expectedCurrentDigest: digest,
        expectedRevision: 1,
      },
      'catalog.skill-pin': {
        skillId: 'proof',
        digest: null,
        expectedPinDigest: null,
        expectedRevision: 1,
      },
      'catalog.mcp-list': {},
      'catalog.mcp-create': {
        displayName: 'Proof MCP',
        expectedRevision: 1,
        allowedTools: ['proof'],
        declaration: { kind: 'http', endpoint: 'https://example.com/mcp' },
      },
      'catalog.mcp-stage-version': {
        mcpId: 'proof',
        displayName: 'Proof MCP',
        expectedRevision: 1,
        allowedTools: ['proof'],
        declaration: { kind: 'http', endpoint: 'https://example.com/mcp' },
      },
      'catalog.mcp-remove': { mcpId: 'proof', expectedRevision: 1 },
      'catalog.mcp-select': {
        mcpId: 'proof',
        digest,
        expectedCurrentDigest: null,
        expectedRevision: 1,
      },
      'catalog.mcp-binding': {
        mcpId: 'proof',
        allowedTools: ['proof'],
        bindingRevision: 1,
        enabled: false,
        expectedRevision: 1,
        schemaPolicy: 'tracking',
      },
      'catalog.plugin-list': {},
      'catalog.plugin-import': { expectedRevision: 1, tree },
    } satisfies Record<keyof typeof definitions, unknown>;
    for (const id of Object.keys(definitions)) {
      const definition = OPERATION_DEFINITIONS[id as keyof typeof definitions];
      expect(definition.binding).toBe('json');
      expect(operationMcpEligible(definition)).toBe(true);
      const model = operationModelInput(definition.inputSchema, ['workspaceId', 'requestId']);
      const validInput = validModelInputs[id as keyof typeof definitions];
      expect(model.safeParse(validInput).success, id).toBe(true);
      const unknownFieldInput = { ...validInput, unowned: true };
      expect(model.safeParse(unknownFieldInput).success, id).toBe(false);
      expect(model.strip().safeParse(unknownFieldInput).success, id).toBe(true);
      expect(model.shape).not.toHaveProperty('workspaceId');
      expect(model.shape).not.toHaveProperty('requestId');
    }
    expect(AGENT_OPERATION_DEFINITIONS['agent.start'].mutating).toBe(true);
    expect(AGENT_OPERATION_DEFINITIONS['agent.start'].policyOperation).toBe('turn.run');
    expect(AGENT_OPERATION_DEFINITIONS['agent.health-refresh'].mutating).toBe(true);
    expect(WORKER_OPERATION_DEFINITIONS['worker.list'].mutating).toBe(false);
    expect(CATALOG_OPERATION_DEFINITIONS['catalog.skill-candidate-submit'].policyOperation).toBe(
      'workspace.write'
    );
    expect(CATALOG_OPERATION_DEFINITIONS['catalog.skill-import'].policyOperation).toBe(
      'workspace.configure'
    );
    for (const id of ['catalog.mcp-stage-version', 'catalog.mcp-remove'] as const) {
      expect(CATALOG_OPERATION_DEFINITIONS[id]).toMatchObject({
        binding: 'json',
        mutating: true,
        policyOperation: 'workspace.configure',
        scope: { kind: 'body-workspace', field: 'workspaceId' },
        target: { kind: 'workspace' },
      });
    }
    const model = operationModelInput(
      CATALOG_OPERATION_DEFINITIONS['catalog.mcp-select'].inputSchema,
      ['workspaceId', 'requestId']
    );
    expect(model.safeParse({ mcpId: 'proof', digest, expectedRevision: 1 }).success).toBe(false);
  });

  it('admits null pin removal and refuses null default selection through complete and model inputs', () => {
    const input = {
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      skillId: 'proof',
      digest: null,
      expectedPinDigest: null,
      expectedRevision: 1,
      requestId: '00000000-0000-4000-8000-000000000001',
    };
    expect(
      CATALOG_OPERATION_DEFINITIONS['catalog.skill-pin'].inputSchema.safeParse(input).success
    ).toBe(true);
    expect(
      CATALOG_OPERATION_DEFINITIONS['catalog.skill-select'].inputSchema.safeParse({
        workspaceId: input.workspaceId,
        skillId: input.skillId,
        digest: null,
        expectedCurrentDigest: null,
        expectedRevision: input.expectedRevision,
        requestId: input.requestId,
      }).success
    ).toBe(false);
    const model = operationModelInput(
      CATALOG_OPERATION_DEFINITIONS['catalog.skill-select'].inputSchema,
      ['workspaceId', 'requestId']
    );
    expect(
      model.safeParse({
        skillId: 'proof',
        digest: null,
        expectedCurrentDigest: null,
        expectedRevision: 1,
      }).success
    ).toBe(false);
    expect(
      model.safeParse({
        skillId: 'proof',
        digest: `sha256:${'a'.repeat(64)}`,
        expectedCurrentDigest: null,
        expectedRevision: 1,
      }).success
    ).toBe(true);
  });
});
