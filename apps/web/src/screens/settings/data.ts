import type { CoreClient, WorkspaceRecord } from '@openkit/core-client';
import { ApiCallError, createRequestId } from '@openkit/core-client';
import type { ActorRef } from '@openkit/protocol';
import {
  type QueryClient,
  useInfiniteQuery,
  useMutation,
  useMutationState,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { useCallback, useEffect } from 'react';
import { useCoreClient } from '../../app/core-client';
import { operationFailure } from '../../app/operation-failure';
import { useObservedQuery } from '../../primitives';
import { accountGeneration } from '../account/generation';
import { accountAdmissionKey } from '../account/session';
import {
  chatKeys,
  useCurrentWorkspaceId,
  useWorkspaceSummaries,
  useWorkspaces,
  type WorkspaceAdmission,
} from '../chat/data';
import { useWorkspaceStore } from '../workspace-store';
import { projectSafeValue } from './secret-safe';

/**
 * Settings data hooks (WP-7). Live Settings screens read through `@openkit/core-client` under
 * TanStack Query. Sensitive-adjacent payloads are projected through `projectSafeValue` before
 * they leave these hooks.
 */
export const settingsKeys = {
  workspace: (workspaceId: string) => ['settings', 'workspace', workspaceId] as const,
  vault: (workspaceId: string) => ['settings', 'vault', workspaceId] as const,
  evidenceBundles: (workspaceId: string) => ['settings', 'evidence-bundles', workspaceId] as const,
  runtimeEvidence: (workspaceId: string) => ['settings', 'runtime-evidence', workspaceId] as const,
  aepSnapshots: (workspaceId: string) => ['settings', 'aep-snapshots', workspaceId] as const,
  aepSnapshot: (workspaceId: string, snapshotId: string) =>
    ['settings', 'aep-snapshot', workspaceId, snapshotId] as const,
  usage: (workspaceId: string) => ['settings', 'usage', workspaceId] as const,
  aiInterface: ['settings', 'ai-interface'] as const,
  unarchiveMutation: (callerKey: string, workspaceId: string) =>
    ['settings', 'workspace-unarchive', callerKey, workspaceId] as const,
};

/** One bounded governance page. Omitted limit returns the whole remainder. */
export const GOVERNANCE_PAGE_LIMIT = 50;

/**
 * One governance page's continuation.
 *
 * A missing, empty, or repeated cursor stops that read. The cursor stays opaque.
 * `null` means the read is finished and must not be requested again.
 */
function nextGovernanceCursor(
  nextCursor: string | null | undefined,
  pageParam: string | null | undefined,
  previousCursors: readonly (string | null | undefined)[]
): string | null {
  if (typeof nextCursor !== 'string' || nextCursor.length === 0) return null;
  if (typeof pageParam === 'string' && nextCursor === pageParam) return null;
  if (previousCursors.includes(nextCursor)) return null;
  return nextCursor;
}

function governancePageInput(cursor: string | null | undefined) {
  return {
    limit: GOVERNANCE_PAGE_LIMIT,
    ...(typeof cursor === 'string' ? { cursor } : {}),
  };
}

type GovernanceCursors = {
  usage?: string | null;
  audit?: string | null;
  permission?: string | null;
};

/** Server selectors for one evidence read. A continuation repeats these exact fields. */
export type EvidenceSelectors = {
  turnId?: string;
  capabilityCallId?: string;
  itemId?: string;
};

export function evidenceSelectors(search: string): EvidenceSelectors {
  const params = new URLSearchParams(search);
  const turnId = params.get('turnId')?.trim() ?? '';
  const capabilityCallId = params.get('capabilityCallId')?.trim() ?? '';
  const itemId = params.get('itemId')?.trim() ?? '';
  return {
    ...(turnId.length > 0 ? { turnId } : {}),
    ...(capabilityCallId.length > 0 ? { capabilityCallId } : {}),
    ...(itemId.length > 0 ? { itemId } : {}),
  };
}

function wireSelectors(selectors: EvidenceSelectors) {
  return {
    ...(selectors.turnId ? { turnId: selectors.turnId } : {}),
    ...(selectors.capabilityCallId ? { capabilityCallId: selectors.capabilityCallId } : {}),
    ...(selectors.itemId ? { itemId: selectors.itemId } : {}),
  };
}

/** Re-export workspace selection for General settings. */
export { useCurrentWorkspaceId, useWorkspaceSummaries, useWorkspaces };

/** Fixed provider-subscription inventory from `operations['provider-subscription.provider-list']`. */
export type ProviderSubscriptionsPayload = Awaited<
  ReturnType<CoreClient['operations']['provider-subscription.provider-list']>
>;
/** One descriptor from the fixed provider-subscription inventory. */
export type ProviderSubscriptionDescriptor = ProviderSubscriptionsPayload['providers'][number];
/** Provider-scoped account list from `operations['provider-subscription.account-list']`. */
export type ProviderSubscriptionAccountsPayload = Awaited<
  ReturnType<CoreClient['operations']['provider-subscription.account-list']>
>;
/** Bounded account quota from `operations['provider-subscription.account-quota']`. */
export type ProviderSubscriptionQuotaPayload = Awaited<
  ReturnType<CoreClient['operations']['provider-subscription.account-quota']>
>;
type AvailableQuotaPayload = Extract<
  ProviderSubscriptionQuotaPayload,
  { availability: 'available' }
>;
/** Safe quota window copied from the public available payload. */
export interface ConnectedAppQuotaWindow {
  id: string;
  /** Positive provider-reported duration, omitted when absent. */
  limitWindowSeconds?: number;
  usedPercent: number | null;
  remainingPercent: number | null;
  periodType: 'weekly' | 'monthly' | null;
  startsAt: string | null;
  resetsAt: string | null;
}
/** Safe billing amounts copied from an available quota payload. */
export interface ConnectedAppBilling {
  currency: 'USD';
  prepaidBalanceCents: number | null;
  onDemandUsedCents: number | null;
  onDemandCapCents: number | null;
  sharedAllowance: boolean | null;
}

/** Codex-only held posture copied from a bounded quota observation. */
export type ConnectedAppCodexHeldReason =
  | 'spend_control_reached'
  | 'overage_limit_reached'
  | 'rate_limit_reached'
  | 'not_allowed';

/** One banked Codex reset credit entry when the provider supplied the list. */
export interface ConnectedAppResetCreditEntry {
  id: string;
  resetType: string;
  expiresAt: string | null;
}

/** Codex-only quota details; absent fields stay unknown rather than zero. */
export interface ConnectedAppCodexQuotaDetails {
  creditsHasCredits: boolean | null;
  creditsUnlimited: boolean | null;
  creditsBalance: string | null;
  resetAvailableCount: number | null;
  resetSoonestExpiresAt: string | null;
  resetEntries: ConnectedAppResetCreditEntry[] | null;
  heldReason: ConnectedAppCodexHeldReason | null;
  activeUntil: string | null;
}

/** Stored Codex settings before effective defaults; omitted on xAI rows. */
export interface ConnectedAppCodexSettingsStored {
  codexAutoUseWeeklyReset?: boolean;
  codexAutoUseExpiringReset?: boolean;
  codexUseCredits?: boolean;
}

/**
 * Projects effective Codex account settings using the same absence defaults as account reads.
 *
 * @param account Stored optional booleans from an account projection, if any.
 * @returns Effective weekly, expiring and credit-use settings.
 */
export function effectiveCodexSubscriptionSettings(
  account: ConnectedAppCodexSettingsStored | undefined
): Required<ConnectedAppCodexSettingsStored> {
  return {
    codexAutoUseWeeklyReset: account?.codexAutoUseWeeklyReset ?? true,
    codexAutoUseExpiringReset: account?.codexAutoUseExpiringReset ?? true,
    codexUseCredits: account?.codexUseCredits ?? false,
  };
}

/** Safe connected-app row for the Gateway surface. */
export interface ConnectedAppRow {
  readSet: ProviderSubscriptionAccountsPayload['accounts'][number]['readSet'];
  identity: string;
  accountSlotId: string;
  displayName: string;
  status: ProviderSubscriptionAccountsPayload['accounts'][number]['status'];
  accountLabel: string | null;
  planLabel: string | null;
  boundProviderCount: number;
  /** Account-owned inference observations, independent of the live quota response. */
  inferenceObservation?: ProviderSubscriptionAccountsPayload['accounts'][number]['inferenceObservation'];
  quotaAvailability: ProviderSubscriptionQuotaPayload['availability'] | null;
  quotaPlanType: string | null;
  quotaSubscriptionActive: boolean | null;
  quotaAccountObservedAt: string | null;
  quotaObservedAt: string | null;
  quotaRetryAfter: string | null;
  quotaWindows: ConnectedAppQuotaWindow[];
  quotaBilling: ConnectedAppBilling | null;
  quotaCodex: ConnectedAppCodexQuotaDetails;
  codexAutoUseWeeklyReset?: boolean;
  codexAutoUseExpiringReset?: boolean;
  codexUseCredits?: boolean;
  verificationUrl: string | null;
  userCode: string | null;
  interactionId: string | null;
  message: string | null;
  updatedAt: string;
}

/** Safe provider section for the Gateway surface. */
export interface ConnectedAppProviderRow {
  subscriptionProviderId: ProviderSubscriptionDescriptor['subscriptionProviderId'];
  displayName: string;
  accounts: ConnectedAppRow[];
}

/** Secret-safe Vault reference metadata exposed to the Settings screen. */
export interface VaultReferenceRow {
  peopleMaySee?: boolean;
  referenceId: string;
  secretKind: string;
  currentVersion: number;
  status: string;
}

/** Secret-safe Vault grant metadata exposed to the Settings screen. */
export interface VaultGrantRow {
  grantId: string;
  vaultReferenceId: string;
  subjectSummary: string | null;
  allowedInjectionPaths: string[];
  lifetime: string;
  status: string;
}

/** Secret-safe Vault-use evidence exposed to the Settings screen. */
export interface VaultUseRow {
  useId: string;
  vaultReferenceId: string;
  resolvingPath: string;
  outcome: string;
  usedAt: string;
}

/** Bounded live Vault projection for board 15. */
export interface VaultProjection {
  references: VaultReferenceRow[];
  grants: VaultGrantRow[];
  uses: VaultUseRow[];
}

/** Product-safe evidence-bundle summary exposed to Diagnostics. */
export interface EvidenceBundleRow {
  id: string;
  summary: string;
}

/** Product-safe runtime-evidence summary exposed to Diagnostics. */
export interface RuntimeEvidenceRow {
  id: string;
  summary: string;
}

/** Product-safe Agent Environment Package snapshot list identity. */
export interface AepSnapshotListRow {
  snapshotId: string;
  turnId: string;
}

/** Product-safe Agent Environment Package snapshot detail. */
export interface AepSnapshotDetailRow {
  snapshotId: string;
  packageId: string;
  runtimeKind: string;
  workspaceId: string;
  threadId: string;
  turnId: string;
  skills: { id: string; digest: string; selectionSource: string | null }[] | null;
}

/** Whitelisted capability-call metadata exposed to Usage & audit. */
export interface CapabilityUsageCallRow {
  id: string;
  family: string;
  operation: string;
  status: string;
  summary: string | null;
  startedAt?: string;
  /** Recorded lineage for the From line. Absent when the call recorded none. */
  threadId: string | null;
  turnId: string | null;
}

/** Whitelisted metering metadata exposed to Usage & audit. */
export interface UsageRecordRow {
  id: string;
  category: string;
  unit: string;
  quantity: number;
  measurement: string;
  modelId: string | null;
  recordedAt?: string;
  workspaceId: string | null;
  /** Recorded lineage for the From line. Absent when the record recorded none. */
  threadId: string | null;
  turnId: string | null;
}

/** Whitelisted typed Action link attached only to surviving Workspace audit rows. */
export interface AuditActionLinkDisplay {
  eventId: string;
  requestId: string;
  operation: 'action.read' | 'action.call';
  threadId: string | null;
  turnId: string | null;
  actor: Pick<ActorRef, 'kind' | 'id'>;
  representedPerson: string;
  pin?: {
    keyOrigin: 'connector' | 'app' | 'mcp';
    entryId: string;
    actionId: string;
    version: string;
    bindingRevision: number;
  };
  targetKeys?: readonly string[];
  gate?: {
    approvalRequestId: string;
    state: string;
    resolution: 'granted' | 'denied' | null;
    ending: string | null;
    disposition: string | null;
    answer?: {
      eventId: string;
      actor: Pick<ActorRef, 'kind' | 'id'>;
    };
  };
  call?: {
    capabilityCallId: string;
    admitEventId: string;
    finishEventId?: string;
    status: string;
    errorCode: string | null;
    resultOmittedReason?: 'result_too_large';
    destinationObservation?: 'http-202-accepted';
    destinationObservationUnavailable?: true;
  };
  incomplete?: 'missing' | 'ambiguous' | 'unavailable';
}

/** Whitelisted audit metadata shared by the separate Workspace and server surfaces. */
export interface AuditEventDisplayRow {
  id: string;
  category: string;
  action: string;
  outcome: string;
  summary: string;
  /** Recorded identity only; responsible-User and display-name metadata are not projected. */
  actor: Pick<ActorRef, 'kind' | 'id'> | null;
  /** Recorded hand-over path only, nearest first; omitted when absent. */
  delegatedBy?: readonly Pick<ActorRef, 'kind' | 'id'>[];
  /** Recorded coordinates only; a Thread link requires both without a selected-Workspace fallback. */
  workspaceId: string | null;
  threadId: string | null;
  turnId: string | null;
  requestId: string | null;
  capabilityCallId?: string | null;
  /** Typed Workspace-only Action link from `audit.workspace-list.actionLinks`; never attached to Server events. */
  actionLink?: AuditActionLinkDisplay;
  /** occurredAt when recorded, otherwise createdAt; omitted when neither was supplied. */
  recordedAt?: string;
}

/** Whitelisted permission metadata shared by the separate Workspace and server surfaces. */
export interface PermissionDecisionDisplayRow {
  decisionId: string;
  action: string;
  result: string;
  /** createdAt when the decision recorded one; omitted when absent. */
  createdAt?: string;
}

/** Bounded selected-Workspace projection for board 17. */
export interface UsageAndAuditProjection {
  capabilityCalls: CapabilityUsageCallRow[];
  usageRecords: UsageRecordRow[];
  auditEvents: AuditEventDisplayRow[];
  permissionDecisions: PermissionDecisionDisplayRow[];
}

/**
 * Projects the three Workspace Vault reads through the shared redaction seam and an
 * explicit display whitelist.
 *
 * @param references Workspace Vault reference response.
 * @param grants Workspace Vault grant response.
 * @param uses Workspace Vault-use response.
 * @returns Secret-safe metadata needed by the Vault screen and nothing else.
 */
export function projectVault(
  references: Awaited<ReturnType<CoreClient['operations']['vault.reference-list']>>,
  grants: Awaited<ReturnType<CoreClient['operations']['vault.grant-list']>>,
  uses: Awaited<ReturnType<CoreClient['operations']['vault.use-list']>>
): VaultProjection {
  return {
    references: references.items.map((reference) => ({
      ...(reference.peopleMaySee ? { peopleMaySee: true } : {}),
      referenceId: projectSafeValue(reference.referenceId) as string,
      secretKind: projectSafeValue(reference.secretKind) as string,
      currentVersion: reference.currentVersion,
      status: projectSafeValue(reference.status) as string,
    })),
    grants: grants.items.map((grant) => ({
      grantId: projectSafeValue(grant.grantId) as string,
      vaultReferenceId: projectSafeValue(grant.vaultReferenceId) as string,
      subjectSummary:
        grant.subjectSummary === null ? null : (projectSafeValue(grant.subjectSummary) as string),
      allowedInjectionPaths: projectSafeValue(grant.allowedInjectionPaths) as string[],
      lifetime: projectSafeValue(grant.lifetime) as string,
      status: projectSafeValue(grant.status) as string,
    })),
    uses: uses.vaultUseRecords.map((use) => ({
      useId: projectSafeValue(use.useId) as string,
      vaultReferenceId: projectSafeValue(use.vaultReferenceId) as string,
      resolvingPath: projectSafeValue(use.resolvingPath) as string,
      outcome: projectSafeValue(use.outcome) as string,
      usedAt: projectSafeValue(use.usedAt) as string,
    })),
  };
}

/**
 * Projects Workspace evidence bundles to product-safe summaries.
 *
 * @param bundles Workspace evidence-bundle response.
 * @returns Summary rows with no locators, session ids, or secret-named fields.
 */
export function projectEvidenceBundles(
  bundles: Awaited<ReturnType<CoreClient['operations']['evidence.bundle-list']>>
): EvidenceBundleRow[] {
  return bundles.evidenceBundles.map((bundle) => ({
    id: projectSafeValue(bundle.id) as string,
    summary: projectSafeValue(bundle.summary) as string,
  }));
}

/**
 * Projects Workspace runtime evidence to product-safe summaries.
 *
 * @param evidence Workspace runtime-evidence response.
 * @returns Summary rows with no stdout, locators, or session ids.
 */
export function projectRuntimeEvidence(
  evidence: Awaited<ReturnType<CoreClient['operations']['evidence.runtime-list']>>
): RuntimeEvidenceRow[] {
  return evidence.runtimeEvidence.map((record) => ({
    id: projectSafeValue(record.id) as string,
    summary: projectSafeValue(record.summary) as string,
  }));
}

/**
 * Projects Agent Environment Package snapshot list identities.
 *
 * @param snapshots Workspace AEP snapshot list response.
 * @returns Snapshot and owning Turn identities only; detail bodies stay unloaded.
 */
export function projectAepSnapshots(
  snapshots: Awaited<ReturnType<CoreClient['operations']['environment.snapshot-list']>>
): AepSnapshotListRow[] {
  return snapshots.items.map((item) => ({
    snapshotId: projectSafeValue(item.snapshotId) as string,
    turnId: projectSafeValue(item.turnId) as string,
  }));
}

/**
 * Projects one Agent Environment Package snapshot detail from an explicit secret-safe
 * whitelist of schema fields. The nested snapshot blob is never copied into the projection.
 *
 * @param record Exact AEP snapshot read response.
 * @returns Package and Turn identities plus the recorded Skill selection whitelist.
 */
export function projectAepSnapshotDetail(
  record: Awaited<ReturnType<CoreClient['operations']['environment.snapshot-read']>>
): AepSnapshotDetailRow {
  const entries: unknown = record.snapshot.supply?.skills;
  const skills: AepSnapshotDetailRow['skills'] =
    Array.isArray(entries) &&
    entries.every(
      (skill) => typeof skill?.id === 'string' && typeof skill?.integrity?.sha256 === 'string'
    )
      ? entries.map((skill) => ({
          id: projectSafeValue(skill.id) as string,
          digest: projectSafeValue(skill.integrity.sha256) as string,
          selectionSource: ['pin', 'setup', 'run', 'current'].includes(skill.selectionSource)
            ? skill.selectionSource
            : null,
        }))
      : null;
  return {
    snapshotId: projectSafeValue(record.snapshotId) as string,
    packageId: projectSafeValue(record.packageId) as string,
    runtimeKind: projectSafeValue(record.runtimeKind) as string,
    workspaceId: projectSafeValue(record.workspaceId) as string,
    threadId: projectSafeValue(record.threadId) as string,
    turnId: projectSafeValue(record.turnId) as string,
    skills,
  };
}

/**
 * Projects the three Workspace usage and audit reads through redaction and an explicit display
 * whitelist.
 *
 * @param usage Workspace capability-call and usage response.
 * @param audit Workspace audit-event response.
 * @param decisions Workspace permission-decision response.
 * @returns Safe selected-Workspace evidence needed by the screen and nothing else.
 */
export function projectUsageAndAudit(
  usage: Awaited<ReturnType<CoreClient['operations']['usage.read']>>,
  audit: Awaited<ReturnType<CoreClient['operations']['audit.workspace-list']>>,
  decisions: Awaited<ReturnType<CoreClient['operations']['permission.workspace-list']>>
): UsageAndAuditProjection {
  return {
    capabilityCalls: usage.capabilityCalls.map((call) => ({
      id: projectSafeValue(call.id) as string,
      family: projectSafeValue(call.family) as string,
      operation: projectSafeValue(call.operation) as string,
      status: projectSafeValue(call.status) as string,
      summary: call.summary === null ? null : (projectSafeValue(call.summary) as string),
      startedAt: recordedInstant(call.startedAt),
      threadId: recordedId(call.threadId),
      turnId: recordedId(call.turnId),
    })),
    usageRecords: usage.usageRecords.map((record) => ({
      id: projectSafeValue(record.id) as string,
      category: projectSafeValue(record.category) as string,
      unit: projectSafeValue(record.unit) as string,
      quantity: record.quantity,
      measurement: usageMeasurement(record.source),
      modelId: record.modelId ? (projectSafeValue(record.modelId) as string) : null,
      recordedAt: recordedInstant(record.recordedAt),
      workspaceId: recordedId(record.workspaceId),
      threadId: recordedId(record.threadId),
      turnId: recordedId(record.turnId),
    })),
    ...projectAuditAndDecisions(audit, decisions, audit.actionLinks),
  };
}

/** Labels only known Gateway measurements; other producers keep a neutral label. */
function usageMeasurement(source: string | null): string {
  switch (source) {
    case 'llm-gateway-adapter-reported:input':
      return 'Input';
    case 'llm-gateway-adapter-reported:output':
      return 'Output';
    case 'llm-gateway-adapter-reported:cache_read':
      return 'Cache read';
    case 'llm-gateway-adapter-reported:cache_write':
      return 'Cache write';
    case 'llm-gateway-adapter-reported:total':
      return 'Total';
    case 'llm-gateway-adapter-reported:cost_estimate':
      return 'Estimated cost';
    default:
      return 'Recorded usage';
  }
}

/** Returns a redacted recorded instant, or nothing when the producer omitted one. */
function recordedInstant(value: unknown): string | undefined {
  return typeof value === 'string' && value !== ''
    ? (projectSafeValue(value) as string)
    : undefined;
}

/** Returns a redacted recorded id, or null when the producer omitted one. */
function recordedId(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? (projectSafeValue(value) as string) : null;
}

/**
 * Whitelists and redacts recorded audit identity, lineage and decision metadata before query caching.
 * @param audit Server or Workspace audit response.
 * @param decisions Server or Workspace permission response.
 * @param actionLinks Typed Workspace-only Action links from `audit.workspace-list`, omitted for Server audit.
 * @returns Only fields displayed by the read-only evidence rows.
 */
function projectAuditAndDecisions(
  audit: Awaited<ReturnType<CoreClient['operations']['audit.server-list']>>,
  decisions: {
    permissionDecisions: readonly {
      decisionId: string;
      action: string;
      result: string;
      createdAt?: string;
    }[];
  },
  actionLinks?: Awaited<ReturnType<CoreClient['operations']['audit.workspace-list']>>['actionLinks']
): Pick<UsageAndAuditProjection, 'auditEvents' | 'permissionDecisions'> {
  const survivingEventIds = new Set(audit.auditEvents.map((event) => event.id));
  const actionLinksByEventId = projectActionLinks(actionLinks, survivingEventIds);
  return {
    auditEvents: audit.auditEvents.map((event) => {
      const actionLink = event.workspaceId ? actionLinksByEventId.get(event.id) : undefined;
      return {
        id: projectSafeValue(event.id) as string,
        category: projectSafeValue(event.category) as string,
        action: projectSafeValue(event.action) as string,
        outcome: projectSafeValue(event.outcome) as string,
        summary: projectSafeValue(event.summary) as string,
        actor: event.actor
          ? { kind: event.actor.kind, id: projectSafeValue(event.actor.id) as string }
          : null,
        ...(event.delegatedBy && event.delegatedBy.length > 0
          ? {
              delegatedBy: event.delegatedBy.map((entry) => ({
                kind: entry.kind,
                id: projectSafeValue(entry.id) as string,
              })),
            }
          : {}),
        workspaceId: projectSafeValue(event.workspaceId ?? null) as string | null,
        threadId: projectSafeValue(event.threadId ?? null) as string | null,
        turnId: projectSafeValue(event.turnId ?? null) as string | null,
        requestId: projectSafeValue(event.requestId ?? null) as string | null,
        capabilityCallId: recordedId(event.capabilityCallId),
        ...(actionLink ? { actionLink } : {}),
        recordedAt: recordedInstant(event.occurredAt) ?? recordedInstant(event.createdAt),
      };
    }),
    permissionDecisions: decisions.permissionDecisions.map((decision) => ({
      decisionId: projectSafeValue(decision.decisionId) as string,
      action: projectSafeValue(decision.action) as string,
      result: projectSafeValue(decision.result) as string,
      createdAt: recordedInstant(decision.createdAt),
    })),
  };
}

function asObject(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function projectActor(raw: unknown): Pick<ActorRef, 'kind' | 'id'> | null {
  const actor = asObject(raw);
  if (!actor || typeof actor.kind !== 'string' || typeof actor.id !== 'string' || !actor.id) {
    return null;
  }
  const kind = actor.kind as ActorRef['kind'];
  return { kind, id: projectSafeValue(actor.id) as string };
}

function projectActionLinkPin(raw: unknown): AuditActionLinkDisplay['pin'] | undefined {
  const pin = asObject(raw);
  if (!pin || typeof pin.version !== 'string' || !pin.version) return undefined;
  if (
    typeof pin.bindingRevision !== 'number' ||
    !Number.isSafeInteger(pin.bindingRevision) ||
    pin.bindingRevision < 0
  ) {
    return undefined;
  }
  const key = asObject(pin.key);
  if (!key) return undefined;
  if (
    key.origin === 'connector' &&
    typeof key.entryId === 'string' &&
    key.entryId &&
    typeof key.actionId === 'string' &&
    key.actionId
  ) {
    return {
      keyOrigin: 'connector',
      entryId: projectSafeValue(key.entryId) as string,
      actionId: projectSafeValue(key.actionId) as string,
      version: projectSafeValue(pin.version) as string,
      bindingRevision: pin.bindingRevision,
    };
  }
  if (
    key.origin === 'app' &&
    typeof key.appId === 'string' &&
    key.appId &&
    typeof key.actionId === 'string' &&
    key.actionId
  ) {
    return {
      keyOrigin: 'app',
      entryId: projectSafeValue(key.appId) as string,
      actionId: projectSafeValue(key.actionId) as string,
      version: projectSafeValue(pin.version) as string,
      bindingRevision: pin.bindingRevision,
    };
  }
  if (
    key.origin === 'mcp' &&
    typeof key.serverId === 'string' &&
    key.serverId &&
    typeof key.toolName === 'string' &&
    key.toolName
  ) {
    return {
      keyOrigin: 'mcp',
      entryId: projectSafeValue(key.serverId) as string,
      actionId: projectSafeValue(key.toolName) as string,
      version: projectSafeValue(pin.version) as string,
      bindingRevision: pin.bindingRevision,
    };
  }
  return undefined;
}

function projectActionLinkGate(raw: unknown): AuditActionLinkDisplay['gate'] | undefined {
  const gate = asObject(raw);
  if (
    !gate ||
    typeof gate.approvalRequestId !== 'string' ||
    !gate.approvalRequestId ||
    typeof gate.state !== 'string' ||
    !gate.state
  ) {
    return undefined;
  }
  const resolution =
    gate.resolution === 'granted' || gate.resolution === 'denied' ? gate.resolution : null;
  const ending = typeof gate.ending === 'string' && gate.ending ? gate.ending : null;
  const disposition =
    typeof gate.disposition === 'string' && gate.disposition ? gate.disposition : null;
  let answer: NonNullable<AuditActionLinkDisplay['gate']>['answer'];
  const rawAnswer = asObject(gate.answer);
  if (rawAnswer && typeof rawAnswer.eventId === 'string' && rawAnswer.eventId) {
    const actor = projectActor(rawAnswer.actor);
    if (actor) {
      answer = { eventId: projectSafeValue(rawAnswer.eventId) as string, actor };
    }
  }
  return {
    approvalRequestId: projectSafeValue(gate.approvalRequestId) as string,
    state: projectSafeValue(gate.state) as string,
    resolution,
    ending: ending ? (projectSafeValue(ending) as string) : null,
    disposition: disposition ? (projectSafeValue(disposition) as string) : null,
    ...(answer ? { answer } : {}),
  };
}

function projectActionLinkCall(raw: unknown): AuditActionLinkDisplay['call'] | undefined {
  const call = asObject(raw);
  if (
    !call ||
    typeof call.capabilityCallId !== 'string' ||
    !call.capabilityCallId ||
    typeof call.admitEventId !== 'string' ||
    !call.admitEventId ||
    typeof call.status !== 'string' ||
    !call.status
  ) {
    return undefined;
  }
  const finishEventId =
    typeof call.finishEventId === 'string' && call.finishEventId
      ? (projectSafeValue(call.finishEventId) as string)
      : undefined;
  const errorCode =
    typeof call.errorCode === 'string' && call.errorCode
      ? (projectSafeValue(call.errorCode) as string)
      : null;
  const resultOmittedReason =
    call.resultOmittedReason === 'result_too_large' ? 'result_too_large' : undefined;
  const hasObservation =
    Object.hasOwn(call, 'destinationObservation') && call.destinationObservation !== undefined;
  const destinationObservation =
    call.destinationObservation === 'http-202-accepted' ? 'http-202-accepted' : undefined;
  const destinationObservationUnavailable =
    hasObservation && destinationObservation === undefined ? true : undefined;
  return {
    capabilityCallId: projectSafeValue(call.capabilityCallId) as string,
    admitEventId: projectSafeValue(call.admitEventId) as string,
    ...(finishEventId ? { finishEventId } : {}),
    status: projectSafeValue(call.status) as string,
    errorCode,
    ...(resultOmittedReason ? { resultOmittedReason } : {}),
    ...(destinationObservation ? { destinationObservation } : {}),
    ...(destinationObservationUnavailable ? { destinationObservationUnavailable } : {}),
  };
}

/**
 * Whitelists typed Workspace Action links keyed strictly by surviving returned Audit event IDs.
 * Unknown properties, payloads, endpoints, and secrets are dropped before query caching.
 */
function projectActionLinks(
  rawLinks: unknown,
  survivingEventIds: ReadonlySet<string>
): Map<string, AuditActionLinkDisplay> {
  const byEventId = new Map<string, AuditActionLinkDisplay>();
  if (!Array.isArray(rawLinks)) return byEventId;
  for (const raw of rawLinks) {
    const item = asObject(raw);
    if (!item) continue;
    if (
      typeof item.eventId !== 'string' ||
      !survivingEventIds.has(item.eventId) ||
      typeof item.requestId !== 'string' ||
      !item.requestId ||
      (item.operation !== 'action.read' && item.operation !== 'action.call') ||
      typeof item.representedPerson !== 'string' ||
      !item.representedPerson
    ) {
      continue;
    }
    const actor = projectActor(item.actor);
    if (!actor) continue;
    const existing = byEventId.get(item.eventId);
    if (existing) {
      // One link at most per event; duplicate entries mark the row ambiguous instead of choosing one.
      byEventId.set(item.eventId, { ...existing, incomplete: 'ambiguous' });
      continue;
    }
    const pin = projectActionLinkPin(item.pin);
    const targetKeys = Array.isArray(item.targetKeys)
      ? item.targetKeys
          .filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
          .map((entry) => projectSafeValue(entry) as string)
      : undefined;
    const gate = projectActionLinkGate(item.gate);
    const call = projectActionLinkCall(item.call);
    const incomplete =
      item.incomplete === 'missing' ||
      item.incomplete === 'ambiguous' ||
      item.incomplete === 'unavailable'
        ? item.incomplete
        : undefined;
    byEventId.set(item.eventId, {
      eventId: projectSafeValue(item.eventId) as string,
      requestId: projectSafeValue(item.requestId) as string,
      operation: item.operation,
      threadId: recordedId(item.threadId),
      turnId: recordedId(item.turnId),
      actor,
      representedPerson: projectSafeValue(item.representedPerson) as string,
      ...(pin ? { pin } : {}),
      ...(targetKeys && targetKeys.length > 0 ? { targetKeys } : {}),
      ...(gate ? { gate } : {}),
      ...(call ? { call } : {}),
      ...(incomplete ? { incomplete } : {}),
    });
  }
  return byEventId;
}

/**
 * Projects a workspace record into a secret-safe display shape.
 *
 * @param workspace Workspace from `workspace.read`.
 * @returns Workspace with no secret-shaped fields.
 */
export function projectWorkspace<T extends WorkspaceRecord>(workspace: T): T {
  return projectSafeValue(workspace) as T;
}

/**
 * Copies the public quota envelope into the display whitelist without collapsing windows.
 *
 * @param quota Bounded quota result, or null when no server observation was read.
 * @returns Availability, same-call account metadata, observation times, windows, and billing.
 */
function absentCodexQuotaDetails(): ConnectedAppCodexQuotaDetails {
  return {
    creditsHasCredits: null,
    creditsUnlimited: null,
    creditsBalance: null,
    resetAvailableCount: null,
    resetSoonestExpiresAt: null,
    resetEntries: null,
    heldReason: null,
    activeUntil: null,
  };
}

/** Copies Codex-only quota extensions without inventing zero for missing counts. */
function projectCodexQuotaDetails(
  quota: ProviderSubscriptionQuotaPayload
): ConnectedAppCodexQuotaDetails {
  if (quota.subscriptionProviderId !== 'openai-codex' || quota.availability !== 'available') {
    return absentCodexQuotaDetails();
  }
  const credits = quota.credits;
  const resetCredits = quota.resetCredits;
  return {
    creditsHasCredits: credits ? credits.hasCredits : null,
    creditsUnlimited: credits ? credits.unlimited : null,
    creditsBalance:
      credits?.balance !== undefined ? (projectSafeValue(credits.balance) as string) : null,
    resetAvailableCount: resetCredits ? resetCredits.availableCount : null,
    resetSoonestExpiresAt:
      resetCredits?.soonestExpiresAt !== undefined
        ? (projectSafeValue(resetCredits.soonestExpiresAt) as string)
        : null,
    resetEntries: resetCredits
      ? resetCredits.available.map((entry) => ({
          id: projectSafeValue(entry.id) as string,
          resetType: projectSafeValue(entry.resetType) as string,
          expiresAt:
            entry.expiresAt === null ? null : (projectSafeValue(entry.expiresAt) as string),
        }))
      : null,
    heldReason: quota.heldReason ?? null,
    activeUntil:
      quota.activeUntil !== undefined ? (projectSafeValue(quota.activeUntil) as string) : null,
  };
}

function projectQuotaObservation(
  quota: ProviderSubscriptionQuotaPayload | null
): Pick<
  ConnectedAppRow,
  | 'quotaAvailability'
  | 'quotaPlanType'
  | 'quotaSubscriptionActive'
  | 'quotaAccountObservedAt'
  | 'quotaObservedAt'
  | 'quotaRetryAfter'
  | 'quotaWindows'
  | 'quotaBilling'
  | 'quotaCodex'
> {
  if (quota === null) {
    return absentQuotaObservation();
  }
  const observedAt =
    typeof quota.observedAt === 'string' && quota.observedAt !== ''
      ? (projectSafeValue(quota.observedAt) as string)
      : null;
  const metadata = {
    quotaPlanType:
      'planType' in quota && quota.planType ? (projectSafeValue(quota.planType) as string) : null,
    quotaSubscriptionActive:
      'subscriptionActive' in quota && typeof quota.subscriptionActive === 'boolean'
        ? quota.subscriptionActive
        : null,
    quotaAccountObservedAt:
      'accountObservedAt' in quota &&
      typeof quota.accountObservedAt === 'string' &&
      quota.accountObservedAt !== ''
        ? (projectSafeValue(quota.accountObservedAt) as string)
        : null,
  };
  if (quota.availability === 'available') {
    return {
      quotaAvailability: quota.availability,
      ...metadata,
      quotaObservedAt: observedAt,
      quotaRetryAfter: null,
      quotaWindows: quota.windows.map(projectQuotaWindow),
      quotaBilling: projectQuotaBilling(quota.billing),
      quotaCodex: projectCodexQuotaDetails(quota),
    };
  }
  return {
    quotaAvailability: quota.availability,
    ...metadata,
    quotaObservedAt: observedAt,
    quotaRetryAfter:
      'retryAfter' in quota && quota.retryAfter
        ? (projectSafeValue(quota.retryAfter) as string)
        : null,
    quotaWindows: [],
    quotaBilling: null,
    quotaCodex: projectCodexQuotaDetails(quota),
  };
}

/** Quota fields when a read produced no server observation. */
function absentQuotaObservation(): Pick<
  ConnectedAppRow,
  | 'quotaAvailability'
  | 'quotaPlanType'
  | 'quotaSubscriptionActive'
  | 'quotaAccountObservedAt'
  | 'quotaObservedAt'
  | 'quotaRetryAfter'
  | 'quotaWindows'
  | 'quotaBilling'
  | 'quotaCodex'
> {
  return {
    quotaAvailability: null,
    quotaPlanType: null,
    quotaSubscriptionActive: null,
    quotaAccountObservedAt: null,
    quotaObservedAt: null,
    quotaRetryAfter: null,
    quotaWindows: [],
    quotaBilling: null,
    quotaCodex: absentCodexQuotaDetails(),
  };
}

/** Copies stored Codex settings from one account record when present. */
function projectCodexSettingsFromAccount(
  account: ProviderSubscriptionAccountsPayload['accounts'][number]
): ConnectedAppCodexSettingsStored {
  if (account.subscriptionProviderId !== 'openai-codex') {
    return {};
  }
  return {
    ...(account.codexAutoUseWeeklyReset !== undefined
      ? { codexAutoUseWeeklyReset: account.codexAutoUseWeeklyReset }
      : {}),
    ...(account.codexAutoUseExpiringReset !== undefined
      ? { codexAutoUseExpiringReset: account.codexAutoUseExpiringReset }
      : {}),
    ...(account.codexUseCredits !== undefined ? { codexUseCredits: account.codexUseCredits } : {}),
  };
}

/** Copies one window, omitting missing percents and unsupplied period fields. */
function projectQuotaWindow(
  window: AvailableQuotaPayload['windows'][number]
): ConnectedAppQuotaWindow {
  return {
    id: projectSafeValue(window.id) as string,
    ...(window.limitWindowSeconds === undefined
      ? {}
      : { limitWindowSeconds: window.limitWindowSeconds }),
    usedPercent: window.usedPercent ?? null,
    remainingPercent: window.remainingPercent ?? null,
    periodType: window.periodType ?? null,
    startsAt: window.startsAt ? (projectSafeValue(window.startsAt) as string) : null,
    resetsAt: window.resetsAt ? (projectSafeValue(window.resetsAt) as string) : null,
  };
}

/** Copies supplied billing amounts without turning absence into zero. */
function projectQuotaBilling(
  billing: AvailableQuotaPayload['billing']
): ConnectedAppBilling | null {
  if (!billing) return null;
  return {
    currency: billing.currency,
    prepaidBalanceCents: billing.prepaidBalanceCents ?? null,
    onDemandUsedCents: billing.onDemandUsedCents ?? null,
    onDemandCapCents: billing.onDemandCapCents ?? null,
    sharedAllowance: billing.sharedAllowance ?? null,
  };
}

/** Converts observation time for stale-read ordering without inventing a missing instant. */
function observationMillis(value: string | null): number | null {
  if (!value) return null;
  const millis = Date.parse(value);
  return Number.isFinite(millis) ? millis : null;
}

/**
 * Replaces one matching slot's quota observation when identity matches and the
 * observation is not older than the cached value.
 *
 * @param providers Current Gateway account cache.
 * @param quota Typed quota payload, or identity alone to clear a failed account observation.
 * @returns Updated provider rows; unmatched or stale payloads leave cache unchanged.
 */
export function overlayConnectedAppQuota(
  providers: readonly ConnectedAppProviderRow[],
  quota:
    | ProviderSubscriptionQuotaPayload
    | Pick<ProviderSubscriptionQuotaPayload, 'subscriptionProviderId' | 'accountSlotId'>
): ConnectedAppProviderRow[] {
  const observation = projectQuotaObservation('availability' in quota ? quota : null);
  const identity = `${quota.subscriptionProviderId}:${quota.accountSlotId}`;
  return providers.map((provider) => {
    if (provider.subscriptionProviderId !== quota.subscriptionProviderId) {
      return provider;
    }
    return {
      ...provider,
      accounts: provider.accounts.map((row) => {
        if (row.accountSlotId !== quota.accountSlotId || row.identity !== identity) {
          return row;
        }
        // A response from the previous login can settle after the account disconnects.
        if (row.status === 'pending' || row.status === 'logged_out') {
          return { ...row, ...absentQuotaObservation() };
        }
        const nextObserved = observationMillis(observation.quotaObservedAt);
        if (nextObserved === null && 'availability' in quota) {
          return row;
        }
        const currentObserved = observationMillis(row.quotaObservedAt);
        if (currentObserved !== null && nextObserved !== null && nextObserved < currentObserved) {
          return row;
        }
        return { ...row, ...observation };
      }),
    };
  });
}

/**
 * Projects one provider-scoped account list and its quotas into safe status rows.
 *
 * @param provider Fixed provider inventory descriptor.
 * @param payload Provider-scoped account list.
 * @param quotas Quota result or null observation for each account at the matching array index.
 * @returns Provider section with account rows, including pending device-code fields.
 */
export function projectConnectedApps(
  provider: ProviderSubscriptionDescriptor,
  payload: ProviderSubscriptionAccountsPayload,
  quotas: readonly (ProviderSubscriptionQuotaPayload | null)[]
): ConnectedAppProviderRow {
  const safeProvider = projectSafeValue(provider) as ProviderSubscriptionDescriptor;
  const safePayload = projectSafeValue(payload) as ProviderSubscriptionAccountsPayload;
  const safeQuotas = projectSafeValue(quotas) as (ProviderSubscriptionQuotaPayload | null)[];
  return {
    subscriptionProviderId: safeProvider.subscriptionProviderId,
    displayName: safeProvider.displayName,
    accounts: safePayload.accounts.map((account, index) => {
      if (account.subscriptionProviderId !== safeProvider.subscriptionProviderId) {
        throw new Error('Provider subscription projection failed.');
      }
      const quota = safeQuotas[index];
      if (quota === undefined) {
        throw new Error('Provider subscription projection failed.');
      }
      if (
        quota !== null &&
        (quota.subscriptionProviderId !== account.subscriptionProviderId ||
          quota.accountSlotId !== account.accountSlotId)
      ) {
        throw new Error('Provider subscription projection failed.');
      }
      const raw = payload.accounts[index];
      const interaction = raw?.status === 'pending' ? raw.interaction : undefined;
      const message =
        account.status === 'unavailable' || account.status === 'error'
          ? account.message
          : undefined;
      return {
        identity: `${account.subscriptionProviderId}:${account.accountSlotId}`,
        readSet: raw!.readSet,
        accountSlotId: account.accountSlotId,
        displayName: account.displayName ?? `Account ${account.accountSlotId}`,
        status: account.status,
        accountLabel: account.accountLabel ?? null,
        planLabel: account.planLabel ?? null,
        boundProviderCount: account.boundProviderIds.length,
        inferenceObservation: account.inferenceObservation,
        ...projectQuotaObservation(
          account.status === 'pending' || account.status === 'logged_out' ? null : quota
        ),
        ...projectCodexSettingsFromAccount(account),
        verificationUrl: interaction?.verificationUrl
          ? (projectSafeValue(interaction.verificationUrl) as string)
          : null,
        userCode: interaction?.userCode ? (projectSafeValue(interaction.userCode) as string) : null,
        interactionId: interaction?.interactionId ?? null,
        message: message === undefined ? null : (projectSafeValue(message) as string),
        updatedAt: account.updatedAt,
      };
    }),
  };
}

/**
 * Merges the account detail into a list row, clearing quota from a disconnected login.
 *
 * @param account Safe list row, possibly carrying cached quota from an earlier login.
 * @param snapshot Latest account detail, when available.
 * @returns Current account projection with no old-session quota while pending or logged out.
 */
export function overlayConnectedAppAccount(
  account: ConnectedAppRow,
  snapshot: ProviderSubscriptionAccountsPayload['accounts'][number] | undefined
): ConnectedAppRow {
  const status = snapshot?.status ?? account.status;
  const current =
    status === 'pending' || status === 'logged_out'
      ? { ...account, ...absentQuotaObservation() }
      : account;
  if (!snapshot) return current;
  const interaction = snapshot.status === 'pending' ? snapshot.interaction : undefined;
  return {
    ...current,
    readSet: snapshot.readSet,
    displayName: snapshot.displayName
      ? (projectSafeValue(snapshot.displayName) as string)
      : account.displayName,
    status: snapshot.status,
    accountLabel: snapshot.accountLabel
      ? (projectSafeValue(snapshot.accountLabel) as string)
      : account.accountLabel,
    planLabel: snapshot.planLabel
      ? (projectSafeValue(snapshot.planLabel) as string)
      : account.planLabel,
    boundProviderCount: snapshot.boundProviderIds.length,
    // Detail absence clears observations; only the account owner decides their lifetime.
    inferenceObservation: projectSafeValue(
      snapshot.inferenceObservation
    ) as ConnectedAppRow['inferenceObservation'],
    ...projectCodexSettingsFromAccount(snapshot),
    verificationUrl: interaction?.verificationUrl
      ? (projectSafeValue(interaction.verificationUrl) as string)
      : null,
    userCode: interaction?.userCode ? (projectSafeValue(interaction.userCode) as string) : null,
    interactionId: interaction?.interactionId ?? null,
    message:
      snapshot.status === 'unavailable' || snapshot.status === 'error'
        ? (projectSafeValue(snapshot.message) as string)
        : null,
    updatedAt: snapshot.updatedAt,
  };
}

/** Load the active workspace for General settings. */
export function useSettingsWorkspace(workspaceId: string | null) {
  const client = useCoreClient();
  return useQuery({
    queryKey: settingsKeys.workspace(workspaceId ?? ''),
    queryFn: async () =>
      projectWorkspace(
        await client.operations['workspace.read']({ workspaceId: workspaceId as string })
      ),
    enabled: Boolean(workspaceId),
  });
}

/**
 * Loads current bounded Vault metadata and discards all three protected lists after a denied read.
 *
 * @param workspaceId Active Workspace identity, or null before selection resolves.
 * @returns TanStack query for the three-read Workspace Vault projection.
 */
export function useVault(workspaceId: string | null) {
  const client = useCoreClient();
  const queryClient = useQueryClient();
  const queryKey = settingsKeys.vault(workspaceId ?? '');
  return useQuery({
    queryKey,
    queryFn: async ({ signal }) => {
      const query = queryClient.getQueryCache().find({ queryKey, exact: true });
      try {
        const [references, grants, uses] = await Promise.all([
          client.operations['vault.reference-list']({ workspaceId: workspaceId as string }),
          client.operations['vault.grant-list']({ workspaceId: workspaceId as string }),
          client.operations['vault.use-list']({ workspaceId: workspaceId as string }),
        ]);
        signal.throwIfAborted();
        return projectVault(references, grants, uses);
      } catch (error) {
        signal.throwIfAborted();
        if (
          error instanceof ApiCallError &&
          (error.status === 401 || error.status === 403) &&
          query &&
          queryClient.getQueryCache().find({ queryKey, exact: true }) === query
        ) {
          // The three protected lists share this projection and lose admission together.
          queryClient.setQueryData<VaultProjection>(queryKey, {
            references: [],
            grants: [],
            uses: [],
          });
        }
        if (error instanceof ApiCallError) {
          throw new ApiCallError(error.status, "Couldn't load vault references.", {
            code: error.code ?? undefined,
          });
        }
        throw new Error("Couldn't load vault references.");
      }
    },
    enabled: Boolean(workspaceId),
    staleTime: 0,
  });
}

/**
 * Loads selected-Workspace evidence-bundle summaries for Diagnostics.
 *
 * @param workspaceId Validated selected Workspace identity, or null before discovery resolves.
 * @returns TanStack query for product-safe evidence summaries.
 */
export function useEvidenceBundles(workspaceId: string | null) {
  const client = useCoreClient();
  return useQuery({
    queryKey: settingsKeys.evidenceBundles(workspaceId ?? ''),
    queryFn: async () =>
      projectEvidenceBundles(
        await client.operations['evidence.bundle-list']({ workspaceId: workspaceId as string })
      ),
    enabled: Boolean(workspaceId),
  });
}

/**
 * Loads selected-Workspace runtime-evidence summaries for Diagnostics.
 *
 * @param workspaceId Validated selected Workspace identity, or null before discovery resolves.
 * @returns TanStack query for product-safe runtime summaries.
 */
export function useRuntimeEvidence(workspaceId: string | null) {
  const client = useCoreClient();
  return useQuery({
    queryKey: settingsKeys.runtimeEvidence(workspaceId ?? ''),
    queryFn: async () =>
      projectRuntimeEvidence(
        await client.operations['evidence.runtime-list']({ workspaceId: workspaceId as string })
      ),
    enabled: Boolean(workspaceId),
  });
}

/**
 * Loads selected-Workspace Agent Environment Package snapshot identities for Diagnostics.
 *
 * @param workspaceId Validated selected Workspace identity, or null before discovery resolves.
 * @returns Observed query for snapshot and owning Turn identities only.
 */
export function useAepSnapshots(workspaceId: string | null) {
  const client = useCoreClient();
  return useObservedQuery(
    {
      queryKey: settingsKeys.aepSnapshots(workspaceId ?? ''),
      queryFn: async () =>
        projectAepSnapshots(
          await client.operations['environment.snapshot-list']({
            workspaceId: workspaceId as string,
          })
        ),
      enabled: Boolean(workspaceId),
    },
    {
      staleAfterMs: 60_000,
      scope: workspaceId ? { kind: 'workspace', workspaceId } : [],
    }
  );
}

/**
 * Loads one exact Agent Environment Package snapshot after the operator selects it.
 *
 * @param workspaceId Validated selected Workspace identity, or null before discovery resolves.
 * @param snapshotId Selected snapshot identity, or null before selection.
 * @returns Observed query for the product-safe snapshot summary.
 */
export function useAepSnapshotDetail(workspaceId: string | null, snapshotId: string | null) {
  const client = useCoreClient();
  return useObservedQuery(
    {
      queryKey: settingsKeys.aepSnapshot(workspaceId ?? '', snapshotId ?? ''),
      queryFn: async () =>
        projectAepSnapshotDetail(
          await client.operations['environment.snapshot-read']({
            workspaceId: workspaceId as string,
            snapshotId: snapshotId as string,
          })
        ),
      enabled: Boolean(workspaceId && snapshotId),
    },
    {
      staleAfterMs: 60_000,
      scope: workspaceId ? { kind: 'workspace', workspaceId } : [],
    }
  );
}

/**
 * Loads live usage, audit, and permission evidence for the selected Workspace.
 * Each read requests one bounded page. Load more continues only a read whose
 * server cursor is new. The cursor stays opaque.
 *
 * @param workspaceId Validated selected Workspace identity, or null before discovery resolves.
 * @returns TanStack query for the selected-Workspace projection.
 */
export function useUsageAndAudit(workspaceId: string | null, selectors: EvidenceSelectors = {}) {
  const client = useCoreClient();
  const filter = wireSelectors(selectors);
  const query = useInfiniteQuery({
    queryKey: [...settingsKeys.usage(workspaceId ?? ''), filter],
    initialPageParam: {
      usage: undefined,
      audit: undefined,
      permission: undefined,
    } as GovernanceCursors,
    queryFn: async ({ pageParam, signal }) => {
      const selectedWorkspaceId = workspaceId as string;
      const [usage, audit, decisions] = await Promise.all([
        pageParam.usage === null
          ? {
              workspaceId: selectedWorkspaceId,
              capabilityCalls: [],
              usageRecords: [],
              nextCursor: null,
            }
          : client.operations['usage.read']({
              workspaceId: selectedWorkspaceId,
              ...filter,
              ...governancePageInput(pageParam.usage),
            }),
        pageParam.audit === null
          ? { workspaceId: selectedWorkspaceId, auditEvents: [], actionLinks: [], nextCursor: null }
          : client.operations['audit.workspace-list']({
              workspaceId: selectedWorkspaceId,
              ...filter,
              ...governancePageInput(pageParam.audit),
            }),
        pageParam.permission === null
          ? { workspaceId: selectedWorkspaceId, permissionDecisions: [], nextCursor: null }
          : client.operations['permission.workspace-list']({
              workspaceId: selectedWorkspaceId,
              ...governancePageInput(pageParam.permission),
            }),
      ]);
      signal.throwIfAborted();
      return {
        ...projectUsageAndAudit(usage, audit, decisions),
        cursors: {
          usage: usage.nextCursor ?? null,
          audit: audit.nextCursor ?? null,
          permission: decisions.nextCursor ?? null,
        },
      };
    },
    getNextPageParam: (last, pages, pageParam) => {
      const earlier = pages.slice(0, -1);
      const usage =
        pageParam.usage === null
          ? null
          : nextGovernanceCursor(
              last.cursors.usage,
              pageParam.usage,
              earlier.map((page) => page.cursors.usage)
            );
      const audit =
        pageParam.audit === null
          ? null
          : nextGovernanceCursor(
              last.cursors.audit,
              pageParam.audit,
              earlier.map((page) => page.cursors.audit)
            );
      const permission =
        pageParam.permission === null
          ? null
          : nextGovernanceCursor(
              last.cursors.permission,
              pageParam.permission,
              earlier.map((page) => page.cursors.permission)
            );
      if (usage === null && audit === null && permission === null) return undefined;
      return { usage, audit, permission };
    },
    enabled: Boolean(workspaceId),
  });
  return {
    ...query,
    data: query.data
      ? {
          capabilityCalls: query.data.pages.flatMap((page) => page.capabilityCalls),
          usageRecords: query.data.pages.flatMap((page) => page.usageRecords),
          auditEvents: query.data.pages.flatMap((page) => page.auditEvents),
          permissionDecisions: query.data.pages.flatMap((page) => page.permissionDecisions),
        }
      : undefined,
  };
}

/** Exact confirmed Workspace deletion command; `workspaceName` is presentation-only and is not sent. */
export interface DeleteWorkspaceVariables {
  workspaceId: string;
  expectedRegistryRevision: number;
  confirmation: string;
  requestId: string;
  workspaceName: string;
}

/** Refreshes admission and detail projections whose registry lifecycle changed but remains active. */
async function invalidateWorkspaceLifecycleQueries(
  queryClient: QueryClient,
  workspaceId: string
): Promise<void> {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: accountAdmissionKey }),
    queryClient.invalidateQueries({ queryKey: chatKeys.workspaces }),
    queryClient.invalidateQueries({ queryKey: settingsKeys.workspace(workspaceId) }),
  ]);
}

