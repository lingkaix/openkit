import type { OperationInput } from '@openkit/app-api-schemas';
import { ApiCallError, type CoreClient } from '@openkit/core-client';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { ChangeStatus } from '../../app/ChangeStatus';
import { defineForm } from '../../app/change-form';
import { useConnection, useCoreClient } from '../../app/core-client';
import { type ChangeSnapshot, held, useChangeResult, useSentChanges } from '../../app/sent-change';
import {
  Button,
  Card,
  InlineAlert,
  ListRow,
  Picker,
  Skeleton,
  StatusLight,
  Switch,
  TextField,
} from '../../primitives';
import { workspaceOfferText } from '../account/workspace-offer-label';
import { useWorkspaces } from '../workspace/data';
import { useCurrentWorkspaceId } from './data';
import { useInstalledOutsideSystems } from './InstalledOutsideSystems';
import { OutsideSystemPreview, OutsideSystemTechnicalDetails } from './OutsideSystemPreview';
import { OutsideSystemReadTest } from './OutsideSystemReadTest';
import {
  type ActivationAnswer,
  type ActivationRequest,
  type ActivationRunState,
  type ActivationStepKey,
  type ActivationStepStatus,
  activationAfterAnswer,
  activationAfterFailure,
  activationBlocker,
  type ConfirmedStep,
  type ConnectorDeclaration,
  createInitialActivationState,
  currentSelectionFromInspect,
  DEFAULT_AUDIENCES,
  isActivationComplete,
  type LiveServerEntry,
  nextActivationRequest,
  type ParsedProposalDocument,
  PROPOSAL_CHECK_UNVERIFIED,
  PROPOSAL_READ_ONLY_NOTICE,
  type ProjectedConnectorPreview,
  parseProposalText,
  pendingGrantSteps,
  projectConnectorPreview,
  proposalCheckResult,
  reconcileActivationFromLiveState,
  SECRET_UNCONFIRMED,
  type SelectedAudiences,
  STEP_LABELS,
  STEP_ORDER,
  safeOperationMessage,
  shortDigest,
  validateStage,
} from './outside-systems-model';
import { redactSecretShapedText } from './secret-safe';
import { useRecipient } from './setting-forms';

const CONNECTION_ID_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

/** The proposal in the form. Every edit makes a new object, and a check is valid for one object. */
interface ProposalSource {
  readonly entryId: string;
  readonly endpoint: string;
  readonly workspaceId: string;
  readonly text: string;
}

/** The connection a person chooses for the checked proposal. */
interface ConnectionChoices {
  readonly accountId: string;
  readonly connectionId: string;
  readonly connectionValues: Readonly<Record<string, string>>;
  readonly workspaceIds: readonly string[];
  readonly audiences: SelectedAudiences;
}

const NO_CHOICES: ConnectionChoices = {
  accountId: '',
  connectionId: '',
  connectionValues: {},
  workspaceIds: [],
  audiences: DEFAULT_AUDIENCES,
};

/** The steps that name the Server state they were reviewed against. A secret and a permission cannot. */
const SERVER_REFUSES_OLD_REVIEW: ReadonlySet<ActivationStepKey> = new Set(['stage', 'select']);

const NOT_CONFIRMED = { address: false, reads: false, versionHeaders: false };

/** One answered check and all that was said about it. A new check replaces the whole object. */
interface CheckedReview {
  readonly id: number;
  readonly source: ProposalSource;
  readonly declaration: ConnectorDeclaration;
  readonly fields: Extract<ParsedProposalDocument, { readonly ok: true }>['declarationFields'];
  readonly preview: ProjectedConnectorPreview;
  /** False from the moment a newer check starts. */
  readonly maySend: boolean;
  /** Null when this check can only show the proposal. */
  readonly activation: ActivationRunState | null;
  readonly confirmed: typeof NOT_CONFIRMED;
  readonly hasSecretInput: boolean;
}

