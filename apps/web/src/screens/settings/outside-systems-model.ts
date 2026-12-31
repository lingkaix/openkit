import type { OperationInput, OperationOutput } from '@openkit/app-api-schemas';
import { type ConfigReadSet, sameConfigReadSet } from '@openkit/app-api-schemas';
import { ApiCallError } from '@openkit/core-client';
import { canonicalJsonText } from '@openkit/protocol';
import { redactSecretShapedText } from './secret-safe';

export type ConnectorCheckInput = OperationInput<'action.connector-check'>;
export type ConnectorCheckOutput = OperationOutput<'action.connector-check'>;
export type ConnectorInspectOutput = OperationOutput<'administration.connector-inspect'>;
export type ConnectorListOutput = OperationOutput<'administration.connector-list'>;
export type ConnectorDeclaration = ConnectorCheckInput['declaration'];
export type ConnectorAuth = ConnectorCheckOutput['authentication'];

/** One compiled constant fixed by Core inside an HTTP-OpenAPI Action. */
export interface PreviewConstantBinding {
  readonly place: string;
  readonly name: string;
  readonly value: string | number | boolean;
}

/** One compiled connection-value binding injected by Core. */
export interface PreviewConnectionBinding {
  readonly place: string;
  readonly name: string;
  readonly connectionField: string;
}

/** One fixed version header declared on an Action. */
export interface PreviewVersionHeader {
  readonly name: string;
  readonly value: string;
}

/** One caller-supplied input field compiled by Core. */
export interface PreviewCallerInput {
  readonly place: string;
  readonly name: string;
  readonly required: boolean;
  readonly schema: Record<string, unknown>;
}

/** One compiled Action projected from Core's `action.connector-check` response. */
export interface ProjectedPreviewAction {
  readonly id: string;
  readonly purpose: string;
  readonly purposeUntrusted: boolean;
  readonly effect: 'read' | 'write';
  readonly objectType: string;
  readonly objectTypeAuthorStated: boolean;
  readonly dataClass: string;
  readonly method: string;
  readonly path: string;
  readonly resolvedUrlTemplate: string;
  readonly targets: readonly string[];
  readonly constants: readonly PreviewConstantBinding[];
  readonly connectionBindings: readonly PreviewConnectionBinding[];
  readonly versionHeaders: readonly PreviewVersionHeader[];
  readonly callerInputs: readonly PreviewCallerInput[];
  readonly bodyContentType: string | null;
  readonly callerInputSchema: Record<string, unknown>;
  readonly outputSchema: Record<string, unknown> | null;
  readonly successStatuses: readonly number[];
  readonly emptyBody: boolean;
  readonly successRule: { readonly kind: string; readonly field: string } | null;
  readonly conditionalWrite:
    | { readonly kind: 'header'; readonly name: string; readonly inputField: string }
    | { readonly kind: 'body-field'; readonly field: string }
    | null;
  readonly secretPlacement:
    | { readonly kind: 'none' }
    | { readonly kind: 'header'; readonly headerName: string; readonly scheme: string };
  readonly summary: string;
}

/** One Action difference against the currently active version. */
export interface ProjectedPreviewDiff {
  readonly actionId: string;
  readonly change: 'added' | 'removed' | 'changed' | 'unchanged';
  readonly changedFields: readonly string[];
  readonly constantDiffs: readonly {
    readonly place: string;
    readonly name: string;
    readonly before: string | number | boolean | null;
    readonly after: string | number | boolean | null;
  }[];
}

/** One Policy restriction affected by switching to this candidate version. */
export interface ProjectedAffectedRestriction {
  readonly statementId: string;
  readonly workspaceId: string;
  readonly scope: string;
  readonly effect: string;
  readonly actionId: string | null;
  readonly reason: string;
  readonly holdsSelection: boolean;
  readonly detail: string;
}

/** Currently serving selection returned by Core or `administration.connector-inspect`. */
export interface ProjectedCurrentSelection {
  readonly versionDigest: string;
  readonly bindingRevision: number;
  readonly connectionId: string | null;
  readonly endpoint: string;
  readonly accountId: string;
  readonly connectionValues: Readonly<Record<string, string>> | null;
  readonly workspaceIds: readonly string[];
  readonly audiences: { readonly people: boolean; readonly workers: boolean };
  readonly grants: {
    readonly people?: { readonly secret?: string | undefined } | undefined;
    readonly workers?: { readonly secret?: string | undefined } | undefined;
  } | null;
  readonly enabled: boolean;
}

/** Usable grant report returned by Core. */
export interface ProjectedUsableGrant {
  readonly audience: 'people' | 'workers';
  readonly field: string;
  readonly grantId: string | null;
  readonly referenceId: string | null;
  readonly secretVersion: number | null;
  readonly usable: boolean;
  readonly reason: string;
}

/** Typed projection of `action.connector-check` ready for rendering. */
export interface ProjectedConnectorPreview {
  readonly proposalDigest: string;
  readonly declarationDigest: string;
  readonly entryId: string;
  readonly endpoint: string;
  readonly authentication: ConnectorAuth;
  readonly catalogRevision: number | null;
  readonly readSet: ConfigReadSet | null;
  readonly policyWrites: number | null;
  readonly summary: string;
  readonly actions: readonly ProjectedPreviewAction[];
  readonly writeCount: number;
  readonly readCount: number;
  readonly versionHeadersToConfirm: ConnectorCheckOutput['versionHeadersToConfirm'];
  readonly currentSelection: ProjectedCurrentSelection | null;
  readonly diff: readonly ProjectedPreviewDiff[];
  readonly affectedRestrictions: readonly ProjectedAffectedRestriction[];
  readonly selectionHeld: boolean;
  readonly usableGrants: readonly ProjectedUsableGrant[];
  readonly reviewChecks: readonly string[];
  readonly coreActivationSteps: readonly {
    readonly step: ActivationStepKey;
    readonly status: 'pending' | 'committed' | 'stale';
    readonly detail?: string | undefined;
  }[];
}

/** Audience eligible to invoke a general outside system connection. */
export type ConnectorAudience = 'people' | 'workers';

/** Explicit audience selection for turning on a general outside system. */
export interface SelectedAudiences {
  readonly people: boolean;
  readonly workers: boolean;
}

export const DEFAULT_AUDIENCES: SelectedAudiences = { people: true, workers: false };

/** Ordered steps to turn on a reviewed outside system. */
export type ActivationStepKey = 'stage' | 'secret' | 'grant' | 'grant-workers' | 'select';

/** Observed state of one activation step. */
export type ActivationStepStatus =
  | 'pending'
  | 'running'
  | 'saved'
  | 'not-needed'
  | 'failed'
  | 'unknown';

/** Explicit result of reading Server connector inspection state. */
export type ServerInspectStatus = 'found' | 'not-found' | 'failed';

/** State of one step in the activation workflow. */
export interface ActivationStepRecord {
  readonly step: ActivationStepKey;
  readonly status: ActivationStepStatus;
  readonly requestId: string | null;
  readonly detail: string | null;
}

/** Connection bytes Core compares when a selection changes the binding revision. */
export interface ReviewedConnectorConnection {
  readonly kind: 'http-openapi';
  readonly connectionId: string;
  readonly endpoint: string;
  readonly accountId: string;
  readonly connectionValues: Readonly<Record<string, string>>;
  readonly workspaceIds: readonly string[];
  readonly audiences: { readonly people: boolean; readonly workers: boolean };
  readonly grants: {
    readonly people?: { readonly secret: string } | undefined;
    readonly workers?: { readonly secret: string } | undefined;
  };
}

/**
 * The entry the review showed, including a coherent absence.
 * A failed read is not an entry and is not stored here.
 */
export type ReviewedConnectorEntry =
  | { readonly found: false }
  | {
      readonly found: true;
      readonly removed: boolean;
      readonly currentDigest: string | null;
      readonly binding: {
        readonly revision: number;
        readonly enabled: boolean;
        readonly connection: ReviewedConnectorConnection;
      } | null;
      readonly versionDigests: readonly string[];
    };

