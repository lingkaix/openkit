import { drizzle } from 'drizzle-orm/better-sqlite3';
import {
  assertAdmittedNanoHostReady,
  readTestEvidence,
} from '../../test-support/admitted-nanohost.js';
import type { CoreDb } from '../db.js';
import { harnessHandles, harnessInstanceRecords } from '../schema/nanohost-harness-runtime.js';

/** Reads admitted Harness session/turn counts and open handle count from the Native database. */
export async function readThreadDrainHarnessCounts(coreDb: CoreDb): Promise<{
  readonly harness:
    | { readonly openSessionCount: number; readonly activeTurnCount: number }
    | undefined;
  readonly bindings: number;
}> {
  await assertAdmittedNanoHostReady(coreDb);
  return readTestEvidence(coreDb, (sqlite) => {
    const native = drizzle(sqlite);
    const harness = native.select().from(harnessInstanceRecords).get();
    return {
      harness: harness
        ? {
            openSessionCount: harness.openSessionCount,
            activeTurnCount: harness.activeTurnCount,
          }
        : undefined,
      bindings: native.select().from(harnessHandles).all().length,
    };
  });
}