type WorkspaceListResult = Awaited<ReturnType<CoreClient['operations']['workspace.list']>>;

/** Stops every read whose settled response could republish a Workspace lifecycle transition. */
async function cancelWorkspaceLifecycleReads(
  queryClient: QueryClient,
  workspaceId: string
): Promise<void> {
  await Promise.all([
    queryClient.cancelQueries({ exact: true, queryKey: settingsKeys.workspace(workspaceId) }),
    queryClient.cancelQueries({ exact: true, queryKey: accountAdmissionKey }),
    queryClient.cancelQueries({ exact: true, queryKey: chatKeys.workspaces }),
  ]);
}

/** Removes one no-longer-active Workspace from admission and both discovery projections. */
function dropWorkspaceFromDiscovery(queryClient: QueryClient, workspaceId: string): void {
  queryClient.setQueryData<WorkspaceListResult>(accountAdmissionKey, (current) =>
    current ? { items: current.items.filter((item) => item.workspace.id !== workspaceId) } : current
  );
  queryClient.setQueryData<WorkspaceRecord[]>(chatKeys.workspaces, (current) =>
    current?.filter((workspace) => workspace.id !== workspaceId)
  );
  queryClient.setQueryData<WorkspaceAdmission[]>(chatKeys.workspaceSummaries, (current) =>
    current?.filter((item) => item.workspace.id !== workspaceId)
  );
}

