import { randomUUID } from 'node:crypto';
import { allocateEntityId, type Item } from '@openkit/protocol';
import { expect, it } from 'vitest';
import { historySearchOperations } from './history/history-message-search.js';
import { searchHistory } from './history/history-search.js';
import { appendThreadMessage, openThread } from './history/thread-commands.js';
import { connectHistory, workspaceHistory } from './history/work-history.js';
import { createTurn, endTurn } from './history/work-history-writes.js';
import type { AdmittedOperationContext } from './operation-contract.js';
import { CORE_CALLER, type StorageCaller } from './storage/storage-caller.js';
import { createWorkspaceFixture } from './test-support/workspace-fixture.js';

const OWNER = 'usr_00000000-0000-7000-8000-000000000001';
const MEMBER = 'usr_00000000-0000-7000-8000-000000000002';
const APP_SEARCH_BYTE_CAP = 256 * 1024 * 1024;

it('keeps app.search hits and truncated invariant across hidden-row counts at the exact 256 MiB scan cap', async () => {
  const ninthTextLen = 256 * 1024 - 4096;
  const bigTextLen = 32 * 1024 * 1024 - 32 * 1024;
  const bigBody = 'x'.repeat(bigTextLen);
  const ninthBody = 'y'.repeat(ninthTextLen);

  // Measure the exact stored file framing bytes once through the storage owner so all 9 files sum
  // to exactly 256 MiB across every case with zero raw SQL.
  let fileFramingBytes = 0;
  {
    const probeFixture = await createWorkspaceFixture([OWNER]);
    try {
      const ownerCaller: StorageCaller = {
        kind: 'user',
        userId: OWNER,
        isDeploymentAdministrator: false,
        closed: { threadIds: [], restrictedThreadIds: [], workspaceIds: [] },
      };
      const ownerHist = workspaceHistory(
        probeFixture.dataRoot,
        probeFixture.workspaceId,
        ownerCaller
      );
      const threadId = (
        await openThread(ownerHist, {
          actor: { kind: 'user', id: OWNER },
          authentication: null,
          requestId: randomUUID(),
          userId: OWNER,
          visibility: 'workspace',
          name: 'Probe',
        })
      ).id;
      const turnId = allocateEntityId('tu');
      await createTurn(ownerHist, {
        turn: {
          id: turnId,
          owner: ownerHist.owner,
          threadId,
          triggerActor: { kind: 'user', id: OWNER },
          error: null,
          configVersion: null,
          startedAt: null,
          completedAt: null,
          durationMs: null,
        },
        preview: 'probe',
        start: true,
      });
      const at = new Date().toISOString();
      await endTurn({ ...ownerHist, caller: CORE_CALLER }, turnId, {
        outcome: 'completed',
        items: [
          {
            id: allocateEntityId('it'),
            owner: ownerHist.owner,
            threadId,
            turnId,
            status: 'completed',
            type: 'user-message',
            actor: { kind: 'user', id: OWNER },
            text: ninthBody,
            createdAt: at,
            completedAt: at,
          } as Item,
        ],
      });
      const { client, target, request } = await connectHistory(ownerHist);
      const page = await client.read(target, historySearchOperations.ops.messages, {
        ...request,
        query: 'unmatched',
        before: null,
        projection: 'excerpt',
      });
      fileFramingBytes = page.readableBytes - ninthTextLen;
      expect(fileFramingBytes).toBeGreaterThan(0);
      expect(fileFramingBytes).toBeLessThan(2048);
    } finally {
      await probeFixture.close();
    }
  }

  const exactEighthTextLen =
    APP_SEARCH_BYTE_CAP -
    (ninthTextLen + fileFramingBytes) -
    7 * (bigTextLen + fileFramingBytes) -
    fileFramingBytes;
  expect(exactEighthTextLen).toBeGreaterThan(30 * 1024 * 1024);
  expect(exactEighthTextLen).toBeLessThan(32 * 1024 * 1024);
  const eighthBody = 'x'.repeat(exactEighthTextLen);

  const runCase = async (hiddenCount: number) => {
    const fixture = await createWorkspaceFixture([OWNER, MEMBER]);
    try {
      const ownerCaller: StorageCaller = {
        kind: 'user',
        userId: OWNER,
        isDeploymentAdministrator: false,
        closed: { threadIds: [], restrictedThreadIds: [], workspaceIds: [] },
      };
      const memberCaller: StorageCaller = {
        kind: 'user',
        userId: MEMBER,
        isDeploymentAdministrator: false,
        closed: { threadIds: [], restrictedThreadIds: [], workspaceIds: [] },
      };
      const ownerHist = workspaceHistory(fixture.dataRoot, fixture.workspaceId, ownerCaller);
      const mkCmd = () => ({
        actor: { kind: 'user' as const, id: OWNER },
        authentication: null,
        requestId: randomUUID(),
      });
      const sharedThread = (
        await openThread(ownerHist, {
          ...mkCmd(),
          userId: OWNER,
          visibility: 'workspace',
          name: 'Shared log',
        })
      ).id;
      const ownerPrivateThread = (
        await openThread(ownerHist, {
          ...mkCmd(),
          userId: OWNER,
          visibility: 'private',
          name: 'Owner private',
        })
      ).id;

      const appendBatch = async (threadId: string, texts: readonly string[]) => {
        for (let offset = 0; offset < texts.length; offset += 1000) {
          const turnId = allocateEntityId('tu');
          await createTurn(ownerHist, {
            turn: {
              id: turnId,
              owner: ownerHist.owner,
              threadId,
              triggerActor: { kind: 'user', id: OWNER },
              error: null,
              configVersion: null,
              startedAt: null,
              completedAt: null,
              durationMs: null,
            },
            preview: 'batch',
            start: true,
          });
          const at = new Date().toISOString();
          const items: Item[] = texts.slice(offset, offset + 1000).map(
            (text) =>
              ({
                id: allocateEntityId('it'),
                owner: ownerHist.owner,
                threadId,
                turnId,
                status: 'completed',
                type: 'user-message',
                actor: { kind: 'user', id: OWNER },
                text,
                createdAt: at,
                completedAt: at,
              }) as Item
          );
          await endTurn({ ...ownerHist, caller: CORE_CALLER }, turnId, {
            outcome: 'completed',
            items,
          });
        }
      };

      // 1. Oldest row: one shared inline hit.
      await appendThreadMessage(ownerHist, {
        ...mkCmd(),
        threadId: sharedThread,
        text: 'Shared beacon needle signal.',
      });

      // 2. N private rows of OWNER (hidden from MEMBER).
      if (hiddenCount > 0) {
        await appendBatch(
          ownerPrivateThread,
          Array.from({ length: hiddenCount }, (_, i) => `Owner private filler ${i}.`)
        );
      }

      // 3. Newest rows: 9 visible non-matching files summing to exactly 256 MiB
      // (oldest of the 9 is ~256 KiB < 1 MiB page cap, followed by 8 x ~32 MiB - 32 KiB).
      await appendBatch(sharedThread, [ninthBody]);
      for (let i = 0; i < 7; i += 1) {
        await appendBatch(sharedThread, [bigBody]);
      }
      await appendBatch(sharedThread, [eighthBody]);

      const source = searchHistory(fixture.dataRoot);
      const result = await source({
        workspaceId: fixture.workspaceId,
        query: 'beacon needle',
        context: { caller: memberCaller } as AdmittedOperationContext,
      });
      return {
        itemHits: result.items.filter((item) => item.kind === 'item').length,
        truncated: result.truncated,
      };
    } finally {
      await fixture.close();
    }
  };

  const n0 = await runCase(0);
  const nUnder = await runCase(2046);
  const nOver = await runCase(2047);
  expect(nUnder).toEqual(n0);
  expect(nOver).toEqual(n0);
  expect(n0).toEqual({ itemHits: 0, truncated: true });
}, 120_000);
