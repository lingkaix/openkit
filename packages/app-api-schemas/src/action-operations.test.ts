import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { supplyReadSet } from '../test-support/supply.js';
import { ACTION_OPERATION_DEFINITIONS } from './action-operations.js';
import { CATALOG_OPERATION_DEFINITIONS } from './catalog-operations.js';
import { SERVER_MCP_OPERATION_DEFINITIONS } from './server-mcp-operations.js';
import { VAULT_OPERATION_DEFINITIONS } from './vault-operations.js';

const WORKSPACE_ID = 'ws_019af584-1234-7abc-8123-456789abcdef';
const REQUEST_ID = '019af584-1234-7abc-8123-456789abcdef';
const REF_ID = 'vault_019af584-1234-7abc-8123-456789abcde0';
const DIGEST = `sha256:${'a'.repeat(64)}`;

describe('external Actions operation schemas', () => {
  it('reports the current approval decision for MCP writes and permits an approval question for MCP reads', () => {
    const mcpWriteDescribe = {
      key: {
        origin: 'mcp' as const,
        scope: { kind: 'workspace' as const, workspaceId: WORKSPACE_ID },
        serverId: 'linear',
        toolName: 'create_issue',
      },
      version: DIGEST,
      bindingRevision: 0,
      purpose: 'Create an issue',
      effect: 'write' as const,
      inputSummary: ['title'],
      input: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] },
      output: { kind: 'mcp-content' as const },
      externallyInfluenced: true as const,
      requiresApproval: true as const,
    };
    const mcpReadDescribe = {
      key: {
        origin: 'mcp' as const,
        scope: { kind: 'workspace' as const, workspaceId: WORKSPACE_ID },
        serverId: 'linear',
        toolName: 'get_issue',
      },
      version: DIGEST,
      bindingRevision: 0,
      purpose: 'Read an issue',
      effect: 'read' as const,
      inputSummary: ['id'],
      input: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      output: { kind: 'mcp-content' as const },
      externallyInfluenced: true as const,
    };
    const describeOutput = ACTION_OPERATION_DEFINITIONS['action.describe'].outputSchema;
    expect(describeOutput.safeParse(mcpWriteDescribe).success).toBe(true);
    expect(describeOutput.safeParse(mcpReadDescribe).success).toBe(true);

    const { requiresApproval: _omitted, ...writeWithoutApproval } = mcpWriteDescribe;
    expect(describeOutput.safeParse(writeWithoutApproval).success).toBe(false);
    expect(describeOutput.parse({ ...mcpWriteDescribe, requiresApproval: false })).toMatchObject({
      effect: 'write',
      requiresApproval: false,
    });
    expect(describeOutput.parse({ ...mcpReadDescribe, requiresApproval: true })).toMatchObject({
      effect: 'read',
      requiresApproval: true,
    });
    expect(describeOutput.parse(mcpReadDescribe)).not.toHaveProperty('requiresApproval');
    for (const action of [mcpWriteDescribe, mcpReadDescribe]) {
      expect(describeOutput.safeParse({ ...action, requiresApproval: 'false' }).success).toBe(
        false
      );
    }

    const { externallyInfluenced: _dropped, ...withoutInfluence } = mcpWriteDescribe;
    expect(describeOutput.safeParse(withoutInfluence).success).toBe(false);

    const jsonSchema = z.toJSONSchema(describeOutput);
    const serialized = JSON.stringify(jsonSchema);
    expect(serialized).toContain('"requiresApproval"');
    expect(ACTION_OPERATION_DEFINITIONS['action.describe'].description).toContain(
      'External MCP write Actions require human approval in OpenKit by default'
    );
  });

  it('enforces resultOmitted invariants on action.call output and externallyInfluenced on action.read', () => {
    expect(
      ACTION_OPERATION_DEFINITIONS['action.read'].outputSchema.safeParse({
        result: { rows: [] },
        externallyInfluenced: true,
      }).success
    ).toBe(true);
    const callOutput = ACTION_OPERATION_DEFINITIONS['action.call'].outputSchema;
    expect(callOutput.safeParse({ result: { ok: true }, externallyInfluenced: true }).success).toBe(
      true
    );
    expect(
      callOutput.safeParse({
        result: null,
        externallyInfluenced: true,
        resultOmitted: true,
        resultOmittedReason: 'result_too_large',
      }).success
    ).toBe(true);
    // resultOmitted with non-null result is refused.
    expect(
      callOutput.safeParse({
        result: { ok: true },
        resultOmitted: true,
        resultOmittedReason: 'result_too_large',
      }).success
    ).toBe(false);
    // resultOmitted without resultOmittedReason is refused.
    expect(callOutput.safeParse({ result: null, resultOmitted: true }).success).toBe(false);
    // resultOmittedReason without resultOmitted is refused.
    expect(
      callOutput.safeParse({ result: null, resultOmittedReason: 'result_too_large' }).success
    ).toBe(false);
    // result is required even when resultOmitted is true.
    expect(
      callOutput.safeParse({
        externallyInfluenced: true,
        resultOmitted: true,
        resultOmittedReason: 'result_too_large',
      }).success
    ).toBe(false);
    expect(z.toJSONSchema(callOutput, { io: 'output' })).toBeTruthy();
  });

  it('enforces mutual exclusivity of actionMcpTarget on workspace and server grant creation', () => {
    const actionMcpTarget = {
      serverId: 'linear',
      endpoint: 'https://mcp.example.com/v1',
      slot: 'api-token',
    };
    expect(
      VAULT_OPERATION_DEFINITIONS['vault.grant-create'].inputSchema.safeParse({
        workspaceId: WORKSPACE_ID,
        referenceId: REF_ID,
        actionMcpTarget,
      }).success
    ).toBe(true);
    expect(
      VAULT_OPERATION_DEFINITIONS['vault.grant-create'].inputSchema.safeParse({
        workspaceId: WORKSPACE_ID,
        referenceId: REF_ID,
        actionMcpTarget,
        targetCapabilityId: 'mcp.call-tool',
      }).success
    ).toBe(false);
    expect(
      VAULT_OPERATION_DEFINITIONS['vault.grant-create'].inputSchema.safeParse({
        workspaceId: WORKSPACE_ID,
        referenceId: REF_ID,
        actionMcpTarget,
        injectionPath: 'runtime-env',
      }).success
    ).toBe(false);

    expect(
      SERVER_MCP_OPERATION_DEFINITIONS['vault.server-mcp-grant-create'].inputSchema.safeParse({
        requestId: REQUEST_ID,
        referenceId: REF_ID,
        actionMcpTarget,
      }).success
    ).toBe(true);
    expect(
      SERVER_MCP_OPERATION_DEFINITIONS['vault.server-mcp-grant-create'].inputSchema.safeParse({
        requestId: REQUEST_ID,
        referenceId: REF_ID,
        actionMcpTarget,
        targetCapabilityId: 'mcp.call-tool',
      }).success
    ).toBe(false);
    expect(
      z.toJSONSchema(
        SERVER_MCP_OPERATION_DEFINITIONS['vault.server-mcp-grant-create'].inputSchema,
        { io: 'input' }
      )
    ).toBeTruthy();
  });

  it('accepts personActions and reports preserved or updated personActions summary on MCP binding updates', () => {
    const updateInput = {
      workspaceId: WORKSPACE_ID,
      mcpId: 'linear',
      allowedTools: ['search_issues'],
      bindingRevision: 1,
      enabled: true,
      expectedReadSet: supplyReadSet(2),
      requestId: REQUEST_ID,
      schemaPolicy: 'pinned' as const,
      personActions: {
        tools: [
          {
            name: 'search_issues',
            effect: 'read' as const,
            definition: {
              name: 'search_issues',
              description: 'Search issues',
              inputSchema: { type: 'object' },
            },
          },
        ],
        credentialBindings: [],
      },
    };
    expect(
      CATALOG_OPERATION_DEFINITIONS['catalog.mcp-binding'].inputSchema.safeParse(updateInput)
        .success
    ).toBe(true);
    expect(
      CATALOG_OPERATION_DEFINITIONS['catalog.mcp-binding'].inputSchema.safeParse({
        ...updateInput,
        personActions: null,
      }).success
    ).toBe(true);
    expect(
      CATALOG_OPERATION_DEFINITIONS['catalog.mcp-binding'].outputSchema.safeParse({
        revision: 3,
        personActions: {
          preserved: true,
          tools: [{ name: 'search_issues', effect: 'read' }],
          credentialSlots: [],
        },
      }).success
    ).toBe(true);
    expect(
      z.toJSONSchema(CATALOG_OPERATION_DEFINITIONS['catalog.mcp-binding'].inputSchema, {
        io: 'input',
      })
    ).toBeTruthy();
    expect(
      z.toJSONSchema(
        SERVER_MCP_OPERATION_DEFINITIONS['administration.server-mcp-update-binding'].outputSchema,
        { io: 'output' }
      )
    ).toBeTruthy();
  });
});
