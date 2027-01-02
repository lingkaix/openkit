import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { allocateEntityId, type Item } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { withUploadedFile } from '../files/artifacts.js';
import { FileStorageAdmission } from '../files/file-admission.js';
import { goalOperations } from '../goals/goal-commands.js';
import { goalTaskOperations } from '../goals/goal-task-operations.js';
import { goalWakeOperations } from '../goals/goal-wake-operations.js';
import { readProjectedGoalTaskContext } from '../goals/index.js';
import { artifactReferenceItemId } from '../history/artifact-reference-id.js';
import { workerInputId } from '../history/core-run-turns.js';
import { openThread } from '../history/thread-commands.js';
import { workspaceHistory } from '../history/work-history.js';
import { endTurn, recordTurn } from '../history/work-history-writes.js';
import {
  commitArtifactVersion,
  importArtifact,
  outputArtifact,
} from '../history/workspace-artifacts.js';
import { contentMount } from './content-body.js';
import { getCoreStorageClient } from './core-write-entry.js';
import { CORE_CALLER, EMPTY_CLOSED_THREADS } from './storage-caller.js';
import {
  createStorageFixture,
  type StorageFixture,
  seedFixtureUsers,
} from './test-support/storage-fixture.js';
import { workspaceTarget } from './workspace-target.js';

const USER_ID = 'usr_00000000-0000-7000-8000-000000000201';
const WORKER_AGENT_ID = 'agent_codex_host';
const REVIEWER_AGENT_ID = 'agent_claude_reviewer';

/** How a verdict names the Item that it judged. */
const citationOf = (item: Item) => ({
  itemId: item.id,
  digest: `sha256:${sha256CanonicalJson(item)}`,
});

const digestOf = (bytes: string) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