function stepTone(
  status: ActivationStepStatus | 'running' | 'unknown'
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

function stepLabel(status: ActivationStepStatus | 'running' | 'unknown'): string {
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

/** What the Server holds for one entry. A missing entry is proved by the installed list. */
async function readLiveServerEntry(client: CoreClient, entryId: string): Promise<LiveServerEntry> {
  const failed: LiveServerEntry = {
    inspectStatus: 'failed',
    inspect: null,
    serverReadSet: null,
    listedDespiteMiss: false,
  };
  try {
    const inspect = await client.operations['administration.connector-inspect']({
      catalogScope: { kind: 'server' },
      entryId,
    });
    return { ...failed, inspectStatus: 'found', inspect, serverReadSet: inspect.readSet };
  } catch (error) {
    if (accessRefused(error)) throw error;
    if (!(error instanceof ApiCallError && error.status === 404)) return failed;
  }
  try {
    const list = await client.operations['administration.connector-list']({});
    return {
      ...failed,
      inspectStatus: 'not-found',
      serverReadSet: list.readSet,
      listedDespiteMiss: list.entries.some((entry) => entry.id === entryId),
    };
  } catch (error) {
    if (accessRefused(error)) throw error;
    return failed;
  }
}

function accessRefused(error: unknown): boolean {
  return error instanceof ApiCallError && [401, 403].includes(error.status);
}

/** The chosen connection for a check, or undefined while the choices are not complete. */
function connectionToCheck(
  endpoint: string,
  choices: ConnectionChoices,
  grantIds: { readonly people: string | null; readonly workers: string | null }
): OperationInput<'action.connector-check'>['connection'] | undefined {
  const { audiences } = choices;
  const connectionId = choices.connectionId.trim();
  const accountId = choices.accountId.trim();
  if (
    !CONNECTION_ID_RE.test(connectionId) ||
    !accountId ||
    choices.workspaceIds.length === 0 ||
    (!audiences.people && !audiences.workers)
  )
    return undefined;
  return {
    kind: 'http-openapi',
    connectionId,
    endpoint,
    accountId,
    connectionValues: { ...choices.connectionValues },
    workspaceIds: [...choices.workspaceIds],
    audiences: { ...audiences },
    grants: {
      ...(audiences.people && grantIds.people ? { people: { secret: grantIds.people } } : {}),
      ...(audiences.workers && grantIds.workers ? { workers: { secret: grantIds.workers } } : {}),
    },
  };
}

export function OutsideSystemReview({
  initialProposalText,
  usedAddress,
  installedEntryId,
  onStop,
}: {
  readonly initialProposalText: string;
  readonly usedAddress: string | null;
  /** Names the reads to test while no proposal is checked. */
  readonly installedEntryId: string;
  readonly onStop: (proposalText: string) => void;
}) {
  const client = useCoreClient();
  const connection = useConnection();
  const [searchParams] = useSearchParams();
  const currentWorkspaceId = useCurrentWorkspaceId();
  const workspacesQuery = useWorkspaces();
  const installed = useInstalledOutsideSystems();
  const instance = useId();

  const [source, setSource] = useState<ProposalSource>({
    entryId: '',
    endpoint: '',
    workspaceId: '',
    text: initialProposalText,
  });
  const [choices, setChoices] = useState(NO_CHOICES);
  const [review, setReview] = useState<CheckedReview | null>(null);
  const [busy, setBusy] = useState<'check' | 'compare' | 'send' | null>(null);
  const [sourceNotice, setSourceNotice] = useState<string | null>(null);
  const [parseError, setParseError] = useState<string | null>(null);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [activationError, setActivationError] = useState<string | null>(null);
  const [readWorkspaceId, setReadWorkspaceId] = useState('');
  const [readTurn, setReadTurn] = useState(0);
  const [hasRunRead, setHasRunRead] = useState(false);
  // The secret stays in its field until it is sent. It never enters React state or a cache.
  const secretInputRef = useRef<HTMLInputElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  // An edit or a newer check makes the answer to an earlier check worthless.
  const checkTurnRef = useRef(0);
  // A newer load or a write makes an earlier file or Artifact worthless.
  const loadTurnRef = useRef(0);
  const usedAddressRef = useRef(usedAddress);
  // A run must not send its next step after a stop.
  const aliveRef = useRef(true);
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  // The key holds this component's own ID: after a stop the list is read again, not remembered.
  const secretsKey = ['settings', 'outside-systems', 'server-secrets', instance] as const;
  const savedSecrets = useQuery({
    queryKey: secretsKey,
    staleTime: 0,
    gcTime: 0,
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
        if (accessRefused(error)) {
          throw new ApiCallError(
            (error as ApiCallError).status,
            'Only a Server administrator can view Server Vault secrets.'
          );
        }
        throw new Error('Could not read the Server Vault.');
      }
    },
  });

  const workspaces = (workspacesQuery.data ?? []).map((item) => ({
    id: item.id,
    label: workspaceOfferText(item.name, item.id),
  }));
  const defaultWorkspaceId = currentWorkspaceId ?? workspaces[0]?.id ?? '';
  const checkWorkspaceId = source.workspaceId || defaultWorkspaceId;

  const preview = review?.preview ?? null;
  const activation = review?.activation ?? null;
  const changes = useSentChanges(client);
  const cache = useQueryClient();
  const recipient = useRecipient(review?.id);
  const change = changes
    .read()
    .findLast((s) => s.home === 'connector-review' && s.reference === preview?.entryId && held(s));
  const context = change?.context as
    | { instance: string; step: ActivationStepKey; check: number }
    | undefined;
  function finishRepeated(answer: ConfirmedStep, id: string) {
    if (
      change?.phase === 'sending' ||
      context?.instance !== instance ||
      context.check !== review?.id ||
      context.step !== answer.step
    )
      return;
    updateReview((current) => ({
      ...current,
      activation: current.activation ? activationAfterAnswer(current.activation, answer, id) : null,
    }));
    if (answer.step === 'select') {
      restartReadTest();
      setReadWorkspaceId(choices.workspaceIds[0] ?? '');
    }
  }
  useChangeResult(changes, change?.key, 'administration.connector-stage', (s, output) => {
    if (output) finishRepeated({ step: 'stage', output }, s.requestId);
  });
  useChangeResult(changes, change?.key, 'administration.connector-select', (s, output) => {
    if (output && activation?.pendingSelection)
      finishRepeated({ step: 'select', body: activation.pendingSelection, output }, s.requestId);
  });
  const pendingRead = changes
    .read()
    .find(
      (s) => s.home === 'connector-review' && s.reference === preview?.entryId && s.awaitingRead
    );
  const openStep = held(change) && context?.instance === instance ? context.step : undefined;
  const inspectionKey = ['settings', 'outside-systems', 'review', instance, review?.id] as const;
  useQuery({
    queryKey: inspectionKey,
    enabled: false,
    retry: false,
    gcTime: 0,
    queryFn: async ({ signal }) => {
      if (!review || !activation || !(await compareWithServer(review, activation, signal)))
        throw new Error('Could not check this system.');
      return true;
    },
  });
  const runningStep = change?.phase === 'sending' ? openStep : undefined;
  const unknownStep = runningStep ? undefined : openStep;
  const needsSecret = preview !== null && preview.authentication.kind !== 'none';
  const changedSinceCheck = review !== null && review.source !== source;
  const selectedSecretId = activation?.secretReferenceId ?? '';
  const sourceLocked = connection.failed || busy !== null || Boolean(openStep);
  const completed = isActivationComplete(activation);
  const inputsLocked =
    busy !== null || completed || Boolean(openStep) || Boolean(activation?.staleReason);
  const choicesLocked =
    inputsLocked ||
    Boolean(
      activation &&
        STEP_ORDER.some(
          (key) => activation.steps[key].status === 'saved' && activation.steps[key].requestId
        )
    );
  const blocker = activationBlocker({
    preview,
    activation,
    dirtySinceCheck: changedSinceCheck,
    disconnected: connection.failed,
    confirmedAddress: review?.confirmed.address ?? false,
    confirmedReads: review?.confirmed.reads ?? false,
    confirmedVersionHeaders: review?.confirmed.versionHeaders ?? false,
    selectedWorkspaceIds: choices.workspaceIds,
    audiences: choices.audiences,
    accountId: choices.accountId,
    connectionId: choices.connectionId,
    requiredConnectionFields: (review?.fields ?? [])
      .filter((field) => field.required)
      .map((field) => field.name),
    connectionValues: choices.connectionValues,
    hasSecretInput: review?.hasSecretInput ?? false,
    selectedSecretRefId: selectedSecretId,
  });
  const primaryAction: 'check' | 'compare' | 'activate' | 'none' = unknownStep
    ? 'compare'
    : !activation || changedSinceCheck || activation.staleReason
      ? 'check'
      : completed
        ? 'none'
        : 'activate';

  function restartReadTest() {
    setReadTurn((turn) => turn + 1);
  }

  /** The only way to change the proposal. The new object ends the validity of every earlier check. */
  function editSource(patch: Partial<ProposalSource>, notice: string | null = null) {
    checkTurnRef.current += 1;
    // A previous check may explain why activation is disabled. It grants no
    // authority. The next check replaces the card and clears its secret input.
    setReview((current) =>
      current?.maySend
        ? {
            ...current,
            maySend: false,
            confirmed: NOT_CONFIRMED,
            hasSecretInput: false,
          }
        : current
    );
    setBusy((current) => (current === 'check' ? null : current));
    setSource((current) => ({ ...current, ...patch }));
    setSourceNotice(notice);
    setParseError(null);
    setCheckError(null);
    setActivationError(null);
    restartReadTest();
  }

  function loadProposalText(
    text: string,
    fallback: Pick<ProposalSource, 'entryId' | 'endpoint'>,
    patch: Partial<ProposalSource>,
    notice: string
  ) {
    const parsed = parseProposalText(text, fallback.entryId, fallback.endpoint);
    const { entryId, endpoint } = parsed.ok ? parsed : fallback;
    editSource({ ...patch, text, entryId, endpoint }, notice);
  }

  /** The only way to change the chosen connection. A permission is valid for one connection. */
  function editChoices(patch: Partial<ConnectionChoices>) {
    if (choicesLocked) return;
    const next = { ...choices, ...patch };
    setChoices(next);
    updateReview((current) =>
      current.activation
        ? {
            ...current,
            activation: {
              ...current.activation,
              peopleGrantId: null,
              workersGrantId: null,
              inspection: null,
              steps: {
                ...current.activation.steps,
                ...pendingGrantSteps(needsSecret, next.audiences),
              },
            },
          }
        : current
    );
  }

  /** Changes the review that is shown now, never a later one. */
  function updateReview(change: (current: CheckedReview) => CheckedReview) {
    const id = review?.id;
    setReview((current) => (current && current.id === id ? change(current) : current));
  }

  function confirm(patch: Partial<CheckedReview['confirmed']>) {
    if (inputsLocked) return;
    updateReview((current) => ({ ...current, confirmed: { ...current.confirmed, ...patch } }));
  }

  function clearSecretField() {
    if (secretInputRef.current) secretInputRef.current.value = '';
    setReview((current) => current && { ...current, hasSecretInput: false });
  }

  useEffect(() => {
    if (!connection.failed) return;
    if (secretInputRef.current) secretInputRef.current.value = '';
    setReview((current) => current && { ...current, hasSecretInput: false });
  }, [connection.failed]);

  function selectSavedSecret(referenceId: string) {
    if (choicesLocked) return;
    const selected = savedSecrets.data?.find((item) => item.referenceId === referenceId);
    if (referenceId && !selected) return;
    if (referenceId) clearSecretField();
    updateReview((current) =>
      current.activation
        ? {
            ...current,
            activation: {
              ...current.activation,
              secretReferenceId: referenceId || null,
              secretVersion: selected?.currentVersion ?? null,
              inspection: null,
              peopleGrantId: null,
              workersGrantId: null,
              steps: {
                ...current.activation.steps,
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
                ...pendingGrantSteps(true, choices.audiences),
              },
            },
          }
        : current
    );
  }

  // Proposal link: `/settings/outside-systems?workspaceId=...&artifactId=...&version=...`
  const address = searchParams.toString();
  const locked = busy === 'send' || Boolean(openStep);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a link is loaded once, when it is opened or when the form is free again.
  useEffect(() => {
    if (locked || usedAddressRef.current === address) return;
    const workspaceId = searchParams.get('workspaceId')?.trim() ?? '';
    const artifactId = searchParams.get('artifactId')?.trim() ?? '';
    const artifactVersion = Number.parseInt(searchParams.get('version')?.trim() ?? '', 10);
    if (!workspaceId || !artifactId) return;
    if (!Number.isSafeInteger(artifactVersion) || artifactVersion < 1) return;
    usedAddressRef.current = address;
    const turn = ++loadTurnRef.current;
    setSourceNotice('Loading proposal from Workspace Artifact…');
    setParseError(null);
    const target = { workspaceId, artifactId, artifactVersion };
    void (async () => {
      try {
        const { artifact } = await client.operations['artifact.version-read'](target);
        let text = typeof artifact.content === 'string' ? artifact.content : '';
        if (!text.trim()) {
          const file = await client.operations['artifact.file-read'](target);
          text = decodeBase64Utf8(file.contentBase64);
        }
        if (turn !== loadTurnRef.current) return;
        loadProposalText(
          text,
          { entryId: '', endpoint: '' },
          { workspaceId },
          `Loaded Artifact version ${artifactVersion}.`
        );
      } catch (error) {
        if (turn !== loadTurnRef.current) return;
        setSourceNotice(null);
        setParseError(
          accessRefused(error)
            ? 'You do not have access to read that Workspace Artifact. Ask the author for the proposal JSON file and upload it here.'
            : safeOperationMessage(
                error,
                'Could not load the proposal Artifact. Upload the proposal JSON file instead.'
              )
        );
      }
    })();
  }, [address, locked]);

  function handleUpload(file: File) {
    const load = ++loadTurnRef.current;
    const turn = checkTurnRef.current;
    const current = () => load === loadTurnRef.current && turn === checkTurnRef.current;
    void file.text().then(
      (text) => {
        if (current()) loadProposalText(text, source, {}, `Loaded file ${file.name}.`);
      },
      () => {
        if (current()) setParseError('Could not read that proposal file.');
      }
    );
  }

  async function handleCheckProposal() {
    if (connection.failed || openStep || (busy !== null && busy !== 'check')) return;
    setParseError(null);
    setCheckError(null);
    setActivationError(null);
    const turn = ++checkTurnRef.current;
    const superseded = () => turn !== checkTurnRef.current;
    setBusy(null);
    // The earlier proposal stays on screen, but nothing of it may be sent from here on.
    // Its new ID gives it a new card, so a typed secret ends here, whatever this check finds.
    setReview(
      (current) =>
        current && {
          ...current,
          id: turn,
          maySend: false,
          confirmed: NOT_CONFIRMED,
          hasSecretInput: false,
        }
    );

    const parsed = parseProposalText(source.text, source.entryId, source.endpoint);
    if (!parsed.ok) {
      setParseError(parsed.message);
      return;
    }
    if (!checkWorkspaceId) {
      setParseError('Select a Workspace to run the zero-contact check.');
      return;
    }
    const { entryId, endpoint, declaration } = parsed;
    const checkedSource =
      source.entryId === entryId &&
      source.endpoint === endpoint &&
      source.workspaceId === checkWorkspaceId
        ? source
        : { ...source, entryId, endpoint, workspaceId: checkWorkspaceId };
    setSource(checkedSource);

    setBusy('check');
    restartReadTest();
    try {
      const switched =
        preview !== null && (preview.entryId !== entryId || preview.endpoint !== endpoint);
      const kept = switched ? NO_CHOICES : choices;
      const nextChoices = {
        ...kept,
        workspaceIds: kept.workspaceIds.length > 0 ? kept.workspaceIds : [checkWorkspaceId],
        connectionValues: collectConnectionValues(parsed.declarationFields, kept.connectionValues),
      };
      const checkedConnection = connectionToCheck(endpoint, nextChoices, {
        people: (declaration.authentication.kind !== 'none' && activation?.peopleGrantId) || null,
        workers: (declaration.authentication.kind !== 'none' && activation?.workersGrantId) || null,
      });
      const answer = await client.operations['action.connector-check']({
        workspaceId: checkWorkspaceId,
        entryId,
        endpoint,
        declaration,
        ...(checkedConnection ? { connection: checkedConnection } : {}),
      });
      if (superseded()) return;
      const live = await readLiveServerEntry(client, entryId).catch((error: unknown) => {
        if (accessRefused(error)) return 'refused' as const;
        throw error;
      });
      if (superseded()) return;
      const result = proposalCheckResult(answer.readSet, live);
      if (result === 'earlier') {
        setCheckError(PROPOSAL_CHECK_UNVERIFIED);
        return;
      }
      const inspect = result === 'activation' && live !== 'refused' ? live.inspect : null;
      const checked = projectConnectorPreview(answer, {
        currentSelection: currentSelectionFromInspect(inspect),
      });
      const secretId = switched ? '' : selectedSecretId;
      restartReadTest();
      setCheckError(result === 'read-only' ? PROPOSAL_READ_ONLY_NOTICE : null);
      setChoices({
        ...nextChoices,
        connectionId: kept.connectionId.trim() || defaultConnectionId(entryId),
        accountId: kept.accountId.trim() || checked.currentSelection?.accountId || '',
      });
      setReview({
        id: turn,
        source: checkedSource,
        declaration,
        fields: parsed.declarationFields,
        preview: checked,
        maySend: result === 'activation',
        activation:
          result === 'activation'
            ? createInitialActivationState(checked, {
                existingSecretReferenceId: secretId || null,
                existingSecretVersion: savedSecrets.data?.find(
                  (item) => item.referenceId === secretId
                )?.currentVersion,
                inspect,
                connectionCheckedByCore: Boolean(checkedConnection),
                audiences: nextChoices.audiences,
              })
            : null,
        confirmed: NOT_CONFIRMED,
        hasSecretInput: false,
      });
    } catch (error) {
      if (superseded()) return;
      const detail = safeOperationMessage(error, '');
      if (accessRefused(error)) {
        setCheckError(
          'OpenKit refused this proposal check. Nothing can be sent until a check succeeds.'
        );
      } else {
        setCheckError(
          detail
            ? `${detail} Fix this issue in the proposal or ask the proposal author for a corrected JSON file, then select Check proposal again.`
            : 'OpenKit could not validate this proposal. Ask the proposal author to verify the JSON document, then select Check proposal again.'
        );
      }
    } finally {
      if (!superseded()) setBusy(null);
    }
  }

  /** The chosen connection of a review, in the form that requests and comparisons use. */
  function chosenConnection(checked: CheckedReview) {
    return {
      preview: checked.preview,
      declaration: checked.declaration,
      expectedWorkspaceIds: choices.workspaceIds,
      expectedAccountId: choices.accountId.trim(),
      expectedConnectionId: choices.connectionId.trim(),
      expectedConnectionValues: collectConnectionValues(checked.fields, choices.connectionValues),
      expectedAudiences: choices.audiences,
    };
  }

  function showActivation(next: ActivationRunState) {
    updateReview((current) => ({ ...current, activation: next }));
  }

  /**
   * Reads the Server and compares it with what this review showed. It sends no write.
   * Returns null when the Server settings could not be verified.
   */
  async function compareWithServer(
    checked: CheckedReview,
    state: ActivationRunState,
    signal?: AbortSignal
  ): Promise<ActivationRunState | null> {
    const chosen = chosenConnection(checked);
    const { entryId, endpoint } = checked.preview;
    const checkedConnection = connectionToCheck(
      endpoint,
      { ...choices, connectionValues: chosen.expectedConnectionValues },
      { people: state.peopleGrantId, workers: state.workersGrantId }
    );
    let message =
      'OpenKit could not verify the current Server settings. Check current state again.';
    setActivationError(null);
    try {
      const [answer, live] = await Promise.all([
        client.operations['action.connector-check']({
          workspaceId: checked.source.workspaceId,
          entryId,
          endpoint,
          declaration: checked.declaration,
          ...(checkedConnection ? { connection: checkedConnection } : {}),
        }),
        readLiveServerEntry(client, entryId),
      ]);
      if (!aliveRef.current || signal?.aborted || checkTurnRef.current !== checked.id) return null;
      const compared = reconcileActivationFromLiveState(state, {
        ...chosen,
        ...live,
        pendingStep: openStep,
        preview: projectConnectorPreview(answer, {
          currentSelection: currentSelectionFromInspect(live.inspect),
        }),
        connectionCheckedByCore: Boolean(checkedConnection),
      });
      // The automatic inspection can start before the refusal has rendered.
      // It must not replace a later answer or a review that has since gone stale.
      updateReview((current) =>
        current.activation === state ? { ...current, activation: compared } : current
      );
      if (compared.staleReason) {
        updateReview((current) => ({ ...current, confirmed: NOT_CONFIRMED }));
        clearSecretField();
      }
      if (compared.inspection) return compared;
    } catch (error) {
      if (!aliveRef.current || signal?.aborted || checkTurnRef.current !== checked.id) return null;
      updateReview((current) =>
        current.activation === state
          ? { ...current, activation: { ...state, inspection: null } }
          : current
      );
      if (accessRefused(error))
        message = 'Ask a Server administrator to inspect the current settings.';
    }
    setActivationError(message);
    return null;
  }

  async function handleCheckCurrentState() {
    if (!review || !activation || busy !== null) return;
    setBusy('compare');
    try {
      const inspected = await compareWithServer(review, activation);
      if (openStep && !inspected) throw new Error('Could not check this system.');
      await Promise.all([savedSecrets.refetch(), installed.refetch()]);
    } finally {
      setBusy((current) => (current === 'compare' ? null : current));
    }
  }

  async function deliver(
    state: ActivationRunState,
    request: ActivationRequest
  ): Promise<ActivationRunState | null> {
    if (
      !aliveRef.current ||
      !review?.maySend ||
      review.source !== source ||
      review.id !== checkTurnRef.current
    )
      return null;
    if (!SERVER_REFUSES_OLD_REVIEW.has(request.step)) {
      const compared = await compareWithServer(review, state);
      if (!compared || compared.staleReason) return null;
      state = compared;
    }
    if (request.step === 'select') {
      state = { ...state, pendingSelection: request.body };
      showActivation(state);
    }
    let next: ActivationRunState | null = null;
    let sent: ChangeSnapshot | undefined;
    const target = {
      instance,
      step: request.step,
      entryId: review.preview.entryId,
      check: review.id,
    };
    const snapshot = { values: {}, revision: state.observedReadSet };
    const installedKey = ['settings', 'outside-systems', 'connector-list'] as const;
    const projection =
      request.step === 'secret'
        ? secretsKey
        : request.step === 'grant' || request.step === 'grant-workers'
          ? {
              queryKey: ['settings', 'outside-systems', 'server-grants'],
              queryFn: async (_signal: AbortSignal, core: CoreClient) =>
                (await core.operations['vault.server-mcp-grant-list']({})).items.map(
                  (row) => row.grantId
                ),
            }
          : installedKey;
    const common = {
      result: (_target: typeof target, _values: object, answer?: unknown) =>
        answer ? projection : { all: [inspectionKey, secretsKey, installedKey] as const },
      home: () => 'connector-review',
      reference: () => target.entryId,
      identity: () => [
        instance,
        String(review.id),
        state.proposalDigest,
        state.declarationDigest,
        target.entryId,
        request.step,
      ],
      labels: {},
      context: () => target,
      things: () => [['connector', target.entryId]],
      // Each intermediate reply supplies the complete input for the next reviewed step.
    };
    const live = {
      signal: recipient(),
      refused: (error: unknown) => {
        if (!aliveRef.current) return;
        showActivation(activationAfterFailure(state, request.step, error));
        clearSecretField();
      },
    };
    function saved(answer: ActivationAnswer, id: string) {
      if (!aliveRef.current) return;
      const confirmed = activationAfterAnswer(state, answer, id);
      next = confirmed;
      // An exact repeat can confirm an earlier step after Look again found a newer selection.
      // Keep that inspection and its review requirement for every subsequent step.
      updateReview((current) => ({
        ...current,
        activation:
          current.activation && current.activation !== state
            ? activationAfterAnswer(current.activation, answer, id)
            : confirmed,
      }));
      if (answer.step === 'select') {
        restartReadTest();
        setReadWorkspaceId(choices.workspaceIds[0] ?? '');
      }
    }
    switch (request.step) {
      case 'stage': {
        const definition = defineForm<
          typeof target & { body: typeof request.body },
          Record<never, never>,
          typeof state.observedReadSet
        >()({
          ...common,
          input: (checked) => checked.body,
          id: 'administration.connector-stage',
          operation: 'administration.connector-stage',

          words: 'the definition was saved',
          validate: (output) => validateStage(state, { ...request, output }),
        });
        const form = changes.forms.bind(
          definition,
          { ...target, body: request.body },
          snapshot,
          cache
        );
        if (!form.send) {
          setActivationError('Check the current Server settings before continuing.');
          return null;
        }
        sent = await form.send(undefined, {
          ...live,
          confirmed: (output, id) => saved({ ...request, output }, id),
        });
        break;
      }
      case 'secret': {
        const material = secretInputRef.current?.value;
        clearSecretField();
        if (!material) {
          setActivationError('Enter the secret value to store it in the Server Vault.');
          return null;
        }
        const definition = defineForm<
          typeof target & { body: typeof request.body },
          Record<never, never>,
          typeof state.observedReadSet
        >()({
          ...common,
          risk: 'duplicate' as const,
          input: (checked) => checked.body,
          id: 'vault.server-mcp-secret-create',
          operation: 'vault.server-mcp-secret-create',

          words: 'the secret was saved',
          things: () => [...common.things(), ['vault', 'server', 'create']],
        });
        const form = changes.forms.bind(
          definition,
          { ...target, body: request.body },
          snapshot,
          cache
        );
        if (!form.send) {
          setActivationError('Check the current Server settings before continuing.');
          return null;
        }
        sent = await form.send(material, {
          ...live,
          confirmed: (output, id) => saved({ ...request, output }, id),
        });

        break;
      }
      case 'grant':
      case 'grant-workers': {
        const definition = defineForm<
          typeof target & { body: typeof request.body },
          Record<never, never>,
          typeof state.observedReadSet
        >()({
          ...common,
          risk: 'duplicate' as const,
          input: (checked) => checked.body,
          id: 'vault.server-mcp-grant-create',
          operation: 'vault.server-mcp-grant-create',

          words:
            request.step === 'grant'
              ? 'permission for people and their agents was saved'
              : 'permission for Workers was saved',
          things: () => [
            ...common.things(),
            ['vault', 'server', request.body.referenceId, request.step],
          ],
        });
        const form = changes.forms.bind(
          definition,
          { ...target, body: request.body },
          snapshot,
          cache
        );
        if (!form.send) {
          setActivationError('Check the current Server settings before continuing.');
          return null;
        }
        sent = await form.send(undefined, {
          ...live,
          confirmed: (output, id) => saved({ ...request, output }, id),
        });

        break;
      }
      case 'select': {
        const definition = defineForm<
          typeof target & { body: typeof request.body },
          Record<never, never>,
          typeof state.observedReadSet
        >()({
          ...common,
          input: (checked) => checked.body,
          id: 'administration.connector-select',
          operation: 'administration.connector-select',

          words: 'the system was turned on',
        });
        const form = changes.forms.bind(
          definition,
          { ...target, body: request.body },
          snapshot,
          cache
        );
        if (!form.send) {
          setActivationError('Check the current Server settings before continuing.');
          return null;
        }
        sent = await form.send(undefined, {
          ...live,
          confirmed: (output, id) => saved({ ...request, output }, id),
        });
        break;
      }
    }
    // A later repeat answers this step only. The next one needs a fresh press.
    if (!next || !sent) {
      clearSecretField();
      return null;
    }
    // A read retry must never resume this sequence. Only the live original press may proceed.
    if (sent.awaitingRead) await changes.readAgain(sent);
    if (live.signal.aborted || changes.read().find((s) => s.id === sent.id)?.awaitingRead)
      return null;
    return next;
  }

  async function handleTurnOn() {
    if (
      !review?.maySend ||
      review.id !== checkTurnRef.current ||
      changedSinceCheck ||
      !activation ||
      busy !== null ||
      blocker
    )
      return;
    loadTurnRef.current += 1;
    setSourceNotice(null);
    setActivationError(null);
    setBusy('send');
    try {
      let state: ActivationRunState | null = activation;
      while (state) {
        const request = nextActivationRequest(state, chosenConnection(review));
        if (!request) return;
        state = await deliver(state, request);
      }
    } finally {
      setBusy(null);
    }
  }

  if (workspacesQuery.isLoading) return <Skeleton lines={6} />;
  return (
    <>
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
            value={source.entryId}
            onChange={(entryId) => editSource({ entryId })}
            placeholder="issue-tracker"
            isDisabled={sourceLocked}
          />
          <TextField
            label="HTTPS address"
            value={source.endpoint}
            onChange={(endpoint) => editSource({ endpoint })}
            placeholder="https://api.example.com"
            isDisabled={sourceLocked}
          />
        </div>

        {workspaces.length > 0 ? (
          <Picker
            label="Workspace for check"
            selectedKey={checkWorkspaceId}
            onSelectionChange={(key) => {
              if (key !== null && String(key) !== checkWorkspaceId)
                editSource({ workspaceId: String(key) });
            }}
            items={workspaces}
            isDisabled={sourceLocked}
          />
        ) : null}

        <div className="flex flex-col gap-1">
          <label htmlFor="outside-system-proposal-json" className="ok-field-label text-fg-muted">
            Proposal JSON
          </label>
          <textarea
            id="outside-system-proposal-json"
            rows={8}
            value={source.text}
            onChange={(event) => editSource({ text: event.currentTarget.value })}
            placeholder='{"entryId":"issue-tracker","endpoint":"https://api.example.com","declaration":{"kind":"http-openapi",...}}'
            disabled={sourceLocked}
            className="w-full resize-y rounded-ok border border-border bg-card px-3 py-2 font-mono text-xs text-fg outline-none transition-colors placeholder:text-fg-muted hover:border-border-hover focus:border-accent focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus disabled:bg-disabled-bg disabled:text-disabled-fg"
          />
          <p className="text-xs text-fg-muted">
            Open a proposal link from a Workspace Artifact, upload a JSON file, or paste the checked
            document here.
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
            if (file && !sourceLocked) handleUpload(file);
          }}
        />

        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant={primaryAction === 'check' ? 'accent' : 'secondary'}
            isDisabled={
              connection.failed ||
              Boolean(openStep) ||
              (busy !== null && busy !== 'check') ||
              !source.text.trim()
            }
            onPress={() => void handleCheckProposal()}
          >
            {busy === 'check' ? 'Checking proposal…' : 'Check proposal'}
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
        <OutsideSystemPreview
          preview={preview}
          changed={changedSinceCheck}
          workspaces={workspaces}
        />
      ) : null}

      {/* 3. Turn on step by step */}
      {review && preview && activation ? (
        <Card key={review.id} className="flex flex-col gap-4">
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
              isSelected={review.confirmed.address}
              onChange={(address) => confirm({ address })}
              isDisabled={inputsLocked}
            >
              I compared {preview.endpoint} against an independent vendor source.
            </Switch>
            {preview.readCount > 0 ? (
              <Switch
                isSelected={review.confirmed.reads}
                onChange={(reads) => confirm({ reads })}
                isDisabled={inputsLocked}
              >
                I checked the vendor documentation and confirmed each Action marked read makes no
                change to the outside system.
              </Switch>
            ) : null}
            {preview.versionHeadersToConfirm.length > 0 ? (
              <Switch
                isSelected={review.confirmed.versionHeaders}
                onChange={(versionHeaders) => confirm({ versionHeaders })}
                isDisabled={inputsLocked}
              >
                I confirm each declared version header only selects the vendor interface version at
                this destination.
              </Switch>
            ) : null}
          </div>

          {/* Chosen Workspaces & Connection details */}
          <div className="flex flex-col gap-3 border-t border-separator pt-3">
            <h3 className="text-base font-heading text-fg-strong">Connection and Workspaces</h3>
            <div className="grid gap-3 md:grid-cols-2">
              <TextField
                label="Account label"
                value={choices.accountId}
                onChange={(accountId) => editChoices({ accountId })}
                placeholder="team-account"
                description="Identifies which vendor account this connection reaches."
                isDisabled={choicesLocked}
              />
              <TextField
                label="Connection ID"
                value={choices.connectionId}
                onChange={(connectionId) => editChoices({ connectionId })}
                placeholder="issue-tracker-main"
                description="Lowercase letters, numbers, and hyphens."
                isDisabled={choicesLocked}
              />
            </div>

            {review.fields.length > 0 ? (
              <div className="grid gap-3 md:grid-cols-2">
                {review.fields.map((field) => (
                  <TextField
                    key={field.name}
                    label={`Connection field: ${field.name}${field.required ? ' (required)' : ''}`}
                    description={
                      field.description
                        ? `Author note (not verified by OpenKit): ${redactSecretShapedText(field.description)} Do not enter secrets here.`
                        : 'Author-declared connection value. Do not enter secrets here.'
                    }
                    value={choices.connectionValues[field.name] ?? ''}
                    onChange={(value) =>
                      editChoices({
                        connectionValues: { ...choices.connectionValues, [field.name]: value },
                      })
                    }
                    isDisabled={choicesLocked}
                  />
                ))}
              </div>
            ) : null}

            <fieldset className="flex flex-col gap-2 border-0 p-0">
              <legend className="text-xs font-bold text-fg-strong">
                Workspaces that may use this system
              </legend>
              {workspaces.length > 0 ? (
                <div className="flex flex-col gap-1">
                  {workspaces.map((ws) => {
                    const checked = choices.workspaceIds.includes(ws.id);
                    return (
                      <Switch
                        key={ws.id}
                        isSelected={checked}
                        isDisabled={choicesLocked}
                        onChange={(next) =>
                          editChoices({
                            workspaceIds: next
                              ? [...choices.workspaceIds, ws.id]
                              : choices.workspaceIds.filter((id) => id !== ws.id),
                          })
                        }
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
              <legend className="text-xs font-bold text-fg-strong">Who may use this system</legend>
              <div className="flex flex-col gap-1">
                <Switch
                  isSelected={choices.audiences.people}
                  isDisabled={choicesLocked}
                  onChange={(people) =>
                    editChoices({ audiences: { ...choices.audiences, people } })
                  }
                >
                  People and their agents
                </Switch>
                <Switch
                  isSelected={choices.audiences.workers}
                  isDisabled={choicesLocked}
                  onChange={(workers) =>
                    editChoices({ audiences: { ...choices.audiences, workers } })
                  }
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
                  <label htmlFor="outside-system-secret" className="ok-field-label text-fg-muted">
                    Secret value
                  </label>
                  <input
                    id="outside-system-secret"
                    ref={secretInputRef}
                    type="password"
                    autoComplete="off"
                    disabled={
                      inputsLocked ||
                      Boolean(selectedSecretId) ||
                      activation.steps.secret.status === 'saved'
                    }
                    onChange={(event) => {
                      const hasSecretInput = event.currentTarget.value.length > 0;
                      updateReview((current) => ({ ...current, hasSecretInput }));
                    }}
                    className="ok-field-control h-control-md rounded-ok border border-border bg-card px-3 text-sm text-fg outline-none transition-colors placeholder:text-fg-muted hover:border-border-hover focus:border-accent focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-focus disabled:bg-disabled-bg disabled:text-disabled-fg"
                  />
                </div>
                {(savedSecrets.data?.length ?? 0) > 0 ? (
                  <Picker
                    label="Or reuse an existing Server Vault secret"
                    selectedKey={selectedSecretId || '__new__'}
                    onSelectionChange={(key) => {
                      const raw = key === null ? '__new__' : String(key);
                      selectSavedSecret(raw === '__new__' ? '' : raw);
                    }}
                    items={[
                      { id: '__new__', label: 'Enter a new secret above' },
                      ...(savedSecrets.data ?? []).map((item) => ({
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
                choices.audiences.workers ||
                activation.steps['grant-workers'].status !== 'not-needed'
            ).map((stepKey) => {
              const record = activation.steps[stepKey];
              const shown =
                stepKey === runningStep
                  ? 'running'
                  : stepKey === unknownStep
                    ? 'unknown'
                    : record.status;
              return (
                <ListRow key={stepKey} className="flex-wrap">
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-bold text-fg-strong">{STEP_LABELS[stepKey]}</p>
                    {record.detail ? (
                      <p className="text-xs text-fg-muted">{record.detail}</p>
                    ) : null}
                  </div>
                  <StatusLight tone={stepTone(shown)} size="sm">
                    {record.status === 'saved' && !record.requestId
                      ? 'Already present'
                      : stepLabel(shown)}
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
          {pendingRead ? <ChangeStatus changes={changes} state={pendingRead} /> : null}
          {openStep ? (
            <ChangeStatus
              changes={changes}
              state={change}
              current={openStep === 'secret' ? <p>{SECRET_UNCONFIRMED}</p> : null}
              allowRepeat={!connection.failed && !busy}
              afterLeave={() => onStop(source.text)}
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

          {completed && activation.steps.select.requestId ? (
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
              variant={primaryAction === 'activate' ? 'accent' : 'secondary'}
              isDisabled={!review.maySend || held(change) || Boolean(blocker) || busy !== null}
              onPress={() => void handleTurnOn()}
            >
              {runningStep ? 'Turning on…' : 'Turn on outside system'}
            </Button>
            {!openStep ? (
              <Button
                variant={primaryAction === 'compare' ? 'accent' : 'secondary'}
                isDisabled={connection.failed || busy !== null || changedSinceCheck}
                onPress={() => void handleCheckCurrentState()}
              >
                {busy === 'compare' ? 'Checking current state…' : 'Check current state'}
              </Button>
            ) : null}
          </div>
          {review.maySend && blocker && !openStep && !completed && !activation.staleReason ? (
            <p className="text-xs text-fg-muted">{blocker}</p>
          ) : null}

          <OutsideSystemTechnicalDetails preview={preview} activation={activation} />
        </Card>
      ) : null}

      {/* 4. Verify one read as a signed-in person */}
      <OutsideSystemReadTest
        key={`${readTurn}:${preview ? '' : installedEntryId}`}
        entryId={preview?.entryId ?? installedEntryId.trim()}
        workspaceId={readWorkspaceId || defaultWorkspaceId}
        workspaces={workspaces}
        onWorkspaceChange={(workspaceId) => {
          setReadWorkspaceId(workspaceId);
          restartReadTest();
        }}
        hasRun={hasRunRead}
        onRun={() => setHasRunRead(true)}
      />
    </>
  );
}