/** Settles a deletion-phase registry transition before discovery is read again. */
async function settleWorkspaceDeletion(
  queryClient: QueryClient,
  workspaceId: string
): Promise<void> {
  await cancelWorkspaceLifecycleReads(queryClient, workspaceId);
  // The detail row is now a tombstone. Remove it without invalidating: invalidation would
  // immediately send workspace.read for the deleted identity while this screen is mounted.
  queryClient.removeQueries({ exact: true, queryKey: settingsKeys.workspace(workspaceId) });
  if (useWorkspaceStore.getState().currentWorkspaceId === workspaceId) {
    useWorkspaceStore.getState().setCurrentWorkspaceId(null);
  }
  dropWorkspaceFromDiscovery(queryClient, workspaceId);
  await queryClient.refetchQueries({ exact: true, queryKey: chatKeys.workspaces });
}

/** Refreshes the Workspace discovery read that owns registry revisions for lifecycle confirmation. */
export function useRefreshWorkspaceDiscovery() {
  const queryClient = useQueryClient();
  return useCallback(async () => {
    await queryClient.cancelQueries({ exact: true, queryKey: chatKeys.workspaces });
    await queryClient.refetchQueries({ exact: true, queryKey: chatKeys.workspaces });
  }, [queryClient]);
}

/** Refreshes both Workspace discovery and detail reads after an unfinished or uncertain lifecycle command. */
export function useRefreshWorkspaceLifecycleState(workspaceId: string | null) {
  const queryClient = useQueryClient();
  return useCallback(async () => {
    if (!workspaceId) return;
    await cancelWorkspaceLifecycleReads(queryClient, workspaceId);
    await Promise.all([
      queryClient.refetchQueries({ exact: true, queryKey: chatKeys.workspaces }),
      queryClient.refetchQueries({ exact: true, queryKey: settingsKeys.workspace(workspaceId) }),
    ]);
  }, [queryClient, workspaceId]);
}

