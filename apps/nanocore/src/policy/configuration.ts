import type {
  PolicyConfigurationWarning,
  ProposeAdministrationConfigurationRequest,
} from '@openkit/app-api-schemas';
import { OpenKitConfigSchema } from '@openkit/config-schema';
import {
  allocateEntityId,
  type PolicyDocumentV1,
  PolicyDocumentV1Schema,
  PolicyWriteProposalV1Schema,
} from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import type { z } from 'zod';
import { listWorkspaceAuditEvents } from '../audit-events.js';
import type { Actor } from '../auth/identity.js';
import {
  evaluateOwnedUserOperation,
  evaluateProductAuthorization,
  requireAdministratorOperation,
  requireCurrentDeploymentAdmin,
} from '../auth/operation-authorizer.js';
import { parseJsoncObject } from '../config/jsonc.js';
import {
  type RuntimeConfigFileService,
  RuntimeConfigFileServiceError,
  runtimeConfigCandidateRequiresRestart,
} from '../config/runtime-config-files.js';
import type { FsStore } from '../lib/store.js';
import { readExecutionJournalInvocation } from '../runtime/execution-journal.js';
import { readCurrentMcpToolSchemaSnapshot } from '../runtime/mcp-tool-schema-snapshots.js';
import {
  OPENKIT_GENERATIVE_MCP_ID,
  OPENKIT_GENERATIVE_TOOLS,
} from '../runtime/openkit-generative-supply.js';
import { OPENKIT_WORK_MCP_ID, OPENKIT_WORK_TOOLS } from '../runtime/openkit-work-supply.js';
import { SECURITY_CONTAINMENT_LIMITS } from '../storage/core-journal-codecs.js';
import type { CoreDb, WorkspaceDb } from '../storage/db.js';
import {
  listExportableWorkspacePermissionDecisions,
  listServerPermissionDecisions,
  recordProductPermissionDecision,
} from './permission-decisions.js';
import {
  EMPTY_POLICY_DOCUMENT,
  policyResourceUser,
  policyResourceWorkspace,
  policyScopeContains,
  preparePolicyDocument,
  validatePolicyDocument,
} from './statements.js';

/** A statement from the single admitted Policy collection. */
type PolicyStatement = PolicyDocumentV1['statements'][number];

/** Only effective prohibitions, approval conditions and required gates constrain existing rights. */
function isActiveRestriction(statement: PolicyStatement): boolean {
  return (
    statement.state === 'active' &&
    ((statement.kind === 'binding' && statement.mode === 'gate') ||
      (statement.kind === 'permission' && statement.effect !== 'allow'))
  );
}

/** A self-targeted restriction may be strengthened, but not withdrawn or weakened by its subject. */
function preservesRestriction(
  before: PolicyStatement,
  after: PolicyStatement | undefined
): boolean {
  if (!after || !isActiveRestriction(after)) return false;
  const fixed = (statement: PolicyStatement) => {
    const {
      author: _author,
      authoredAt: _time,
      scope: _scope,
      lifetime: _lifetime,
      ...rest
    } = statement;
    return rest;
  };
  const bound = (value: string | number | undefined) =>
    value === undefined
      ? Number.POSITIVE_INFINITY
      : typeof value === 'string'
        ? Date.parse(value)
        : value;
  return (
    policyDigest(fixed(before)) === policyDigest(fixed(after)) &&
    policyScopeContains(after.scope, before.scope) &&
    policyDigest(before.lifetime.anchor) === policyDigest(after.lifetime.anchor) &&
    bound(after.lifetime.notAfter) >= bound(before.lifetime.notAfter) &&
    bound(after.lifetime.uses) >= bound(before.lifetime.uses)
  );
}

