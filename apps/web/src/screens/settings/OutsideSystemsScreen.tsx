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
  type ConnectorInspectOutput,
  classifyActivationError,
  createInitialActivationState,
  currentSelectionFromInspect,
  type GeneralConnectorDeclaration,
  hasUnknownActivationStep,
  isActivationComplete,
  type ProjectedConnectorPreview,
  type ProjectedPreviewAction,
  parseProposalText,
  projectConnectorPreview,
  reconcileActivationFromLiveState,
  type ServerInspectStatus,
  STEP_ORDER,
  safeOperationMessage,
  shortDigest,
  uniqueConfirmedVersionHeaders,
} from './outside-systems-model';
import { redactSecretShapedText } from './secret-safe';

type ActionSearchItem = OperationOutput<'action.search'>['items'][number];
type ConnectorSearchItem = ActionSearchItem & {
  readonly key: Extract<ActionSearchItem['key'], { readonly origin: 'connector' }>;
};

const CONNECTION_ID_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

const STEP_LABELS: Readonly<Record<ActivationStepKey, string>> = {
  stage: '1. Save this definition',
  secret: '2. Save secret in Server Vault',
  grant: '3. Limit secret to this address and these Workspaces',
  select: '4. Turn on for chosen Workspaces',
};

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
  const [accountId, setAccountId] = useState('');
  const [connectionId, setConnectionId] = useState('');
  const [connectionValues, setConnectionValues] = useState<Readonly<Record<string, string>>>({});
  const [selectedSecretRefId, setSelectedSecretRefId] = useState('');
  // Secret text lives ONLY in the uncontrolled input ref, never in React state or query cache.
  const secretInputRef = useRef<HTMLInputElement | null>(null);
  const [hasSecretInput, setHasSecretInput] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Monotonic sequence counters discard late responses from earlier reviews/reconciliations.
  const checkSeqRef = useRef(0);
  const reconcileSeqRef = useRef(0);

  // Step-by-step activation state.
  const [activation, setActivation] = useState<ActivationRunState | null>(null);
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
  const [readActions, setReadActions] = useState<readonly ConnectorSearchItem[]>([]);
  const [selectedReadKey, setSelectedReadKey] = useState('');
  const [readArgsText, setReadArgsText] = useState('{}');
  const [readRunBusy, setReadRunBusy] = useState(false);
  const [readRunError, setReadRunError] = useState<string | null>(null);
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

  const unknownStepActive = hasUnknownActivationStep(activation);
  const unknownStepActiveRef = useRef(unknownStepActive);
  unknownStepActiveRef.current = unknownStepActive;

  const clearSecretField = useCallback(() => {
    if (secretInputRef.current) secretInputRef.current.value = '';
    setHasSecretInput(false);
  }, []);

  // Clear secret material on unmount, disconnection, or access denial.
  useEffect(() => clearSecretField, [clearSecretField]);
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
    setReadActions([]);
    setSelectedReadKey('');
    setReadArgsText('{}');
    setReadResult(null);
    setReadSearchError(null);
    setReadRunError(null);
  }, []);

  // Deep link loader: `/settings/outside-systems?workspaceId=...&artifactId=...&version=...`
  const deepWs = searchParams.get('workspaceId')?.trim() ?? '';
  const deepArtifactId = searchParams.get('artifactId')?.trim() ?? '';
  const deepVersionRaw = searchParams.get('version')?.trim() ?? '';
  const loadedDeepKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (!deepWs || !deepArtifactId || !deepVersionRaw) return;
    if (unknownStepActiveRef.current) return;
    const artifactVersion = Number.parseInt(deepVersionRaw, 10);
    if (!Number.isSafeInteger(artifactVersion) || artifactVersion < 1) return;
    const key = `${deepWs}:${deepArtifactId}:${artifactVersion}`;
    if (loadedDeepKeyRef.current === key) return;
    loadedDeepKeyRef.current = key;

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
        if (cancelled || unknownStepActiveRef.current) return;
        // Invalidate any prior checked preview, confirmations, and secrets when loading a new Artifact.
        checkSeqRef.current += 1;
        reconcileSeqRef.current += 1;
        clearSecretField();
        setSelectedSecretRefId('');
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
        if (parsed.ok) {
          setEntryId(parsed.entryId);
          setEndpoint(parsed.endpoint);
          setParseError(null);
        }
        setSourceNotice(`Loaded Artifact version ${artifactVersion}.`);
        setCheckError(null);
        setActivationError(null);
      } catch (error) {
        if (cancelled) return;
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

  function invalidateUnsavedGrant() {
    setActivation((prev) => {
      if (!prev || prev.steps.select.status === 'saved') return prev;
      if (hasUnknownActivationStep(prev)) return prev;
      if (prev.steps.grant.status === 'not-needed') return prev;
      return {
        ...prev,
        peopleGrantId: null,
        steps: {
          ...prev.steps,
          grant: {
            step: 'grant',
            status: 'pending',
            requestId: null,
            detail:
              'Creates a Vault grant bound to this exact version, address, account, and Workspaces.',
          },
        },
      };
    });
  }

  function handleSelectExistingSecret(referenceId: string) {
    if (unknownStepActive) return;
    setSelectedSecretRefId(referenceId);
    if (referenceId) clearSecretField();
    setActivation((prev) => {
      if (!prev || prev.steps.select.status === 'saved') return prev;
      if (hasUnknownActivationStep(prev)) return prev;
      if (prev.steps.secret.status === 'not-needed') return prev;
      return {
        ...prev,
        secretReferenceId: referenceId || null,
        peopleGrantId: null,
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
          grant: {
            step: 'grant',
            status: 'pending',
            requestId: null,
            detail:
              'Creates a Vault grant bound to this exact version, address, account, and Workspaces.',
          },
        },
      };
    });
  }

  function markInputsChanged() {
    if (unknownStepActive) return;
    if (preview) setDirtySinceCheck(true);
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
    setSourceNotice(notice);
    markInputsChanged();
  }

  function buildCheckConnectionPayload(
    targetEndpoint: string,
    targetAuthKind: 'none' | 'header',
    grantId: string | null,
    targetConnId: string,
    targetAccountId: string,
    targetWorkspaceIds: readonly string[],
    connValues: Record<string, string>
  ): OperationInput<'action.connector-check'>['connection'] | undefined {
    const cleanConnId = targetConnId.trim();
    const cleanAcct = targetAccountId.trim();
    if (!CONNECTION_ID_RE.test(cleanConnId) || !cleanAcct || targetWorkspaceIds.length === 0) {
      return undefined;
    }
    return {
      kind: 'http-openapi',
      connectionId: cleanConnId,
      endpoint: targetEndpoint,
      accountId: cleanAcct,
      connectionValues: connValues,
      workspaceIds: [...targetWorkspaceIds],
      audiences: { people: true, workers: false },
      grants: targetAuthKind === 'header' && grantId ? { people: { secret: grantId } } : {},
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
    if (checking || verifyingState || unknownStepActive) return;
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
      const checkConnection = !switchedTarget
        ? buildCheckConnectionPayload(
            parsed.endpoint,
            parsed.declaration.authentication.kind,
            activation?.peopleGrantId ?? null,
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
      } catch (error) {
        if (error instanceof ApiCallError && [401, 403].includes(error.status)) {
          inspect = null;
        }
      }

      const projected = projectConnectorPreview(rawPreview, {
        catalogRevision: serverRevision,
        currentSelection: currentSelectionFromInspect(inspect),
      });
      if (switchedTarget || projected.authentication.kind === 'none') {
        clearSecretField();
        setSelectedSecretRefId('');
      }
      if (switchedTarget) {
        setConnectionValues({});
        resetReadVerification();
      }
      setCheckedDeclaration(parsed.declaration);
      setRequiredConnectionFields(parsed.declarationFields);
      setPreview(projected);
      setShowTechnicalDetails(false);
      setDirtySinceCheck(false);
      setConfirmedAddress(false);
      setConfirmedReads(false);
      setConfirmedVersionHeaders(false);
      setSelectedWorkspaceIds(nextWorkspaces);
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
          inspect,
          fallbackCatalogRevision: serverRevision,
          connectionCheckedByCore: Boolean(checkConnection),
        })
      );
    } catch (error) {
      if (seq !== checkSeqRef.current) return;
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
  async function handleCheckCurrentState() {
    if (!preview || !activation || !checkedDeclaration || verifyingState || checking) return;
    const targetWorkspaceId =
      checkWorkspaceId || selectedWorkspaceIds[0] || currentWorkspaceId || '';
    if (!targetWorkspaceId) return;

    const seq = ++reconcileSeqRef.current;
    const reviewDigest = preview.proposalDigest;
    const connValues = collectConnectionValues(requiredConnectionFields, connectionValues);
    const checkConnection = buildCheckConnectionPayload(
      preview.endpoint,
      preview.authentication.kind,
      activation.peopleGrantId,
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
      setPreview((prev) => (prev && prev.proposalDigest === reviewDigest ? freshPreview : prev));
      setActivation((prev) => {
        if (!prev || prev.proposalDigest !== reviewDigest) return prev;
        return reconcileActivationFromLiveState(prev, {
          preview: freshPreview,
          inspect: live.inspect,
          inspectStatus: live.status,
          serverCatalogRevision: live.serverRevision,
          expectedWorkspaceIds: selectedWorkspaceIds,
          expectedAccountId: accountId.trim(),
          expectedConnectionId: connectionId.trim(),
          expectedConnectionValues: connValues,
          connectionCheckedByCore: Boolean(checkConnection),
        });
      });
      await Promise.all([serverSecrets.refetch(), installedConnectors.refetch()]);
    } catch (error) {
      if (seq !== reconcileSeqRef.current) return;
      if (error instanceof ApiCallError && [401, 403].includes(error.status)) {
        setAccessDenied(true);
        setPreview(null);
        setActivation(null);
      } else {
        setActivationError(
          safeOperationMessage(
            error,
            'Could not read current Server state. Wait and check current state again before retrying any step.'
          )
        );
      }
    } finally {
      if (seq === reconcileSeqRef.current) setVerifyingState(false);
    }
  }

  async function handleActivate() {
    if (!preview || !activation || !checkedDeclaration) return;
    const blocker = activationBlocker({
      preview,
      activation,
      dirtySinceCheck,
      disconnected: connection.failed,
      confirmedAddress,
      confirmedReads,
      confirmedVersionHeaders,
      selectedWorkspaceIds,
      accountId,
      connectionId,
      requiredConnectionFields: requiredConnectionFields
        .filter((f) => f.required)
        .map((f) => f.name),
      connectionValues,
      hasSecretInput,
      selectedSecretRefId,
    });
    if (blocker) {
      setActivationError(blocker);
      return;
    }

    setActivationError(null);
    let current = activation;
    const updateStep = (
      step: ActivationStepKey,
      patch: Partial<ActivationRunState['steps'][ActivationStepKey]>,
      extra?: Partial<ActivationRunState>
    ) => {
      current = {
        ...current,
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

    const rawSecret = secretInputRef.current?.value ?? '';
    clearSecretField();

    const filteredConnValues = collectConnectionValues(requiredConnectionFields, connectionValues);

    const handleStepFailure = (
      step: ActivationStepKey,
      error: unknown,
      fallbackMessage: string
    ) => {
      const kind = classifyActivationError(error);
      if (kind === 'denied') {
        const message = safeOperationMessage(
          error,
          'Only a Server administrator can turn on an outside system.'
        );
        if (error instanceof ApiCallError && error.status === 403 && /restriction/i.test(message)) {
          updateStep(step, { status: 'failed', detail: message }, { staleReason: message });
          setActivationError(message);
          return;
        }
        setAccessDenied(true);
        setPreview(null);
        setActivation(null);
        return;
      }
      if (kind === 'stale') {
        const message = safeOperationMessage(
          error,
          'The Server catalog or Policy changed since this proposal was checked. Check the proposal again.'
        );
        updateStep(step, { status: 'failed', detail: message }, { staleReason: message });
        setActivationError(message);
        return;
      }
      if (kind === 'invalid') {
        const message = safeOperationMessage(error, fallbackMessage);
        updateStep(step, { status: 'failed', detail: message });
        setActivationError(message);
        return;
      }
      // Lost reply / transport failure / 5xx: mark ONLY this step unknown and never repeat blindly.
      const unknownDetail =
        'Reply lost. OpenKit cannot confirm whether this step finished. Check current state before continuing.';
      updateStep(step, { status: 'unknown', detail: unknownDetail });
      setActivationError(unknownDetail);
    };

    // Step 1: Stage definition version (never changes the serving version).
    if (current.steps.stage.status === 'pending' || current.steps.stage.status === 'failed') {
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
      } catch (error) {
        handleStepFailure('stage', error, 'Could not save the definition version.');
        return;
      }
    }

    // Step 2: Store secret in Server Vault (only when authentication uses a header secret).
    if (
      preview.authentication.kind !== 'none' &&
      (current.steps.secret.status === 'pending' || current.steps.secret.status === 'failed')
    ) {
      if (selectedSecretRefId) {
        updateStep(
          'secret',
          { status: 'saved', detail: 'Using selected Server Vault secret.' },
          { secretReferenceId: selectedSecretRefId }
        );
      } else {
        if (!rawSecret) {
          updateStep('secret', {
            status: 'failed',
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
          updateStep(
            'secret',
            {
              status: 'saved',
              requestId: secretRequestId,
              detail: `Secret stored in Server Vault (${shortDigest(created.referenceId)}).`,
            },
            { secretReferenceId: created.referenceId }
          );
          await serverSecrets.refetch();
        } catch (error) {
          handleStepFailure('secret', error, 'Could not store the secret in the Server Vault.');
          return;
        }
      }
    }

    // Step 3: Create destination-, version-, and audience-bound Vault grant (people audience only in step 1).
    if (
      preview.authentication.kind === 'header' &&
      (current.steps.grant.status === 'pending' || current.steps.grant.status === 'failed')
    ) {
      const referenceId = current.secretReferenceId || selectedSecretRefId;
      if (!referenceId) {
        updateStep('grant', {
          status: 'failed',
          detail: 'Store or select a Server Vault secret before creating a grant.',
        });
        setActivationError('Store or select a Server Vault secret before creating a grant.');
        return;
      }
      const grantRequestId = current.steps.grant.requestId ?? createRequestId();
      updateStep('grant', {
        status: 'running',
        requestId: grantRequestId,
        detail: 'Creating Server Vault grant for people in the chosen Workspaces…',
      });
      try {
        const versionDigest = current.stagedVersionDigest ?? preview.declarationDigest;
        const createdGrant = await client.operations['vault.server-mcp-grant-create']({
          requestId: grantRequestId,
          referenceId,
          connectorTarget: {
            entryId: preview.entryId,
            versionDigest,
            slot: 'secret',
            audience: 'people',
            authentication: preview.authentication,
            connection: {
              kind: 'http-openapi',
              connectionId: connectionId.trim(),
              endpoint: preview.endpoint,
              accountId: accountId.trim(),
              connectionValues: filteredConnValues,
              workspaceIds: [...selectedWorkspaceIds],
            },
          },
        });
        updateStep(
          'grant',
          {
            status: 'saved',
            requestId: grantRequestId,
            detail: `Grant ${shortDigest(createdGrant.grantId)} created for this version and address.`,
          },
          { peopleGrantId: createdGrant.grantId }
        );
      } catch (error) {
        handleStepFailure(
          'grant',
          error,
          'Could not create the Server Vault grant for this outside system.'
        );
        return;
      }
    }

    // Step 4: Turn on the reviewed version and connection together (people audience only in step 1).
    if (current.steps.select.status === 'pending' || current.steps.select.status === 'failed') {
      const selectRequestId = current.steps.select.requestId ?? createRequestId();
      const expectedRevision = current.observedCatalogRevision;
      const expectedPolicyWrites = current.observedPolicyWrites;
      if (expectedRevision === null || expectedPolicyWrites === null) {
        setActivationError(
          'Only a Server administrator can turn on an outside system. Run Check proposal as a Server administrator.'
        );
        return;
      }
      const versionDigest = current.stagedVersionDigest ?? preview.declarationDigest;
      updateStep('select', {
        status: 'running',
        requestId: selectRequestId,
        detail: 'Turning on reviewed outside system…',
      });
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
            audiences: { people: true, workers: false },
            grants:
              preview.authentication.kind !== 'none' && current.peopleGrantId
                ? { people: { secret: current.peopleGrantId } }
                : {},
          },
        });
        updateStep(
          'select',
          {
            status: 'saved',
            requestId: selectRequestId,
            detail: `Active at catalog revision ${selected.revision}. Policy still decides each call.`,
          },
          { observedCatalogRevision: selected.revision }
        );
        setInspectEntryId(preview.entryId);
        if (selectedWorkspaceIds[0]) {
          if (readWorkspaceId !== selectedWorkspaceIds[0]) resetReadVerification();
          setReadWorkspaceId(selectedWorkspaceIds[0]);
        }
        await installedConnectors.refetch();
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
    if (overrideEntryId) setInspectEntryId(target);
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
      if (error instanceof ApiCallError && [401, 403].includes(error.status)) {
        setAccessDenied(true);
      } else {
        setInspectError(safeOperationMessage(error, 'Could not inspect that outside system.'));
      }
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
        setAccessDenied(true);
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
    setReadSearchBusy(true);
    setReadSearchError(null);
    setReadRunError(null);
    setReadResult(null);
    try {
      const found = await client.operations['action.search']({
        workspaceId: targetWs,
        query: targetEntryId,
        limit: 50,
      });
      const connectorReads = found.items.filter(
        (item): item is ConnectorSearchItem =>
          item.key.origin === 'connector' &&
          item.key.scope.kind === 'server' &&
          item.effect === 'read' &&
          (!targetEntryId || item.key.entryId === targetEntryId)
      );
      setReadActions(connectorReads);
      const first = connectorReads[0];
      setSelectedReadKey(first ? readActionPinId(first) : '');
    } catch (error) {
      resetReadVerification();
      setReadSearchError(safeOperationMessage(error, 'Could not list read Actions.'));
    } finally {
      setReadSearchBusy(false);
    }
  }

  async function handleRunRead() {
    const targetWs = readWorkspaceId || currentWorkspaceId || workspaceChoices[0]?.id || '';
    const chosen = readActions.find((item) => readActionPinId(item) === selectedReadKey);
    if (!targetWs || !chosen) {
      setReadRunError('Search for and select a read Action first.');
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
      setReadRunError('Read arguments must be a valid JSON object.');
      return;
    }

    setReadRunBusy(true);
    setReadRunError(null);
    setReadResult(null);
    try {
      const response = await client.operations['action.read']({
        workspaceId: targetWs,
        key: chosen.key,
        version: chosen.version,
        bindingRevision: chosen.bindingRevision,
        arguments: parsedArgs as OperationInput<'action.read'>['arguments'],
      });
      setReadResult({
        value: JSON.stringify(response.result, null, 2),
        incomplete: response.incomplete === true,
      });
    } catch (error) {
      if (error instanceof ApiCallError && [401, 403].includes(error.status)) {
        resetReadVerification();
      }
      setReadRunError(safeOperationMessage(error, 'The read Action did not complete.'));
    } finally {
      setReadRunBusy(false);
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
  const inputsLocked = runningStep || completedActivation || unknownStepActive || verifyingState;
  const activePrimaryAction: 'check' | 'verify' | 'activate' | 'none' = unknownStepActive
    ? 'verify'
    : !preview || dirtySinceCheck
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
                isDisabled={connection.failed || checking || unknownStepActive || verifyingState}
              />
              <TextField
                label="HTTPS address"
                value={endpoint}
                onChange={(value) => {
                  setEndpoint(value);
                  markInputsChanged();
                }}
                placeholder="https://api.example.com"
                isDisabled={connection.failed || checking || unknownStepActive || verifyingState}
              />
            </div>

            {workspaceChoices.length > 0 ? (
              <Picker
                label="Workspace for check"
                selectedKey={checkWorkspaceId}
                onSelectionChange={(key) => {
                  if (key !== null && !unknownStepActive) setCheckWorkspaceId(String(key));
                }}
                items={workspaceChoices}
                isDisabled={connection.failed || checking || unknownStepActive || verifyingState}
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
                disabled={connection.failed || checking || unknownStepActive || verifyingState}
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
              onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                event.currentTarget.value = '';
                if (!file || unknownStepActive) return;
                void file.text().then(
                  (text) => applyLoadedProposalText(text, `Loaded file ${file.name}.`),
                  () => setParseError('Could not read that proposal file.')
                );
              }}
            />

            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant={activePrimaryAction === 'check' ? 'accent' : 'secondary'}
                isDisabled={
                  connection.failed ||
                  checking ||
                  unknownStepActive ||
                  verifyingState ||
                  !proposalText.trim()
                }
                onPress={() => void handleCheckProposal()}
              >
                {checking ? 'Checking proposal…' : 'Check proposal'}
              </Button>
              <Button
                variant="secondary"
                isDisabled={connection.failed || checking || unknownStepActive || verifyingState}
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
                  Each step is saved separately. An active earlier version stays untouched until
                  step 4 finishes.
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
                    isDisabled={inputsLocked}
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
                    isDisabled={inputsLocked}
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
                        isDisabled={inputsLocked}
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
                            isDisabled={inputsLocked}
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
                        isDisabled={
                          inputsLocked ||
                          (activation.steps.secret.status === 'saved' && !selectedSecretRefId)
                        }
                      />
                    ) : null}
                  </div>
                ) : null}
              </div>

              {/* Four explicit steps */}
              <section
                aria-label="Activation steps"
                className="flex flex-col gap-2 border-t border-separator pt-3"
              >
                <h3 className="text-base font-heading text-fg-strong">Steps</h3>
                {STEP_ORDER.map((stepKey) => {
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
                        {stepLabel(record.status)}
                      </StatusLight>
                    </ListRow>
                  );
                })}
              </section>

              {unknownStepActive ? (
                <InlineAlert
                  variant="notice"
                  title="Reply lost — check current state first"
                  message="OpenKit cannot confirm whether the interrupted step saved. Check current state to see what is saved on the Server before continuing. No completed or uncertain step is repeated automatically."
                />
              ) : null}

              {activation.staleReason ? (
                <InlineAlert
                  variant="notice"
                  title="Review is out of date"
                  message={activation.staleReason}
                />
              ) : null}

              {activationError &&
              !unknownStepActive &&
              activationError !== activation.staleReason ? (
                <InlineAlert message={activationError} />
              ) : null}

              {completedActivation ? (
                <InlineAlert
                  variant="positive"
                  title="Outside system turned on"
                  message="The system is connected for the chosen Workspaces."
                />
              ) : null}

              <p className="text-xs text-fg-muted">
                Turning this on connects the system for the chosen Workspaces. Agents and people can
                do only what Policy allows; Workers cannot use it yet.
              </p>

              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant={activePrimaryAction === 'activate' ? 'accent' : 'secondary'}
                  isDisabled={Boolean(blocker) || runningStep || verifyingState}
                  onPress={() => void handleActivate()}
                >
                  {runningStep ? 'Turning on…' : 'Turn on outside system'}
                </Button>
                <Button
                  variant={activePrimaryAction === 'verify' ? 'accent' : 'secondary'}
                  isDisabled={connection.failed || runningStep || verifyingState}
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
                        <dt className="text-fg-muted">Server catalog revision</dt>
                        <dd className="text-fg">{preview.catalogRevision ?? 'Not reported'}</dd>
                      </div>
                      <div>
                        <dt className="text-fg-muted">Policy write count</dt>
                        <dd className="text-fg">{preview.policyWrites ?? 'Not reported'}</dd>
                      </div>
                    </dl>
                    {preview.currentSelection ? (
                      <div className="rounded-ok border border-border bg-sunken p-3 text-xs text-fg">
                        <p className="font-bold text-fg-strong">Currently serving version</p>
                        <p className="mt-1 break-all text-fg-muted">
                          Version {shortDigest(preview.currentSelection.versionDigest)} · Binding
                          revision {preview.currentSelection.bindingRevision} ·{' '}
                          {preview.currentSelection.endpoint} · Account{' '}
                          {redactSecretShapedText(preview.currentSelection.accountId)}
                        </p>
                      </div>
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
                isDisabled={connection.failed || readSearchBusy || !readWorkspaceId}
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
                      setSelectedReadKey(String(key));
                      setReadResult(null);
                      setReadRunError(null);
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
                  {preview
                    ? `Running this read contacts ${preview.endpoint} for the first time using your signed-in account.`
                    : 'Running this read contacts the outside system for the first time using your signed-in account.'}
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    variant="secondary"
                    isDisabled={connection.failed || readRunBusy || !selectedReadKey}
                    onPress={() => void handleRunRead()}
                  >
                    {readRunBusy ? 'Running read…' : 'Run read'}
                  </Button>
                </div>
              </div>
            ) : null}

            {readRunError ? <InlineAlert message={readRunError} /> : null}

            {readResult ? (
              <div className="flex flex-col gap-2">
                {readResult.incomplete ? (
                  <InlineAlert
                    variant="notice"
                    title="Incomplete result"
                    message="The outside system returned errors alongside partial data."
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
                onChange={setInspectEntryId}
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
                      ? ` · ${inspected.entry.binding.connection.endpoint} · Account ${redactSecretShapedText(inspected.entry.binding.connection.accountId)}`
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
