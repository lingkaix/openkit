import type { OperationInput, OperationOutput } from '@openkit/app-api-schemas';
import { ApiCallError, createRequestId } from '@openkit/core-client';
import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useConnection, useCoreClient } from '../../app/core-client';
import {
  ActionButton,
  Badge,
  Button,
  Card,
  CodeView,
  DisclosureButton,
  EmptyState,
  InlineAlert,
  ListRow,
  Page,
  PageHeader,
  Picker,
  Skeleton,
  StatusLight,
  Switch,
  TextField,
} from '../../primitives';
import { useWorkspaces } from '../workspace/data';
import { useCurrentWorkspaceId } from './data';
import {
  type ActivationRunState,
  type ActivationStepKey,
  type ActivationStepStatus,
  activationBlocker,
  type ConnectorAudience,
  type ConnectorInspectOutput,
  classifyActivationError,
  classifyReadActionError,
  createInitialActivationState,
  currentSelectionFromInspect,
  DEFAULT_AUDIENCES,
  type GeneralConnectorDeclaration,
  hasUnknownActivationStep,
  isActivationComplete,
  type ProjectedConnectorPreview,
  type ProjectedPreviewAction,
  parseProposalText,
  projectConnectorPreview,
  type ReadActionErrorState,
  reconcileActivationFromLiveState,
  refusedSecretVersion,
  type SelectedAudiences,
  type ServerInspectStatus,
  STEP_ORDER,
  safeOperationMessage,
  shortDigest,
  uniqueConfirmedVersionHeaders,
} from './outside-systems-model';
import { projectSafeValue, redactSecretShapedText } from './secret-safe';

type ActionSearchItem = OperationOutput<'action.search'>['items'][number];
type ConnectorSearchItem = ActionSearchItem & {
  readonly key: Extract<ActionSearchItem['key'], { readonly origin: 'connector' }>;
};

const CONNECTION_ID_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

const STEP_LABELS: Readonly<Record<ActivationStepKey, string>> = {
  stage: '1. Save this definition',
  secret: '2. Save secret in Server Vault',
  grant: '3. Permission for people and their agents',
  'grant-workers': '3b. Permission for Workers',
  select: '4. Turn on for chosen Workspaces',
};

function formatAudiences(audiences: SelectedAudiences): string {
  const parts: string[] = [];
  if (audiences.people) parts.push('People and their agents');
  if (audiences.workers) parts.push('Workers');
  return parts.length > 0 ? parts.join(', ') : 'None';
}

function stepTone(
  status: ActivationStepStatus
): 'neutral' | 'informative' | 'positive' | 'notice' | 'negative' {
  switch (status) {
    case 'saved':
      return 'positive';
    case 'running':
      return 'informative';
    case 'unknown':
      return 'notice';
    case 'failed':
      return 'negative';
    default:
      return 'neutral';
  }
}

function stepLabel(status: ActivationStepStatus): string {
  switch (status) {
    case 'saved':
      return 'Saved';
    case 'running':
      return 'In progress';
    case 'not-needed':
      return 'Not needed';
    case 'failed':
      return 'Failed';
    case 'unknown':
      return 'Outcome unknown';
    default:
      return 'Not started';
  }
}

function defaultConnectionId(entryId: string): string {
  const clean = entryId
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return clean ? `${clean}-main` : 'main';
}

function decodeBase64Utf8(base64: string): string {
  const binary = atob(base64);
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

function readActionPinId(item: ConnectorSearchItem): string {
  const scopePart =
    item.key.scope.kind === 'server' ? 'server' : `workspace:${item.key.scope.workspaceId}`;
  return `${scopePart}:${item.key.entryId}:${item.key.actionId}:${item.version}:${item.bindingRevision}`;
}

function collectConnectionValues(
  fields: readonly { readonly name: string }[],
  values: Readonly<Record<string, string>>
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const field of fields) {
    const val = values[field.name]?.trim();
    if (val) out[field.name] = val;
  }
  return out;
}

/**
 * Review a proposed outside system definition (`http-openapi`), verify Core's compiled
 * view without external contact, turn it on step by step for chosen Workspaces, and
 * verify one read as a signed-in person.
 */
