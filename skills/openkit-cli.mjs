#!/usr/bin/env node

import { OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import {
  ApiCallError,
  createCoreClient,
  createRequestId,
  ProtocolValidationError,
} from '@openkit/core-client';
import { PROTOCOL_VERSION, RequestIdSchema } from '@openkit/protocol';
import { Agent, EnvHttpProxyAgent, fetch as undiciFetch } from 'undici';

import packageMetadata from '../package.json' with { type: 'json' };
import { describeOperation, operationCatalog, searchOperations } from './openkit-operations.mjs';
import {
  createDefaultOpenKitCredentialStore,
  redactPublicValue,
  resolveCredential,
} from './openkit-secrets.mjs';

const INTERFACE_VERSION = packageMetadata.version;
const DEFAULT_ENDPOINT = 'http://127.0.0.1:3000';
const LATEST_RELEASE_URL = 'https://api.github.com/repos/lingkaix/openkit/releases/latest';
const RELEASE_TAG = /^v(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})(-[\dA-Za-z.-]+)?$/u;
const COMMAND_USAGE = Object.freeze({
  '': 'openkit --help',
  help: 'openkit help [command]',
  doctor: 'openkit doctor [--credential <name>]',
  ops: 'openkit ops <search|describe|call>',
  'ops search': 'openkit ops search <query> [--schema]',
  'ops describe': 'openkit ops describe <operation-id> [--schema]',
  'ops call': 'openkit ops call <operation-id> --input - [--credential <name>]',
});

/** Typed local failure projected through the CLI error envelope. */
class CliFailure extends Error {
  /**
   * Creates one bounded CLI failure.
   *
   * @param {string} code Stable error code.
   * @param {string} message Public error message.
   * @param {number} exitCode Process exit status.
   * @param {unknown} [details] Optional structured detail.
   */
  constructor(code, message, exitCode, details) {
    super(message);
    this.name = 'CliFailure';
    this.code = code;
    this.exitCode = exitCode;
    this.details = details;
  }
}

const CORE_CONVERSATION_TARGETS = new Set([
  'internal-role:administration',
  'internal-role:assistant',
  'internal-role:knowledge-manager',
]);
const LONG_WAIT_OPERATIONS =
  /^(?:knowledge(?:\.server)?|memory)\.(?:ask|tell|maintain)$|^knowledge\.answer$/;

/**
 * Runs one CLI command and writes exactly one completed JSON envelope.
 *
 * @param {string[]} argv Command arguments without the executable path.
 * @param {NodeJS.ProcessEnv} env Process environment.
 * @returns {Promise<number>} Exit status.
 */
export async function run(argv, env = process.env) {
  const state = {
    command: commandName(argv),
    operation: undefined,
    operationEntry: undefined,
    requestId: undefined,
    inputRequestId: undefined,
    sentRequestId: undefined,
    destination: undefined,
    endpoint: undefined,
    explicitEndpoint: Boolean(env.OPENKIT_NANOCORE_URL?.trim()),
    administrationThreadId: undefined,
    secrets: /** @type {string[]} */ ([]),
  };

  try {
    const data = await dispatch(argv, env, state);
    const notice = envelopeNotice(state, data);
    writeEnvelope(
      {
        ok: true,
        command: state.command,
        ...(state.operation ? { operation: state.operation } : {}),
        ...(state.requestId ? { requestId: state.requestId } : {}),
        ...(notice ? { notice } : {}),
        data,
      },
      state.secrets,
      state.requestId === state.sentRequestId ? state.sentRequestId : undefined
    );
    return 0;
  } catch (error) {
    // Keep the sent mutation or submitted Action requestId instead of overwriting it with a transport ID.
    if (error instanceof ApiCallError && error.requestId && !state.sentRequestId) {
      state.requestId = error.requestId;
    }
    const failure = classifyFailure(error);
    writeEnvelope(
      {
        ok: false,
        command: state.command,
        ...(state.operation ? { operation: state.operation } : {}),
        ...(state.requestId ? { requestId: state.requestId } : {}),
        error: {
          code: failure.code,
          message: failure.message,
          ...(failure.details === undefined ? {} : { details: failure.details }),
        },
      },
      state.secrets,
      state.requestId === state.sentRequestId ? state.sentRequestId : undefined
    );
    return failure.exitCode;
  }
}

/**
 * Dispatches one accepted command family.
 *
 * @param {string[]} argv Command arguments.
 * @param {NodeJS.ProcessEnv} env Process environment.
 * @param {{command: string, operation?: string, requestId?: string, secrets: string[]}} state Mutable envelope context.
 * @returns {Promise<unknown>} Command result data.
 */
