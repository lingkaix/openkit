import {
  AuditAuthenticationSchema,
  AuditEventIdSchema,
  AutomationIdSchema,
  CapabilityCallIdSchema,
  DELEGATED_BY_MAX_ENTRIES,
  ItemIdSchema,
  KernelAuditEvidenceSchema,
  LaunchIdSchema,
  PermissionDecisionIdSchema,
  POLICY_EVALUATED_RULES_MAX_ENTRIES,
  PolicyDecisionV1Schema,
  PolicyDigestV1Schema,
  PolicyDocumentScopeV1Schema,
  PolicyEvaluatedRuleRoleV1Schema,
  PolicyInvocationV1Schema,
  PolicyWriteOutcomeV1Schema,
  RequestIdSchema,
  RetainedKnowledgeNotebookRevisionSchema,
  readRetainedV1,
  refineDelegatedByEntries,
  SupplyPublicationEvidenceV1Schema,
  ThreadIdSchema,
  TimestampSchema,
  TurnIdSchema,
  UserIdSchema,
  VaultGrantIdSchema,
  validateDelegatedByRelationship,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { z } from 'zod';
import { storedRecord } from '../workspace/data-root-restore-record.js';

// Historical descriptions accept harmless annotations; authority admission remains strict.
const historicalSubject = PolicyDecisionV1Schema.shape.subject
  .safeExtend({
    process: PolicyDecisionV1Schema.shape.subject.shape.process.unwrap().strip().nullable(),
  })
  .strip();
const historicalInvocation = PolicyInvocationV1Schema.safeExtend({
  binding: PolicyInvocationV1Schema.shape.binding.strip(),
  participant: PolicyInvocationV1Schema.shape.participant.strip(),
  subject: historicalSubject,
}).strip();
const historicalDecision = PolicyDecisionV1Schema.safeExtend({
  subject: historicalSubject,
  binding: PolicyInvocationV1Schema.shape.binding.strip().optional(),
  kernel: PolicyDecisionV1Schema.shape.kernel.unwrap().unwrap().strip().nullable().optional(),
}).strip();
const historicalEvaluatedRule = z
  .object({
    document: PolicyDocumentScopeV1Schema,
    statementId: z.string().min(1),
    digest: PolicyDigestV1Schema,
    role: PolicyEvaluatedRuleRoleV1Schema,
  })
  .strip();
const historicalEvaluatedRules = z
  .object({
    schemaVersion: z.literal(1),
    entries: z.array(historicalEvaluatedRule).max(POLICY_EVALUATED_RULES_MAX_ENTRIES),
    truncated: z.boolean(),
  })
  .strip()
  .superRefine((value, context) => {
    if (value.truncated && value.entries.length !== POLICY_EVALUATED_RULES_MAX_ENTRIES) {
      context.addIssue({
        code: 'custom',
        path: ['truncated'],
        message: `Truncated evaluated rule lists must contain exactly ${POLICY_EVALUATED_RULES_MAX_ENTRIES} entries.`,
      });
    }
    const seen = new Set<string>();
    for (const [index, entry] of value.entries.entries()) {
      const key = JSON.stringify([entry.document, entry.statementId]);
      if (seen.has(key)) {
        context.addIssue({
          code: 'custom',
          path: ['entries', index],
          message: 'Evaluated rule entries must be unique per document and statementId.',
        });
      }
      seen.add(key);
    }
  });

// These retained cores are independent of current wire models. Extend version 1 only
// additively; a changed required meaning needs its own accepted format transition.
const actorV1 = z.union([
  z.object({ kind: z.literal('user'), id: UserIdSchema }),
  z.object({
    kind: z.enum(['agent', 'integration', 'system']),
    id: z.string().min(1),
    responsibleUserId: UserIdSchema.nullable(),
  }),
  z.object({
    kind: z.literal('automation'),
    id: AutomationIdSchema,
    responsibleUserId: UserIdSchema.nullable(),
  }),
]);
const delegatedByV1 = z
  .array(actorV1)
  .min(1)
  .max(DELEGATED_BY_MAX_ENTRIES)
  .superRefine((entries, context) => refineDelegatedByEntries(entries, context));
const digestV1 = z.string().regex(/^sha256:[a-f0-9]{64}$/);
/** Frozen version-one notebook admission core for native Audit and storage readers. */
export const NotebookAdmissionRetainedV1Schema = z.object({
  ownerScope: z.union([
    z.object({ kind: z.literal('user'), userId: UserIdSchema }),
    z.object({ kind: z.literal('workspace'), workspaceId: WorkspaceIdSchema }),
    z.object({ kind: z.literal('server') }),
  ]),
  requestId: RequestIdSchema,
  inputDigest: digestV1,
  baseRevision: RetainedKnowledgeNotebookRevisionSchema.nullable(),
  candidateRevision: RetainedKnowledgeNotebookRevisionSchema,
  decidedRevision: RetainedKnowledgeNotebookRevisionSchema.optional(),
  producer: actorV1,
  authority: z.union([
    z.object({ kind: z.literal('direct'), instructionReference: z.string().min(1) }),
    z.object({
      kind: z.literal('proposal'),
      proposalId: z.string().min(1),
      versionNumber: z.number().int().positive().optional(),
    }),
    z.object({
      kind: z.literal('delegated'),
      settingReference: z.string().min(1),
      settingDigest: digestV1,
    }),
  ]),
  sourceReferences: z.array(z.string().min(1)),
});
const notebookAdmissionV1 = NotebookAdmissionRetainedV1Schema;
/** Frozen version-one Audit core for native and portable retained readers. */
const AuditEventRetainedV1Schema = z
  .object({
    id: AuditEventIdSchema,
    workspaceId: WorkspaceIdSchema.nullable(),
    protocolVersion: z.string().min(1).optional(),
    threadId: ThreadIdSchema.nullable(),
    turnId: TurnIdSchema.nullable(),
    itemId: ItemIdSchema.nullable(),
    capabilityCallId: CapabilityCallIdSchema.nullable(),
    permissionDecisionId: PermissionDecisionIdSchema.nullable(),
    vaultGrantId: VaultGrantIdSchema.nullable(),
    requestId: RequestIdSchema.nullable(),
    actor: actorV1.nullable(),
    delegatedBy: delegatedByV1.optional(),
    authentication: AuditAuthenticationSchema.strip().optional(),
    subject: actorV1.nullable(),
    agentId: z.string().min(1).nullable(),
    launchId: LaunchIdSchema.nullable(),
    category: z.enum(['command', 'approval', 'capability', 'knowledge', 'artifact', 'system']),
    action: z.string().min(1),
    resource: z.string().min(1).nullable(),
    resourceRevision: z.number().int().positive().nullable(),
    notebookAdmission: notebookAdmissionV1.optional(),
    policyInvocation: historicalInvocation.optional(),
    policyWriteOutcome: PolicyWriteOutcomeV1Schema.optional(),
    kernelEvidence: KernelAuditEvidenceSchema.optional(),
    supplyPublication: SupplyPublicationEvidenceV1Schema.optional(),
    outcome: z.enum(['succeeded', 'failed', 'denied', 'cancelled', 'unknown']),
    severity: z.enum(['info', 'warning', 'error']),
    summary: z.string().min(1),
    errorCode: z.string().min(1).nullable(),
    createdAt: TimestampSchema,
    occurredAt: TimestampSchema,
  })
  .superRefine((event, context) =>
    validateDelegatedByRelationship(event.actor, event.delegatedBy, context)
  );
/** Frozen version-one PermissionDecision core for native and portable retained readers. */
export const PermissionDecisionRetainedV1Schema = z
  .object({
    decisionId: PermissionDecisionIdSchema,
    ownerScope: z.enum(['server', 'workspace', 'user']),
    workspaceId: WorkspaceIdSchema.nullable(),
    policyEngineVersion: z.string().min(1),
    policySnapshotId: z.string().min(1),
    subjectSummary: z.unknown(),
    action: z.string().min(1),
    resourceSummary: z.unknown(),
    contextSummary: z.unknown(),
    result: z.enum([
      'allow',
      'deny',
      'require_approval',
      'require_escalation',
      'defer',
      'not_applicable',
      'error',
    ]),
    reasonCode: z.string().min(1),
    enforcementPoint: z.string().min(1),
    mediation: historicalDecision.optional(),
    evaluatedRules: historicalEvaluatedRules.optional(),
    requiredApprovalKind: z.string().min(1).nullable(),
    approvalId: z.string().min(1).nullable(),
    auditEventId: AuditEventIdSchema.nullable(),
    createdAt: TimestampSchema,
  })
  .superRefine((decision, context) => {
    if (decision.mediation) {
      const mediation = decision.mediation;
      if (!PolicyDigestV1Schema.safeParse(decision.policySnapshotId).success)
        context.addIssue({
          code: 'custom',
          message: 'Mediated Policy snapshot requires its content digest.',
        });
      if (mediation.role === 'gate' && decision.approvalId)
        context.addIssue({
          code: 'custom',
          message: 'Participant gate decisions cannot claim an Approval winner.',
        });
      if (mediation.role === 'final' && mediation.kernel === null && decision.result !== 'error')
        context.addIssue({
          code: 'custom',
          message: 'An unavailable Kernel requires a final error result.',
        });
      if (
        (mediation.role === 'final' &&
          decision.result === 'allow' &&
          mediation.kernel?.effect !== 'allow') ||
        (mediation.consumedStatements.length > 0 &&
          (mediation.role !== 'final' ||
            decision.result !== 'allow' ||
            mediation.kernel?.effect !== 'allow'))
      )
        context.addIssue({
          code: 'custom',
          message: 'Only final combined and Kernel allow consumes uses.',
        });
      const references = mediation.consumedStatements.map(({ id, digest }) =>
        JSON.stringify([id, digest])
      );
      if (new Set(references).size !== references.length)
        context.addIssue({
          code: 'custom',
          message: 'Consumed statement references must be unique.',
        });
    }
    if (decision.result === 'require_approval' && !decision.requiredApprovalKind) {
      context.addIssue({
        code: 'custom',
        message: 'PermissionDecision requires its Approval kind.',
      });
    }
  });

/** Validates an Audit SQLite row's version before decoding its frozen version-one core. */
export function readAuditEventRowV1(
  input: unknown,
  fields = storedRecord
): z.infer<typeof AuditEventRetainedV1Schema> {
  const row = input as Record<string, unknown>;
  return readRetainedV1({ schemaVersion: row?.schema_version }, () => {
    return fields.parse(AuditEventRetainedV1Schema, {
      id: row.audit_event_id,
      workspaceId: row.workspace_id,
      protocolVersion: row.protocol_version ?? undefined,
      threadId: row.thread_id,
      turnId: row.turn_id,
      itemId: row.item_id,
      capabilityCallId: row.capability_call_id,
      permissionDecisionId: row.permission_decision_id,
      vaultGrantId: row.vault_grant_id,
      requestId: row.request_id,
      actor: row.actor_json ? fields.json(String(row.actor_json)) : null,
      ...(row.delegated_by_json != null
        ? { delegatedBy: fields.json(String(row.delegated_by_json)) }
        : {}),
      ...(row.authentication_json
        ? { authentication: fields.json(String(row.authentication_json)) }
        : {}),
      subject: row.subject_json ? fields.json(String(row.subject_json)) : null,
      agentId: row.agent_id,
      launchId: row.launch_id,
      category: row.category,
      action: row.action,
      resource: row.resource,
      resourceRevision: row.resource_revision ?? null,
      ...(row.notebook_admission_json
        ? { notebookAdmission: fields.json(String(row.notebook_admission_json)) }
        : {}),
      ...(row.policy_invocation_json != null
        ? { policyInvocation: fields.json(String(row.policy_invocation_json)) }
        : {}),
      ...(row.policy_write_outcome_json != null
        ? { policyWriteOutcome: fields.json(String(row.policy_write_outcome_json)) }
        : {}),
      ...(row.kernel_evidence_json != null
        ? { kernelEvidence: fields.json(String(row.kernel_evidence_json)) }
        : {}),
      ...(row.supply_publication_json != null
        ? { supplyPublication: fields.json(String(row.supply_publication_json)) }
        : {}),
      outcome: row.outcome,
      severity: row.severity,
      summary: row.summary,
      errorCode: row.error_code,
      createdAt: row.created_at,
      occurredAt: row.occurred_at,
    });
  });
}

/** Validates a PermissionDecision SQLite row's version before decoding its frozen version-one core. */
export function readPermissionDecisionRowV1(
  input: unknown
): z.infer<typeof PermissionDecisionRetainedV1Schema> {
  return decodePermissionDecisionRowV1(input, storedRecord);
}

export function decodePermissionDecisionRowV1(
  input: unknown,
  fields: typeof storedRecord
): z.infer<typeof PermissionDecisionRetainedV1Schema> {
  const row = input as Record<string, unknown>;
  return readRetainedV1({ schemaVersion: row?.schema_version }, () => {
    const mediation =
      row.mediation_json != null
        ? fields.parse(historicalDecision, fields.json(String(row.mediation_json)))
        : undefined;
    const evaluatedRules =
      row.evaluated_rules_json != null
        ? fields.parse(historicalEvaluatedRules, fields.json(String(row.evaluated_rules_json)))
        : undefined;
    return fields.parse(PermissionDecisionRetainedV1Schema, {
      decisionId: row.decision_id,
      ownerScope: row.owner_scope,
      workspaceId: row.workspace_id,
      policyEngineVersion: row.policy_engine_version,
      policySnapshotId: row.policy_snapshot_id,
      subjectSummary: mediation
        ? projectPolicySubject(mediation)
        : fields.json(String(row.subject_summary_json)),
      action: row.action,
      resourceSummary: fields.json(String(row.resource_summary_json)),
      contextSummary: fields.json(String(row.context_summary_json)),
      result: row.result,
      reasonCode: row.reason_code,
      enforcementPoint: mediation
        ? `${mediation.operation}@${mediation.stage}`
        : row.enforcement_point,
      ...(mediation ? { mediation } : {}),
      ...(evaluatedRules !== undefined ? { evaluatedRules } : {}),
      requiredApprovalKind: row.required_approval_kind,
      approvalId: row.approval_id,
      auditEventId: row.audit_event_id,
      createdAt: row.created_at,
    });
  });
}

/** Subject summaries are a read projection of the retained decision subject. */
function projectPolicySubject(mediation: z.infer<typeof PolicyDecisionV1Schema>) {
  return {
    principal: mediation.subject.principal,
    actor: mediation.subject.actor,
    process: mediation.subject.process,
    onBehalfOf: mediation.subject.onBehalfOf,
    credentialKind: mediation.subject.credentialKind,
    responsibleHumanId: mediation.subject.responsibleHumanId,
  };
}

/** Rebuilds same-release read projections from the one retained mediation owner. */
export function projectPermissionDecision(input: unknown): unknown {
  if (!input || typeof input !== 'object') return input;
  const record = input as Record<string, unknown>;
  if (!record.mediation) return record;
  const mediation = historicalDecision.parse(record.mediation);
  return {
    ...record,
    mediation,
    subjectSummary: projectPolicySubject(mediation),
    enforcementPoint: `${mediation.operation}@${mediation.stage}`,
  };
}
