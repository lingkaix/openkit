import { describe, expect, it } from 'vitest';
import { KnowledgeRetrievalResponseSchema } from './models/knowledge-records.js';
import {
  AdministratorCleanupItemSchema,
  ApplyKnowledgeSchemaRequestSchema,
  ArtifactReviewViewSchema,
  AuthorizedWorkspaceSummarySchema,
  CandidateSetRecordReaderSchema,
  CandidateSetRecordSchema,
  ConsumeOpenKitBootstrapTokenRequestSchema,
  CorrectMaterialRangeRequestSchema,
  CreateAutomationRequestSchema,
  CreateOpenKitAccessTokenRequestSchema,
  CreateWorkspaceInvitationRequestSchema,
  CreateWorkspaceMaterialRequestSchema,
  DeleteWorkspaceRequestSchema,
  DisableUserResponseSchema,
  EvidenceBundleRecordSchema,
  GENERATIVE_UI_NATIVE_CATALOG_ID,
  GENERATIVE_UI_PROTOCOL_VERSION,
  GenerativePresentationSchema,
  GoalCardSchema,
  GoalRecordSchema,
  GoalTaskLinkSchema,
  HumanDisplayNameInputLimitSchema,
  HumanEmailInputLimitSchema,
  InjectionVisibilitySchema,
  JudgementRecordReaderSchema,
  JudgementRecordSchema,
  KnowledgeManagerDraftedProposalSchema,
  KnowledgeProposalReviewSchema,
  KnowledgeRetrievalTraceReaderSchema,
  KnowledgeRetrievalTraceSchema,
  KnowledgeSchemaReviewReportSchema,
  KnowledgeSourceSchema,
  LightAppAdmittedSchemaSchema,
  LightAppRecordSchema,
  LightAppSchemaInputSchema,
  MaterializedWorkspaceRootSchema,
  OpenKitAccessTokenScopeSchema,
  ProductRetrievalTraceReaderSchema,
  ProductRetrievalTraceSchema,
  RetrieveKnowledgeRequestSchema,
  RetryInterruptedWorkerCheckpointResponseSchema,
  RuntimeEvidenceRecordSchema,
  ServerEvidenceBundleRecordSchema,
  StagedWorkspaceReviewReaderSchema,
  StagedWorkspaceReviewSchema,
  SubmitArtifactReviewDecisionRequestSchema,
  UpdateAutomationRequestSchema,
  VaultCredentialExposureClassSchema,
  validKnowledgeProposalShape,
  WorkerOutputManifestReaderSchema,
  WorkerOutputManifestSchema,
  WorkspaceAccessRecoveryStateSchema,
  WorkspaceApplyPlanSchema,
  WorkspaceApplyResultReaderSchema,
  WorkspaceApplyResultSchema,
  WorkspaceBackupIdSchema,
  WorkspaceChangeSetReaderSchema,
  WorkspaceChangeSetSchema,
  WorkspaceDeletionPhaseSchema,
  WorkspaceInputSnapshotReaderSchema,
  WorkspaceInputSnapshotSchema,
  WorkspaceInvitationSchema,
  WorkspaceMaterializationRecordReaderSchema,
  WorkspaceMaterializationRecordSchema,
  WorkspaceMemberSchema,
  WorkspaceQuarantineRecordSchema,
  WorkspaceReconciliationRecordReaderSchema,
  WorkspaceReconciliationRecordSchema,
  WorkspaceRecoveryDecisionSchema,
  WorkspaceRestoreKnowledgeSchemaChangeSchema,
  WorkspaceRetirementResponseSchema,
  WorkspaceSnapshotReportSchema,
  WorkspaceSyncReviewPatchPayloadSchema,
  workspaceSyncReviewPatchBytes,
} from './retained.js';

const ts = '2026-07-05T00:00:00.000Z';
const wsId = 'ws_00000000-0000-7000-8000-000000000001';
const usrId = 'usr_00000000-0000-7000-8000-000000000002';
const invId = 'inv_00000000-0000-7000-8000-000000000003';
const backupId = 'wsbak_00000000-0000-7000-8000-000000000004';