/** Native preparation preserves unrelated server configuration and stamps the real author. */
export function preparePolicyConfiguration(input: {
  readonly request: Extract<ProposeAdministrationConfigurationRequest, { targetFamily: 'policy' }>;
  readonly actor: Actor;
  readonly coreDb: CoreDb;
  readonly files: Pick<RuntimeConfigFileService, 'readFile' | 'validate'>;
  readonly candidate?: z.infer<typeof PolicyWriteProposalV1Schema>;
  readonly loadedPolicy: unknown;
  readonly store: FsStore;
  readonly repositoryWorkspaceDb: (workspaceId: string) => WorkspaceDb;
}) {
  requireAdministratorOperation(input.coreDb, input.actor, 'workspace.configure');
  const read = input.files.readFile('server.jsonc');
  if (read.file.revision !== input.request.expectedRevision)
    throw new RuntimeConfigFileServiceError(
      'config_revision_conflict',
      'Policy configuration base revision changed.',
      409
    );
  const raw = parseJsoncObject(read.content, 'server.jsonc');
  const config = OpenKitConfigSchema.parse(raw);
  const currentDocument = validatePolicyDocument(config.policy?.mediation ?? EMPTY_POLICY_DOCUMENT);
  if (
    policyDigest(currentDocument) !==
    policyDigest(validatePolicyDocument(input.loadedPolicy ?? EMPTY_POLICY_DOCUMENT))
  )
    throw new RuntimeConfigFileServiceError(
      'policy_reload_required',
      'Policy file and loaded revision differ.',
      409
    );
  const proposed = PolicyDocumentV1Schema.parse(input.request.changes.proposed);
  // A working default is reviewed in the first human's exact candidate, never written at boot.
  // A prior native human policy-write admission also prevents backfill after explicit removal.
  const reviewed = listServerPermissionDecisions(input.coreDb).some(
    (decision) =>
      decision.action === 'workspace.configure' &&
      decision.result === 'allow' &&
      (decision.contextSummary as { operation?: unknown } | null)?.operation === 'policy.write'
  );
  if (
    !reviewed &&
    !proposed.statements.some(
      (statement) =>
        statement.kind === 'agent-principal' && statement.agentId === 'security-investigation'
    )
  )
    proposed.statements.push({
      id: 'security-investigation',
      kind: 'agent-principal',
      state: 'active',
      author: { kind: 'human', id: input.actor.userId },
      authoredAt: new Date().toISOString(),
      authority: { kind: 'human', userId: input.actor.userId },
      lifetime: { anchor: { owner: { kind: 'server' }, kind: 'server', id: 'server' } },
      agentId: 'security-investigation',
      creator: { kind: 'human', id: input.actor.userId },
      responsibleHumanId: input.actor.userId,
      responsibility: { kind: 'human', id: input.actor.userId },
      scope: {
        subjects: [{ kind: 'agent', id: 'security-investigation' }],
        actions: [
          'administration.configuration.read',
          'administration.schema.read',
          'administration.configuration.propose',
          'worker-environment.list',
          'worker-environment.status',
          'nanohost.runtime-target',
        ],
        resources: [
          {
            kind: 'container',
            container: { owner: { kind: 'server' }, kind: 'server', id: 'server' },
          },
        ],
      },
    });
  const changed = proposed.statements.find((statement) => {
    const previous = currentDocument.statements.find(({ id }) => id === statement.id);
    return !previous || policyDigest(previous) !== policyDigest(statement);
  });
  // Revalidation uses the exact immutable candidate's server-stamped authorship,
  // rather than making application manufacture a new statement version.
  const authoredAt = input.candidate && changed ? changed.authoredAt : new Date().toISOString();
  // Defaults are part of the human's reviewed candidate, never boot writes or implicit consent.
  if (
    !input.candidate &&
    !currentDocument.statements.some((statement) =>
      statement.scope.resources.some(
        (resource) => resource.kind === 'container' && resource.container.kind === 'context-preset'
      )
    )
  ) {
    for (const id of ['owner-direct', 'workspace-members', 'agent-initiated']) {
      if (
        proposed.statements.some((statement) =>
          statement.scope.resources.some(
            (resource) =>
              resource.kind === 'container' &&
              resource.container.kind === 'context-preset' &&
              resource.container.id === id
          )
        )
      )
        continue;
      proposed.statements.push({
        id: `context-preset.${id}`,
        kind: 'permission',
        state: 'active',
        effect: 'allow',
        grant: { kind: 'ordinary' },
        author: { kind: 'human', id: input.actor.userId },
        authority: { kind: 'human', userId: input.actor.userId },
        authoredAt,
        scope: {
          subjects: [{ kind: 'human', id: input.actor.userId }],
          actions: ['workspace.configure'],
          resources: [
            {
              kind: 'container',
              container: { owner: { kind: 'server' }, kind: 'context-preset', id },
            },
          ],
        },
        lifetime: { anchor: { owner: { kind: 'server' }, kind: 'server', id: 'server' } },
      });
    }
  }
  const prepared = preparePolicyDocument({
    current: currentDocument,
    proposed,
    userId: input.actor.userId,
    now: authoredAt,
  });
  if (prepared.classification === 'unchanged')
    throw new RuntimeConfigFileServiceError(
      'configuration_changes_required',
      'Policy changes are required.',
      409
    );
  const changedIds = new Set([...prepared.diff.added, ...prepared.diff.changed]);
  const replacedIds = new Set([...prepared.diff.changed, ...prepared.diff.removed]);
  // E10's complete-diff ceiling includes the old constraint that a candidate removes or weakens.
  const priorRestrictions = currentDocument.statements.filter(
    (statement) =>
      replacedIds.has(statement.id) &&
      isActiveRestriction(statement) &&
      !preservesRestriction(
        statement,
        prepared.document.statements.find((candidate) => candidate.id === statement.id)
      )
  );
  for (const previous of priorRestrictions) {
    // currentDocument is validator-admitted; only exact removal gets the recovery exception.
    const removesExposureControl =
      prepared.diff.removed.includes(previous.id) &&
      previous.kind === 'permission' &&
      previous.scope.resources.some(
        (resource) =>
          resource.kind === 'container' && resource.container.kind === 'route-group-switch'
      );
    if (
      previous.scope.subjects.some(
        (subject) => subject.kind === 'human' && subject.id === input.actor.userId
      ) &&
      !removesExposureControl
    )
      throw new Error('Policy authors cannot widen their own authority.');
  }
  const affected = [
    ...prepared.document.statements.filter(
      (statement) =>
        changedIds.has(statement.id) &&
        statement.state !== 'inactive' &&
        // Adding a prohibition grants no effect or disclosure; current policy.write still applies.
        (statement.kind !== 'permission' || statement.effect === 'allow')
    ),
    ...priorRestrictions,
  ];
  for (const statement of affected) {
    // Finite maintenance and Goal delegation retain their dedicated authority owners.
    if (
      statement.kind !== 'binding' &&
      !(statement.kind === 'permission' && statement.grant.kind === 'ordinary')
    )
      continue;
    const scopes =
      statement.kind === 'binding'
        ? [statement.scope, statement.inputDisclosure]
        : [statement.scope];
    for (const scope of scopes) {
      for (const resource of scope.resources) {
        const userId = policyResourceUser(resource);
        const workspaceId = policyResourceWorkspace(resource);
        for (const operation of scope.actions) {
          const kernel = userId
            ? evaluateOwnedUserOperation(input.coreDb, input.actor, userId, operation, true)
            : workspaceId
              ? evaluateProductAuthorization(
                  input.coreDb,
                  input.actor,
                  { kind: 'workspace', workspaceId },
                  operation,
                  true
                )
              : resource.kind === 'container' && resource.container.owner.kind === 'server'
                ? evaluateProductAuthorization(
                    input.coreDb,
                    input.actor,
                    { kind: 'server' },
                    // The closed native grant delegates only this fixed Core consumer;
                    // its human author must own actual Server configuration authority.
                    resource.container.kind === 'containment-template' &&
                      operation === 'security.containment'
                      ? 'workspace.configure'
                      : operation,
                    true
                  )
                : null;
          if (kernel?.effect !== 'allow')
            throw new Error(
              statement.kind === 'binding'
                ? 'Policy binding input authority is unavailable.'
                : 'Policy mutation exceeds current resource authority.'
            );
        }
      }
    }
  }
  // Restrictions may precede discovery. Their exact-name uncertainty belongs to the confirmed candidate, not a grant.
  const warnings: PolicyConfigurationWarning[] = [];
  const changedToolConditions = new Set([...prepared.diff.added, ...prepared.diff.changed]);
  for (const statement of prepared.document.statements) {
    if (
      !changedToolConditions.has(statement.id) ||
      statement.kind !== 'permission' ||
      statement.state !== 'active' ||
      statement.grant.kind !== 'ordinary' ||
      statement.authority.kind !== 'human'
    )
      continue;
    for (const resource of statement.scope.resources) {
      if (resource.kind !== 'mcp-tool') continue;
      const tools =
        resource.serverId === OPENKIT_WORK_MCP_ID
          ? OPENKIT_WORK_TOOLS
          : resource.serverId === OPENKIT_GENERATIVE_MCP_ID
            ? OPENKIT_GENERATIVE_TOOLS
            : readCurrentMcpToolSchemaSnapshot({
                catalogEntryId: resource.serverId,
                pinnedSchemaSnapshotId: null,
                workspaceDb: input.repositoryWorkspaceDb(resource.workspaceId),
                workspaceId: resource.workspaceId,
              })?.tools;
      if (!tools?.some((tool) => tool.name === resource.toolName)) {
        if (statement.effect !== 'prohibit' && statement.effect !== 'require_approval')
          throw new RuntimeConfigFileServiceError(
            'policy_mcp_tool_unobserved',
            'MCP Tool has no admitted schema observation.',
            409
          );
        if (
          !warnings.some(
            (warning) =>
              warning.workspaceId === resource.workspaceId &&
              warning.serverId === resource.serverId &&
              warning.toolName === resource.toolName
          )
        )
          warnings.push({
            code: 'mcp_tool_unobserved',
            workspaceId: resource.workspaceId,
            serverId: resource.serverId,
            toolName: resource.toolName,
            message: `MCP Tool ${resource.serverId}/${resource.toolName} has not been observed in Workspace ${resource.workspaceId}; the statement applies when a Tool with this exact name is exposed.`,
          });
      }
    }
  }

  // Goal statements are projections of one joint Plan approval. Their owner
  // publishes and withdraws them; an unrelated Server candidate must preserve them.
  const currentGoals = currentDocument.statements.filter(
    (statement) => statement.kind === 'delegation'
  );
  const proposedGoals = prepared.document.statements.filter(
    (statement) => statement.kind === 'delegation'
  );
  if (
    currentGoals.length !== proposedGoals.length ||
    currentGoals.some(
      (previous) =>
        !proposedGoals.some(
          (statement) =>
            statement.id === previous.id && policyDigest(statement) === policyDigest(previous)
        )
    )
  )
    throw new RuntimeConfigFileServiceError(
      'policy_goal_owner_required',
      'Goal-domain changes require their Goal owner.',
      409
    );

  // Activation is a distinct human decision over previously observed exact shadow bytes.
  for (const binding of prepared.document.statements) {
    if (
      binding.kind !== 'binding' ||
      binding.participant.kind !== 'agent' ||
      binding.state !== 'active'
    )
      continue;
    // E9 Security Review only restricts the final Kernel result; it is not an agent approver.
    // Its unavailable decision route escalates instead of using the ordinary agent loop.
    if (
      binding.participant.id === 'security-review' &&
      binding.lifetime.anchor.owner.kind === 'server' &&
      binding.lifetime.anchor.kind === 'server' &&
      binding.lifetime.anchor.id === 'server' &&
      binding.mode === 'gate' &&
      binding.stage === 'decide' &&
      binding.failure === 'escalate-to-human'
    )
      continue;
    const previous = currentDocument.statements.find((s) => s.id === binding.id);
    if (previous && policyDigest(previous) === policyDigest(binding)) continue;
    const content = (value: typeof binding) => {
      const { state: _state, author: _author, authoredAt: _time, ...rest } = value;
      return rest;
    };
    if (
      previous?.kind !== 'binding' ||
      previous.state !== 'shadow' ||
      policyDigest(content(previous)) !== policyDigest(content(binding))
    )
      throw new RuntimeConfigFileServiceError(
        'policy_shadow_evidence_required',
        'Agent activation requires exact prior shadow evidence.',
        409
      );
    const anchor = binding.lifetime.anchor;
    if (anchor.owner.kind !== 'workspace')
      throw new RuntimeConfigFileServiceError(
        'policy_shadow_evidence_required',
        'Agent activation requires exact prior shadow evidence.',
        409
      );
    const workspaceId = anchor.owner.workspaceId;
    const db = input.repositoryWorkspaceDb(workspaceId);
    const events = listWorkspaceAuditEvents(db, workspaceId);
    const completed = listExportableWorkspacePermissionDecisions(db, workspaceId).some(
      (decision) =>
        decision.mediation?.role === 'gate' &&
        decision.mediation.binding?.id === previous.id &&
        decision.mediation.binding.digest === policyDigest(previous) &&
        events.some(
          (event) =>
            event.id === decision.auditEventId &&
            event.permissionDecisionId === decision.decisionId &&
            event.policyInvocation?.outcome === 'completed' &&
            event.policyInvocation.binding.digest === policyDigest(previous) &&
            event.policyInvocation.policyRevision === decision.policySnapshotId
        )
    );
    if (!completed)
      throw new RuntimeConfigFileServiceError(
        'policy_shadow_evidence_required',
        'Agent activation requires exact prior shadow evidence.',
        409
      );
  }

  const proposal = PolicyWriteProposalV1Schema.parse({
    schemaVersion: 1,
    proposer: { kind: 'human', id: input.actor.userId },
    rationale: input.request.changes.rationale,
    baseRevision: policyDigest(currentDocument),
    proposed: prepared.document,
    validation: 'valid',
  });
  if (input.candidate && policyDigest(input.candidate) !== policyDigest(proposal))
    throw new RuntimeConfigFileServiceError(
      'configuration_candidate_conflict',
      'Policy candidate changed during revalidation.',
      409
    );
  const nextPolicy = {
    ...(raw.policy as Record<string, unknown> | undefined),
    mediation: prepared.document,
  };
  const content = `${JSON.stringify({ ...raw, policy: nextPolicy }, null, 2)}\n`;
  const validation = input.files.validate({
    files: [{ id: 'server.jsonc', content }],
    mode: 'safe',
  });
  if (!validation.valid)
    throw new RuntimeConfigFileServiceError(
      'configuration_validation_failed',
      'Policy configuration validation failed.',
      409
    );
  // Reuse the native validation plan's warning channel without making it part of Policy authority.
  validation.plan.warnings.push(...warnings.map(({ code, message }) => ({ code, message })));
  return {
    warnings,
    plan: validation.plan,
    current: { read, value: currentDocument },
    changes: { proposed: prepared.document, rationale: input.request.changes.rationale },
    before: currentDocument,
    after: prepared.document,
    content,
    policyProposal: proposal,
    restartRequired: runtimeConfigCandidateRequiresRestart(validation.plan),
  };
}

