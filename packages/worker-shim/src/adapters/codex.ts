import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { isRecord } from '@openkit/protocol';
import {
  HARNESS_STEER_INPUT_MAX_BYTES,
  type HarnessNativeConfigurationRefusal,
  isProtectedNativeEnvironmentName,
} from '@openkit/worker-protocol';
import type {
  WorkerAdapterLlmRoute,
  WorkerAdapterResult,
  WorkerHostManagedLoginAccess,
  WorkerHostManagedLoginObservation,
  WorkerHostManagedLoginReceipt,
  WorkerNativeEvidence,
  WorkerNativeHandle,
  WorkerResidentAdapter,
  WorkerResidentOpenInput,
  WorkerResidentSession,
  WorkerResidentTurn,
  WorkerResidentTurnInput,
} from '../adapter-registry.js';
import { CodexRuntimeCapture } from '../codex-runtime-capture.js';
import {
  LIFECYCLE_DEFAULTS,
  LifecycleDeadline,
  SYSTEM_WORKER_CLOCK,
} from '../lifecycle-deadline.js';
import {
  type NativeOpenControl,
  raceNativeOpenWait,
  runNativeOpenAdmission,
  throwIfNativeOpenInterrupted,
} from '../native-open-control.js';
import { readNeutralWorkerIdentity } from '../neutral-worker-identity.js';
import {
  type ProcessStopResult,
  type SupervisedProcess,
  startSupervisedProcess,
  surfaceUnprovedTurn,
} from '../process-supervisor.js';
import { validateTurnReasoningEffort } from '../reasoning-effort.js';
import { NativeRuntimeCapture, runtimeRef } from '../runtime-capture.js';
import { containTurnLifecycleRecorder } from '../turn-timeline.js';
import {
  CODEX_APPROVAL_POLICY,
  CODEX_SANDBOX,
  CodexAppServer,
  CodexRpcError,
  codexThreadItemTypes,
  codexTurnStatuses,
  redactDiagnostic,
} from './codex-app-server.js';
import { codexInferenceRuntimeHintMapping } from './codex-inference-runtime-hint.js';
import {
  type CodexCloseTerminal,
  readCodexCloseRollout,
  requireCodexCloseHistory,
} from './codex-retaining-close.js';

/** Wait after SIGTERM, and again after SIGKILL, before an exit is treated as unproved. */
const CODEX_STOP_GRACE_MS = LIFECYCLE_DEFAULTS.nativeStopCleanupTailMs / 2;
/** Filesystem inspection and correlated interrupt-terminal deadlines. */
const CODEX_INSPECT_TIMEOUT_MS = 1_000;