describe('@openkit/protocol/retained U08 cohort', () => {
  it('enforces writer strictness and reader additive-field stripping across workspace-sync codecs', () => {
    const inputSnapshot = {
      id: 'snap-1',
      workspaceId: wsId,
      resourceId: 'res-1',
      resourceKind: 'git_repository' as const,
      strategy: 'git' as const,
      pathScope: ['src/index.ts'],
      writableRoots: ['src'],
      ignoredPaths: ['dist'],
      generatedFiles: [{ id: 'gen-1', target: 'src/gen.ts' }],
      base: { commit: 'abc123', contentDigest: null },
      backend: { kind: 'docker' as const, label: 'docker', capabilitySummary: ['git'] },
      createdAt: ts,
    };
    expect(WorkspaceInputSnapshotSchema.parse(inputSnapshot)).toEqual(inputSnapshot);
    expect(
      WorkspaceInputSnapshotSchema.safeParse({ ...inputSnapshot, unknownExtra: true }).success
    ).toBe(false);
    expect(
      WorkspaceInputSnapshotReaderSchema.parse({
        ...inputSnapshot,
        unknownExtra: true,
        base: { ...inputSnapshot.base, futureField: 1 },
      })
    ).toEqual(inputSnapshot);
    expect(
      WorkspaceInputSnapshotSchema.safeParse({ ...inputSnapshot, pathScope: ['../escape'] }).success
    ).toBe(false);

    const materialization = {
      id: 'mat-1',
      inputSnapshotId: 'snap-1',
      workspaceId: wsId,
      backendKind: 'docker' as const,
      packageSnapshotId: 'pkg-1',
      workerSessionId: 'sess-1',
      strategy: 'git' as const,
      materializedRootRef: 'ref-1',
      base: { commit: 'abc123', contentDigest: null },
      policyDigest: 'sha256:abc',
      readinessEvidence: [{ kind: 'check', ref: 'ok' }],
      createdAt: ts,
    };
    expect(WorkspaceMaterializationRecordSchema.parse(materialization)).toEqual(materialization);
    expect(
      WorkspaceMaterializationRecordReaderSchema.parse({ ...materialization, additive: 'drop' })
    ).toEqual(materialization);

    const manifest = {
      id: 'm-1',
      workspaceId: wsId,
      materializationRecordId: 'mat-1',
      inputSnapshotId: 'snap-1',
      workerSessionId: 'sess-1',
      backendKind: 'docker' as const,
      strategy: 'git' as const,
      changedPaths: [{ path: 'src/a.ts', status: 'modified' as const }],
      artifactIds: [],
      logRefs: [],
      testOutputRefs: [],
      ignoredOutputs: [],
      evidenceRefs: [],
      collectedAt: ts,
    };
    expect(WorkerOutputManifestSchema.parse(manifest).changedPaths[0]?.binary).toBe(false);
    expect(
      WorkerOutputManifestReaderSchema.parse({ ...manifest, futureFlag: true }).changedPaths[0]
        ?.binary
    ).toBe(false);

    const changeSet = {
      id: 'cs-1',
      materializationRecordId: 'mat-1',
      inputSnapshotId: 'snap-1',
      workspaceId: wsId,
      resourceId: 'res-1',
      strategy: 'git' as const,
      base: { commit: 'a', contentDigest: null },
      head: { commit: 'b', contentDigest: null },
      changedPaths: [{ path: 'src/a.ts', status: 'modified' as const, binary: false }],
      patch: null,
      bundle: null,
      artifactIds: [],
      evidenceRefs: [],
      redaction: { status: 'no-sensitive-content-found' as const, notes: [] },
      createdAt: ts,
    };
    expect(WorkspaceChangeSetSchema.parse(changeSet)).toEqual(changeSet);
    expect(WorkspaceChangeSetReaderSchema.parse({ ...changeSet, extra: 1 })).toEqual(changeSet);

    const review = {
      id: 'rev-1',
      changeSetId: 'cs-1',
      workspaceId: wsId,
      status: 'pending' as const,
      staging: { strategy: 'git_worktree' as const, ref: 'wt-1' },
      diffSummary: { filesChanged: 1, additions: 2, deletions: 0 },
      riskSummary: 'low',
      validation: [{ command: 'test', status: 'passed' as const, ref: null }],
      actionCenterRowId: 'ac-1',
      createdAt: ts,
      updatedAt: ts,
    };
    expect(StagedWorkspaceReviewSchema.parse(review)).toEqual(review);
    expect(StagedWorkspaceReviewReaderSchema.parse({ ...review, extra: 1 })).toEqual(review);

    const applyPlan = {
      id: 'plan-1',
      workspaceId: wsId,
      reviewId: 'rev-1',
      changeSetId: 'cs-1',
      strategy: 'git' as const,
      approvalState: 'approved' as const,
      plannedWrites: ['src/a.ts'],
      baselineChecks: [],
      pathConflicts: [],
      binaryRisks: [],
      permissionChanges: [],
      policyChecks: [],
      createdAt: ts,
    };
    expect(WorkspaceApplyPlanSchema.parse(applyPlan)).toEqual(applyPlan);

    const applyResult = {
      id: 'res-1',
      workspaceId: wsId,
      reviewId: 'rev-1',
      changeSetId: 'cs-1',
      status: 'applied' as const,
      appliedPaths: ['src/a.ts'],
      skippedPaths: [],
      conflictRecords: [],
      verification: [],
      commitIds: ['c1'],
      appliedAt: ts,
    };
    expect(WorkspaceApplyResultSchema.parse(applyResult)).toEqual(applyResult);
    expect(WorkspaceApplyResultReaderSchema.parse({ ...applyResult, extra: 1 })).toEqual(
      applyResult
    );

    const recon = {
      id: 'rec-1',
      workspaceId: wsId,
      triggerReason: 'restart' as const,
      affectedRecordIds: [],
      backendHandleSummary: {},
      backendReachability: { status: 'reachable' as const, checkedAt: ts, detail: null },
      collectedOutputManifestIds: [],
      evidenceBundleIds: [],
      stateBefore: 'running',
      stateAfter: 'recovered' as const,
      quarantineRefs: [],
      requiredHumanDecision: null,
      retentionDecision: 'retain-backend' as const,
      startedAt: ts,
      finishedAt: ts,
    };
    expect(WorkspaceReconciliationRecordSchema.parse(recon)).toEqual(recon);
    expect(WorkspaceReconciliationRecordReaderSchema.parse({ ...recon, extra: 1 })).toEqual(recon);

    const quarantine = {
      id: 'q-1',
      workspaceId: wsId,
      lifecycleRecordIds: ['l-1'],
      failureKind: 'digest_mismatch' as const,
      storageRef: 'quarantine/1',
      retentionClass: 'restricted-evidence' as const,
      requiredHumanDecision: null,
      resolution: 'pending' as const,
      createdAt: ts,
      updatedAt: ts,
      resolvedAt: null,
    };
    expect(WorkspaceQuarantineRecordSchema.parse(quarantine)).toEqual(quarantine);
    expect(WorkspaceRecoveryDecisionSchema.parse('quarantine')).toBe('quarantine');

    const raw = Buffer.from([1, 2, 255]);
    const patch = {
      mediaType: 'text/x-diff' as const,
      text: raw.toString('base64'),
      encoding: 'base64' as const,
      digest: 'sha256:abc',
      bytes: raw.length,
    };
    expect(WorkspaceSyncReviewPatchPayloadSchema.parse(patch)).toEqual(patch);
    expect(Buffer.from(workspaceSyncReviewPatchBytes(patch))).toEqual(raw);
    expect(
      WorkspaceSyncReviewPatchPayloadSchema.safeParse({ ...patch, text: 'Zh==' }).success
    ).toBe(false);

    expect(
      MaterializedWorkspaceRootSchema.parse({
        id: 'root-1',
        sourceKind: 'host-dir',
        sourcePath: '/repo',
        workerPath: '/workspace',
        access: 'read-write',
      }).sourceKind
    ).toBe('host-dir');
    expect(WorkspaceBackupIdSchema.parse(backupId)).toBe(backupId);
    expect(
      WorkspaceSnapshotReportSchema.parse({
        command: 'inspect',
        disposition: 'verified',
        workspaceId: wsId,
        droppedSourceMemberIds: [],
        restrictedRecovery: false,
        nextAction: 'none',
      }).disposition
    ).toBe('verified');
    expect(
      WorkspaceRestoreKnowledgeSchemaChangeSchema.parse({
        status: 'changed',
        restoredSchemaVersion: 'openkit-scope-knowledge-schema-v2',
        restoredSchemaDigest: `sha256:${'a'.repeat(64)}`,
        replacedSchemaVersion: 'openkit-scope-knowledge-schema-v2',
        replacedSchemaDigest: `sha256:${'b'.repeat(64)}`,
      }).status
    ).toBe('changed');
    expect(
      WorkspaceRestoreKnowledgeSchemaChangeSchema.safeParse({
        status: 'changed',
        restoredSchemaVersion: 'openkit-scope-knowledge-schema-v2',
        restoredSchemaDigest: `sha256:${'a'.repeat(64)}`,
        replacedSchemaVersion: null,
        replacedSchemaDigest: null,
        schemaText: 'must-not-be-stored',
      }).success
    ).toBe(false);
  });

  it('validates runtime-evidence, workspace-membership, and access-scope retained codecs strictly', () => {
    const runtimeEvidence = {
      id: 're-1',
      workspaceId: wsId,
      threadId: null,
      turnId: null,
      goalId: null,
      taskId: null,
      launchId: null,
      backendType: 'docker',
      backendVersion: null,
      placement: 'local' as const,
      phase: 'sandbox-create' as const,
      summary: 'created',
      policyDigest: null,
      workerImage: null,
      sandboxSummary: null,
      capabilitySummary: null,
      uploadManifest: [],
      downloadManifest: [],
      transcriptSummary: null,
      workspaceChangeSummary: null,
      controlSummary: null,
      outcome: 'succeeded' as const,
      exitCode: 0,
      signal: null,
      stopReason: null,
      errorCode: null,
      errorMessage: null,
      redactedStdoutSummary: null,
      redactedStderrSummary: null,
      evidenceBundleIds: [],
      contentDigests: [],
      requiredFeatures: [],
      createdAt: ts,
      startedAt: null,
      completedAt: null,
      collectedAt: null,
    };
    expect(RuntimeEvidenceRecordSchema.parse(runtimeEvidence)).toEqual(runtimeEvidence);
    expect(
      RuntimeEvidenceRecordSchema.safeParse({ ...runtimeEvidence, unknown: true }).success
    ).toBe(false);

    const bundle = {
      id: 'eb-1',
      workspaceId: wsId,
      threadId: null,
      goalId: null,
      turnId: null,
      launchId: null,
      backendType: null,
      sourceKind: 'sandbox',
      summary: 'evidence',
      rawEvidenceRefs: [],
      redactedEvidenceRefs: [],
      contentDigests: [],
      retentionClass: 'turn-evidence' as const,
      sensitivityClass: 'product-safe' as const,
      importStatus: 'collected' as const,
      requiredFeatures: [],
      createdAt: ts,
    };
    expect(EvidenceBundleRecordSchema.parse(bundle)).toEqual(bundle);
    const { workspaceId: _ws, ...serverBase } = bundle;
    expect(
      ServerEvidenceBundleRecordSchema.parse({ ...serverBase, owner: { kind: 'server' } }).owner
        .kind
    ).toBe('server');
    expect(
      ServerEvidenceBundleRecordSchema.safeParse({ ...bundle, owner: { kind: 'server' } }).success
    ).toBe(false);

    expect(
      WorkspaceMemberSchema.parse({
        workspaceId: wsId,
        userId: usrId,
        invitationId: null,
        joinedAt: ts,
        revision: 1,
        createdAt: ts,
        updatedAt: ts,
        status: 'active',
        isOwner: true,
        removedAt: null,
      }).status
    ).toBe('active');
    expect(
      WorkspaceInvitationSchema.parse({
        invitationId: invId,
        workspaceId: wsId,
        inviteeUserId: usrId,
        inviterUserId: usrId,
        expiresAt: ts,
        revision: 1,
        createdAt: ts,
        updatedAt: ts,
        effectiveStatus: 'pending',
        acceptedAt: null,
        declinedAt: null,
        revokedAt: null,
      }).effectiveStatus
    ).toBe('pending');
    const summary = {
      ownerUserId: usrId,
      membershipStatus: 'active',
      accessCause: 'membership',
      workspace: {
        id: wsId,
        name: 'W',
        kind: 'general',
        status: 'active',
        counts: { threadCount: 0, artifactCount: 0, knowledgeEntryCount: 0 },
        createdAt: ts,
        updatedAt: ts,
      },
      isOwner: false,
      registryRevision: 1,
      membershipRevision: 1,
    };
    expect(AuthorizedWorkspaceSummarySchema.safeParse(summary).success).toBe(true);
    expect(
      AuthorizedWorkspaceSummarySchema.safeParse({ ...summary, membershipStatus: 'removed' })
        .success
    ).toBe(false);
    expect(
      WorkspaceAccessRecoveryStateSchema.parse({
        workspaceId: wsId,
        ownerUserId: usrId,
        administratorMembershipStatus: null,
        registryRevision: 1,
      }).registryRevision
    ).toBe(1);
    expect(WorkspaceDeletionPhaseSchema.parse('staged')).toBe('staged');
    expect(
      WorkspaceRetirementResponseSchema.parse({
        retirement: {
          workspaceId: wsId,
          ownerUserId: usrId,
          registryRevision: 1,
          status: 'retired',
          dataRetained: true,
          storageReclaimed: false,
        },
      }).retirement.status
    ).toBe('retired');
    expect(
      DisableUserResponseSchema.parse({
        user: { userId: usrId, status: 'disabled', disabledAt: ts },
      }).user.status
    ).toBe('disabled');

    expect(OpenKitAccessTokenScopeSchema.parse('server-admin')).toBe('server-admin');
    expect(OpenKitAccessTokenScopeSchema.safeParse('legacy-admin').success).toBe(false);
    expect(InjectionVisibilitySchema.parse('gateway-only')).toBe('gateway-only');
    expect(InjectionVisibilitySchema.parse('core-connection')).toBe('core-connection');
    expect(VaultCredentialExposureClassSchema.parse('mediated-handle')).toBe('mediated-handle');
  });
});