/** Exact confirmed Workspace archive command; `requestId` rides in `x-openkit-request-id`. */
export interface ArchiveWorkspaceVariables {
  workspaceId: string;
  confirmCascadeDigest?: string;
  requestId: string;
}

/** Exact confirmed Workspace unarchive command; `requestId` rides in `x-openkit-request-id`. */
export interface UnarchiveWorkspaceVariables {
  workspaceId: string;
  requestId: string;
}

/** True when Core accepted `W4` (`archiving`) and is still draining running work or host records. */
export function isArchiveDrainingError(error: unknown): boolean {
  if (!(error instanceof ApiCallError) || error.status !== 409) return false;
  if (
    error.code === 'workspace_lifecycle_conflict' &&
    /waiting for an outstanding Turn effect/i.test(error.message)
  ) {
    return true;
  }
  return (
    error.code === 'recovery_required' &&
    /^The archive is accepted and not finished yet\b/i.test(error.message)
  );
}

/** True when a lifecycle command lost its reply or failed without proving whether Core committed it. */
export function isUnknownLifecycleOutcome(error: unknown): boolean {
  if (isArchiveDrainingError(error)) return false;
  return operationFailure(error).kind === 'unknown';
}

/** Archives one Workspace with exact command replay and cascade-digest confirmation. */
export function useArchiveWorkspace() {
  const client = useCoreClient();
  const queryClient = useQueryClient();
  return useMutation({
    retry: false,
    mutationFn: ({ confirmCascadeDigest, requestId, workspaceId }: ArchiveWorkspaceVariables) =>
      client.operations['workspace.archive'](
        {
          workspaceId,
          ...(confirmCascadeDigest ? { confirmCascadeDigest } : {}),
        },
        { requestId }
      ),
    onSuccess: (_result, variables) => {
      void invalidateWorkspaceLifecycleQueries(queryClient, variables.workspaceId);
    },
    onError: (error, variables) => {
      if (isArchiveDrainingError(error)) {
        void invalidateWorkspaceLifecycleQueries(queryClient, variables.workspaceId);
      }
    },
  });
}