async function dispatch(argv, env, state) {
  if (argv[0] === 'help' || argv.at(-1) === '--help') {
    state.command = 'help';
    return help(argv[0] === 'help' ? argv.slice(1) : argv.slice(0, -1));
  }
  const destination = argv.at(-2) === '--credential' ? argv.at(-1) : undefined;
  if (destination !== undefined) {
    argv = argv.slice(0, -2);
  }
  if (destination !== undefined && argv[0] !== 'doctor' && argv[1] !== 'call') {
    throw usageFailure();
  }
  if (argv.length === 1 && argv[0] === 'doctor') {
    state.command = 'doctor';
    return doctor(env, state, destination);
  }
  if (argv[0] !== 'ops') {
    throw usageFailure();
  }
  if (argv[1] === 'search' && argv.length >= 3) {
    state.command = 'ops.search';
    const schema = argv.at(-1) === '--schema';
    const query = argv.slice(2, schema ? -1 : undefined);
    if (query.length === 0 || query.some((part) => part.startsWith('--'))) {
      throw usageFailure();
    }
    return searchOperations(query.join(' '), { schema });
  }
  if (
    argv[1] === 'describe' &&
    (argv.length === 3 || (argv.length === 4 && argv[3] === '--schema'))
  ) {
    state.command = 'ops.describe';
    const description = describeOperation(argv[2], { schema: argv.length === 4 });
    if (!description) {
      throw new CliFailure('operation_not_found', `Unknown operation: ${argv[2]}`, 2);
    }
    return description;
  }
  if (argv[1] === 'call' && argv.length === 5 && argv[3] === '--input' && argv[4] === '-') {
    state.command = 'ops.call';
    state.operation = argv[2];
    return callOperation(argv[2], env, state, destination);
  }
  throw usageFailure();
}

/**
 * Returns local command guidance without resolving credentials or opening a connection.
 *
 * @param {string[]} command Accepted command family, or empty for root help.
 * @returns {Record<string, unknown>} JSON help data.
 */
function help(command) {
  const topic = command.join(' ');
  if (!Object.hasOwn(COMMAND_USAGE, topic)) {
    throw usageFailure();
  }
  return {
    topic: topic || 'openkit',
    usage: COMMAND_USAGE[topic],
    commands: Object.values(COMMAND_USAGE),
    input:
      'Pass one strict flat JSON object on stdin. Put path, query and body fields at the top level; do not add params, query or body wrappers. Shared nested product values remain valid.',
    examples: [
      { command: 'openkit ops call workspace.list --input -', stdin: {} },
      {
        command: 'openkit ops call app-update.status --input -',
        stdin: { requestId: '019957ff-2000-7000-8000-000000000001' },
      },
    ],
    update: [
      { command: 'openkit ops search update' },
      { command: 'openkit ops describe app-update.preflight' },
      { command: 'openkit ops call app-update.preflight --input -', stdin: {} },
      { command: 'openkit ops describe app-update.prepare' },
      { command: 'openkit ops describe app-update.start' },
    ],
    credentials:
      'Append --credential <name> to doctor or an authenticated ops call to use only that endpoint-scoped named credential. Clear OPENKIT_NANOCORE_TOKEN first. Missing named credentials fail without fallback. Omit the selector for endpoint administration.',
    schemas: 'Add --schema to search or describe for full shared JSON schemas.',
  };
}

/**
 * Runs the bounded connection and contract diagnostic.
 *
 * @param {NodeJS.ProcessEnv} env Process environment.
 * @param {{requestId?: string, secrets: string[]}} state Envelope context.
 * @param {string} [destination] Explicit named credential selection.
 * @returns {Promise<unknown>} Redacted diagnostic data.
 */
async function doctor(env, state, destination) {
  // The bundle targets node24 and carries its own undici, so both current LTS lines run it.
  if (![24, 26].includes(Number.parseInt(process.versions.node, 10))) {
    throw new CliFailure('unsupported_host', 'OpenKit requires Node.js 24 or 26.', 2);
  }
  const endpoint = resolveEndpoint(env);
  const credentialStore = createDefaultOpenKitCredentialStore();
  const credential = resolveCredential({ endpoint, env, store: credentialStore, destination });
  if (credential) {
    state.secrets.push(credential.token);
  }
  state.requestId = createRequestId();
  const client = createClient(endpoint, credential);
  const meta = await client.core.meta();
  const contract = {
    interfaceVersion: INTERFACE_VERSION,
    expectedProtocolVersion: PROTOCOL_VERSION,
    serverProtocolVersion: meta.protocolVersion,
  };
  if (meta.protocolVersion !== PROTOCOL_VERSION) {
    throw new CliFailure('incompatible_contract', 'NanoCore protocol is incompatible.', 3, {
      actual: meta.protocolVersion,
      expected: PROTOCOL_VERSION,
      skillCompatibility: {
        ...contract,
        state: 'incompatible',
        reason: 'protocol-version-mismatch',
      },
    });
  }
  const [diagnostics, preflight] = await Promise.allSettled([
    client.operations['diagnostics.app']({}),
    client.operations['app-update.preflight']({}),
  ]);
  const app = diagnostics.status === 'fulfilled' ? diagnostics.value : undefined;
  const readiness = app?.readiness;
  const denied =
    diagnostics.status === 'rejected' &&
    diagnostics.reason instanceof ApiCallError &&
    [401, 403].includes(diagnostics.reason.status);
  const limits = [];
  if (!readiness) limits.push('app-readiness-unavailable');
  if (preflight.status === 'rejected') limits.push('maintenance-preflight-unavailable');
  const runningRelease = app?.build?.releaseTag ?? null;
  const publication = await observeLatestRelease(runningRelease);
  return {
    interfaceVersion: INTERFACE_VERSION,
    skillCompatibility: {
      ...contract,
      state: limits.length ? 'compatible-with-limits' : 'compatible',
      limits,
    },
    nodeVersion: process.versions.node,
    endpoint,
    authentication: credential?.source ?? 'unauthenticated-local',
    credentialStorageBackend: credentialStorageBackendFor(
      credential,
      credentialStore,
      endpoint,
      destination
    ),
    nanocore: {
      serviceAvailability: 'available',
      productWorkReadiness: readiness?.productWork ?? 'unknown',
      updateReadiness: readiness?.update ?? { state: 'unknown', qualification: 'prepare-required' },
      appUpdateAvailability: {
        state: readiness?.update.state ?? (denied ? 'denied' : 'unknown'),
        qualification: 'prepare-required',
        runningRelease,
        ...publication,
      },
      maintenanceSafety:
        preflight.status === 'fulfilled'
          ? { state: preflight.value.state, observation: preflight.value }
          : { state: 'unknown', observation: null },
      executionHost: readiness?.executionHost ?? {
        state: 'unknown',
        observedAt: null,
        observationAgeMs: null,
        liveProbe: false,
        freshEmpty: null,
      },
      protocolVersion: meta.protocolVersion,
      capabilities: meta.capabilities,
    },
  };
}

