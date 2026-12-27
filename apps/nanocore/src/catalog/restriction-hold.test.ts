import { expect, it } from 'vitest';
import { evaluateSupplyRestrictionHold } from './restriction-hold.js';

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
