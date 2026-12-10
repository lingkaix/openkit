import type { FsStore } from '../lib/store.js';

/** P06: publishes an ordered Pending decision through the existing FULL Workspace writer. */
export type HistoryPort = Pick<
  FsStore,
  'withPendingPlanBodies' | 'pendingServiceTurnGroups' | 'publishPendingPlan'
>;