/**
 * Names the credential-storage backend that holds the resolved access token.
 * An environment token and an unauthenticated call have no storage backend.
 *
 * @param {{source?: string} | null | undefined} credential Resolved credential.
 * @param {ReturnType<typeof createDefaultOpenKitCredentialStore>} credentialStore Local credential store.
 * @param {string} endpoint NanoCore endpoint.
 * @param {string | undefined} destination Named credential selection.
 * @returns {'encrypted-file' | 'os-keychain' | null} Non-secret backend name.
 */
function credentialStorageBackendFor(credential, credentialStore, endpoint, destination) {
  if (credential?.source === 'named-store') {
    return credentialStore.readNamedTokenStorageBackend({ baseUrl: endpoint, destination });
  }
  if (credential?.source === 'store') {
    return credentialStore.readTokenStorageBackend({ baseUrl: endpoint });
  }
  return null;
}

/** Compares the authenticated running tag with GitHub's public stable release observation. */
async function observeLatestRelease(runningTag) {
  const unknown = { latestRelease: null, newerReleaseAvailable: null };
  const running = RELEASE_TAG.exec(runningTag ?? '');
  if (!running) return unknown;
  try {
    const response = await globalThis.fetch(LATEST_RELEASE_URL, {
      headers: { accept: 'application/vnd.github+json' },
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok || !response.body) return unknown;
    const chunks = [];
    let bytes = 0;
    for await (const chunk of response.body) {
      bytes += chunk.length;
      if (bytes > 256 * 1024) return unknown;
      chunks.push(chunk);
    }
    const published = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (published?.draft !== false || published.prerelease !== false) return unknown;
    const latest = typeof published.tag_name === 'string' && RELEASE_TAG.exec(published.tag_name);
    if (!latest || latest[4]) return unknown;
    const difference =
      Number(latest[1]) - Number(running[1]) ||
      Number(latest[2]) - Number(running[2]) ||
      Number(latest[3]) - Number(running[3]);
    return {
      latestRelease: latest[0],
      newerReleaseAvailable: difference > 0 || (difference === 0 && Boolean(running[4])),
    };
  } catch {
    return unknown;
  }
}

/**
 * Validates and invokes one catalog operation.
 *
 * @param {string} operationId Catalog operation id.
 * @param {NodeJS.ProcessEnv} env Process environment.
 * @param {{requestId?: string, secrets: string[]}} state Envelope context.
 * @param {string} [destination] Explicit named credential selection.
 * @returns {Promise<unknown>} Operation result.
 */
async function callOperation(operationId, env, state, destination) {
  const operation = operationCatalog.find((entry) => entry.id === operationId);
  if (!operation) {
    throw new CliFailure('operation_not_found', `Unknown operation: ${operationId}`, 2);
  }
  if (
    destination !== undefined &&
    (operation.source === 'local-only' ||
      (operation.credentials?.length === 1 && operation.credentials[0] === 'bootstrap-secret'))
  ) {
    throw usageFailure();
  }
  const rawInput = await readStdinObject();
  const { input, headerRequestId } = validateInput(operation, rawInput);
  const materialSecrets = operation.inputSensitivity.startsWith('secret')
    ? collectSecretMaterialStrings(operationId, input)
    : [];
  if (operation.inputSensitivity.startsWith('secret')) {
    state.secrets.push(...collectSecretInputStrings(operationId, input));
  }

  const endpoint = resolveEndpoint(env);
  state.operationEntry = operation;
  state.destination = destination;
  state.endpoint = endpoint;
  state.administrationThreadId =
    typeof input.administrationThreadId === 'string' ? input.administrationThreadId : undefined;
  const credentialStore = createDefaultOpenKitCredentialStore();
  if (operation.source === 'local-only') {
    return operation.handler({ client: null, credentialStore, endpoint }, input);
  }

  const credential =
    operation.credentials?.length === 1 && operation.credentials[0] === 'bootstrap-secret'
      ? null
      : resolveCredential({ endpoint, env, store: credentialStore, destination });
  if (credential) {
    state.secrets.push(credential.token);
  }
  const definition = operation.appOperationId
    ? OPERATION_DEFINITIONS[operation.appOperationId]
    : undefined;
  state.inputRequestId =
    typeof input.requestId === 'string' && input.requestId ? input.requestId : headerRequestId;
  state.requestId = state.inputRequestId ?? createRequestId();
  const sendsRequestId =
    definition?.mutating === true ||
    (operationId === 'action.read' && Boolean(state.inputRequestId));
  state.sentRequestId = sendsRequestId ? state.requestId : undefined;
  if (
    state.sentRequestId &&
    operation.inputSensitivity.startsWith('secret') &&
    requestIdCollidesWithMaterial(state.sentRequestId, [
      ...materialSecrets,
      ...(credential ? [credential.token] : []),
    ])
  ) {
    state.requestId = undefined;
    state.sentRequestId = undefined;
    throw new CliFailure('invalid_input', 'Operation input failed schema validation.', 2);
  }
  if (!LONG_WAIT_OPERATIONS.test(operationId)) {
    const client = createClient(endpoint, credential);
    return operation.handler(
      { client, credentialStore, endpoint, requestId: state.sentRequestId },
      input
    );
  }

  // Current KM inputs carry no admitted deadline. Use the finite fallback, not a new input field.
  const transportMs = 660_000;
  const deadline = AbortSignal.timeout(transportMs);
  // Fetch supplies its own phase defaults. Override only this invocation, retaining the runtime's
  // env-proxy choice. The dispatcher and fetch both come from the bundled undici: a dispatcher
  // handed to the runtime's own fetch must match the undici major that Node release bundles,
  // and the CLI runs on more than one Node LTS line.
  const phases = { headersTimeout: transportMs, bodyTimeout: transportMs };
  // Node enables env-proxy routing for NODE_USE_ENV_PROXY=1 or --use-env-proxy, nothing else.
  const envProxy =
    process.env.NODE_USE_ENV_PROXY === '1' ||
    [...process.execArgv, ...(process.env.NODE_OPTIONS ?? '').split(/\s+/)].includes(
      '--use-env-proxy'
    );
  const dispatcher = envProxy ? new EnvHttpProxyAgent(phases) : new Agent(phases);
  const client = createClient(endpoint, credential, (resource, options) => {
    const callerSignal =
      options?.signal ?? (resource instanceof Request ? resource.signal : undefined);
    return undiciFetch(resource, {
      ...options,
      dispatcher,
      signal: callerSignal ? AbortSignal.any([callerSignal, deadline]) : deadline,
    });
  });
  return operation.handler(
    { client, credentialStore, endpoint, requestId: state.sentRequestId },
    input
  );
}

/**
 * Validates input, withholding request-derived issue details for secret operations.
 * Supplies a request id when the shared schema permits it, and accepts an optional replay
 * requestId on stdin for mutating JSON operations that carry request identity only in the header.
 *
 * @param {{id: string, appOperationId?: string, mutating: boolean, source: string, inputSensitivity: string, inputSchema: {safeParse(value: unknown): {success: boolean, data?: object, error?: {issues: unknown[]}}}}} operation Catalog operation.
 * @param {Record<string, unknown>} rawInput Parsed stdin object.
 * @returns {{input: Record<string, unknown>, headerRequestId: string | undefined}} Strict validated input and optional header-only request id.
 */
function validateInput(operation, rawInput) {
  const definition = operation.appOperationId
    ? OPERATION_DEFINITIONS[operation.appOperationId]
    : undefined;
  const acceptsHeaderRequestId =
    operation.source !== 'local-only' &&
    definition?.binding === 'json' &&
    definition.mutating === true &&
    !('shape' in definition.inputSchema && 'requestId' in definition.inputSchema.shape);
  if (acceptsHeaderRequestId && Object.hasOwn(rawInput, 'requestId')) {
    const parsedRequestId = RequestIdSchema.safeParse(rawInput.requestId);
    if (!parsedRequestId.success) {
      if (operation.inputSensitivity.startsWith('secret')) {
        throw new CliFailure('invalid_input', 'Operation input failed schema validation.', 2);
      }
      throw new CliFailure('invalid_input', 'Operation input failed schema validation.', 2, {
        issues: parsedRequestId.error.issues.map((issue) => ({
          ...issue,
          path: ['requestId', ...issue.path],
        })),
      });
    }
    const { requestId: _headerRequestId, ...rest } = rawInput;
    const parsedBody = operation.inputSchema.safeParse(rest);
    if (parsedBody.success) {
      return { input: parsedBody.data, headerRequestId: parsedRequestId.data };
    }
    if (operation.inputSensitivity.startsWith('secret')) {
      throw new CliFailure('invalid_input', 'Operation input failed schema validation.', 2);
    }
    throw new CliFailure('invalid_input', 'Operation input failed schema validation.', 2, {
      issues: parsedBody.error.issues,
    });
  }
  const shouldGenerateRequestId =
    operation.source !== 'local-only' &&
    rawInput.requestId === undefined &&
    (operation.mutating || operation.id === 'action.read');
  const generated = shouldGenerateRequestId
    ? { ...rawInput, requestId: createRequestId() }
    : rawInput;
  const withGenerated = operation.inputSchema.safeParse(generated);
  if (withGenerated.success) {
    return { input: withGenerated.data, headerRequestId: undefined };
  }
  const withoutGenerated =
    generated === rawInput ? withGenerated : operation.inputSchema.safeParse(rawInput);
  if (withoutGenerated.success) {
    return { input: withoutGenerated.data, headerRequestId: undefined };
  }
  if (operation.inputSensitivity.startsWith('secret')) {
    throw new CliFailure('invalid_input', 'Operation input failed schema validation.', 2);
  }
  throw new CliFailure('invalid_input', 'Operation input failed schema validation.', 2, {
    issues: withoutGenerated.error?.issues ?? withGenerated.error?.issues ?? [],
  });
}

/**
 * Creates a Core Client with fixed Agent Skill audit metadata.
 *
 * @param {string} endpoint NanoCore endpoint.
 * @param {{token: string} | null} credential Optional bearer credential.
 * @param {typeof globalThis.fetch} [fetcher] Optional invocation-local transport policy.
 * @returns {ReturnType<typeof createCoreClient>} Public client.
 */
function createClient(endpoint, credential, fetcher) {
  return createCoreClient({
    baseUrl: endpoint,
    ...(fetcher === undefined ? {} : { fetch: fetcher }),
    headers: {
      'x-openkit-client-channel': 'openkit-cli',
      'x-openkit-client-source': 'agent-skill',
      ...(credential ? { authorization: `Bearer ${credential.token}` } : {}),
    },
  });
}

/**
 * Resolves and validates the configured NanoCore endpoint.
 *
 * @param {NodeJS.ProcessEnv} env Process environment.
 * @returns {string} HTTP endpoint without a trailing slash.
 */
function resolveEndpoint(env) {
  const value = env.OPENKIT_NANOCORE_URL?.trim() || DEFAULT_ENDPOINT;
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol)) {
      throw new Error('unsupported protocol');
    }
    return url.href.replace(/\/$/, '');
  } catch {
    throw new CliFailure('invalid_configuration', 'OPENKIT_NANOCORE_URL must be an HTTP URL.', 2);
  }
}

