import type { OperationInput, OperationOutput } from '@openkit/app-api-schemas';
import { ApiCallError } from '@openkit/core-client';
import { redactSecretShapedText } from './secret-safe';

export type ConnectorCheckInput = OperationInput<'action.connector-check'>;
export type ConnectorCheckOutput = OperationOutput<'action.connector-check'>;
export type ConnectorInspectOutput = OperationOutput<'administration.connector-inspect'>;
export type GeneralConnectorDeclaration = ConnectorCheckInput['declaration'];
export type GeneralConnectorAuth = ConnectorCheckOutput['authentication'];

/** One compiled constant fixed by Core inside a general HTTP-OpenAPI Action. */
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
  readonly endpoint: string;
  readonly accountId: string;
  readonly workspaceIds: readonly string[];
  readonly audiences: { readonly people: boolean; readonly workers: boolean };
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
  readonly authentication: GeneralConnectorAuth;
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

/** Ordered steps to turn on a reviewed outside system. */
export type ActivationStepKey = 'stage' | 'secret' | 'grant' | 'select';

/** Observed state of one activation step. */
export type ActivationStepStatus =
  | 'pending'
  | 'running'
  | 'saved'
  | 'not-needed'
  | 'failed'
  | 'unknown';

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
  readonly peopleGrantId: string | null;
  readonly staleReason: string | null;
  readonly steps: Readonly<Record<ActivationStepKey, ActivationStepRecord>>;
}

/** Result of parsing pasted or uploaded proposal text. */
export type ParsedProposalDocument =
  | {
      readonly ok: true;
      readonly entryId: string;
      readonly endpoint: string;
      readonly declaration: GeneralConnectorDeclaration;
      readonly declarationFields: readonly {
        readonly name: string;
        readonly required: boolean;
        readonly maxLength: number;
        readonly description?: string | undefined;
      }[];
    }
  | { readonly ok: false; readonly message: string };

const STEP_ORDER: readonly ActivationStepKey[] = ['stage', 'secret', 'grant', 'select'];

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

/**
 * Parses a pasted or uploaded proposal JSON document.
 * Accepts either a full proposal (`{ entryId, endpoint, declaration }`) or a bare
 * `GeneralConnectorDeclaration` (`{ kind: 'http-openapi', ... }`) paired with form fields.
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
    declaration: declObj as unknown as GeneralConnectorDeclaration,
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
        endpoint: asString(currentSelObj.endpoint),
        accountId: asString(currentSelObj.accountId),
        workspaceIds: asStringArray(currentSelObj.workspaceIds),
        audiences: {
          people: asBoolean(currentSelAudiences?.people, true),
          workers: asBoolean(currentSelAudiences?.workers, false),
        },
        enabled: true,
      }
    : (fallback?.currentSelection ?? null);

  const usableGrants: ProjectedUsableGrant[] = raw.usableGrants
    .map((item) => asRecord(item))
    .filter((item): item is Record<string, unknown> => item !== null)
    .map((item) => ({
      audience: item.audience === 'workers' ? 'workers' : 'people',
      field: asString(item.field, 'secret'),
      grantId: typeof item.grantId === 'string' ? item.grantId : null,
      referenceId: typeof item.referenceId === 'string' ? item.referenceId : null,
      secretVersion: typeof item.secretVersion === 'number' ? item.secretVersion : null,
      usable: asBoolean(item.usable),
      reason: asString(item.reason),
    }));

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

/** Projects a general connector selection from `administration.connector-inspect`. */
export function currentSelectionFromInspect(
  inspect: ConnectorInspectOutput | null
): ProjectedCurrentSelection | null {
  if (!inspect?.entry.currentDigest || !inspect.entry.binding) return null;
  const { connection, revision, enabled } = inspect.entry.binding;
  if (!('kind' in connection) || connection.kind !== 'http-openapi') return null;
  return {
    versionDigest: inspect.entry.currentDigest,
    bindingRevision: revision,
    endpoint: connection.endpoint,
    accountId: connection.accountId,
    workspaceIds: [...connection.workspaceIds],
    audiences: { ...connection.audiences },
    enabled,
  };
}

