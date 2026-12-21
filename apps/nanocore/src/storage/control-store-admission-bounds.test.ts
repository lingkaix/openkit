// openkit-test-platform: posix

import { createHash } from 'node:crypto';
import { symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import type { Worker as NativeWorker } from 'node:worker_threads';
import { Worker } from 'node:worker_threads';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { CONTROL_WORKER_LIMITS } from './control-store-worker-protocol.js';
import { getCoreWriteTestSeams } from './core-write-test-seams.js';
import { workspaceDbPath } from './fs-layout.js';
import {
  nativeRequest,
  poolFixture,
  productPoolFixture,
} from './test-support/control-store-pool.fixture.js';
import { nativeProductScope } from './workspace-file-records.js';

function nativeRequests(path: string): string[] {
  const reader = new Database(path, { readonly: true, fileMustExist: true });
  try {
    reader.pragma('query_only = ON');
    return reader
      .prepare(
        "SELECT request_id FROM idempotency_requests WHERE command_name <> 'core-write.receipt' ORDER BY request_id"
      )
      .pluck()
      .all() as string[];
  } finally {
    reader.close();
  }
}

describe('control store admission bounds', () => {
  // Eight TOTAL pending per physical database/Turn, including preparation.
  it('bounds a physical Turn before preparation while peer Turns and effect admission keep service', async () => {
    const f = await productPoolFixture();
    const database = `workspace:${workspaceDbPath(f.root, f.workspaces[0]!.id)}`;
    const sibling = `workspace:${workspaceDbPath(f.root, f.workspaces[1]!.id)}`;
    const aliasPath = join(f.root, 'publication-alias.sqlite');
    symlinkSync(workspaceDbPath(f.root, f.workspaces[0]!.id), aliasPath);
    const alias = `workspace:${aliasPath}`;
    const opening = {
      database,
      path: workspaceDbPath(f.root, f.workspaces[0]!.id),
      dataRoot: f.root,
      create: false,
      initialize: 'workspace',
      productOwner: { kind: 'workspace', workspaceId: f.workspaces[0]!.id },
    } as const;
    const turn = allocateEntityId('tu');
    let resume!: () => void;
    const held = new Promise<void>((resolve) => {
      resume = resolve;
    });
    let entered!: () => void;
    const preparing = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const prepare = vi.fn(async (input: { id: string }) => {
      if (input.id === 'hot-0') {
        entered();
        await held;
      }
      return f.client.write(database, nativeRequest(input.id));
    });
    const accepted = [f.client.runTurnPublication(opening, [turn], { id: 'hot-0' }, prepare)];
    const settled: Promise<unknown>[] = [Promise.allSettled(accepted)];
    let excess: Promise<unknown> | undefined;
    try {
      await preparing;
      for (let index = 1; index < 8; index += 1)
        accepted.push(
          f.client.runTurnPublication(
            index % 2 ? { ...opening, database: alias, path: aliasPath } : opening,
            [turn],
            { id: `hot-${index}` },
            prepare
          )
        );
      settled.push(Promise.allSettled(accepted));
      const rejectedPrepare = vi.fn(async () => f.client.write(database, nativeRequest('excess')));
      excess = f.client
        .runTurnPublication(
          { ...opening, database: alias, path: aliasPath },
          [turn],
          {},
          rejectedPrepare
        )
        .then(
          () => ({ code: 'unexpected-accept' }),
          (error: unknown) => error
        );
      const disposition = await Promise.race([
        excess,
        nextTurn().then(() => ({ code: 'still-pending' })),
      ]);
      expect.soft(disposition).toMatchObject({ code: 'busy', commit: 'not-committed' });
      expect.soft(rejectedPrepare).not.toHaveBeenCalled();
      expect.soft(prepare).toHaveBeenCalledTimes(1);
      await f.client.runTurnPublication(opening, [allocateEntityId('tu')], { id: 'peer' }, prepare);
      await f.client.runTurnPublication(
        {
          ...opening,
          database: sibling,
          path: workspaceDbPath(f.root, f.workspaces[1]!.id),
          productOwner: { kind: 'workspace', workspaceId: f.workspaces[1]!.id },
        },
        [turn],
        {},
        () => f.client.write(sibling, nativeRequest('sibling'))
      );
      const workspaceId = f.workspaces[0]!.id;
      const call = await f.client.capability(database, {
        kind: 'admit',
        workspaceId,
        now: new Date().toISOString(),
        context: {
          authorityActor: null,
          family: 'knowledge',
          operation: 'knowledge.ask',
          capabilityId: 'knowledge.ask',
          redactionClass: 'metadata-only',
        },
      });
      expect(call).toHaveProperty('context');
      expect(nativeRequests(database.slice('workspace:'.length))).toEqual(['peer']);
      expect(nativeRequests(sibling.slice('workspace:'.length))).toEqual(['sibling']);
    } finally {
      resume();
      await Promise.all(settled);
      await excess;
    }
    await expect(Promise.all(accepted)).resolves.toHaveLength(8);
    expect.soft(nativeRequests(database.slice('workspace:'.length))).not.toContain('excess');
    // Refusal must not install a rejected tail that poisons later valid work.
    await expect(
      f.client
        .runTurnPublication(opening, [turn], { id: 'later' }, prepare)
        .then((outcome) => outcome.results)
    ).resolves.toHaveLength(1);
    expect(nativeRequests(database.slice('workspace:'.length))).toContain('later');
  });

  // Checks distinct affected Turns atomically; a refused tuple cannot consume or poison its free selector.
  it('admits distinct multi-Turn selectors atomically without double charging repeated selectors', async () => {
    const f = await poolFixture(1);
    const database = f.scope(0).database;
    const hot = allocateEntityId('tu'),
      cold = allocateEntityId('tu');
    let resume!: () => void;
    const held = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const hotPrepare = vi.fn(async (id: string) => {
      await held;
      return f.client.write(database, nativeRequest(id));
    });
    const hotWork = Array.from({ length: 8 }, (_, index) =>
      f.client.runTurnPublication(f.scope(0), [hot], `hot-${index}`, hotPrepare)
    );
    const hotSettled = Promise.allSettled(hotWork);
    const rejectedPrepare = vi.fn(async () => {
      throw new Error('A refused tuple must not prepare.');
    });
    const candidate = f.client
      .runTurnPublication(f.scope(0), [cold, hot], {}, rejectedPrepare)
      .then(
        () => ({ code: 'unexpected-accept' }),
        (error: unknown) => error
      );
    const coldPrepare = vi.fn(async (id: string) => {
      await held;
      return f.client.write(database, nativeRequest(id));
    });
    const coldWork = Array.from({ length: 8 }, (_, index) =>
      f.client.runTurnPublication(f.scope(0), [cold, cold], `cold-${index}`, coldPrepare)
    );
    const coldSettled = Promise.allSettled(coldWork);
    const overflowPrepare = vi.fn(async () => f.client.write(database, nativeRequest('overflow')));
    const overflow = f.client.runTurnPublication(f.scope(0), [cold], {}, overflowPrepare).then(
      () => ({ code: 'unexpected-accept' }),
      (error: unknown) => error
    );
    try {
      expect
        .soft(await Promise.race([candidate, nextTurn().then(() => ({ code: 'still-pending' }))]))
        .toMatchObject({ code: 'busy', commit: 'not-committed' });
      expect
        .soft(await Promise.race([overflow, nextTurn().then(() => ({ code: 'still-pending' }))]))
        .toMatchObject({ code: 'busy', commit: 'not-committed' });
      expect.soft(hotPrepare).toHaveBeenCalledTimes(1);
      expect.soft(coldPrepare).toHaveBeenCalledTimes(1);
      expect.soft(rejectedPrepare).not.toHaveBeenCalled();
      expect.soft(overflowPrepare).not.toHaveBeenCalled();
    } finally {
      resume();
      await Promise.all([hotSettled, coldSettled, candidate, overflow]);
    }
    expect((await hotSettled).map((result) => result.status)).toEqual(Array(8).fill('fulfilled'));
    expect((await coldSettled).map((result) => result.status)).toEqual(Array(8).fill('fulfilled'));
    expect(nativeRequests(f.scope(0).path)).toHaveLength(16);
  });

  it('bounds Material binary admission per database before posting and preserves sibling service', async () => {
    const f = await productPoolFixture();
    const materials: { workspaceId: string; materialId: string }[] = [];
    for (let index = 0; index < 5; index += 1) {
      const workspaceId = f.workspaces[0]!.id;
      const { materialId } = (await f.call(workspaceId, 'material.create', {
        requestId: `create-${index}`,
        title: `Material ${index}`,
        kind: 'text',
        sensitivity: 'internal',
      })) as { materialId: string };
      materials.push({ workspaceId, materialId });
    }
    const knowledgeWorkspaceId = f.workspaces[0]!.id;
    const knowledgeDatabase = `workspace:${
      nativeProductScope(f.root, {
        kind: 'workspace',
        workspaceId: knowledgeWorkspaceId,
      }).path
    }`;
    const knowledgeCall = await f.client.capability(knowledgeDatabase, {
      kind: 'admit',
      workspaceId: knowledgeWorkspaceId,
      now: new Date().toISOString(),
      context: {
        authorityActor: null,
        family: 'knowledge',
        operation: 'knowledge.ask',
        capabilityId: 'knowledge.ask',
        redactionClass: 'metadata-only',
      },
    });
    if (!knowledgeCall || typeof knowledgeCall !== 'object' || !('context' in knowledgeCall))
      throw new Error('Native Knowledge admission did not return its original Call.');
    const context = knowledgeCall.context;
    if (!('workspaceId' in context) || context.workspaceId !== knowledgeWorkspaceId)
      throw new Error('Wrong Knowledge Call owner.');
    const finishKnowledge = () =>
      f.client.capability(knowledgeDatabase, {
        kind: 'usage-finish',
        workspaceId: knowledgeWorkspaceId,
        call: { ...knowledgeCall, context },
        finish: {
          status: 'succeeded',
          deliveredKnowledgeAnswer: 'x',
          now: new Date().toISOString(),
        },
      });
    const save = (index: number, content: string) => {
      const { workspaceId, materialId } = materials[index]!;
      return f.call(workspaceId, 'material.revision-save', {
        requestId: `save-${index}`,
        materialId,
        expectedRevisionId: null,
        content,
        contentDigest: `sha256:${createHash('sha256').update(content, 'utf8').digest('hex')}`,
      });
    };
    const post = Worker.prototype.postMessage;
    let admit!: () => void;
    const admitted = new Promise<void>((resolve) => {
      admit = resolve;
    });
    let materialPosts = 0;
    const posted = vi.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (
      this: NativeWorker,
      ...args: Parameters<NativeWorker['postMessage']>
    ) {
      post.apply(this, args);
      if (args[0]?.operation === 'material' && ++materialPosts === 4) admit();
    });
    onTestFinished(() => posted.mockRestore());
    // The accepted per-database binary budget is 64 MiB; four valid 16 MiB saves fill it exactly.
    expect(CONTROL_WORKER_LIMITS.materialPendingBytes).toBe(67_108_864);
    const pause = getCoreWriteTestSeams().pauseWorkerAt('after-deciding-before-commit', {
      databaseKey: knowledgeDatabase,
      operation: 'material',
    });
    onTestFinished(() => pause.disarm());
    const accepted = Array.from({ length: 4 }, (_, index) => save(index, 'a'.repeat(16_777_216)));
    const settled = Promise.allSettled(accepted);
    try {
      await admitted;
      const materialRequests = posted.mock.calls.filter(
        ([request]) => request.operation === 'material'
      );
      expect(materialRequests).toHaveLength(4);
      await pause.reached;
      await expect(save(4, 'x')).rejects.toMatchObject({ code: 'busy', commit: 'not-committed' });
      const capabilityPosts = posted.mock.calls.filter(
        ([request]) => request.operation === 'capability'
      ).length;
      await expect(finishKnowledge()).rejects.toMatchObject({
        code: 'busy',
        commit: 'not-committed',
      });
      expect(
        posted.mock.calls.filter(([request]) => request.operation === 'capability')
      ).toHaveLength(capabilityPosts);
      expect(
        posted.mock.calls.filter(([request]) => request.operation === 'material')
      ).toHaveLength(4);
      const siblingDatabase = `workspace:${workspaceDbPath(f.root, f.workspaces[1]!.id)}`;
      await expect(
        f.client
          .write(siblingDatabase, [{ mode: 'get', sql: 'SELECT 1 AS value', parameters: [] }])
          .then((outcome) => outcome.results)
      ).resolves.toMatchObject([{ mode: 'get', row: { value: 1n } }]);
    } finally {
      pause.release();
      pause.disarm();
      await settled;
    }
    await expect(Promise.all(accepted)).resolves.toHaveLength(4);
    // The fifth request becomes admissible only after the original reservations settle.
    await expect(save(4, 'x')).resolves.toHaveProperty('revisionId');
    await finishKnowledge();
  });
});
