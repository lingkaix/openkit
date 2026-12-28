import { ProductOperationSchema } from '@openkit/config-schema';
import { describe, expect, it } from 'vitest';
import { GoalDelegationProposalSchema } from './goal.js';
import {
  operationHttpPath,
  operationToolName,
  PRODUCT_OPERATION_DEFINITIONS,
} from './operation-definitions.js';

describe('Goal operations (A-WRK-9, A-MED-24)', () => {
  it('publishes the board and completion without a separate Plan authority', () => {
    const ids = Object.keys(PRODUCT_OPERATION_DEFINITIONS).filter((id) => id.startsWith('goal.'));
    expect(ids).toEqual(
      expect.arrayContaining([
        'goal.create',
        'goal.intent.revise',
        'goal.settings.update',
        'goal.pause',
        'goal.resume',
        'goal.conversation.link',
        'goal.change.propose',
        'goal.entry.add',
        'goal.graph',
        'goal.card.create',
        'goal.card.edit',
        'goal.card.cancel',
        'goal.cancel',
        'goal.completion.accept',
        'goal.read',
      ])
    );
    expect(ids.filter((id) => id.startsWith('goal.plan.'))).toEqual([]);
    for (const id of ids) {
      expect(operationHttpPath(id)).toBe(`/api/app/operations/${id}`);
      expect(operationToolName(id)).toBe(id.replaceAll('.', '_'));
    }
  });
});

it.each(['read', 'propose', 'knowledge-candidate'])(
  'rejects the nonnative Goal proposal action %s without aliases',
  (action) => {
    const owner = { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' };
    const input = {
      rootCardId: null,
      scope: {
        subjects: [{ kind: 'agent', id: 'worker' }],
        actions: [action],
        resources: [
          { kind: 'container', container: { owner, kind: 'workspace', id: owner.workspaceId } },
        ],
      },
    };
    expect(ProductOperationSchema.safeParse(action).success).toBe(false);
    for (const registered of ProductOperationSchema.options) {
      expect(
        GoalDelegationProposalSchema.safeParse({
          ...input,
          scope: { ...input.scope, actions: [registered] },
        }).success,
        registered
      ).toBe(true);
    }
    expect(GoalDelegationProposalSchema.safeParse(input).success).toBe(false);
  }
);

it('rejects Policy group selectors in standalone Goal domain proposals (sprint-access 4.2)', () => {
  const owner = { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' };
  const withGroup = {
    rootCardId: null,
    scope: {
      subjects: [{ kind: 'group', id: 'contractors' }],
      actions: ['workspace.read'],
      resources: [
        { kind: 'container', container: { owner, kind: 'workspace', id: owner.workspaceId } },
      ],
    },
  };
  expect(GoalDelegationProposalSchema.safeParse(withGroup).success).toBe(false);
});