describe('@openkit/protocol/retained U09+U10 cohort', () => {
  const digest = `sha256:${'a'.repeat(64)}`;
  const reqId = '01890f3e-0000-7000-8000-000000000010';
  const thId = 'th_00000000-0000-7000-8000-000000000011';
  const tuId = 'tu_00000000-0000-7000-8000-000000000012';
  const itId = 'it_00000000-0000-7000-8000-000000000013';
  const arId = 'ar_00000000-0000-7000-8000-000000000014';
  const matId = 'mat_00000000-0000-7000-8000-000000000015';
  const mrevId = 'mrev_00000000-0000-7000-8000-000000000016';
  const arevId = 'arev_00000000-0000-7000-8000-000000000017';
  const ksId = 'ks_00000000-0000-7000-8000-000000000018';
  const krId = 'kr_00000000-0000-7000-8000-000000000019';
  const krtId = 'krt_00000000-0000-7000-8000-000000000020';
  const kbId = 'kb_00000000-0000-7000-8000-000000000021';
  const presId = 'pres_00000000-0000-7000-8000-000000000022';
  const colId = 'col_00000000-0000-7000-8000-000000000023';
  const fldId = 'fld_00000000-0000-7000-8000-000000000024';

  it('validates review, evaluation, and material codecs with strict writer and marker-checked reader behavior', () => {
    const candidateA = { artifactId: arId, artifactVersion: 1, contentDigest: digest };
    const candidateB = { artifactId: arId, artifactVersion: 2, contentDigest: digest };
    const judgement = {
      schemaVersion: 1 as const,
      workspaceId: wsId,
      requestId: 'req-1',
      actor: { kind: 'user' as const, id: usrId },
      recordedAt: ts,
      note: 'selected',
      extensions: {},
      kind: 'select' as const,
      target: { kind: 'candidate-set' as const, candidateSetId: 'set-1' },
      choice: candidateA,
    };
    expect(JudgementRecordSchema.parse(judgement)).toEqual(judgement);
    expect(
      JudgementRecordReaderSchema.parse({
        ...judgement,
        actor: { ...judgement.actor, futureLabel: 'drop' },
      })
    ).toEqual(judgement);
    expect(JudgementRecordReaderSchema.safeParse({ ...judgement, schemaVersion: 2 }).success).toBe(
      false
    );

    const set = {
      schemaVersion: 1 as const,
      workspaceId: wsId,
      candidateSetId: 'set-1',
      createdBy: { kind: 'user' as const, id: usrId },
      createdAt: ts,
      candidates: [candidateA, candidateB],
      judgements: [judgement],
      extensions: {},
    };
    expect(CandidateSetRecordSchema.parse(set)).toEqual(set);
    expect(CandidateSetRecordReaderSchema.parse({ ...set, additive: true })).toEqual(set);

    expect(
      CorrectMaterialRangeRequestSchema.parse({
        workspaceId: wsId,
        requestId: 'req-2',
        target: {
          kind: 'material-range',
          materialId: matId,
          revisionId: mrevId,
          contentDigest: digest,
          start: 0,
          end: 4,
          originalText: 'test',
        },
        replacementText: 'fixed',
        decision: 'apply',
      }).note
    ).toBeNull();

    expect(
      ArtifactReviewViewSchema.parse({
        workspaceId: wsId,
        reviewId: arevId,
        artifactId: arId,
        artifactVersion: 1,
        contentDigest: digest,
        sourceThreadId: thId,
        sourceTurnId: tuId,
        sourceAgentId: 'worker-1',
        materialProposal: null,
        decision: null,
        decisionActorId: null,
        feedback: null,
        decidedAt: null,
        followUpTurnId: null,
        appliedMaterialRevisionId: null,
        createdAt: ts,
      }).candidateSelections
    ).toEqual([]);

    expect(
      SubmitArtifactReviewDecisionRequestSchema.safeParse({
        requestId: 'req-3',
        decision: 'redo',
      }).success
    ).toBe(false);
    expect(
      CreateWorkspaceMaterialRequestSchema.parse({
        requestId: 'req-4',
        title: 'Notes',
        kind: 'markdown',
        sensitivity: 'internal',
      }).kind
    ).toBe('markdown');
  });

  it('validates knowledge, retrieval trace, and schema review codecs', () => {
    expect(
      KnowledgeSourceSchema.parse({
        id: ksId,
        workspaceId: wsId,
        kind: 'document',
        title: 'Spec',
        uri: null,
        contentDigest: digest,
        originatingThreadId: thId,
        originatingTurnId: tuId,
        originatingFileId: null,
        capturedAt: ts,
        createdAt: ts,
        updatedAt: ts,
      }).id
    ).toBe(ksId);

    const rev1 = '1'.repeat(64);
    const rev2 = '2'.repeat(64);
    const trace = {
      traceId: krtId,
      queryContext: {
        serverId: 'srv-1',
        workspaceId: wsId,
        actor: { kind: 'user' as const, id: usrId },
      },
      sourceScope: `page/workspace/${wsId}/${kbId}`,
      notebookRevision: rev1,
      caller: 'app-api' as const,
      requestDigest: digest,
      retrievalParameters: {
        limit: 5,
        pinnedReferences: [],
        states: ['active' as const],
        sourceScope: 'workspace' as const,
      },
      selected: [],
      excluded: [],
      createdAt: ts,
    };
    expect(KnowledgeRetrievalTraceSchema.parse(trace)).toEqual(trace);
    expect(ProductRetrievalTraceSchema.parse(trace)).toEqual(trace);
    expect(KnowledgeRetrievalTraceReaderSchema.parse({ ...trace, extraField: 1 })).toEqual(trace);
    expect(ProductRetrievalTraceReaderSchema.parse({ ...trace, extraField: 1 })).toEqual(trace);

    // Retained trace readers keep historical 40-hex revisions readable while writes stay strict 64-hex (Committee K3 / Case 28).
    const sha1Rev = 'f'.repeat(40);
    const pageRef = { scopeId: trace.sourceScope, objectId: 'release-notes' };
    const sha1Trace = {
      ...trace,
      notebookRevision: sha1Rev,
      selected: [
        { reference: pageRef, revision: sha1Rev, contentDigest: digest, sourceReferences: [] },
      ],
      excluded: [
        {
          reference: { scopeId: trace.sourceScope, objectId: 'old-notes' },
          revision: sha1Rev,
          contentDigest: digest,
          sourceReferences: [],
          reason: 'budget_exceeded' as const,
        },
      ],
    };
    expect(KnowledgeRetrievalTraceSchema.safeParse(sha1Trace).success).toBe(false);
    expect(KnowledgeRetrievalTraceReaderSchema.parse({ ...sha1Trace, extraField: 1 })).toEqual(
      sha1Trace
    );
    expect(ProductRetrievalTraceReaderSchema.parse({ ...sha1Trace, extraField: 1 })).toEqual(
      sha1Trace
    );
    expect(
      KnowledgeRetrievalTraceReaderSchema.safeParse({
        ...sha1Trace,
        notebookRevision: 'not-a-revision',
      }).success
    ).toBe(false);

    // Work can be given the overview, but nobody can ask for it as a page of a search.
    const overview = { scopeId: trace.sourceScope, objectId: 'index' };
    const page = { revision: rev1, contentDigest: digest, sourceReferences: [] };
    const given = { ...trace, selected: [{ reference: overview, ...page }] };
    expect(KnowledgeRetrievalTraceSchema.parse(given)).toEqual(given);
    expect(KnowledgeRetrievalTraceReaderSchema.parse(given)).toEqual(given);

    // Literal stored JSON traces with delivery: 'navigation-overview', without delivery, and with an unknown delivery value.
    const navTrace = JSON.parse(
      JSON.stringify({
        ...trace,
        selected: [{ reference: pageRef, ...page, delivery: 'navigation-overview' }],
      })
    );
    const fullTrace = JSON.parse(
      JSON.stringify({
        ...trace,
        selected: [{ reference: pageRef, ...page }],
      })
    );
    const unknownDeliveryTrace = JSON.parse(
      JSON.stringify({
        ...trace,
        selected: [{ reference: pageRef, ...page, delivery: 'summary-only' }],
      })
    );
    expect(KnowledgeRetrievalTraceSchema.parse(navTrace)).toEqual(navTrace);
    expect(KnowledgeRetrievalTraceReaderSchema.parse(navTrace)).toEqual(navTrace);
    expect(KnowledgeRetrievalTraceSchema.parse(fullTrace)).toEqual(fullTrace);
    expect(KnowledgeRetrievalTraceReaderSchema.parse(fullTrace)).toEqual(fullTrace);
    expect(KnowledgeRetrievalTraceSchema.safeParse(unknownDeliveryTrace).success).toBe(false);
    expect(KnowledgeRetrievalTraceReaderSchema.safeParse(unknownDeliveryTrace).success).toBe(false);
    const { traceId: _traceId, ...selection } = trace;
    const fresh = (found: object) =>
      KnowledgeRetrievalResponseSchema.safeParse({
        ...selection,
        workspaceId: wsId,
        selected: [{ reference: pageRef, ...page, score: 1, ...found }],
      });
    expect(fresh({}).success).toBe(true);
    expect(fresh({ delivery: 'navigation-overview' }).success).toBe(false);
    const log = { ...overview, objectId: 'log' };
    for (const refused of [
      { ...trace, selected: [{ reference: log, ...page }] },
      { ...trace, excluded: [{ reference: overview, reason: 'budget_exceeded', ...page }] },
      {
        ...trace,
        retrievalParameters: { ...trace.retrievalParameters, pinnedReferences: [overview] },
      },
    ]) {
      expect(KnowledgeRetrievalTraceSchema.safeParse(refused).success).toBe(false);
      expect(KnowledgeRetrievalTraceReaderSchema.safeParse(refused).success).toBe(false);
    }
    const asked = { query: 'lantern', pinnedReferences: [overview] };
    expect(RetrieveKnowledgeRequestSchema.safeParse(asked).success).toBe(false);

    expect(
      validKnowledgeProposalShape({
        changes: [{ path: 'notes.md', content: '# Notes' }],
        sourceReferences: [],
      })
    ).toBe(true);
    expect(
      KnowledgeManagerDraftedProposalSchema.parse({
        id: 'prop-1',
        versionNumber: 1,
        workspaceId: wsId,
        operation: 'notebook-change',
        ownerScope: { kind: 'workspace', workspaceId: wsId },
        baseRevision: rev1,
        candidateRevision: rev2,
        changes: [{ path: 'notes.md', content: '# Notes' }],
        contentDigest: digest,
        sourceReferences: [],
        rationale: 'Update notes',
        producer: { kind: 'user', id: usrId },
        status: 'pending',
        createdAt: ts,
      }).status
    ).toBe('pending');
    expect(
      KnowledgeProposalReviewSchema.parse({
        proposalId: 'prop-1',
        versionNumber: 1,
        workspaceId: wsId,
        ownerScope: { kind: 'workspace', workspaceId: wsId },
        baseRevision: rev1,
        candidateRevision: rev2,
        reviewId: krId,
        requestId: reqId,
        decision: 'accepted',
        actor: { kind: 'user', id: usrId },
        changedPageIds: ['notes'],
        contentDigest: digest,
        targetAbsentAtDecision: null,
        decidedAt: ts,
      }).decision
    ).toBe('accepted');

    const report = {
      workspaceId: wsId,
      notebookRevision: rev1,
      baseSchemaDigest: digest,
      candidateSchemaDigest: digest,
      coverage: 'workspace' as const,
      inventoryComplete: true,
      dependencyInventory: (
        ['maintenance', 'proposals', 'indexes', 'trace-references'] as const
      ).map((family) => ({
        family,
        complete: true,
        records: [],
        diagnostics: [],
        inventoryDigest: digest,
      })),
      completeMigration: false as const,
      schemaDiagnostics: [],
      records: [],
    };
    expect(KnowledgeSchemaReviewReportSchema.parse(report)).toEqual(report);
    expect(
      ApplyKnowledgeSchemaRequestSchema.parse({
        workspaceId: wsId,
        requestId: reqId,
        baseRevision: rev1,
        schemaText: 'types: {}',
        reviewedReport: report,
      }).reviewedReport
    ).toEqual(report);
  });

  it('validates goal, light-app, generative-ui, execution, workspace-membership, and access command codecs', () => {
    expect(
      GoalRecordSchema.parse({
        goalId: 'g-1',
        workspaceId: wsId,
        threadId: thId,
        responsibleUserId: usrId,
        goalMode: 'convergent',
        intent: 'Ship v0.2.1',
        intentRevision: 1,
        responsibleActorContext: { userId: usrId, kind: 'local' },
        intentHistory: [
          {
            revision: 1,
            intent: 'Ship v0.2.1',
            actorId: usrId,
            at: ts,
            commandRequestId: reqId,
            delegation: null,
          },
        ],
        delegationRevision: null,
        settings: {
          maxConcurrentTasks: null,
          approvalPolicy: { boardChanges: 'structural-only' },
          maxReturnsBeforeStop: null,
          reviewCadenceSeconds: null,
        },
        paused: null,
        completionEvidence: [],
        lastCadenceTickAt: null,
        disposition: null,
        changeRevision: 1,
        consideredRevision: 0,
        createdAt: ts,
        updatedAt: ts,
      }).goalId
    ).toBe('g-1');
    expect(
      GoalCardSchema.parse({
        cardId: 'c-1',
        goalId: 'g-1',
        description: 'Deliver',
        boardOrder: 0,
        revision: 1,
        requirementRevision: 0,
        acceptanceCriteria: [],
        line: null,
        wave: null,
        labels: ['accessibility'],
        archived: null,
        disposition: 'selected',
        dispositionReason: null,
        parentCardId: null,
        dependsOn: [],
        replacedBy: [],
        claimedScopes: [],
        startAt: null,
        dueAt: null,
        dueAtRequired: false,
        upstreamInputs: [],
        acceptedDelivery: null,
        designatedKnowledgePages: [],
        createdAt: ts,
        updatedAt: ts,
      }).cardId
    ).toBe('c-1');
    const link = GoalTaskLinkSchema.parse({
      goalId: 'g-1',
      cardId: 'c-1',
      threadId: thId,
      taskSequence: 1,
      cardRevision: 1,
      intentRevision: 1,
      role: 'worker',
      deliveryItemId: null,
      requirementRevision: 0,
      cadenceTickAt: null,
    });
    expect(link.cardId).toBe('c-1');
    expect(link.intentRevision).toBe(1);

    expect(
      LightAppSchemaInputSchema.parse({
        format: 'openkit.light-app',
        schemaVersion: 1,
        title: 'Tasks',
        purpose: 'Track tasks',
        collections: [
          {
            name: 'tasks',
            type: 'base',
            description: 'Task rows',
            fields: [{ name: 'title', type: 'text', required: true, description: 'Title' }],
            indexes: [],
          },
        ],
      }).collections
    ).toHaveLength(1);
    expect(
      LightAppAdmittedSchemaSchema.parse({
        format: 'openkit.light-app',
        schemaVersion: 1,
        appId: reqId,
        schemaRevision: 1,
        title: 'Tasks',
        purpose: 'Track tasks',
        references: [],
        collections: [
          {
            id: colId,
            name: 'tasks',
            type: 'base',
            description: 'Task rows',
            fields: [
              { id: fldId, name: 'title', type: 'text', required: true, description: 'Title' },
            ],
            indexes: [],
          },
        ],
      }).appId
    ).toBe(reqId);
    expect(
      LightAppRecordSchema.parse({
        id: reqId,
        collectionId: colId,
        collectionName: 'tasks',
        revision: 1,
        schemaRevision: 1,
        created: ts,
        updated: ts,
        data: { title: 'One' },
      }).revision
    ).toBe(1);
    expect(
      GenerativePresentationSchema.parse({
        id: presId,
        workspaceId: wsId,
        threadId: thId,
        turnId: tuId,
        itemId: itId,
        createdAt: ts,
        actor: { kind: 'user', id: usrId },
        requestId: null,
        originRequestId: null,
        semanticInputHash: digest,
        title: 'Summary',
        fallbackText: 'Fallback',
        protocolVersion: GENERATIVE_UI_PROTOCOL_VERSION,
        catalogId: GENERATIVE_UI_NATIVE_CATALOG_ID,
        messages: [{}, {}, {}],
        contentDigest: digest,
        source: { kind: 'item', itemId: itId, contentDigest: digest },
        actions: [],
        observedAt: ts,
        publication: 'published',
      }).id
    ).toBe(presId);

    expect(
      RetryInterruptedWorkerCheckpointResponseSchema.parse({
        outcome: 'released_for_retry',
        turnId: tuId,
      }).turnId
    ).toBe(tuId);
    expect(
      AdministratorCleanupItemSchema.parse({
        source: 'workspace-deletion',
        sourceOwner: 'docs/specs/20260715-multi_user_workspace_system.md',
        target: { kind: 'workspace-deletion', workspaceId: wsId, requestId: reqId },
        state: { phase: 'requested', retainedStaging: false, cleanedAt: null },
        sourceUpdatedAt: null,
        observedAt: ts,
        evidence: { kind: 'unknown', reason: 'missing' },
        nextInspection: {
          kind: 'source-record',
          sourceOwner: 'docs/specs/20260715-multi_user_workspace_system.md',
          target: { kind: 'workspace-deletion', workspaceId: wsId, requestId: reqId },
        },
      }).source
    ).toBe('workspace-deletion');

    expect(
      CreateWorkspaceInvitationRequestSchema.parse({
        requestId: reqId,
        inviteeUserId: usrId,
      }).inviteeUserId
    ).toBe(usrId);
    expect(
      DeleteWorkspaceRequestSchema.safeParse({
        requestId: reqId,
        expectedRegistryRevision: 2,
        confirmation: `permanently-delete-workspace:${wsId}:2`,
      }).success
    ).toBe(true);
    expect(HumanDisplayNameInputLimitSchema.safeParse('Alice').success).toBe(true);
    expect(HumanDisplayNameInputLimitSchema.safeParse('😀'.repeat(256)).success).toBe(true);
    expect(HumanDisplayNameInputLimitSchema.safeParse('😀'.repeat(257)).success).toBe(false);
    expect(HumanDisplayNameInputLimitSchema.safeParse('a'.repeat(257)).success).toBe(false);
    expect(HumanEmailInputLimitSchema.safeParse('a@example.com').success).toBe(true);
    expect(
      CreateOpenKitAccessTokenRequestSchema.parse({
        scope: 'user',
        expiresAt: ts,
      }).workspaceIds
    ).toEqual([]);
    expect(
      ConsumeOpenKitBootstrapTokenRequestSchema.safeParse({
        token: 'okt_abc123',
        ownerUserId: usrId,
        displayName: 'Admin',
        email: 'admin@example.com',
        password: 'password123',
        tokenExpiresAt: ts,
      }).success
    ).toBe(true);
    expect(
      CreateAutomationRequestSchema.parse({
        workspaceId: wsId,
        name: 'Hourly',
        threadId: thId,
        intervalSeconds: 3600,
        prompt: 'Check status',
      }).intervalSeconds
    ).toBe(3600);
    expect(
      UpdateAutomationRequestSchema.safeParse({
        expectedRevision: 1,
        intervalSeconds: 60,
        monthlyUtc: { zone: 'UTC', dayOfMonth: 1, hour: 0, minute: 0, second: 0 },
      }).success
    ).toBe(false);
  });
});
