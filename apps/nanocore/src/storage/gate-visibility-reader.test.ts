import { randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  answerGate,
  createGate,
  getGate,
  listGates,
  readGateLineage,
  respondGate,
  withdrawGate,
} from '../history/gate.js';
import { workspaceHistory } from '../history/work-history.js';
import { createThread, createTurn } from '../history/work-history-writes.js';
import { CORE_CALLER, type StorageCaller } from './storage-caller.js';
import { createStorageFixture, type StorageFixture } from './test-support/storage-fixture.js';
import { workspaceTarget } from './workspace-target.js';

const OWNER_ID = 'usr_00000000-0000-7000-8000-000000000201';
const ADMIN_ID = 'usr_00000000-0000-7000-8000-000000000202';
const ADMIN_AUTH = {
  isDeploymentAdministrator: true,
  policyPermits: true,
  policyVersionId: 'pol_v1',
};
const OWNER_AUTH = {
  isDeploymentAdministrator: false,
  policyPermits: true,
  policyVersionId: 'pol_v1',
};

describe('Gate visibility follows loaded reader closed lists', () => {
  let fixture: StorageFixture;

  beforeEach(() => {
    fixture = createStorageFixture([OWNER_ID, ADMIN_ID]);
  });

  afterEach(() => {
    fixture.close();
  });

  async function seedPair(isSecret = false) {
    const { dataRoot, workspaceId } = fixture;
    const owner = { kind: 'workspace' as const, workspaceId };
    const history = workspaceHistory(dataRoot, workspaceId, CORE_CALLER);
    const target = await workspaceTarget(dataRoot, workspaceId, { access: 'write' });
    const now = new Date().toISOString();
    const openThreadId = allocateEntityId('th');
    const restrictedThreadId = allocateEntityId('th');
    const childThreadId = allocateEntityId('th');
    for (const [id, parentThreadId] of [
      [openThreadId, null],
      [restrictedThreadId, null],
      [childThreadId, restrictedThreadId],
    ] as const) {
      await createThread(history, {
        id,
        owner,
        name: `Thread ${id}`,
        preview: `Thread ${id}`,
        status: 'active',
        entryPath: 'conversation',
        visibility: 'workspace',
        ...(parentThreadId ? { parentThreadId } : {}),
        createdAt: now,
        updatedAt: now,
      });
    }
    const openTurnId = allocateEntityId('tu');
    const restrictedTurnId = allocateEntityId('tu');
    const childTurnId = allocateEntityId('tu');
    for (const [turnId, threadId] of [
      [openTurnId, openThreadId],
      [restrictedTurnId, restrictedThreadId],
      [childTurnId, childThreadId],
    ] as const) {
      await createTurn(history, {
        turn: {
          id: turnId,
          threadId,
          owner,
          triggerActor: { kind: 'user', id: OWNER_ID },
          error: null,
          configVersion: null,
          startedAt: now,
          completedAt: null,
          durationMs: null,
        },
        preview: 'Work',
        start: true,
      });
    }
    const openApprovalId = allocateEntityId('ar');
    const restrictedApprovalId = allocateEntityId('ar');
    const restrictedQuestionId = `pr_${randomUUID()}`;
    await createGate(dataRoot, target, {
      requestId: openApprovalId,
      workspaceId,
      threadId: openThreadId,
      raisingTurnId: openTurnId,
      requestItemId: allocateEntityId('it'),
      kind: 'approval',
      requesterKind: 'person',
      responsibleUserId: OWNER_ID,
      expectedGeneration: 1,
      expectedTurnRevision: 2,
      policyVersionId: 'pol_v1',
      approval: { kind: 'permission', title: 'Open approval', description: 'Open thread.' },
    });
    await createGate(dataRoot, target, {
      requestId: restrictedApprovalId,
      workspaceId,
      threadId: restrictedThreadId,
      raisingTurnId: restrictedTurnId,
      requestItemId: allocateEntityId('it'),
      kind: 'approval',
      requesterKind: 'person',
      responsibleUserId: OWNER_ID,
      expectedGeneration: 1,
      expectedTurnRevision: 2,
      policyVersionId: 'pol_v1',
      approval: {
        kind: 'permission',
        title: 'Restricted approval',
        description: 'Restricted thread.',
      },
    });
    await createGate(dataRoot, target, {
      requestId: restrictedQuestionId,
      workspaceId,
      threadId: childThreadId,
      raisingTurnId: childTurnId,
      requestItemId: allocateEntityId('it'),
      kind: 'user-input',
      requesterKind: 'person',
      responsibleUserId: OWNER_ID,
      expectedGeneration: 1,
      expectedTurnRevision: 2,
      policyVersionId: 'pol_v1',
      questions: [
        {
          id: 'q1',
          header: 'Choice',
          question: 'Which way?',
          options: null,
          isOther: false,
          isSecret,
        },
      ],
    });
    return {
      dataRoot,
      workspaceId,
      target,
      openThreadId,
      restrictedThreadId,
      childThreadId,
      openTurnId,
      restrictedTurnId,
      childTurnId,
      openApprovalId,
      restrictedApprovalId,
      restrictedQuestionId,
    };
  }

  async function pendingQuestion(isSecret = false) {
    const s = await seedPair(isSecret);
    const reader: StorageCaller = {
      kind: 'user',
      userId: OWNER_ID,
      isDeploymentAdministrator: false,
      closed: { threadIds: [], restrictedThreadIds: [s.restrictedThreadId], workspaceIds: [] },
    };
    const caller = { reader, actorId: OWNER_ID, actorAuthority: OWNER_AUTH };
    const id = s.restrictedQuestionId;
    const lineage = await readGateLineage(s.dataRoot, s.target, id, caller);
    const expectedTurnRevision = lineage?.parentTurnRevision;
    if (!expectedTurnRevision) throw new Error('Expected a question on a waiting Turn.');
    return {
      read: () => getGate(s.dataRoot, s.target, id, caller),
      listed: async () =>
        (await listGates(s.dataRoot, s.target, s.workspaceId, caller, { state: 'pending' })).find(
          (row) => row.requestId === id
        ),
      withdraw: () =>
        withdrawGate(s.dataRoot, s.target, {
          ...caller,
          pendingRequestId: id,
          workspaceId: s.workspaceId,
          threadId: s.childThreadId,
          requestId: randomUUID(),
          expectedUpdatedAt: lineage.updatedAt,
          expectedGeneration: 1,
          expectedTurnRevision,
        }),
      answer: () =>
        answerGate(s.dataRoot, s.target, {
          ...caller,
          userInputRequestId: id,
          workspaceId: s.workspaceId,
          threadId: s.childThreadId,
          answers: { q1: ['East'] },
          requestId: randomUUID(),
          expectedUpdatedAt: lineage.updatedAt,
          expectedGeneration: 1,
          expectedTurnRevision,
        }),
    };
  }

  it('keeps a contradictory question inspectable and refuses an answer without consuming it', async () => {
    const question = await pendingQuestion();
    const before = await question.read();
    expect(before?.questions).toHaveLength(1);
    const field = before?.questions?.[0] as { question: string };
    for (const damaged of [[{ ...field, question: 'Something else?' }], [field, field]]) {
      fixture.workspace
        .prepare('UPDATE pending_requests SET questions_json = ? WHERE request_id = ?')
        .run(JSON.stringify(damaged), before?.requestId); // write-time-exception: damage-class setup contradicts the completed question Item
      await expect(question.answer()).rejects.toMatchObject({
        status: 409,
        code: 'recovery_required',
      });
      await expect(question.withdraw()).rejects.toMatchObject({
        status: 409,
        code: 'recovery_required',
      });
      expect(await question.listed()).toMatchObject({ questions: null });
      expect(await question.read()).toMatchObject({
        state: 'pending',
        questions: damaged,
        updatedAt: before?.updatedAt,
        answerMap: null,
      });
    }
  });

  it('preserves the recorded answer when the request still says pending', async () => {
    const question = await pendingQuestion();
    const first = { q1: ['West'] };
    fixture.workspace
      .prepare('UPDATE pending_requests SET answer_map_json = ? WHERE request_id = ?')
      .run(JSON.stringify(first), (await question.read())?.requestId); // write-time-exception: damage-class setup leaves an answer in a pending row
    await expect(question.answer()).rejects.toMatchObject({
      status: 409,
      code: 'recovery_required',
    });
    expect(await question.read()).toMatchObject({ state: 'pending', answerMap: first });
    expect(await question.listed()).toMatchObject({ questions: null, answerMap: null });
    fixture.workspace
      .prepare('UPDATE pending_requests SET answer_map_json = ? WHERE request_id = ?')
      .run('{', (await question.read())?.requestId); // write-time-exception: damage-class setup truncates a stored answer
    expect(await question.listed()).toMatchObject({ questions: null, answerMap: null });
    await expect(question.answer()).rejects.toMatchObject({
      status: 409,
      code: 'recovery_required',
    });
    await expect(question.withdraw()).rejects.toMatchObject({
      status: 409,
      code: 'recovery_required',
    });
  });

  it('keeps a secret question visible without accepting its answer', async () => {
    const question = await pendingQuestion(true);
    await expect(question.answer()).rejects.toMatchObject({
      status: 400,
      code: 'secret_input_not_supported',
    });
    expect(await question.read()).toMatchObject({
      state: 'pending',
      questions: [{ isSecret: true }],
      answerMap: null,
    });
    expect((await question.withdraw()).record).toMatchObject({
      state: 'ended',
      ending: 'withdrawn',
    });
  });

  it('hides restricted and child-of-restricted Gates from list/get/lineage and refuses respond/answer/withdraw for an unpermitted administrator', async () => {
    const s = await seedPair();
    const closedAdminReader: StorageCaller = {
      kind: 'user',
      userId: ADMIN_ID,
      isDeploymentAdministrator: true,
      closed: {
        threadIds: [s.restrictedThreadId],
        restrictedThreadIds: [s.restrictedThreadId],
        workspaceIds: [],
      },
    };
    const closedAdminCaller = {
      actorId: ADMIN_ID,
      actorAuthority: ADMIN_AUTH,
      reader: closedAdminReader,
    };

    const listed = await listGates(s.dataRoot, s.target, s.workspaceId, closedAdminCaller, {
      state: 'pending',
    });
    expect(listed.map((g) => g.requestId)).toEqual([s.openApprovalId]);
    expect(
      await getGate(s.dataRoot, s.target, s.restrictedApprovalId, closedAdminCaller)
    ).toBeNull();
    expect(
      await getGate(s.dataRoot, s.target, s.restrictedQuestionId, closedAdminCaller)
    ).toBeNull();
    expect(
      await readGateLineage(s.dataRoot, s.target, s.restrictedApprovalId, closedAdminCaller)
    ).toBeNull();
    expect(
      await readGateLineage(s.dataRoot, s.target, s.restrictedQuestionId, closedAdminCaller)
    ).toBeNull();

    const ownerReader: StorageCaller = {
      kind: 'user',
      userId: OWNER_ID,
      isDeploymentAdministrator: false,
      closed: {
        threadIds: [],
        restrictedThreadIds: [s.restrictedThreadId],
        workspaceIds: [],
      },
    };
    const restrictedApproval = (await readGateLineage(
      s.dataRoot,
      s.target,
      s.restrictedApprovalId,
      {
        actorId: OWNER_ID,
        actorAuthority: OWNER_AUTH,
        reader: ownerReader,
      }
    ))!;
    const restrictedQuestion = (await readGateLineage(
      s.dataRoot,
      s.target,
      s.restrictedQuestionId,
      {
        actorId: OWNER_ID,
        actorAuthority: OWNER_AUTH,
        reader: ownerReader,
      }
    ))!;

    await expect(
      respondGate(s.dataRoot, s.target, {
        reader: closedAdminReader,
        approvalRequestId: s.restrictedApprovalId,
        workspaceId: s.workspaceId,
        threadId: s.restrictedThreadId,
        turnId: s.restrictedTurnId,
        decision: 'granted',
        actorId: ADMIN_ID,
        actorAuthority: ADMIN_AUTH,
        requestId: randomUUID(),
        expectedUpdatedAt: restrictedApproval.updatedAt,
        expectedGeneration: 1,
        expectedTurnRevision: restrictedApproval.parentTurnRevision!,
      })
    ).rejects.toMatchObject({ status: 403, code: 'workspace_access_denied' });

    await expect(
      answerGate(s.dataRoot, s.target, {
        reader: closedAdminReader,
        userInputRequestId: s.restrictedQuestionId,
        workspaceId: s.workspaceId,
        threadId: s.childThreadId,
        answers: { q1: ['East'] },
        actorId: ADMIN_ID,
        actorAuthority: ADMIN_AUTH,
        requestId: randomUUID(),
        expectedUpdatedAt: restrictedQuestion.updatedAt,
        expectedGeneration: 1,
        expectedTurnRevision: restrictedQuestion.parentTurnRevision!,
      })
    ).rejects.toMatchObject({ status: 403, code: 'workspace_access_denied' });

    await expect(
      withdrawGate(s.dataRoot, s.target, {
        reader: closedAdminReader,
        pendingRequestId: s.restrictedApprovalId,
        workspaceId: s.workspaceId,
        threadId: s.restrictedThreadId,
        actorId: ADMIN_ID,
        actorAuthority: ADMIN_AUTH,
        requestId: randomUUID(),
        expectedUpdatedAt: restrictedApproval.updatedAt,
        expectedGeneration: 1,
        expectedTurnRevision: restrictedApproval.parentTurnRevision!,
      })
    ).rejects.toMatchObject({ status: 403, code: 'workspace_access_denied' });

    // Positive control: a permitted administrator (not in closed.threadIds) sees and answers all three.
    const openAdminReader: StorageCaller = {
      kind: 'user',
      userId: ADMIN_ID,
      isDeploymentAdministrator: true,
      closed: {
        threadIds: [],
        restrictedThreadIds: [s.restrictedThreadId],
        workspaceIds: [],
      },
    };
    const openAdminCaller = {
      actorId: ADMIN_ID,
      actorAuthority: ADMIN_AUTH,
      reader: openAdminReader,
    };
    const allListed = await listGates(s.dataRoot, s.target, s.workspaceId, openAdminCaller, {
      state: 'pending',
    });
    expect(allListed.map((g) => g.requestId).sort()).toEqual(
      [s.openApprovalId, s.restrictedApprovalId, s.restrictedQuestionId].sort()
    );
    const answerRequestId = randomUUID();
    const answered = await answerGate(s.dataRoot, s.target, {
      reader: openAdminReader,
      userInputRequestId: s.restrictedQuestionId,
      workspaceId: s.workspaceId,
      threadId: s.childThreadId,
      answers: { q1: ['East'] },
      actorId: ADMIN_ID,
      actorAuthority: ADMIN_AUTH,
      requestId: answerRequestId,
      expectedUpdatedAt: restrictedQuestion.updatedAt,
      expectedGeneration: 1,
      expectedTurnRevision: restrictedQuestion.parentTurnRevision!,
    });
    expect(answered.record).toMatchObject({
      state: 'resolved',
      resolution: 'answered',
      decidingActorId: ADMIN_ID,
    });

    // Replay is also refused once the Thread closes to this caller.
    await expect(
      answerGate(s.dataRoot, s.target, {
        reader: closedAdminReader,
        userInputRequestId: s.restrictedQuestionId,
        workspaceId: s.workspaceId,
        threadId: s.childThreadId,
        answers: { q1: ['East'] },
        actorId: ADMIN_ID,
        actorAuthority: ADMIN_AUTH,
        requestId: answerRequestId,
        expectedUpdatedAt: restrictedQuestion.updatedAt,
        expectedGeneration: 1,
        expectedTurnRevision: restrictedQuestion.parentTurnRevision!,
      })
    ).rejects.toMatchObject({ status: 403, code: 'workspace_access_denied' });

    // Workspace closed in Policy hides every Gate in the Workspace.
    const closedWorkspaceReader: StorageCaller = {
      kind: 'user',
      userId: ADMIN_ID,
      isDeploymentAdministrator: true,
      closed: {
        threadIds: [],
        restrictedThreadIds: [],
        workspaceIds: [s.workspaceId],
      },
    };
    expect(
      await listGates(s.dataRoot, s.target, s.workspaceId, {
        actorId: ADMIN_ID,
        actorAuthority: ADMIN_AUTH,
        reader: closedWorkspaceReader,
      })
    ).toEqual([]);

    // Mismatched reader userId or CORE_CALLER is refused.
    await expect(
      listGates(s.dataRoot, s.target, s.workspaceId, {
        actorId: ADMIN_ID,
        actorAuthority: ADMIN_AUTH,
        reader: CORE_CALLER,
      })
    ).rejects.toMatchObject({ status: 403, code: 'workspace_access_denied' });
    await expect(
      listGates(s.dataRoot, s.target, s.workspaceId, {
        actorId: ADMIN_ID,
        actorAuthority: ADMIN_AUTH,
        reader: ownerReader,
      })
    ).rejects.toMatchObject({ status: 403, code: 'workspace_access_denied' });
  });
});
