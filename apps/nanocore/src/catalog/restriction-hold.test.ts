import { expect, it } from 'vitest';
import { evaluateSupplyRestrictionHold, mcpRestrictionHold } from './restriction-hold.js';

const source = {
  sourceKind: 'connector',
  sourceScope: { kind: 'server' },
  sourceId: 'orders',
} as const;
const restriction = { statementId: 'rule', workspaceId: 'w', effect: 'prohibit' } as const;
const read = { id: 'submit', effect: 'read' } as const;

it('does not treat another Workspace’s read binding as previous supply after a gap', () => {
  const result = evaluateSupplyRestrictionHold({
    ...source,
    affectedWorkspaceIds: ['w', 'x'],
    previousWorkspaceIds: ['x'],
    previousActions: [read],
    nextActions: [read],
    keptHistoricalActions: [{ id: 'submit', effect: 'write' }, read],
    restrictions: ['w', 'x'].map((workspaceId) => ({
      ...restriction,
      workspaceId,
      resourceKind: 'workspace',
      workspaceOperation: 'action.execute',
    })),
  });
  expect(result.affectedRestrictions.map((r) => [r.workspaceId, r.holdsSelection])).toEqual([
    ['w', true],
  ]);
});

it('reports a new neighbour without holding it when the restricted member stays present', () => {
  const result = evaluateSupplyRestrictionHold({
    ...source,
    affectedWorkspaceIds: ['w'],
    previousActions: [read],
    nextActions: [read, { id: 'lookup', effect: 'read' }],
    keptHistoricalActions: [read],
    restrictions: [{ ...restriction, ...source, resourceKind: 'action', memberName: 'submit' }],
  });
  expect(result.held).toBe(false);
  expect(result.affectedRestrictions).toMatchObject([
    { actionId: 'submit', holdsSelection: false, detail: expect.stringContaining('lookup') },
  ]);
});

const binding = {
  enabled: true,
  entryId: 'notes',
  allowedTools: ['lookup'],
  credentialBindings: [],
  packageDataKey: 'notes',
  revision: 1,
  pinnedSchemaSnapshotId: null,
  schemaPolicy: 'tracking' as const,
  timeoutMs: 1000,
};
const personRead = {
  ...binding,
  personActions: {
    credentialBindings: [],
    tools: [
      {
        name: 'lookup',
        effect: 'read' as const,
        definition: { name: 'lookup', inputSchema: { type: 'object' } },
      },
    ],
  },
};

it('an existing Worker tool does not establish previous person supply under a different catalog', () => {
  const rule = {
    ...restriction,
    resourceKind: 'action' as const,
    sourceKind: 'mcp' as const,
    sourceId: 'notes',
    sourceScope: { kind: 'workspace' as const, workspaceId: 'w' },
    memberName: 'lookup',
  };
  expect(mcpRestrictionHold({ kind: 'server' }, 'notes', binding, personRead, [rule]).held).toBe(
    true
  );
});

it('a disabled MCP binding cannot prove the last class after a gap', () => {
  const rule = {
    ...restriction,
    resourceKind: 'workspace' as const,
    workspaceOperation: 'action.execute' as const,
  };
  expect(
    mcpRestrictionHold({ kind: 'server' }, 'notes', { ...binding, enabled: false }, personRead, [
      rule,
    ]).held
  ).toBe(true);
  expect(mcpRestrictionHold({ kind: 'server' }, 'notes', personRead, personRead, [rule]).held).toBe(
    false
  );
});