/**
 * Reads one strict JSON object from stdin.
 *
 * @returns {Promise<Record<string, unknown>>} Parsed object.
 */
async function readStdinObject() {
  let text = '';
  for await (const chunk of process.stdin) {
    text += chunk;
  }
  try {
    const value = JSON.parse(text);
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('not an object');
    }
    return value;
  } catch {
    throw new CliFailure('invalid_input', 'Standard input must be one JSON object.', 2);
  }
}

/**
 * Maps one thrown value to the bounded process failure contract.
 *
 * @param {unknown} error Thrown value.
 * @returns {{code: string, message: string, details?: unknown, exitCode: number}} Public failure.
 */
function classifyFailure(error) {
  if (error instanceof CliFailure) {
    return error;
  }
  if (error instanceof ApiCallError) {
    const details =
      error.details && typeof error.details === 'object' && !Array.isArray(error.details)
        ? { ...error.details, ...(error.path === undefined ? {} : { path: error.path }) }
        : error.details === undefined && error.path === undefined
          ? undefined
          : {
              ...(error.details === undefined ? {} : { value: error.details }),
              ...(error.path === undefined ? {} : { path: error.path }),
            };
    return {
      code: error.code ?? 'nanocore_rejected',
      message: error.message,
      ...(details === undefined ? {} : { details }),
      exitCode: error.status === 401 || error.status === 403 ? 3 : 4,
    };
  }
  if (error instanceof ProtocolValidationError) {
    return {
      code: 'incompatible_contract',
      message: error.message,
      details: { path: error.path },
      exitCode: 3,
    };
  }
  if (
    error instanceof TypeError ||
    (error instanceof DOMException && ['AbortError', 'TimeoutError'].includes(error.name))
  ) {
    return { code: 'connection_failed', message: error.message, exitCode: 3 };
  }
  if (
    error instanceof Error &&
    'code' in error &&
    typeof (/** @type {{code?: unknown}} */ (error).code) === 'string'
  ) {
    const code = /** @type {{code: string}} */ (error).code;
    return {
      code,
      message: error.message,
      exitCode: 2,
    };
  }
  return {
    code: 'internal_error',
    message: error instanceof Error ? error.message : 'Unexpected CLI failure.',
    exitCode: 1,
  };
}