function useLifecycleCallerKey(): string {
  const selectionUserKey = useWorkspaceStore((state) => state.selectionUserKey);
  return `${accountGeneration()}:${selectionUserKey ?? 'local'}`;
}

/** Reopens an archived or archiving Workspace with exact command replay. */
export function useUnarchiveWorkspace(workspaceId?: string) {
  const client = useCoreClient();
  const queryClient = useQueryClient();
  const callerKey = useLifecycleCallerKey();
  return useMutation({
    ...(workspaceId ? { mutationKey: settingsKeys.unarchiveMutation(callerKey, workspaceId) } : {}),
    retry: false,
    mutationFn: ({ requestId, workspaceId: targetWorkspaceId }: UnarchiveWorkspaceVariables) =>
      client.operations['workspace.unarchive']({ workspaceId: targetWorkspaceId }, { requestId }),
    onSuccess: (_result, variables) => {
      void Promise.all([
        invalidateWorkspaceLifecycleQueries(queryClient, variables.workspaceId),
        queryClient.invalidateQueries({ queryKey: chatKeys.threads(variables.workspaceId) }),
        queryClient.invalidateQueries({ queryKey: chatKeys.navigation(variables.workspaceId) }),
      ]);
    },
  });
}

/** Shares one in-flight or unresolved unknown Reopen request identity across every entry point for the same caller and Workspace. */
export function useSharedUnarchiveWorkspaceState(
  workspaceId: string,
  workspaceStatus: WorkspaceRecord['status']
) {
  const queryClient = useQueryClient();
  const callerKey = useLifecycleCallerKey();
  const states = useMutationState({
    filters: { exact: true, mutationKey: settingsKeys.unarchiveMutation(callerKey, workspaceId) },
    select: (mutation) => ({
      status: mutation.state.status,
      error: mutation.state.error,
      variables: mutation.state.variables as UnarchiveWorkspaceVariables | undefined,
    }),
  });
  useEffect(() => {
    if (workspaceStatus !== 'active') return;
    const cache = queryClient.getMutationCache();
    for (const entry of cache.findAll({
      exact: true,
      mutationKey: settingsKeys.unarchiveMutation(callerKey, workspaceId),
    })) {
      cache.remove(entry);
    }
  }, [callerKey, queryClient, workspaceId, workspaceStatus]);
  const latest = states.at(-1);
  const isPending = latest?.status === 'pending';
  const unresolvedUnknownRequestId =
    workspaceStatus !== 'active' &&
    latest?.status === 'error' &&
    latest.variables?.workspaceId === workspaceId &&
    latest.variables.requestId &&
    isUnknownLifecycleOutcome(latest.error)
      ? latest.variables.requestId
      : null;
  return {
    isPending,
    unresolvedUnknownRequestId,
  };
}

