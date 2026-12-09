import { describe, expect, it } from 'vitest';

import {
  CHECKPOINT_COLLECTABLE_TURN_STATUSES,
  isCheckpointCollectableTurnStatus,
  isRecoveryRewritableTurnStatus,
  isSealedTurnTerminal,
  isSettledForWaitersTurnStatus,
  RECOVERY_REWRITABLE_TURN_STATUSES,
  SEALED_TURN_TERMINALS,
  SETTLED_FOR_WAITERS_TURN_STATUSES,
  type TurnStatus,
  TurnStatusSchema,
} from '../index.js';

const sealed = {
  pending: false,
  running: false,
  completed: true,
  interrupted: true,
  cancelled: true,
  failed: true,
} satisfies Record<TurnStatus, boolean>;

const cases = [
  ['sealed terminal', SEALED_TURN_TERMINALS, isSealedTurnTerminal, sealed],
  ['settled-for-waiters', SETTLED_FOR_WAITERS_TURN_STATUSES, isSettledForWaitersTurnStatus, sealed],
  [
    'checkpoint-collectable',
    CHECKPOINT_COLLECTABLE_TURN_STATUSES,
    isCheckpointCollectableTurnStatus,
    { ...sealed, interrupted: false },
  ],
  [
    'recovery-rewritable',
    RECOVERY_REWRITABLE_TURN_STATUSES,
    isRecoveryRewritableTurnStatus,
    {
      pending: true,
      running: true,
      completed: false,
      interrupted: false,
      cancelled: false,
      failed: false,
    },
  ],
] as const;

describe('Turn status derived sets', () => {
  it.each(cases)(
    '%s membership matches docs/core/protocol.md Turn Semantics',
    (_name, membership, predicate, expected) => {
      expect(membership).toEqual(expected);
      for (const status of TurnStatusSchema.options)
        expect(predicate(status)).toBe(expected[status]);
    }
  );
});