/**
 * Combines applicable operator notices for one successful CLI response.
 *
 * @param {Record<string, unknown>} state Envelope state captured during dispatch.
 * @param {unknown} data Operation result.
 * @returns {string | undefined} Single notice text, or undefined when none applies.
 */
function envelopeNotice(state, data) {
  const notices = [];
  const workNotice = unfinishedWorkNotice(state, data);
  if (workNotice) notices.push(workNotice);
  const actionNotice = actionResultNotice(state, data);
  if (actionNotice) notices.push(actionNotice);
  if (knowledgeCountUnavailable(data)) notices.push('The number is not available.');
  return notices.length > 0 ? notices.join(' ') : undefined;
}

/**
 * Reports non-obvious outside-system Action result qualifications without inventing external completion.
 *
 * @param {Record<string, unknown>} state Envelope state captured during dispatch.
 * @param {unknown} data Operation result.
 * @returns {string | undefined} Notice text, or undefined when none applies.
 */
function actionResultNotice(state, data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return undefined;
  const record = /** @type {Record<string, unknown>} */ (data);
  if (state.operation === 'action.read' && record.incomplete === true) {
    return 'Incomplete result. The outside system returned partial data; check the request before starting another read.';
  }
  if (state.operation === 'action.call') {
    const parts = [];
    if (record.destinationObservation === 'http-202-accepted') {
      parts.push('Accepted by the outside system. Completion has not been confirmed.');
    }
    if (record.resultOmitted === true) {
      parts.push('The result was too large to keep.');
    }
    return parts.length > 0 ? parts.join(' ') : undefined;
  }
  return undefined;
}