export function OutsideSystemsScreen() {
  const client = useCoreClient();
  const connection = useConnection();
  const [searchParams] = useSearchParams();
  const currentWorkspaceId = useCurrentWorkspaceId();
  const workspacesQuery = useWorkspaces();

  // Proposal source state (never stores secrets).
  const [entryId, setEntryId] = useState('');
  const [endpoint, setEndpoint] = useState('');
  const [proposalText, setProposalText] = useState('');
  const [checkWorkspaceId, setCheckWorkspaceId] = useState('');
  const [sourceNotice, setSourceNotice] = useState<string | null>(null);
  const [parseError, setParseError] = useState<string | null>(null);
  const [dirtySinceCheck, setDirtySinceCheck] = useState(false);

  // Checked preview & live Server inspection state.
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [accessDenied, setAccessDenied] = useState(false);
  const [checkedDeclaration, setCheckedDeclaration] = useState<GeneralConnectorDeclaration | null>(
    null
  );
  const [requiredConnectionFields, setRequiredConnectionFields] = useState<
    readonly {
      readonly name: string;
      readonly required: boolean;
      readonly maxLength: number;
      readonly description?: string | undefined;
    }[]
  >([]);
  const [preview, setPreview] = useState<ProjectedConnectorPreview | null>(null);
  const [showTechnicalDetails, setShowTechnicalDetails] = useState(false);

  // Administrator review confirmations & activation choices.
  const [confirmedAddress, setConfirmedAddress] = useState(false);
  const [confirmedReads, setConfirmedReads] = useState(false);
  const [confirmedVersionHeaders, setConfirmedVersionHeaders] = useState(false);
  const [selectedWorkspaceIds, setSelectedWorkspaceIds] = useState<readonly string[]>([]);
  const [selectedAudiences, setSelectedAudiences] = useState<SelectedAudiences>(DEFAULT_AUDIENCES);
  const [accountId, setAccountId] = useState('');
  const [connectionId, setConnectionId] = useState('');
  const [connectionValues, setConnectionValues] = useState<Readonly<Record<string, string>>>({});
  // Secret text lives ONLY in the uncontrolled input ref, never in React state or query cache.
  const secretInputRef = useRef<HTMLInputElement | null>(null);
  const [hasSecretInput, setHasSecretInput] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Monotonic sequence counters discard late responses from earlier reviews/reconciliations.
  const checkSeqRef = useRef(0);
  const reconcileSeqRef = useRef(0);
  const readSeqRef = useRef(0);
  const sourceSeqRef = useRef(0);
  const writingRef = useRef(false);
  const [writing, setWriting] = useState(false);
  const [resent, setResent] = useState(false);
  const [stopped, setStopped] = useState(false);
  const [needsInspection, setNeedsInspection] = useState(false);

  // Step-by-step activation state.
  const [activation, setActivation] = useState<ActivationRunState | null>(null);
  const selectedSecretRefId = activation?.secretReferenceId ?? '';
  const [activationError, setActivationError] = useState<string | null>(null);
  const [verifyingState, setVerifyingState] = useState(false);

  // Existing outside system inspector & stable disable request identity.
  const [inspectEntryId, setInspectEntryId] = useState('');
  const [inspectBusy, setInspectBusy] = useState(false);
  const [inspectError, setInspectError] = useState<string | null>(null);
  const [inspected, setInspected] = useState<ConnectorInspectOutput | null>(null);
  const [disableBusy, setDisableBusy] = useState(false);
  const [disableNotice, setDisableNotice] = useState<string | null>(null);
  const [disableUnknown, setDisableUnknown] = useState(false);
  const disableRequestRef = useRef<{
    readonly entryId: string;
    readonly expectedRevision: number;
    readonly requestId: string;
  } | null>(null);

  // Post-activation read verification (person `action.search` / `action.read`, reads only).
  const [readWorkspaceId, setReadWorkspaceId] = useState('');
  const [readSearchBusy, setReadSearchBusy] = useState(false);
  const [readSearchError, setReadSearchError] = useState<string | null>(null);
  const [readActions, setReadActions] = useState<
    readonly (ConnectorSearchItem & { endpoint: string })[]
  >([]);
  const [selectedReadKey, setSelectedReadKey] = useState('');
  const chosenRead = readActions.find((item) => readActionPinId(item) === selectedReadKey);
  const [hasRunRead, setHasRunRead] = useState(false);
  const [readArgsText, setReadArgsText] = useState('{}');
  const [readRunBusy, setReadRunBusy] = useState(false);
  const [readRequestId, setReadRequestId] = useState<string | null>(null);
  const [readRunError, setReadRunError] = useState<ReadActionErrorState | null>(null);
  const [readValidationError, setReadValidationError] = useState<string | null>(null);
  const [readResult, setReadResult] = useState<{
    readonly value: string;
    readonly incomplete: boolean;
  } | null>(null);

  // Server Vault references (metadata only) for choosing an existing Server secret.
  const serverSecrets = useQuery({
    queryKey: ['settings', 'outside-systems', 'server-secrets'],
    staleTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    queryFn: async () => {
      try {
        const result = await client.operations['vault.server-mcp-reference-list']({});
        return result.items
          .filter((item) => item.status === 'active')
          .map((item) => ({
            referenceId: redactSecretShapedText(item.referenceId),
            currentVersion: item.currentVersion,
          }));
      } catch (error) {
        if (error instanceof ApiCallError && [401, 403].includes(error.status)) {
          throw new ApiCallError(
            error.status,
            'Only a Server administrator can view Server Vault secrets.'
          );
        }
        return [];
      }
    },
  });

  // Installed Server outside systems via `administration.connector-list`.
  const installedConnectors = useQuery({
    queryKey: ['settings', 'outside-systems', 'connector-list'],
    staleTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    queryFn: async () => {
      try {
        return await client.operations['administration.connector-list']({});
      } catch {
        return null;
      }
    },
  });

  const unknownStep =
    activation && STEP_ORDER.find((key) => activation.steps[key].status === 'unknown');
  const unknownStepActive = Boolean(unknownStep) && !stopped;
  const canResend =
    unknownStepActive &&
    unknownStep !== 'secret' &&
    !resent &&
    Boolean(activation?.inspection) &&
    (!activation?.staleReason || (unknownStep !== 'grant' && unknownStep !== 'grant-workers'));
  const reviewBusy = checking || verifyingState || writing;
  const sourceLocked = connection.failed || reviewBusy || unknownStepActive;
  const unknownStepActiveRef = useRef(unknownStepActive);
  unknownStepActiveRef.current = unknownStepActive;

  const clearSecretField = useCallback(() => {
    if (secretInputRef.current) secretInputRef.current.value = '';
    setHasSecretInput(false);
  }, []);

  // Clear secret material on unmount, disconnection, or access denial.
  useEffect(
    () => () => {
      writingRef.current = false;
      checkSeqRef.current += 1;
      reconcileSeqRef.current += 1;
      clearSecretField();
    },
    [clearSecretField]
  );
  useEffect(() => {
    if (connection.failed || accessDenied) clearSecretField();
  }, [connection.failed, accessDenied, clearSecretField]);

  const workspaceChoices = useMemo(
    () => (workspacesQuery.data ?? []).map((item) => ({ id: item.id, label: item.name })),
    [workspacesQuery.data]
  );

  useEffect(() => {
    const defaultWs = currentWorkspaceId ?? workspaceChoices[0]?.id ?? '';
    if (!checkWorkspaceId && defaultWs) setCheckWorkspaceId(defaultWs);
    if (!readWorkspaceId && defaultWs) setReadWorkspaceId(defaultWs);
  }, [currentWorkspaceId, workspaceChoices, checkWorkspaceId, readWorkspaceId]);

  const resetReadVerification = useCallback(() => {
    readSeqRef.current += 1;
    setReadSearchBusy(false);
    setReadRunBusy(false);
    setReadActions([]);
    setSelectedReadKey('');
    setReadArgsText('{}');
    setReadRequestId(null);
    setReadResult(null);
    setReadSearchError(null);
    setReadRunError(null);
    setReadValidationError(null);
  }, []);

  // Deep link loader: `/settings/outside-systems?workspaceId=...&artifactId=...&version=...`
  const deepWs = searchParams.get('workspaceId')?.trim() ?? '';
  const deepArtifactId = searchParams.get('artifactId')?.trim() ?? '';
  const deepVersionRaw = searchParams.get('version')?.trim() ?? '';

  useEffect(() => {
    if (!deepWs || !deepArtifactId || !deepVersionRaw) return;
    if (unknownStepActiveRef.current || writingRef.current) return;
    const artifactVersion = Number.parseInt(deepVersionRaw, 10);
    if (!Number.isSafeInteger(artifactVersion) || artifactVersion < 1) return;

    const sourceSeq = ++sourceSeqRef.current;
    let cancelled = false;
    setSourceNotice('Loading proposal from Workspace Artifact…');
    setParseError(null);
    void (async () => {
      try {
        const versionRead = await client.operations['artifact.version-read']({
          workspaceId: deepWs,
          artifactId: deepArtifactId,
          artifactVersion,
        });
        let text =
          typeof versionRead.artifact.content === 'string' ? versionRead.artifact.content : '';
        if (!text.trim()) {
          const fileRead = await client.operations['artifact.file-read']({
            workspaceId: deepWs,
            artifactId: deepArtifactId,
            artifactVersion,
          });
          text = decodeBase64Utf8(fileRead.contentBase64);
        }
        if (
          cancelled ||
          sourceSeq !== sourceSeqRef.current ||
          unknownStepActiveRef.current ||
          writingRef.current
        )
          return;
        // Invalidate any prior checked preview, confirmations, and secrets when loading a new Artifact.
        checkSeqRef.current += 1;
        reconcileSeqRef.current += 1;
        setChecking(false);
        setVerifyingState(false);
        setAccountId('');
        setConnectionId('');
        setConnectionValues({});
        setSelectedWorkspaceIds([]);
        setSelectedAudiences(DEFAULT_AUDIENCES);
        clearSecretField();
        setPreview(null);
        setActivation(null);
        setCheckedDeclaration(null);
        setConfirmedAddress(false);
        setConfirmedReads(false);
        setConfirmedVersionHeaders(false);
        setDirtySinceCheck(false);
        resetReadVerification();

        setCheckWorkspaceId(deepWs);
        setProposalText(text);
        const parsed = parseProposalText(text, '', '');
        setEntryId(parsed.ok ? parsed.entryId : '');
        setEndpoint(parsed.ok ? parsed.endpoint : '');
        setParseError(null);
        setSourceNotice(`Loaded Artifact version ${artifactVersion}.`);
        setCheckError(null);
        setActivationError(null);
      } catch (error) {
        if (cancelled || sourceSeq !== sourceSeqRef.current) return;
        if (error instanceof ApiCallError && [401, 403].includes(error.status)) {
          setSourceNotice(null);
          setParseError(
            'You do not have access to read that Workspace Artifact. Ask the author for the proposal JSON file and upload it here.'
          );
          return;
        }
        setSourceNotice(null);
        setParseError(
          safeOperationMessage(
            error,
            'Could not load the proposal Artifact. Upload the proposal JSON file instead.'
          )
        );
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [client, clearSecretField, deepWs, deepArtifactId, deepVersionRaw, resetReadVerification]);

  function pendingGrantStepsFor(
    needsSecret: boolean,
    audiences: SelectedAudiences
  ): Pick<ActivationRunState['steps'], 'grant' | 'grant-workers'> {
    return {
      grant:
        !needsSecret || !audiences.people
          ? {
              step: 'grant',
              status: 'not-needed',
              requestId: null,
              detail: !needsSecret
                ? 'No secret limit is needed when no secret is used.'
                : 'People and their agents are not selected.',
            }
          : {
              step: 'grant',
              status: 'pending',
              requestId: null,
              detail:
                'Makes sure the secret can be used only for people and their agents at this address and these Workspaces.',
            },
      'grant-workers':
        !needsSecret || !audiences.workers
          ? {
              step: 'grant-workers',
              status: 'not-needed',
              requestId: null,
              detail: !needsSecret
                ? 'No secret limit is needed when no secret is used.'
                : 'Workers are not selected.',
            }
          : {
              step: 'grant-workers',
              status: 'pending',
              requestId: null,
              detail:
                'Makes sure the secret can be used only for Workers at this address and these Workspaces.',
            },
    };
  }

  function invalidateUnsavedGrant(nextAudiences = selectedAudiences) {
    setActivation((prev) => {
      if (!prev || prev.steps.select.status === 'saved') return prev;
      if (hasUnknownActivationStep(prev)) return prev;
      const needsSecret = preview?.authentication.kind !== 'none';
      return {
        ...prev,
        peopleGrantId: null,
        workersGrantId: null,
        inspection: null,
        steps: {
          ...prev.steps,
          ...pendingGrantStepsFor(needsSecret, nextAudiences),
        },
      };
    });
  }

  function handleSelectExistingSecret(referenceId: string) {
    if (unknownStepActive) return;
    const selected = serverSecrets.data?.find((item) => item.referenceId === referenceId);
    if (referenceId && !selected) return;
    if (referenceId) clearSecretField();
    setActivation((prev) => {
      if (!prev || prev.steps.select.status === 'saved') return prev;
      if (hasUnknownActivationStep(prev)) return prev;
      if (prev.steps.secret.status === 'not-needed') return prev;
      return {
        ...prev,
        secretReferenceId: referenceId || null,
        secretVersion: selected?.currentVersion ?? null,
        inspection: null,
        peopleGrantId: null,
        workersGrantId: null,
        steps: {
          ...prev.steps,
          secret: referenceId
            ? {
                step: 'secret',
                status: 'saved',
                requestId: null,
                detail: `Uses selected Server Vault secret (${shortDigest(referenceId)}).`,
              }
            : {
                step: 'secret',
                status: 'pending',
                requestId: null,
                detail: 'Stores the entered secret in the Server Vault.',
              },
          ...pendingGrantStepsFor(true, selectedAudiences),
        },
      };
    });
  }

  function markInputsChanged() {
    if (unknownStepActive) return;
    checkSeqRef.current += 1;
    setSourceNotice(null);
    if (preview) setDirtySinceCheck(true);
    resetReadVerification();
    setParseError(null);
    setCheckError(null);
    setActivationError(null);
  }

  function applyLoadedProposalText(text: string, notice: string) {
    if (unknownStepActive) return;
    setProposalText(text);
    const parsed = parseProposalText(text, entryId, endpoint);
    if (parsed.ok) {
      setEntryId(parsed.entryId);
      setEndpoint(parsed.endpoint);
      setParseError(null);
    }
    markInputsChanged();
    setSourceNotice(notice);
  }

  function buildCheckConnectionPayload(
    targetEndpoint: string,
    targetAuthKind: 'none' | 'header',
    grantIds: { readonly people: string | null; readonly workers: string | null },
    targetAudiences: SelectedAudiences,
    targetConnId: string,
    targetAccountId: string,
    targetWorkspaceIds: readonly string[],
    connValues: Record<string, string>
  ): OperationInput<'action.connector-check'>['connection'] | undefined {
    const cleanConnId = targetConnId.trim();
    const cleanAcct = targetAccountId.trim();
    if (
      !CONNECTION_ID_RE.test(cleanConnId) ||
      !cleanAcct ||
      targetWorkspaceIds.length === 0 ||
      (!targetAudiences.people && !targetAudiences.workers)
    ) {
      return undefined;
    }
    const grants: Record<string, { secret: string }> = {};
    if (targetAuthKind === 'header') {
      if (targetAudiences.people && grantIds.people) grants.people = { secret: grantIds.people };
      if (targetAudiences.workers && grantIds.workers)
        grants.workers = { secret: grantIds.workers };
    }
    return {
      kind: 'http-openapi',
      connectionId: cleanConnId,
      endpoint: targetEndpoint,
      accountId: cleanAcct,
      connectionValues: connValues,
      workspaceIds: [...targetWorkspaceIds],
      audiences: { ...targetAudiences },
      grants,
    };
  }

  async function readLiveServerCatalogContext(targetEntryId: string): Promise<{
    readonly status: ServerInspectStatus;
    readonly inspect: ConnectorInspectOutput | null;
    readonly serverRevision: number | null;
  }> {
    try {
      const inspectResult = await client.operations['administration.connector-inspect']({
        catalogScope: { kind: 'server' },
        entryId: targetEntryId,
      });
      return { status: 'found', inspect: inspectResult, serverRevision: inspectResult.revision };
    } catch (error) {
      if (error instanceof ApiCallError && [401, 403].includes(error.status)) {
        throw error;
      }
      if (error instanceof ApiCallError && error.status === 404) {
        try {
          const connectorList = await client.operations['administration.connector-list']({});
          return { status: 'not-found', inspect: null, serverRevision: connectorList.revision };
        } catch (listError) {
          if (listError instanceof ApiCallError && [401, 403].includes(listError.status)) {
            throw listError;
          }
          return { status: 'failed', inspect: null, serverRevision: null };
        }
      }
      return { status: 'failed', inspect: null, serverRevision: null };
    }
  }

  async function handleCheckProposal() {
    if (sourceLocked || writingRef.current) return;
    setParseError(null);
    setCheckError(null);
    setActivationError(null);
    setAccessDenied(false);

    const parsed = parseProposalText(proposalText, entryId, endpoint);
    if (!parsed.ok) {
      setParseError(parsed.message);
      return;
    }
    const targetWorkspaceId =
      checkWorkspaceId || currentWorkspaceId || workspaceChoices[0]?.id || '';
    if (!targetWorkspaceId) {
      setParseError('Select a Workspace to run the zero-contact check.');
      return;
    }

    const seq = ++checkSeqRef.current;
    reconcileSeqRef.current += 1;

    setEntryId(parsed.entryId);
    setEndpoint(parsed.endpoint);
    setChecking(true);
    setConfirmedAddress(false);
    setConfirmedReads(false);
    setConfirmedVersionHeaders(false);
    resetReadVerification();
    try {
      const switchedTarget =
        preview !== null &&
        (preview.entryId !== parsed.entryId || preview.endpoint !== parsed.endpoint);
      const nextWorkspaces =
        switchedTarget || selectedWorkspaceIds.length === 0
          ? [targetWorkspaceId]
          : selectedWorkspaceIds;
      const nextConnValues = switchedTarget
        ? {}
        : collectConnectionValues(parsed.declarationFields, connectionValues);
      const nextAudiences = switchedTarget ? DEFAULT_AUDIENCES : selectedAudiences;
      const checkConnection = !switchedTarget
        ? buildCheckConnectionPayload(
            parsed.endpoint,
            parsed.declaration.authentication.kind,
            {
              people: activation?.peopleGrantId ?? null,
              workers: activation?.workersGrantId ?? null,
            },
            nextAudiences,
            connectionId,
            accountId,
            nextWorkspaces,
            nextConnValues
          )
        : undefined;

      const rawPreview = await client.operations['action.connector-check']({
        workspaceId: targetWorkspaceId,
        entryId: parsed.entryId,
        endpoint: parsed.endpoint,
        declaration: parsed.declaration,
        ...(checkConnection ? { connection: checkConnection } : {}),
      });
      if (seq !== checkSeqRef.current) return;

      let inspect: ConnectorInspectOutput | null = null;
      let serverRevision: number | null = rawPreview.catalogRevision;
      try {
        const live = await readLiveServerCatalogContext(parsed.entryId);
        if (seq !== checkSeqRef.current) return;
        if (live.status === 'found') inspect = live.inspect;
        if (serverRevision === null) serverRevision = live.serverRevision;
        if (live.serverRevision !== null && serverRevision !== live.serverRevision) {
          setDirtySinceCheck(true);
          setCheckError('The Server changed during the check. Check the proposal again.');
          return;
        }
      } catch (error) {
        if (error instanceof ApiCallError && [401, 403].includes(error.status)) {
          inspect = null;
        }
      }

      if (seq !== checkSeqRef.current) return;
      const projected = projectConnectorPreview(rawPreview, {
        catalogRevision: serverRevision,
        currentSelection: currentSelectionFromInspect(inspect),
      });
      if (switchedTarget || projected.authentication.kind === 'none') clearSecretField();
      if (switchedTarget) setConnectionValues({});
      resetReadVerification();
      setCheckedDeclaration(parsed.declaration);
      setRequiredConnectionFields(parsed.declarationFields);
      setPreview(projected);
      setShowTechnicalDetails(false);
      setDirtySinceCheck(false);
      setResent(false);
      setStopped(false);
      setNeedsInspection(false);
      setSelectedWorkspaceIds(nextWorkspaces);
      setSelectedAudiences(nextAudiences);
      setConnectionId((prev) =>
        switchedTarget
          ? defaultConnectionId(parsed.entryId)
          : prev.trim() || defaultConnectionId(parsed.entryId)
      );
      setAccountId((prev) =>
        switchedTarget
          ? projected.currentSelection?.accountId || ''
          : prev.trim() || projected.currentSelection?.accountId || ''
      );
      setActivation(
        createInitialActivationState(projected, {
          existingSecretReferenceId: switchedTarget ? null : selectedSecretRefId || null,
          existingSecretVersion: serverSecrets.data?.find(
            (item) => item.referenceId === selectedSecretRefId
          )?.currentVersion,
          inspect,
          fallbackCatalogRevision: serverRevision,
          connectionCheckedByCore: Boolean(checkConnection),
          audiences: nextAudiences,
        })
      );
    } catch (error) {
      if (seq !== checkSeqRef.current) return;
      setDirtySinceCheck(true);
      if (error instanceof ApiCallError && [401, 403].includes(error.status)) {
        setAccessDenied(true);
        setPreview(null);
        setActivation(null);
      } else {
        const detail = safeOperationMessage(error, '');
        setCheckError(
          detail
            ? `${detail} Fix this issue in the proposal or ask the proposal author for a corrected JSON file, then select Check proposal again.`
            : 'OpenKit could not validate this proposal. Ask the proposal author to verify the JSON document, then select Check proposal again.'
        );
      }
    } finally {
      if (seq === checkSeqRef.current) setChecking(false);
    }
  }

  /**
   * Read-only state reconciliation after a lost reply or error.
   * Calls ONLY read operations — never repeats a write blindly.
   */
  async function handleCheckCurrentState(review = activation) {
    if (!preview || !review || !checkedDeclaration || verifyingState || checking || writing) return;
    const targetWorkspaceId =
      checkWorkspaceId || selectedWorkspaceIds[0] || currentWorkspaceId || '';
    if (!targetWorkspaceId) return;

    const seq = ++reconcileSeqRef.current;
    const connValues = collectConnectionValues(requiredConnectionFields, connectionValues);
    const checkConnection = buildCheckConnectionPayload(
      preview.endpoint,
      preview.authentication.kind,
      { people: review.peopleGrantId, workers: review.workersGrantId },
      selectedAudiences,
      connectionId,
      accountId,
      selectedWorkspaceIds,
      connValues
    );

    setVerifyingState(true);
    setActivationError(null);
    try {
      const [rawPreview, live] = await Promise.all([
        client.operations['action.connector-check']({
          workspaceId: targetWorkspaceId,
          entryId: preview.entryId,
          endpoint: preview.endpoint,
          declaration: checkedDeclaration,
          ...(checkConnection ? { connection: checkConnection } : {}),
        }),
        readLiveServerCatalogContext(preview.entryId),
      ]);
      if (seq !== reconcileSeqRef.current) return;
      const freshPreview = projectConnectorPreview(rawPreview, {
        catalogRevision: rawPreview.catalogRevision ?? live.serverRevision,
        currentSelection: currentSelectionFromInspect(live.inspect),
      });
      const checked = reconcileActivationFromLiveState(review, {
        preview: freshPreview,
        inspect: live.inspect,
        inspectStatus: live.status,
        serverCatalogRevision: live.serverRevision,
        expectedWorkspaceIds: selectedWorkspaceIds,
        expectedAccountId: accountId.trim(),
        expectedConnectionId: connectionId.trim(),
        expectedConnectionValues: connValues,
        expectedAudiences: selectedAudiences,
        connectionCheckedByCore: Boolean(checkConnection),
      });
      setActivation(checked);
      if (checked.staleReason) {
        setConfirmedAddress(false);
        setConfirmedReads(false);
        setConfirmedVersionHeaders(false);
        clearSecretField();
      }
      setNeedsInspection(!checked.inspection);
      if (!checked.inspection)
        setActivationError(
          'OpenKit could not verify the current Server settings. Check current state again.'
        );
      await Promise.all([serverSecrets.refetch(), installedConnectors.refetch()]);
    } catch (error) {
      if (seq !== reconcileSeqRef.current) return;
      setActivation({ ...review, inspection: null });
      setNeedsInspection(true);
      setActivationError(
        error instanceof ApiCallError && [401, 403].includes(error.status)
          ? 'Ask a Server administrator to inspect the current settings.'
          : 'OpenKit could not verify the current Server settings. Check current state again.'
      );
    } finally {
      if (seq === reconcileSeqRef.current) setVerifyingState(false);
    }
  }

  async function handleActivate(replay = false) {
    if (writingRef.current || reviewBusy || connection.failed || needsInspection || stopped) return;
    if (replay ? !canResend : Boolean(blocker)) return;
    writingRef.current = true;
    sourceSeqRef.current += 1;
    setWriting(true);
    setSourceNotice(null);
    setResent(replay);
    try {
      await sendReviewedSteps(replay);
    } finally {
      writingRef.current = false;
      setWriting(false);
    }
  }

  // During recovery the entire form and checked preview stay fixed. Send only the unanswered step.
  async function sendReviewedSteps(replay: boolean) {
    if (!preview || !activation || !checkedDeclaration) return;
    setActivationError(null);
    let current = activation;
    const updateStep = (
      step: ActivationStepKey,
      patch: Partial<ActivationRunState['steps'][ActivationStepKey]>,
      extra?: Partial<ActivationRunState>
    ) => {
      current = {
        ...current,
        inspection: null,
        ...extra,
        steps: {
          ...current.steps,
          [step]: {
            ...current.steps[step],
            ...patch,
          },
        },
      };
      setActivation(current);
    };

    const filteredConnValues = collectConnectionValues(requiredConnectionFields, connectionValues);

    const handleStepFailure = (
      step: ActivationStepKey,
      error: unknown,
      fallbackMessage: string
    ) => {
      clearSecretField();
      const kind = classifyActivationError(error);
      if (replay || kind === 'unknown') {
        // A refusal of the second delivery does not decide the first one.
        if (
          error instanceof ApiCallError &&
          ['recovery_required', 'idempotency_key_conflict'].includes(error.code ?? '')
        )
          setResent(true);
        updateStep(step, {
          status: 'unknown',
          detail: 'OpenKit cannot confirm whether this step finished.',
        });
        return;
      }
      const message =
        kind === 'denied'
          ? 'OpenKit refused this change. Ask a Server administrator to check your access and Policy restrictions.'
          : kind === 'stale'
            ? 'The Server catalog or Policy changed. Check the proposal again.'
            : `${fallbackMessage} Check the proposal again.`;
      updateStep(step, { status: 'failed', detail: message }, { staleReason: message });
    };

    // Step 1: Stage definition version (never changes the serving version).
    if (replay ? unknownStep === 'stage' : current.steps.stage.status === 'pending') {
      const stageRequestId = current.steps.stage.requestId ?? createRequestId();
      const expectedRevision = current.observedCatalogRevision;
      const expectedPolicyWrites = current.observedPolicyWrites;
      if (expectedRevision === null || expectedPolicyWrites === null) {
        setActivationError(
          'Only a Server administrator can turn on an outside system. Run Check proposal as a Server administrator.'
        );
        return;
      }
      updateStep('stage', {
        status: 'running',
        requestId: stageRequestId,
        detail: 'Saving checked definition version…',
      });
      try {
        const staged = await client.operations['administration.connector-stage']({
          catalogScope: { kind: 'server' },
          entryId: preview.entryId,
          expectedRevision,
          expectedProposalDigest: preview.proposalDigest,
          proposedEndpoint: preview.endpoint,
          expectedPolicyWrites,
          requestId: stageRequestId,
          declaration: checkedDeclaration,
        });
        if (!writingRef.current) return;
        if (
          staged.versionDigest !== preview.declarationDigest ||
          staged.revision !== expectedRevision + 1
        ) {
          setResent(true);
          updateStep('stage', {
            status: 'unknown',
            detail: 'The Server result does not match the reviewed definition.',
          });
          clearSecretField();
          return;
        }
        updateStep(
          'stage',
          {
            status: 'saved',
            requestId: stageRequestId,
            detail: `Saved version ${shortDigest(staged.versionDigest)} at catalog revision ${staged.revision}.`,
          },
          {
            observedCatalogRevision: staged.revision,
            stagedVersionDigest: staged.versionDigest,
          }
        );
        if (replay) return handleCheckCurrentState(current);
      } catch (error) {
        handleStepFailure('stage', error, 'Could not save the definition version.');
        return;
      }
    }

    // Step 2: Store secret in Server Vault (only when authentication uses a header secret).
    if (
      preview.authentication.kind !== 'none' &&
      !replay &&
      current.steps.secret.status === 'pending'
    ) {
      const rawSecret = secretInputRef.current?.value ?? '';
      clearSecretField();
      if (!rawSecret) {
        updateStep('secret', {
          status: 'pending',
          detail: 'Enter the secret value again to store it in the Server Vault.',
        });
        setActivationError('Enter the secret value to store it in the Server Vault.');
        return;
      }
      const secretRequestId = current.steps.secret.requestId ?? createRequestId();
      updateStep('secret', {
        status: 'running',
        requestId: secretRequestId,
        detail: 'Storing secret in the Server Vault…',
      });
      try {
        const origin = new URL(preview.endpoint).origin;
        const created = await client.operations['vault.server-mcp-secret-create']({
          requestId: secretRequestId,
          material: rawSecret,
          destinations: [origin],
        });
        if (!writingRef.current) return;
        updateStep(
          'secret',
          {
            status: 'saved',
            requestId: secretRequestId,
            detail: 'Secret stored in Server Vault.',
          },
          { secretReferenceId: created.referenceId, secretVersion: created.currentVersion }
        );
        void serverSecrets.refetch();
      } catch (error) {
        handleStepFailure('secret', error, 'Could not store the secret in the Server Vault.');
        return;
      }
    }

    // Step 3 (per chosen audience): Create destination-, version-, and audience-bound Vault grants.
    const audienceGrants: readonly {
      readonly step: 'grant' | 'grant-workers';
      readonly audience: ConnectorAudience;
      readonly label: string;
      readonly field: 'peopleGrantId' | 'workersGrantId';
    }[] = [
      {
        step: 'grant',
        audience: 'people',
        label: 'people and their agents',
        field: 'peopleGrantId',
      },
      {
        step: 'grant-workers',
        audience: 'workers',
        label: 'Workers',
        field: 'workersGrantId',
      },
    ];
    for (const target of audienceGrants) {
      if (
        preview.authentication.kind !== 'header' ||
        !selectedAudiences[target.audience] ||
        !(replay ? unknownStep === target.step : current.steps[target.step].status === 'pending')
      ) {
        continue;
      }
      const { secretReferenceId: referenceId, secretVersion: expectedVersion } = current;
      if (!referenceId || !expectedVersion) {
        updateStep(target.step, {
          status: 'failed',
          detail: 'Store or select a Server Vault secret before creating a grant.',
        });
        setActivationError('Store or select a Server Vault secret before creating a grant.');
        return;
      }
      const grantRequestId = current.steps[target.step].requestId ?? createRequestId();
      updateStep(target.step, {
        status: 'running',
        requestId: grantRequestId,
        detail: `Creating Server Vault permission for ${target.label} in the chosen Workspaces…`,
      });
      try {
        const versionDigest = current.stagedVersionDigest ?? preview.declarationDigest;
        const connectorTarget = {
          entryId: preview.entryId,
          versionDigest,
          expectedVersion,
          slot: 'secret' as const,
          audience: target.audience,
          authentication: preview.authentication,
          connection: {
            kind: 'http-openapi' as const,
            connectionId: connectionId.trim(),
            endpoint: preview.endpoint,
            accountId: accountId.trim(),
            connectionValues: filteredConnValues,
            workspaceIds: [...selectedWorkspaceIds],
          },
        };
        const createdGrant = await client.operations['vault.server-mcp-grant-create']({
          requestId: grantRequestId,
          referenceId,
          connectorTarget,
        });
        if (!writingRef.current) return;
        updateStep(
          target.step,
          {
            status: 'saved',
            requestId: grantRequestId,
            detail: `Permission ${createdGrant.grantId} was saved for ${target.label} at this version and address.`,
          },
          { [target.field]: createdGrant.grantId }
        );
        if (replay) return handleCheckCurrentState(current);
      } catch (error) {
        const version = refusedSecretVersion(error);
        if (!replay && version !== null) {
          const message = `Someone else replaced this secret. The Server reported version ${version}. No permission was created by this request. Check the proposal again and review the secret.`;
          updateStep(target.step, { status: 'failed', detail: message }, { staleReason: message });
          await serverSecrets.refetch();
          return;
        }
        handleStepFailure(
          target.step,
          error,
          `OpenKit hasn't confirmed permission for ${target.label}. Check this request before turning the system on.`
        );
        return;
      }
    }

    // Step 4: Turn on the reviewed version and connection together for the chosen audiences.
    if (replay ? unknownStep === 'select' : current.steps.select.status === 'pending') {
      const selectRequestId = current.steps.select.requestId ?? createRequestId();
      const expectedRevision = current.observedCatalogRevision;
      const expectedPolicyWrites = current.observedPolicyWrites;
      if (expectedRevision === null || expectedPolicyWrites === null) {
        setActivationError(
          'Only a Server administrator can turn on an outside system. Run Check proposal as a Server administrator.'
        );
        return;
      }
      // Guard: never select an audience whose required Vault grant is unverified.
      if (preview.authentication.kind !== 'none') {
        if (selectedAudiences.people && !current.peopleGrantId) {
          setActivationError(
            "OpenKit hasn't confirmed permission for people and their agents. Check this request before turning the system on."
          );
          return;
        }
        if (selectedAudiences.workers && !current.workersGrantId) {
          setActivationError(
            "OpenKit hasn't confirmed permission for Workers. Check this request before turning the system on."
          );
          return;
        }
      }
      const versionDigest = current.stagedVersionDigest ?? preview.declarationDigest;
      updateStep('select', {
        status: 'running',
        requestId: selectRequestId,
        detail: 'Turning on reviewed outside system…',
      });
      const selectionGrants: Record<string, { secret: string }> = {};
      if (preview.authentication.kind !== 'none') {
        if (selectedAudiences.people && current.peopleGrantId) {
          selectionGrants.people = { secret: current.peopleGrantId };
        }
        if (selectedAudiences.workers && current.workersGrantId) {
          selectionGrants.workers = { secret: current.workersGrantId };
        }
      }
      try {
        const selected = await client.operations['administration.connector-select']({
          catalogScope: { kind: 'server' },
          entryId: preview.entryId,
          expectedRevision,
          expectedProposalDigest: preview.proposalDigest,
          expectedPolicyWrites,
          confirmedVersionHeaders: uniqueConfirmedVersionHeaders(preview),
          requestId: selectRequestId,
          versionDigest,
          connection: {
            kind: 'http-openapi',
            connectionId: connectionId.trim(),
            endpoint: preview.endpoint,
            accountId: accountId.trim(),
            connectionValues: filteredConnValues,
            workspaceIds: [...selectedWorkspaceIds],
            audiences: { ...selectedAudiences },
            grants: selectionGrants,
          },
        });
        if (!writingRef.current) return;
        updateStep(
          'select',
          {
            status: 'saved',
            requestId: selectRequestId,
            detail: `Turned on at catalog revision ${selected.revision}. Policy still decides each call.`,
          },
          { observedCatalogRevision: selected.revision }
        );
        setInspectEntryId(preview.entryId);
        resetReadVerification();
        if (selectedWorkspaceIds[0]) setReadWorkspaceId(selectedWorkspaceIds[0]);
        if (replay) return handleCheckCurrentState(current);
        void installedConnectors.refetch();
      } catch (error) {
        handleStepFailure('select', error, 'Could not turn on this outside system.');
      }
    }
  }

  async function handleInspectInstalled(overrideEntryId?: string) {
    const target = (overrideEntryId ?? inspectEntryId).trim();
    if (!target) {
      setInspectError('Enter the entry ID of an installed outside system.');
      return;
    }
    if (overrideEntryId) {
      if (!preview && target !== inspectEntryId) resetReadVerification();
      setInspectEntryId(target);
    }
    setInspectBusy(true);
    setInspectError(null);
    setDisableNotice(null);
    setDisableUnknown(false);
    try {
      const result = await client.operations['administration.connector-inspect']({
        catalogScope: { kind: 'server' },
        entryId: target,
      });
      setInspected(result);
      if (
        disableRequestRef.current &&
        (disableRequestRef.current.entryId !== result.entry.id ||
          disableRequestRef.current.expectedRevision !== result.revision ||
          !result.entry.binding?.enabled)
      ) {
        disableRequestRef.current = null;
      }
    } catch (error) {
      setInspected(null);
      setInspectError(
        error instanceof ApiCallError && [401, 403].includes(error.status)
          ? 'Ask a Server administrator to inspect the current settings.'
          : safeOperationMessage(error, 'Could not inspect that outside system.')
      );
    } finally {
      setInspectBusy(false);
    }
  }

  async function handleDisableInstalled() {
    if (!inspected || disableBusy) return;
    setDisableBusy(true);
    setDisableNotice(null);
    setInspectError(null);

    const existing = disableRequestRef.current;
    const requestId =
      existing &&
      existing.entryId === inspected.entry.id &&
      existing.expectedRevision === inspected.revision
        ? existing.requestId
        : createRequestId();
    disableRequestRef.current = {
      entryId: inspected.entry.id,
      expectedRevision: inspected.revision,
      requestId,
    };

    let disabledRevision: number;
    try {
      const result = await client.operations['administration.connector-disable']({
        catalogScope: { kind: 'server' },
        entryId: inspected.entry.id,
        expectedRevision: inspected.revision,
        requestId,
      });
      disabledRevision = result.revision;
      disableRequestRef.current = null;
      setDisableUnknown(false);
    } catch (error) {
      const kind = classifyActivationError(error);
      if (kind === 'denied') {
        setInspectError('Ask a Server administrator to turn off this system.');
      } else if (kind === 'unknown') {
        setDisableUnknown(true);
        setInspectError(
          'Reply lost while turning off this outside system. Inspect the system first to check whether it is already off before trying again.'
        );
      } else {
        disableRequestRef.current = null;
        setInspectError(safeOperationMessage(error, 'Could not turn off that outside system.'));
      }
      setDisableBusy(false);
      return;
    }

    setDisableNotice(
      `Turned off ${inspected.entry.id} at catalog revision ${disabledRevision}. Later calls will stop.`
    );
    try {
      const refreshed = await client.operations['administration.connector-inspect']({
        catalogScope: { kind: 'server' },
        entryId: inspected.entry.id,
      });
      setInspected(refreshed);
      await installedConnectors.refetch();
    } catch {
      setInspectError(
        `Turned off ${inspected.entry.id}, but OpenKit could not reload its updated details. Select Inspect system to refresh.`
      );
    } finally {
      setDisableBusy(false);
    }
  }

  async function handleFindReads() {
    const targetWs = readWorkspaceId || currentWorkspaceId || workspaceChoices[0]?.id || '';
    if (!targetWs) {
      setReadSearchError('Select a Workspace to search available read Actions.');
      return;
    }
    const targetEntryId = preview?.entryId ?? inspectEntryId.trim();
    resetReadVerification();
    const seq = readSeqRef.current;
    setReadSearchBusy(true);
    try {
      const [found, catalog] = await Promise.all([
        client.operations['action.search']({
          workspaceId: targetWs,
          query: targetEntryId,
          limit: 50,
        }),
        installedConnectors.refetch(),
      ]);
      if (seq !== readSeqRef.current) return;
      const connectorReads = found.items.filter(
        (item): item is ConnectorSearchItem =>
          item.key.origin === 'connector' &&
          item.key.scope.kind === 'server' &&
          item.effect === 'read' &&
          (!targetEntryId || item.key.entryId === targetEntryId)
      );
      // A proposal is not the destination of a live Action. Join the same version and binding that Core checks on use.
      const verified = connectorReads.flatMap((item) => {
        const entry = catalog.data?.entries.find((candidate) => candidate.id === item.key.entryId);
        const binding = entry?.binding;
        if (
          !binding?.enabled ||
          entry?.removed ||
          entry?.currentDigest !== item.version ||
          binding.revision !== item.bindingRevision ||
          !binding.connection.workspaceIds.includes(targetWs) ||
          !('endpoint' in binding.connection)
        )
          return [];
        return [{ ...item, endpoint: binding.connection.endpoint }];
      });
      if (verified.length !== connectorReads.length) {
        setReadSearchError(
          'OpenKit could not verify the read destination for some Actions. Find read Actions again.'
        );
      }
      setReadActions(verified);
      const first = verified[0];
      setSelectedReadKey(first ? readActionPinId(first) : '');
    } catch (error) {
      if (seq !== readSeqRef.current) return;
      setReadSearchError(safeOperationMessage(error, 'Could not list read Actions.'));
    } finally {
      if (seq === readSeqRef.current) setReadSearchBusy(false);
    }
  }

  async function handleRunRead() {
    const targetWs = readWorkspaceId || currentWorkspaceId || workspaceChoices[0]?.id || '';
    if (!targetWs || !chosenRead) {
      setReadValidationError('Search for and select a read Action first.');
      return;
    }
    let parsedArgs: Record<string, unknown>;
    try {
      const raw = JSON.parse(readArgsText.trim() || '{}');
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new Error('Arguments must be a JSON object.');
      }
      parsedArgs = raw as Record<string, unknown>;
    } catch {
      setReadValidationError('Read arguments must be a valid JSON object.');
      return;
    }

    const seq = ++readSeqRef.current;
    // Generate and show the request ID before submission so every read is independently trackable.
    const requestId = createRequestId();
    setHasRunRead(true);
    setReadRunBusy(true);
    setReadRequestId(requestId);
    setReadValidationError(null);
    setReadRunError(null);
    setReadResult(null);
    try {
      const response = await client.operations['action.read']({
        workspaceId: targetWs,
        key: chosenRead.key,
        version: chosenRead.version,
        bindingRevision: chosenRead.bindingRevision,
        arguments: parsedArgs as OperationInput<'action.read'>['arguments'],
        requestId,
      });
      if (seq !== readSeqRef.current) return;
      setReadResult({
        value: JSON.stringify(response.result, null, 2),
        incomplete: response.incomplete === true,
      });
    } catch (error) {
      if (seq !== readSeqRef.current) return;
      const classified = classifyReadActionError(error, targetWs, requestId);
      if (classified.kind === 'denied') resetReadVerification();
      setReadRunError(classified);
    } finally {
      if (seq === readSeqRef.current) setReadRunBusy(false);
    }
  }

  const blocker = activationBlocker({
    preview,
    activation,
    dirtySinceCheck,
    disconnected: connection.failed,
    confirmedAddress,
    confirmedReads,
    confirmedVersionHeaders,
    selectedWorkspaceIds,
    audiences: selectedAudiences,
    accountId,
    connectionId,
    requiredConnectionFields: requiredConnectionFields.filter((f) => f.required).map((f) => f.name),
    connectionValues,
    hasSecretInput,
    selectedSecretRefId,
  });

  const completedActivation = isActivationComplete(activation);
  const runningStep = Boolean(
    activation && STEP_ORDER.some((key) => activation.steps[key].status === 'running')
  );
  const inputsLocked =
    reviewBusy || completedActivation || Boolean(unknownStep) || Boolean(activation?.staleReason);
  const choicesLocked =
    inputsLocked ||
    Boolean(
      activation &&
        STEP_ORDER.some(
          (key) => activation.steps[key].status === 'saved' && activation.steps[key].requestId
        )
    );
  const activePrimaryAction: 'check' | 'verify' | 'activate' | 'none' = unknownStepActive
    ? 'verify'
    : !preview || dirtySinceCheck || stopped || activation?.staleReason
      ? 'check'
      : !completedActivation
        ? 'activate'
        : 'none';

  return (
    <Page>
      <PageHeader
        eyebrow="Administration"
        title="Outside systems"
        subtitle="Check what a proposed outside system can read and change without contacting it, then turn it on step by step for chosen Workspaces."
      />

      {connection.failed ? (
        <InlineAlert
          message="Disconnected from OpenKit. Wait for the connection to return or select Retry before changing Server settings."
          onRetry={connection.retry}
        />
      ) : null}

      {accessDenied ? (
        <EmptyState
          icon="key"
          title="Outside systems access denied"
          hint="Only a Server administrator can turn on an outside system. Ask a Server administrator to review and turn on this proposal."
        />
      ) : workspacesQuery.isLoading ? (
        <Skeleton lines={6} />
      ) : (
        <div className="flex flex-col gap-6">
          {/* 1. Open and check a proposal (zero contact) */}
          <Card className="flex flex-col gap-4">
            <div className="flex flex-col gap-1">
              <h2 className="text-lg font-heading text-fg-strong">Review a proposed system</h2>
              <p className="text-sm text-fg-muted">
                Checking inspects the definition inside OpenKit without saving it, contacting the
                outside system, or giving anyone access.
              </p>
            </div>

            <div className="grid gap-3 md:grid-cols-2">
              <TextField
                label="Entry ID"
                value={entryId}
                onChange={(value) => {
                  setEntryId(value);
                  markInputsChanged();
                }}
                placeholder="issue-tracker"
                isDisabled={sourceLocked}
              />
              <TextField
                label="HTTPS address"
                value={endpoint}
                onChange={(value) => {
                  setEndpoint(value);
                  markInputsChanged();
                }}
                placeholder="https://api.example.com"
                isDisabled={sourceLocked}
              />
            </div>

            {workspaceChoices.length > 0 ? (
              <Picker
                label="Workspace for check"
                selectedKey={checkWorkspaceId}
                onSelectionChange={(key) => {
                  if (key !== null && String(key) !== checkWorkspaceId) {
                    setCheckWorkspaceId(String(key));
                    markInputsChanged();
                  }
                }}
                items={workspaceChoices}
                isDisabled={sourceLocked}
              />
            ) : null}

            <div className="flex flex-col gap-1">
              <label
                htmlFor="outside-system-proposal-json"
                className="ok-field-label text-fg-muted"
              >
                Proposal JSON
              </label>
              <textarea
                id="outside-system-proposal-json"
                rows={8}
                value={proposalText}
                onChange={(event) => {
                  setProposalText(event.currentTarget.value);
                  markInputsChanged();
                }}
                placeholder='{"entryId":"issue-tracker","endpoint":"https://api.example.com","declaration":{"kind":"http-openapi",...}}'
                disabled={sourceLocked}
                className="w-full resize-y rounded-ok border border-border bg-card px-3 py-2 font-mono text-xs text-fg outline-none transition-colors placeholder:text-fg-muted hover:border-border-hover focus:border-accent focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus disabled:bg-disabled-bg disabled:text-disabled-fg"
              />
              <p className="text-xs text-fg-muted">
                Open a proposal link from a Workspace Artifact, upload a JSON file, or paste the
                checked document here.
              </p>
            </div>

            <input
              ref={fileInputRef}
              type="file"
              accept=".json,application/json"
              className="sr-only"
              aria-label="Upload proposal JSON file"
              disabled={sourceLocked}
              onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                event.currentTarget.value = '';
                if (!file || sourceLocked) return;
                const seq = ++sourceSeqRef.current;
                const checkAtUpload = checkSeqRef.current;
                const stillCurrent = () =>
                  seq === sourceSeqRef.current && checkAtUpload === checkSeqRef.current;
                void file.text().then(
                  (text) => {
                    if (!stillCurrent()) return;
                    reconcileSeqRef.current += 1;
                    setVerifyingState(false);
                    applyLoadedProposalText(text, `Loaded file ${file.name}.`);
                  },
                  () => {
                    if (stillCurrent()) setParseError('Could not read that proposal file.');
                  }
                );
              }}
            />

            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant={activePrimaryAction === 'check' ? 'accent' : 'secondary'}
                isDisabled={sourceLocked || !proposalText.trim()}
                onPress={() => void handleCheckProposal()}
              >
                {checking ? 'Checking proposal…' : 'Check proposal'}
              </Button>
              <Button
                variant="secondary"
                isDisabled={sourceLocked}
                onPress={() => fileInputRef.current?.click()}
              >
                Upload proposal file
              </Button>
            </div>

            {sourceNotice ? (
              <p role="status" className="text-xs text-fg-muted">
                {sourceNotice}
              </p>
            ) : null}
            {parseError ? <InlineAlert message={parseError} /> : null}
            {checkError ? <InlineAlert message={checkError} /> : null}
          </Card>

          {/* 2. What this outside system can read and change */}
          {preview ? (
            <Card className="flex flex-col gap-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-lg font-heading text-fg-strong">
                    What {redactSecretShapedText(preview.entryId)} can read and change
                  </h2>
                  <p className="text-sm text-fg-muted">
                    {preview.writeCount} write {preview.writeCount === 1 ? 'Action' : 'Actions'}
                    {' (shown first) · '}
                    {preview.readCount} read {preview.readCount === 1 ? 'Action' : 'Actions'}
                  </p>
                </div>
                <StatusLight tone={preview.selectionHeld ? 'negative' : 'informative'}>
                  {preview.selectionHeld
                    ? 'Held by Policy restrictions'
                    : 'Checked without contact'}
                </StatusLight>
              </div>

              {dirtySinceCheck ? (
                <InlineAlert
                  variant="notice"
                  title="Proposal changed after check"
                  message="The entry ID, address, or definition changed after you checked it. Select Check proposal again to review the exact version before turning anything on."
                />
              ) : null}

              {preview.selectionHeld ? (
                <InlineAlert
                  variant="negative"
                  title="Held by Policy restrictions"
                  message={
                    <div className="flex flex-col gap-2">
                      {preview.affectedRestrictions.length > 0 ? (
                        <>
                          <p>
                            This version cannot be turned on because an existing Policy restriction
                            would lose its effect. Ask a Server or Workspace Policy administrator to
                            review these restrictions first:
                          </p>
                          <ul className="list-disc pl-5 text-xs">
                            {preview.affectedRestrictions.map((restriction) => {
                              const wsLabel =
                                workspaceChoices.find((ws) => ws.id === restriction.workspaceId)
                                  ?.label ?? restriction.workspaceId;
                              return (
                                <li
                                  key={`${restriction.statementId}:${restriction.workspaceId}:${restriction.actionId ?? 'all'}`}
                                >
                                  <strong>{restriction.statementId}</strong> ({wsLabel}):{' '}
                                  {restriction.detail}
                                </li>
                              );
                            })}
                          </ul>
                        </>
                      ) : (
                        <p>
                          A Policy restriction you cannot view holds this change. Ask a Server or
                          Workspace Policy administrator to review it before turning this version
                          on.
                        </p>
                      )}
                      <div className="flex flex-wrap items-center gap-3 text-xs">
                        <Link
                          to="/settings/configuration"
                          className="font-bold text-accent underline underline-offset-2"
                        >
                          Open Server configuration
                        </Link>
                        <Link
                          to="/settings/general"
                          className="font-bold text-accent underline underline-offset-2"
                        >
                          Open Workspace settings
                        </Link>
                      </div>
                    </div>
                  }
                />
              ) : null}

              {!preview.selectionHeld && preview.affectedRestrictions.length > 0 ? (
                <InlineAlert
                  variant="informative"
                  title="Existing Policy rules that cover this change"
                  message={
                    <ul className="list-disc pl-5 text-xs">
                      {preview.affectedRestrictions.map((restriction) => (
                        <li
                          key={`${restriction.statementId}:${restriction.workspaceId}:${restriction.actionId ?? 'all'}`}
                        >
                          <strong>{restriction.statementId}</strong> ({restriction.workspaceId}):{' '}
                          {restriction.detail}
                        </li>
                      ))}
                    </ul>
                  }
                />
              ) : null}

              <InlineAlert
                variant="informative"
                title="Verify the address independently"
                message={`Compare ${preview.endpoint} against an independent vendor source before entering a secret.`}
              />

              <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
                <div>
                  <dt className="text-xs text-fg-muted">Exact destination address</dt>
                  <dd className="break-all font-mono text-xs text-fg-strong">{preview.endpoint}</dd>
                </div>
                <div>
                  <dt className="text-xs text-fg-muted">Sign-in method</dt>
                  <dd className="text-fg">
                    {preview.authentication.kind === 'none'
                      ? 'No secret'
                      : preview.authentication.scheme === 'bearer'
                        ? `Bearer secret in ${preview.authentication.headerName}`
                        : `Secret in ${preview.authentication.headerName}`}
                  </dd>
                </div>
              </dl>

              {preview.diff.length > 0 ? (
                <section
                  aria-label="Changes from current version"
                  className="flex flex-col gap-2 border-t border-separator pt-3"
                >
                  <h3 className="text-base font-heading text-fg-strong">
                    Changes from the current version
                  </h3>
                  {preview.diff.map((entry) => (
                    <ListRow key={entry.actionId} className="flex-wrap">
                      <div className="min-w-0 flex-1 text-xs">
                        <p className="font-bold text-fg-strong">
                          {entry.actionId}{' '}
                          <Badge tone={entry.change === 'unchanged' ? 'neutral' : 'notice'}>
                            {entry.change}
                          </Badge>
                        </p>
                        {entry.changedFields.length > 0 ? (
                          <p className="text-fg-muted">
                            Changed parts: {entry.changedFields.join(', ')}
                          </p>
                        ) : null}
                        {entry.constantDiffs.length > 0 ? (
                          <ul className="mt-1 list-disc pl-4 text-fg">
                            {entry.constantDiffs.map((diffItem) => (
                              <li key={`${diffItem.place}:${diffItem.name}`}>
                                Constant {diffItem.place}.{diffItem.name}:{' '}
                                <code>{String(diffItem.before ?? 'none')}</code> →{' '}
                                <code>{String(diffItem.after ?? 'none')}</code>
                              </li>
                            ))}
                          </ul>
                        ) : null}
                      </div>
                    </ListRow>
                  ))}
                </section>
              ) : null}

              {preview.versionHeadersToConfirm.length > 0 ? (
                <section
                  aria-label="Version headers to confirm"
                  className="flex flex-col gap-2 border-t border-separator pt-3"
                >
                  <h3 className="text-base font-heading text-fg-strong">
                    Version headers to confirm
                  </h3>
                  <p className="text-xs text-fg-muted">
                    Confirm that each fixed header below selects only the vendor interface version
                    at this destination.
                  </p>
                  {preview.versionHeadersToConfirm.map((header) => (
                    <ListRow key={`${header.actionId}:${header.name}`} className="flex-wrap">
                      <p className="font-mono text-xs text-fg">
                        {header.name}: {header.value} · Action {header.actionId} · {header.endpoint}
                      </p>
                    </ListRow>
                  ))}
                </section>
              ) : null}

              <section
                aria-label="Actions"
                className="flex flex-col gap-3 border-t border-separator pt-3"
              >
                <h3 className="text-base font-heading text-fg-strong">Actions (changes first)</h3>
                {preview.actions.map((action) => (
                  <ActionReviewItem key={action.id} action={action} />
                ))}
              </section>

              {preview.reviewChecks.length > 0 ? (
                <section
                  aria-label="Checklist from OpenKit"
                  className="flex flex-col gap-1 border-t border-separator pt-3"
                >
                  <h3 className="text-sm font-bold text-fg-strong">Before you turn this on</h3>
                  <ul className="list-disc pl-5 text-xs text-fg-muted">
                    {preview.reviewChecks.map((item) => (
                      <li key={item}>{item}</li>
                    ))}
                  </ul>
                </section>
              ) : null}
            </Card>
          ) : null}

          {/* 3. Turn on step by step */}
          {preview && activation ? (
            <Card className="flex flex-col gap-4">
              <div className="flex flex-col gap-1">
                <h2 className="text-lg font-heading text-fg-strong">Turn on step by step</h2>
                <p className="text-sm text-fg-muted">
                  Each step is saved separately. Only step 4 changes the active connection. If you
                  closed this page, check the Server and{' '}
                  <Link to="/settings/vault-admin" className="text-accent underline">
                    Vault administration
                  </Link>{' '}
                  before starting a new review. The page does not keep earlier requests.
                </p>
              </div>

              {/* Required review confirmations */}
              <div className="flex flex-col gap-2">
                <Switch
                  isSelected={confirmedAddress}
                  onChange={setConfirmedAddress}
                  isDisabled={inputsLocked}
                >
                  I compared {preview.endpoint} against an independent vendor source.
                </Switch>
                {preview.readCount > 0 ? (
                  <Switch
                    isSelected={confirmedReads}
                    onChange={setConfirmedReads}
                    isDisabled={inputsLocked}
                  >
                    I checked the vendor documentation and confirmed each Action marked read makes
                    no change to the outside system.
                  </Switch>
                ) : null}
                {preview.versionHeadersToConfirm.length > 0 ? (
                  <Switch
                    isSelected={confirmedVersionHeaders}
                    onChange={setConfirmedVersionHeaders}
                    isDisabled={inputsLocked}
                  >
                    I confirm each declared version header only selects the vendor interface version
                    at this destination.
                  </Switch>
                ) : null}
              </div>

              {/* Chosen Workspaces & Connection details */}
              <div className="flex flex-col gap-3 border-t border-separator pt-3">
                <h3 className="text-base font-heading text-fg-strong">Connection and Workspaces</h3>
                <div className="grid gap-3 md:grid-cols-2">
                  <TextField
                    label="Account label"
                    value={accountId}
                    onChange={(value) => {
                      setAccountId(value);
                      invalidateUnsavedGrant();
                    }}
                    placeholder="team-account"
                    description="Identifies which vendor account this connection reaches."
                    isDisabled={choicesLocked}
                  />
                  <TextField
                    label="Connection ID"
                    value={connectionId}
                    onChange={(value) => {
                      setConnectionId(value);
                      invalidateUnsavedGrant();
                    }}
                    placeholder="issue-tracker-main"
                    description="Lowercase letters, numbers, and hyphens."
                    isDisabled={choicesLocked}
                  />
                </div>

                {requiredConnectionFields.length > 0 ? (
                  <div className="grid gap-3 md:grid-cols-2">
                    {requiredConnectionFields.map((field) => (
                      <TextField
                        key={field.name}
                        label={`Connection field: ${field.name}${field.required ? ' (required)' : ''}`}
                        description={
                          field.description
                            ? `Author note (not verified by OpenKit): ${redactSecretShapedText(field.description)} Do not enter secrets here.`
                            : 'Author-declared connection value. Do not enter secrets here.'
                        }
                        value={connectionValues[field.name] ?? ''}
                        onChange={(value) => {
                          setConnectionValues((prev) => ({ ...prev, [field.name]: value }));
                          invalidateUnsavedGrant();
                        }}
                        isDisabled={choicesLocked}
                      />
                    ))}
                  </div>
                ) : null}

                <fieldset className="flex flex-col gap-2 border-0 p-0">
                  <legend className="text-xs font-bold text-fg-strong">
                    Workspaces that may use this system
                  </legend>
                  {workspaceChoices.length > 0 ? (
                    <div className="flex flex-col gap-1">
                      {workspaceChoices.map((ws) => {
                        const checked = selectedWorkspaceIds.includes(ws.id);
                        return (
                          <Switch
                            key={ws.id}
                            isSelected={checked}
                            isDisabled={choicesLocked}
                            onChange={(next) => {
                              setSelectedWorkspaceIds((prev) =>
                                next
                                  ? [...new Set([...prev, ws.id])]
                                  : prev.filter((id) => id !== ws.id)
                              );
                              invalidateUnsavedGrant();
                            }}
                          >
                            {ws.label}
                          </Switch>
                        );
                      })}
                    </div>
                  ) : (
                    <p className="text-xs text-fg-muted">No Workspaces available.</p>
                  )}
                </fieldset>

                <fieldset className="flex flex-col gap-2 border-0 p-0">
                  <legend className="text-xs font-bold text-fg-strong">
                    Who may use this system
                  </legend>
                  <div className="flex flex-col gap-1">
                    <Switch
                      isSelected={selectedAudiences.people}
                      isDisabled={choicesLocked}
                      onChange={(next) => {
                        const updated = { ...selectedAudiences, people: next };
                        setSelectedAudiences(updated);
                        invalidateUnsavedGrant(updated);
                      }}
                    >
                      People and their agents
                    </Switch>
                    <Switch
                      isSelected={selectedAudiences.workers}
                      isDisabled={choicesLocked}
                      onChange={(next) => {
                        const updated = { ...selectedAudiences, workers: next };
                        setSelectedAudiences(updated);
                        invalidateUnsavedGrant(updated);
                      }}
                    >
                      Workers
                    </Switch>
                  </div>
                  <p className="text-xs text-fg-muted">
                    A Worker also needs this system in its Agent setup.
                  </p>
                </fieldset>

                {preview.authentication.kind !== 'none' ? (
                  <div className="flex flex-col gap-3 border-t border-separator pt-3">
                    <h3 className="text-sm font-bold text-fg-strong">
                      Secret ({preview.authentication.headerName})
                    </h3>
                    <p className="text-xs text-fg-muted">
                      Enter the secret directly here. OpenKit sends it only to the Server Vault and
                      never keeps it in the page or shows it to agents.
                    </p>
                    <div className="flex flex-col gap-1">
                      <label
                        htmlFor="outside-system-secret"
                        className="ok-field-label text-fg-muted"
                      >
                        Secret value
                      </label>
                      <input
                        id="outside-system-secret"
                        ref={secretInputRef}
                        type="password"
                        autoComplete="off"
                        disabled={
                          inputsLocked ||
                          Boolean(selectedSecretRefId) ||
                          activation.steps.secret.status === 'saved'
                        }
                        onChange={(event) =>
                          setHasSecretInput(event.currentTarget.value.length > 0)
                        }
                        className="ok-field-control h-control-md rounded-ok border border-border bg-card px-3 text-sm text-fg outline-none transition-colors placeholder:text-fg-muted hover:border-border-hover focus:border-accent focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus disabled:bg-disabled-bg disabled:text-disabled-fg"
                      />
                    </div>
                    {(serverSecrets.data?.length ?? 0) > 0 ? (
                      <Picker
                        label="Or reuse an existing Server Vault secret"
                        selectedKey={selectedSecretRefId || '__new__'}
                        onSelectionChange={(key) => {
                          const raw = key === null ? '__new__' : String(key);
                          handleSelectExistingSecret(raw === '__new__' ? '' : raw);
                        }}
                        items={[
                          { id: '__new__', label: 'Enter a new secret above' },
                          ...(serverSecrets.data ?? []).map((item) => ({
                            id: item.referenceId,
                            label: `${item.referenceId} (v${item.currentVersion})`,
                          })),
                        ]}
                        isDisabled={choicesLocked}
                      />
                    ) : null}
                  </div>
                ) : null}
              </div>

              {/* Explicit activation steps */}
              <section
                aria-label="Activation steps"
                className="flex flex-col gap-2 border-t border-separator pt-3"
              >
                <h3 className="text-base font-heading text-fg-strong">Steps</h3>
                {STEP_ORDER.filter(
                  (stepKey) =>
                    stepKey !== 'grant-workers' ||
                    selectedAudiences.workers ||
                    activation.steps['grant-workers'].status !== 'not-needed'
                ).map((stepKey) => {
                  const record = activation.steps[stepKey];
                  return (
                    <ListRow key={stepKey} className="flex-wrap">
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-bold text-fg-strong">{STEP_LABELS[stepKey]}</p>
                        {record.detail ? (
                          <p className="text-xs text-fg-muted">{record.detail}</p>
                        ) : null}
                      </div>
                      <StatusLight tone={stepTone(record.status)} size="sm">
                        {record.status === 'saved' && !record.requestId
                          ? 'Already present'
                          : stepLabel(record.status)}
                      </StatusLight>
                    </ListRow>
                  );
                })}
              </section>

              {activation.secretReferenceId ? (
                <p className="break-all text-xs text-fg-muted">
                  Server Vault secret: {activation.secretReferenceId} · Reviewed version:{' '}
                  {activation.secretVersion ?? 'Not known'}
                </p>
              ) : null}
              {activation.inspection ? (
                <div role="status" className="flex flex-col gap-1 text-sm text-fg">
                  <strong>Current Server settings</strong>
                  <p>
                    {activation.inspection.staged
                      ? 'This definition is on the Server.'
                      : 'This definition is not on the Server.'}
                  </p>
                  <p className="break-all">
                    {activation.inspection.selectionMatches
                      ? 'The reviewed connection is on.'
                      : activation.inspection.selection?.enabled
                        ? `A different connection is on: ${activation.inspection.selection.endpoint} · Account ${redactSecretShapedText(activation.inspection.selection.accountId)}.`
                        : 'This outside system is off.'}
                  </p>
                </div>
              ) : null}
              {unknownStep ? (
                <InlineAlert
                  variant="notice"
                  title={
                    stopped
                      ? 'Stopped with outcome unknown'
                      : 'Reply lost — check current state first'
                  }
                  message={
                    <div className="flex flex-col gap-2">
                      <p className="break-all">
                        Request ID: {activation.steps[unknownStep].requestId}
                      </p>
                      <p>
                        Keep this ID. Current settings do not prove what happened to this request.
                        Stopping does not cancel it or undo earlier steps.
                      </p>
                      {unknownStep === 'secret' ||
                      resent ||
                      stopped ||
                      ((unknownStep === 'grant' || unknownStep === 'grant-workers') &&
                        activation.staleReason) ? (
                        <p>
                          Do not send another request. Ask a Server administrator to check this ID
                          in Audit and inspect the system. In{' '}
                          <Link className="text-accent underline" to="/settings/vault-admin">
                            Vault administration
                          </Link>
                          , check for an unused secret or permission and revoke it if appropriate.
                        </p>
                      ) : canResend ? (
                        <p>
                          OpenKit may return the original result or apply the change now. No later
                          step will run automatically.
                        </p>
                      ) : null}
                      {!stopped ? (
                        <div className="flex flex-wrap gap-2">
                          {canResend ? (
                            <Button
                              variant="secondary"
                              isDisabled={reviewBusy || connection.failed}
                              onPress={() => void handleActivate(true)}
                            >
                              Send the same request again
                            </Button>
                          ) : null}
                          <Button
                            variant="secondary"
                            isDisabled={reviewBusy}
                            onPress={() => {
                              setStopped(true);
                              setConfirmedAddress(false);
                              setConfirmedReads(false);
                              setConfirmedVersionHeaders(false);
                              clearSecretField();
                            }}
                          >
                            Stop with outcome unknown
                          </Button>
                        </div>
                      ) : null}
                    </div>
                  }
                />
              ) : null}

              {activation.staleReason ? (
                <InlineAlert
                  variant="notice"
                  title="Review is out of date"
                  message={activation.staleReason}
                />
              ) : null}

              {activationError && activationError !== activation.staleReason ? (
                <InlineAlert message={activationError} />
              ) : null}

              {completedActivation && activation.steps.select.requestId ? (
                <InlineAlert
                  variant="positive"
                  title="Outside system turned on"
                  message="OpenKit confirmed your request. Check current state to see which connection is on now."
                />
              ) : null}

              <p className="text-xs text-fg-muted">
                Turning this on connects {preview.entryId} to the selected Workspaces. Policy still
                decides each use. A Worker also needs this system in its Agent setup.
              </p>

              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant={activePrimaryAction === 'activate' ? 'accent' : 'secondary'}
                  isDisabled={Boolean(blocker) || reviewBusy || needsInspection || stopped}
                  onPress={() => void handleActivate()}
                >
                  {runningStep ? 'Turning on…' : 'Turn on outside system'}
                </Button>
                <Button
                  variant={activePrimaryAction === 'verify' ? 'accent' : 'secondary'}
                  isDisabled={connection.failed || reviewBusy || dirtySinceCheck || stopped}
                  onPress={() => void handleCheckCurrentState()}
                >
                  {verifyingState ? 'Checking current state…' : 'Check current state'}
                </Button>
              </div>
              {blocker && !unknownStepActive && !completedActivation && !activation.staleReason ? (
                <p className="text-xs text-fg-muted">{blocker}</p>
              ) : null}

              {/* Closed technical details: digest, revisions, catalog state, and exact schemas */}
              <section
                aria-label="Technical details"
                className="flex flex-col gap-3 border-t border-separator pt-3"
              >
                <div>
                  <DisclosureButton
                    isExpanded={showTechnicalDetails}
                    onPress={() => setShowTechnicalDetails((prev) => !prev)}
                  >
                    Technical details
                  </DisclosureButton>
                </div>
                {showTechnicalDetails ? (
                  <div className="flex flex-col gap-3">
                    <dl className="grid gap-x-6 gap-y-2 text-xs sm:grid-cols-2">
                      <div>
                        <dt className="text-fg-muted">Proposal digest</dt>
                        <dd className="break-all font-mono text-fg">{preview.proposalDigest}</dd>
                      </div>
                      <div>
                        <dt className="text-fg-muted">Definition digest</dt>
                        <dd className="break-all font-mono text-fg">{preview.declarationDigest}</dd>
                      </div>
                      <div>
                        <dt className="text-fg-muted">Server catalog revision at review</dt>
                        <dd className="text-fg">{preview.catalogRevision ?? 'Not reported'}</dd>
                      </div>
                      <div>
                        <dt className="text-fg-muted">Policy write count</dt>
                        <dd className="text-fg">{preview.policyWrites ?? 'Not reported'}</dd>
                      </div>
                    </dl>
                    {preview.currentSelection?.enabled ? (
                      <div className="rounded-ok border border-border bg-sunken p-3 text-xs text-fg">
                        <p className="font-bold text-fg-strong">
                          {activation.staleReason ||
                          activation.inspection ||
                          activation.steps.select.requestId
                            ? 'Connection at review'
                            : 'Currently serving version'}
                        </p>
                        <p className="mt-1 break-all text-fg-muted">
                          Version {shortDigest(preview.currentSelection.versionDigest)} · Binding
                          revision {preview.currentSelection.bindingRevision} ·{' '}
                          {preview.currentSelection.endpoint} · Account{' '}
                          {redactSecretShapedText(preview.currentSelection.accountId)}
                        </p>
                      </div>
                    ) : null}
                    {activation.inspection?.selection?.enabled ? (
                      <CodeView
                        label="Current version and connection"
                        value={JSON.stringify(
                          projectSafeValue(activation.inspection.selection),
                          null,
                          2
                        )}
                      />
                    ) : null}
                    {preview.actions.map((action) => (
                      <div key={action.id} className="grid gap-3 lg:grid-cols-2">
                        <CodeView
                          label={`Input schema (${action.id})`}
                          value={JSON.stringify(action.callerInputSchema, null, 2)}
                        />
                        <CodeView
                          label={`Output schema (${action.id})`}
                          value={
                            action.emptyBody
                              ? 'Empty response body (no fields returned).'
                              : JSON.stringify(action.outputSchema ?? {}, null, 2)
                          }
                        />
                      </div>
                    ))}
                  </div>
                ) : null}
              </section>
            </Card>
          ) : null}

          {/* 4. Verify one read as a signed-in person */}
          <Card className="flex flex-col gap-4">
            <div className="flex flex-col gap-1">
              <h2 className="text-lg font-heading text-fg-strong">Test one read Action</h2>
              <p className="text-sm text-fg-muted">
                After turning on an outside system, find one of its read Actions and run it as your
                signed-in account to verify the result.
              </p>
            </div>

            <div className="flex flex-wrap items-end gap-3">
              {workspaceChoices.length > 0 ? (
                <Picker
                  label="Workspace"
                  selectedKey={readWorkspaceId}
                  onSelectionChange={(key) => {
                    if (key !== null) {
                      const nextWs = String(key);
                      if (nextWs !== readWorkspaceId) {
                        resetReadVerification();
                        setReadWorkspaceId(nextWs);
                      }
                    }
                  }}
                  items={workspaceChoices}
                  isDisabled={connection.failed || readSearchBusy || readRunBusy}
                />
              ) : null}
              <Button
                variant="secondary"
                isDisabled={connection.failed || readSearchBusy || readRunBusy || !readWorkspaceId}
                onPress={() => void handleFindReads()}
              >
                {readSearchBusy ? 'Searching read Actions…' : 'Find read Actions'}
              </Button>
            </div>

            {readSearchError ? <InlineAlert message={readSearchError} /> : null}

            {readActions.length > 0 ? (
              <div className="flex flex-col gap-3">
                <Picker
                  label="Read Action"
                  selectedKey={selectedReadKey}
                  onSelectionChange={(key) => {
                    if (key !== null) {
                      readSeqRef.current += 1;
                      setSelectedReadKey(String(key));
                      setReadArgsText('{}');
                      setReadRequestId(null);
                      setReadResult(null);
                      setReadRunError(null);
                      setReadValidationError(null);
                    }
                  }}
                  items={readActions.map((item) => ({
                    id: readActionPinId(item),
                    label: `${item.key.entryId} · ${item.key.actionId}`,
                  }))}
                  isDisabled={connection.failed || readRunBusy}
                />
                <div className="flex flex-col gap-1">
                  <label
                    htmlFor="outside-system-read-args"
                    className="ok-field-label text-fg-muted"
                  >
                    Read arguments (JSON)
                  </label>
                  <textarea
                    id="outside-system-read-args"
                    rows={3}
                    value={readArgsText}
                    onChange={(event) => setReadArgsText(event.currentTarget.value)}
                    disabled={connection.failed || readRunBusy}
                    className="w-full resize-y rounded-ok border border-border bg-card px-3 py-2 font-mono text-xs text-fg outline-none transition-colors hover:border-border-hover focus:border-accent focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus disabled:bg-disabled-bg disabled:text-disabled-fg"
                  />
                </div>
                <p className="text-xs text-fg-muted">
                  {chosenRead &&
                    (hasRunRead
                      ? `Running this read contacts ${chosenRead.endpoint} using your signed-in account.`
                      : `On this page: Running this read contacts ${chosenRead.endpoint} for the first time using your signed-in account.`)}
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    variant="secondary"
                    isDisabled={connection.failed || readRunBusy || !chosenRead}
                    onPress={() => void handleRunRead()}
                  >
                    {readRunBusy ? 'Running read…' : 'Run read'}
                  </Button>
                </div>
              </div>
            ) : null}

            {readRequestId ? (
              <p className="break-all text-xs text-fg-muted">Request ID: {readRequestId}</p>
            ) : null}

            {readValidationError ? <InlineAlert message={readValidationError} /> : null}

            {readRunError?.kind === 'approval-required' ? (
              <InlineAlert
                variant="notice"
                title="Waiting for approval"
                message={
                  <div className="flex flex-col gap-2">
                    <p>
                      Waiting for approval. OpenKit hasn’t contacted{' '}
                      {chosenRead?.endpoint ?? 'this system'}.
                    </p>
                    <p>
                      <Link
                        className="text-accent underline"
                        to={`/w/${readRunError.workspaceId}/t/${readRunError.threadId}`}
                      >
                        View request
                      </Link>
                    </p>
                  </div>
                }
              />
            ) : readRunError?.kind === 'approval-running' ? (
              <InlineAlert
                variant="notice"
                title="Approval in progress"
                message="This request is waiting on an approval that is already running. Check the original request before starting another read."
              />
            ) : readRunError?.kind === 'unknown' ? (
              <InlineAlert
                variant="notice"
                title="Outcome unknown"
                message={
                  <div className="flex flex-col gap-2">
                    <p>
                      We can’t confirm whether the read finished. Check this request in{' '}
                      {workspaceChoices.find((w) => w.id === readRunError.workspaceId)?.label ??
                        readRunError.workspaceId}{' '}
                      before starting another read.
                    </p>
                    <p>
                      <Link
                        className="text-accent underline"
                        to={`/workspace/usage?workspaceId=${encodeURIComponent(readRunError.workspaceId)}&requestId=${encodeURIComponent(readRunError.requestId)}`}
                      >
                        View activity
                      </Link>
                    </p>
                  </div>
                }
              />
            ) : readRunError ? (
              <InlineAlert message={readRunError.message} />
            ) : null}

            {readResult ? (
              <div className="flex flex-col gap-2">
                {readResult.incomplete ? (
                  <InlineAlert
                    variant="notice"
                    title="Incomplete result"
                    message="The report stops at the last page OpenKit could read."
                  />
                ) : null}
                <p className="text-xs text-fg-muted">
                  Outside data — treat text from an outside system as untrusted.
                </p>
                <CodeView label="Read result" value={readResult.value} />
              </div>
            ) : null}
          </Card>

          {/* 5. Installed outside systems & inspect/disable */}
          <Card className="flex flex-col gap-4">
            <div className="flex flex-col gap-1">
              <h2 className="text-lg font-heading text-fg-strong">Inspect an installed system</h2>
              <p className="text-sm text-fg-muted">
                Look up a Server outside system by entry ID to check its active version or turn it
                off for later calls.
              </p>
            </div>
            {(installedConnectors.data?.entries.length ?? 0) > 0 ? (
              <div className="flex flex-col gap-1">
                {installedConnectors.data!.entries.map((entry) => (
                  <ListRow key={entry.id} className="flex-wrap">
                    <div className="min-w-0 flex-1">
                      <p className="font-mono text-sm font-bold text-fg-strong">{entry.id}</p>
                      <p className="text-xs text-fg-muted">
                        {entry.binding &&
                        'kind' in entry.binding.connection &&
                        entry.binding.connection.kind === 'http-openapi'
                          ? `${entry.binding.connection.endpoint} · Account ${redactSecretShapedText(entry.binding.connection.accountId)}`
                          : 'Saved on Server'}
                      </p>
                    </div>
                    <StatusLight
                      tone={
                        entry.removed ? 'neutral' : entry.binding?.enabled ? 'positive' : 'notice'
                      }
                      size="sm"
                    >
                      {entry.removed ? 'Removed' : entry.binding?.enabled ? 'Active' : 'Inactive'}
                    </StatusLight>
                    <ActionButton
                      isDisabled={connection.failed || inspectBusy}
                      onPress={() => void handleInspectInstalled(entry.id)}
                    >
                      Inspect
                    </ActionButton>
                  </ListRow>
                ))}
              </div>
            ) : null}
            <div className="flex flex-wrap items-end gap-2">
              <TextField
                label="Installed entry ID"
                value={inspectEntryId}
                onChange={(value) => {
                  if (!preview) resetReadVerification();
                  setInspectEntryId(value);
                }}
                placeholder="issue-tracker"
                isDisabled={connection.failed || inspectBusy}
              />
              <Button
                variant="secondary"
                isDisabled={connection.failed || inspectBusy || !inspectEntryId.trim()}
                onPress={() => void handleInspectInstalled()}
              >
                {inspectBusy ? 'Inspecting…' : 'Inspect system'}
              </Button>
            </div>
            {inspectError ? <InlineAlert message={inspectError} /> : null}
            {disableNotice ? (
              <p role="status" className="text-sm text-fg">
                {disableNotice}
              </p>
            ) : null}
            {inspected ? (
              <div className="flex flex-col gap-2 border-t border-separator pt-3 text-sm">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <p className="font-bold text-fg-strong">{inspected.entry.id}</p>
                    <p className="text-xs text-fg-muted">
                      Catalog revision {inspected.revision} · {inspected.versions.length} retained{' '}
                      {inspected.versions.length === 1 ? 'version' : 'versions'}
                    </p>
                  </div>
                  <StatusLight
                    tone={
                      inspected.entry.removed
                        ? 'neutral'
                        : inspected.entry.binding?.enabled
                          ? 'positive'
                          : 'notice'
                    }
                    size="sm"
                  >
                    {inspected.entry.removed
                      ? 'Removed'
                      : inspected.entry.binding?.enabled
                        ? 'Active'
                        : 'Inactive'}
                  </StatusLight>
                </div>
                {inspected.entry.binding ? (
                  <p className="text-xs text-fg-muted">
                    Binding revision {inspected.entry.binding.revision}
                    {'kind' in inspected.entry.binding.connection &&
                    inspected.entry.binding.connection.kind === 'http-openapi'
                      ? ` · ${inspected.entry.binding.connection.endpoint} · Account ${redactSecretShapedText(inspected.entry.binding.connection.accountId)} · Audiences: ${formatAudiences(inspected.entry.binding.connection.audiences)}`
                      : ''}
                  </p>
                ) : null}
                {inspected.entry.binding?.enabled && !inspected.entry.removed ? (
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <ActionButton
                      isDisabled={connection.failed || disableBusy || disableUnknown}
                      onPress={() => void handleDisableInstalled()}
                    >
                      {disableBusy ? 'Turning off…' : 'Turn off system'}
                    </ActionButton>
                  </div>
                ) : null}
              </div>
            ) : null}
          </Card>
        </div>
      )}
    </Page>
  );
}

function ActionReviewItem({ action }: { readonly action: ProjectedPreviewAction }) {
  return (
    <div className="flex flex-col gap-2 rounded-ok border border-border bg-sunken p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone={action.effect === 'write' ? 'notice' : 'informative'}>
            {action.effect === 'write' ? 'Write' : 'Read'}
          </Badge>
          <span className="font-mono text-sm font-bold text-fg-strong">{action.id}</span>
        </div>
        <span className="break-all font-mono text-xs text-fg">
          {action.method} {action.resolvedUrlTemplate}
        </span>
      </div>

      <p className="text-xs text-fg">{action.summary}</p>

      <dl className="grid gap-x-4 gap-y-2 text-xs sm:grid-cols-2">
        <div>
          <dt className="text-fg-muted">Targets</dt>
          <dd className="text-fg">{action.targets.join(', ') || 'None'}</dd>
        </div>
        <div>
          <dt className="text-fg-muted">Secret placement</dt>
          <dd className="text-fg">
            {action.secretPlacement.kind === 'none'
              ? 'No secret'
              : action.secretPlacement.scheme === 'bearer'
                ? `Bearer secret in ${action.secretPlacement.headerName}`
                : `Secret in ${action.secretPlacement.headerName}`}
          </dd>
        </div>
        <div>
          <dt className="text-fg-muted">Fixed constants</dt>
          <dd className="font-mono text-fg">
            {action.constants.length > 0
              ? action.constants.map((c) => `${c.place}.${c.name}=${String(c.value)}`).join(', ')
              : 'None'}
          </dd>
        </div>
        <div>
          <dt className="text-fg-muted">Connection fields</dt>
          <dd className="font-mono text-fg">
            {action.connectionBindings.length > 0
              ? action.connectionBindings
                  .map((b) => `${b.place}.${b.name} <- ${b.connectionField}`)
                  .join(', ')
              : 'None'}
          </dd>
        </div>
        <div>
          <dt className="text-fg-muted">Caller inputs</dt>
          <dd className="font-mono text-fg">
            {action.callerInputs.length > 0
              ? action.callerInputs
                  .map((inp) => `${inp.name} (${inp.place}${inp.required ? ', required' : ''})`)
                  .join(', ')
              : 'None'}
          </dd>
        </div>
        <div>
          <dt className="text-fg-muted">Expected reply</dt>
          <dd className="text-fg">
            Status {action.successStatuses.join(', ')}
            {action.emptyBody ? ' · empty body' : ' · declared JSON fields'}
            {action.successRule ? ` · fails when "${action.successRule.field}" is non-empty` : ''}
            {action.bodyContentType ? ` · sends ${action.bodyContentType}` : ''}
          </dd>
        </div>
      </dl>

      {action.conditionalWrite ? (
        <p className="text-xs text-fg-muted">
          Conditional write:{' '}
          {action.conditionalWrite.kind === 'header'
            ? `sends header ${action.conditionalWrite.name} from ${action.conditionalWrite.inputField}`
            : `checks body field ${action.conditionalWrite.field}`}
        </p>
      ) : null}

      <div className="rounded-ok border border-separator bg-card p-2 text-xs">
        <p className="font-bold text-fg-muted">Author text (not verified by OpenKit)</p>
        <p className="mt-1 text-fg">{action.purpose}</p>
        <p className="mt-1 text-fg-muted">
          Author-stated business object: {action.objectType} · Data class: {action.dataClass}
        </p>
      </div>
    </div>
  );
}