/**
 * Starts or resumes the exact confirmed deletion recorded in the mutation variables.
 *
 * Workspace discovery has no tombstone projection, so the outcome stays in this mutation
 * while discovery refreshes.
 */
export function useDeleteWorkspace() {
  const client = useCoreClient();
  const queryClient = useQueryClient();
  return useMutation({
    retry: false,
    mutationFn: ({ workspaceName: _workspaceName, ...request }: DeleteWorkspaceVariables) =>
      client.operations['workspace.delete'](request),
    onSuccess: (result, variables) => {
      if (result.deletion.status === 'active') {
        void invalidateWorkspaceLifecycleQueries(queryClient, variables.workspaceId);
      } else {
        void settleWorkspaceDeletion(queryClient, variables.workspaceId);
      }
    },
  });
}

/** Update the active workspace display name from General settings. */
export function useUpdateWorkspaceName(workspaceId: string | null) {
  const client = useCoreClient();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (name: string): Promise<WorkspaceRecord> =>
      client.operations['workspace.update']({
        name,
        requestId: createRequestId(),
        workspaceId: workspaceId as string,
      }),
    onSuccess: (workspace) => {
      if (workspaceId) {
        void queryClient.invalidateQueries({ queryKey: settingsKeys.workspace(workspaceId) });
      }
      void queryClient.invalidateQueries({ queryKey: ['workspaces'] });
      return projectWorkspace(workspace);
    },
  });
}