/** Complete step-by-step activation state for one checked proposal. */
export interface ActivationRunState {
  readonly proposalDigest: string;
  readonly declarationDigest: string;
  readonly observedReadSet: ConfigReadSet | null;
  readonly stagedVersionDigest: string | null;
  readonly secretReferenceId: string | null;
  readonly secretVersion: number | null;
  readonly peopleGrantId: string | null;
  readonly workersGrantId: string | null;
  readonly staleReason: string | null;
  readonly inspection: {
    readonly selection: ProjectedCurrentSelection | null;
    readonly selectionMatches: boolean;
    readonly staged: boolean;
  } | null;
  /** Whole entry from the inspection at review time. Advanced only by an answer. */
  readonly reviewedEntry: ReviewedConnectorEntry;
  /** Selection in the select request that was sent. Later form values are not this. */
  readonly pendingSelection: {
    readonly versionDigest: string;
    readonly connection: ReviewedConnectorConnection;
  } | null;
  /**
   * The unanswered write that may be sent once more, exactly as it was.
   * Null when there is none, when it was already repeated, and always for a secret.
   */
  readonly sentRequest: StoredActivationRequest | null;
  readonly steps: Readonly<Record<ActivationStepKey, ActivationStepRecord>>;
}

/** A write that may be repeated, held with its request ID. A secret request is not one of them. */
export type StoredActivationRequest =
  | {
      readonly step: 'stage';
      readonly body: OperationInput<'administration.connector-stage'>;
    }
  | {
      readonly step: 'grant' | 'grant-workers';
      readonly body: OperationInput<'vault.server-mcp-grant-create'>;
    }
  | {
      readonly step: 'select';
      readonly body: OperationInput<'administration.connector-select'>;
    };

/** One write of a review. The secret value is never part of it. */
export type ActivationRequest =
  | StoredActivationRequest
  | {
      readonly step: 'secret';
      readonly body: Omit<OperationInput<'vault.server-mcp-secret-create'>, 'material'>;
    };

/** The answer to one write, together with the request it answers. */
export type ActivationAnswer =
  | (Extract<StoredActivationRequest, { readonly step: 'stage' }> & {
      readonly output: OperationOutput<'administration.connector-stage'>;
    })
  | (Extract<ActivationRequest, { readonly step: 'secret' }> & {
      readonly output: OperationOutput<'vault.server-mcp-secret-create'>;
    })
  | (Extract<StoredActivationRequest, { readonly step: 'grant' | 'grant-workers' }> & {
      readonly output: OperationOutput<'vault.server-mcp-grant-create'>;
    })
  | (Extract<StoredActivationRequest, { readonly step: 'select' }> & {
      readonly output: OperationOutput<'administration.connector-select'>;
    });

/** Classified outcome when `action.read` does not return a direct result. */
export type ReadActionErrorState =
  | {
      readonly kind: 'approval-required';
      readonly workspaceId: string;
      readonly threadId: string;
      readonly turnId: string;
      readonly approvalRequestId: string;
    }
  | { readonly kind: 'approval-running' }
  | { readonly kind: 'denied'; readonly message: string }
  | { readonly kind: 'refused'; readonly message: string }
  | {
      readonly kind: 'unknown';
      readonly workspaceId: string;
      readonly requestId: string;
    };

/** Result of parsing pasted or uploaded proposal text. */
export type ParsedProposalDocument =
  | {
      readonly ok: true;
      readonly entryId: string;
      readonly endpoint: string;
      readonly declaration: ConnectorDeclaration;
      readonly declarationFields: readonly {
        readonly name: string;
        readonly required: boolean;
        readonly maxLength: number;
        readonly description?: string | undefined;
      }[];
    }
  | { readonly ok: false; readonly message: string };

const STEP_ORDER: readonly ActivationStepKey[] = [
  'stage',
  'secret',
  'grant',
  'grant-workers',
  'select',
];

export { STEP_ORDER };