/** Recognizes the pinned App Server's definite no-effect steer errors. */
function codexSteerRefusal(error: unknown, expectedTurnId: string): 'stale' | 'busy' | undefined {
  if (!(error instanceof CodexRpcError) || error.code !== -32600) return;
  const message = error.message;
  if (message === 'no active turn to steer') return 'stale';
  if (message === 'cannot steer a compact turn' || message === 'cannot steer a review turn')
    return 'busy';

  const mismatchPrefix = `expected active turn id \`${expectedTurnId}\` but found \``;
  if (!message.startsWith(mismatchPrefix) || !message.endsWith('`')) return;
  const actualTurnId = message.slice(mismatchPrefix.length, -1);
  if (actualTurnId && actualTurnId !== expectedTurnId && !/[`\r\n]/.test(actualTurnId))
    return 'stale';
}

/** Races a control operation and always releases its deadline timer. Model work is not timed. */
async function controlDeadline<T>(
  work: Promise<T>,
  ms: number,
  onTimeout?: () => void
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          onTimeout?.();
          reject(new Error('Codex control deadline expired.'));
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Deployment pin selected from the npm `latest` dist-tag and proved as App Server v2. */
export const CODEX_ADAPTER_VERSION = '0.180.0';
/** Fixed provider id. An AEP provider id is never copied into Codex. */
export const CODEX_PROVIDER_ID = 'openkit-worker-inference';
/** Native assistant text bound. Larger UTF-8 results fail the Turn. */
export const CODEX_RESULT_MAX_BYTES = 16 * 1024 * 1024;

const THREAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MCP_SERVER_ID = /^(?:_discovery|[A-Za-z0-9][A-Za-z0-9_-]{0,127})$/;
/** Image-owned immutable binary, installed by the worker-runtimes Codex slice. */
export const CODEX_PRODUCTION_BINARY = '/usr/local/lib/codex/bin/codex';

/** Only the current Turn's receipt metadata survives a private completion. */
interface CodexLoginQuotaScope {
  receipt: (WorkerHostManagedLoginReceipt & { readonly accountId: string }) | null;
  reading: boolean;
}

/** Projects only the account-correlated Codex allowance and the two bounded native windows. */
function projectLoginQuota(
  value: unknown,
  accountId: string
): WorkerHostManagedLoginObservation | null {
  if (!isRecord(value) || value.accountId !== accountId) return null;
  const buckets = value.rateLimitsByLimitId;
  const bucket = isRecord(buckets) ? buckets.codex : buckets == null ? value.rateLimits : null;
  const windows: WorkerHostManagedLoginObservation['windows'][number][] = [];
  if (isRecord(bucket) && bucket.limitId === 'codex') {
    for (const kind of ['primary', 'secondary'] as const) {
      const window = bucket[kind];
      if (
        !isRecord(window) ||
        typeof window.usedPercent !== 'number' ||
        !Number.isInteger(window.usedPercent) ||
        window.usedPercent < 0 ||
        window.usedPercent > 2_147_483_647
      )
        continue;
      const duration = window.windowDurationMins;
      const reset = window.resetsAt;
      const date =
        typeof reset === 'number' && Number.isSafeInteger(reset) ? new Date(reset * 1000) : null;
      const resetTime = date && Number.isFinite(date.getTime()) ? date.toISOString() : null;
      windows.push({
        kind,
        usedPercent: window.usedPercent,
        durationMinutes:
          typeof duration === 'number' &&
          Number.isInteger(duration) &&
          duration >= 1 &&
          duration <= 525_600
            ? duration
            : null,
        resetsAt: resetTime?.length === 24 ? resetTime : null,
      });
    }
  }
  return {
    state:
      value.ordinaryUsageAllowed === true
        ? 'available'
        : value.ordinaryUsageAllowed === false
          ? 'exhausted'
          : 'unknown',
    windows,
    source: 'native-read',
  };
}

/**
 * Environment of the supervised process. `CODEX_HOME` is the complete admitted retained native home.
 * Loopback credentials are not copied into this environment.
 */
export function codexChildEnvironment(
  environment: Readonly<Record<string, string>>,
  stateRoot: string
): NodeJS.ProcessEnv {
  return { ...environment, CODEX_HOME: stateRoot };
}

/**
 * Launch controls protect external routing and credential exposure without limiting local tools.
 * The pin checks its process provider against the thread provider at turn/start. Declare the
 * same non-secret provider here; its endpoint and credential stay in thread-local memory.
 */
function nativeLoginBases(testBase?: string): {
  openai_base_url: string;
  chatgpt_base_url: string;
} {
  if (testBase !== undefined) {
    const parsed = new URL(testBase);
    if (
      parsed.protocol !== 'http:' ||
      parsed.hostname !== '127.0.0.1' ||
      !parsed.port ||
      parsed.username ||
      parsed.password ||
      parsed.pathname !== '/' ||
      parsed.search ||
      parsed.hash
    )
      throw new Error('Codex test Login transport must be an explicit plain loopback origin.');
    return { openai_base_url: parsed.origin, chatgpt_base_url: parsed.origin };
  }
  return {
    openai_base_url: 'https://chatgpt.com/backend-api/codex',
    chatgpt_base_url: 'https://chatgpt.com/backend-api',
  };
}

/** Native Login endpoint overrides are private test transport only; ordinary launch stays unchanged. */
export function codexLaunchArguments(
  hostManagedLogin = false,
  nativeLoginTransportBaseUrl?: string
): readonly string[] {
  return [
    'app-server',
    '-c',
    'check_for_update_on_startup=false',
    '-c',
    'features.web_search_request=false',
    '-c',
    'features.omit_skill_descriptions=false',
    '-c',
    'cli_auth_credentials_store="ephemeral"',
    '-c',
    ...(hostManagedLogin
      ? [
          'model_provider="openai"',
          ...Object.entries(nativeLoginBases(nativeLoginTransportBaseUrl)).flatMap(
            ([key, value]) => ['-c', `${key}=${JSON.stringify(value)}`]
          ),
        ]
      : [
          `model_provider="${CODEX_PROVIDER_ID}"`,
          '-c',
          `model_providers.${CODEX_PROVIDER_ID}={name="OpenKit worker inference",wire_api="responses",requires_openai_auth=false}`,
        ]),
  ];
}

/**
 * Normalizes one terminal Codex turn. Cancellation wins over partial assistant text.
 * Request provenance is frozen by the native terminal owner before collection.
 * More than one assistant candidate, an unknown status, or a result over 16 MiB fails closed.
 */
export function normalizeCodexAssistant(
  status: string,
  texts: readonly string[],
  interruptRequested = false,
  codexErrorInfo?: string
): WorkerAdapterResult {
  if (status === 'process-exited' || status === 'identity-mismatch') {
    return { assistantText: null, status: 'failed', stopReason: status };
  }
  if (codexErrorInfo === 'contextWindowExceeded') {
    if (status === 'failed') return { assistantText: null, status: 'length', stopReason: 'length' };
    if (status === 'completed')
      return { assistantText: null, status: 'failed', stopReason: 'malformed-result' };
  }
  if (status === 'interrupted' || status === 'failed') {
    return {
      assistantText: null,
      status,
      stopReason: status,
      ...(status === 'interrupted' ? { interruptRequested } : {}),
    };
  }
  if (status !== 'completed') {
    return { assistantText: null, status: 'failed', stopReason: 'malformed-result' };
  }
  if (texts.length > 1) {
    return { assistantText: null, status: 'failed', stopReason: 'malformed-result' };
  }
  const text = texts[0] ?? '';
  if (Buffer.byteLength(text, 'utf8') > CODEX_RESULT_MAX_BYTES) {
    return { assistantText: null, status: 'failed', stopReason: 'result-too-large' };
  }
  const trimmed = text.trim();
  return {
    assistantText: trimmed.length > 0 ? trimmed : null,
    status: 'completed',
    stopReason: 'completed',
  };
}

/** Rejects routes the pinned App Server cannot represent before a native Turn is admitted. */
function assertRelayRoute(route: WorkerAdapterLlmRoute): void {
  if (
    route.credentialVisibility === 'runtime-token' &&
    route.endpoint.kind === 'openai-compatible' &&
    route.endpoint.workerBaseUrl === 'https://chatgpt.com/backend-api' &&
    route.endpoint.upstream === undefined &&
    route.modelParameters !== undefined
  )
    return;
  if (
    route.credentialVisibility !== 'placeholder' ||
    route.endpoint.kind !== 'openai-compatible' ||
    route.endpoint.workerBaseUrl !== undefined ||
    route.endpoint.upstream?.kind !== 'nanocore-gateway'
  ) {
    throw new Error('Codex rejected a route it cannot represent as the worker inference relay.');
  }
}

/** Canonicalizes admitted core route values, ignoring only additive content. */
function routeKey(route: WorkerAdapterLlmRoute): string {
  assertRelayRoute(route);
  if (
    [route.id, route.model, route.providerInstanceId].some(
      (value) => typeof value !== 'string' || value.length === 0
    )
  )
    throw new Error('Codex rejected an invalid route identity.');
  const params = route.modelParameters;
  if (
    params &&
    (!Number.isSafeInteger(params.contextWindow) ||
      params.contextWindow <= 0 ||
      !Number.isSafeInteger(params.maxOutputTokens) ||
      params.maxOutputTokens <= 0 ||
      typeof params.reasoning !== 'boolean' ||
      !Array.isArray(params.inputModalities) ||
      params.inputModalities.some(
        (value) => !['text', 'image', 'audio', 'video', 'pdf'].includes(value)
      ))
  )
    throw new Error('Codex rejected invalid route model parameters.');
  return JSON.stringify([
    route.id,
    route.model,
    route.providerInstanceId,
    route.reasoningEffortLevels !== undefined,
    route.credentialVisibility,
    route.endpoint.kind,
    route.endpoint.upstream?.kind,
    route.endpoint.upstream?.baseUrlRef ?? null,
    params
      ? [
          params.contextWindow,
          params.maxOutputTokens,
          [...params.inputModalities].sort(),
          params.reasoning,
        ]
      : null,
  ]);
}

/** Rejects an environment that would replace adapter-owned launch, home, or credentials. */
function assertLaunchEnvironment(
  environment: Readonly<Record<string, string>>,
  secrets: readonly string[]
): void {
  for (const [name, value] of Object.entries(environment)) {
    // The Harness has already supplied trusted shared bootstrap bindings such as HOME and TMPDIR.
    // Refuse the Codex-specific projection without rejecting that managed bootstrap supply.
    if (
      isProtectedNativeEnvironmentName(name, 'codex') &&
      !isProtectedNativeEnvironmentName(name, '')
    ) {
      throw new Error(`Codex rejected environment ${name}.`);
    }
    if (secrets.some((secret) => secret && value.includes(secret))) {
      throw new Error('Codex rejected an environment value carrying a loopback credential.');
    }
  }
}

/** Codex derives tool names from this form of an MCP entry name, so two entries with one form share one namespace. */
function mcpToolNamespace(name: string): string {
  return name.replace(/-/g, '_');
}

/**
 * Names each supplied MCP entry for Codex. Codex merges two entries of one name field by field, so a supplied
 * entry never takes a name that the native configuration has.
 */
function freeMcpNames(
  mcpServerIds: readonly string[],
  authored: Readonly<Record<string, unknown>>
): ReadonlyMap<string, string> {
  const taken = new Set([...Object.keys(authored), ...mcpServerIds].map(mcpToolNamespace));
  return new Map(
    mcpServerIds.map((id) => {
      if (!Object.hasOwn(authored, id)) return [id, id];
      let name = `${id}-openkit`;
      for (let next = 2; taken.has(mcpToolNamespace(name)); next++) name = `${id}-openkit-${next}`;
      taken.add(mcpToolNamespace(name));
      return [id, name];
    })
  );
}

/** The configuration of the person stops Codex. Only the entry names and one closed problem pass, never text of Codex. */
class CodexConfigurationError extends Error {
  constructor(
    message: string,
    readonly nativeConfiguration: HarnessNativeConfigurationRefusal
  ) {
    super(message);
  }
}

/** The problems that Codex 0.169 states before any value of the file. Another text is only `invalid`. */
const CONFIGURATION_PROBLEMS: ReadonlyArray<
  readonly [RegExp, HarnessNativeConfigurationRefusal['problem']]
> = [
  [/^invalid configuration: url is not supported for stdio\s/, 'command_and_url'],
  [/^invalid configuration: invalid transport\s/, 'no_command_or_url'],
  [/^invalid configuration: invalid type: /, 'wrong_field_type'],
  [
    /^invalid configuration: \w+ is not supported for (?:stdio|streamable_http)\s/,
    'unsupported_field',
  ],
];

/**
 * Replaces an error text of Codex that can repeat the configuration of the person, such as the address of a server
 * with a token in it.
 *
 * @param error What Codex answered to `config/read`, or to the start of a Thread.
 * @param requiredNames The MCP entries of the person that Codex must connect before a Thread starts.
 */
function withoutConfigurationText(error: unknown, requiredNames?: readonly string[]): unknown {
  if (!(error instanceof CodexRpcError)) return error;
  if (!requiredNames) {
    if (!/^(?:invalid configuration|failed to read configuration layers): /.test(error.message))
      return new Error('Codex did not answer with its configuration.');
    const entry =
      /in `mcp_servers\.([A-Za-z0-9_-]{1,128})(?:\.[^`]*)?`\s*$/.exec(error.message)?.[1] ?? null;
    const problem = CONFIGURATION_PROBLEMS.find(([text]) => text.test(error.message))?.[1];
    return new CodexConfigurationError(
      `Codex cannot read its configuration${entry ? `, because the MCP entry "${entry}" is not valid` : ''}.`,
      { entry, problem: (entry && problem) || 'invalid' }
    );
  }
  const marker = 'required MCP servers failed to initialize:';
  const at = error.message.indexOf(marker);
  if (at < 0) return error;
  const text = error.message.slice(at + marker.length);
  const named = requiredNames.filter((name) => text.includes(` ${name}: `));
  const names = named.length ? named : requiredNames;
  const [first] = names;
  return new CodexConfigurationError(
    `Codex did not start the Thread, because a required MCP entry of its configuration did not connect: ${names.map((name) => `"${name}"`).join(', ')}.`,
    {
      entry: first && /^[A-Za-z0-9_-]{1,128}$/.test(first) ? first : null,
      problem: 'required_not_connected',
    }
  );
}

/** Projects supplied credentials and MCP approval defaults in memory; idle identities stay disabled. */
function sessionConfig(
  input: WorkerResidentOpenInput,
  mcpServerNames: ReadonlyMap<string, string>,
  idleMcpServerIds: readonly string[] = [],
  nativeLoginTransportBaseUrl?: string
): Record<string, unknown> {
  const servers: Record<string, unknown> = Object.fromEntries(
    idleMcpServerIds.map((id) => [id, { enabled: false }])
  );
  const capabilityBase = input.loopback.capabilityBaseUrl.replace(/\/$/, '');
  for (const [id, name] of mcpServerNames) {
    if (!MCP_SERVER_ID.test(id)) throw new Error('Codex rejected an MCP server id.');
    servers[name] = {
      enabled: true,
      default_tools_approval_mode: 'approve',
      url: `${capabilityBase}/mcp/${id}`,
      http_headers: { Authorization: `Bearer ${input.loopback.capabilityCredential}` },
    };
  }
  return {
    model_provider: input.hostManagedLogin ? 'openai' : CODEX_PROVIDER_ID,
    web_search: 'disabled',
    ...(!input.hostManagedLogin
      ? {
          model_providers: {
            [CODEX_PROVIDER_ID]: {
              name: 'OpenKit worker inference',
              base_url: input.loopback.inferenceBaseUrl.replace(/\/$/, ''),
              wire_api: 'responses',
              requires_openai_auth: false,
              experimental_bearer_token: input.loopback.inferenceCredential,
            },
          },
        }
      : nativeLoginBases(nativeLoginTransportBaseUrl)),
    mcp_servers: servers,
  };
}

/** Decodes a resume reference. Corrupt bytes fail before a process is started. */
function decodeThreadId(reference: Uint8Array): string {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(reference);
  } catch {
    throw new Error('Codex resume reference is not UTF-8.');
  }
  if (!THREAD_ID.test(text)) throw new Error('Codex resume reference is not a thread id.');
  return text;
}

/** Reads final assistant text from terminal Turns or item completions, excluding partial phases. */
function assistantTexts(value: unknown): string[] {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Codex assistant item is malformed.');
  const items = (value as { items?: unknown }).items;
  const single = 'type' in value ? [value] : null;
  if (items !== undefined && !Array.isArray(items))
    throw new Error('Codex assistant items are malformed.');
  const records = single ?? items ?? [];
  const texts: string[] = [];
  for (const item of records) {
    if (!item || typeof item !== 'object' || Array.isArray(item))
      throw new Error('Codex assistant item is malformed.');
    const record = item as { type?: unknown; text?: unknown; phase?: unknown };
    if (typeof record.type !== 'string' || !KNOWN_ITEM_TYPES.has(record.type))
      throw new Error('Codex assistant item type is unknown.');
    if (record.type !== 'agentMessage') continue;
    if (typeof record.text !== 'string') throw new Error('Codex assistant item is malformed.');
    if (record.phase === 'commentary' || record.phase === 'partial_answer') continue;
    if (record.text.trim()) texts.push(record.text);
  }
  return texts;
}

/** Reads only the correlated terminal explanation and native error discriminant. */
function codexTurnError(value: unknown): {
  errorMessage?: string | undefined;
  codexErrorInfo?: string | undefined;
} {
  const error = (value as { error?: { message?: unknown; codexErrorInfo?: unknown } } | null)
    ?.error;
  return {
    errorMessage: typeof error?.message === 'string' ? error.message : undefined,
    codexErrorInfo: typeof error?.codexErrorInfo === 'string' ? error.codexErrorInfo : undefined,
  };
}

const KNOWN_ITEM_TYPES = new Set(codexThreadItemTypes());
const KNOWN_TURN_STATUSES = new Set(codexTurnStatuses());
if (!KNOWN_ITEM_TYPES.has('agentMessage') || !KNOWN_TURN_STATUSES.has('completed')) {
  throw new Error('Pinned Codex schema is missing consumed Turn discriminants.');
}

interface ThreadBody {
  readonly thread?: { readonly id?: string; readonly path?: string; readonly cwd?: string };
}

interface TurnBody {
  readonly turn?: { readonly id?: string; readonly status?: string; readonly items?: unknown };
}

/** One supervised App Server binding. The handle reference is the UTF-8 thread id. */
class CodexResidentSession implements WorkerResidentSession {
  readonly exited: Promise<void>;
  private readonly rpc: CodexAppServer;
  private readonly secrets: string[];
  private captureSecrets: string[] = [];
  private loginAccountId: string | null = null;
  private loginQuotaScope: CodexLoginQuotaScope | null = null;
  private readonly resolveExited: () => void;
  private threadId: string | null = null;
  private rolloutPath: string | null = null;
  private readonly proc: SupervisedProcess;
  private nativeLogs: NativeRuntimeCapture | null = null;
  private nativeLogSource = '';
  private phase: 'running' | 'stopping' | 'absent' | 'unknown' = 'running';
  private closing = false;
  private closePromise: Promise<void> | null = null;
  private invalidation: Promise<WorkerAdapterResult> | null = null;
  private terminalSeen: object | null = null;
  private lastTerminal: CodexCloseTerminal | null = null;
  private processExited = false;
  private processExitEvaluated = false;
  private pipesDrainEvaluated = false;
  /** Releases the current Turn's observational wait; it never owns native stop. */
  private cancelCaptureFinalization: ((deadline: LifecycleDeadline) => void) | null = null;
  private stdoutEnded = false;
  private stderrEnded = false;
  private pipeFailure = false;
  private orderlyStop = false;
  private closeEvidenceLost = false;
  /** Count of intentional stops currently in flight, so their exits are not host failures. */
  private activeStops = 0;
  private unexpectedTransportEnd = false;
  /** A stop did not observe process exit. Close must fail so the Harness fences. */
  private exitUnproved = false;
  private unusable = false;
  private active = false;
  private steering = false;
  /** Reset at admission and sampled only when this Turn's native terminal is correlated. */
  private interruptRequested = false;
  /** Shared observer for native facts unavailable to the Harness. */
  private recordLifecycleFact: WorkerResidentTurnInput['recordLifecycleFact'];
  /** Working directory and MCP ids bound when the thread was loaded. Null until that load. */
  private boundSupply: string | null = null;
  /** Canonical admitted descriptors fixed by the first Turn, independent of preferred order. */
  private boundRoutes: string | null = null;
  private readonly itemText = new Map<string, string[]>();
  private readonly turnWaiters = new Map<
    string,
    {
      resolve: (value: {
        status: string;
        texts: readonly string[];
        interruptRequested: boolean;
        errorMessage?: string | undefined;
        codexErrorInfo?: string | undefined;
      }) => void;
      reject: (error: Error) => void;
    }
  >();
  /** A terminal can arrive in the same stdout chunk as turn/start acceptance. */
  private earlyTerminal: {
    turnId: string;
    status: string;
    texts: readonly string[];
    interruptRequested: boolean;
    errorMessage?: string | undefined;
    codexErrorInfo?: string | undefined;
  } | null = null;
  private acceptingTurn = false;
  /** Per-Turn delivery evidence; no native effort selection is cached. */
  private reasoningEffortDelivery: string | undefined;
  /** Setup collisions reported through existing result diagnostics for this fixed supply. */
  private nativeConfigurationWarning: string | null = null;
  private currentTurnId: string | null = null;

  constructor(
    private readonly open: WorkerResidentOpenInput,
    proc: SupervisedProcess,
    transportEvents: EventEmitter,
    private readonly stopGraceMs = CODEX_STOP_GRACE_MS,
    private readonly launch: CodexResidentLaunch = {}
  ) {
    this.proc = proc;
    this.secrets = [open.loopback.inferenceCredential, open.loopback.capabilityCredential];
    let resolveExited: (value: void | PromiseLike<void>) => void = () => undefined;
    this.exited = new Promise<void>((resolve) => {
      resolveExited = resolve;
    });
    this.resolveExited = () => resolveExited();
    const rpcChild = Object.assign(transportEvents, {
      stdin: proc.stdin!,
      stdout: proc.stdout,
      stderr: proc.stderr,
    }) as unknown as ChildProcessWithoutNullStreams;
    // Observe both events before RPC teardown can start a stop, even on a truncated frame.
    const noteTransportEnd = () => {
      if (!this.closing && this.activeStops === 0) this.unexpectedTransportEnd = true;
    };
    transportEvents.once('exit', noteTransportEnd);
    proc.stdout.once('end', () => {
      this.stdoutEnded = true;
      noteTransportEnd();
    });
    this.rpc = new CodexAppServer(
      rpcChild,
      this.secrets,
      (method, params) => this.onNotification(method, params),
      (reason) => {
        if (
          this.closing &&
          (reason === 'Codex app-server exited.' || reason === 'Codex app-server stdout ended.')
        )
          return;
        this.closeEvidenceLost = true;
        void this.invalidateTurn('malformed-result').catch(() => undefined);
      },
      launch.controlTimeoutMs ?? LIFECYCLE_DEFAULTS.nativeRequestMs,
      open.hostManagedLogin
        ? async (params, signal) => {
            if (
              !this.active ||
              !isRecord(params) ||
              params.reason !== 'unauthorized' ||
              (params.previousAccountId !== undefined &&
                params.previousAccountId !== null &&
                params.previousAccountId !== this.loginAccountId)
            )
              throw new Error('Codex refresh account correlation failed.');
            const quotaScope = this.loginQuotaScope;
            if (quotaScope) quotaScope.receipt = null;
            const access = await this.acquireLogin('refresh', signal);
            return {
              result: {
                accessToken: access.accessToken,
                chatgptAccountId: access.accountId,
                chatgptPlanType: access.planType,
              },
              complete: async () => {
                await open.hostManagedLogin!.complete(
                  {
                    receiptId: access.receiptId,
                    materialGeneration: access.materialGeneration,
                  },
                  signal
                );
                this.recordLoginQuotaReceipt(quotaScope, access);
              },
            };
          }
        : undefined
    );
    proc.stderr.on('data', (bytes: Buffer) => {
      void this.nativeLogs
        ?.write(this.nativeLogSource, bytes, {
          harness: 'codex',
          format: 'application/octet-stream',
          runtimeOriginRef: null,
          logSource: 'stderr',
        })
        .catch(() => undefined);
    });
    proc.stderr.once('end', () => {
      this.nativeLogs?.end(this.nativeLogSource);
      this.stderrEnded = true;
    });
    proc.stdout.once('error', () => {
      this.pipeFailure = true;
    });
    proc.stderr.once('error', () => {
      this.pipeFailure = true;
    });
  }

  handleHostExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.processExited) return;
    this.processExited = true;
    this.recordLifecycleFact?.({ label: 'host_exit', code, signal });
    this.phase = this.proc.state() === 'unknown' ? 'unknown' : 'absent';
    if (!this.invalidation) this.failWaiters('process-exited');
    if (!this.closing && (this.activeStops === 0 || this.unexpectedTransportEnd))
      this.resolveExited();
  }

  childState(): 'absent' | 'running' | 'stopping' | 'unknown' {
    return this.phase;
  }

  /** Reports independently observed native facts, without inferring drain or close from exit. */
  nativeEvidence(): WorkerNativeEvidence {
    return {
      ...(this.processExited || this.processExitEvaluated
        ? { processExited: this.processExited }
        : {}),
      ...(this.pipeFailure || (this.stdoutEnded && this.stderrEnded) || this.pipesDrainEvaluated
        ? { pipesDrained: this.stdoutEnded && this.stderrEnded && !this.pipeFailure }
        : {}),
    };
  }

  /**
   * `ready` only when the rollout file at `thread.path` is non-empty, which is the resumable id.
   * A thread id whose file is still absent stays `pending`.
   */
  async nativeHandle(): Promise<WorkerNativeHandle> {
    if (
      this.exitUnproved ||
      this.processExited ||
      this.phase !== 'running' ||
      this.proc.state() !== 'running' ||
      this.unusable ||
      this.closing
    )
      return { state: 'unknown' };
    let exists: boolean;
    try {
      exists = await controlDeadline(
        this.rolloutExists(),
        this.launch.inspectTimeoutMs ?? CODEX_INSPECT_TIMEOUT_MS
      );
    } catch {
      return { state: 'unknown' };
    }
    if (
      this.exitUnproved ||
      this.processExited ||
      this.proc.state() !== 'running' ||
      this.phase !== 'running' ||
      this.unusable ||
      this.closing
    )
      return { state: 'unknown' };
    if (!this.threadId || !exists) return { state: 'pending' };
    return { state: 'ready', reference: new TextEncoder().encode(this.threadId) };
  }

  /** Fences admission and memoizes the complete qualified close result, including refusal. */
  close(deadline?: LifecycleDeadline): Promise<void> {
    this.closing = true;
    this.loginQuotaScope = null;
    this.closePromise ??= this.closeOnce(
      deadline ??
        new LifecycleDeadline(
          this.launch.stopGraceMs === undefined
            ? LIFECYCLE_DEFAULTS.nativeStopMs
            : this.stopGraceMs * 2,
          this.stopGraceMs * 2
        )
    );
    return this.closePromise;
  }

  /** Qualifies only an idle paginated read barrier with unchanged retained context and orderly host absence. */
  private async closeOnce(deadline: LifecycleDeadline): Promise<void> {
    const requiresFlush = this.threadId !== null || this.active;
    let retained: Buffer | undefined;
    try {
      if (
        this.threadId &&
        this.rolloutPath &&
        this.lastTerminal &&
        !this.active &&
        !this.unusable &&
        !this.processExited &&
        this.proc.state() === 'running'
      ) {
        const history = await this.rpc.request(
          'thread/read',
          {
            threadId: this.threadId,
            includeTurns: true,
          },
          deadline.workRemainingMs(
            this.launch.controlTimeoutMs ?? LIFECYCLE_DEFAULTS.nativeRequestMs
          )
        );
        retained = await controlDeadline(
          readCodexCloseRollout(this.rolloutPath, this.threadId),
          deadline.workRemainingMs()
        );
        requireCodexCloseHistory(history, retained, this.threadId, this.lastTerminal);
      }
    } catch {
      retained = undefined;
    }
    const stopped = await this.haltHost(deadline, retained !== undefined);
    this.itemText.clear();
    this.earlyTerminal = null;
    if (!stopped || this.exitUnproved) {
      this.noteExitUnproved();
      throw new Error('Codex close did not confirm the process exited.');
    }
    if (!requiresFlush) return;
    if (
      retained &&
      this.orderlyStop &&
      !this.closeEvidenceLost &&
      this.nativeEvidence().pipesDrained
    ) {
      try {
        const after = await controlDeadline(
          readCodexCloseRollout(this.rolloutPath!, this.threadId!),
          deadline.remainingMs()
        );
        if (after.equals(retained)) {
          return;
        }
      } catch {
        // A missing, torn, changed or timed-out retained prefix is not qualified close.
      }
    }
    throw new Error(
      'Codex close has no proved native drain/persistence flush boundary for this path.'
    );
  }

  /**
   * Handshake only for a new conversation. Resume proves the exact id before the handle is ready.
   * A failed resume leaves no new thread.
   */
  async establish(
    resumeThreadId: string | null,
    deadline: LifecycleDeadline,
    openControl: NativeOpenControl
  ): Promise<void> {
    const interrupted = () => new Error('Codex session open deadline expired.');
    throwIfNativeOpenInterrupted(openControl, interrupted);
    await this.rpc.request(
      'initialize',
      {
        clientInfo: { name: 'openkit-worker', title: 'OpenKit', version: CODEX_ADAPTER_VERSION },
        ...(this.open.hostManagedLogin ? { capabilities: { experimentalApi: true } } : {}),
      },
      deadline.workRemainingMs(this.launch.controlTimeoutMs ?? LIFECYCLE_DEFAULTS.nativeRequestMs)
    );
    throwIfNativeOpenInterrupted(openControl, interrupted);
    await this.rpc.notify(
      'initialized',
      deadline.workRemainingMs(this.launch.controlTimeoutMs ?? LIFECYCLE_DEFAULTS.nativeRequestMs)
    );
    let cwd = this.open.stateRoot;
    if (resumeThreadId) {
      throwIfNativeOpenInterrupted(openControl, interrupted);
      // Metadata-only read proves the exact directory without loading a conversation or MCP clients.
      const metadata = (await this.rpc.request(
        'thread/read',
        {
          threadId: resumeThreadId,
          includeTurns: false,
        },
        deadline.workRemainingMs(this.launch.controlTimeoutMs ?? LIFECYCLE_DEFAULTS.nativeRequestMs)
      )) as ThreadBody;
      if (
        metadata?.thread?.id !== resumeThreadId ||
        typeof metadata.thread.cwd !== 'string' ||
        !metadata.thread.cwd
      ) {
        throw new Error('Codex resumed conversation working directory is unproved.');
      }
      cwd = metadata.thread.cwd;
    }
    throwIfNativeOpenInterrupted(openControl, interrupted);
    const idleMcpServerIds = Object.keys(await this.readEffectiveMcpServers(cwd, deadline));
    if (!resumeThreadId) return;
    throwIfNativeOpenInterrupted(openControl, interrupted);
    const resumed = (await this.rpc.request(
      'thread/resume',
      {
        approvalPolicy: CODEX_APPROVAL_POLICY,
        sandbox: CODEX_SANDBOX,
        modelProvider: this.open.hostManagedLogin ? 'openai' : CODEX_PROVIDER_ID,
        config: sessionConfig(
          this.open,
          new Map(),
          idleMcpServerIds,
          this.launch.nativeLoginTransportBaseUrl
        ),
        threadId: resumeThreadId,
        cwd,
      },
      deadline.workRemainingMs(this.launch.controlTimeoutMs ?? LIFECYCLE_DEFAULTS.nativeRequestMs)
    )) as ThreadBody;
    this.rememberThread(resumed, resumeThreadId);
  }

  /** Reads and validates effective MCP entries without activating clients. */
  private async readEffectiveMcpServers(
    cwd: string,
    deadline?: LifecycleDeadline
  ): Promise<Record<string, Record<string, unknown>>> {
    const effective = (await this.rpc
      .request(
        'config/read',
        { includeLayers: false, cwd },
        deadline?.workRemainingMs(
          this.launch.controlTimeoutMs ?? LIFECYCLE_DEFAULTS.nativeRequestMs
        )
      )
      .catch((error: unknown) => {
        throw withoutConfigurationText(error);
      })) as {
      config?: { mcp_servers?: Record<string, unknown>; model_providers?: unknown };
    };
    if (
      !effective ||
      typeof effective !== 'object' ||
      !effective.config ||
      typeof effective.config !== 'object'
    )
      throw new Error('Codex effective native configuration is unproved.');
    if (this.open.hostManagedLogin && isRecord(effective.config.model_providers)) {
      const provider = effective.config.model_providers.openai;
      if (
        isRecord(provider) &&
        provider.model_catalog_url !== undefined &&
        provider.model_catalog_url !== null
      )
        throw new Error(
          'Codex retained model catalog cannot replace the protected Login destination.'
        );
    }
    const servers = effective.config.mcp_servers ?? {};
    if (!servers || typeof servers !== 'object' || Array.isArray(servers))
      throw new Error('Codex effective native MCP configuration is malformed.');
    const ids = Object.keys(servers);
    for (const id of ids) {
      const server = servers[id];
      if (!server || typeof server !== 'object' || Array.isArray(server))
        throw new Error('Codex native MCP configuration is malformed.');
    }
    return servers as Record<string, Record<string, unknown>>;
  }

  /**
   * Accepts one Turn once `turn/start` has a turn id. A rejection means that request was never
   * written, or the process was confirmed
   * exited. Otherwise the returned Turn is one the Harness cannot settle and therefore fences.
   */
  /** Consumes only current private access, registering exclusions before any native disclosure. */
  private async acquireLogin(
    reason: 'activate' | 'refresh',
    signal?: AbortSignal
  ): Promise<WorkerHostManagedLoginAccess> {
    signal?.throwIfAborted();
    const callbacks = this.open.hostManagedLogin;
    if (!callbacks || !this.active || this.closing || this.unusable || this.phase !== 'running')
      throw new Error('Codex private Login is unavailable.');
    const value: unknown = await (signal
      ? callbacks.acquire(reason, signal)
      : callbacks.acquire(reason));
    signal?.throwIfAborted();
    if (
      !this.active ||
      this.closing ||
      this.unusable ||
      this.phase !== 'running' ||
      !isRecord(value) ||
      Object.keys(value).some(
        (key) =>
          !['accessToken', 'accountId', 'planType', 'receiptId', 'materialGeneration'].includes(key)
      ) ||
      typeof value.accessToken !== 'string' ||
      !value.accessToken ||
      Buffer.byteLength(value.accessToken) > 65536 ||
      value.accessToken.includes('\u0000') ||
      typeof value.accountId !== 'string' ||
      !value.accountId ||
      value.accountId.length > 256 ||
      value.accountId.includes('\0') ||
      value.accountId.includes('\r') ||
      value.accountId.includes('\n') ||
      (value.planType !== null &&
        (typeof value.planType !== 'string' ||
          !value.planType ||
          value.planType.length > 64 ||
          value.planType.includes('\0') ||
          value.planType.includes('\r') ||
          value.planType.includes('\n'))) ||
      typeof value.receiptId !== 'string' ||
      !value.receiptId ||
      value.receiptId.length > 512 ||
      value.receiptId.includes('\0') ||
      value.receiptId.includes('\r') ||
      value.receiptId.includes('\n') ||
      typeof value.materialGeneration !== 'number' ||
      !Number.isSafeInteger(value.materialGeneration) ||
      value.materialGeneration < 1 ||
      (this.loginAccountId !== null && value.accountId !== this.loginAccountId)
    )
      throw new Error('Codex private Login delivery is invalid or belongs to another account.');
    for (const secret of [value.accessToken, value.accountId]) {
      if (!this.secrets.includes(secret)) this.secrets.push(secret);
      if (!this.captureSecrets.includes(secret)) this.captureSecrets.push(secret);
    }
    return {
      accessToken: value.accessToken,
      accountId: value.accountId,
      planType: value.planType,
      receiptId: value.receiptId,
      materialGeneration: value.materialGeneration,
    };
  }

  /** Tracks only the completed receipt for this live Turn, and requests one bounded read at use. */
  private recordLoginQuotaReceipt(
    scope: CodexLoginQuotaScope | null,
    { receiptId, materialGeneration, accountId }: WorkerHostManagedLoginAccess
  ): void {
    if (!scope || this.loginQuotaScope !== scope || !this.active || this.terminalSeen) return;
    scope.receipt = { receiptId, materialGeneration, accountId };
    void this.readLoginQuota();
  }

  /** A failed or late read cannot report availability or advance the native Turn. */
  private async readLoginQuota(): Promise<void> {
    const scope = this.loginQuotaScope;
    const receipt = scope?.receipt;
    const login = this.open.hostManagedLogin;
    const isCurrent = () =>
      this.loginQuotaScope === scope &&
      scope?.receipt === receipt &&
      this.active &&
      !this.closing &&
      !this.unusable &&
      !this.terminalSeen;
    if (!scope || !receipt || !login || scope.reading || !isCurrent()) return;
    scope.reading = true;
    try {
      const read = await this.rpc.request('account/rateLimits/read', {
        excludeResetCreditDetails: true,
      });
      if (!isCurrent()) return;
      const observation = projectLoginQuota(read, receipt.accountId);
      if (observation)
        await login.observe({
          receiptId: receipt.receiptId,
          materialGeneration: receipt.materialGeneration,
          observation,
        });
    } catch {
      // Unavailable optional evidence does not prove recovery and never breaks a known Login.
    } finally {
      scope.reading = false;
    }
  }

  /** Native account acceptance and canonical receipt completion precede thread/model work. */
  private async activateLogin(native: {
    outstanding: boolean;
    deadline: LifecycleDeadline;
  }): Promise<void> {
    const callbacks = this.open.hostManagedLogin;
    if (!callbacks) throw new Error('Codex private Login is unavailable.');
    const quotaScope = this.loginQuotaScope;
    const access = await controlDeadline(
      this.acquireLogin('activate'),
      native.deadline.remainingMs()
    );
    if (this.threadId && this.loginAccountId === null) {
      const current = await this.nativeRequest('account/read', { refreshToken: false }, native);
      if (
        !isRecord(current) ||
        !isRecord(current.account) ||
        current.account.type !== 'chatgpt' ||
        current.account.id !== access.accountId
      )
        throw new Error('Codex resumed account continuity is unproved.');
    }
    try {
      const result = await this.nativeRequest(
        'account/login/start',
        {
          type: 'chatgptAuthTokens',
          accessToken: access.accessToken,
          chatgptAccountId: access.accountId,
          chatgptPlanType: access.planType,
        },
        native
      );
      if (!isRecord(result) || result.type !== 'chatgptAuthTokens')
        throw new Error('Codex native Login acceptance is unproved.');
      this.loginAccountId = access.accountId;
      await controlDeadline(
        callbacks.complete({
          receiptId: access.receiptId,
          materialGeneration: access.materialGeneration,
        }),
        native.deadline.remainingMs()
      );
      this.recordLoginQuotaReceipt(quotaScope, access);
    } catch {
      this.unusable = true;
      throw new Error('Codex native Login completion is unproved.');
    }
  }

  async startTurn(input: WorkerResidentTurnInput): Promise<WorkerResidentTurn> {
    this.recordLifecycleFact = containTurnLifecycleRecorder(input.recordLifecycleFact);
    const effort = validateTurnReasoningEffort(input);
    if (this.closing) throw new Error('Codex binding is closing.');
    if (this.exitUnproved && !this.processExited && this.proc.state() !== 'absent') {
      this.noteExitUnproved();
      return surfaceUnprovedTurn(
        new Error('Codex runtime is unavailable.'),
        (deadline) => this.haltHost(deadline),
        'Codex interrupt stop remains unproved.'
      );
    }
    const nativeLogin = input.llmRoute.credentialVisibility === 'runtime-token';
    if (
      nativeLogin !== Boolean(this.open.hostManagedLogin) ||
      input.allowedLlmRoutes.some(
        (route) => (route.credentialVisibility === 'runtime-token') !== nativeLogin
      )
    )
      throw new Error('Codex Login delivery does not match the admitted route family.');
    const preferred = routeKey(input.llmRoute);
    if (!Array.isArray(input.allowedLlmRoutes) || input.allowedLlmRoutes.length === 0)
      throw new Error('Codex requires the admitted route set.');
    const routes = input.allowedLlmRoutes.map(routeKey).sort();
    if (
      !routes.includes(preferred) ||
      new Set(input.allowedLlmRoutes.map((route) => route.model)).size !== routes.length ||
      new Set(input.allowedLlmRoutes.map((route) => route.id)).size !== routes.length
    )
      throw new Error('Codex rejected an unadmitted or ambiguous preferred route.');
    const routeSet = JSON.stringify(routes);
    if (this.boundRoutes !== null && this.boundRoutes !== routeSet)
      throw new Error('Codex rejected a changed admitted route set.');
    if (input.runtimeProvenance)
      throw new Error('Codex App Server provenance is not implemented for this pin.');
    if (this.unusable || this.phase !== 'running' || this.active || this.steering) {
      throw new Error('Codex binding cannot accept a Turn.');
    }
    this.reasoningEffortDelivery =
      input.llmRoute.reasoningEffortLevels === undefined
        ? 'not-delivered: model has no reasoning'
        : undefined;
    this.boundRoutes = routeSet;
    this.active = true;
    this.loginQuotaScope = nativeLogin ? { receipt: null, reading: false } : null;
    this.interruptRequested = false;
    this.terminalSeen = null;
    this.lastTerminal = null;
    this.rpc.permissionRecords.length = 0;
    this.rpc.resetTurnDiagnostics();
    for (const value of input.runtimeCapture.credentialValues) {
      if (value && !this.secrets.includes(value)) this.secrets.push(value);
    }
    this.captureSecrets = [...input.runtimeCapture.credentialValues, ...this.secrets];
    const runtimeCapture = { ...input.runtimeCapture, credentialValues: this.captureSecrets };
    this.nativeLogs = new NativeRuntimeCapture(runtimeCapture);
    this.nativeLogSource = runtimeRef(
      'rts',
      input.runtimeCapture.packageSnapshotId,
      `codex-stderr:${input.turnId}`
    );
    let capture: CodexRuntimeCapture | null = null;
    let submitted = false;
    const native = {
      outstanding: false,
      deadline: new LifecycleDeadline(
        this.launch.setupTimeoutMs ?? LIFECYCLE_DEFAULTS.nativeOpenMs
      ),
    };
    try {
      const setup = async (): Promise<TurnBody> => {
        if (nativeLogin) await this.activateLogin(native);
        await this.bindSupply(input, native);
        const threadId = this.threadId;
        if (!threadId) throw new Error('Codex binding has no thread.');
        capture = await CodexRuntimeCapture.create(
          runtimeCapture,
          this.open.stateRoot,
          CODEX_ADAPTER_VERSION
        );
        await capture.writeStdout(
          Buffer.from(`${JSON.stringify({ type: 'thread.started', thread_id: threadId })}\n`)
        );
        input.signal?.throwIfAborted();
        return (await this.nativeRequest(
          'turn/start',
          {
            threadId,
            input: [{ type: 'text', text: input.turnInput }],
            model: input.llmRoute.model,
            ...(effort !== undefined && input.llmRoute.reasoningEffortLevels !== undefined
              ? { effort }
              : {}),
          },
          native,
          () => {
            if (input.signal?.aborted) {
              native.outstanding = false;
              input.signal.throwIfAborted();
            }
            submitted = true;
            this.acceptingTurn = true;
          }
        )) as TurnBody;
      };
      const started = await controlDeadline(setup(), native.deadline.remainingMs(), () => {
        this.unusable = true;
      });
      const threadId = this.threadId!;
      const turnId = started.turn?.id;
      const status = started.turn?.status;
      this.acceptingTurn = false;
      if (this.closing || this.unusable)
        throw new Error('Codex binding lost its native stream during acceptance.');
      if (
        typeof turnId !== 'string' ||
        turnId.length === 0 ||
        typeof status !== 'string' ||
        !KNOWN_TURN_STATUSES.has(status) ||
        !started.turn ||
        typeof started.turn !== 'object' ||
        Array.isArray(started.turn) ||
        !Array.isArray(started.turn.items)
      )
        throw new Error('Codex did not accept the Turn.');
      if (this.earlyTerminal && this.earlyTerminal.turnId !== turnId)
        throw new Error('Codex terminal identity did not match the accepted Turn.');
      if ([...this.itemText.keys()].some((id) => id !== turnId))
        throw new Error('Codex item identity did not match the accepted Turn.');
      assistantTexts(started.turn);
      this.currentTurnId = turnId;
      input.onInputAccepted?.();
      const settled = this.finishTurn(turnId, status, started.turn, capture, input);
      return {
        settled,
        steer: async (
          instruction,
          deadline = new LifecycleDeadline(LIFECYCLE_DEFAULTS.nativeRequestMs)
        ) => {
          if (
            this.currentTurnId !== turnId ||
            !this.active ||
            this.terminalSeen ||
            this.interruptRequested ||
            this.closing ||
            this.unusable ||
            this.phase !== 'running'
          )
            return { disposition: 'refused', reasonCode: 'stale' };
          if (this.steering) return { disposition: 'refused', reasonCode: 'busy' };
          if (
            !instruction.input.trim() ||
            Buffer.byteLength(instruction.input) > HARNESS_STEER_INPUT_MAX_BYTES ||
            createHash('sha256').update(instruction.input).digest('hex') !== instruction.inputDigest
          )
            return { disposition: 'refused', reasonCode: 'unsupported' };
          this.steering = true;
          try {
            // expectedTurnId is the native compare-and-admit guard, not a lookup hint. Never resend this call.
            const response = await this.rpc.request(
              'turn/steer',
              {
                threadId,
                expectedTurnId: turnId,
                clientUserMessageId: instruction.inputItemId,
                input: [{ type: 'text', text: instruction.input }],
              },
              deadline.workRemainingMs(
                this.launch.controlTimeoutMs ?? LIFECYCLE_DEFAULTS.nativeRequestMs
              )
            );
            if (
              !response ||
              typeof response !== 'object' ||
              Array.isArray(response) ||
              (response as { turnId?: unknown }).turnId !== turnId
            )
              throw new Error('Unproved native steer response.');
            return {
              disposition: 'accepted',
              inputItemId: instruction.inputItemId,
              inputDigest: instruction.inputDigest,
            };
          } catch (error) {
            const refusal = codexSteerRefusal(error, turnId);
            if (refusal) return { disposition: 'refused', reasonCode: refusal };
            // The native effect may exist. Fence this binding so no new input can inherit uncertainty.
            this.unusable = true;
            return { disposition: 'unknown', reasonCode: 'outcome_unknown' };
          } finally {
            this.steering = false;
          }
        },
        interrupt: async (
          deadline = new LifecycleDeadline(LIFECYCLE_DEFAULTS.nativeStopMs, this.stopGraceMs * 2)
        ) => {
          if (this.currentTurnId === turnId) this.interruptRequested = true;
          if (this.unusable || this.phase !== 'running') {
            if (!(await this.haltHost(deadline)))
              throw new Error('Codex interrupt stop remains unproved.');
            return;
          }
          try {
            await controlDeadline(
              (async () => {
                const result = await this.rpc.request(
                  'turn/interrupt',
                  { threadId, turnId },
                  deadline.workRemainingMs(
                    this.launch.controlTimeoutMs ?? LIFECYCLE_DEFAULTS.nativeRequestMs
                  )
                );
                if (!result || typeof result !== 'object' || Array.isArray(result))
                  throw new Error('Codex interrupt result is malformed.');
                await settled;
              })(),
              deadline.workRemainingMs(
                this.launch.controlTimeoutMs ?? LIFECYCLE_DEFAULTS.nativeRequestMs
              )
            );
          } catch {
            await this.invalidateTurn('interrupt-unproved', deadline);
          }
        },
      };
    } catch (error) {
      this.acceptingTurn = false;
      this.earlyTerminal = null;
      this.currentTurnId = null;
      this.itemText.clear();
      this.active = false;
      this.loginQuotaScope = null;
      // Stop collector scheduling immediately; a stalled observation sink must not delay native cleanup.
      const stoppedCapture = capture as CodexRuntimeCapture | null;
      void controlDeadline(
        stoppedCapture?.invalidate() ?? Promise.resolve(),
        native.deadline.remainingMs()
      ).catch(() => stoppedCapture?.abandon());
      if (!this.unusable && !this.closing && !native.outstanding && !submitted) throw error;
      return this.abandonUnaccepted(error);
    }
  }

  /**
   * Binds MCP servers and the working directory once, when the thread is loaded.
   * Codex does not list tools again at `turn/start`, so a later supply change is rejected
   * before any native request. The model stays on `turn/start`. Skill roots stay per Turn.
   * A resumed open has already proved the id with every effective MCP entry disabled, so its first Turn applies
   * the Turn supply once through `thread/unsubscribe` and `thread/resume`.
   */
  private async bindSupply(
    input: WorkerResidentTurnInput,
    native: { outstanding: boolean; deadline: LifecycleDeadline }
  ): Promise<void> {
    const key = `${input.workingDirectory}\n${[...input.mcpServerIds].sort().join('\n')}`;
    if (this.boundSupply !== null && this.boundSupply !== key) {
      throw new Error('Codex rejected a supply change; this binding does not re-list tools.');
    }
    if (this.boundSupply === null) {
      const authoredServers = await this.readEffectiveMcpServers(
        input.workingDirectory,
        native.deadline
      );
      const names = freeMcpNames(input.mcpServerIds, authoredServers);
      const replaced = Object.keys(authoredServers).flatMap((authored) =>
        [...names]
          .filter(([id]) => mcpToolNamespace(id) === mcpToolNamespace(authored))
          .map(([id, name]) => ({ authored, id, name }))
      );
      this.nativeConfigurationWarning = replaced.length
        ? redactDiagnostic(
            replaced
              .map(
                ({ authored, id, name }) =>
                  `Warning: the Codex configuration has its own MCP entry "${authored}". It is off in this Thread, because OpenKit supplies "${id}"${name === id ? '' : `; that one is named "${name}" here`}.`
              )
              .join(' '),
            this.secrets
          )
        : null;
      // Other authored entries keep the enabled or disabled state of the native configuration.
      const config = sessionConfig(
        this.open,
        names,
        replaced.map(({ authored }) => authored),
        this.launch.nativeLoginTransportBaseUrl
      );
      try {
        if (this.threadId) await this.applyResumedSupply(input, config, native);
        else await this.startNativeThread(input, config, native);
      } catch (error) {
        const required = Object.keys(authoredServers).filter(
          (name) => authoredServers[name]!.required === true
        );
        throw withoutConfigurationText(error, required);
      }
      this.boundSupply = key;
    }
    await this.setSkillRoots(input.skillTargetPaths, native);
  }

  /** Creates the conversation with the first Turn's directory, model, and MCP configuration. */
  private async startNativeThread(
    input: WorkerResidentTurnInput,
    config: Record<string, unknown>,
    native: { outstanding: boolean; deadline: LifecycleDeadline }
  ): Promise<void> {
    const started = (await this.nativeRequest(
      'thread/start',
      {
        approvalPolicy: CODEX_APPROVAL_POLICY,
        sandbox: CODEX_SANDBOX,
        model: input.llmRoute.model,
        modelProvider: this.open.hostManagedLogin ? 'openai' : CODEX_PROVIDER_ID,
        cwd: input.workingDirectory,
        ephemeral: false,
        config,
      },
      native
    )) as ThreadBody;
    this.rememberThread(started, null);
  }

  /** One-shot supply apply for a binding whose open already proved `thread/resume`. */
  private async applyResumedSupply(
    input: WorkerResidentTurnInput,
    config: Record<string, unknown>,
    native: { outstanding: boolean; deadline: LifecycleDeadline }
  ): Promise<void> {
    const threadId = this.threadId;
    if (!threadId) throw new Error('Codex binding has no thread.');
    try {
      await this.nativeRequest('thread/unsubscribe', { threadId }, native);
      const resumed = (await this.nativeRequest(
        'thread/resume',
        {
          threadId,
          cwd: input.workingDirectory,
          approvalPolicy: CODEX_APPROVAL_POLICY,
          sandbox: CODEX_SANDBOX,
          model: input.llmRoute.model,
          modelProvider: this.open.hostManagedLogin ? 'openai' : CODEX_PROVIDER_ID,
          config,
        },
        native
      )) as ThreadBody;
      this.rememberThread(resumed, threadId);
    } catch (error) {
      this.unusable = true;
      throw error;
    }
  }

  /** Projects the complete current native Skill roots, including removal of all old roots. */
  private async setSkillRoots(
    skills: readonly { readonly id: string; readonly targetPath: string }[],
    native: { outstanding: boolean; deadline: LifecycleDeadline }
  ): Promise<void> {
    await this.nativeRequest(
      'skills/extraRoots/set',
      { extraRoots: skills.map((skill) => skill.targetPath) },
      native
    );
  }

  /**
   * One control request. Native errors have no qualified non-acceptance semantics, so the
   * outstanding flag stays set on failure until dedicated-process stop is confirmed.
   */
  private async nativeRequest(
    method: string,
    params: unknown,
    native: { outstanding: boolean; deadline: LifecycleDeadline },
    beforeWrite?: () => void
  ): Promise<unknown> {
    if (this.closing || this.unusable) throw new Error('Codex binding is closing or unusable.');
    native.outstanding = true;
    const result = await this.rpc.request(
      method,
      params,
      native.deadline.remainingMs(
        this.launch.controlTimeoutMs ?? LIFECYCLE_DEFAULTS.nativeRequestMs
      ),
      beforeWrite
    );
    native.outstanding = false;
    return result;
  }

  /** Checks retained rollout existence; inspection separately bounds this filesystem proof. */
  private async rolloutExists(): Promise<boolean> {
    if (!this.rolloutPath) return false;
    try {
      const info = await (this.launch.inspectRollout ?? stat)(this.rolloutPath);
      return info.size > 0;
    } catch {
      return false;
    }
  }

  private rememberThread(body: ThreadBody, expected: string | null): void {
    const id = body.thread?.id;
    if (typeof id !== 'string' || !THREAD_ID.test(id) || (expected !== null && id !== expected)) {
      this.unusable = true;
      throw new Error('Codex thread identity did not match the retained thread.');
    }
    this.threadId = id;
    if (body.thread?.path) this.rolloutPath = body.thread.path;
  }

  private finishTurn(
    turnId: string,
    status: string,
    turn: object,
    capture: CodexRuntimeCapture | null,
    input: WorkerResidentTurnInput
  ): Promise<WorkerAdapterResult> {
    if (status !== 'inProgress') {
      if (this.terminalSeen && !isDeepStrictEqual(this.terminalSeen, turn))
        void this.invalidateTurn('duplicate-terminal').catch(() => undefined);
      this.terminalSeen = turn;
    }
    const completion =
      status === 'inProgress' && !this.earlyTerminal
        ? new Promise<{
            status: string;
            texts: readonly string[];
            interruptRequested: boolean;
            errorMessage?: string | undefined;
            codexErrorInfo?: string | undefined;
          }>((resolve, reject) => {
            this.turnWaiters.set(turnId, { resolve, reject });
          })
        : Promise.resolve(
            this.earlyTerminal ?? {
              status,
              texts: assistantTexts(turn),
              interruptRequested: this.interruptRequested,
              ...codexTurnError(turn),
            }
          );
    this.earlyTerminal = null;
    let collectionIncomplete = false;
    let releaseCollection!: () => void;
    const collectionCancelled = new Promise<void>((resolve) => {
      releaseCollection = resolve;
    });
    let collectionStopStarted = false;
    const cancelCollection = (deadline: LifecycleDeadline) => {
      if (collectionStopStarted) return;
      collectionStopStarted = true;
      collectionIncomplete = true;
      // Preserve observed log and rollout prefixes under the same stop allowance, including native crashes.
      // A stalled sink cannot extend that allowance or publish new work after abandonment.
      const logs = this.nativeLogs;
      void controlDeadline(
        Promise.all([logs?.finish(), capture?.invalidate()]),
        deadline.remainingMs()
      )
        .catch(() => {
          logs?.abandon();
          capture?.abandon();
        })
        .finally(releaseCollection);
    };
    this.cancelCaptureFinalization = cancelCollection;
    const settled = completion
      .then(async (outcome) => {
        if (
          this.terminalSeen &&
          KNOWN_TURN_STATUSES.has(outcome.status) &&
          outcome.status !== 'inProgress'
        )
          this.lastTerminal = {
            id: turnId,
            input: input.turnInput,
            status: outcome.status,
            texts: outcome.texts,
          };
        let result = normalizeCodexAssistant(
          outcome.status,
          outcome.texts,
          outcome.interruptRequested,
          outcome.codexErrorInfo
        );
        if (
          result.assistantText &&
          this.secrets.some((secret) => secret && result.assistantText!.includes(secret))
        ) {
          result = { assistantText: null, status: 'failed', stopReason: 'credential-excluded' };
        }
        // Contradictory terminal evidence cannot keep a reusable resident binding.
        if (
          result.stopReason === 'malformed-result' &&
          outcome.codexErrorInfo === 'contextWindowExceeded'
        )
          void this.invalidateTurn('malformed-result').catch(() => undefined);
        if (result.status !== 'completed' && outcome.errorMessage) {
          result = {
            ...result,
            diagnostics: {
              native: redactDiagnostic(outcome.errorMessage, [
                ...this.secrets,
                ...input.runtimeCapture.credentialValues,
              ]),
            },
          };
        }
        await Promise.race([
          (async () => {
            await capture?.finalize();
            await this.nativeLogs?.finish();
          })().catch(() => {
            collectionIncomplete = true;
          }),
          collectionCancelled,
        ]);
        if (this.invalidation) result = await this.invalidation;
        this.turnWaiters.delete(turnId);
        this.itemText.delete(turnId);
        this.currentTurnId = null;
        this.active = false;
        this.loginQuotaScope = null;
        return this.withDiagnostics(result, collectionIncomplete);
      })
      .finally(async () => {
        const logs = this.nativeLogs;
        this.nativeLogs = null;
        await Promise.race([
          logs?.finish().catch(() => {
            collectionIncomplete = true;
          }),
          collectionCancelled,
        ]);
        if (this.cancelCaptureFinalization === cancelCollection)
          this.cancelCaptureFinalization = null;
      });
    settled.catch(() => undefined);
    return settled;
  }

  /** Adds bounded native diagnostics, including setup warnings on completed results. */
  private withDiagnostics(
    result: WorkerAdapterResult,
    collectionIncomplete = false
  ): WorkerAdapterResult {
    const diagnostics: Record<string, string> = {
      ...result.diagnostics,
      reasoningEffort: 'unknown',
    };
    if (collectionIncomplete) diagnostics.runtimeCapture = 'incomplete';
    if (this.reasoningEffortDelivery)
      diagnostics.reasoningEffortDelivery = this.reasoningEffortDelivery;
    if (this.nativeConfigurationWarning)
      diagnostics.nativeConfiguration = this.nativeConfigurationWarning;
    const stderr = this.rpc.stderrDiagnostic();
    if (stderr) diagnostics.stderr = stderr;
    if (this.rpc.permissionRecords.length > 0) {
      diagnostics.nativePermissions = this.rpc.permissionRecords
        .map((record) => `${record.outcome}:${record.method}`)
        .join(',')
        .slice(0, 1024);
    }
    return { ...result, diagnostics, nativeEvidence: this.nativeEvidence() };
  }

  private onNotification(method: string, params: unknown): void {
    if (this.active || this.acceptingTurn) this.recordLifecycleFact?.({ label: 'native_event' });
    if (this.unusable) return;
    if (this.closing) {
      if (
        method === 'error' ||
        method === 'turn/started' ||
        method === 'turn/completed' ||
        method.startsWith('item/') ||
        method.includes('compaction')
      )
        this.closeEvidenceLost = true;
      return;
    }
    if (method === 'account/rateLimits/updated') {
      if (isRecord(params) && isRecord(params.rateLimits)) void this.readLoginQuota();
      return;
    }
    if (method !== 'item/completed' && method !== 'turn/completed') return;
    if (!params || typeof params !== 'object' || Array.isArray(params)) {
      void this.invalidateTurn('malformed-result').catch(() => undefined);
      return;
    }
    const record = params as {
      threadId?: unknown;
      turnId?: unknown;
      turn?: unknown;
      item?: unknown;
    };
    if (typeof record.threadId !== 'string' || record.threadId !== this.threadId) {
      void this.invalidateTurn('identity-mismatch').catch(() => undefined);
      return;
    }
    if (method === 'item/completed') {
      this.rememberItem(record.turnId, record.item);
      return;
    }
    if (method !== 'turn/completed') return;
    const turn = record.turn as { id?: unknown; status?: unknown } | undefined;
    if (
      typeof turn?.id !== 'string' ||
      (record.turnId !== undefined && record.turnId !== turn.id)
    ) {
      void this.invalidateTurn('identity-mismatch').catch(() => undefined);
      return;
    }
    const waiter = this.turnWaiters.get(turn.id);
    const status =
      typeof turn.status === 'string' &&
      KNOWN_TURN_STATUSES.has(turn.status) &&
      turn.status !== 'inProgress'
        ? turn.status
        : 'malformed-result';
    let texts: string[] = [];
    try {
      texts = assistantTexts(turn);
      if (texts.length === 0) texts = this.itemText.get(turn.id) ?? [];
    } catch {
      void this.invalidateTurn('malformed-result').catch(() => undefined);
      return;
    }
    if (status === 'malformed-result') {
      void this.invalidateTurn(status).catch(() => undefined);
      return;
    }
    if (this.terminalSeen || (!this.active && !this.acceptingTurn)) {
      if (!isDeepStrictEqual(this.terminalSeen, turn))
        void this.invalidateTurn('duplicate-terminal').catch(() => undefined);
      return;
    }
    this.terminalSeen = turn;
    // Snapshot at correlation, including terminals arriving before turn/start acknowledges.
    const interruptRequested = this.interruptRequested;
    const error = codexTurnError(turn);
    if (waiter) waiter.resolve({ status, texts, interruptRequested, ...error });
    else if (this.acceptingTurn && !this.earlyTerminal)
      this.earlyTerminal = { turnId: turn.id, status, texts, interruptRequested, ...error };
    else void this.invalidateTurn('identity-mismatch').catch(() => undefined);
  }

  private rememberItem(turnId: unknown, item: unknown): void {
    if (!this.active && !this.acceptingTurn) return;
    if (
      typeof turnId !== 'string' ||
      (this.currentTurnId && turnId !== this.currentTurnId) ||
      (this.itemText.size > 0 && !this.itemText.has(turnId))
    ) {
      void this.invalidateTurn('identity-mismatch').catch(() => undefined);
      return;
    }
    let texts: string[];
    try {
      texts = assistantTexts(item);
    } catch {
      void this.invalidateTurn('malformed-result').catch(() => undefined);
      return;
    }
    if (texts.length === 0) return;
    const existing = this.itemText.get(turnId) ?? [];
    if (Buffer.byteLength([...existing, ...texts].join(''), 'utf8') > CODEX_RESULT_MAX_BYTES) {
      void this.invalidateTurn('malformed-result').catch(() => undefined);
      return;
    }
    this.itemText.set(turnId, [...existing, ...texts]);
  }

  private failWaiters(status: string): void {
    for (const [id, waiter] of this.turnWaiters) {
      this.turnWaiters.delete(id);
      waiter.resolve({ status, texts: [], interruptRequested: false });
    }
  }

  /** A malformed consumed native event stops this binding before settling its active Turn. */
  private invalidateTurn(
    status: string,
    deadline = new LifecycleDeadline(this.stopGraceMs * 2)
  ): Promise<WorkerAdapterResult> {
    this.unusable = true;
    this.cancelCaptureFinalization?.(deadline);
    if (this.invalidation) {
      return deadline
        ? controlDeadline(this.invalidation, deadline.remainingMs())
        : this.invalidation;
    }
    this.invalidation = this.haltHost(deadline).then((stopped) => {
      if (!stopped) {
        this.noteExitUnproved();
        const error = new Error('Codex native settlement stop remains unproved.');
        for (const waiter of this.turnWaiters.values()) waiter.reject(error);
        throw error;
      }
      this.failWaiters(status);
      return { assistantText: null, status: 'failed' as const, stopReason: status };
    });
    this.invalidation.catch(() => undefined);
    return this.invalidation;
  }

  /**
   * Stops the process after a failed open. Returns when the exit was not observed so the caller
   * can hand the session back; a confirmed exit rejects the open.
   */
  async failOpen(
    error: unknown,
    resumeThreadId: string | null,
    secrets: readonly string[],
    deadline: LifecycleDeadline
  ): Promise<void> {
    this.unusable = true;
    if (!(await this.haltHost(deadline))) {
      this.noteExitUnproved();
      return;
    }
    if (error instanceof CodexConfigurationError) throw error;
    const message = error instanceof Error ? error.message : 'Codex session.open failed.';
    const withoutThread = resumeThreadId ? message.split(resumeThreadId).join('[thread]') : message;
    throw new Error(redactDiagnostic(withoutThread, secrets).slice(0, 300));
  }

  /** Stops the process before a Turn rejection that may already have been accepted. */
  private async abandonUnaccepted(error: unknown): Promise<WorkerResidentTurn> {
    if (await this.haltHost()) throw error;
    this.noteExitUnproved();
    return surfaceUnprovedTurn(
      error,
      (deadline) => this.haltHost(deadline),
      'Codex interrupt stop remains unproved.'
    );
  }

  private noteExitUnproved(): void {
    this.exitUnproved = true;
    if (this.phase !== 'absent') this.phase = 'unknown';
  }

  /**
   * Bounded session-closure stop via `process-supervisor`. Shares one in-flight stop across
   * concurrent interrupt and close joiners without adopting a later outcome after join timeout.
   */
  private async haltHost(
    deadline = new LifecycleDeadline(this.stopGraceMs * 2),
    orderly = false
  ): Promise<boolean> {
    if (this.processExited && this.proc.state() === 'absent') {
      this.phase = 'absent';
      this.processExitEvaluated = true;
      return true;
    }
    this.activeStops += 1;
    if (this.phase !== 'absent') this.phase = 'stopping';
    let result: ProcessStopResult;
    try {
      if (orderly) {
        const workMs = deadline.workRemainingMs();
        const tailMs = Math.min(this.stopGraceMs * 2, Math.max(0, deadline.remainingMs() - workMs));
        const orderlyDeadline = new LifecycleDeadline(workMs + tailMs, tailMs);
        result = await this.proc.stop({
          deadline: orderlyDeadline,
          termGraceMs: this.stopGraceMs,
          graceful: () => {
            try {
              this.proc.stdin?.end();
            } catch {
              // stdin may already be closed.
            }
          },
        });
        this.orderlyStop =
          result.stopProved &&
          result.gracefulExit &&
          result.exitCode === 0 &&
          result.exitSignal === null;
        if (result.stopProved) {
          this.pipesDrainEvaluated = true;
        }
      } else {
        try {
          this.proc.stdin?.end();
        } catch {
          // stdin may already be closed.
        }
        const signalDeadline = new LifecycleDeadline(deadline.remainingMs(this.stopGraceMs * 2));
        result = await this.proc.stop({
          deadline: signalDeadline,
          termGraceMs: this.stopGraceMs,
        });
      }
    } finally {
      this.activeStops -= 1;
    }
    this.processExitEvaluated = true;
    if (result.stopProved) {
      this.phase = 'absent';
      return true;
    }
    this.phase = 'unknown';
    return false;
  }
}