/** Proved absence of an admitted change for the loaded Policy revision. */
export class PolicyDocumentNotAdmitted extends Error {}

/** Loaded bytes need their original human decision or an exact settled native restriction on that base. */
export function readAdmittedPolicyDocument(
  coreDb: CoreDb,
  input: unknown,
  dependencyFailure?: 'throw'
): PolicyDocumentV1 {
  const document = validatePolicyDocument(input ?? EMPTY_POLICY_DOCUMENT);
  if (!document.statements.some((statement) => statement.state !== 'inactive')) return document;
  const decisions = listServerPermissionDecisions(coreDb);
  let current = document;
  for (let depth = 0; depth <= SECURITY_CONTAINMENT_LIMITS.currentServer; depth++) {
    if (!current.statements.some((statement) => statement.state !== 'inactive')) return document;
    const revision = policyDigest(current);
    const admitted = decisions.some((decision) => {
      const context = decision.contextSummary as { operation?: unknown } | null;
      const resource = decision.resourceSummary as { policyRevision?: unknown } | null;
      return (
        decision.action === 'workspace.configure' &&
        context?.operation === 'policy.write' &&
        decision.result === 'allow' &&
        resource?.policyRevision === revision
      );
    });
    if (admitted) return document;
    // Peel only a native-verified exact single restriction, never an unproved changed grant.
    const quarantines = current.statements.filter(
      (statement) =>
        statement.kind === 'permission' &&
        statement.state === 'active' &&
        statement.effect === 'prohibit' &&
        statement.lifetime.anchor.kind === 'quarantine'
    );
    if (quarantines.length > SECURITY_CONTAINMENT_LIMITS.currentServer) break;
    let previous: PolicyDocumentV1 | null = null;
    for (const quarantine of quarantines) {
      let original: ReturnType<typeof readExecutionJournalInvocation>;
      try {
        original = readExecutionJournalInvocation(coreDb, {
          execution: { owner: { kind: 'server' }, executionId: quarantine.id },
          stepId: 'quarantine',
        });
      } catch (cause) {
        if (dependencyFailure === 'throw') throw cause;
        continue;
      }
      const before = {
        schemaVersion: 1 as const,
        statements: current.statements.filter((statement) => statement.id !== quarantine.id),
      };
      if (
        original.state !== 'completed' ||
        original.control.definitionVersion !== 'containment' ||
        original.control.kind !== 'fence' ||
        original.carriage.operation !== 'policy.write' ||
        original.control.workId !== quarantine.lifetime.anchor.id ||
        !original.control.outputRefs.includes(`policy:${revision}`) ||
        !original.control.outputRefs.includes(`quarantine:${quarantine.id}`) ||
        !original.control.authorityRefs.includes(policyDigest(before)) ||
        !decisions.some(
          (decision) =>
            decision.decisionId === original.control.permittingDecisionRef &&
            decision.action === 'security.containment' &&
            decision.result === 'allow'
        )
      )
        continue;
      previous = before;
      break;
    }
    if (!previous) break;
    current = previous;
  }
  throw new PolicyDocumentNotAdmitted(
    'Loaded Policy revision has no admitted native Policy change.'
  );
}