/** Builds the initial step-by-step activation state from Core's checked preview and live inspect data. */
export function createInitialActivationState(
  preview: ProjectedConnectorPreview,
  options: {
    readonly existingSecretReferenceId?: string | null | undefined;
    readonly inspect?: ConnectorInspectOutput | null | undefined;
    readonly fallbackCatalogRevision?: number | null | undefined;
  } = {}
): ActivationRunState {
  const needsSecret = preview.authentication.kind !== 'none';
  const inspect = options.inspect ?? null;
  const alreadyStaged =
    preview.coreActivationSteps.some((s) => s.step === 'stage' && s.status === 'committed') ||
    (inspect?.versions.some((version) => version.digest === preview.declarationDigest) ?? false);
  const existingGrant = preview.usableGrants.find(
    (grant) => grant.audience === 'people' && grant.usable && grant.grantId
  );
  const hasExistingSecretRef = Boolean(options.existingSecretReferenceId);

  const stageStep: ActivationStepRecord = alreadyStaged
    ? {
        step: 'stage',
        status: 'saved',
        requestId: null,
        detail: 'This definition version is already saved in the Server catalog.',
      }
    : {
        step: 'stage',
        status: 'pending',
        requestId: null,
        detail: 'Saves the checked definition without changing any active connection.',
      };

  const secretStep: ActivationStepRecord = !needsSecret
    ? {
        step: 'secret',
        status: 'not-needed',
        requestId: null,
        detail: 'No secret is used by this definition.',
      }
    : hasExistingSecretRef
      ? {
          step: 'secret',
          status: 'saved',
          requestId: null,
          detail: 'Uses the selected Server Vault secret.',
        }
      : {
          step: 'secret',
          status: 'pending',
          requestId: null,
          detail: 'Stores the entered secret in the Server Vault.',
        };

  const grantStep: ActivationStepRecord = !needsSecret
    ? {
        step: 'grant',
        status: 'not-needed',
        requestId: null,
        detail: 'No Vault grant is needed when no secret is used.',
      }
    : existingGrant?.grantId
      ? {
          step: 'grant',
          status: 'saved',
          requestId: null,
          detail: 'A matching Server Vault grant is already active for this version and address.',
        }
      : {
          step: 'grant',
          status: 'pending',
          requestId: null,
          detail:
            'Creates a Vault grant bound to this exact version, address, account, and Workspaces.',
        };

  const selectStep: ActivationStepRecord = preview.coreActivationSteps.some(
    (s) => s.step === 'select' && s.status === 'committed'
  )
    ? {
        step: 'select',
        status: 'saved',
        requestId: null,
        detail: 'This reviewed version and connection are already active.',
      }
    : {
        step: 'select',
        status: 'pending',
        requestId: null,
        detail: 'Turns on the reviewed version for the chosen Workspaces.',
      };

  return {
    proposalDigest: preview.proposalDigest,
    declarationDigest: preview.declarationDigest,
    observedCatalogRevision:
      inspect?.revision ?? preview.catalogRevision ?? options.fallbackCatalogRevision ?? null,
    observedPolicyWrites: preview.policyWrites,
    stagedVersionDigest: alreadyStaged ? preview.declarationDigest : null,
    secretReferenceId: options.existingSecretReferenceId ?? existingGrant?.referenceId ?? null,
    peopleGrantId: existingGrant?.grantId ?? null,
    staleReason: null,
    steps: {
      stage: stageStep,
      secret: secretStep,
      grant: grantStep,
      select: selectStep,
    },
  };
}