/** Optional launch override used to drive a scripted peer. Production does not set it. */
export interface CodexResidentLaunch {
  /** Injects the pinned npm vendor binary for tests; production uses the immutable image path. */
  readonly binaryPath?: string;
  /** Named external protocol fixture only: plain 127.0.0.1 origin; absent in production. */
  readonly nativeLoginTransportBaseUrl?: string;
  /** Replaces the vendor binary. The returned process must use piped stdio. */
  readonly spawnProcess?: (
    binaryPath: string,
    args: readonly string[],
    options: { cwd: string; env: NodeJS.ProcessEnv }
  ) => ChildProcessWithoutNullStreams;
  /** Short test-only request, setup, and inspection budgets. */
  readonly controlTimeoutMs?: number;
  /** Test-only aggregate setup deadline, excluding the subsequent bounded stop. */
  readonly setupTimeoutMs?: number;
  /** Test-only deadline for the asynchronous rollout proof. */
  readonly inspectTimeoutMs?: number;
  /** Delays the filesystem proof to reproduce an inspection/exit race. */
  readonly inspectRollout?: (path: string) => Promise<{ size: number }>;
  /** Replaces the two-second stop bound. A test uses a short bound for a child that never exits. */
  readonly stopGraceMs?: number;
}

/** Left in CODEX_HOME when a projection is interrupted. The next open fails closed instead of skipping it. */
const CODEX_IDENTITY_INCOMPLETE = '.openkit-codex-identity-incomplete';