/**
 * Reports how to read an unfinished accepted Turn without repeating the request.
 *
 * @param {Record<string, unknown>} state Envelope state captured during dispatch.
 * @param {unknown} data Operation result.
 * @returns {string | undefined} Notice text, or undefined when the result is already terminal.
 */
function unfinishedWorkNotice(state, data) {
  const pending = extractUnfinishedWork(state, data);
  if (!pending) return undefined;
  const mayReadTurn = Boolean(
    pending.workspaceId &&
      pending.threadId &&
      pending.turnId &&
      callerMayUse(state.operationEntry, 'turn.read')
  );
  const mayListAttention = callerMayUse(state.operationEntry, 'attention.list');
  const lead =
    pending.kind === 'worker'
      ? mayListAttention
        ? 'The work is not finished. It may still run, or wait for an approval or an answer; attention.list shows open requests. Do not send this request again.'
        : 'The work is not finished. It may still run, or wait for an approval or an answer. Do not send this request again.'
      : 'Work continues on NanoCore. Do not send this request again.';
  if (!mayReadTurn) {
    return pending.threadId ? `${lead} Read the result in conversation ${pending.threadId}.` : lead;
  }
  const { command, omittedSecretUrl } = formatTurnReadCommand(state, {
    workspaceId: pending.workspaceId,
    threadId: pending.threadId,
    turnId: pending.turnId,
  });
  return omittedSecretUrl
    ? `${lead} Keep OPENKIT_NANOCORE_URL set as before and read the result with: ${command}`
    : `${lead} Read the result with: ${command}`;
}

/**
 * Extracts identifying coordinates when an operation returned non-terminal work.
 *
 * @param {Record<string, unknown>} state Envelope state captured during dispatch.
 * @param {unknown} data Operation result.
 * @returns {{kind: 'core' | 'worker', workspaceId?: string, threadId?: string, turnId: string} | null}
 */
function extractUnfinishedWork(state, data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const record = /** @type {Record<string, unknown>} */ (data);
  const operation = state.operation;
  if (operation === 'administration.conversation-submit' || operation === 'conversation.submit') {
    const turn = asUnfinishedTurn(record.turn);
    if (!turn) return null;
    const isCoreTarget =
      operation === 'administration.conversation-submit' ||
      (typeof record.targetRef === 'string' && CORE_CONVERSATION_TARGETS.has(record.targetRef));
    return {
      kind: isCoreTarget ? 'core' : 'worker',
      workspaceId: stringField(record.receivingWorkspaceId) ?? turnWorkspaceId(turn),
      threadId: stringField(record.receivingThreadId) ?? stringField(turn.threadId),
      turnId: turn.id,
    };
  }
  if (operation === 'turn.start') {
    const turn = asUnfinishedTurn(record);
    if (!turn) return null;
    return {
      kind: 'worker',
      workspaceId: turnWorkspaceId(turn),
      threadId: stringField(turn.threadId),
      turnId: turn.id,
    };
  }
  if (operation === 'task.start') {
    const turn = asUnfinishedTurn(record.turn);
    if (!turn) return null;
    return {
      kind: 'worker',
      workspaceId: turnWorkspaceId(turn),
      threadId: stringField(turn.threadId),
      turnId: turn.id,
    };
  }
  if (operation === 'worker-environment.prepare' || operation === 'worker-environment.recover') {
    const turnId = stringField(record.turnId);
    if (!turnId) return null;
    return {
      kind: 'core',
      workspaceId: stringField(record.workspaceId),
      threadId: stringField(state.administrationThreadId),
      turnId,
    };
  }
  return null;
}

/** @param {unknown} value */
function asUnfinishedTurn(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = /** @type {Record<string, unknown>} */ (value);
  if (record.status !== 'pending' && record.status !== 'running') return null;
  const id = stringField(record.id);
  return id ? { ...record, id } : null;
}

/** @param {Record<string, unknown>} turn */
function turnWorkspaceId(turn) {
  const owner = turn.owner;
  if (!owner || typeof owner !== 'object' || Array.isArray(owner)) return undefined;
  const record = /** @type {Record<string, unknown>} */ (owner);
  return record.kind === 'workspace' ? stringField(record.workspaceId) : undefined;
}