/** Classifies a failed mutation so lost replies stay `unknown` and never look completed or safe to blindly repeat. */
export function classifyActivationError(
  error: unknown
): 'denied' | 'stale' | 'invalid' | 'unknown' {
  if (error instanceof ApiCallError) {
    if (error.status === 401 || error.status === 403) return 'denied';
    if (error.status === 409) return 'stale';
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

/**
 * Reconciles an interrupted activation against freshly read live Core state without repeating any write.
 * Detects committed steps, confirms missing steps, and flags stale catalog/Policy revisions.
 */
export function reconcileActivationFromLiveState(
  state: ActivationRunState,
  input: {
    readonly preview: ProjectedConnectorPreview;
    readonly inspect: ConnectorInspectOutput | null;
    readonly serverCatalogRevision: number | null;
    readonly expectedWorkspaceIds: readonly string[];
    readonly expectedAccountId: string;
    readonly expectedConnectionId: string;
  }
): ActivationRunState {
  const { preview, inspect, serverCatalogRevision } = input;
  const latestRevision = inspect?.revision ?? preview.catalogRevision ?? serverCatalogRevision;
  const alreadyStaged =
    preview.coreActivationSteps.some((s) => s.step === 'stage' && s.status === 'committed') ||
    (inspect?.versions.some((version) => version.digest === state.declarationDigest) ?? false);

  const liveSelection = currentSelectionFromInspect(inspect) ?? preview.currentSelection;
  const expectedWorkspacesSorted = [...input.expectedWorkspaceIds].sort();
  const liveWorkspacesSorted = liveSelection ? [...liveSelection.workspaceIds].sort() : [];
  const selectionMatches =
    Boolean(liveSelection?.enabled) &&
    liveSelection?.versionDigest === state.declarationDigest &&
    liveSelection?.endpoint === preview.endpoint &&
    liveSelection?.accountId === input.expectedAccountId &&
    expectedWorkspacesSorted.length === liveWorkspacesSorted.length &&
    expectedWorkspacesSorted.every((id, index) => id === liveWorkspacesSorted[index]);

  // Detect winning concurrent edits (Policy changed, proposal held, or catalog moved without our target landing).
  const stageNewlyCommitted = state.steps.stage.status !== 'saved' && alreadyStaged;
  const selectNewlyCommitted = state.steps.select.status !== 'saved' && selectionMatches;
  let staleReason: string | null = null;
  if (preview.selectionHeld) {
    staleReason =
      'Policy restrictions now hold this change. Review the affected restrictions before trying again.';
  } else if (
    state.observedPolicyWrites !== null &&
    preview.policyWrites !== null &&
    preview.policyWrites !== state.observedPolicyWrites
  ) {
    staleReason =
      'Policy changed since this proposal was checked. Review the proposal again before turning it on.';
  } else if (
    state.observedCatalogRevision !== null &&
    latestRevision !== null &&
    latestRevision > state.observedCatalogRevision &&
    !stageNewlyCommitted &&
    !selectNewlyCommitted
  ) {
    staleReason =
      'Another Server catalog change finished while you were reviewing. Check the proposal again before continuing.';
  }

  const nextSteps: Record<ActivationStepKey, ActivationStepRecord> = {
    stage: { ...state.steps.stage },
    secret: { ...state.steps.secret },
    grant: { ...state.steps.grant },
    select: { ...state.steps.select },
  };

  if (alreadyStaged) {
    nextSteps.stage = {
      ...nextSteps.stage,
      status: 'saved',
      detail: 'Confirmed saved in the Server catalog.',
    };
  } else if (nextSteps.stage.status === 'unknown') {
    nextSteps.stage = {
      ...nextSteps.stage,
      status: 'pending',
      detail: 'Confirmed not saved yet. You can run this step again with the same request ID.',
    };
  }

  if (selectionMatches) {
    nextSteps.select = {
      ...nextSteps.select,
      status: 'saved',
      detail: 'Confirmed active on the Server for the chosen Workspaces.',
    };
  } else if (nextSteps.select.status === 'unknown') {
    nextSteps.select = {
      ...nextSteps.select,
      status: 'pending',
      detail:
        'Confirmed not active yet. The previous connection was not changed; you can finish turning it on.',
    };
  }

  // Note: for secret/grant unknown steps, keep status 'unknown' unless an existing usable grant or
  // reference is explicitly confirmed, so no secret or grant is blindly created twice!
  const matchedGrant = preview.usableGrants.find(
    (grant) => grant.audience === 'people' && grant.usable && grant.grantId
  );
  if (matchedGrant?.grantId) {
    nextSteps.grant = {
      ...nextSteps.grant,
      status: 'saved',
      detail: 'Confirmed active Server Vault grant matches this version and address.',
    };
  }
  if (
    nextSteps.secret.status === 'unknown' &&
    (state.secretReferenceId || matchedGrant?.referenceId)
  ) {
    nextSteps.secret = {
      ...nextSteps.secret,
      status: 'saved',
      detail: 'Confirmed Server Vault secret is stored.',
    };
  }

  return {
    ...state,
    observedCatalogRevision: latestRevision ?? state.observedCatalogRevision,
    observedPolicyWrites: preview.policyWrites ?? state.observedPolicyWrites,
    stagedVersionDigest: alreadyStaged ? state.declarationDigest : state.stagedVersionDigest,
    secretReferenceId: state.secretReferenceId ?? matchedGrant?.referenceId ?? null,
    peopleGrantId: state.peopleGrantId ?? matchedGrant?.grantId ?? null,
    staleReason,
    steps: nextSteps,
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
  readonly accountId: string;
  readonly connectionId: string;
  readonly requiredConnectionFields: readonly string[];
  readonly connectionValues: Readonly<Record<string, string>>;
  readonly hasSecretInput: boolean;
  readonly selectedSecretRefId: string;
}): string | null {
  if (input.disconnected) return 'Disconnected. Reconnect before changing Server configuration.';
  if (!input.preview || !input.activation) return 'Check a proposal first.';
  if (input.dirtySinceCheck) {
    return 'The proposal inputs changed after the last check. Check the proposal again.';
  }
  if (input.preview.selectionHeld) {
    return 'This proposal is held by Policy restrictions and cannot be turned on.';
  }
  if (input.activation.staleReason) {
    return input.activation.staleReason;
  }
  if (hasUnknownActivationStep(input.activation)) {
    return 'A previous reply was lost. Check current state before continuing.';
  }
  if (input.activation.observedCatalogRevision === null) {
    return 'Could not read the current Server catalog revision. Check current state before continuing.';
  }
  if (STEP_ORDER.some((step) => input.activation?.steps[step].status === 'running')) {
    return 'An activation step is currently running.';
  }
  if (isActivationComplete(input.activation)) {
    return 'This reviewed version is already turned on.';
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