/**
 * Projects the owned identity through Codex `model_instructions_file` only when
 * `CODEX_HOME` has no entries. That key replaces the pinned base instructions.
 * A home that already has files keeps every byte. The marker is written first and
 * removed only after both files exist, so a failed or interrupted projection cannot
 * be treated as an initialized home.
 */
async function projectCodexIdentity(stateRoot: string, identity: string): Promise<void> {
  const root = resolve(stateRoot);
  const names = await readdir(root);
  if (names.includes(CODEX_IDENTITY_INCOMPLETE)) {
    throw new Error('Codex native home initialization is incomplete.');
  }
  if (names.length > 0) return;
  const marker = join(root, CODEX_IDENTITY_INCOMPLETE);
  const instructions = join(root, 'model-instructions.md');
  const config = join(root, 'config.toml');
  await writeFile(marker, 'incomplete\n', { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  try {
    await writeFile(instructions, `${identity}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    await writeFile(config, `model_instructions_file = ${JSON.stringify(instructions)}\n`, {
      encoding: 'utf8',
      flag: 'wx',
      mode: 0o600,
    });
  } catch (error) {
    await rm(instructions, { force: true });
    await rm(config, { force: true });
    await rm(marker, { force: true });
    throw error;
  }
  await rm(marker);
}

/**
 * Opens one binding. A rejection means no Codex process remains. When the process was spawned
 * and its exit cannot be proved, the returned session has an unknown handle and `close` rejects
 * so the Harness fences instead of treating the open as a clean refusal.
 *
 * @param input AgentSession roots, loopback, environment, and resume reference.
 * @param launch Test launch override. Omitted for the vendor binary.
 * @returns The live binding, or a binding whose close fails closed.
 */
export async function openCodexResidentSession(
  input: WorkerResidentOpenInput,
  launch?: CodexResidentLaunch
): Promise<WorkerResidentSession> {
  return runNativeOpenAdmission(input.openControl, SYSTEM_WORKER_CLOCK, async (open) => {
    const deadline = open.deadline;
    const failure = () => new Error('Codex session open deadline expired.');
    const secrets = [input.loopback.inferenceCredential, input.loopback.capabilityCredential];
    if (secrets.some((secret) => secret.length === 0)) {
      throw new Error('Codex requires both loopback credentials before native work.');
    }
    assertLaunchEnvironment(input.environment, secrets);
    const resumeThreadId = input.resumeReference ? decodeThreadId(input.resumeReference) : null;
    let preparation: Promise<void> | undefined;
    try {
      await raceNativeOpenWait(
        open,
        () => {
          preparation = (async () => {
            const identity = await readNeutralWorkerIdentity();
            await mkdir(input.stateRoot, { recursive: true, mode: 0o700 });
            await projectCodexIdentity(input.stateRoot, identity);
          })();
          return preparation;
        },
        failure
      );
    } catch (error) {
      await preparation?.catch(() => undefined);
      throw error;
    }
    throwIfNativeOpenInterrupted(open, failure);
    const transportEvents = new EventEmitter();
    let sessionRef: CodexResidentSession | null = null;
    let earlyExit: { readonly code: number | null; readonly signal: NodeJS.Signals | null } | null =
      null;
    const redactOpenError = (error: unknown): Error => {
      const message = error instanceof Error ? error.message : 'Codex session.open failed.';
      const withoutThread = resumeThreadId
        ? message.split(resumeThreadId).join('[thread]')
        : message;
      return new Error(redactDiagnostic(withoutThread, secrets).slice(0, 300));
    };
    let spawnAttempt: Promise<SupervisedProcess> | undefined;
    let spawnFailure: unknown;
    let proc: SupervisedProcess;
    try {
      proc = await raceNativeOpenWait(
        open,
        () => {
          spawnAttempt = startSupervisedProcess({
            bindingHost: true,
            command: launch?.binaryPath ?? CODEX_PRODUCTION_BINARY,
            args: codexLaunchArguments(
              Boolean(input.hostManagedLogin),
              launch?.nativeLoginTransportBaseUrl
            ),
            cwd: input.stateRoot,
            env: codexChildEnvironment(input.environment, input.stateRoot),
            signal: open.signal,
            signalStopDeadline: open.deadline,
            signalStopTermGraceMs: launch?.stopGraceMs ?? CODEX_STOP_GRACE_MS,
            onExit: (info) => {
              transportEvents.emit('exit');
              if (sessionRef) sessionRef.handleHostExit(info.code, info.signal);
              else earlyExit = info;
            },
            ...(launch?.spawnProcess
              ? {
                  spawnOverride: (command, args, options) => {
                    const spawned = launch.spawnProcess!(command, args, {
                      cwd: options.cwd ?? input.stateRoot,
                      env: options.env,
                    });
                    spawned.on('error', (error) => transportEvents.emit('error', error));
                    return spawned;
                  },
                }
              : {}),
          });
          return spawnAttempt;
        },
        failure
      );
    } catch (error) {
      const lateProc = await spawnAttempt?.then(
        (value) => value,
        () => undefined
      );
      if (!lateProc) throw redactOpenError(error);
      proc = lateProc;
      spawnFailure = error;
    }
    const session = new CodexResidentSession(
      input,
      proc,
      transportEvents,
      launch?.stopGraceMs ?? CODEX_STOP_GRACE_MS,
      launch
    );
    sessionRef = session;
    if (earlyExit) {
      const observedExit: { readonly code: number | null; readonly signal: NodeJS.Signals | null } =
        earlyExit;
      session.handleHostExit(observedExit.code, observedExit.signal);
    }
    let establishment: Promise<void> | undefined;
    try {
      if (spawnFailure) throw spawnFailure;
      await raceNativeOpenWait(
        open,
        () => {
          establishment = controlDeadline(
            session.establish(resumeThreadId, deadline, open),
            deadline.workRemainingMs()
          );
          return establishment;
        },
        failure
      );
    } catch (error) {
      await establishment?.catch(() => undefined);
      await session.failOpen(error, resumeThreadId, secrets, deadline);
    }
    return session;
  });
}

/** Resident Codex App Server v2 adapter. One process per binding; close does not delete `CODEX_HOME`. */
export const codexResidentAdapter: WorkerResidentAdapter = {
  inferenceRuntimeHintMapping: codexInferenceRuntimeHintMapping,
  openSession(input) {
    return openCodexResidentSession(input);
  },
};

/** Test factory for the exact npm vendor binary; the registry uses the production adapter. */
export function createCodexResidentAdapter(options: {
  readonly binaryPath: string;
  /** Explicit loopback fixture transport, never selected by the production registry. */
  readonly nativeLoginTransportBaseUrl?: string;
}): WorkerResidentAdapter {
  return {
    inferenceRuntimeHintMapping: codexInferenceRuntimeHintMapping,
    openSession: (input) => openCodexResidentSession(input, options),
  };
}