/** @param {unknown} value */
function stringField(value) {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * Checks whether every credential admitted for the invoked operation is also admitted for `targetId`.
 *
 * @param {unknown} sourceOperation Invoked catalog entry.
 * @param {string} targetId Follow-up operation id.
 * @returns {boolean} True when the same caller credential can invoke `targetId`.
 */
function callerMayUse(sourceOperation, targetId) {
  const sourceCredentials =
    sourceOperation && typeof sourceOperation === 'object'
      ? /** @type {{credentials?: unknown}} */ (sourceOperation).credentials
      : undefined;
  const targetCredentials = operationCatalog.find((entry) => entry.id === targetId)?.credentials;
  if (!Array.isArray(sourceCredentials) || !Array.isArray(targetCredentials)) return false;
  return sourceCredentials.every((credential) => targetCredentials.includes(credential));
}

/**
 * Formats a shell-safe `turn.read` command carrying every non-secret connection option used.
 *
 * @param {Record<string, unknown>} state Envelope state.
 * @param {{workspaceId: string, threadId: string, turnId: string}} ids Exact Turn selector.
 * @returns {{command: string, omittedSecretUrl: boolean}} Printable command and URL-omission flag.
 */
function formatTurnReadCommand(state, ids) {
  const payload = JSON.stringify({
    workspaceId: ids.workspaceId,
    threadId: ids.threadId,
    turnId: ids.turnId,
  });
  const { prefix, omittedSecretUrl } = endpointPrefixForCommand(
    stringField(state.endpoint),
    state.explicitEndpoint === true
  );
  const destination = stringField(state.destination);
  const credentialPart = destination ? ` --credential ${shellSingleQuote(destination)}` : '';
  return {
    command: `echo ${shellSingleQuote(payload)} | ${prefix}openkit ops call turn.read --input -${credentialPart}`,
    omittedSecretUrl,
  };
}

/**
 * Formats the non-secret `OPENKIT_NANOCORE_URL` prefix, omitting URLs that carry userinfo or query.
 *
 * @param {string | undefined} endpoint Validated endpoint URL.
 * @param {boolean} explicitEndpoint Whether the caller set `OPENKIT_NANOCORE_URL`.
 * @returns {{prefix: string, omittedSecretUrl: boolean}}
 */
function endpointPrefixForCommand(endpoint, explicitEndpoint) {
  if (!explicitEndpoint || !endpoint) return { prefix: '', omittedSecretUrl: false };
  try {
    const parsed = new URL(endpoint);
    if (parsed.username || parsed.password || parsed.search || parsed.hash) {
      return { prefix: '', omittedSecretUrl: true };
    }
    return {
      prefix: `OPENKIT_NANOCORE_URL=${shellSingleQuote(endpoint)} `,
      omittedSecretUrl: false,
    };
  } catch {
    return { prefix: '', omittedSecretUrl: true };
  }
}

/**
 * Wraps one value in POSIX shell single quotes.
 *
 * @param {string} value Raw argument value.
 * @returns {string} Shell-safe single-quoted token.
 */
function shellSingleQuote(value) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * True when a live answer left knowledgeEntryCount unknown.
 * Null is not zero, and the Workspace stays in the answer.
 *
 * @param {unknown} value Operation result.
 * @returns {boolean} Whether the number is not available.
 */
function knowledgeCountUnavailable(value) {
  if (!value || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some(knowledgeCountUnavailable);
  const record = /** @type {Record<string, unknown>} */ (value);
  if (Object.hasOwn(record, 'knowledgeEntryCount') && record.knowledgeEntryCount === null) {
    return true;
  }
  return Object.values(record).some(knowledgeCountUnavailable);
}

/**
 * Writes one redacted JSON envelope to stdout, preserving only a locally sent validated UUID
 * requestId outside recursive secret redaction.
 *
 * @param {unknown} envelope Completed envelope.
 * @param {readonly string[]} secrets Exact secrets to redact.
 * @param {string | undefined} [preservedRequestId] Validated locally sent requestId to preserve.
 * @returns {void}
 */
function writeEnvelope(envelope, secrets, preservedRequestId) {
  const redacted = /** @type {Record<string, unknown>} */ (redactPublicValue(envelope, secrets));
  if (
    preservedRequestId &&
    RequestIdSchema.safeParse(preservedRequestId).success &&
    redacted &&
    typeof redacted === 'object' &&
    Object.hasOwn(redacted, 'requestId')
  ) {
    redacted.requestId = preservedRequestId;
  }
  process.stdout.write(`${JSON.stringify(redacted)}\n`);
}

const VAULT_SECRET_WRITE_OPERATIONS = new Set([
  'vault.secret-create',
  'vault.secret-rotate',
  'vault.user-secret-create',
  'vault.user-secret-rotate',
  'vault.server-mcp-secret-create',
  'vault.server-mcp-secret-rotate',
]);

/**
 * Extracts actual secret material strings from a Vault secret create/rotate input without
 * collecting public metadata like secretKind, displayName, or field ids.
 *
 * @param {Record<string, unknown>} input Validated operation input.
 * @returns {string[]} Secret material strings.
 */
function collectVaultMaterialStrings(input) {
  const values = [];
  if (typeof input.material === 'string' && input.material) values.push(input.material);
  if (Array.isArray(input.fields)) {
    for (const field of input.fields) {
      if (!field || typeof field !== 'object') continue;
      if (typeof field.value === 'string' && field.value) values.push(field.value);
      if (typeof field.base64 === 'string' && field.base64) values.push(field.base64);
    }
  }
  return values;
}

/**
 * Collects strings to mask in CLI output for a secret-input operation.
 * Vault secret writes mask only secret material (leaving public metadata like secretKind intact);
 * other secret-input operations keep full input leaf masking except public receipts.
 *
 * @param {string} operationId Canonical operation id.
 * @param {Record<string, unknown>} input Validated operation input.
 * @returns {string[]} Strings to redact from output.
 */
function collectSecretInputStrings(operationId, input) {
  if (VAULT_SECRET_WRITE_OPERATIONS.has(operationId)) {
    return collectVaultMaterialStrings(input);
  }
  if (operationId === 'vault.provider-api-key-set') {
    return collectSensitiveStrings(input.apiKey);
  }
  if (operationId === 'vault.reference-rebind') {
    return collectSensitiveStrings(input.materialBase64);
  }
  if (operationId === 'vault.bootstrap-codex-auth') {
    return collectSensitiveStrings(input.authJsonBase64);
  }
  let sensitive = { ...input, requestId: undefined };
  if (operationId === 'user.registration-invite')
    sensitive = { ...sensitive, destination: undefined };
  if (operationId === 'user.lookup') {
    sensitive = { ...sensitive, selector: { ...input.selector, targetUserId: undefined } };
  }
  return collectSensitiveStrings(sensitive);
}

/**
 * Collects actual secret material values for pre-transport requestId collision refusal.
 *
 * @param {string} operationId Canonical operation id.
 * @param {Record<string, unknown>} input Validated operation input.
 * @returns {string[]} Secret material strings that must not overlap the sent requestId.
 */
function collectSecretMaterialStrings(operationId, input) {
  if (VAULT_SECRET_WRITE_OPERATIONS.has(operationId)) {
    return collectVaultMaterialStrings(input);
  }
  if (operationId === 'vault.provider-api-key-set') return collectSensitiveStrings(input.apiKey);
  if (operationId === 'vault.reference-rebind')
    return collectSensitiveStrings(input.materialBase64);
  if (operationId === 'vault.bootstrap-codex-auth')
    return collectSensitiveStrings(input.authJsonBase64);
  if (operationId === 'provider-subscription.login-import')
    return collectSensitiveStrings(input.credential);
  if (operationId === 'bootstrap.consume')
    return collectSensitiveStrings([input.token, input.password, input.email]);
  if (operationId === 'workspace.invitation-create')
    return collectSensitiveStrings(input.inviteeEmail);
  if (
    operationId === 'workspace.invitation-redeem' ||
    operationId === 'workspace.invitation-preview'
  )
    return collectSensitiveStrings([input.code, input.link]);
  if (operationId === 'user.registration-invite') return collectSensitiveStrings(input.email);
  if (operationId === 'channel.confirm') return collectSensitiveStrings(input.answer);
  if (operationId === 'channel.connection-add') return collectSensitiveStrings(input.settings);
  if (operationId === 'channel.connection-update') return collectSensitiveStrings(input.change);
  return collectSecretInputStrings(operationId, input);
}

/**
 * True when a locally sent requestId overlaps an actual secret value (exact, contained, or containing).
 *
 * @param {string} requestId Locally sent validated UUID.
 * @param {readonly string[]} secrets Secret material values.
 * @returns {boolean} True when emitting requestId unredacted would disclose or collide with secret material.
 */
function requestIdCollidesWithMaterial(requestId, secrets) {
  const lowerId = requestId.toLowerCase();
  return secrets.some((secret) => {
    if (!secret) return false;
    const lowerSecret = secret.toLowerCase();
    return (
      lowerSecret === lowerId || lowerSecret.includes(lowerId) || lowerId.includes(lowerSecret)
    );
  });
}

/**
 * Collects string leaves from sensitive input for exact output redaction.
 *
 * @param {unknown} value Input value.
 * @returns {string[]} String leaves.
 */
function collectSensitiveStrings(value) {
  if (typeof value === 'string') {
    return value ? [value] : [];
  }
  if (Array.isArray(value)) {
    return value.flatMap(collectSensitiveStrings);
  }
  if (value && typeof value === 'object') {
    return Object.values(value).flatMap(collectSensitiveStrings);
  }
  return [];
}

/**
 * Infers the envelope command before detailed usage validation.
 *
 * @param {string[]} argv Command arguments.
 * @returns {string} Stable command name.
 */
function commandName(argv) {
  if (argv[0] === 'help' || argv.at(-1) === '--help') {
    return 'help';
  }
  if (argv[0] === 'doctor') {
    return 'doctor';
  }
  if (argv[0] === 'ops' && ['search', 'describe', 'call'].includes(argv[1])) {
    return `ops.${argv[1]}`;
  }
  return 'ops.search';
}

/**
 * Creates the common usage failure.
 *
 * @returns {CliFailure} Usage error.
 */
function usageFailure() {
  return new CliFailure('invalid_usage', `Usage: ${Object.values(COMMAND_USAGE).join(' | ')}`, 2);
}

if (process.argv[1]) {
  run(process.argv.slice(2)).then((exitCode) => {
    process.exitCode = exitCode;
  });
}
