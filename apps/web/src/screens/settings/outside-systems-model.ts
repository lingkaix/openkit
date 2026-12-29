import type { OperationInput, OperationOutput } from '@openkit/app-api-schemas';
import { ApiCallError } from '@openkit/core-client';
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

/** Complete step-by-step activation state for one checked proposal. */
export interface ActivationRunState {
  readonly proposalDigest: string;
  readonly declarationDigest: string;
  readonly observedCatalogRevision: number | null;
  readonly observedPolicyWrites: number | null;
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
  readonly steps: Readonly<Record<ActivationStepKey, ActivationStepRecord>>;
}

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
    readonly catalogRevision?: number | null | undefined;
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
    catalogRevision: raw.catalogRevision ?? fallback?.catalogRevision ?? null,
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

/** Builds the initial step-by-step activation state from Core's checked preview and live inspect data. */
export function createInitialActivationState(
  preview: ProjectedConnectorPreview,
  options: {
    readonly existingSecretReferenceId?: string | null | undefined;
    readonly existingSecretVersion?: number | null | undefined;
    readonly inspect?: ConnectorInspectOutput | null | undefined;
    readonly fallbackCatalogRevision?: number | null | undefined;
    readonly connectionCheckedByCore?: boolean | undefined;
    readonly audiences?: SelectedAudiences | undefined;
  } = {}
): ActivationRunState {
  const needsSecret = preview.authentication.kind !== 'none';
  const audiences = options.audiences ?? DEFAULT_AUDIENCES;
  const inspect = options.inspect ?? null;
  const connectionCheckedByCore = options.connectionCheckedByCore === true;
  const selectedRef = needsSecret ? options.existingSecretReferenceId || null : null;

  // Never let a later unrelated inspection revision silently replace the checked catalog revision.
  const reviewedCatalogRevision =
    preview.catalogRevision !== null
      ? preview.catalogRevision
      : (inspect?.revision ?? options.fallbackCatalogRevision ?? null);
  const inspectRevisionMismatch =
    preview.catalogRevision !== null &&
    inspect !== null &&
    inspect.revision !== preview.catalogRevision;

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

  const grantStep: ActivationStepRecord =
    !needsSecret || !audiences.people
      ? {
          step: 'grant',
          status: 'not-needed',
          requestId: null,
          detail: !needsSecret
            ? 'No secret limit is needed when no secret is used.'
            : 'People and their agents are not selected.',
        }
      : existingPeopleGrant?.grantId
        ? {
            step: 'grant',
            status: 'saved',
            requestId: null,
            detail:
              'The secret is already limited to people and their agents at this address and these Workspaces.',
          }
        : {
            step: 'grant',
            status: 'pending',
            requestId: null,
            detail:
              'Makes sure the secret can be used only for people and their agents at this address and these Workspaces.',
          };

  const workersGrantStep: ActivationStepRecord =
    !needsSecret || !audiences.workers
      ? {
          step: 'grant-workers',
          status: 'not-needed',
          requestId: null,
          detail: !needsSecret
            ? 'No secret limit is needed when no secret is used.'
            : 'Workers are not selected.',
        }
      : existingWorkersGrant?.grantId
        ? {
            step: 'grant-workers',
            status: 'saved',
            requestId: null,
            detail:
              'The secret is already limited to Workers at this address and these Workspaces.',
          }
        : {
            step: 'grant-workers',
            status: 'pending',
            requestId: null,
            detail:
              'Makes sure the secret can be used only for Workers at this address and these Workspaces.',
          };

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
    observedCatalogRevision: reviewedCatalogRevision,
    observedPolicyWrites: preview.policyWrites,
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

/** Inspection describes the current Server. Only the original command can settle a step or advance the reviewed revision. */
export function reconcileActivationFromLiveState(
  state: ActivationRunState,
  input: {
    readonly preview: ProjectedConnectorPreview;
    readonly inspect: ConnectorInspectOutput | null;
    readonly inspectStatus: ServerInspectStatus;
    readonly serverCatalogRevision: number | null;
    readonly expectedWorkspaceIds: readonly string[];
    readonly expectedAccountId: string;
    readonly expectedConnectionId: string;
    readonly expectedConnectionValues: Readonly<Record<string, string>>;
    readonly expectedAudiences?: SelectedAudiences | undefined;
    readonly connectionCheckedByCore: boolean;
  }
): ActivationRunState {
  const { preview, inspect, inspectStatus, serverCatalogRevision } = input;
  const expectedAudiences = input.expectedAudiences ?? DEFAULT_AUDIENCES;
  const revision = inspect?.revision ?? serverCatalogRevision;
  const coherent =
    inspectStatus !== 'failed' && revision !== null && revision === preview.catalogRevision;

  const alreadyStaged =
    (inspectStatus === 'found' &&
      (inspect?.versions.some((version) => version.digest === state.declarationDigest) ?? false)) ||
    preview.coreActivationSteps.some((s) => s.step === 'stage' && s.status === 'committed');

  // Require the full inspected binding (not a partial preview summary) to prove exact selection.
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

  // One publication could be the outstanding request. It still needs an answer and blocks all dependent writes.
  const awaitingPublication =
    coherent &&
    state.observedCatalogRevision !== null &&
    revision === state.observedCatalogRevision + 1 &&
    ((state.steps.stage.status === 'unknown' && alreadyStaged) ||
      (state.steps.select.status === 'unknown' && selectionMatches));
  let computedStaleReason: string | null = null;
  if (
    preview.proposalDigest !== state.proposalDigest ||
    preview.declarationDigest !== state.declarationDigest
  ) {
    computedStaleReason = 'The checked definition changed. Check the proposal again.';
  } else if (preview.selectionHeld) {
    computedStaleReason =
      'Policy restrictions now hold this change. Review the holding rules before trying again.';
  } else if (preview.policyWrites !== state.observedPolicyWrites || preview.policyWrites === null) {
    computedStaleReason =
      'Policy changed since this proposal was checked. Run Check proposal again before turning it on.';
  } else if (
    !awaitingPublication &&
    (preview.catalogRevision !== state.observedCatalogRevision ||
      (revision !== null && revision !== state.observedCatalogRevision))
  ) {
    computedStaleReason =
      'Another Server catalog change finished while you were reviewing. Run Check proposal again before continuing.';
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
    inspection: coherent
      ? { selection: inspectedSelection, selectionMatches, staged: alreadyStaged }
      : null,
    staleReason: state.staleReason ?? computedStaleReason,
  };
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
  if (
    input.activation.observedCatalogRevision === null ||
    input.activation.observedPolicyWrites === null
  ) {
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
