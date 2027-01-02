import { describe, expect, it } from 'vitest';
import {
  type CredentialHoldersInspection,
  reconcileEmergencyHolders,
} from './credential-holders.js';

const TURN = {
  threadId: 'th_00000000-0000-7000-8000-000000000001',
  turnId: 'tu_00000000-0000-7000-8000-000000000001',
};
const TURN_KEY = `${TURN.threadId}\0${TURN.turnId}`;
const LAUNCH_ID = 'launch_00000000-0000-7000-8000-000000000001';

function inspection(options: {
  readonly visible?: boolean;
  readonly hidden?: boolean;
  readonly complete?: boolean;
}): CredentialHoldersInspection {
  const visible = options.visible ?? false;
  const hidden = options.hidden ?? false;
  const complete = options.complete ?? true;
  const launches = new Set<string>([LAUNCH_ID]);
  return {
    grantIds: new Set(),
    withValueLaunchIds: new Set(visible || hidden ? [LAUNCH_ID] : []),
    openWithValueLaunchIds: new Set(visible || hidden ? [LAUNCH_ID] : []),
    openSandboxesReadable: true,
    openSandboxWorkspaceIds: new Set(['ws_00000000-0000-7000-8000-000000000001']),
    mediatedLaunchIds: new Set(),
    withValuePrograms: new Map(),
    withValue: {
      turns: visible ? [TURN] : [],
      hiddenCount: hidden ? 1 : 0,
      complete,
    },
    mediated: { turns: [], hiddenCount: 0, complete: true },
    withValueTurnLaunches: visible
      ? new Map([[TURN_KEY, { turn: TURN, launchIds: launches }]])
      : new Map(),
    hiddenWithValueLaunches: hidden ? new Map([[TURN_KEY, launches]]) : new Map(),
    hiddenWithValueKeys: hidden ? new Set([TURN_KEY]) : new Set(),
    gatewayExposure: false,
    missingSession: false,
    unread: [],
  };
}

describe('reconcileEmergencyHolders visibility transitions (A-VLT-13)', () => {
  const unproved = new Map<string, 'proved' | 'unproved'>([[LAUNCH_ID, 'unproved']]);
  const opts = { stopUnavailable: false, stopWishMarkIncomplete: false };

  it('does not count an open Turn moving from visible to hidden as stopped', () => {
    const result = reconcileEmergencyHolders(
      inspection({ visible: true }),
      inspection({ hidden: true }),
      unproved,
      opts
    );
    expect(result.stoppedTurns).toEqual({ turns: [], hiddenCount: 0, complete: true });
    expect(result.stillMayHave).toEqual({ turns: [], hiddenCount: 1, complete: true });
  });

  it('does not count an open Turn moving from hidden to visible as stopped', () => {
    const result = reconcileEmergencyHolders(
      inspection({ hidden: true }),
      inspection({ visible: true }),
      unproved,
      opts
    );
    expect(result.stoppedTurns).toEqual({ turns: [], hiddenCount: 0, complete: true });
    expect(result.stillMayHave).toEqual({ turns: [TURN], hiddenCount: 0, complete: true });
  });

  it('does not count an open Turn as stopped when its post-wait visibility check fails', () => {
    const result = reconcileEmergencyHolders(
      inspection({ visible: true }),
      inspection({ hidden: true, complete: false }),
      unproved,
      opts
    );
    expect(result.stoppedTurns).toEqual({ turns: [], hiddenCount: 0, complete: false });
    expect(result.stillMayHave).toEqual({ turns: [], hiddenCount: 1, complete: false });
  });

  it('counts a Turn as stopped only when absent from both groups after proof or a complete reading', () => {
    const proved = new Map<string, 'proved' | 'unproved'>([[LAUNCH_ID, 'proved']]);
    const unread = new Map<string, 'proved' | 'unproved'>();
    const reconcile = (complete: boolean, outcomes: typeof proved) =>
      reconcileEmergencyHolders(
        inspection({ visible: true }),
        inspection({ complete }),
        outcomes,
        opts
      );
    // Either a complete reading or a proved stop is enough. Each report says when it is not complete.
    for (const [complete, outcomes] of [
      [true, proved],
      [true, unread],
      [false, proved],
    ] as const)
      expect(reconcile(complete, outcomes)).toEqual({
        stoppedTurns: { turns: [TURN], hiddenCount: 0, complete },
        stillMayHave: { turns: [], hiddenCount: 0, complete },
      });
    expect(reconcile(false, unread)).toEqual({
      stoppedTurns: { turns: [], hiddenCount: 0, complete: false },
      stillMayHave: { turns: [TURN], hiddenCount: 0, complete: false },
    });
  });
});