/** Records the current human admission before the existing file writer can persist Policy. */
export async function recordPolicyWriteDecision(input: {
  readonly coreDb: CoreDb;
  readonly actor: Actor;
  readonly candidate: { readonly artifactId: string; readonly contentDigest: string };
  readonly proposal: z.infer<typeof PolicyWriteProposalV1Schema>;
  readonly requestId: string;
  readonly threadId: string;
  readonly turnId: string;
}) {
  // The same current authority owns both preparation and the post-publication check.
  const currentAuthorization = () => {
    const administrator = requireCurrentDeploymentAdmin(input.coreDb, input.actor);
    const kernel = evaluateProductAuthorization(
      input.coreDb,
      input.actor,
      { kind: 'server' },
      'workspace.configure',
      true
    );
    return {
      kernel,
      authorizationRevision: policyDigest({
        administrator,
        credentialKind: input.actor.kind,
        operation: 'workspace.configure',
        kernel,
      }),
    };
  };
  const { kernel, authorizationRevision } = currentAuthorization();
  const policyRevision = input.proposal.baseRevision;
  const approval = {
    proposalDigest: input.candidate.contentDigest,
    policyRevision,
    authorizationRevision,
  };
  const subject = {
    principal: { kind: 'human' as const, id: input.actor.userId },
    onBehalfOf: null,
    actor: { kind: 'user' as const, id: input.actor.userId },
    process: null,
    credentialKind: input.actor.kind,
    responsibleHumanId: input.actor.userId,
  };
  const decisionId = allocateEntityId('pd');
  await recordProductPermissionDecision({
    coreDb: input.coreDb,
    decisionId,
    ownerScope: 'server',
    action: 'workspace.configure',
    result: kernel.effect,
    reasonCode: kernel.effect === 'allow' ? 'granted' : 'not_granted',
    policyEngineVersion: 'nanocore-policy:v1',
    policySnapshotId: policyRevision,
    subjectSummary: {
      principal: subject.principal,
      responsibleHumanId: subject.responsibleHumanId,
    },
    resourceSummary: {
      kind: 'policy',
      policyRevision: policyDigest(input.proposal.proposed),
      candidateArtifactId: input.candidate.artifactId,
    },
    contextSummary: {
      operation: 'policy.write',
      requestId: input.requestId,
      threadId: input.threadId,
      turnId: input.turnId,
    },
    enforcementPoint: 'policy.write@decide',
    mediation: {
      operation: 'policy.write',
      stage: 'decide',
      proposalDigest: approval.proposalDigest,
      authorizationRevision: approval.authorizationRevision,
      subject,
      role: 'final',
      kernel: { effect: kernel.effect, reason: kernel.reasons[0]?.code ?? 'not_granted' },
      invocations: [],
      consumedStatements: [],
    },
    auditActor: subject.actor,
  });
  if (kernel.effect !== 'allow') throw new Error('Policy write was not granted.');
  if (currentAuthorization().authorizationRevision !== authorizationRevision)
    throw new Error('Policy write was not granted.');
  return { decisionId, approval };
}