/** Rechecks deployment-admin audit and decisions for each mount, with safe cached data and errors. */
export function useServerAudit() {
  const client = useCoreClient();
  const query = useInfiniteQuery({
    queryKey: ['settings', 'server-audit'],
    initialPageParam: { audit: undefined, permission: undefined } as GovernanceCursors,
    queryFn: async ({ pageParam, signal }) => {
      try {
        const [audit, decisions] = await Promise.all([
          pageParam.audit === null
            ? { auditEvents: [], nextCursor: null }
            : client.operations['audit.server-list'](governancePageInput(pageParam.audit)),
          pageParam.permission === null
            ? { permissionDecisions: [], nextCursor: null }
            : client.operations['permission.server-list'](
                governancePageInput(pageParam.permission)
              ),
        ]);
        // A departed observer must not authorize a later mount with its pending response.
        signal.throwIfAborted();
        return {
          ...projectAuditAndDecisions(audit, decisions),
          cursors: {
            audit: audit.nextCursor ?? null,
            permission: decisions.nextCursor ?? null,
          },
        };
      } catch (error) {
        // Only fixed copy and the denial status may enter this query's error cache.
        if (error instanceof ApiCallError && (error.status === 401 || error.status === 403)) {
          throw new ApiCallError(error.status, 'Server audit access denied.');
        }
        throw new Error("Couldn't load server audit records.");
      }
    },
    getNextPageParam: (last, pages, pageParam) => {
      const earlier = pages.slice(0, -1);
      const audit =
        pageParam.audit === null
          ? null
          : nextGovernanceCursor(
              last.cursors.audit,
              pageParam.audit,
              earlier.map((page) => page.cursors.audit)
            );
      const permission =
        pageParam.permission === null
          ? null
          : nextGovernanceCursor(
              last.cursors.permission,
              pageParam.permission,
              earlier.map((page) => page.cursors.permission)
            );
      if (audit === null && permission === null) return undefined;
      return { audit, permission };
    },
    retry: false,
    refetchOnMount: 'always',
  });
  return {
    ...query,
    data: query.data
      ? {
          auditEvents: query.data.pages.flatMap((page) => page.auditEvents),
          permissionDecisions: query.data.pages.flatMap((page) => page.permissionDecisions),
        }
      : undefined,
  };
}