describe('Finding 11: Artifact inputs must match the cited delivery and verdict', () => {
  let fixture: StorageFixture;

  beforeEach(() => {
    fixture = createStorageFixture([USER_ID]);
    seedFixtureUsers(fixture);
  });

  afterEach(() => {
    fixture.close();
  });

  /** A file that a person brings. No Turn produced it. */
  async function createArtifactVersion(bytes: string, title: string) {
    const { dataRoot, workspaceId } = fixture;
    const caller = {
      kind: 'user' as const,
      userId: USER_ID,
      isDeploymentAdministrator: false,
      closed: EMPTY_CLOSED_THREADS,
    };
    const history = workspaceHistory(dataRoot, workspaceId, caller);
    const contentDigest = digestOf(bytes);
    const requestId = randomUUID();
    const { artifactId, artifactVersion } = await withUploadedFile(
      {
        dataRoot,
        workspaceId,
        admission: new FileStorageAdmission(dataRoot, () => 0n),
        source: Readable.from([Buffer.from(bytes)]),
        byteLength: Buffer.byteLength(bytes),
        contentDigest,
      },
      (payloadPath) =>
        importArtifact(history, {
          actor: { kind: 'user', id: USER_ID },
          requestId,
          title,
          mediaType: 'text/plain',
          byteLength: Buffer.byteLength(bytes),
          contentDigest,
          payloadPath,
        })
    );
    return {
      artifactId,
      version: artifactVersion,
      contentDigest,
      lastMutationRequestId: requestId,
    };
  }

  async function setupGoalWithWorker(agentIds: readonly string[]) {
    const { dataRoot, workspaceId } = fixture;
    const client = getCoreStorageClient(dataRoot);
    const target = await workspaceTarget(dataRoot, workspaceId, { access: 'write' });
    const caller = {
      kind: 'user' as const,
      userId: USER_ID,
      isDeploymentAdministrator: false,
      closed: EMPTY_CLOSED_THREADS,
    };
    const actor = { kind: 'session' as const, userId: USER_ID };
    const owner = { kind: 'workspace' as const, workspaceId };
    const contentRoot = contentMount(dataRoot, owner).root;

    const { value: created } = await client.write(target, goalOperations.ops['goal.create'], {
      workspaceId,
      caller,
      actor,
      operation: 'goal.create',
      requestId: randomUUID(),
      intent: 'Verify delivered Artifact provenance',
      delegation: {
        rootCardId: null,
        scope: {
          subjects: agentIds.map((id) => ({ kind: 'agent' as const, id })),
          actions: ['turn.run' as const],
          resources: [
            {
              kind: 'container' as const,
              container: { kind: 'workspace' as const, id: workspaceId, owner },
            },
          ],
        },
      },
    });
    const goal = created.goal!;
    const address = { workspaceId, threadId: goal.threadId, goalId: goal.goalId, caller };

    const { value: withSource } = await client.write(
      target,
      goalOperations.ops['goal.card.create'],
      {
        ...address,
        actor,
        operation: 'goal.card.create',
        requestId: randomUUID(),
        contentRoot,
        description: 'Produce verified specification',
        disposition: 'selected',
      }
    );
    const sourceCard = withSource.cards[0]!;

    const { value: coordinatorTurnId } = await client.write(target, goalWakeOperations.ops.wake, {
      owner,
      caller: CORE_CALLER,
      goalId: goal.goalId,
      contentRoot,
      captureCoverage: { scope: 'server', value: 'off' },
    });
    expect(coordinatorTurnId).not.toBeNull();

    return {
      client,
      target,
      caller,
      actor,
      owner,
      contentRoot,
      goal,
      address,
      sourceCard,
      coordinatorTurnId: coordinatorTurnId!,
    };
  }

  /** One Worker Turn that shows the files of a person and hands in its own file and answer. */
  async function dispatchAndDeliver(
    env: Awaited<ReturnType<typeof setupGoalWithWorker>>,
    {
      file = 'delivered-v1-content',
      answer = 'Delivered specification Artifact v1.',
      attached = [],
    }: {
      readonly file?: string | null;
      readonly answer?: string | null;
      readonly attached?: readonly Awaited<ReturnType<typeof createArtifactVersion>>[];
    } = {}
  ) {
    const { client, target, caller, owner, contentRoot, goal, sourceCard, coordinatorTurnId } = env;
    const { value: task } = await client.write(target, goalTaskOperations.ops.dispatch, {
      workspaceId: owner.workspaceId,
      caller,
      goalId: goal.goalId,
      cardId: sourceCard.cardId,
      cardRevision: sourceCard.revision,
      intentRevision: goal.intentRevision,
      threadId: goal.threadId,
      coordinatorTurnId,
      taskThreadId: null,
      agentId: WORKER_AGENT_ID,
      role: 'worker',
      deliveryItemId: null,
      cadenceTickAt: null,
      text: 'Produce the specification Artifact.',
      requestId: randomUUID(),
      contentRoot,
      name: 'Worker task',
      facts: {
        text: 'Produce the specification Artifact.',
        agentId: WORKER_AGENT_ID,
        agentProfileId: null,
        configVersion: null,
        captureCoverage: { scope: 'server', value: 'off' },
      },
      hasRoom: true,
    });

    const coreHistory = workspaceHistory(fixture.dataRoot, owner.workspaceId, CORE_CALLER);
    const now = new Date().toISOString();
    const place = { owner, threadId: task.threadId, turnId: task.turnId };
    const attachedItems = attached.map(
      ({ artifactId, version, lastMutationRequestId }): Item => ({
        ...place,
        id: artifactReferenceItemId(artifactId, task.turnId),
        type: 'artifact-reference',
        status: 'completed',
        artifactId,
        artifactVersion: version,
        lastMutationRequestId,
        title: 'Attached by a person',
        summary: null,
        createdAt: now,
        completedAt: now,
      })
    );
    await recordTurn(coreHistory, task.turnId, { start: true, items: attachedItems });
    const delivered =
      file === null
        ? null
        : await outputArtifact(coreHistory, {
            turnId: task.turnId,
            requestId: randomUUID(),
            artifactId: allocateEntityId('ar'),
            kind: 'report',
            title: 'Delivered spec',
            content: { format: 'json', body: JSON.stringify(file) },
          });
    const answerItem: Item | null =
      answer === null
        ? null
        : {
            ...place,
            id: allocateEntityId('it'),
            type: 'assistant-message',
            status: 'completed',
            text: answer,
            createdAt: now,
            completedAt: now,
          };
    if (answerItem) await recordTurn(coreHistory, task.turnId, { items: [answerItem] });
    await endTurn(coreHistory, task.turnId, { outcome: 'completed' });

    const view = await client.read(target, goalOperations.ops.read, env.address);
    const delivery = view.tasks
      .find((t) => t.threadId === task.threadId)
      ?.turns.find((t) => t.turnId === task.turnId)?.delivery;
    // The Turn also shows files, but what it cites is its final answer.
    if (answerItem) expect(delivery).toMatchObject(citationOf(answerItem));
    return { task, delivered, delivery, attachedItems, answerItem };
  }

  /** The usual delivery: one file and one answer. */
  async function deliverSpec(env: Awaited<ReturnType<typeof setupGoalWithWorker>>, file: string) {
    const { task, delivered, answerItem } = await dispatchAndDeliver(env, { file });
    if (!delivered || !answerItem) throw new Error('The Turn handed in nothing.');
    const { itemId: finalItemId, digest: finalDigest } = citationOf(answerItem);
    return {
      delivered,
      inputItemId: workerInputId(task.turnId),
      referenceItemId: artifactReferenceItemId(delivered.id, task.turnId),
      finalItemId,
      finalDigest,
    };
  }

  it('refuses attributing an unrelated Artifact or non-final/unaccepted Item to a delivery, while allowing exact accepted deliveries and standalone Artifacts', async () => {
    const env = await setupGoalWithWorker([WORKER_AGENT_ID, REVIEWER_AGENT_ID]);
    const { client, target, actor, address, contentRoot, sourceCard } = env;

    const unrelated = await createArtifactVersion('unrelated-secret-spec', 'Unrelated artifact');

    const { delivered, inputItemId, referenceItemId, finalItemId, finalDigest } = await deliverSpec(
      env,
      'delivered-v1-content'
    );

    // Reviewer's exact example: naming a Worker Turn's input Item as sourceDeliveryItemId
    // with a valid version and digest of an unrelated readable Artifact must be refused.
    await expect(
      client.write(target, goalOperations.ops['goal.card.create'], {
        ...address,
        actor,
        operation: 'goal.card.create',
        requestId: randomUUID(),
        contentRoot,
        description: 'Spoofed via worker input item',
        disposition: 'selected',
        upstreamInputs: [
          {
            kind: 'artifact',
            sourceCardId: sourceCard.cardId,
            sourceDeliveryItemId: inputItemId,
            artifactId: unrelated.artifactId,
            artifactVersion: unrelated.version,
            digest: unrelated.contentDigest,
          },
        ],
      })
    ).rejects.toMatchObject({ code: 'goal_evidence_unavailable' });

    // An unaccepted final delivery (even with the real delivered Artifact) must be refused on a card pin.
    await expect(
      client.write(target, goalOperations.ops['goal.card.create'], {
        ...address,
        actor,
        operation: 'goal.card.create',
        requestId: randomUUID(),
        contentRoot,
        description: 'Unaccepted delivery pin',
        disposition: 'selected',
        upstreamInputs: [
          {
            kind: 'artifact',
            sourceCardId: sourceCard.cardId,
            sourceDeliveryItemId: finalItemId,
            artifactId: delivered.id,
            artifactVersion: delivered.version,
            digest: delivered.contentDigest,
          },
        ],
      })
    ).rejects.toMatchObject({ code: 'goal_evidence_unavailable' });

    // A reviewer Task reviewing this exact unaccepted delivery must still be allowed to dispatch and read context.
    const { value: reviewerTask } = await client.write(target, goalTaskOperations.ops.dispatch, {
      workspaceId: address.workspaceId,
      caller: address.caller,
      goalId: address.goalId,
      cardId: sourceCard.cardId,
      cardRevision: sourceCard.revision,
      intentRevision: env.goal.intentRevision,
      threadId: address.threadId,
      coordinatorTurnId: env.coordinatorTurnId,
      taskThreadId: null,
      agentId: REVIEWER_AGENT_ID,
      role: 'reviewer',
      deliveryItemId: finalItemId,
      cadenceTickAt: null,
      text: 'Review the delivered Artifact.',
      requestId: randomUUID(),
      contentRoot,
      name: 'Reviewer task',
      facts: {
        text: 'Review the delivered Artifact.',
        agentId: REVIEWER_AGENT_ID,
        agentProfileId: null,
        configVersion: null,
        captureCoverage: { scope: 'server', value: 'off' },
      },
      hasRoom: true,
    });
    const reviewerContext = await readProjectedGoalTaskContext(
      fixture.dataRoot,
      {
        workspaceId: address.workspaceId,
        threadId: reviewerTask.threadId,
        turnId: reviewerTask.turnId,
      },
      { caller: address.caller }
    );
    expect(reviewerContext?.upstreamInputs).toContainEqual(
      expect.objectContaining({
        kind: 'artifact',
        sourceCardId: sourceCard.cardId,
        sourceDeliveryItemId: finalItemId,
        artifactId: delivered.id,
        artifactVersion: delivered.version,
        readable: true,
        exists: true,
        digestMatches: true,
      })
    );

    // Accept the delivery via the public review entry command.
    await client.write(target, goalOperations.ops['goal.entry.add'], {
      ...address,
      actor,
      operation: 'goal.entry.add',
      requestId: randomUUID(),
      contentRoot,
      entry: {
        kind: 'review',
        goalId: address.goalId,
        cardId: sourceCard.cardId,
        cardRevision: sourceCard.revision,
        outcome: 'accept',
        category: null,
        deliveryItemId: finalItemId,
        deliveryDigest: finalDigest,
        body: 'Accepted delivered specification.',
      },
    });

    // Even after acceptance, attributing an unrelated Artifact to the accepted final delivery must be refused.
    await expect(
      client.write(target, goalOperations.ops['goal.card.create'], {
        ...address,
        actor,
        operation: 'goal.card.create',
        requestId: randomUUID(),
        contentRoot,
        description: 'Unrelated artifact on accepted delivery',
        disposition: 'selected',
        upstreamInputs: [
          {
            kind: 'artifact',
            sourceCardId: sourceCard.cardId,
            sourceDeliveryItemId: finalItemId,
            artifactId: unrelated.artifactId,
            artifactVersion: unrelated.version,
            digest: unrelated.contentDigest,
          },
        ],
      })
    ).rejects.toMatchObject({ code: 'goal_evidence_unavailable' });

    // Citing the non-final artifact-reference Item instead of the final delivery Item must be refused.
    await expect(
      client.write(target, goalOperations.ops['goal.card.create'], {
        ...address,
        actor,
        operation: 'goal.card.create',
        requestId: randomUUID(),
        contentRoot,
        description: 'Non-final item on accepted delivery',
        disposition: 'selected',
        upstreamInputs: [
          {
            kind: 'artifact',
            sourceCardId: sourceCard.cardId,
            sourceDeliveryItemId: referenceItemId,
            artifactId: delivered.id,
            artifactVersion: delivered.version,
            digest: delivered.contentDigest,
          },
        ],
      })
    ).rejects.toMatchObject({ code: 'goal_evidence_unavailable' });

    // Commit v2 of the same Artifact; citing v2 against the delivery that only contained v1 must be refused.
    const userHistory = workspaceHistory(fixture.dataRoot, address.workspaceId, address.caller);
    const { id: notesThreadId } = await openThread(userHistory, {
      actor: { kind: 'user', id: USER_ID },
      authentication: null,
      userId: USER_ID,
      visibility: 'workspace',
      requestId: randomUUID(),
      name: 'Artifact revision thread',
    });
    const v2 = await commitArtifactVersion(userHistory, {
      actor: { kind: 'user', id: USER_ID },
      requestId: randomUUID(),
      artifactId: delivered.id,
      expectedArtifactVersion: delivered.version,
      threadId: notesThreadId,
      title: 'Delivered spec',
      summary: null,
      content: { format: 'text', body: 'delivered-v2-content' },
    });
    await expect(
      client.write(target, goalOperations.ops['goal.card.create'], {
        ...address,
        actor,
        operation: 'goal.card.create',
        requestId: randomUUID(),
        contentRoot,
        description: 'Wrong version on accepted delivery',
        disposition: 'selected',
        upstreamInputs: [
          {
            kind: 'artifact',
            sourceCardId: sourceCard.cardId,
            sourceDeliveryItemId: finalItemId,
            artifactId: delivered.id,
            artifactVersion: v2.artifact.version,
            digest: v2.artifact.contentDigest,
          },
        ],
      })
    ).rejects.toMatchObject({ code: 'goal_evidence_unavailable' });

    // Citing the exact accepted final delivery Item and exact delivered Artifact version succeeds,
    // and standalone Artifact inputs (both source fields null) remain allowed.
    const exactAcceptedPin = {
      kind: 'artifact' as const,
      sourceCardId: sourceCard.cardId,
      sourceDeliveryItemId: finalItemId,
      artifactId: delivered.id,
      artifactVersion: delivered.version,
      digest: delivered.contentDigest,
    };
    const standalonePin = {
      kind: 'artifact' as const,
      sourceCardId: null,
      sourceDeliveryItemId: null,
      artifactId: unrelated.artifactId,
      artifactVersion: unrelated.version,
      digest: unrelated.contentDigest,
    };
    const { value: createdDownstream } = await client.write(
      target,
      goalOperations.ops['goal.card.create'],
      {
        ...address,
        actor,
        operation: 'goal.card.create',
        requestId: randomUUID(),
        contentRoot,
        description: 'Valid accepted and standalone artifacts',
        disposition: 'selected',
        upstreamInputs: [exactAcceptedPin, standalonePin],
      }
    );
    const downstream = createdDownstream.cards.find(
      (c) => c.description === 'Valid accepted and standalone artifacts'
    )!;
    expect(downstream.upstreamInputs).toEqual([exactAcceptedPin, standalonePin]);

    // Historical acceptance stays valid even after the source card is later edited.
    await client.write(target, goalOperations.ops['goal.card.edit'], {
      ...address,
      actor,
      operation: 'goal.card.edit',
      requestId: randomUUID(),
      contentRoot,
      cardId: sourceCard.cardId,
      expectedRevision: sourceCard.revision,
      description: 'Produce verified specification (revised)',
    });
    const afterEdit = await client.read(target, goalOperations.ops.read, address);
    const downstreamAfterEdit = afterEdit.cards.find((c) => c.cardId === downstream.cardId)!;
    expect(downstreamAfterEdit.upstreamInputs).toEqual([exactAcceptedPin, standalonePin]);
  });

  it('refuses citing a returned (request-changes) delivery', async () => {
    const env = await setupGoalWithWorker([WORKER_AGENT_ID]);
    const { client, target, actor, address, contentRoot, sourceCard } = env;
    const { delivered, finalItemId, finalDigest } = await deliverSpec(env, 'returned-v1-content');

    await client.write(target, goalOperations.ops['goal.entry.add'], {
      ...address,
      actor,
      operation: 'goal.entry.add',
      requestId: randomUUID(),
      contentRoot,
      entry: {
        kind: 'review',
        goalId: address.goalId,
        cardId: sourceCard.cardId,
        cardRevision: sourceCard.revision,
        outcome: 'request-changes',
        category: null,
        deliveryItemId: finalItemId,
        deliveryDigest: finalDigest,
        body: 'Needs revision before acceptance.',
      },
    });

    await expect(
      client.write(target, goalOperations.ops['goal.card.create'], {
        ...address,
        actor,
        operation: 'goal.card.create',
        requestId: randomUUID(),
        contentRoot,
        description: 'Returned delivery pin',
        disposition: 'selected',
        upstreamInputs: [
          {
            kind: 'artifact',
            sourceCardId: sourceCard.cardId,
            sourceDeliveryItemId: finalItemId,
            artifactId: delivered.id,
            artifactVersion: delivered.version,
            digest: delivered.contentDigest,
          },
        ],
      })
    ).rejects.toMatchObject({ code: 'goal_evidence_unavailable' });
  });

  it.each([
    ['beside the file of its Worker', {}],
    ['as the only thing that its Turn showed', { file: null, answer: null }],
  ])(
    'a card that was accepted with an attached file keeps its acceptance, but the file is no result (%s)',
    async (_where, handedIn) => {
      const env = await setupGoalWithWorker([WORKER_AGENT_ID]);
      const { client, target, actor, owner, address, contentRoot, sourceCard } = env;
      const attached = await createArtifactVersion('notes of a person', 'Attached notes');
      const { task, delivered, delivery, attachedItems, answerItem } = await dispatchAndDeliver(
        env,
        {
          ...handedIn,
          attached: [attached],
        }
      );
      const nameOf = (artifactId: string, artifactVersion: number, digest: string) => ({
        artifactId,
        artifactVersion,
        digest,
      });
      const notes = nameOf(attached.artifactId, attached.version, attached.contentDigest);
      const results = delivered
        ? [nameOf(delivered.id, delivered.version, delivered.contentDigest)]
        : [];
      expect(delivery?.resultRefs ?? []).toEqual(results);
      // A Turn that only shows the file of a person handed in nothing that anyone can judge.
      if (!delivered) expect(delivery).toBeUndefined();

      // Before the rule, a verdict named the attached file as a result, and judged it when the Turn
      // had no answer.
      const judged = citationOf(answerItem ?? attachedItems[0]!);
      const verdictId = allocateEntityId('it');
      const at = new Date().toISOString();
      await recordTurn(
        workspaceHistory(fixture.dataRoot, owner.workspaceId, CORE_CALLER),
        env.coordinatorTurnId,
        {
          items: [
            {
              ...{ id: verdictId, owner, turnId: env.coordinatorTurnId },
              ...{ threadId: address.threadId, type: 'status', ingress: 'core' },
              ...{ status: 'completed', level: 'info', title: 'Goal review' },
              summary: 'Accepted.',
              goalEntry: {
                ...{ kind: 'review', goalId: address.goalId, cardId: sourceCard.cardId },
                ...{ cardRevision: sourceCard.revision, outcome: 'accept', category: null },
                requirementRevision: sourceCard.requirementRevision,
                changeRevision: env.goal.changeRevision,
                deliveryItemId: judged.itemId,
                deliveryDigest: judged.digest,
                artifactRefs: [notes, ...results],
                author: { kind: 'user', id: USER_ID },
                body: 'Accepted.',
              },
              ...{ createdAt: at, completedAt: at },
            },
          ],
        }
      );

      const view = await client.read(target, goalOperations.ops.read, address);
      expect(view.board?.cardStates[sourceCard.cardId]?.status).toBe('done');
      expect(view.cards[0]?.acceptedDelivery).toMatchObject({
        itemId: judged.itemId,
        turnId: task.turnId,
        resultRefs: results,
        acceptedBy: { kind: 'user', id: USER_ID },
        acceptedAt: at,
      });
      // A card that somebody gave this file as an input of the accepted card keeps that input.
      const pin = {
        ...{ kind: 'artifact' as const, sourceCardId: sourceCard.cardId },
        ...{ sourceDeliveryItemId: judged.itemId, ...notes },
      };
      const { value } = await client.write(target, goalOperations.ops['goal.card.create'], {
        ...{ ...address, actor, contentRoot, requestId: randomUUID() },
        ...{ operation: 'goal.card.create', description: 'Read the notes', upstreamInputs: [pin] },
        disposition: 'selected',
      });
      expect(
        value.cards.find(({ description }) => description === 'Read the notes')?.upstreamInputs
      ).toEqual([pin]);
    }
  );
});
