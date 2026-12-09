import { mkdtempSync, readFileSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { appendWorkObservation } from '../storage/work-observations.js';
import type { BootWalkFault } from '../test-support/b5-boot-recovery.js';
import {
  ACTIVE_TURN_SQL,
  bootDecisionLines,
  CASE_TIMEOUT_MS,
  COMPLETED_AT,
  cleanupB5BootRecovery,
  expectEvidenceUnchanged,
  expectHeld,
  expectListening,
  expectNotHeld,
  expectServed,
  LARGE_BODY,
  largeFiles,
  seedOrphanAssistantTurn,
  seedRoot,
  startServer,
  stopServer,
  TURN_ENTRIES_SQL,
  trackB5Root,
  withSeedStore,
} from '../test-support/b5-boot-recovery.js';
import {
  removeGoal,
  removeWorkObservation,
  seedEndedGoalTask,
  withSeedWorkspaceDb,
  workspaceEvidence,
} from '../test-support/boot-walk-evidence.js';
import { testEntityId } from '../test-support/entity-ids.js';

describe('B5 attributed Boot recovery', () => {
  afterEach(cleanupB5BootRecovery);

  it.each([
    {
      input: 'transcript',
      failure: 'transcript cannot be read',
      cause: 'check=records; stage=assistant-turn-recovery',
    },
    // A retained body file of the second orphan is gone while stopped (P09 missing body). Scope
    // admission already refuses A for it, so no walk reaches A's records.
    {
      input: 'body',
      failure: 'body file is missing',
      cause: 'check=records; stage=scope-admission',
    },
    // A retained observation of the second orphan is gone while stopped (N2), a sequence gap in
    // otherwise valid rows. Scope admission does not read observations; the reap owner refuses it.
    {
      input: 'observation',
      failure: 'observation history has a gap',
      cause: 'check=records; stage=assistant-turn-recovery',
    },
    // The second orphan's Thread is a Goal card Task whose Goal row is gone while stopped. No
    // earlier reader resolves a Task link's Goal; the Task owner refuses it inside the terminal.
    {
      input: 'goal',
      failure: 'is a Task whose Goal is gone',
      cause: 'check=records; stage=assistant-turn-recovery',
    },
  ] as const)(
    'proves every Assistant orphan before the first interruption and holds A unchanged when its second orphan $failure',
    async ({ input, cause }) => {
      const root = await seedRoot(['Healthy', `Second ${input} unavailable`]);
      const [healthy, held] = root.workspaceIds as [string, string];
      const orphans = await withSeedStore(root, async (store) => {
        const seeded: (Awaited<ReturnType<typeof seedOrphanAssistantTurn>> & {
          bodyItemId: string;
        })[] = [];
        for (const id of root.workspaceIds)
          for (let index = 0; index < 2; index++) {
            const orphan = await seedOrphanAssistantTurn(store, root, id);
            const bodyItemId = testEntityId('it', `it_b5_large_${id.slice(-12)}_${index}`);
            // Each orphan streamed a body above the inline limit, retained as a digest file.
            await store.createItem({
              id: bodyItemId,
              owner: { kind: 'workspace', workspaceId: id },
              threadId: orphan.threadId,
              turnId: orphan.turnId,
              type: 'assistant-message',
              text: LARGE_BODY,
              status: 'completed',
              createdAt: COMPLETED_AT,
              completedAt: COMPLETED_AT,
            });
            seeded.push({ ...orphan, bodyItemId });
          }
        return seeded;
      });
      const heldRoot = join(root.dataRoot, 'workspaces', held);
      // A's preexisting body files; a refused attempt may neither remove them nor add its own.
      expect(largeFiles(heldRoot).length).toBeGreaterThanOrEqual(2);
      let fault: BootWalkFault | undefined;
      let repair = () => {};
      if (input === 'transcript')
        // A's first orphan transcript reads; the second orphan's transcript then cannot be read.
        fault = {
          workspaceId: held,
          fail: TURN_ENTRIES_SQL,
          within: 'readWorkspaceTurnEvents',
          after: 1,
          times: 1,
          label: 'assistant-second-transcript',
        };
      else {
        // The walk proves A's orphans in its own Thread order; the later one loses its body file.
        const order = await withSeedStore(root, (store) =>
          store.listThreads(held).map((thread) => thread.id)
        );
        const second = orphans
          .slice(2)
          .sort((a, b) => order.indexOf(a.threadId) - order.indexOf(b.threadId))[1]!;
        if (input === 'body') {
          const bodies = largeFiles(heldRoot).filter((path) =>
            readFileSync(join(heldRoot, path), 'utf8').includes(second.bodyItemId)
          );
          expect(bodies).toHaveLength(1);
          const aside = mkdtempSync(join(tmpdir(), 'openkit-b5-body-'));
          trackB5Root(aside);
          renameSync(join(heldRoot, bodies[0]!), join(aside, 'body'));
          repair = () => renameSync(join(aside, 'body'), join(heldRoot, bodies[0]!));
        } else if (input === 'goal') {
          // An ended Goal links the second orphan's Thread as its card's Task.
          const goalThreadId = await withSeedStore(
            root,
            async (store) => (await store.createThread(held, 'Goal coordination')).id
          );
          const goalId = seedEndedGoalTask(root.dataRoot, held, {
            taskThreadId: second.threadId,
            goalThreadId,
            userId: root.actor.id,
          });
          repair = removeGoal(root.dataRoot, held, goalId);
        } else {
          // The second orphan's runtime recorded three observations through their native owner.
          await withSeedStore(root, () =>
            withSeedWorkspaceDb(root.dataRoot, held, async (db) => {
              for (let sequence = 1; sequence <= 3; sequence++)
                await appendWorkObservation(db, {
                  threadId: second.threadId,
                  turnId: second.turnId,
                  bodies: [],
                  observation: {
                    id: `obs_b5_${sequence}`,
                    type: 'runtime.observed',
                    ts: COMPLETED_AT,
                    obs: 'worker-shim',
                    payload: {
                      observationId: `obs_b5_${sequence}`,
                      sourceRef: 'source_b5',
                      sourceSequence: sequence,
                      observedAt: COMPLETED_AT,
                      fact: { kind: 'origin', runtimeOriginRef: 'origin_b5', phase: 'started' },
                      content: { state: 'not-applicable' },
                    },
                  },
                });
            })
          );
          repair = removeWorkObservation(root.dataRoot, held, second.turnId, 2);
        }
      }
      // A's file-backed bodies before Boot; a refused attempt neither removes one nor adds its own.
      const bodies = largeFiles(heldRoot).sort();
      const original = workspaceEvidence(root.dataRoot, held);

      const server = await startServer(root, fault);
      if (fault) expect(server.output()).toContain(`[boot-walk-fault] hit ${fault.label}`);
      await expectHeld(server, held, cause);
      await expectServed(server, [healthy], held);
      await stopServer(server);
      if (input === 'observation')
        expect(bootDecisionLines(server)).toContain('native observation sequence gap');
      if (input === 'goal')
        expect(bootDecisionLines(server)).toContain(
          'Task terminal fact requires its linked Goal owner'
        );
      // The first orphan was not interrupted ahead of the second orphan's refused proof.
      expectEvidenceUnchanged(root.dataRoot, held, original);
      expect(largeFiles(heldRoot).sort()).toEqual(bodies);

      const repeated = await startServer(root, fault);
      await expectHeld(repeated, held, cause);
      await stopServer(repeated);
      expectEvidenceUnchanged(root.dataRoot, held, original);

      repair();
      const corrected = await startServer(root);
      await expectNotHeld(corrected, held);
      await expectServed(corrected, root.workspaceIds, null);
      await stopServer(corrected);
      await withSeedStore(root, (store) => {
        for (const orphan of orphans)
          expect(store.getTurnById(orphan.turnId)).toMatchObject({
            status: 'interrupted',
            error: { code: 'recovery_required' },
          });
      });
    },
    CASE_TIMEOUT_MS
  );

  it(
    'leaves every Assistant Turn of a held Workspace running when a later Thread is unreadable after a valid one',
    async () => {
      const root = await seedRoot(['Two conversations', 'Healthy']);
      const [held, healthy] = root.workspaceIds as [string, string];
      const orphans = await withSeedStore(root, async (store) => [
        await seedOrphanAssistantTurn(store, root, held),
        await seedOrphanAssistantTurn(store, root, held),
        await seedOrphanAssistantTurn(store, root, healthy),
      ]);
      // The first Thread's navigation read succeeds; the second Thread's read fails.
      const fault: BootWalkFault = {
        workspaceId: held,
        fail: ACTIVE_TURN_SQL,
        within: 'recoverWorkspaceAssistantTurns',
        after: 1,
        label: 'assistant-later-thread',
      };
      const original = workspaceEvidence(root.dataRoot, held);

      const server = await startServer(root, fault);
      expect(server.output()).toContain(`[boot-walk-fault] hit ${fault.label}`);
      expectListening(server);
      await expectHeld(server, held, 'check=records; stage=assistant-turn-recovery');
      await expectServed(server, [healthy], held);
      await stopServer(server);
      expectEvidenceUnchanged(root.dataRoot, held, original);
      await withSeedStore(root, (store) => {
        expect(
          orphans.slice(0, 2).map((orphan) => store.getTurnById(orphan.turnId).status)
        ).toEqual(['running', 'running']);
        expect(store.getTurnById(orphans[2]!.turnId)).toMatchObject({ status: 'interrupted' });
      });
    },
    CASE_TIMEOUT_MS
  );
});