export const STEP_LABELS: Readonly<Record<ActivationStepKey, string>> = {
  stage: '1. Save this definition',
  secret: '2. Save secret in Server Vault',
  grant: '3. Permission for people and their agents',
  'grant-workers': '3b. Permission for Workers',
  select: '4. Turn on for chosen Workspaces',
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function asBoolean(value: unknown, fallback = false): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

function asNumberArray(value: unknown): number[] {
  return Array.isArray(value)
    ? value.filter((item): item is number => typeof item === 'number' && Number.isFinite(item))
    : [];
}

function equalStringRecord(
  left: Readonly<Record<string, string>> | null | undefined,
  right: Readonly<Record<string, string>>
): boolean {
  if (!left) return false;
  const leftKeys = Object.keys(left).sort();
  const rightKeys = Object.keys(right).sort();
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every((key, index) => key === rightKeys[index] && left[key] === right[key]);
}

function equalStringSet(left: readonly string[], right: readonly string[]): boolean {
  const a = [...new Set(left)].sort();
  const b = [...new Set(right)].sort();
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

/** Deduplicates Core's `versionHeadersToConfirm` into `{ name, value }` pairs for `connector-select`. */
export function uniqueConfirmedVersionHeaders(
  preview: Pick<ProjectedConnectorPreview, 'versionHeadersToConfirm'>
): { readonly name: string; readonly value: string }[] {
  const seen = new Set<string>();
  const out: { readonly name: string; readonly value: string }[] = [];
  for (const header of preview.versionHeadersToConfirm) {
    const key = `${header.name.toLowerCase()}=${header.value}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ name: header.name, value: header.value });
  }
  return out;
}

function matchingAudienceGrant(
  preview: ProjectedConnectorPreview,
  audience: ConnectorAudience,
  options: {
    readonly connectionCheckedByCore: boolean;
    readonly expectedSecretReferenceId: string | null;
    readonly expectedGrantId?: string | null | undefined;
  }
): ProjectedUsableGrant | null {
  if (!options.connectionCheckedByCore) return null;
  if (preview.authentication.kind !== 'header') return null;
  for (const grant of preview.usableGrants) {
    if (grant.audience !== audience || !grant.usable || !grant.grantId) continue;
    // Core verifies the Vault field for this connection. Its ID is not the HTTP header name.
    if (!grant.field || !grant.referenceId || !grant.secretVersion) continue;
    if (
      options.expectedSecretReferenceId !== null &&
      grant.referenceId !== options.expectedSecretReferenceId
    ) {
      continue;
    }
    if (options.expectedGrantId && grant.grantId !== options.expectedGrantId) {
      continue;
    }
    return grant;
  }
  return null;
}

/**
 * Parses a pasted or uploaded proposal JSON document.
 * Accepts either a full proposal (`{ entryId, endpoint, declaration }`) or a bare
 * `ConnectorDeclaration` (`{ kind: 'http-openapi', ... }`) paired with form fields.
 */
export function parseProposalText(
  rawText: string,
  fallbackEntryId: string,
  fallbackEndpoint: string
): ParsedProposalDocument {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return {
      ok: false,
      message: 'Paste or upload a proposal JSON document before checking it.',
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return {
      ok: false,
      message: 'The proposal is not valid JSON. Check the syntax and try again.',
    };
  }
  const root = asRecord(parsed);
  if (!root) {
    return {
      ok: false,
      message: 'The proposal must be a JSON object.',
    };
  }

  let entryId = fallbackEntryId.trim();
  let endpoint = fallbackEndpoint.trim();
  let declarationRaw: unknown;

  if (Object.hasOwn(root, 'declaration')) {
    if (typeof root.entryId === 'string' && root.entryId.trim()) {
      entryId = root.entryId.trim();
    }
    if (typeof root.endpoint === 'string' && root.endpoint.trim()) {
      endpoint = root.endpoint.trim();
    }
    declarationRaw = root.declaration;
  } else if (root.kind === 'http-openapi') {
    declarationRaw = root;
  } else {
    return {
      ok: false,
      message:
        'Provide a proposal object with entryId, endpoint, and declaration, or an http-openapi declaration object.',
    };
  }

  const declObj = asRecord(declarationRaw);
  if (!declObj || declObj.kind !== 'http-openapi') {
    return {
      ok: false,
      message: 'Only http-openapi outside system definitions can be checked here.',
    };
  }
  if (!entryId) {
    return {
      ok: false,
      message: 'Enter an entry ID (lowercase letters, numbers, and hyphens).',
    };
  }
  if (!endpoint) {
    return {
      ok: false,
      message: 'Enter the HTTPS address of the outside system.',
    };
  }

  const rawConnFields = Array.isArray(declObj.connectionFields) ? declObj.connectionFields : [];
  const declarationFields = rawConnFields
    .map((item) => asRecord(item))
    .filter(
      (item): item is Record<string, unknown> => item !== null && typeof item.name === 'string'
    )
    .map((item) => ({
      name: item.name as string,
      required: item.required !== false,
      maxLength: typeof item.maxLength === 'number' ? item.maxLength : 256,
      ...(typeof item.description === 'string' ? { description: item.description } : {}),
    }));

  return {
    ok: true,
    entryId,
    endpoint,
    declaration: declObj as unknown as ConnectorDeclaration,
    declarationFields,
  };
}

/** Projects Core's `action.connector-check` response into typed review structures, writes first. */
export function projectConnectorPreview(
  raw: ConnectorCheckOutput,
  fallback?: {
    readonly currentSelection?: ProjectedCurrentSelection | null | undefined;
  }
): ProjectedConnectorPreview {
  const projectedActions: ProjectedPreviewAction[] = raw.actions
    .map((item) => asRecord(item))
    .filter((item): item is Record<string, unknown> => item !== null)
    .map((item) => {
      const effect: 'read' | 'write' = item.effect === 'write' ? 'write' : 'read';
      const constants = Array.isArray(item.constants)
        ? item.constants
            .map((entry) => asRecord(entry))
            .filter((entry): entry is Record<string, unknown> => entry !== null)
            .map((entry) => ({
              place: asString(entry.place, 'body'),
              name: asString(entry.name),
              value:
                typeof entry.value === 'string' ||
                typeof entry.value === 'number' ||
                typeof entry.value === 'boolean'
                  ? entry.value
                  : String(entry.value ?? ''),
            }))
        : [];
      const connectionBindings = Array.isArray(item.connectionBindings)
        ? item.connectionBindings
            .map((entry) => asRecord(entry))
            .filter((entry): entry is Record<string, unknown> => entry !== null)
            .map((entry) => ({
              place: asString(entry.place, 'body'),
              name: asString(entry.name),
              connectionField: asString(entry.connectionField),
            }))
        : [];
      const versionHeaders = Array.isArray(item.versionHeaders)
        ? item.versionHeaders
            .map((entry) => asRecord(entry))
            .filter((entry): entry is Record<string, unknown> => entry !== null)
            .map((entry) => ({
              name: asString(entry.name),
              value: asString(entry.value),
            }))
        : [];
      const callerInputs = Array.isArray(item.callerInputs)
        ? item.callerInputs
            .map((entry) => asRecord(entry))
            .filter((entry): entry is Record<string, unknown> => entry !== null)
            .map((entry) => ({
              place: asString(entry.place, 'body'),
              name: asString(entry.name),
              required: asBoolean(entry.required),
              schema: asRecord(entry.schema) ?? {},
            }))
        : [];
      const secretObj = asRecord(item.secretPlacement);
      const secretPlacement: ProjectedPreviewAction['secretPlacement'] =
        secretObj?.kind === 'header'
          ? {
              kind: 'header',
              headerName: asString(secretObj.headerName, 'Authorization'),
              scheme: asString(secretObj.scheme, 'bearer'),
            }
          : { kind: 'none' };
      const ruleObj = asRecord(item.successRule);
      const successRule =
        ruleObj && typeof ruleObj.kind === 'string' && typeof ruleObj.field === 'string'
          ? { kind: ruleObj.kind, field: ruleObj.field }
          : null;
      const condObj = asRecord(item.conditionalWrite);
      const conditionalWrite: ProjectedPreviewAction['conditionalWrite'] =
        condObj?.kind === 'header'
          ? {
              kind: 'header',
              name: asString(condObj.name),
              inputField: asString(condObj.inputField),
            }
          : condObj?.kind === 'body-field'
            ? { kind: 'body-field', field: asString(condObj.field) }
            : null;
      return {
        id: asString(item.id),
        purpose: redactSecretShapedText(asString(item.purpose)),
        purposeUntrusted: item.purposeUntrusted !== false,
        effect,
        objectType: redactSecretShapedText(asString(item.objectType)),
        objectTypeAuthorStated: item.objectTypeAuthorStated !== false,
        dataClass: asString(item.dataClass, 'workspace'),
        method: asString(item.method, 'GET'),
        path: asString(item.path, '/'),
        resolvedUrlTemplate: asString(
          item.resolvedUrlTemplate,
          `${raw.endpoint}${asString(item.path)}`
        ),
        targets: asStringArray(item.targets),
        constants,
        connectionBindings,
        versionHeaders,
        callerInputs,
        bodyContentType: typeof item.bodyContentType === 'string' ? item.bodyContentType : null,
        callerInputSchema: asRecord(item.callerInputSchema) ?? {},
        outputSchema: asRecord(item.outputSchema),
        successStatuses: asNumberArray(item.successStatuses),
        emptyBody: asBoolean(item.emptyBody),
        successRule,
        conditionalWrite,
        secretPlacement,
        summary: redactSecretShapedText(asString(item.summary)),
      };
    });

  // Always present writes first, then reads, preserving Core's order within each group.
  const actions = [
    ...projectedActions.filter((action) => action.effect === 'write'),
    ...projectedActions.filter((action) => action.effect === 'read'),
  ];

  const diff: ProjectedPreviewDiff[] = raw.diff
    .map((item) => asRecord(item))
    .filter((item): item is Record<string, unknown> => item !== null)
    .map((item) => {
      const changeRaw = item.change;
      const change: ProjectedPreviewDiff['change'] =
        changeRaw === 'added' ||
        changeRaw === 'removed' ||
        changeRaw === 'changed' ||
        changeRaw === 'unchanged'
          ? changeRaw
          : 'changed';
      const constantDiffs = Array.isArray(item.constantDiffs)
        ? item.constantDiffs
            .map((entry) => asRecord(entry))
            .filter((entry): entry is Record<string, unknown> => entry !== null)
            .map((entry) => ({
              place: asString(entry.place),
              name: asString(entry.name),
              before:
                typeof entry.before === 'string' ||
                typeof entry.before === 'number' ||
                typeof entry.before === 'boolean'
                  ? entry.before
                  : null,
              after:
                typeof entry.after === 'string' ||
                typeof entry.after === 'number' ||
                typeof entry.after === 'boolean'
                  ? entry.after
                  : null,
            }))
        : [];
      return {
        actionId: asString(item.actionId),
        change,
        changedFields: asStringArray(item.changedFields),
        constantDiffs,
      };
    });

  const affectedRestrictions: ProjectedAffectedRestriction[] = raw.affectedRestrictions
    .map((item) => asRecord(item))
    .filter((item): item is Record<string, unknown> => item !== null)
    .map((item) => ({
      statementId: asString(item.statementId),
      workspaceId: asString(item.workspaceId),
      scope: asString(item.scope, 'workspace'),
      effect: asString(item.effect, 'prohibit'),
      actionId: typeof item.actionId === 'string' ? item.actionId : null,
      reason: asString(item.reason),
      holdsSelection: asBoolean(item.holdsSelection),
      detail: redactSecretShapedText(asString(item.detail)),
    }));

  const currentSelObj = asRecord(raw.currentSelection);
  const currentSelAudiences = asRecord(currentSelObj?.audiences);
  const currentSelection: ProjectedCurrentSelection | null = currentSelObj
    ? {
        versionDigest: asString(currentSelObj.versionDigest),
        bindingRevision:
          typeof currentSelObj.bindingRevision === 'number' ? currentSelObj.bindingRevision : 0,
        connectionId: fallback?.currentSelection?.connectionId ?? null,
        endpoint: asString(currentSelObj.endpoint),
        accountId: asString(currentSelObj.accountId),
        connectionValues: fallback?.currentSelection?.connectionValues ?? null,
        workspaceIds:
          asStringArray(currentSelObj.workspaceIds).length > 0
            ? asStringArray(currentSelObj.workspaceIds)
            : (fallback?.currentSelection?.workspaceIds ?? []),
        audiences: {
          people: asBoolean(currentSelAudiences?.people, false),
          workers: asBoolean(currentSelAudiences?.workers, false),
        },
        grants: fallback?.currentSelection?.grants ?? null,
        enabled: true,
      }
    : (fallback?.currentSelection ?? null);

  const usableGrants: ProjectedUsableGrant[] = [];
  for (const item of raw.usableGrants) {
    const { audience, secretVersion } = item;
    if (audience !== 'people' && audience !== 'workers') continue;
    usableGrants.push({
      audience,
      field: asString(item.field),
      grantId: typeof item.grantId === 'string' ? item.grantId : null,
      referenceId: typeof item.referenceId === 'string' ? item.referenceId : null,
      secretVersion:
        typeof secretVersion === 'number' &&
        Number.isSafeInteger(secretVersion) &&
        secretVersion > 0
          ? secretVersion
          : null,
      usable: asBoolean(item.usable),
      reason: asString(item.reason),
    });
  }

  const coreActivationSteps = raw.activationSteps
    .map((item) => asRecord(item))
    .filter((item): item is Record<string, unknown> => item !== null)
    .filter(
      (item): item is Record<string, unknown> & { step: ActivationStepKey } =>
        item.step === 'stage' ||
        item.step === 'secret' ||
        item.step === 'grant' ||
        item.step === 'select'
    )
    .map((item) => ({
      step: item.step,
      status:
        item.status === 'committed' || item.status === 'stale'
          ? (item.status as 'committed' | 'stale')
          : ('pending' as const),
      ...(typeof item.detail === 'string' ? { detail: redactSecretShapedText(item.detail) } : {}),
    }));

  const writeCount = actions.filter((action) => action.effect === 'write').length;
  const readCount = actions.length - writeCount;

  return {
    proposalDigest: raw.proposalDigest,
    declarationDigest: raw.declarationDigest,
    entryId: raw.entryId,
    endpoint: raw.endpoint,
    authentication: raw.authentication,
    catalogRevision: raw.catalogRevision,
    readSet: raw.readSet,
    policyWrites: raw.policyWrites,
    summary: redactSecretShapedText(raw.summary),
    actions,
    writeCount,
    readCount,
    versionHeadersToConfirm: raw.versionHeadersToConfirm,
    currentSelection,
    diff,
    affectedRestrictions,
    selectionHeld: raw.selectionHeld || affectedRestrictions.some((item) => item.holdsSelection),
    usableGrants,
    reviewChecks: raw.reviewChecks.map(redactSecretShapedText),
    coreActivationSteps,
  };
}

/** Projects a complete connector selection from `administration.connector-inspect`. */
export function currentSelectionFromInspect(
  inspect: ConnectorInspectOutput | null
): ProjectedCurrentSelection | null {
  if (!inspect?.entry.currentDigest || !inspect.entry.binding) return null;
  const { connection, revision, enabled } = inspect.entry.binding;
  return {
    versionDigest: inspect.entry.currentDigest,
    bindingRevision: revision,
    connectionId: connection.connectionId,
    endpoint: connection.endpoint,
    accountId: connection.accountId,
    connectionValues: { ...connection.connectionValues },
    workspaceIds: [...connection.workspaceIds],
    audiences: { ...connection.audiences },
    grants: {
      ...(connection.grants.people ? { people: { ...connection.grants.people } } : {}),
      ...(connection.grants.workers ? { workers: { ...connection.grants.workers } } : {}),
    },
    enabled,
  };
}

/** The permission steps before a request: one for each chosen audience of a system with a secret. */
export function pendingGrantSteps(
  needsSecret: boolean,
  audiences: SelectedAudiences
): Pick<ActivationRunState['steps'], 'grant' | 'grant-workers'> {
  const pending = (
    step: 'grant' | 'grant-workers',
    chosen: boolean,
    who: string
  ): ActivationStepRecord => ({
    step,
    status: needsSecret && chosen ? 'pending' : 'not-needed',
    requestId: null,
    detail: !needsSecret
      ? 'No secret limit is needed when no secret is used.'
      : chosen
        ? `Makes sure the secret can be used only for ${who} at this address and these Workspaces.`
        : `${who.charAt(0).toUpperCase()}${who.slice(1)} are not selected.`,
  });
  return {
    grant: pending('grant', audiences.people, 'people and their agents'),
    'grant-workers': pending('grant-workers', audiences.workers, 'Workers'),
  };
}

/** Builds the initial step-by-step activation state from Core's checked preview and live inspect data. */
export function createInitialActivationState(
  preview: ProjectedConnectorPreview,
  options: {
    readonly existingSecretReferenceId?: string | null | undefined;
    readonly existingSecretVersion?: number | null | undefined;
    readonly inspect?: ConnectorInspectOutput | null | undefined;
    readonly connectionCheckedByCore?: boolean | undefined;
    readonly audiences?: SelectedAudiences | undefined;
  } = {}
): ActivationRunState {
  const needsSecret = preview.authentication.kind !== 'none';
  const audiences = options.audiences ?? DEFAULT_AUDIENCES;
  const inspect = options.inspect ?? null;
  const connectionCheckedByCore = options.connectionCheckedByCore === true;
  const selectedRef = needsSecret ? options.existingSecretReferenceId || null : null;

  const inspectRevisionMismatch =
    inspect !== null &&
    preview.readSet !== null &&
    !sameConfigReadSet(inspect.readSet, preview.readSet);

  const alreadyStaged =
    preview.coreActivationSteps.some((s) => s.step === 'stage' && s.status === 'committed') ||
    (inspect?.versions.some((version) => version.digest === preview.declarationDigest) ?? false);

  const existingPeopleGrant = audiences.people
    ? matchingAudienceGrant(preview, 'people', {
        connectionCheckedByCore,
        expectedSecretReferenceId: selectedRef,
      })
    : null;
  const existingWorkersGrant = audiences.workers
    ? matchingAudienceGrant(preview, 'workers', {
        connectionCheckedByCore,
        expectedSecretReferenceId: selectedRef,
      })
    : null;
  const existingSecretSource = existingPeopleGrant ?? existingWorkersGrant;

  const stageStep: ActivationStepRecord = alreadyStaged
    ? {
        step: 'stage',
        status: 'saved',
        requestId: null,
        detail: 'This definition is already saved on the Server.',
      }
    : {
        step: 'stage',
        status: 'pending',
        requestId: null,
        detail: 'Saves this definition without changing any active connection.',
      };

  const secretStep: ActivationStepRecord = !needsSecret
    ? {
        step: 'secret',
        status: 'not-needed',
        requestId: null,
        detail: 'No secret is used by this system.',
      }
    : selectedRef
      ? {
          step: 'secret',
          status: 'saved',
          requestId: null,
          detail: 'Uses the selected Server Vault secret.',
        }
      : existingSecretSource?.referenceId
        ? {
            step: 'secret',
            status: 'saved',
            requestId: null,
            detail: 'Uses the existing Server Vault secret for this connection.',
          }
        : {
            step: 'secret',
            status: 'pending',
            requestId: null,
            detail: 'Saves the secret you enter in Server Vault.',
          };

  const grantSteps = pendingGrantSteps(needsSecret, audiences);
  const grantStep: ActivationStepRecord = existingPeopleGrant
    ? {
        ...grantSteps.grant,
        status: 'saved',
        detail:
          'The secret is already limited to people and their agents at this address and these Workspaces.',
      }
    : grantSteps.grant;
  const workersGrantStep: ActivationStepRecord = existingWorkersGrant
    ? {
        ...grantSteps['grant-workers'],
        status: 'saved',
        detail: 'The secret is already limited to Workers at this address and these Workspaces.',
      }
    : grantSteps['grant-workers'];

  const allChosenGrantsPresent =
    !needsSecret ||
    ((!audiences.people || existingPeopleGrant !== null) &&
      (!audiences.workers || existingWorkersGrant !== null));

  // A selected connection can still name a revoked grant. Its replacement needs a new selection.
  const selectStep: ActivationStepRecord =
    connectionCheckedByCore &&
    allChosenGrantsPresent &&
    preview.coreActivationSteps.some((s) => s.step === 'select' && s.status === 'committed')
      ? {
          step: 'select',
          status: 'saved',
          requestId: null,
          detail: 'Already turned on for the chosen Workspaces.',
        }
      : {
          step: 'select',
          status: 'pending',
          requestId: null,
          detail: 'Turns on this version for the chosen Workspaces.',
        };

  return {
    proposalDigest: preview.proposalDigest,
    declarationDigest: preview.declarationDigest,
    inspection: null,
    observedReadSet: preview.readSet,
    stagedVersionDigest: alreadyStaged ? preview.declarationDigest : null,
    secretReferenceId: selectedRef ?? existingSecretSource?.referenceId ?? null,
    secretVersion: selectedRef
      ? (options.existingSecretVersion ?? null)
      : (existingSecretSource?.secretVersion ?? null),
    peopleGrantId: existingPeopleGrant?.grantId ?? null,
    workersGrantId: existingWorkersGrant?.grantId ?? null,
    staleReason: inspectRevisionMismatch
      ? 'Another Server catalog change finished while you were reviewing. Run Check proposal again before continuing.'
      : null,
    reviewedEntry: options.inspect ? reviewedEntryFromInspect(options.inspect) : { found: false },
    pendingSelection: null,
    sentRequest: null,
    steps: {
      stage: stageStep,
      secret: secretStep,
      grant: grantStep,
      'grant-workers': workersGrantStep,
      select: selectStep,
    },
  };
}

/** A proved refusal of this delivery does not settle any earlier delivery. */
export function refusedSecretVersion(error: unknown): number | null {
  if (
    !(error instanceof ApiCallError) ||
    error.status !== 409 ||
    error.code !== 'vault_version_conflict'
  )
    return null;
  const details = asRecord(error.details);
  const current = details?.currentVersion;
  return typeof current === 'number' &&
    Number.isSafeInteger(current) &&
    current > 0 &&
    Array.isArray(details?.endedConnectorGrantIds) &&
    details.endedConnectorGrantIds.length === 0
    ? current
    : null;
}

/** Classifies a failed mutation so lost replies stay `unknown` and never look completed or safe to blindly repeat. */
export function classifyActivationError(
  error: unknown
): 'denied' | 'stale' | 'invalid' | 'unknown' {
  if (error instanceof ApiCallError) {
    if (error.status === 401 || error.status === 403) return 'denied';
    if (error.code === 'conflict') return 'stale';
    if (error.code === 'recovery_required' || error.code === 'idempotency_key_conflict')
      return 'unknown';
    if (error.status === 400 || error.status === 422 || error.status === 404) return 'invalid';
    return 'unknown';
  }
  return 'unknown';
}

/** Safe, redacted error message for UI surfaces. */
export function safeOperationMessage(error: unknown, fallback: string): string {
  if (error instanceof ApiCallError && error.message.trim()) {
    return redactSecretShapedText(error.message.trim());
  }
  return fallback;
}

/** True when any step is waiting for state verification after a lost reply. */
export function hasUnknownActivationStep(state: ActivationRunState | null): boolean {
  if (!state) return false;
  return STEP_ORDER.some((key) => state.steps[key].status === 'unknown');
}

/** True when every required activation step is saved or not needed. */
export function isActivationComplete(state: ActivationRunState | null): boolean {
  if (!state) return false;
  return STEP_ORDER.every(
    (key) => state.steps[key].status === 'saved' || state.steps[key].status === 'not-needed'
  );
}

/** Classifies an `action.read` error so waiting approvals and lost replies stay distinct from refusals. */
export function classifyReadActionError(
  error: unknown,
  expectedWorkspaceId: string,
  requestId: string
): ReadActionErrorState {
  if (error instanceof ApiCallError) {
    if (error.status === 409 && error.code === 'login_required') {
      const details = asRecord(error.details);
      if (
        details?.status === 'login-required' &&
        details.outcome === 'failed' &&
        Object.keys(details).length === 3 &&
        (details.renewer === null ||
          (typeof details.renewer === 'string' && details.renewer.trim()))
      ) {
        return {
          kind: 'refused',
          message: 'Sign in to the outside system to run this read Action.',
        };
      }
      return { kind: 'unknown', workspaceId: expectedWorkspaceId, requestId };
    }
    if (error.status === 409 && error.code === 'approval_required') {
      const details = asRecord(error.details);
      const workspaceId = asString(details?.workspaceId).trim();
      const threadId = asString(details?.threadId).trim();
      const turnId = asString(details?.turnId).trim();
      const approvalRequestId = asString(details?.approvalRequestId).trim();
      // Validate workspace and canonical ids before offering navigation to a Thread.
      if (
        workspaceId &&
        workspaceId === expectedWorkspaceId &&
        threadId &&
        turnId &&
        approvalRequestId
      ) {
        return { kind: 'approval-required', workspaceId, threadId, turnId, approvalRequestId };
      }
      return { kind: 'unknown', workspaceId: expectedWorkspaceId, requestId };
    }
    if (error.status === 409 && error.code === 'approval_running') {
      return { kind: 'approval-running' };
    }
    if (error.status === 401 || error.status === 403) {
      return {
        kind: 'denied',
        message: safeOperationMessage(error, 'You do not have access to run this read Action.'),
      };
    }
    if (
      error.status === 400 ||
      error.status === 404 ||
      error.status === 422 ||
      error.code === 'conflict'
    ) {
      return {
        kind: 'refused',
        message: safeOperationMessage(error, 'The read Action did not complete.'),
      };
    }
    return { kind: 'unknown', workspaceId: expectedWorkspaceId, requestId };
  }
  return { kind: 'unknown', workspaceId: expectedWorkspaceId, requestId };
}

const CATALOG_CHANGED = 'The Server catalog or Policy changed. Check the proposal again.';

/** The entry an inspection returned, including every retained version digest. */
export function reviewedEntryFromInspect(inspect: ConnectorInspectOutput): ReviewedConnectorEntry {
  const binding = inspect.entry.binding;
  return {
    found: true,
    removed: inspect.entry.removed,
    currentDigest: inspect.entry.currentDigest,
    binding: binding
      ? {
          revision: binding.revision,
          enabled: binding.enabled,
          connection: plainConnection(binding.connection),
        }
      : null,
    versionDigests: inspect.versions.map((version) => version.digest),
  };
}

function plainConnection(connection: ReviewedConnectorConnection): ReviewedConnectorConnection {
  return {
    kind: 'http-openapi',
    connectionId: connection.connectionId,
    endpoint: connection.endpoint,
    accountId: connection.accountId,
    connectionValues: { ...connection.connectionValues },
    workspaceIds: [...connection.workspaceIds],
    audiences: { people: connection.audiences.people, workers: connection.audiences.workers },
    grants: {
      ...(connection.grants.people ? { people: { secret: connection.grants.people.secret } } : {}),
      ...(connection.grants.workers
        ? { workers: { secret: connection.grants.workers.secret } }
        : {}),
    },
  };
}

function sameDigestList(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  const sortedLeft = [...left].sort();
  const sortedRight = [...right].sort();
  return sortedLeft.every((digest, index) => digest === sortedRight[index]);
}

function sameReviewedEntry(left: ReviewedConnectorEntry, right: ReviewedConnectorEntry): boolean {
  if (!left.found || !right.found) return left.found === right.found;
  if (
    left.removed !== right.removed ||
    left.currentDigest !== right.currentDigest ||
    !sameDigestList(left.versionDigests, right.versionDigests)
  ) {
    return false;
  }
  if (left.binding === right.binding) return true;
  if (!left.binding || !right.binding) return false;
  return (
    left.binding.revision === right.binding.revision &&
    left.binding.enabled === right.binding.enabled &&
    canonicalJsonText(plainConnection(left.binding.connection)) ===
      canonicalJsonText(plainConnection(right.binding.connection))
  );
}

function withVersion(entry: ReviewedConnectorEntry, versionDigest: string): ReviewedConnectorEntry {
  if (!entry.found || entry.versionDigests.includes(versionDigest)) return entry;
  return { ...entry, versionDigests: [...entry.versionDigests, versionDigest] };
}

/** Entry a stage of this version can leave. A removed entry has no such entry. */
function stageEffect(
  base: ReviewedConnectorEntry,
  versionDigest: string
): ReviewedConnectorEntry | null {
  if (base.found && base.removed) return null;
  if (!base.found) {
    return {
      found: true,
      removed: false,
      currentDigest: null,
      binding: null,
      versionDigests: [versionDigest],
    };
  }
  return withVersion(base, versionDigest);
}

/**
 * Entry a select of this version and connection can leave.
 * Binding revision follows Core: it increases when the digest, the enabled flag,
 * or the canonical connection changes, and it stays when all three are already the same.
 */
function selectEffect(
  base: ReviewedConnectorEntry,
  versionDigest: string,
  connection: ReviewedConnectorConnection
): ReviewedConnectorEntry | null {
  if (!base.found || base.removed || !base.versionDigests.includes(versionDigest)) return null;
  const previous = base.binding;
  const sent = plainConnection(connection);
  const already =
    previous?.enabled === true &&
    base.currentDigest === versionDigest &&
    canonicalJsonText(plainConnection(previous.connection)) === canonicalJsonText(sent);
  return {
    found: true,
    removed: false,
    currentDigest: versionDigest,
    versionDigests: base.versionDigests,
    binding: already
      ? previous
      : { enabled: true, revision: (previous?.revision ?? 0) + 1, connection: sent },
  };
}

/** Baseline after a stage answer. The answered effect replaces the entry the review showed. */
export function reviewedEntryAfterStage(
  base: ReviewedConnectorEntry,
  versionDigest: string
): ReviewedConnectorEntry {
  return stageEffect(base, versionDigest) ?? base;
}

/** Baseline after a select answer. The read set is not part of this answer. */
export function reviewedEntryAfterSelect(
  base: ReviewedConnectorEntry,
  versionDigest: string,
  connection: ReviewedConnectorConnection
): ReviewedConnectorEntry {
  return selectEffect(base, versionDigest, connection) ?? base;
}

function sameReadSetAsideFromRevision(left: ConfigReadSet, right: ConfigReadSet): boolean {
  return sameConfigReadSet({ ...left, expectedRevision: right.expectedRevision }, right);
}

/** The connection a person chose for one checked proposal. */
export interface ChosenConnection {
  readonly preview: ProjectedConnectorPreview;
  readonly expectedWorkspaceIds: readonly string[];
  readonly expectedAccountId: string;
  readonly expectedConnectionId: string;
  readonly expectedConnectionValues: Readonly<Record<string, string>>;
  readonly expectedAudiences?: SelectedAudiences | undefined;
}

function connectionFromCheck(
  state: ActivationRunState,
  input: ChosenConnection
): ReviewedConnectorConnection {
  const audiences = input.expectedAudiences ?? DEFAULT_AUDIENCES;
  const grants: ReviewedConnectorConnection['grants'] =
    input.preview.authentication.kind === 'none'
      ? {}
      : {
          ...(audiences.people && state.peopleGrantId
            ? { people: { secret: state.peopleGrantId } }
            : {}),
          ...(audiences.workers && state.workersGrantId
            ? { workers: { secret: state.workersGrantId } }
            : {}),
        };
  return plainConnection({
    kind: 'http-openapi',
    connectionId: input.expectedConnectionId,
    endpoint: input.preview.endpoint,
    accountId: input.expectedAccountId,
    connectionValues: input.expectedConnectionValues,
    workspaceIds: input.expectedWorkspaceIds,
    audiences,
    grants,
  });
}

function catalogReason(
  state: ActivationRunState,
  live: ReviewedConnectorEntry,
  reviewed: ConfigReadSet,
  current: ConfigReadSet,
  sentConnection: ReviewedConnectorConnection
): string | null {
  const revisionChanged = reviewed.expectedRevision !== current.expectedRevision;
  const liveIsBase = sameReviewedEntry(live, state.reviewedEntry);
  const selectAnswered =
    state.steps.select.status === 'saved' && state.steps.select.requestId !== null;
  if (selectAnswered) return liveIsBase ? null : CATALOG_CHANGED;

  const stageUnknown = state.steps.stage.status === 'unknown';
  const selectUnknown = state.steps.select.status === 'unknown';
  if (stageUnknown || selectUnknown) {
    const effect = stageUnknown
      ? stageEffect(state.reviewedEntry, state.declarationDigest)
      : selectEffect(
          state.reviewedEntry,
          state.pendingSelection?.versionDigest ??
            state.stagedVersionDigest ??
            state.declarationDigest,
          sentConnection
        );
    const liveIsEffect = effect !== null && sameReviewedEntry(live, effect);
    if (!revisionChanged && liveIsBase) return null;
    if (revisionChanged && liveIsEffect) return null;
    return CATALOG_CHANGED;
  }

  const secretOrGrantUnknown =
    state.steps.secret.status === 'unknown' ||
    state.steps.grant.status === 'unknown' ||
    state.steps['grant-workers'].status === 'unknown';
  if ((secretOrGrantUnknown && revisionChanged) || revisionChanged || !liveIsBase) {
    return CATALOG_CHANGED;
  }
  return null;
}

/** Inspection describes the current Server. Only the original command can settle a step or advance the reviewed entry. */
export function reconcileActivationFromLiveState(
  state: ActivationRunState,
  input: ChosenConnection & {
    readonly inspect: ConnectorInspectOutput | null;
    readonly inspectStatus: ServerInspectStatus;
    readonly serverReadSet: ConfigReadSet | null;
    readonly connectionCheckedByCore: boolean;
    /** Inspect said the entry was missing, but the following list still contained it. */
    readonly listedDespiteMiss?: boolean | undefined;
  }
): ActivationRunState {
  const { preview, inspect, inspectStatus, serverReadSet } = input;
  const expectedAudiences = input.expectedAudiences ?? DEFAULT_AUDIENCES;
  const current = inspectStatus === 'found' ? (inspect?.readSet ?? null) : serverReadSet;
  const agreed =
    inspectStatus !== 'failed' &&
    input.listedDespiteMiss !== true &&
    current !== null &&
    preview.readSet !== null &&
    sameConfigReadSet(current, preview.readSet);
  if (!agreed) {
    return { ...state, inspection: null };
  }

  const alreadyStaged =
    (inspectStatus === 'found' &&
      (inspect?.versions.some((version) => version.digest === state.declarationDigest) ?? false)) ||
    preview.coreActivationSteps.some(
      (step) => step.step === 'stage' && step.status === 'committed'
    );

  const inspectedSelection =
    inspectStatus === 'found' ? currentSelectionFromInspect(inspect) : null;
  const peopleGrantMatches =
    preview.authentication.kind === 'none' ||
    !expectedAudiences.people ||
    (state.peopleGrantId !== null &&
      inspectedSelection?.grants?.people?.secret === state.peopleGrantId);
  const workersGrantMatches =
    preview.authentication.kind === 'none' ||
    !expectedAudiences.workers ||
    (state.workersGrantId !== null &&
      inspectedSelection?.grants?.workers?.secret === state.workersGrantId);
  const selectionMatches =
    inspectedSelection !== null &&
    inspectedSelection.enabled &&
    inspectedSelection.versionDigest === state.declarationDigest &&
    inspectedSelection.connectionId === input.expectedConnectionId &&
    inspectedSelection.endpoint === preview.endpoint &&
    inspectedSelection.accountId === input.expectedAccountId &&
    inspectedSelection.audiences.people === expectedAudiences.people &&
    inspectedSelection.audiences.workers === expectedAudiences.workers &&
    equalStringSet(inspectedSelection.workspaceIds, input.expectedWorkspaceIds) &&
    equalStringRecord(inspectedSelection.connectionValues, input.expectedConnectionValues) &&
    peopleGrantMatches &&
    workersGrantMatches;

  const live =
    inspectStatus === 'found' && inspect
      ? reviewedEntryFromInspect(inspect)
      : { found: false as const };
  const sentConnection = state.pendingSelection?.connection ?? connectionFromCheck(state, input);
  let computedStaleReason: string | null = null;
  if (
    preview.proposalDigest !== state.proposalDigest ||
    preview.declarationDigest !== state.declarationDigest
  ) {
    computedStaleReason = 'The checked definition changed. Check the proposal again.';
  } else if (
    state.observedReadSet === null ||
    !sameReadSetAsideFromRevision(state.observedReadSet, current)
  ) {
    computedStaleReason = CATALOG_CHANGED;
  } else {
    computedStaleReason = catalogReason(
      state,
      live,
      state.observedReadSet,
      current,
      sentConnection
    );
  }
  if (!computedStaleReason && preview.selectionHeld) {
    computedStaleReason =
      'Policy restrictions now hold this change. Review the holding rules before trying again.';
  }
  if (
    !computedStaleReason &&
    expectedAudiences.people &&
    state.peopleGrantId &&
    !matchingAudienceGrant(preview, 'people', {
      connectionCheckedByCore: input.connectionCheckedByCore,
      expectedSecretReferenceId: state.secretReferenceId,
      expectedGrantId: state.peopleGrantId,
    })
  ) {
    computedStaleReason =
      'OpenKit could not confirm the permission for this secret. Review it in Vault administration.';
  }
  if (
    !computedStaleReason &&
    expectedAudiences.workers &&
    state.workersGrantId &&
    !matchingAudienceGrant(preview, 'workers', {
      connectionCheckedByCore: input.connectionCheckedByCore,
      expectedSecretReferenceId: state.secretReferenceId,
      expectedGrantId: state.workersGrantId,
    })
  ) {
    computedStaleReason =
      'OpenKit could not confirm the permission for this secret. Review it in Vault administration.';
  }
  return {
    ...state,
    inspection: { selection: inspectedSelection, selectionMatches, staged: alreadyStaged },
    staleReason: state.staleReason ?? computedStaleReason,
  };
}

/** Shown when a check cannot prove one baseline. Writes stay closed until a later coherent check. */
export const PROPOSAL_CHECK_UNVERIFIED =
  'OpenKit could not verify the current Server settings. Check the proposal again.';

/** Shown when the compiled proposal may be read and nothing may be sent. */
export const PROPOSAL_READ_ONLY_NOTICE =
  'This check can show the proposal only. It cannot turn the system on.';

/** What the Server holds for one entry, as inspection and the installed list tell it. */
export interface LiveServerEntry {
  readonly inspectStatus: ServerInspectStatus;
  readonly inspect: ConnectorInspectOutput | null;
  readonly serverReadSet: ConfigReadSet | null;
  readonly listedDespiteMiss: boolean;
}

/**
 * What an answered proposal check may show. Only `activation` allows a write.
 * `earlier` means that the answer proves no single Server state, so the earlier proposal stays.
 */
export function proposalCheckResult(
  proposalReadSet: ConfigReadSet | null,
  live: LiveServerEntry | 'refused'
): 'activation' | 'read-only' | 'earlier' {
  if (live === 'refused') return 'read-only';
  if (live.inspectStatus === 'failed' || live.listedDespiteMiss || live.serverReadSet === null)
    return 'earlier';
  if (proposalReadSet === null) return 'read-only';
  return sameConfigReadSet(live.serverReadSet, proposalReadSet) ? 'activation' : 'earlier';
}

const SENDING: Readonly<Record<ActivationStepKey, string>> = {
  stage: 'Saving checked definition version…',
  secret: 'Storing secret in the Server Vault…',
  grant: 'Creating Server Vault permission for people and their agents in the chosen Workspaces…',
  'grant-workers': 'Creating Server Vault permission for Workers in the chosen Workspaces…',
  select: 'Turning on reviewed outside system…',
};

const REFUSED: Readonly<Record<ActivationStepKey, string>> = {
  stage: 'Could not save the definition version.',
  secret: 'Could not store the secret in the Server Vault.',
  grant:
    "OpenKit hasn't confirmed permission for people and their agents. Check this request before turning the system on.",
  'grant-workers':
    "OpenKit hasn't confirmed permission for Workers. Check this request before turning the system on.",
  select: 'Could not turn on this outside system.',
};

function withStep(
  state: ActivationRunState,
  step: ActivationStepKey,
  record: Partial<ActivationStepRecord>,
  patch: Partial<ActivationRunState> = {}
): ActivationRunState {
  return {
    ...state,
    inspection: null,
    ...patch,
    steps: { ...state.steps, [step]: { ...state.steps[step], ...record } },
  };
}

/** The next write of this review, or null when no step can be sent. */
export function nextActivationRequest(
  state: ActivationRunState,
  chosen: ChosenConnection & { readonly declaration: ConnectorDeclaration },
  requestId: string
): ActivationRequest | null {
  const { preview, declaration } = chosen;
  const step = STEP_ORDER.find((key) => state.steps[key].status === 'pending');
  if (!step || state.observedReadSet === null) return null;
  const connection = connectionFromCheck(state, chosen);
  const versionDigest = state.stagedVersionDigest ?? preview.declarationDigest;
  const entry = {
    catalogScope: { kind: 'server' as const },
    entryId: preview.entryId,
    expectedReadSet: state.observedReadSet,
    expectedProposalDigest: preview.proposalDigest,
    requestId,
  };
  switch (step) {
    case 'stage':
      return { step, body: { ...entry, proposedEndpoint: preview.endpoint, declaration } };
    case 'secret':
      return { step, body: { requestId, destinations: [new URL(preview.endpoint).origin] } };
    case 'grant':
    case 'grant-workers': {
      if (
        !state.secretReferenceId ||
        !state.secretVersion ||
        preview.authentication.kind === 'none'
      )
        return null;
      const { audiences: _audiences, grants: _grants, ...target } = connection;
      return {
        step,
        body: {
          requestId,
          referenceId: state.secretReferenceId,
          connectorTarget: {
            entryId: preview.entryId,
            versionDigest,
            expectedVersion: state.secretVersion,
            slot: 'secret',
            audience: step === 'grant' ? 'people' : 'workers',
            authentication: preview.authentication,
            connection: { ...target, workspaceIds: [...target.workspaceIds] },
          },
        },
      };
    }
    case 'select': {
      // Never select an audience whose required permission is not confirmed.
      const { audiences, grants } = connection;
      if (
        preview.authentication.kind !== 'none' &&
        ((audiences.people && !grants.people) || (audiences.workers && !grants.workers))
      )
        return null;
      return {
        step,
        body: {
          ...entry,
          confirmedVersionHeaders: uniqueConfirmedVersionHeaders(preview),
          versionDigest,
          connection: { ...connection, workspaceIds: [...connection.workspaceIds] },
        },
      };
    }
  }
}

/** State while one write waits for its answer. A repeat, and every secret, can be sent only once. */
export function activationWhileSending(
  state: ActivationRunState,
  request: ActivationRequest,
  repeat: boolean
): ActivationRunState {
  return withStep(
    state,
    request.step,
    { status: 'running', requestId: request.body.requestId, detail: SENDING[request.step] },
    {
      sentRequest: repeat || request.step === 'secret' ? null : request,
      ...(request.step === 'select' ? { pendingSelection: request.body } : {}),
    }
  );
}

/** State after the Server confirmed one write. Only this advances what the review holds. */
export function activationAfterAnswer(
  state: ActivationRunState,
  answer: ActivationAnswer
): ActivationRunState {
  const saved = (detail: string, patch: Partial<ActivationRunState>) =>
    withStep(state, answer.step, { status: 'saved', detail }, { sentRequest: null, ...patch });
  switch (answer.step) {
    case 'stage': {
      const { body, output } = answer;
      if (
        !body.expectedReadSet ||
        output.versionDigest !== state.declarationDigest ||
        !output.readSet.expectedRevision ||
        output.readSet.expectedRevision === body.expectedReadSet.expectedRevision ||
        !sameReadSetAsideFromRevision(body.expectedReadSet, output.readSet)
      )
        return withStep(
          state,
          'stage',
          {
            status: 'unknown',
            detail: 'The Server result does not match the reviewed definition.',
          },
          { sentRequest: null }
        );
      return saved(
        `Saved version ${shortDigest(output.versionDigest)} at catalog revision ${output.revision}.`,
        {
          stagedVersionDigest: output.versionDigest,
          observedReadSet: output.readSet,
          reviewedEntry: reviewedEntryAfterStage(state.reviewedEntry, output.versionDigest),
        }
      );
    }
    case 'secret':
      return saved('Secret stored in Server Vault.', {
        secretReferenceId: answer.output.referenceId,
        secretVersion: answer.output.currentVersion,
      });
    case 'grant':
      return saved(
        `Permission ${answer.output.grantId} was saved for people and their agents at this version and address.`,
        { peopleGrantId: answer.output.grantId }
      );
    case 'grant-workers':
      return saved(
        `Permission ${answer.output.grantId} was saved for Workers at this version and address.`,
        { workersGrantId: answer.output.grantId }
      );
    case 'select':
      return saved(
        `Turned on at catalog revision ${answer.output.revision}. Policy still decides each call.`,
        {
          reviewedEntry: reviewedEntryAfterSelect(
            state.reviewedEntry,
            answer.body.versionDigest,
            answer.body.connection
          ),
        }
      );
  }
}

/**
 * State after a write failed. A refusal of a repeat proves nothing about the first delivery,
 * so only the refusal of a first delivery settles the step, and then the review is out of date.
 */
export function activationAfterFailure(
  state: ActivationRunState,
  step: ActivationStepKey,
  error: unknown,
  repeat: boolean
): ActivationRunState {
  const kind = classifyActivationError(error);
  const secretVersion = refusedSecretVersion(error);
  if (repeat || (kind === 'unknown' && secretVersion === null)) {
    // These two codes answer the delivery, so the same request cannot settle anything more.
    const answered =
      error instanceof ApiCallError &&
      ['recovery_required', 'idempotency_key_conflict'].includes(error.code ?? '');
    return withStep(
      state,
      step,
      { status: 'unknown', detail: 'OpenKit cannot confirm whether this step finished.' },
      answered ? { sentRequest: null } : {}
    );
  }
  const message =
    secretVersion !== null
      ? `Someone else replaced this secret. The Server reported version ${secretVersion}. No permission was created by this request. Check the proposal again and review the secret.`
      : kind === 'denied'
        ? 'OpenKit refused this change. Ask a Server administrator to check your access and Policy restrictions.'
        : kind === 'stale'
          ? CATALOG_CHANGED
          : `${REFUSED[step]} Check the proposal again.`;
  return withStep(
    state,
    step,
    { status: 'failed', detail: message },
    { staleReason: message, sentRequest: null }
  );
}

/** Human-readable blocker preventing activation, or `null` when ready to run the next step. */
export function activationBlocker(input: {
  readonly preview: ProjectedConnectorPreview | null;
  readonly activation: ActivationRunState | null;
  readonly dirtySinceCheck: boolean;
  readonly disconnected: boolean;
  readonly confirmedAddress: boolean;
  readonly confirmedReads: boolean;
  readonly confirmedVersionHeaders: boolean;
  readonly selectedWorkspaceIds: readonly string[];
  readonly audiences?: SelectedAudiences | undefined;
  readonly accountId: string;
  readonly connectionId: string;
  readonly requiredConnectionFields: readonly string[];
  readonly connectionValues: Readonly<Record<string, string>>;
  readonly hasSecretInput: boolean;
  readonly selectedSecretRefId: string;
}): string | null {
  const audiences = input.audiences ?? DEFAULT_AUDIENCES;
  if (input.disconnected) {
    return 'Disconnected from OpenKit. Wait for the connection to return or select Retry before changing Server settings.';
  }
  if (!input.preview || !input.activation) return 'Select Check proposal first.';
  if (input.dirtySinceCheck) {
    return 'The proposal changed after your last check. Select Check proposal again before turning it on.';
  }
  if (input.preview.selectionHeld) {
    return 'Held by Policy restrictions. Ask a Server or Workspace Policy administrator to review the holding restrictions before turning this version on.';
  }
  if (input.activation.staleReason) {
    return input.activation.staleReason;
  }
  if (hasUnknownActivationStep(input.activation)) {
    return 'A previous reply was lost. Select Check current state before continuing.';
  }
  if (input.activation.observedReadSet === null) {
    return 'Only a Server administrator can turn on an outside system. Ask a Server administrator to review and turn on this proposal.';
  }
  if (STEP_ORDER.some((step) => input.activation?.steps[step].status === 'running')) {
    return 'An activation step is currently running.';
  }
  if (isActivationComplete(input.activation)) {
    return 'This review is complete.';
  }
  if (!input.confirmedAddress) {
    return 'Confirm that you compared the address against an independent vendor source.';
  }
  if (input.preview.readCount > 0 && !input.confirmedReads) {
    return 'Confirm that each Action marked read makes no change to the outside system.';
  }
  if (input.preview.versionHeadersToConfirm.length > 0 && !input.confirmedVersionHeaders) {
    return 'Confirm that each version header only selects the vendor interface version.';
  }
  if (input.selectedWorkspaceIds.length === 0) {
    return 'Choose at least one Workspace for this outside system.';
  }
  if (!audiences.people && !audiences.workers) {
    return 'Choose at least one audience for this outside system.';
  }
  if (!input.accountId.trim()) {
    return 'Enter an account label for this connection.';
  }
  if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(input.connectionId.trim())) {
    return 'Connection ID must use lowercase letters, numbers, and hyphens.';
  }
  for (const fieldName of input.requiredConnectionFields) {
    if (!input.connectionValues[fieldName]?.trim()) {
      return `Enter a value for connection field "${fieldName}".`;
    }
  }
  if (
    (input.activation.steps.grant.status === 'pending' ||
      input.activation.steps['grant-workers'].status === 'pending') &&
    input.activation.secretReferenceId &&
    !input.activation.secretVersion
  ) {
    return 'Choose the current version of the Server Vault secret before giving permission.';
  }
  if (
    input.preview.authentication.kind !== 'none' &&
    input.activation.steps.secret.status === 'pending' &&
    !input.hasSecretInput &&
    !input.selectedSecretRefId
  ) {
    return 'Enter the secret or select an existing Server Vault secret.';
  }
  return null;
}

/** Formats a short non-secret digest prefix for display beside full expandable details. */
export function shortDigest(digest: string): string {
  return digest.length > 19 ? `${digest.slice(0, 19)}…` : digest;
}
